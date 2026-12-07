// backend/services/email.js
const nodemailer = require('nodemailer');
const QRCode = require('qrcode');
const { supabase } = require('../config/supabase');
const { formatPrizePool: formatPrizeText } = require('../utils/prizeFormat');
const { recordEmailSend } = require('../utils/emailUsage');

// ============================================
// INITIALIZE NODEMAILER (SMTP)
// ============================================

const SMTP_HOST = process.env.SMTP_HOST;
const SMTP_PORT = process.env.SMTP_PORT || 465;
const SMTP_USER = process.env.SMTP_USER;
const SMTP_PASS = process.env.SMTP_PASS;
const RAW_EMAIL_FROM = (process.env.EMAIL_FROM || 'nacos@tau.edu.ng').trim();
const EMAIL_FROM_MATCH = RAW_EMAIL_FROM.match(/<([^>]+)>/);
const EMAIL_FROM = (EMAIL_FROM_MATCH ? EMAIL_FROM_MATCH[1] : RAW_EMAIL_FROM).replace(/^["']|["']$/g, '').trim();
const FRONTEND_URL = (process.env.FRONTEND_URL || 'https://nacosportal.vercel.app').replace(/\/$/, '');

const OAUTH_CLIENT_ID = process.env.OAUTH_CLIENT_ID;
const OAUTH_CLIENT_SECRET = process.env.OAUTH_CLIENT_SECRET;
const OAUTH_REFRESH_TOKEN = process.env.OAUTH_REFRESH_TOKEN;

let transporter = null;

if (OAUTH_CLIENT_ID && OAUTH_CLIENT_SECRET && OAUTH_REFRESH_TOKEN && SMTP_USER) {
    // USE GMAIL API (OAUTH2) - Bypasses Render SMTP blocking
    transporter = nodemailer.createTransport({
        service: 'gmail',
        auth: {
            type: 'OAuth2',
            user: SMTP_USER,
            clientId: OAUTH_CLIENT_ID,
            clientSecret: OAUTH_CLIENT_SECRET,
            refreshToken: OAUTH_REFRESH_TOKEN
        }
    });
    console.log('✅ Gmail API (OAuth2) email provider initialized');
} else if (SMTP_HOST && SMTP_USER && SMTP_PASS) {
    // FALLBACK TO STANDARD SMTP
    transporter = nodemailer.createTransport({
        pool: true,
        maxConnections: 1,
        host: SMTP_HOST,
        port: Number(SMTP_PORT),
        secure: String(SMTP_PORT) === '465',
        family: 4,
        auth: {
            user: SMTP_USER,
            pass: SMTP_PASS,
        },
    });
    console.log('✅ Standard SMTP email provider initialized');
} else {
    console.log('⚠️ Email credentials not fully set, email sending disabled');
}

// ============================================
// SEND SINGLE / BATCH EMAIL
// ============================================

async function getGmailAccessToken() {
    const response = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            client_id: OAUTH_CLIENT_ID,
            client_secret: OAUTH_CLIENT_SECRET,
            refresh_token: OAUTH_REFRESH_TOKEN,
            grant_type: 'refresh_token'
        })
    });
    const data = await response.json();
    if (!data.access_token) throw new Error('Failed to generate Gmail Access Token: ' + JSON.stringify(data));
    return data.access_token;
}

async function sendEmail({ to, bcc, subject, html, text, attachments }) {
    let mailOptions = null;
    try {
        mailOptions = {
            from: `NACOS TAU <${EMAIL_FROM}>`,
            replyTo: process.env.ADMIN_EMAIL || EMAIL_FROM,
            subject: subject,
            html: html,
            text: text || (html ? html.replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim() : ''),
        };
        if (Array.isArray(attachments) && attachments.length) mailOptions.attachments = attachments;

        if (bcc) {
            mailOptions.to = EMAIL_FROM;
            mailOptions.bcc = Array.isArray(bcc) ? bcc : [bcc];
        } else if (to) {
            mailOptions.to = Array.isArray(to) ? to.join(', ') : to;
        }

        const isOAuth = OAUTH_CLIENT_ID && OAUTH_CLIENT_SECRET && OAUTH_REFRESH_TOKEN;

        if (!transporter && !isOAuth) {
            console.log('⚠️ Email not sent - SMTP/OAuth not initialized');
            return { success: false, error: 'Email Provider not initialized' };
        }

        let info;
        const recipientCount = bcc ? (Array.isArray(bcc) ? bcc.length : 1) : (Array.isArray(to) ? to.length : 1);

        if (isOAuth) {
            // 1. Generate Raw MIME string using a dummy Nodemailer compiler
            const compiler = nodemailer.createTransport({ streamTransport: true });
            const mailObj = await compiler.sendMail(mailOptions);
            const chunks = [];
            for await (const chunk of mailObj.message) {
                chunks.push(chunk);
            }
            const rawMessage = Buffer.concat(chunks).toString('base64url'); // Base64URL required by Google API

            // 2. Fetch fresh Access Token
            const accessToken = await getGmailAccessToken();

            // 3. Send over HTTPS (Bypasses Port 465/587 completely!)
            const response = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${accessToken}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({ raw: rawMessage })
            });
            
            const result = await response.json();
            if (!response.ok) throw new Error('Gmail API Error: ' + JSON.stringify(result));
            
            info = { messageId: result.id };
        } else {
            // Standard SMTP Fallback
            info = await transporter.sendMail(mailOptions);
        }

        console.log(`✅ Email sent to ${recipientCount} recipient(s) [ID: ${info.messageId}]`);
        // Count it towards the Gmail daily limit meter (never blocks or throws).
        await recordEmailSend({ to: mailOptions.to, bcc: mailOptions.bcc, subject, ok: true });
        return { success: true, data: info };

    } catch (error) {
        console.error('❌ Email send error:', error);
        if (mailOptions) await recordEmailSend({ to: mailOptions.to, bcc: mailOptions.bcc, subject, ok: false, error: error && error.message });
        throw error;
    }
}

// ============================================
// STUDENT FILTERING & TARGETING HELPERS
// ============================================

/**
 * Normalizes level representation into standard '100', '200', '300', '400'.
 * Handles numbers (1, 2, 3, 4, 100, 200...) and strings ("300L", "300 Level", "year 3").
 */
function normalizeLevel(val) {
    if (val === undefined || val === null) return null;
    const str = String(val).toLowerCase().replace(/level|lvl|year/gi, '').trim();
    if (str === '1' || str === '100') return '100';
    if (str === '2' || str === '200') return '200';
    if (str === '3' || str === '300') return '300';
    if (str === '4' || str === '400') return '400';
    const match = str.match(/(100|200|300|400)/);
    return match ? match[1] : str;
}

/**
 * Normalizes department string into canonical departmental names.
 */
function normalizeDepartment(val) {
    if (!val) return '';
    const str = String(val).toLowerCase().trim();
    if (str.includes('software') || str === 'se' || str === 'sen') return 'Software Engineering';
    if (str.includes('computer') || str === 'cs' || str === 'csc') return 'Computer Science';
    if (str.includes('cyber')) return 'Cybersecurity';
    if (str.includes('info') || str === 'it') return 'Information Technology';
    return val.trim();
}

/**
 * Checks if a single student record matches a specific audience combo or filter.
 *
 * targetFilter can be:
 * - null / undefined / 'all' -> matches everyone
 * - Object:
 *    - audiences / combos: array of combo objects/strings:
 *        [ { level: '300', department: 'Computer Science' }, { level: '200', department: 'Software Engineering' } ]
 *        or ["300 Computer Science", "200 Software Engineering", "300 CS", "200 SE"]
 *    - levels: array of strings/numbers or single level: ['300', '200']
 *    - departments: array of strings or single department: ['Computer Science']
 */
function matchesTargetFilter(student, targetFilter) {
    if (!targetFilter || targetFilter === 'all') return true;

    const studentLevel = normalizeLevel(student.current_level || student.year_of_study || student.level);
    const studentDept = normalizeDepartment(student.department || student.course);

    // 1. Combo array (audiences / combos / targetCombos)
    const audiences = targetFilter.audiences || targetFilter.combos || targetFilter.targetCombos;
    if (Array.isArray(audiences) && audiences.length > 0) {
        return audiences.some(item => {
            if (!item) return false;

            let targetLevel = null;
            let targetDept = null;

            if (typeof item === 'object') {
                targetLevel = normalizeLevel(item.level);
                targetDept = item.department ? normalizeDepartment(item.department) : null;
            } else if (typeof item === 'string') {
                targetLevel = normalizeLevel(item);
                targetDept = normalizeDepartment(item);
            }

            const levelMatches = !targetLevel || targetLevel === studentLevel;
            const deptMatches = !targetDept || targetDept === studentDept;

            return levelMatches && deptMatches;
        });
    }

    // 2. Direct levels & departments filtering
    const rawLevels = targetFilter.levels || (targetFilter.level ? [targetFilter.level] : null);
    const rawDepts = targetFilter.departments || (targetFilter.department ? [targetFilter.department] : null);

    const targetLevels = Array.isArray(rawLevels) ? rawLevels.map(normalizeLevel).filter(Boolean) : null;
    const targetDepts = Array.isArray(rawDepts) ? rawDepts.map(normalizeDepartment).filter(Boolean) : null;

    const levelMatches = !targetLevels || targetLevels.length === 0 || targetLevels.includes(studentLevel);
    const deptMatches = !targetDepts || targetDepts.length === 0 || targetDepts.includes(studentDept);

    return levelMatches && deptMatches;
}

// ============================================
// GET ALL ACTIVE STUDENTS (WITH OPTIONAL FILTER)
// ============================================

async function getActiveStudents(targetFilter = null) {
    try {
        // Query from view if available, fallback to students table
        let queryResult = await supabase
            .from('students_with_current_level')
            .select('email, name, matric_no, user_id, department, course, current_level, year_of_study, status')
            .or('status.eq.active,status.is.null');

        if (queryResult.error) {
            // Fallback to students table directly
            queryResult = await supabase
                .from('students')
                .select('email, name, matric_no, user_id, department, course, year_of_study, status')
                .or('status.eq.active,status.is.null');
        }

        if (queryResult.error) throw queryResult.error;

        const rawList = queryResult.data || [];

        // Ensure valid unique email addresses
        const seen = new Set();
        const valid = [];
        for (const s of rawList) {
            if (s && s.email && s.email.includes('@')) {
                const cleanEmail = s.email.toLowerCase().trim();
                if (!seen.has(cleanEmail)) {
                    seen.add(cleanEmail);
                    valid.push(s);
                }
            }
        }

        // Apply target filter if provided
        if (targetFilter && targetFilter !== 'all') {
            const filtered = valid.filter(student => matchesTargetFilter(student, targetFilter));
            console.log(`📊 Filtered active students: ${filtered.length}/${valid.length} matched criteria`, targetFilter);
            return filtered;
        }

        console.log(`📊 Found ${valid.length} active students for broadcast`);
        return valid;
    } catch (error) {
        console.error('❌ Get students error:', error);
        return [];
    }
}

// ============================================
// SEND BULK EMAIL TO STUDENTS (BCC BATCHES)
// ============================================

async function sendBulkEmail({ subject, html, text, targetFilter = null }) {
    try {
        const students = await getActiveStudents(targetFilter);

        if (students.length === 0) {
            console.log('⚠️ No active students matched the target criteria');
            return { success: true, message: 'No students matched target criteria', count: 0 };
        }

        const emails = students.map(s => s.email.trim()).filter(Boolean);
        console.log(`📧 Broadcasting to ${emails.length} students (Target: ${JSON.stringify(targetFilter || 'all')})`);

        // Batch size 50 with BCC protects student privacy & complies with SMTP rate limits
        const BATCH_SIZE = 50;
        const batches = [];
        for (let i = 0; i < emails.length; i += BATCH_SIZE) {
            batches.push(emails.slice(i, i + BATCH_SIZE));
        }

        console.log(`📦 Sending ${batches.length} batch(es)`);

        let successCount = 0;
        let errorCount = 0;

        // Record the broadcast before sending, then update it after every batch,
        // so Email Analytics shows it (with live counts) even if the run is cut short.
        let notificationId = null;
        try {
            const { data: row, error: insErr } = await supabase
                .from('notifications')
                .insert({
                    type: 'bulk_email',
                    subject,
                    recipient_count: students.length,
                    target_filter: targetFilter || 'all',
                    success_count: 0,
                    error_count: 0,
                    details: 'sending',
                    created_at: new Date().toISOString()
                })
                .select('id')
                .single();
            if (insErr) console.error('❌ Could not record broadcast start:', insErr.message);
            else notificationId = row && row.id;
        } catch (e) {
            console.error('❌ Could not record broadcast start:', e.message);
        }
        const saveProgress = async (status) => {
            if (!notificationId) return;
            try {
                await supabase.from('notifications')
                    .update({ success_count: successCount, error_count: errorCount, details: status })
                    .eq('id', notificationId);
            } catch (e) {
                console.error('❌ Could not update broadcast progress:', e.message);
            }
        };

        for (let i = 0; i < batches.length; i++) {
            const batch = batches[i];
            try {
                console.log(`📤 Sending batch ${i + 1}/${batches.length} (${batch.length} recipients)`);

                const result = await sendEmail({
                    bcc: batch,
                    subject,
                    html,
                    text
                });

                if (result.success) {
                    successCount += batch.length;
                } else {
                    console.error(`❌ Batch ${i + 1} failed:`, result.error);
                    errorCount += batch.length;
                }

                // 5-second interval between batches to respect rate limits
                if (i < batches.length - 1) {
                    await new Promise(resolve => setTimeout(resolve, 5000));
                }

            } catch (error) {
                console.error(`❌ Batch ${i + 1} threw an error:`, error);
                errorCount += batch.length;
            }
            if (i < batches.length - 1) await saveProgress('sending');
        }

        if (notificationId) {
            await saveProgress(errorCount > 0 ? `complete with ${errorCount} failed` : 'complete');
        } else {
            // Start record failed: fall back to a single summary row
            await logNotification({
                type: 'bulk_email',
                subject,
                recipient_count: students.length,
                target_filter: targetFilter || 'all',
                success_count: successCount,
                error_count: errorCount
            });
        }

        console.log(`✅ Email campaign complete: ${successCount} sent, ${errorCount} failed`);

        return {
            success: true,
            sent: successCount,
            failed: errorCount,
            total: students.length,
            targetFilter: targetFilter || 'all'
        };

    } catch (error) {
        console.error('❌ Bulk email error:', error);
        throw error;
    }
}

// ============================================
// LOG NOTIFICATION
// ============================================

async function logNotification(data) {
    try {
        const { error } = await supabase
            .from('notifications')
            .insert({
                ...data,
                created_at: new Date().toISOString()
            });

        if (error) {
            console.error('❌ Log notification error:', error);
        }
    } catch (error) {
        console.error('❌ Log notification error:', error);
    }
}

// ============================================
// EMAIL TEMPLATE BUILDER & TEMPLATES
// ============================================

function formatNaira(amount) {
    if (amount === null || amount === undefined || amount === '') return '₦0';
    const num = Number(String(amount).replace(/[^0-9.-]+/g, ''));
    if (isNaN(num)) return `₦${amount}`;
    return '₦' + num.toLocaleString('en-NG', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
}

// Formats every naira amount inside free-text prize descriptions
// ("N300,000 (1st: 150k)" -> "₦300,000 (1st: ₦150,000)"). Shared with the frontend.
function formatPrizePool(prize) {
    return formatPrizeText(prize, { fallback: 'Prizes & Recognition' });
}

function renderBaseLayout({
    headerBadge,
    headerTitle,
    headerSubtitle,
    contentTitle,
    metaRows = [],
    extraHtml = '',
    buttonText,
    buttonUrl,
    noticeText
}) {
    const rowsHtml = metaRows.map(row => `
        <tr>
            <td style="padding: 10px 14px; font-weight: 600; color: #4a5568; width: 35%; border-bottom: 1px solid #edf2f7; font-size: 13px;">${row.label}</td>
            <td style="padding: 10px 14px; color: #1a202c; border-bottom: 1px solid #edf2f7; font-size: 14px;">${row.value}</td>
        </tr>
    `).join('');

    return `
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${headerTitle}</title>
    <style>
        body { margin: 0; padding: 0; background-color: #f4f7f6; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #2d3748; line-height: 1.6; }
        .wrapper { width: 100%; background-color: #f4f7f6; padding: 30px 15px; box-sizing: border-box; }
        .card { max-width: 600px; margin: 0 auto; background: #ffffff; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 20px rgba(0,0,0,0.06); border: 1px solid #e2e8f0; }
        .header { background: linear-gradient(135deg, #157a09 0%, #136308 100%); padding: 32px 24px; text-align: center; color: #ffffff; }
        .badge-pill { display: inline-block; background: rgba(255,255,255,0.22); padding: 4px 14px; border-radius: 20px; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 1px; color: #ffffff; margin-bottom: 10px; }
        .header h1 { margin: 0; font-size: 22px; font-weight: 700; color: #ffffff; }
        .header p { margin: 6px 0 0; font-size: 13px; opacity: 0.92; color: #e8f5e9; }
        .body-content { padding: 32px 28px; }
        .title { color: #0f172a; font-size: 19px; font-weight: 700; margin: 0 0 16px; }
        .info-table { width: 100%; border-collapse: collapse; margin: 18px 0; background: #f8fafc; border-radius: 8px; overflow: hidden; }
        .badge { display: inline-block; padding: 3px 9px; border-radius: 6px; font-size: 12px; font-weight: 600; background: #e8f5e9; color: #157a09; }
        .badge-prize { background: #fef3c7; color: #b45309; font-weight: 700; font-size: 12px; }
        .badge-alert { background: #fee2e2; color: #b91c1c; font-weight: 600; font-size: 12px; }
        .desc-box { background: #f8fafc; border-left: 4px solid #157a09; padding: 12px 16px; margin: 18px 0; font-size: 14px; color: #4a5568; border-radius: 0 6px 6px 0; line-height: 1.5; }
        .btn-wrapper { text-align: center; margin: 28px 0 16px; }
        .btn { display: inline-block; background-color: #157a09; color: #ffffff !important; padding: 13px 30px; font-size: 14px; font-weight: 600; text-decoration: none; border-radius: 8px; box-shadow: 0 4px 12px rgba(27,140,12,0.3); }
        .footer { text-align: center; color: #718096; font-size: 12px; padding: 22px 20px 0; border-top: 1px solid #edf2f7; margin-top: 24px; }
        .footer p { margin: 4px 0; }
    </style>
</head>
<body>
    <div class="wrapper">
        <div class="card">
            <div class="header">
                ${headerBadge ? `<span class="badge-pill">${headerBadge}</span>` : ''}
                <h1>${headerTitle}</h1>
                ${headerSubtitle ? `<p>${headerSubtitle}</p>` : ''}
            </div>
            <div class="body-content">
                ${contentTitle ? `<h2 class="title">${contentTitle}</h2>` : ''}
                ${metaRows.length > 0 ? `<table class="info-table">${rowsHtml}</table>` : ''}
                ${extraHtml}
                <div class="btn-wrapper">
                    <a href="${buttonUrl}" class="btn" target="_blank">${buttonText}</a>
                </div>
                ${noticeText ? `<p style="color: #64748b; font-size: 13px; text-align: center; margin-top: 20px;">${noticeText}</p>` : ''}
                <div class="footer">
                    <p style="font-weight: 600; color: #475569;">Nigeria Association of Computing Students (NACOS)</p>
                    <p>Thomas Adewumi University Chapter • Oko-Irese, Kwara State</p>
                    <p style="color: #94a3b8; font-size: 11px; margin-top: 8px;">You received this notification because you are an active student member of NACOS TAU.</p>
                </div>
            </div>
        </div>
    </div>
</body>
</html>
    `;
}

function getEmailTemplate(type, data = {}) {
    const templates = {
        // 1. Past Question
        new_past_question: (item) => {
            const courseCode = item.course_code || 'Past Question';
            const courseName = item.course_name ? ` — ${item.course_name}` : '';
            const titleHtml = item.title ? `<p style="margin: 6px 0 0; color: #475569; font-size: 14px;"><strong>Title:</strong> ${item.title}</p>` : '';
            const level = item.level ? `${item.level} Level` : 'All Levels';
            const semester = item.semester || 'Semester Examination';
            const session = item.academic_session || item.year || '';
            const actionUrl = `${FRONTEND_URL}/past-questions.html`;

            const metaRows = [
                { label: 'Course Code', value: `<span class="badge">${courseCode}</span>` },
                ...(item.course_name ? [{ label: 'Course Title', value: item.course_name }] : []),
                { label: 'Level', value: `<span class="badge">${level}</span>` },
                { label: 'Semester', value: semester },
                ...(session ? [{ label: 'Session / Year', value: session }] : []),
            ];

            return renderBaseLayout({
                headerBadge: 'Past Exam Question',
                headerTitle: '📚 New Past Question Available',
                headerSubtitle: 'Study smart with official past exam materials',
                contentTitle: `${courseCode}${courseName}`,
                metaRows,
                extraHtml: titleHtml,
                buttonText: 'View & Download Past Question',
                buttonUrl: actionUrl,
                noticeText: 'Access all Computing and Software Engineering past questions directly on the NACOS portal.'
            });
        },

        // 2. Timetable
        new_timetable: (item) => {
            const title = item.title || 'Academic Schedule';
            const dept = item.department || 'Computing Sciences';
            const level = item.level ? `${item.level} Level` : 'All Levels';
            const semester = item.semester || 'Current Semester';
            const session = item.academic_session || '2026/2027';
            const actionUrl = `${FRONTEND_URL}/timetables.html`;
            const desc = item.description ? `<div class="desc-box">${item.description}</div>` : '';

            const metaRows = [
                { label: 'Department', value: dept },
                { label: 'Level', value: `<span class="badge">${level}</span>` },
                { label: 'Semester', value: semester },
                { label: 'Academic Session', value: session },
                ...(item.version ? [{ label: 'Version', value: `v${item.version}` }] : [])
            ];

            return renderBaseLayout({
                headerBadge: 'Academic Timetable',
                headerTitle: '📅 New Timetable Released',
                headerSubtitle: 'Check your schedule and never miss a lecture or exam',
                contentTitle: title,
                metaRows,
                extraHtml: desc,
                buttonText: 'View Timetable Schedule',
                buttonUrl: actionUrl,
                noticeText: 'Timetables are updated in real-time. Check the portal for any lecture hall changes.'
            });
        },

        // 3. Academic Resource
        new_resource: (item) => {
            const title = item.title || 'Academic Resource';
            const type = {
                'reference_material': 'Documentation',
                'tutorial': 'Tutorial',
                'lecture_note': 'Course',
                'past_question': 'Past Question'
            }[item.resource_type] || item.resource_type || 'Study Material';
            const course = item.course || 'All Courses';
            const actionUrl = `${FRONTEND_URL}/resources.html`;
            const desc = item.description ? `<div class="desc-box">${item.description}</div>` : '';

            const metaRows = [
                { label: 'Resource Type', value: `<span class="badge">${type}</span>` },
                { label: 'Course', value: course },
                ...(item.semester ? [{ label: 'Semester', value: item.semester }] : []),
                ...(item.author ? [{ label: 'Uploaded By / Author', value: item.author }] : [])
            ];

            return renderBaseLayout({
                headerBadge: 'Academic Resource',
                headerTitle: '📖 New Study Resource Available',
                headerSubtitle: 'Fresh lecture notes, syllabi, and reference materials are ready',
                contentTitle: title,
                metaRows,
                extraHtml: desc,
                buttonText: 'Access Academic Resources',
                buttonUrl: actionUrl,
                noticeText: 'Download course outlines, slides, and reference materials directly from the portal.'
            });
        },

        // 4. Career Path
        new_career_path: (item) => {
            const title = item.title || 'Career Path';
            const category = item.category || 'Technology';
            const actionUrl = `${FRONTEND_URL}/career-paths.html`;
            const desc = item.description ? `<div class="desc-box">${item.description}</div>` : '';

            const skills = Array.isArray(item.skills) && item.skills.length
                ? item.skills.map(s => `<span class="badge" style="margin: 2px 4px 2px 0;">${s}</span>`).join(' ')
                : '';
            const tools = Array.isArray(item.tools) && item.tools.length
                ? item.tools.map(t => `<span class="badge" style="background:#e0f2fe; color:#0369a1; margin: 2px 4px 2px 0;">${t}</span>`).join(' ')
                : '';

            const metaRows = [
                { label: 'Domain / Category', value: `<span class="badge">${category}</span>` },
                ...(skills ? [{ label: 'Key Skills', value: skills }] : []),
                ...(tools ? [{ label: 'Essential Tools', value: tools }] : []),
                ...(item.salary_range ? [{ label: 'Salary Outlook', value: item.salary_range }] : [])
            ];

            return renderBaseLayout({
                headerBadge: 'Career Roadmap',
                headerTitle: '🚀 New Career Guide Added',
                headerSubtitle: 'Equip yourself for industry leadership and career growth',
                contentTitle: title,
                metaRows,
                extraHtml: desc,
                buttonText: 'Explore Career Roadmap',
                buttonUrl: actionUrl,
                noticeText: 'Learn the required skills, milestones, and recommended courses to break into this field.'
            });
        },

        // 5. Event
        new_event: (item) => {
            const title = item.title || 'NACOS Event';
            const eventType = item.event_type || 'Departmental Event';
            const dateStr = item.date ? new Date(item.date).toLocaleDateString('en-NG', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }) : 'TBA';
            const timeStr = item.time || 'TBA';
            const location = item.location || 'TAU Campus';
            const actionUrl = `${FRONTEND_URL}/events.html`;
            const desc = item.description ? `<div class="desc-box">${item.description}</div>` : '';

            const metaRows = [
                { label: 'Event Type', value: `<span class="badge">${eventType}</span>` },
                { label: 'Date', value: dateStr },
                { label: 'Time', value: timeStr },
                { label: 'Location / Venue', value: location },
                ...(item.requires_payment ? [{ label: 'Event Fee', value: item.payment_amount ? formatNaira(item.payment_amount) : 'Free' }] : [])
            ];

            return renderBaseLayout({
                headerBadge: 'Upcoming Event',
                headerTitle: '🎉 New Event Announced',
                headerSubtitle: 'Join fellow computing students and expand your horizons',
                contentTitle: title,
                metaRows,
                extraHtml: desc,
                buttonText: 'View Event Details',
                buttonUrl: actionUrl,
                noticeText: 'Mark your calendar and ensure your attendance for this event.'
            });
        },

        // 6. Hackathon / Pitchathon
        new_hackathon: (item) => {
            const title = item.title || 'Tech Challenge';
            const eventType = (item.event_type || 'Hackathon').toUpperCase();
            const mode = item.mode ? `${item.mode.charAt(0).toUpperCase() + item.mode.slice(1)}` : 'Hybrid';
            const prize = item.prize_pool ? `<span class="badge badge-prize">${formatPrizePool(item.prize_pool)}</span>` : 'Prizes & Recognition';
            const actionUrl = `${FRONTEND_URL}/hackathons.html`;
            const desc = item.description ? `<div class="desc-box">${item.description}</div>` : '';
            const tagline = item.tagline ? `<p style="margin: 0 0 12px; font-weight: 600; color: #157a09; font-size: 15px;">${item.tagline}</p>` : '';

            const deadlineStr = item.registration_deadline
                ? new Date(item.registration_deadline).toLocaleDateString('en-NG', { month: 'short', day: 'numeric', year: 'numeric' })
                : null;
            const dateRangeStr = item.start_date && item.end_date
                ? `${new Date(item.start_date).toLocaleDateString('en-NG', { month: 'short', day: 'numeric' })} – ${new Date(item.end_date).toLocaleDateString('en-NG', { month: 'short', day: 'numeric', year: 'numeric' })}`
                : null;

            const metaRows = [
                { label: 'Format', value: `<span class="badge">${mode}</span>` },
                { label: 'Prize Pool', value: prize },
                ...(dateRangeStr ? [{ label: 'Event Dates', value: dateRangeStr }] : []),
                ...(deadlineStr ? [{ label: 'Registration Deadline', value: `<span class="badge badge-alert">${deadlineStr}</span>` }] : []),
                ...(item.location ? [{ label: 'Venue / Platform', value: item.location }] : [])
            ];

            return renderBaseLayout({
                headerBadge: 'Tech Competition',
                headerTitle: `🏆 New ${eventType} Announced!`,
                headerSubtitle: 'Showcase your skills, build real projects, and win prizes',
                contentTitle: title,
                metaRows,
                extraHtml: tagline + desc,
                buttonText: 'Register Your Team Now',
                buttonUrl: actionUrl,
                noticeText: 'Form or join a team, pitch your solution, and compete for top prizes on the NACOS TAU platform.'
            });
        },

        // 7. General Announcement
        announcement: (item) => {
            const title = item.title || 'NACOS Announcement';
            const message = item.message ? `<div class="desc-box">${item.message}</div>` : '';
            const actionUrl = item.link || `${FRONTEND_URL}/index.html`;

            return renderBaseLayout({
                headerBadge: 'Announcement',
                headerTitle: '📢 Official NACOS Announcement',
                headerSubtitle: 'Important update from the Executive Council',
                contentTitle: title,
                metaRows: [],
                extraHtml: message,
                buttonText: 'Learn More on Portal',
                buttonUrl: actionUrl,
                noticeText: 'Stay informed with all official announcements and updates.'
            });
        }
    };

    return templates[type] ? templates[type](data) : (data.html || '');
}

// ============================================
// AUTOMATIC BROADCAST DISPATCHER
// ============================================

/**
 * Automatically triggers a background bulk broadcast email to all active students
 * when new content is published.
 *
 * Safe and non-blocking: Runs in Node's setImmediate, so HTTP callers return instantly.
 *
 * @param {string} contentType - One of: 'past_questions', 'timetables', 'academic_resources', 'career_paths', 'events', 'hackathons'
 * @param {object} itemData - The newly created database record
 */
function triggerAutoContentBroadcast(contentType, itemData, options = {}) {
    if (!itemData || typeof itemData !== 'object') return;

    // Do not notify for unpublished, explicitly inactive items, or when send_email is toggled off
    if (itemData.is_published === false || itemData.is_active === false || itemData.send_email === false || options.sendEmail === false || options.send_email === false) {
        console.log(`[AutoBroadcast] Skipped broadcast for inactive/unpublished item or email toggle off in ${contentType}`);
        return;
    }

    let templateType = '';
    let subject = '';
    let targetFilter = options.targetFilter || itemData.target_filter || null;

    switch (contentType) {
        case 'past_questions':
            templateType = 'new_past_question';
            subject = `📚 New Past Question: ${itemData.course_code || 'Course'} ${itemData.course_name ? '— ' + itemData.course_name : (itemData.title || '')}`.trim();
            // Automatically infer target audience from level and course code if not specified
            if (!targetFilter && itemData.level) {
                let inferredDept = itemData.department || null;
                const code = String(itemData.course_code || '').toUpperCase();
                if (!inferredDept) {
                    if (code.startsWith('SEN') || code.startsWith('SWE')) inferredDept = 'Software Engineering';
                    else if (code.startsWith('CSC') || code.startsWith('CMP')) inferredDept = 'Computer Science';
                }
                targetFilter = {
                    audiences: [{
                        level: itemData.level,
                        department: inferredDept
                    }]
                };
            }
            break;
        case 'timetables':
            templateType = 'new_timetable';
            subject = `📅 New Timetable: ${itemData.title || 'Academic Schedule Released'}`;
            // Automatically infer target audience from level & department if present
            if (!targetFilter && (itemData.level || itemData.department)) {
                targetFilter = {
                    audiences: [{
                        level: itemData.level || null,
                        department: itemData.department || null
                    }]
                };
            }
            break;
        case 'academic_resources':
            templateType = 'new_resource';
            subject = `📖 New Academic Resource: ${itemData.title || 'Study Material Available'}`;
            if (!targetFilter && (itemData.level || itemData.department)) {
                targetFilter = {
                    audiences: [{
                        level: itemData.level || null,
                        department: itemData.department || null
                    }]
                };
            }
            break;
        case 'career_paths':
            templateType = 'new_career_path';
            subject = `🚀 New Career Roadmap: ${itemData.title || 'Tech Career Guide'}`;
            break;
        case 'events':
            templateType = 'new_event';
            subject = `🎉 New Event: ${itemData.title || 'Upcoming NACOS Event'}`;
            break;
        case 'hackathons':
            templateType = 'new_hackathon';
            const typeUpper = (itemData.event_type || 'Competition').toUpperCase();
            const prizeSnippet = itemData.prize_pool ? ` (${formatPrizeText(itemData.prize_pool)})` : '';
            subject = `🏆 New ${typeUpper}: ${itemData.title || 'Challenge Announced'}${prizeSnippet}`;
            break;
        default:
            return;
    }

    // Run completely in background (fire-and-forget, non-blocking)
    setImmediate(async () => {
        try {
            console.log(`🚀 [AutoBroadcast] Preparing broadcast for ${contentType}: "${subject}" (Target: ${JSON.stringify(targetFilter || 'all')})`);
            const html = getEmailTemplate(templateType, itemData);
            const textSummary = itemData.description || itemData.tagline || itemData.title || subject;

            let res = await sendBulkEmail({
                subject,
                html,
                text: textSummary,
                targetFilter
            });

            // If targeted combo returned 0 matches, fallback gracefully to all active students
            if (res && res.count === 0 && targetFilter) {
                console.log(`[AutoBroadcast] No students matched inferred target. Retrying broadcast to all active students...`);
                res = await sendBulkEmail({
                    subject,
                    html,
                    text: textSummary,
                    targetFilter: null
                });
            }

            console.log(`✅ [AutoBroadcast] Broadcast finished for ${contentType}:`, res);
        } catch (err) {
            console.error(`❌ [AutoBroadcast] Broadcast failed for ${contentType}:`, err?.message || err);
        }
    });
}

// ============================================
// SEND WELCOME EMAIL (new student registration)
// ============================================
async function sendWelcomeEmail({ student }) {
    if (!student || !student.email) return;
    try {
        const firstName   = student.first_name || student.name?.split(' ')[0] || 'Student';
        const fullName    = student.name || `${student.first_name || ''} ${student.last_name || ''}`.trim() || 'Student';
        const matricNo    = student.matric_no || 'N/A';
        const department  = student.department || 'Computer Science';
        const dashboardUrl = `${FRONTEND_URL}/student-dashboard.html`;
        const portalUrl    = `${FRONTEND_URL}/index.html`;

        const metaRows = [
            { label: 'Full Name',   value: `<strong>${fullName}</strong>` },
            { label: 'Matric No',   value: `<code style="background:#f1f5f9; padding:2px 8px; border-radius:4px; font-size:13px; font-weight:700; color:#157a09;">${matricNo}</code>` },
            { label: 'Department',  value: department },
            { label: 'Email',       value: student.email },
            { label: 'Status',      value: `<span class="badge" style="background:#e8f5e9; color:#157a09; font-weight:700;">✓ Active</span>` },
        ];

        const extraHtml = `
            <div style="background: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 10px; padding: 18px 20px; margin: 20px 0;">
                <p style="margin: 0 0 10px; font-size: 15px; font-weight: 700; color: #166534;">🎉 You're now part of the NACOS TAU family!</p>
                <p style="margin: 0; font-size: 13.5px; color: #15803d; line-height: 1.6;">
                    As a member, you get access to past exam questions, course timetables, academic resources, 
                    hackathons, career paths, events, and the student networking directory.
                </p>
            </div>
            <p style="font-size: 14px; color: #475569; margin: 18px 0 4px; font-weight: 600;">What you can do on the portal:</p>
            <ul style="font-size: 13.5px; color: #4a5568; padding-left: 20px; line-height: 2; margin: 0 0 20px;">
                <li>📚 Download past questions &amp; lecture notes</li>
                <li>📅 View your class timetable</li>
                <li>🏆 Register for hackathons &amp; competitions</li>
                <li>💼 Explore career paths &amp; internships</li>
                <li>🎫 Register and pay for NACOS events</li>
                <li>🤝 Connect with fellow computing students</li>
            </ul>
        `;

        const html = renderBaseLayout({
            headerBadge:    'Welcome to NACOS TAU',
            headerTitle:    `Welcome, ${firstName}! 🎉`,
            headerSubtitle: 'Nigeria Association of Computing Students — TAU Chapter',
            contentTitle:   'Your account is ready',
            metaRows,
            extraHtml,
            buttonText:  'Go to My Dashboard',
            buttonUrl:   dashboardUrl,
            noticeText:  `Need help? Reach us at nacos@tau.edu.ng or visit <a href="${portalUrl}" style="color:#157a09;">nacosportal.vercel.app</a>`
        });

        const emailRes = await sendEmail({
            to:      student.email,
            subject: `🎉 Welcome to NACOS TAU, ${firstName}! Your account is active`,
            html,
            text: `Hi ${firstName},\n\nWelcome to the Nigeria Association of Computing Students, Thomas Adewumi University Chapter!\n\nYour account is now active.\nMatric No: ${matricNo}\nDepartment: ${department}\n\nVisit your dashboard: ${dashboardUrl}\n\nNACOS TAU Chapter`
        });

        try {
            await supabase.from('audit_logs').insert({
                action: 'welcome_email_sent',
                user_id: student.user_id || null,
                user_email: student.email,
                details: {
                    matric_no: matricNo,
                    department: department,
                    name: fullName
                },
                timestamp: new Date().toISOString()
            });
        } catch (auditErr) {
            console.error('[sendWelcomeEmail] Failed to log audit:', auditErr.message);
        }

        return emailRes;
    } catch (err) {
        console.error('[sendWelcomeEmail] Failed to send welcome email:', err.message);
    }
}

// ============================================
// SEND ADMIN NOTIFICATION (new student registration)
// ============================================
async function sendNewStudentAdminNotification({ student }) {
    try {
        const adminEmail  = process.env.ADMIN_EMAIL || 'nacos@tau.edu.ng';
        const fullName    = student.name || `${student.first_name || ''} ${student.last_name || ''}`.trim() || 'Student';
        const matricNo    = student.matric_no || 'N/A';
        const department  = student.department || 'Computer Science';
        const dateStr     = new Date().toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short' });
        const adminUrl    = `${FRONTEND_URL}/admin-dashboard.html`;

        const metaRows = [
            { label: 'Full Name',   value: `<strong>${fullName}</strong>` },
            { label: 'Email',       value: student.email },
            { label: 'Matric No',   value: `<code style="background:#f1f5f9; padding:2px 8px; border-radius:4px;">${matricNo}</code>` },
            { label: 'Department',  value: department },
            { label: 'Registered',  value: dateStr },
        ];

        const html = renderBaseLayout({
            headerBadge:    'New Registration',
            headerTitle:    '👤 New Student Registered',
            headerSubtitle: `${fullName} just created an account`,
            contentTitle:   'New member joined NACOS TAU',
            metaRows,
            extraHtml: `
                <div style="background:#f8fafc; border-left:4px solid #157a09; padding:12px 16px; margin:18px 0; font-size:14px; color:#334155; border-radius:0 6px 6px 0;">
                    This student self-registered through the NACOS portal. A verification code has been dispatched to their email.
                </div>
            `,
            buttonText:  'View Admin Dashboard',
            buttonUrl:   adminUrl,
            noticeText:  'NACOS TAU — Student Registration Notification'
        });

        const recipients = ['nacos@tau.edu.ng'];
        if (adminEmail && adminEmail !== 'nacos@tau.edu.ng') recipients.push(adminEmail);

        return await sendEmail({
            to:      recipients,
            subject: `👤 New Member: ${fullName} (${matricNo}) just registered`,
            html,
            text: `New student registered on NACOS TAU portal.\n\nName: ${fullName}\nEmail: ${student.email}\nMatric: ${matricNo}\nDepartment: ${department}\nTime: ${dateStr}\n\nNACOS TAU Portal`
        });
    } catch (err) {
        console.error('[sendNewStudentAdminNotification] Failed:', err.message);
    }
}

// ============================================
// SEND EVENT TICKET CONFIRMATION EMAIL
// ============================================
const escEmail = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** "FIFA × 2 (₦500 each)" lines for game orders, as HTML and as text. */
function gameLinesFor(games) {
    if (!Array.isArray(games) || !games.length) return null;
    const item = (g) => `${g.name} × ${g.plays}${g.unit_price != null ? ` (${formatNaira(g.unit_price)} each)` : ''}`;
    return {
        html: games.map(g => escEmail(item(g))).join('<br>'),
        text: games.map(item).join(', ')
    };
}

async function sendEventTicketEmail({ student, event, ticketNumber, payment, games = null }) {
    if (!student || !student.email || !event) return;
    try {
        const studentName = student.name || `${student.first_name || ''} ${student.last_name || ''}`.trim() || 'Student';
        const eventTitle = event.title || 'NACOS Event';
        const dateStr = event.date ? new Date(event.date).toLocaleDateString('en-NG', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }) : 'TBA';
        const timeStr = event.time || 'TBA';
        const locationStr = event.location || 'TAU Campus';
        const amountStr = payment?.amount ? formatNaira(payment.amount) : (event.payment_amount ? formatNaira(event.payment_amount) : 'Free');
        const refStr = payment?.transaction_id || payment?.reference || 'N/A';
        const ticketUrl = `${FRONTEND_URL}/events.html`;
        const qty = Math.max(1, parseInt(payment?.ticket_quantity, 10) || 1);
        const gameLines = gameLinesFor(games);
        const playsStr = `${qty} play${qty > 1 ? 's' : ''}`;
        const admitStr = gameLines ? playsStr : `Admits ${qty} ${qty > 1 ? 'people' : 'person'}`;
        const subtotalNum = Number(payment?.subtotal_amount ?? payment?.amount ?? 0);
        const serviceFeeNum = Number(payment?.service_fee || 0);
        const gatewayFeeNum = payment?.gateway_fee != null ? Number(payment.gateway_fee) : 0;
        const unitStr = qty > 1 && subtotalNum ? ` (${qty} × ${formatNaira(subtotalNum / qty)})` : '';
        const feeRows = [
            ...(serviceFeeNum > 0 ? [{ label: gameLines ? 'Plays' : 'Tickets', value: `${formatNaira(subtotalNum)}${gameLines ? '' : unitStr}` }, { label: 'Service Fee', value: formatNaira(serviceFeeNum) }] : []),
            ...(gatewayFeeNum > 0 ? [{ label: 'Bachs Processing Fee', value: `${formatNaira(gatewayFeeNum)} (paid at checkout)` }] : [])
        ];
        const feeText = (serviceFeeNum > 0 ? `\n${gameLines ? 'Plays' : 'Tickets'}: ${formatNaira(subtotalNum)}\nService Fee: ${formatNaira(serviceFeeNum)}` : '') +
            (gatewayFeeNum > 0 ? `\nBachs Processing Fee: ${formatNaira(gatewayFeeNum)}` : '');

        const metaRows = [
            { label: 'Ticket Number', value: `<strong style="font-size: 16px; color: #157a09; letter-spacing: 1px;">${ticketNumber}</strong>` },
            { label: 'Event', value: `<strong>${eventTitle}</strong>` },
            { label: 'Ticket Holder', value: studentName },
            ...(gameLines
                ? [{ label: 'Games', value: gameLines.html }, { label: 'Total Plays', value: `<strong>${qty}</strong>` }]
                : [{ label: 'Tickets', value: `<strong>${qty}</strong> &mdash; ${admitStr}` }]),
            ...(student.matric_no ? [{ label: 'Matric No', value: student.matric_no }] : []),
            { label: 'Date', value: dateStr },
            { label: 'Time', value: timeStr },
            { label: 'Location / Venue', value: locationStr },
            ...feeRows,
            { label: serviceFeeNum > 0 ? 'Total Paid' : 'Fee Paid', value: `<span class="badge" style="background:#e8f5e9; color:#157a09; font-weight:700;">${amountStr}</span>${serviceFeeNum > 0 || gameLines ? '' : unitStr}` },
            { label: 'Payment Reference', value: `<code style="background:#f1f5f9; padding:2px 6px; border-radius:4px; font-size:12px;">${refStr}</code>` }
        ];

        // The QR code goes inside the email as an inline image (cid:), so guests
        // can show it at the door straight from their inbox, even offline.
        let qrAttachment = null;
        if (ticketNumber && /^NACOS-/i.test(String(ticketNumber))) {
            try {
                const png = await QRCode.toBuffer(String(ticketNumber), { type: 'png', errorCorrectionLevel: 'M', margin: 2, width: 360, color: { dark: '#000000', light: '#ffffff' } });
                qrAttachment = { filename: `${ticketNumber}.png`, content: png, contentType: 'image/png', cid: 'ticket-qr@nacos' };
            } catch (qrErr) {
                console.error('[sendEventTicketEmail] QR generation failed:', qrErr.message);
            }
        }
        const qrBlock = qrAttachment ? `
            <div style="text-align: center; margin: 18px 0 6px;">
                <img src="cid:ticket-qr@nacos" width="220" height="220" alt="QR code for ticket ${ticketNumber}" style="display: inline-block; width: 220px; height: 220px; border: 1px solid #e2e8f0; border-radius: 8px; padding: 6px; background: #ffffff;">
                <p style="margin: 8px 0 0; font-size: 13px; color: #334155;">Show this QR code ${gameLines ? 'at the game area' : 'at the entrance'}<br><strong style="letter-spacing: 1px;">${ticketNumber}</strong></p>
            </div>
        ` : '';
        const showWhat = qrAttachment ? 'show the QR code above' : 'tap <strong>Open My QR Ticket</strong> below and show the QR code';

        const ticketNotice = qrBlock + (gameLines ? `
            <div style="background: #f0fdf4; border: 1px dashed #22c55e; border-radius: 8px; padding: 14px; margin: 18px 0; text-align: center;">
                <p style="margin: 0; font-size: 13px; color: #166534;">
                    🎮 <strong>How to play:</strong> ${showWhat} (or your ticket number <strong>${ticketNumber}</strong>) at the game area. It covers <strong>${playsStr}</strong>: ${escEmail(gameLines.text)}.
                </p>
            </div>
        ` : `
            <div style="background: #f0fdf4; border: 1px dashed #22c55e; border-radius: 8px; padding: 14px; margin: 18px 0; text-align: center;">
                <p style="margin: 0; font-size: 13px; color: #166534;">
                    🎟️ <strong>Admission Notice:</strong> ${showWhat} (or your ticket number <strong>${ticketNumber}</strong>) at the entrance. This ticket <strong>${admitStr.toLowerCase()}</strong>${qty > 1 ? ' entering together' : ''}.
                </p>
            </div>
        `);

        const html = renderBaseLayout({
            headerBadge: 'Payment Verified & Confirmed',
            headerTitle: gameLines ? '🎮 Game Ticket' : '🎟️ Event Registration Ticket',
            headerSubtitle: gameLines ? `Your ${playsStr} for ${eventTitle} are booked` : `Your seat is secured for ${eventTitle}`,
            contentTitle: `Hi ${studentName}, you're all set!`,
            metaRows,
            extraHtml: ticketNotice,
            buttonText: refStr !== 'N/A' ? 'Open My QR Ticket' : 'View Events Portal',
            buttonUrl: refStr !== 'N/A' ? `${FRONTEND_URL}/receipt.html?reference=${encodeURIComponent(refStr)}` : ticketUrl,
            noticeText: 'Please keep this email for your records.'
        });

        const ticketRes = await sendEmail({
            to: student.email,
            subject: `🎟️ Ticket Confirmed: ${eventTitle} — NACOS TAU`,
            html,
            ...(qrAttachment ? { attachments: [qrAttachment] } : {}),
            text: `Hi ${studentName},\n\nYour registration and payment for "${eventTitle}" have been verified!\nTicket Number: ${ticketNumber}\n${gameLines ? `Games: ${gameLines.text}\nTotal plays: ${qty}` : `Tickets: ${qty} (${admitStr})`}\nDate: ${dateStr}\nTime: ${timeStr}\nVenue: ${locationStr}${feeText}\nTotal Paid: ${amountStr}${serviceFeeNum > 0 ? '' : unitStr}\nPayment Ref: ${refStr}\n\nShow this ticket number at the venue entrance.\n\nNACOS TAU Chapter`
        });

        try {
            await supabase.from('audit_logs').insert({
                action: 'event_ticket_email_sent',
                user_id: student.user_id || null,
                user_email: student.email,
                details: {
                    ticket_number: ticketNumber,
                    ticket_quantity: qty,
                    event_title: eventTitle,
                    event_id: event.id || null
                },
                timestamp: new Date().toISOString()
            });
        } catch (auditErr) {
            console.error('[sendEventTicketEmail] Failed to log audit:', auditErr.message);
        }

        return ticketRes;
    } catch (err) {
        console.error('Failed to send event ticket confirmation email:', err);
    }
}

// ============================================
// SEND NEW HACKATHON TEAM ALERT TO ADMINS
// ============================================
// Recipients: HACKATHON_ALERT_EMAILS (comma-separated) if set, otherwise the
// same people who get payment alerts.
/**
 * Invitation for a student appointed as a game marshal for one event.
 */
async function sendGameMarshalInviteEmail({ student, event, startsAt, endsAt, mode = 'games' }) {
    if (!student || !student.email || !event) return { success: false, error: 'missing details' };
    try {
        const name = student.name || `${student.first_name || ''} ${student.last_name || ''}`.trim() || 'there';
        const fmt = (d) => new Date(d).toLocaleString('en-NG', { timeZone: 'Africa/Lagos', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true });
        const fromStr = fmt(startsAt);
        const toStr = fmt(endsAt);
        const title = escEmail(event.title || 'Game Night');
        const dashboardUrl = `${FRONTEND_URL}/student-dashboard.html`;

        const checkin = mode === 'checkin';
        const html = renderBaseLayout({
            headerBadge: checkin ? 'Check-in Duty' : 'Game Marshal Invitation',
            headerTitle: checkin ? '🎟️ You are on check-in duty' : '🎮 You are a Game Marshal',
            headerSubtitle: `For ${title}`,
            contentTitle: checkin
                ? `Hi ${escEmail(name)}, you've been appointed to check people in at the door.`
                : `Hi ${escEmail(name)}, you've been appointed as a game marshal.`,
            metaRows: [
                { label: 'Event', value: `<strong>${title}</strong>` },
                ...(event.location ? [{ label: 'Venue', value: escEmail(event.location) }] : []),
                { label: 'From', value: escEmail(fromStr) },
                { label: 'Until', value: escEmail(toStr) }
            ],
            extraHtml: `
                <div style="background: #f0fdf4; border: 1px dashed #22c55e; border-radius: 8px; padding: 14px; margin: 18px 0; font-size: 13px; color: #166534;">
                    <strong>What to do:</strong> sign in to the NACOS portal with your school email as usual.
                    During the times above, an <strong>Event duty</strong> section appears on your dashboard.
                    Open it, then scan each ${checkin ? "guest's" : "player's"} ticket QR code (or type their ticket number) and tap
                    <strong>${checkin ? 'Admit' : 'Mark 1 play'}</strong>${checkin ? ' as they come in. A ticket for several people can be admitted all at once or one at a time' : ' when they play a game'}. The section closes automatically when your time ends.
                </div>
            `,
            buttonText: 'Open My Dashboard',
            buttonUrl: dashboardUrl,
            noticeText: 'If you did not expect this, you can ignore this email or tell a NACOS admin.'
        });

        return await sendEmail({
            to: student.email,
            subject: checkin ? `🎟️ Check-in duty for ${event.title || 'the event'} — NACOS TAU` : `🎮 Game Marshal for ${event.title || 'Game Night'} — NACOS TAU`,
            html,
            text: checkin
                ? `Hi ${name},\n\nYou have been appointed to check people in at "${event.title || 'the event'}".\nFrom: ${fromStr}\nUntil: ${toStr}\n\nSign in to the NACOS portal with your school email. During these times an Event duty section appears on your dashboard: scan each guest's ticket QR code (or type the ticket number) and tap Admit as they come in.\n\n${dashboardUrl}\n\nNACOS TAU Chapter`
                : `Hi ${name},\n\nYou have been appointed as a game marshal for "${event.title || 'Game Night'}".\nFrom: ${fromStr}\nUntil: ${toStr}\n\nSign in to the NACOS portal with your school email. During these times an Event duty section appears on your dashboard: scan each player's ticket QR code (or type the ticket number) and mark plays as they play.\n\n${dashboardUrl}\n\nNACOS TAU Chapter`
        });
    } catch (err) {
        console.error('Failed to send game marshal invitation:', err);
        return { success: false, error: err.message };
    }
}

async function sendHackathonTeamAdminNotificationEmail({ hackathon, registration, leader, teammates = [] }) {
    try {
        const configured = String(process.env.HACKATHON_ALERT_EMAILS || '')
            .split(',').map(e => e.trim()).filter(Boolean);
        const adminEmail = process.env.ADMIN_EMAIL;
        // HACKATHON_ALERT_EMAILS if set, otherwise nacos@tau.edu.ng + ADMIN_EMAIL.
        // No personal addresses in code.
        const recipients = configured.length ? configured : ['nacos@tau.edu.ng'];
        if (!configured.length && adminEmail && !recipients.includes(String(adminEmail).trim().toLowerCase())) recipients.push(String(adminEmail).trim());

        const hackTitle = hackathon?.title || 'Hackathon';
        const teamName = registration?.team_name || 'New team';
        const leaderName = leader?.name || `${leader?.first_name || ''} ${leader?.last_name || ''}`.trim() || 'Team leader';
        const teamSize = teammates.length + 1;
        const maxSize = hackathon?.max_team_size || null;
        const dateStr = new Date().toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short' });
        const adminUrl = `${FRONTEND_URL}/admin-dashboard.html`;

        const teammatesHtml = teammates.length
            ? teammates.map(m => `${m.name || 'Member'}${m.role ? ` <span style="color:#64748b;">(${m.role})</span>` : ''}${m.email ? `<br><span style="color:#64748b; font-size:12px;">${m.email}</span>` : ''}`).join('<br>')
            : '<span style="color:#64748b;">No teammates listed yet (solo or still recruiting)</span>';

        const metaRows = [
            { label: 'Competition', value: `<strong>${hackTitle}</strong>` },
            { label: 'Team Name', value: `<strong style="font-size: 16px; color: #157a09;">${teamName}</strong>` },
            { label: 'Team Size', value: `${teamSize} ${teamSize === 1 ? 'person' : 'people'}${maxSize ? ` (max ${maxSize})` : ''}` },
            { label: 'Track', value: registration?.track_selected || 'General' },
            { label: 'Team Leader', value: leaderName },
            ...(leader?.email ? [{ label: 'Leader Email', value: leader.email }] : []),
            ...(leader?.matric_no ? [{ label: 'Matric No', value: leader.matric_no }] : []),
            ...(leader?.phone ? [{ label: 'Leader Phone', value: leader.phone }] : []),
            ...(leader?.department ? [{ label: 'Department', value: `${leader.department}${leader.current_level ? ` (${leader.current_level} Level)` : ''}` }] : []),
            { label: 'Teammates', value: teammatesHtml },
            ...(registration?.is_looking_for_members ? [{ label: 'Recruiting', value: 'Yes, looking for more members' }] : []),
            { label: 'Registered', value: dateStr }
        ];

        const html = renderBaseLayout({
            headerBadge: 'Hackathon Registration',
            headerTitle: '🧑‍💻 New Team Registered',
            headerSubtitle: `${teamName} just signed up for ${hackTitle}`,
            contentTitle: `${teamName} (${teamSize} ${teamSize === 1 ? 'person' : 'people'})`,
            metaRows,
            buttonText: 'View Teams in Admin Dashboard',
            buttonUrl: adminUrl,
            noticeText: 'NACOS TAU Hackathon Notification'
        });

        const text = `New team registered for ${hackTitle}\nTeam: ${teamName}\nTeam size: ${teamSize}${maxSize ? ` (max ${maxSize})` : ''}\nTrack: ${registration?.track_selected || 'General'}\nLeader: ${leaderName}${leader?.email ? ` <${leader.email}>` : ''}\nTeammates: ${teammates.map(m => m.name).join(', ') || 'none yet'}\nTime: ${dateStr}\n\nNACOS TAU Portal`;

        return await sendEmail({
            to: recipients,
            subject: `🧑‍💻 New Team: ${teamName} registered for ${hackTitle}`,
            html,
            text
        });
    } catch (err) {
        console.error('Failed to send hackathon team admin notification:', err);
    }
}

// ============================================
// SEND PAYMENT ALERT TO ADMIN (nacos@tau.edu.ng)
// ============================================
async function sendPaymentAdminNotificationEmail({ student, event, payment, ticketNumber, games = null }) {
    try {
        const adminEmail = process.env.ADMIN_EMAIL || 'nacos@tau.edu.ng';
        const studentName = student?.name || `${student?.first_name || ''} ${student?.last_name || ''}`.trim() || 'Student';
        const amountStr = payment?.amount ? formatNaira(payment.amount) : (event?.payment_amount ? formatNaira(event.payment_amount) : '₦0');
        const refStr = payment?.transaction_id || payment?.reference || 'N/A';
        const eventTitle = event?.title || payment?.description || 'Event / Dues';
        const dateStr = new Date().toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short' });
        const adminUrl = `${FRONTEND_URL}/admin-dashboard.html`;
        const qty = Math.max(1, parseInt(payment?.ticket_quantity, 10) || 1);

        const metaRows = [
            { label: 'Amount Received', value: `<strong style="font-size: 16px; color: #157a09;">${amountStr}</strong>` },
            { label: 'Paid For', value: `<strong>${eventTitle}</strong>` },
            ...(gameLinesFor(games)
                ? [{ label: 'Games', value: gameLinesFor(games).html }, { label: 'Total Plays', value: `<strong>${qty}</strong>` }]
                : event ? [{ label: 'Tickets', value: `<strong>${qty}</strong>${qty > 1 && (payment?.subtotal_amount ?? payment?.amount) ? ` × ${formatNaira(Number(payment.subtotal_amount ?? payment.amount) / qty)} each` : ''}` }] : []),
            ...(Number(payment?.service_fee || 0) > 0 ? [
                { label: gameLinesFor(games) ? 'Game Revenue' : 'Ticket Revenue', value: formatNaira(Number(payment.subtotal_amount ?? payment.amount)) },
                { label: 'Service Fee', value: formatNaira(Number(payment.service_fee)) }
            ] : []),
            ...(payment?.gateway_fee != null && Number(payment.gateway_fee) > 0 ? [{ label: 'Bachs Fee (paid by buyer)', value: formatNaira(Number(payment.gateway_fee)) }] : []),
            { label: 'Student / Payer', value: studentName + (student?.is_guest || payment?.guest_email ? ' <span class="badge" style="background:#fff7ed; color:#9a3412; font-weight:700;">Guest (non-member)</span>' : '') },
            ...(payment?.guest_phone ? [{ label: 'Guest Phone', value: payment.guest_phone }] : []),
            ...(student?.matric_no ? [{ label: 'Matric No', value: student.matric_no }] : []),
            ...(student?.email ? [{ label: 'Student Email', value: student.email }] : []),
            ...(student?.department ? [{ label: 'Department', value: student.department }] : []),
            ...(ticketNumber ? [{ label: 'Ticket Issued', value: `<code>${ticketNumber}</code>` }] : []),
            { label: 'Bachs Ref', value: `<code>${refStr}</code>` },
            { label: 'Payment Time', value: dateStr },
            { label: 'Gateway Status', value: `<span class="badge" style="background:#e8f5e9; color:#157a09; font-weight:700;">Verified (Bachs)</span>` }
        ];

        const html = renderBaseLayout({
            headerBadge: 'Payment Notification',
            headerTitle: '💰 New Payment Received',
            headerSubtitle: `Online payment received from ${studentName}`,
            contentTitle: `${amountStr} Received via Bachs`,
            metaRows,
            extraHtml: `
                <div style="background: #f8fafc; border-left: 4px solid #157a09; padding: 12px 16px; margin: 18px 0; font-size: 14px; color: #334155;">
                    This payment was automatically verified by the Bachs payment gateway and recorded in the database.
                </div>
            `,
            buttonText: 'Open Admin Dashboard',
            buttonUrl: adminUrl,
            noticeText: 'NACOS TAU Financial & Administrative Notification'
        });

        // Recipients: PAYMENT_ALERT_EMAILS (comma-separated) if set, otherwise
        // nacos@tau.edu.ng plus ADMIN_EMAIL. No personal addresses in code.
        const configured = String(process.env.PAYMENT_ALERT_EMAILS || '')
            .split(',').map(e => e.trim().toLowerCase()).filter(Boolean);
        const recipients = configured.length ? configured : ['nacos@tau.edu.ng'];
        if (!configured.length && adminEmail && !recipients.includes(String(adminEmail).trim().toLowerCase())) {
            recipients.push(String(adminEmail).trim());
        }

        return await sendEmail({
            to: recipients,
            subject: `Payment Confirmation: ${amountStr} from ${studentName} (${eventTitle})`,
            html,
            text: `New Payment Received!\nAmount: ${amountStr}\nStudent: ${studentName} (${student?.matric_no || 'N/A'})\nEvent: ${eventTitle}\nTickets: ${qty}\nRef: ${refStr}\nTicket: ${ticketNumber || 'N/A'}\nTime: ${dateStr}\n\nNACOS TAU Portal`
        });
    } catch (err) {
        console.error('Failed to send admin payment notification email:', err);
    }
}

// ============================================
// ============================================
// SEND PROFILE UPDATE REMINDER EMAIL
// ============================================
async function sendProfileUpdateReminderEmail({ student, missingFields = [] }) {
    if (!student || !student.email) return;
    try {
        const firstName = student.first_name || (student.name ? student.name.split(' ')[0] : 'Student');
        const matricNo = student.matric_no || 'N/A';
        const department = student.department || 'Computing Sciences';
        const dashboardUrl = `${FRONTEND_URL}/student-dashboard.html`;

        const missingListHtml = missingFields.map(f => {
            const icons = {
                'Profile Picture': '📷',
                'Bio / About Me': '📝',
                'Technical Skills': '🛠️',
                'Interests': '💡',
                'Phone Number': '📱',
                'LinkedIn or GitHub': '🔗'
            };
            const icon = icons[f] || '✨';
            return `<li style="margin-bottom: 6px;"><strong>${icon} ${f}</strong></li>`;
        }).join('');

        const metaRows = [
            { label: 'Student Name', value: `<strong>${student.name || firstName}</strong>` },
            { label: 'Matric No', value: `<code>${matricNo}</code>` },
            { label: 'Department', value: department },
            { label: 'Directory Status', value: `<span class="badge badge-alert">⚠️ Incomplete Profile</span>` }
        ];

        const extraHtml = `
            <div style="background: #fffbeb; border: 1px solid #fef3c7; border-left: 4px solid #f59e0b; border-radius: 8px; padding: 16px 18px; margin: 18px 0;">
                <p style="margin: 0 0 8px; font-weight: 700; color: #92400e; font-size: 15px;">
                    👋 Complete your profile to stand out in the NACOS community!
                </p>
                <p style="margin: 0; font-size: 13.5px; color: #78350f; line-height: 1.6;">
                    We noticed that your NACOS TAU student profile is missing a few key details. Adding your skills, bio, and photo helps fellow computing students and project leads connect with you in the <strong>Student Networking Directory</strong>.
                </p>
            </div>

            ${missingFields.length > 0 ? `
            <p style="font-size: 14px; font-weight: 600; color: #334155; margin: 16px 0 6px;">Here is what's currently missing on your profile:</p>
            <ul style="font-size: 13.5px; color: #475569; padding-left: 20px; line-height: 1.8; margin: 0 0 20px;">
                ${missingListHtml}
            </ul>
            ` : ''}

            <div style="background: #f8fafc; border: 1px dashed #cbd5e1; border-radius: 8px; padding: 14px 18px; margin: 16px 0;">
                <p style="margin: 0 0 6px; font-size: 13.5px; font-weight: 600; color: #1e293b;">Why complete your profile?</p>
                <ul style="margin: 0; padding-left: 18px; font-size: 13px; color: #64748b; line-height: 1.7;">
                    <li>🤝 <strong>Get Discovered:</strong> Form hackathon teams and study groups through the directory.</li>
                    <li>💼 <strong>Career Visibility:</strong> Tech recruiters and chapter executives scout talent from active profiles.</li>
                    <li>🎫 <strong>Fast-Track Event Access:</strong> Verified details enable instant 1-click tickets and certificate generation.</li>
                </ul>
            </div>
        `;

        const html = renderBaseLayout({
            headerBadge: 'Action Recommended',
            headerTitle: '⚡ Complete Your Student Profile',
            headerSubtitle: 'Stand out and get discovered across NACOS TAU',
            contentTitle: `Hi ${firstName}, take 2 minutes to finish your profile`,
            metaRows,
            extraHtml,
            buttonText: 'Update My Profile Now',
            buttonUrl: dashboardUrl,
            noticeText: 'Need help? Contact the NACOS team at nacos@tau.edu.ng or update directly on the portal.'
        });

        return await sendEmail({
            to: student.email,
            subject: `⚡ Complete your NACOS student profile to stand out, ${firstName}!`,
            html,
            text: `Hi ${firstName},\n\nYour NACOS TAU student profile is incomplete! Complete your profile so other students and recruiters can find you in the student directory.\n\nMissing details: ${missingFields.join(', ')}\n\nUpdate your profile here: ${dashboardUrl}\n\nNACOS TAU Chapter`
        });
    } catch (err) {
        console.error('[sendProfileUpdateReminderEmail] Error:', err.message);
    }
}

// ============================================
// AUTOMATIC SCANNER & DISPATCHER
// ============================================
async function checkAndSendProfileReminders({ dryRun = false, limit = 50 } = {}) {
    try {
        console.log(`[ProfileReminder] Starting profile reminder scan (dryRun=${dryRun})...`);

        // 1. Fetch all active students
        const { data: students, error: fetchErr } = await supabase
            .from('students')
            .select('id, user_id, email, name, first_name, last_name, matric_no, department, bio, skills, interests, phone, profile_picture_url, linkedin, github, created_at, updated_at')
            .eq('status', 'active')
            .order('created_at', { ascending: false });

        if (fetchErr) {
            console.error('[ProfileReminder] Error fetching students:', fetchErr);
            return { success: false, error: fetchErr.message };
        }

        if (!students || students.length === 0) {
            console.log('[ProfileReminder] No active students found eligible for scan');
            return { success: true, processed: 0, sent: 0, skipped: 0 };
        }

        // 2. Load recent reminder audit logs to enforce cooldown (44h for Mon/Wed/Fri schedule)
        const cooldownHours = 44;
        const cooldownThresholdIso = new Date(Date.now() - cooldownHours * 60 * 60 * 1000).toISOString();
        const { data: recentLogs } = await supabase
            .from('audit_logs')
            .select('user_id, user_email, timestamp')
            .eq('action', 'profile_reminder_email_sent')
            .gte('timestamp', cooldownThresholdIso);

        const recentlyRemindedUserIds = new Set((recentLogs || []).map(l => l.user_id).filter(Boolean));
        const recentlyRemindedEmails = new Set((recentLogs || []).map(l => (l.user_email || '').toLowerCase().trim()).filter(Boolean));

        // 3. Inspect each student for missing fields
        const candidates = [];
        for (const s of students) {
            const emailLower = (s.email || '').toLowerCase().trim();
            if (!emailLower || (s.user_id && recentlyRemindedUserIds.has(s.user_id)) || recentlyRemindedEmails.has(emailLower)) {
                continue;
            }

            const missing = [];
            const hasBio = s.bio && String(s.bio).trim().length >= 10;
            let skillsList = [];
            if (Array.isArray(s.skills)) {
                skillsList = s.skills;
            } else if (typeof s.skills === 'string' && s.skills.trim()) {
                try { skillsList = JSON.parse(s.skills); } catch (_) { skillsList = s.skills.split(',').map(x => x.trim()).filter(Boolean); }
            }
            const hasSkills = Array.isArray(skillsList) && skillsList.length > 0;
            const hasPfp = s.profile_picture_url && !s.profile_picture_url.includes('tau_logo');
            const hasPhone = s.phone && String(s.phone).trim().length >= 8;
            const hasSocial = Boolean(s.linkedin || s.github);

            if (!hasPfp) missing.push('Profile Picture');
            if (!hasBio) missing.push('Bio / About Me');
            if (!hasSkills) missing.push('Technical Skills');
            if (!hasSocial) missing.push('LinkedIn or GitHub');
            if (!hasPhone) missing.push('Phone Number');

            // Incomplete if 2 or more important items are missing
            if (missing.length >= 2) {
                candidates.push({ student: s, missing });
            }
        }

        console.log(`[ProfileReminder] Found ${candidates.length} students with incomplete profiles eligible for reminder`);

        if (dryRun) {
            return {
                success: true,
                dryRun: true,
                totalActive: students.length,
                eligibleCount: candidates.length,
                candidates: candidates.slice(0, 15).map(c => ({
                    email: c.student.email,
                    name: c.student.name || c.student.first_name,
                    matricNo: c.student.matric_no,
                    missing: c.missing
                }))
            };
        }

        let sentCount = 0;
        let errorCount = 0;
        const toProcess = candidates.slice(0, limit);

        for (let i = 0; i < toProcess.length; i++) {
            const { student, missing } = toProcess[i];
            try {
                const res = await sendProfileUpdateReminderEmail({ student, missingFields: missing });
                if (res && res.success !== false) {
                    sentCount++;
                    try {
                        await supabase.from('audit_logs').insert([{
                            action: 'profile_reminder_email_sent',
                            user_id: student.user_id || null,
                            user_email: student.email,
                            details: {
                                missing_fields: missing,
                                student_id: student.id,
                                matric_no: student.matric_no
                            },
                            timestamp: new Date().toISOString()
                        }]);
                    } catch (auditErr) {
                        console.warn('[ProfileReminder] Audit log warning:', auditErr?.message || auditErr);
                    }
                } else {
                    errorCount++;
                }

                // Pacing (600ms) to stay within SMTP/API limits while fitting in serverless timeout
                if (i < toProcess.length - 1) {
                    await new Promise(r => setTimeout(r, 600));
                }
            } catch (sendErr) {
                console.error(`[ProfileReminder] Error sending to ${student.email}:`, sendErr.message);
                errorCount++;
            }
        }

        console.log(`[ProfileReminder] Run complete: ${sentCount} reminders sent, ${errorCount} errors`);

        return {
            success: true,
            totalScanned: students.length,
            eligibleTotal: candidates.length,
            sentCount,
            errorCount
        };

    } catch (err) {
        console.error('[ProfileReminder] Execution error:', err);
        return { success: false, error: err.message };
    }
}

// ============================================
// SEND EVENT / GAME NIGHT WINNERS ANNOUNCEMENT EMAIL
// ============================================
async function sendEventWinnersEmail({ event, winners = [], recipients = null, broadcastAll = false }) {
    try {
        if (!event || !Array.isArray(winners) || winners.length === 0) {
            return { success: false, error: 'No winners to announce' };
        }
        const eventTitle = event.title || 'Game Night';
        const rowsHtml = winners.map(w => {
            const gameName = w.game_name ? `<span style="color:#157a09;font-weight:600;">${escEmail(w.game_name)}</span>` : 'Overall';
            const tag = w.in_game_username ? ` <span style="color:#64748b;font-size:12px;">(@${escEmail(w.in_game_username)})</span>` : '';
            const prize = w.prize ? `<span class="badge badge-prize">${escEmail(formatPrizeText(w.prize))}</span>` : '—';
            return `
                <tr>
                    <td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;font-size:13px;">${gameName}</td>
                    <td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;font-size:13px;font-weight:700;color:#b45309;">${escEmail(w.placement || '1st Place')}</td>
                    <td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;font-size:13px;font-weight:600;color:#0f172a;">${escEmail(w.winner_name)}${tag}</td>
                    <td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;font-size:13px;">${prize}</td>
                </tr>
            `;
        }).join('');

        const tableHtml = `
            <div style="margin:18px 0;border:1px solid #e2e8f0;border-radius:10px;overflow:hidden;">
                <table style="width:100%;border-collapse:collapse;background:#ffffff;">
                    <thead>
                        <tr style="background:#f8fafc;text-align:left;">
                            <th style="padding:10px 12px;font-size:12px;text-transform:uppercase;color:#64748b;">Category / Game</th>
                            <th style="padding:10px 12px;font-size:12px;text-transform:uppercase;color:#64748b;">Position</th>
                            <th style="padding:10px 12px;font-size:12px;text-transform:uppercase;color:#64748b;">Champion</th>
                            <th style="padding:10px 12px;font-size:12px;text-transform:uppercase;color:#64748b;">Prize</th>
                        </tr>
                    </thead>
                    <tbody>${rowsHtml}</tbody>
                </table>
            </div>
        `;

        const html = renderBaseLayout({
            headerBadge: 'Champions Announced',
            headerTitle: `${eventTitle} Winners`,
            headerSubtitle: 'Congratulations to our champions!',
            contentTitle: 'Official Winners Roll',
            metaRows: [
                { label: 'Event', value: `<strong>${escEmail(eventTitle)}</strong>` },
                { label: 'Winners Announced', value: `${winners.length}` }
            ],
            extraHtml: tableHtml,
            buttonText: 'View Events Archive',
            buttonUrl: `${FRONTEND_URL}/events-archive.html`,
            noticeText: 'Thank you to everyone who participated and made the event a success!'
        });

        const plainLines = winners.map(w =>
            `- ${w.game_name || 'Overall'} | ${w.placement || '1st Place'}: ${w.winner_name}${w.in_game_username ? ` (@${w.in_game_username})` : ''}${w.prize ? ` — ${w.prize}` : ''}`
        ).join('\n');
        const text = `${eventTitle} — Official Winners\n\n${plainLines}\n\nView more at ${FRONTEND_URL}/events-archive.html`;
        const subject = `Winners Announced: ${eventTitle}`;

        if (broadcastAll) {
            return await sendBulkEmail({ subject, html, text });
        }

        const list = Array.isArray(recipients)
            ? [...new Set(recipients.map(e => String(e || '').trim().toLowerCase()).filter(Boolean))]
            : [];
        if (list.length === 0) return { success: true, sentCount: 0 };

        // Send in BCC batches of 40
        let sentCount = 0;
        for (let i = 0; i < list.length; i += 40) {
            const batch = list.slice(i, i + 40);
            const res = await sendEmail({ bcc: batch, subject, html, text });
            if (res && res.success) sentCount += batch.length;
        }
        return { success: true, sentCount };
    } catch (err) {
        console.error('[sendEventWinnersEmail] Error:', err);
        return { success: false, error: err.message };
    }
}

async function sendEventWinnerCongratsEmail({ event, winner }) {
    try {
        const to = String(winner?.winner_email || '').trim();
        if (!to) return { success: false, error: 'No winner email' };
        const eventTitle = event?.title || 'Game Night';
        const gameLabel = winner.game_name ? ` (${winner.game_name})` : '';
        const html = renderBaseLayout({
            headerBadge: 'Congratulations!',
            headerTitle: `You Won at ${eventTitle}!`,
            headerSubtitle: `${winner.placement || '1st Place'}${gameLabel}`,
            contentTitle: `Congratulations, ${escEmail(winner.winner_name)}!`,
            metaRows: [
                { label: 'Event', value: `<strong>${escEmail(eventTitle)}</strong>` },
                ...(winner.game_name ? [{ label: 'Game / Category', value: `<strong>${escEmail(winner.game_name)}</strong>` }] : []),
                { label: 'Placement', value: `<strong style="color:#b45309;">${escEmail(winner.placement || '1st Place')}</strong>` },
                ...(winner.prize ? [{ label: 'Prize', value: `<span class="badge badge-prize">${escEmail(formatPrizeText(winner.prize))}</span>` }] : []),
                ...(winner.note ? [{ label: 'Note', value: escEmail(winner.note) }] : [])
            ],
            buttonText: 'View Events Archive',
            buttonUrl: `${FRONTEND_URL}/events-archive.html`,
            noticeText: 'Keep an eye out for communications from the NACOS executive team regarding prize collection.'
        });
        const text = `Congratulations ${winner.winner_name}! You placed ${winner.placement || '1st Place'}${gameLabel} at ${eventTitle}.${winner.prize ? ` Prize: ${winner.prize}.` : ''}`;
        return await sendEmail({
            to,
            subject: `Congratulations! ${winner.placement || 'Winner'} — ${eventTitle}${gameLabel}`,
            html,
            text
        });
    } catch (err) {
        console.error('[sendEventWinnerCongratsEmail] Error:', err);
        return { success: false, error: err.message };
    }
}

// ============================================
// SEND STUDENT LOGIN OTP EMAIL
// ============================================
async function sendLoginOtpEmail({ email, name = 'Student', otp }) {
    try {
        if (!email || !otp) return { success: false, error: 'Email and OTP code are required' };
        const safeName = escEmail(name || 'Student');
        const safeOtp = escEmail(String(otp).trim());
        const otpBoxHtml = `
            <div style="background:#f0fdf4;border:2px dashed #157a09;border-radius:12px;padding:22px 16px;margin:20px 0;text-align:center;">
                <div style="font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:1.2px;color:#166534;margin-bottom:8px;">Your One-Time Login Code</div>
                <div style="font-family:'Courier New',Courier,monospace;font-size:34px;font-weight:800;letter-spacing:10px;color:#0f172a;padding-left:10px;">${safeOtp}</div>
                <div style="font-size:12px;color:#64748b;margin-top:10px;">Enter this code on the NACOS TAU login page to sign in without a password.</div>
            </div>
        `;
        const html = renderBaseLayout({
            headerBadge: 'Passwordless Sign-In',
            headerTitle: 'Your NACOS Login Code',
            headerSubtitle: 'One-time verification code for your student account',
            contentTitle: `Hi ${safeName},`,
            bodyText: 'Use the one-time code below to sign in to your NACOS TAU Student Portal. This code expires shortly and can only be used once.',
            extraHtml: otpBoxHtml,
            noticeText: 'If you did not request this login code, you can safely ignore this email. Never share this code with anyone.'
        });
        const text = `Hi ${name || 'Student'},\n\nYour NACOS TAU one-time login code is: ${otp}\n\nEnter this code on the Student Login page to sign in. Never share this code with anyone.\n\nIf you did not request this, you can safely ignore this email.`;
        return await sendEmail({
            to: email,
            subject: `${otp} is your NACOS TAU login code`,
            html,
            text
        });
    } catch (err) {
        console.error('[sendLoginOtpEmail] Error:', err);
        return { success: false, error: err.message };
    }
}

// EXPORT
// ============================================
module.exports = {
    sendEmail,
    sendBulkEmail,
    sendWelcomeEmail,
    sendNewStudentAdminNotification,
    sendEventTicketEmail,
    sendPaymentAdminNotificationEmail,
    sendHackathonTeamAdminNotificationEmail,
    sendGameMarshalInviteEmail,
    getActiveStudents,
    getEmailTemplate,
    logNotification,
    triggerAutoContentBroadcast,
    normalizeLevel,
    normalizeDepartment,
    matchesTargetFilter,
    sendProfileUpdateReminderEmail,
    checkAndSendProfileReminders,
    sendEventWinnersEmail,
    sendEventWinnerCongratsEmail,
    sendLoginOtpEmail
};