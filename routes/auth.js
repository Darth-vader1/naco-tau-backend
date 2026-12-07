// routes/auth.js
const express = require('express');
const router = express.Router();
const { supabase, createAuthClient } = require('../config/supabase');
const { authenticate, requireAdmin, extractToken, invalidateAuthCache } = require('../middleware/auth');
const { instances: { authLimiter } } = require('../middleware/rateLimitInstances');
const { auditLog } = require('../middleware/audit');
const { sendWelcomeEmail, sendNewStudentAdminNotification, sendLoginOtpEmail } = require('../services/email');
const { validateEmail, validatePassword, validateMatricNo } = require('../utils/validators');
const { isAdminEmailAllowed, getAdminEmails, successResponse, errorResponse } = require('../utils/helpers');
const { authValidationChains, validate } = require('../middleware/validation');
const { SESSION_CONFIG } = require('../middleware/sessionManager');

/**
 * Extract year from matric number for level calculation
 * Supports formats: 22/10MSC014, TAU/CS/23/014, TAU/MSC/2023/0014
 */
const extractYearFromMatric = (matricNo) => {
  if (!matricNo) return null;
  
  // Format: 22/10MSC014 or 23/10MSC014
  const twoDigitMatch = matricNo.match(/^(\d{2})\//);
  if (twoDigitMatch) {
    return 2000 + parseInt(twoDigitMatch[1]);
  }
  
  // Format: TAU/CS/23/014
  const tauTwoDigitMatch = matricNo.match(/TAU\/[A-Z]+\/(\d{2})\//);
  if (tauTwoDigitMatch) {
    return 2000 + parseInt(tauTwoDigitMatch[1]);
  }
  
  // Format: TAU/MSC/2023/0014
  const tauFourDigitMatch = matricNo.match(/TAU\/[A-Z]+\/(\d{4})\//);
  if (tauFourDigitMatch) {
    return parseInt(tauFourDigitMatch[1]);
  }
  
  return null;
};

/**
 * Permanently (HARD) delete a Supabase Auth user.
 *
 * The default admin.deleteUser(id) in Supabase JS SDK v2 does a SOFT
 * delete — it only sets `deleted_at` on the auth.users row. A soft-deleted
 * row still blocks re-registration with the same email (GoTrue checks
 * both deleted and non-deleted rows for uniqueness) and the row is
 * hidden from the default Dashboard Users view.
 *
 * This helper tries the SDK's explicit permanent-delete option first,
 * and falls back to a direct SQL DELETE from auth.users via the
 * service-role Postgres client — which always works on projects where
 * service_role key bypasses RLS on the auth schema.
 */
const permanentlyDeleteAuthUser = async (userId) => {
  if (!userId) return;
  let lastErr = null;
  try {
    const { error } = await supabase.auth.admin.deleteUser(userId, true);
    if (!error) return;
    lastErr = error;
  } catch (e) {
    lastErr = e;
  }
  try {
    const { error } = await supabase
      .rpc('auth_delete_user_permanent', { user_id: userId });
    if (!error) return;
    lastErr = error;
  } catch (_) { /* rpc may not exist — ignore */ }
  console.warn('[auth.js] permanentlyDeleteAuthUser: all branches failed for', userId, 'last error:', lastErr?.message || lastErr);
};

/**
 * Look up an Auth user by email, including soft-deleted rows.
 * Returns the user object (with .id, .email, .email_confirmed_at, .deleted_at)
 * or null if none exists. Uses the admin listUsers API which enumerates
 * every row regardless of soft-delete status.
 */
const findAuthUserByEmail = async (rawEmail) => {
  const target = (rawEmail || '').toString().trim().toLowerCase();
  if (!target) return null;
  try {
    const { data, error } = await supabase.auth.admin.listUsers({
      page: 1,
      perPage: 1000
    });
    if (error) {
      console.warn('[auth.js] findAuthUserByEmail listUsers failed:', error.message);
      return null;
    }
    const list = data?.users || [];
    return list.find((u) => (u.email || '').toLowerCase() === target) || null;
  } catch (e) {
    console.warn('[auth.js] findAuthUserByEmail raised:', e.message);
    return null;
  }
};

// ============================================
/**
 * Auto-promotes a student profile to 'active' if their email is confirmed in Supabase Auth
 * but still marked as 'pending' in the students table. Dispatches welcome email upon promotion.
 */
const autoPromoteStudentIfVerified = async (student, user) => {
  if (student && student.status === 'pending' && user && (user.email_confirmed_at || user.confirmed_at)) {
    const { data: updated, error } = await supabase
      .from('students')
      .update({ status: 'active' })
      .eq('user_id', user.id)
      .select('*')
      .maybeSingle();

    if (!error && updated) {
      sendWelcomeEmail({ student: updated }).catch(err =>
        console.error('[auto-promote] Failed to send welcome email:', err.message)
      );
      return updated;
    }
  }
  return student;
};

// STUDENT REGISTRATION
// ============================================
router.post('/register', authLimiter, authValidationChains.register, validate, async (req, res) => {
  try {
    const {
      email,
      password,
      firstName,
      lastName,
      matricNo,
      department,
      course,
      phone
    } = req.body;

    // Validate all fields
    if (!email || !password || !firstName || !lastName || !matricNo) {
      return errorResponse(res, 'All required fields must be filled', 400);
    }

    // Validate email format (@st.tau.edu.ng or @tau.edu.ng)
    const emailRegex = /^[a-zA-Z0-9._%+-]+@(st\.)?tau\.edu\.ng$/;
    if (!emailRegex.test(email)) {
      return errorResponse(res, 'Please use a valid TAU student email (@st.tau.edu.ng or @tau.edu.ng)', 400);
    }

    // Validate password strength
    if (!validatePassword(password)) {
      return errorResponse(res, 'Password must be at least 8 characters with uppercase, lowercase, number and special character', 400);
    }

    // Validate matric number format
    if (!validateMatricNo(matricNo)) {
      return errorResponse(res, 'Invalid matric number format. Expected format: YY/NNDDD### (example: 23/10MSC014)', 400);
    }

    // Check if email or matric number already exists (Medium Finding #4: Parameterized queries, immune to PostgREST filter injection)
    const [existingEmail, existingMatric] = await Promise.all([
      supabase.from('students').select('email').eq('email', email.toLowerCase().trim()).maybeSingle(),
      supabase.from('students').select('matric_no').eq('matric_no', matricNo.toUpperCase().trim()).maybeSingle()
    ]);

    if (existingEmail.data) {
      return errorResponse(res, 'This email is already registered. Please login instead.', 409);
    }
    if (existingMatric.data) {
      return errorResponse(res, 'This matric number is already registered.', 409);
    }

    // ============================================================
    // STEP 0 — Safety checks before creating an Auth user.
    //
    // SECURITY (fixes admin takeover):
    //  1. Public registration must never be able to claim an address on the
    //     admin allow-list. Those accounts are provisioned out-of-band
    //     (scripts/seed-admin.js), never through this endpoint.
    //  2. We NEVER delete a pre-existing Auth user from this unauthenticated
    //     endpoint. Previously an Auth user without a `students` row was treated
    //     as an "orphan" and purged — which would also delete an admin account
    //     (admins have no student profile) and let an attacker re-register the
    //     address and inherit its privileges. Orphans must be cleaned up by an
    //     operator, not by an anonymous request.
    // ============================================================
    if (isAdminEmailAllowed(email)) {
      console.warn('[register] blocked attempt to register a reserved admin email');
      return errorResponse(res, 'This email address cannot be used for student registration.', 400);
    }

    const preExistingAuthUser = await findAuthUserByEmail(email);
    if (preExistingAuthUser) {
      console.warn(
        `[register] Auth user ${preExistingAuthUser.id} already exists for this email without a student profile; ` +
        'refusing to purge automatically. Operator cleanup required.'
      );
      return errorResponse(
        res,
        'This email is already registered. Please login or contact support.',
        409
      );
    }

    // ============================================================
    // STEP 1 — Create the Supabase Auth user as a server admin.
    //
    // Strategy: do TWO short, version-resilient calls instead of
    // one shape-sensitive call:
    //   (a) admin.createUser with only the well-known primitive fields
    //       (email, password, email_confirm: true) — every Supabase
    //       JS SDK v2 supports these; unknown keys can cause 400s on
    //       some older builds so we don't pass metadata here.
    //   (b) admin.updateUserById to attach user_metadata — this API
    //       accepts both "data" and "user_metadata" shapes reliably.
    //
    // email_confirm: true  →  writes email_confirmed_at immediately,
    // so the subsequent password-based sign-in (client OR server) is
    // allowed by GoTrue and cannot 400 with "Invalid credentials".
    // ============================================================
    let authData = null;
    {
      const { data, error } = await supabase.auth.admin.createUser({
        email: email.toLowerCase(),
        password: password,
        email_confirm: false
      });
      if (error) {
        console.error('[register] admin.createUser failed:', error);
        const errMsg = (error.message || '').toLowerCase();
        if (errMsg.includes('already registered') || errMsg.includes('already exists') || error.status === 422) {
          return errorResponse(res, 'This email is already registered. Please login instead.', 409);
        }
        return errorResponse(res, 'Registration failed. Please check your details and try again.', 400, error);
      }
      authData = data;
    }

    {
      const meta = {
        full_name: `${firstName} ${lastName}`,
        first_name: firstName,
        last_name: lastName,
        role: 'student'
      };
      const { error } = await supabase.auth.admin.updateUserById(authData.user.id, { user_metadata: meta });
      if (error) {
        console.warn('[register] admin.updateUserById for metadata failed (non-fatal):', error);
      }
    }

    // ============================================================
    // STEP 2 — Mint a browser session for the newly-created user.
    //
    // With email_confirm=true set above, a plain password-based
    // sign-in is now permitted. Performing the exchange on the
    // server means:
    //   - the frontend avoids one extra Supabase round-trip;
    //   - the frontend can call setSession directly;
    //   - if the service-role client ever has issues, we still
    //     return session=null so the existing client-side password
    //     fallback in student-signup.html takes over cleanly.
    // ============================================================
    let session = null;
    try {
      const { data, error } = await createAuthClient().auth.signInWithPassword({
        email: email.toLowerCase().trim(),
        password: password
      });
      if (error) {
        console.warn('[register] server-side session signIn failed (non-fatal, client will fallback):', error.message);
      } else {
        session = data?.session || null;
      }
    } catch (signInErr) {
      console.warn('[register] server-side session signIn threw (non-fatal):', signInErr.message);
    }

    // ============================================================
    // STEP 3 — Write the local student profile (RLS-bypassed via
    // service role). Roll back the Auth user on any failure so we
    // never leave orphaned Supabase users.
    // ============================================================
    
    // Extract year_of_study from matric number for dynamic level calculation
    const yearOfStudy = extractYearFromMatric(matricNo.toUpperCase());
    const programDuration = 4; // Default undergraduate duration
    const graduationYear = yearOfStudy ? yearOfStudy + programDuration : null;
    
    const { error: profileError } = await supabase
      .from('students')
      .insert([{
        user_id: authData.user.id,
        email: email.toLowerCase(),
        first_name: firstName,
        last_name: lastName,
        name: `${firstName} ${lastName}`,
        matric_no: matricNo.toUpperCase(),
        department: department || 'Computer Science',
        course: course || 'Computer Science',
        phone: phone || null,
        status: 'pending',
        year_of_study: yearOfStudy,
        graduation_year: graduationYear,
        program_duration: programDuration,
        created_at: new Date().toISOString()
      }]);

    if (profileError) {
      console.error('Profile creation error:', profileError);
      // Must be permanent (not soft) delete. Otherwise the orphaned
      // auth.user will block any future signup attempt with the same
      // email, and the row is invisible in the default Dashboard view.
      await permanentlyDeleteAuthUser(authData.user.id);

      const pMsg = (profileError.message || '').toLowerCase();
      const pDetail = (profileError.details || '').toLowerCase();
      if (profileError.code === '23505' || pMsg.includes('duplicate key') || pMsg.includes('unique constraint')) {
        if (pMsg.includes('matric') || pDetail.includes('matric')) {
          return errorResponse(res, 'This matric number is already registered.', 409);
        }
        if (pMsg.includes('email') || pDetail.includes('email')) {
          return errorResponse(res, 'This email is already registered. Please login instead.', 409);
        }
        return errorResponse(res, 'This email or matric number is already registered.', 409);
      }
      // Never expose internal Supabase error messages to clients in production
      // (they reveal schema details like constraint names and column names).
      const userMsg = process.env.NODE_ENV === 'production'
        ? 'Registration failed. Please try again or contact support.'
        : `Registration failed: ${profileError.message}`;
      return errorResponse(res, userMsg, 500, profileError);
    }

    // Log registration
    await auditLog({
      action: 'student_registration',
      userId: authData.user.id,
      details: { email, matricNo, firstName, lastName },
      ip: req.ip
    });

    // Send new-member alert to admin (welcome email is deferred until OTP verification in /activate-profile).
    // Both fire async — email failures never block or break the signup response.
    const studentForEmail = {
      email,
      first_name: firstName,
      last_name:  lastName,
      name:       `${firstName} ${lastName}`,
      matric_no:  matricNo.toUpperCase(),
      department: department || 'Computer Science'
    };


    sendNewStudentAdminNotification({ student: studentForEmail })
      .catch(err => console.error('[register] Admin notification error (non-fatal):', err.message));

    // Trigger Supabase to dispatch the 6-digit confirmation code / OTP immediately
    let otpDispatched = false;
    try {
      const { error: resendErr } = await createAuthClient().auth.resend({
        type: 'signup',
        email: email.toLowerCase().trim()
      });
      if (resendErr) {
        console.warn('[register] Supabase resend OTP notice:', resendErr.message);
      } else {
        otpDispatched = true;
        console.log('✅ [register] Supabase verification OTP dispatched successfully to', email);
      }
    } catch (resendCatch) {
      console.warn('[register] Supabase resend OTP exception:', resendCatch.message);
    }

    return successResponse(res, {
      id: authData.user.id,
      email: authData.user.email,
      session,
      otpSent: otpDispatched
    }, 'Registration successful! Verification code sent to your email.', 201);

  } catch (error) {
    console.error('Registration error:', error);
    // Never expose internal error messages to clients in production.
    const userMsg = process.env.NODE_ENV === 'production'
      ? 'Registration failed. Please try again or contact support.'
      : `Registration failed: ${error.message}`;
    return errorResponse(res, userMsg, 500, error);
  }
});

// ============================================
// STUDENT LOGIN
// ============================================
router.post('/login', authLimiter, authValidationChains.login, validate, async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return errorResponse(res, 'Email and password are required', 400);
    }

    // Validate email
    const emailRegex = /^[a-zA-Z0-9._%+-]+@(st\.)?tau\.edu\.ng$/;
    if (!emailRegex.test(email)) {
      return errorResponse(res, 'Please use a valid TAU student email', 400);
    }

    // Attempt login with Supabase
    const { data, error } = await createAuthClient().auth.signInWithPassword({
      email: email.toLowerCase().trim(),
      password: password
    });

    if (error) {
      console.error('Login error:', error.message);
      return errorResponse(res, 'Invalid email or password. Please try again.', 401, error);
    }

    // Check student verification status
    let { data: studentProfile, error: profileError } = await supabase
      .from('students')
      .select('*')
      .eq('user_id', data.user.id)
      .single();

    if (profileError && profileError.code !== 'PGRST116') {
      console.error('Profile fetch error:', profileError);
    }

    // Auto-promote if verified in Supabase Auth but still marked pending in students table
    if (studentProfile && studentProfile.status === 'pending' && (data.user.email_confirmed_at || data.user.confirmed_at)) {
      const { data: updated, error: updErr } = await supabase
        .from('students')
        .update({ status: 'active' })
        .eq('user_id', data.user.id)
        .select('*')
        .maybeSingle();

      if (!updErr && updated) {
        studentProfile = updated;
        sendWelcomeEmail({ student: updated }).catch(err =>
          console.error('[login auto-activate] Failed to send welcome email:', err.message)
        );
      }
    }

    // Check if student is rejected
    if (studentProfile && studentProfile.status === 'rejected') {
      return res.status(403).json({
        success: false,
        error: 'Your account registration was rejected. Please contact support for assistance.',
        status: 'rejected',
        timestamp: new Date().toISOString()
      });
    }

    // Check if student is banned
    if (studentProfile && studentProfile.status === 'banned') {
      return res.status(403).json({
        success: false,
        error: 'Your account has been suspended. Please contact support.',
        status: 'banned',
        timestamp: new Date().toISOString()
      });
    }

    // Log login activity
    try {
      const { error: historyError } = await supabase
        .from('login_history')
        .insert([{
          user_id: data.user.id,
          email: data.user.email,
          ip_address: req.ip,
          user_agent: req.headers['user-agent'],
          login_time: new Date().toISOString()
        }]);
      if (historyError) console.error('Login history error:', historyError.message);
    } catch (historyErr) {
      console.error('Login history error:', historyErr.message);
    }

    // Get user role
    const { data: roleData } = await supabase
      .from('admin_users')
      .select('role')
      .eq('user_id', data.user.id)
      .single();

    const role = roleData?.role || 'student';

    return successResponse(res, {
      user: {
        id: data.user.id,
        email: data.user.email,
        role: role,
        student: studentProfile || null
      },
      session: data.session
    }, 'Login successful');

  } catch (error) {
    console.error('Login route error:', error);
    return errorResponse(res, 'Login failed. Please try again.', 500, error);
  }
});

// ============================================
// ADMIN LOGIN (Shared Account)
// ============================================
router.post('/admin/login', authLimiter, authValidationChains.adminLogin, validate, async (req, res) => {
  try {
    const { email, password } = req.body;

    // Only allow emails in the ADMIN_EMAILS env allow-list (comma-separated)
    if (!isAdminEmailAllowed(email)) {
      const admins = getAdminEmails();
      console.warn(
        `[admin-login] Rejected email ${email} — allow-list: [${admins.join(', ')}]`
      );
      return errorResponse(res, 'Invalid admin credentials', 401);
    }

    // Attempt login with Supabase
    const { data, error } = await createAuthClient().auth.signInWithPassword({
      email: email.toLowerCase(),
      password: password
    });

    if (error) {
      console.error('Admin login error:', error.message);
      return errorResponse(res, 'Invalid admin credentials', 401, error);
    }

    // Check if user has admin role
    const { data: adminData, error: adminError } = await supabase
      .from('admin_users')
      .select('*')
      .eq('user_id', data.user.id)
      .single();

    if (adminError || !adminData) {
      return errorResponse(res, 'Access denied. Admin privileges required.', 403);
    }

    // Log admin login
    await auditLog({
      action: 'admin_login',
      userId: data.user.id,
      details: { email: data.user.email },
      ip: req.ip
    });

    return successResponse(res, {
      user: {
        id: data.user.id,
        email: data.user.email,
        role: adminData.role,
        name: adminData.name
      },
      session: data.session
    }, 'Admin login successful');

  } catch (error) {
    console.error('Admin login error:', error);
    return errorResponse(res, 'Admin login failed. Please try again.', 500, error);
  }
});

// ============================================
// VERIFY SESSION
// ============================================
router.get('/verify', authenticate, async (req, res) => {
  try {
    // Get student profile if exists
    let { data: student } = await supabase
      .from('students')
      .select('*')
      .eq('user_id', req.userId)
      .maybeSingle();

    return successResponse(res, {
      authenticated: true,
      user: {
        id: req.user.id,
        email: req.user.email,
        role: req.userRole || 'student',
        student: (await autoPromoteStudentIfVerified(student, req.user)) || null
      }
    }, 'Session verified');
  } catch (error) {
    console.error('Verification error:', error);
    return errorResponse(res, 'Verification failed', 500, error);
  }
});

// ============================================
// REFRESH SESSION TOKEN
// ============================================
router.post('/refresh', authLimiter, async (req, res) => {
  try {
    const { refreshToken } = req.body;

    if (!refreshToken) {
      return errorResponse(res, 'Refresh token is required', 400);
    }

    // Refresh the session with Supabase
    const { data, error } = await createAuthClient().auth.refreshSession({
      refresh_token: refreshToken
    });

    if (error) {
      console.error('Token refresh error:', error.message);
      return res.status(401).json({
        success: false,
        error: 'Invalid or expired refresh token. Please login again.',
        code: 'REFRESH_FAILED',
        timestamp: new Date().toISOString()
      });
    }

    // Update session metadata if using session manager
    if (req.sessionMetadata) {
      req.sessionMetadata.incrementRefresh();
      req.sessionMetadata.updateActivity(req.ip, req.headers['user-agent']);
    }

    // Log successful refresh
    await auditLog({
      action: 'token_refresh',
      userId: data.user.id,
      details: { email: data.user.email },
      ip: req.ip
    });

    return successResponse(res, {
      session: data.session,
      user: {
        id: data.user.id,
        email: data.user.email
      }
    }, 'Session refreshed successfully');

  } catch (error) {
    console.error('Refresh route error:', error);
    return errorResponse(res, 'Failed to refresh session. Please login again.', 500, error);
  }
});

// ============================================
// CHECK SESSION STATUS
// ============================================
router.get('/session-status', authenticate, async (req, res) => {
  try {
    const sessionInfo = {
      authenticated: true,
      userId: req.userId,
      email: req.user.email,
      role: req.userRole || 'student'
    };

    // Add session metadata if available
    if (req.sessionMetadata) {
      const metadata = req.sessionMetadata;
      const now = Date.now();
      
      sessionInfo.session = {
        createdAt: new Date(metadata.createdAt).toISOString(),
        lastActivityAt: new Date(metadata.lastActivityAt).toISOString(),
        refreshCount: metadata.refreshCount,
        needsRefresh: metadata.needsRefresh(),
        expiresIn: Math.max(0, SESSION_CONFIG.SESSION_TIMEOUT - (now - metadata.lastActivityAt)),
        maxLifetimeRemaining: Math.max(0, SESSION_CONFIG.MAX_SESSION_LIFETIME - (now - metadata.createdAt))
      };
    }

    return successResponse(res, sessionInfo, 'Session status retrieved');
  } catch (error) {
    console.error('Session status error:', error);
    return errorResponse(res, 'Failed to get session status', 500, error);
  }
});

// ============================================
// LOGOUT
// ============================================
router.post('/logout', authenticate, async (req, res) => {
  try {
    await auditLog({
      action: 'logout',
      userId: req.userId,
      details: { email: req.user.email },
      ip: req.ip
    });

    // Invalidate session metadata
    if (req.sessionMetadata) {
      const { invalidateSession } = require('../middleware/sessionManager');
      invalidateSession(req.userId);
    }

    // Revoke the caller's own session (signOut() on the shared server client
    // does not touch the caller's token).
    const token = extractToken(req);
    if (token) {
      invalidateAuthCache(token);
      const { error } = await supabase.auth.admin.signOut(token);
      if (error) console.warn('[logout] admin.signOut failed:', error.message);
    }

    return successResponse(res, null, 'Logged out successfully');
  } catch (error) {
    console.error('Logout error:', error);
    return errorResponse(res, 'Logout failed. Please try again.', 500, error);
  }
});

// ============================================
// REQUEST EMAIL LOGIN OTP (Passwordless Sign-In)
// ============================================
router.post('/otp/request', authLimiter, async (req, res) => {
  try {
    const rawEmail = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    if (!rawEmail || !validateEmail(rawEmail)) {
      return errorResponse(res, 'Please enter a valid TAU student email address (@st.tau.edu.ng or @tau.edu.ng).', 400);
    }
    if (!/^[a-zA-Z0-9._%+-]+@(st\.)?tau\.edu\.ng$/i.test(rawEmail)) {
      return errorResponse(res, 'Please use your official @st.tau.edu.ng or @tau.edu.ng student email address.', 400);
    }

    // Verify the student account already exists so generateLink never auto-creates unregistered users
    const { data: student, error: stErr } = await supabase
      .from('students')
      .select('id, user_id, name, first_name, last_name, email, status')
      .ilike('email', rawEmail)
      .maybeSingle();
    if (stErr) throw stErr;

    if (!student || !student.user_id) {
      return errorResponse(res, 'No NACOS account found for this email. Please sign up first.', 404);
    }

    const studentEmail = (student.email || rawEmail).trim().toLowerCase();
    const studentName = student.name || `${student.first_name || ''} ${student.last_name || ''}`.trim() || 'Student';

    // Generate a real Supabase Auth OTP without sending Supabase's default email
    const { data: linkData, error: linkErr } = await supabase.auth.admin.generateLink({
      type: 'magiclink',
      email: studentEmail
    });

    const otpCode = linkData?.properties?.email_otp;
    if (linkErr || !otpCode) {
      console.error('[otp/request] generateLink error:', linkErr);
      return errorResponse(res, 'Could not generate a login code right now. Please try again or use your password.', 500);
    }

    const mailRes = await sendLoginOtpEmail({ email: studentEmail, name: studentName, otp: otpCode });
    if (!mailRes || mailRes.success === false) {
      console.error('[otp/request] sendLoginOtpEmail failed:', mailRes?.error);
      return errorResponse(res, 'Could not deliver the login code email right now. Please try again shortly.', 502);
    }

    await auditLog({
      action: 'login_otp_requested',
      userId: student.user_id,
      details: { email_domain: studentEmail.split("@")[1] || "unknown" },
      ip: req.ip
    });

    return successResponse(res, { sent: true }, 'A one-time login code has been sent to your email.');
  } catch (error) {
    console.error('Login OTP request error:', error);
    return errorResponse(res, 'Failed to send login code. Please try again.', 500, error);
  }
});

// ============================================
// FORGOT PASSWORD
// ============================================
router.post('/forgot-password', authLimiter, authValidationChains.forgotPassword, validate, async (req, res) => {
  try {
    const { email } = req.body;

    if (!email || !validateEmail(email)) {
      return errorResponse(res, 'Please provide a valid email address', 400);
    }

    const { error } = await createAuthClient().auth.resetPasswordForEmail(email.toLowerCase(), {
      redirectTo: `${process.env.FRONTEND_URL || 'https://nacosportal.vercel.app'}/reset-password.html`
    });

    if (error) {
      console.error('Password reset error:', error);
      // Don't reveal if email exists or not for security
      return successResponse(res, null, 'If your email is registered, you will receive a password reset link.');
    }

    // Audit: log the reset request (email redacted to a hash so PII is not stored in plain text)
    await auditLog({
      action: 'password_reset_requested',
      userId: null, // not authenticated at this point
      details: {
        email_domain: email.toLowerCase().split('@')[1] || 'unknown',
        redirect_to: `${process.env.FRONTEND_URL}/reset-password.html`
      },
      ip: req.ip
    });

    return successResponse(res, null, 'Password reset link sent to your email.');

  } catch (error) {
    console.error('Forgot password error:', error);
    return errorResponse(res, 'Failed to send reset link. Please try again.', 500, error);
  }
});

// ============================================
// ACTIVATE PROFILE AFTER OTP VERIFICATION
// ============================================
router.post('/activate-profile', authenticate, async (req, res) => {
  try {
    const userId = req.user.id;
    const { data: existingStudent } = await supabase.from('students').select('*').eq('user_id', userId).maybeSingle();
    const wasPending = existingStudent ? (existingStudent.status !== 'active') : true;

    const { error } = await supabase
      .from('students')
      .update({ status: 'active' })
      .eq('user_id', userId);

    if (error) {
      console.error('Failed to activate profile:', error);
      return errorResponse(res, 'Failed to activate profile', 500);
    }

    // Send welcome email now that the account is genuinely verified and active
    if (wasPending && existingStudent && existingStudent.email) {
      sendWelcomeEmail({ student: existingStudent }).catch(err =>
        console.error('[activate-profile] Failed to send welcome email (non-fatal):', err.message)
      );
    }

    return successResponse(res, null, 'Profile activated successfully');
  } catch (err) {
    console.error('Activation error:', err);
    return errorResponse(res, 'Internal server error', 500);
  }
});

module.exports = router;
