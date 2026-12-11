/**
 * Data access for threads, comments and reviewers, plus API formatting.
 */
import crypto from 'node:crypto';
import { one, query } from './db.js';
import { siteOrigins } from './auth.js';
import { fileUrl, deleteFile } from './files.js';
import { HttpError } from './errors.js';

export { HttpError };

/* ------------------------------------------------------------------ */
/* Sites                                                                */
/* ------------------------------------------------------------------ */

const siteCache = new Map();

export async function getSite(id) {
	const hit = siteCache.get(id);
	if (hit && hit.at > Date.now() - 10_000) return hit.site;
	const site = await one('SELECT * FROM sites WHERE id = $1', [String(id || '')]);
	siteCache.set(id, { site, at: Date.now() });
	return site;
}

export function forgetSite(id) {
	siteCache.delete(id);
}

export function siteRecipients(site) {
	const out = new Map();
	for (const raw of String(site.recipients || '').split(/[\s,;]+/)) {
		const email = raw.trim();
		if (isEmail(email)) out.set(email.toLowerCase(), email);
	}
	return [...out.values()];
}

export function isEmail(email) {
	return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '')) && String(email).length <= 191;
}

/* ------------------------------------------------------------------ */
/* URLs and page keys                                                   */
/* ------------------------------------------------------------------ */

function isNoiseParam(name) {
	return /^(utm_|eef_|_ga|_gl|fbclid|gclid|msclkid|mc_cid|mc_eid|_rsc)/i.test(name);
}

/** Strip the fragment and tracking/widget params so stored links stay clean. */
export function cleanUrl(raw) {
	const url = new URL(raw);
	url.hash = '';
	for (const name of [...url.searchParams.keys()]) {
		if (isNoiseParam(name)) url.searchParams.delete(name);
	}
	return url.toString();
}

/**
 * A key that identifies "the same page": path plus meaningful query args,
 * ignoring fragments, trailing slashes and tracking/widget params.
 */
export function pageKey(raw) {
	const url = new URL(raw);
	let key = '/' + url.pathname.replace(/^\/+|\/+$/g, '');
	const params = [...url.searchParams.entries()].filter(([name]) => !isNoiseParam(name));
	if (params.length) {
		params.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		key += '?' + new URLSearchParams(params).toString();
	}
	return key.length > 191 ? 'md5:' + crypto.createHash('md5').update(key).digest('hex') : key;
}

/** Only accept page URLs on one of the site's origins. */
export function isSiteUrl(site, raw) {
	try {
		const url = new URL(raw);
		return /^https?:$/.test(url.protocol) && siteOrigins(site).includes(url.origin);
	} catch {
		return false;
	}
}

/* ------------------------------------------------------------------ */
/* Threads and comments                                                 */
/* ------------------------------------------------------------------ */

export async function getThread(id, siteId) {
	return one('SELECT * FROM threads WHERE id = $1 AND site_id = $2', [Number(id) || 0, siteId]);
}

export async function getComment(id, siteId) {
	return one(
		'SELECT c.* FROM comments c JOIN threads t ON t.id = c.thread_id WHERE c.id = $1 AND t.site_id = $2',
		[Number(id) || 0, siteId]
	);
}

/**
 * Short fingerprint of everything on a page a viewer could see change. One
 * indexed query; lets polling clients get "no change" (204) cheaply.
 */
export async function pageVersion(siteId, key) {
	const row = await one(
		`SELECT COUNT(DISTINCT t.id) a, SUM(CASE WHEN t.status = 'open' THEN 1 ELSE 0 END) b, MAX(t.updated_at) c,
		        COUNT(c.id) d, MAX(COALESCE(c.updated_at, c.created_at)) e, MAX(c.id) f
		 FROM threads t LEFT JOIN comments c ON c.thread_id = t.id
		 WHERE t.site_id = $1 AND t.page_key = $2`,
		[siteId, key]
	);
	const parts = Object.values(row || {}).map((v) => (v instanceof Date ? v.toISOString() : String(v)));
	return crypto.createHash('md5').update(parts.join('|')).digest('hex').slice(0, 12);
}

export async function threadsForPage(siteId, key) {
	return query('SELECT * FROM threads WHERE site_id = $1 AND page_key = $2 ORDER BY id ASC', [siteId, key]);
}

/** @returns {Promise<Map<number, object[]>>} thread id → comments */
export async function commentsForThreads(ids) {
	const grouped = new Map();
	if (!ids.length) return grouped;
	const rows = await query('SELECT * FROM comments WHERE thread_id = ANY($1::int[]) ORDER BY id ASC', [ids]);
	for (const row of rows) {
		if (!grouped.has(row.thread_id)) grouped.set(row.thread_id, []);
		grouped.get(row.thread_id).push(row);
	}
	return grouped;
}

export async function insertThread(siteId, data, actor) {
	const row = await one(
		`INSERT INTO threads (site_id, page_key, page_url, page_title, selector, element_tag, element_text,
			offset_x, offset_y, page_x, page_y, viewport_w, viewport_h, author_type, author_id, author_name, author_email)
		 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id`,
		[
			siteId,
			pageKey(data.page_url),
			cleanUrl(data.page_url),
			data.page_title,
			data.selector,
			data.element_tag,
			data.element_text,
			data.offset_x,
			data.offset_y,
			data.page_x,
			data.page_y,
			data.viewport_w,
			data.viewport_h,
			actor.type,
			actor.id,
			actor.name,
			actor.email,
		]
	);
	return row.id;
}

export async function insertComment(threadId, body, actor, attachment = null) {
	const row = await one(
		`INSERT INTO comments (thread_id, author_type, author_id, author_name, author_email, body,
			attachment_file, attachment_name, attachment_mime)
		 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
		[
			threadId,
			actor.type,
			actor.id,
			actor.name,
			actor.email,
			body,
			attachment ? attachment.file : '',
			attachment ? attachment.name : '',
			attachment ? attachment.mime : '',
		]
	);
	await query('UPDATE threads SET updated_at = now() WHERE id = $1', [threadId]);
	return row.id;
}

export async function updateCommentBody(id, body) {
	await query('UPDATE comments SET body = $1, updated_at = now() WHERE id = $2', [body, id]);
}

export async function setStatus(threadId, status, byName) {
	const resolved = status === 'resolved';
	await query(
		`UPDATE threads SET status = $1, resolved_at = $2, resolved_by = $3, updated_at = now() WHERE id = $4`,
		[resolved ? 'resolved' : 'open', resolved ? new Date() : null, resolved ? byName : '', threadId]
	);
}

export async function deleteComment(comment) {
	if (comment.attachment_file) await deleteFile(comment.attachment_file);
	await query('DELETE FROM comments WHERE id = $1', [comment.id]); // queue rows cascade
}

export async function deleteThread(threadId) {
	const files = await query("SELECT attachment_file FROM comments WHERE thread_id = $1 AND attachment_file <> ''", [threadId]);
	for (const f of files) await deleteFile(f.attachment_file);
	await query('DELETE FROM threads WHERE id = $1', [threadId]); // comments + queue cascade
}

/* ------------------------------------------------------------------ */
/* Reviewers                                                            */
/* ------------------------------------------------------------------ */

/**
 * Self-registration from the shared link. One reviewer per email per site:
 * the same email on another device joins the same reviewer (name updated to
 * the latest). Revoked emails are refused.
 */
export async function registerReviewer(siteId, rawName, rawEmail) {
	const name = String(rawName || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 100);
	const email = String(rawEmail || '').trim();
	if (!name) throw new HttpError(400, 'eef_bad_name', 'Please enter your name.');
	if (!isEmail(email)) throw new HttpError(400, 'eef_bad_email', 'Please enter a valid email address.');

	const existing = await one('SELECT * FROM reviewers WHERE site_id = $1 AND lower(email) = lower($2)', [siteId, email]);
	if (existing) {
		if (existing.revoked_at) {
			throw new HttpError(403, 'eef_revoked', 'Feedback access for this email address has been removed. Please contact the site owner.');
		}
		if (existing.name !== name) {
			return one('UPDATE reviewers SET name = $1 WHERE id = $2 RETURNING *', [name, existing.id]);
		}
		return existing;
	}
	try {
		return await one('INSERT INTO reviewers (site_id, name, email) VALUES ($1, $2, $3) RETURNING *', [siteId, name, email]);
	} catch (err) {
		if (err.code === '23505') return registerReviewer(siteId, name, email); // registered concurrently
		throw err;
	}
}

/* ------------------------------------------------------------------ */
/* Permissions + formatting                                             */
/* ------------------------------------------------------------------ */

export function owns(row, actor) {
	return !!actor && row.author_type === actor.type && Number(row.author_id) === Number(actor.id);
}

function iso(value) {
	return value ? new Date(value).toISOString() : null;
}

export function formatThread(thread, comments, actor) {
	const isAuthor = owns(thread, actor);
	const moderator = !!(actor && actor.moderator);
	const allTheirs = comments.every((c) => owns(c, actor));

	return {
		id: thread.id,
		status: thread.status,
		page_url: thread.page_url,
		selector: thread.selector,
		element_tag: thread.element_tag,
		element_text: thread.element_text,
		offset_x: thread.offset_x,
		offset_y: thread.offset_y,
		page_x: thread.page_x,
		page_y: thread.page_y,
		viewport_w: thread.viewport_w,
		viewport_h: thread.viewport_h,
		created_at: iso(thread.created_at),
		resolved_at: iso(thread.resolved_at),
		resolved_by: thread.resolved_by,
		author: { name: thread.author_name, type: thread.author_type },
		can_resolve: moderator || isAuthor,
		can_delete: moderator || (isAuthor && allTheirs),
		comments: comments.map((c) => formatComment(c, actor, moderator)),
	};
}

export function formatComment(comment, actor, moderator) {
	const own = owns(comment, actor);
	return {
		id: comment.id,
		body: comment.body,
		author: { name: comment.author_name, type: comment.author_type },
		created_at: iso(comment.created_at),
		edited: !!comment.updated_at,
		attachment: comment.attachment_file ? { url: fileUrl(comment.id), name: comment.attachment_name } : null,
		can_edit: own,
		can_delete: own || moderator,
	};
}

export async function threadPayload(threadId, siteId, actor) {
	const thread = await getThread(threadId, siteId);
	if (!thread) return null;
	const groups = await commentsForThreads([thread.id]);
	return formatThread(thread, groups.get(thread.id) || [], actor);
}
