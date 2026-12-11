/**
 * Debounced email/Slack digests.
 *
 * Every notifiable event is queued per recipient (per site). A recipient's
 * digest is due at "newest event + quiet period" (15 min by default), capped at
 * "oldest event + maximum delay" so a busy session can't postpone it forever.
 * A loop checks every 30 seconds and sends whatever is due as one message.
 * Rows are claimed atomically, so running several instances is safe.
 */
import { query, one } from './db.js';
import { inviteToken } from './auth.js';
import { config } from './config.js';
import { siteRecipients, getSite } from './store.js';
import { sendMail, esc, excerpt, wrapEmail } from './mailer.js';
import * as slack from './slack.js';
import crypto from 'node:crypto';

/**
 * Called after a comment (or a new thread's first comment) is saved.
 *
 * - Site recipients and staff who opted in hear about every new thread and
 *   every reviewer reply.
 * - Reviewers who took part in a thread hear about replies from anyone else.
 */
export async function onComment(site, threadId, commentId, actor, isNewThread) {
	const recipients = new Map(); // email(lower) → [name, type]

	if (isNewThread || actor.type === 'reviewer') {
		for (const email of siteRecipients(site)) recipients.set(email.toLowerCase(), ['', 'admin']);
		const subscribers = await query('SELECT name, email FROM staff WHERE notify_enabled');
		for (const s of subscribers) recipients.set(s.email.toLowerCase(), [s.name, 'admin']);
	}

	const reviewers = await query(
		`SELECT DISTINCT r.name, r.email FROM comments c JOIN reviewers r ON r.id = c.author_id
		 WHERE c.thread_id = $1 AND c.author_type = 'reviewer' AND r.revoked_at IS NULL`,
		[threadId]
	);
	for (const r of reviewers) recipients.set(r.email.toLowerCase(), [r.name, 'reviewer']);

	recipients.delete(String(actor.email).toLowerCase());

	for (const [email, [name, type]] of recipients) {
		await query(
			`INSERT INTO notify_queue (site_id, recipient_email, recipient_name, recipient_type, thread_id, comment_id)
			 VALUES ($1, $2, $3, $4, $5, $6)`,
			[site.id, email, name, type, threadId, commentId]
		);
	}
}

/** Recipients whose digest is due now. */
async function dueRecipients() {
	return query(
		`SELECT q.site_id, q.recipient_email
		 FROM notify_queue q JOIN sites s ON s.id = q.site_id
		 WHERE q.sent_at IS NULL
		 GROUP BY q.site_id, q.recipient_email, s.debounce_minutes, s.max_delay_minutes
		 HAVING LEAST(MAX(q.created_at) + make_interval(mins => s.debounce_minutes),
		              MIN(q.created_at) + make_interval(mins => s.max_delay_minutes)) <= now()`
	);
}

export async function processDue() {
	for (const { site_id, recipient_email } of await dueRecipients()) {
		const batch = crypto.randomBytes(10).toString('hex');
		const items = await query(
			`UPDATE notify_queue SET sent_at = now(), batch = $1
			 WHERE site_id = $2 AND recipient_email = $3 AND sent_at IS NULL
			 RETURNING *`,
			[batch, site_id, recipient_email]
		);
		if (!items.length) continue;
		items.sort((a, b) => a.id - b.id);
		try {
			await sendDigest(await getSite(site_id), recipient_email, items);
		} catch (err) {
			console.error(`[notify] digest to ${recipient_email} failed:`, err.message);
		}
	}
}

async function housekeeping() {
	await query("DELETE FROM notify_queue WHERE sent_at IS NOT NULL AND sent_at < now() - interval '30 days'");
	await query("DELETE FROM slack_posted WHERE created_at < now() - interval '7 days'");
}

export function startNotifier() {
	let running = false;
	const tick = async () => {
		if (running) return;
		running = true;
		try {
			await processDue();
		} catch (err) {
			console.error('[notify]', err);
		} finally {
			running = false;
		}
	};
	setInterval(tick, 30_000).unref();
	setInterval(() => housekeeping().catch((err) => console.error('[notify]', err)), 6 * 3600_000).unref();
	setTimeout(tick, 5_000).unref();
}

/** Link to a thread on the live page; for reviewers it also signs the device in. */
export function threadLink(thread, reviewer = null) {
	// Team members go via the dashboard, which signs their browser in on the site first.
	if (!reviewer) return `${config.publicUrl}/admin/threads/${thread.id}/view`;
	const url = new URL(thread.page_url);
	if (reviewer) url.searchParams.set('eef_invite', inviteToken(reviewer));
	url.hash = `eef-thread-${thread.id}`;
	return url.toString();
}

export function dashboardUrl(site) {
	return `${config.publicUrl}/admin/feedback${site ? `?site=${encodeURIComponent(site.id)}` : ''}`;
}

async function sendDigest(site, email, items) {
	if (!site) return;
	const isReviewer = items[0].recipient_type === 'reviewer';
	let reviewer = null;
	if (isReviewer) {
		reviewer = await one('SELECT * FROM reviewers WHERE site_id = $1 AND lower(email) = $2', [site.id, email]);
		if (!reviewer || reviewer.revoked_at) return;
	}

	// Group comments by thread, skipping anything deleted since queueing.
	const threads = new Map();
	let count = 0;
	for (const item of items) {
		const comment = await one('SELECT * FROM comments WHERE id = $1', [item.comment_id]);
		if (!comment) continue;
		if (!threads.has(item.thread_id)) {
			const thread = await one('SELECT * FROM threads WHERE id = $1', [item.thread_id]);
			if (!thread) continue;
			threads.set(item.thread_id, { thread, comments: new Map() });
		}
		threads.get(item.thread_id).comments.set(comment.id, comment);
		count++;
	}
	if (!count) return;

	// Staff who chose Slack get it there; on failure we fall through to email.
	if (!isReviewer) {
		const staff = await one('SELECT * FROM staff WHERE lower(email) = $1', [email]);
		if (staff && (await slack.wantsSlack(staff)) && (await slack.sendDigest(staff, site, threads))) return;
	}

	let subject;
	let intro;
	if (isReviewer) {
		subject = `[${site.name}] New replies to your feedback`;
		intro = `Hi ${reviewer.name}, there are new replies on feedback you left:`;
	} else {
		subject = `[${site.name}] ${count} new feedback comment${count === 1 ? '' : 's'}`;
		intro = 'New feedback has been left on the site:';
	}
	await sendMail(email, subject, renderDigest(intro, threads, reviewer));
}

function renderDigest(intro, threads, reviewer) {
	let html = `<p style="margin:0 0 20px;font-size:15px;">${esc(intro)}</p>`;
	for (const { thread, comments } of threads.values()) {
		html += '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e5e5e5;border-radius:8px;margin:0 0 16px;">';
		html += `<tr><td style="padding:14px 16px;border-bottom:1px solid #eee;background:#fafafa;border-radius:8px 8px 0 0;"><strong style="font-size:14px;">${esc(thread.page_title || thread.page_url)}</strong>`;
		if (thread.element_text) {
			html += `<div style="color:#777;font-size:12px;margin-top:4px;">On “${esc(excerpt(thread.element_text, 80))}”</div>`;
		}
		html += '</td></tr>';
		for (const c of comments.values()) {
			html += '<tr><td style="padding:12px 16px;border-bottom:1px solid #f3f3f3;">';
			html += `<div style="font-size:13px;font-weight:600;margin-bottom:4px;">${esc(c.author_name)}</div>`;
			html += `<div style="font-size:14px;line-height:1.5;color:#222;">${esc(excerpt(c.body, 600)).replace(/\n/g, '<br>')}</div>`;
			if (c.attachment_file) html += '<div style="font-size:12px;color:#777;margin-top:4px;">📎 Image attached</div>';
			html += '</td></tr>';
		}
		html += `<tr><td style="padding:12px 16px;"><a href="${esc(threadLink(thread, reviewer))}" style="display:inline-block;background:#ffec44;color:#000000;text-decoration:none;padding:8px 14px;border-radius:6px;font-size:13px;font-weight:600;">View on page</a></td></tr>`;
		html += '</table>';
	}
	if (reviewer) {
		html += '<p style="color:#888;font-size:12px;margin-top:20px;">These links are personal to you. Please don’t forward this email.</p>';
	}
	return wrapEmail(html);
}
