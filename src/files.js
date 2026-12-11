/**
 * Image attachments. Files live in UPLOAD_DIR (a Railway volume in production)
 * with random names, and are only served through signed, expiring URLs:
 * <img> tags can't send the widget's Authorization header.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.js';
import { sign, safeEqual } from './auth.js';
import { one } from './db.js';
import { HttpError } from './errors.js';

const baseDir = path.resolve(config.uploadDir);
const URL_TTL = 7 * 86400;

/** Detect the real type from the file's first bytes, not the name the browser sent. */
function sniff(buf) {
	if (buf.length < 12) return null;
	if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: 'jpg', mime: 'image/jpeg' };
	if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { ext: 'png', mime: 'image/png' };
	if (buf.subarray(0, 4).toString('latin1') === 'GIF8') return { ext: 'gif', mime: 'image/gif' };
	if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return { ext: 'webp', mime: 'image/webp' };
	return null;
}

function cleanName(name) {
	return String(name || 'image').replace(/[^\w.\- ]+/g, '').trim().slice(0, 120) || 'image';
}

/**
 * @param {{buffer: Buffer, originalname: string, size: number}} file From multer (memory storage).
 * @returns {Promise<{file: string, name: string, mime: string}>}
 */
export async function saveUpload(file, maxMb) {
	if (!file || !file.buffer || !file.size) throw new HttpError(400, 'eef_upload_failed', 'The upload failed. Please try again.');
	if (file.size > maxMb * 1024 * 1024) throw new HttpError(400, 'eef_too_large', `Images must be smaller than ${maxMb} MB.`);
	const type = sniff(file.buffer);
	if (!type) throw new HttpError(400, 'eef_bad_type', 'Only JPG, PNG, GIF and WebP images can be attached.');

	const now = new Date();
	const subdir = `${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
	const relative = `${subdir}/${crypto.randomBytes(16).toString('hex')}.${type.ext}`;
	await fs.mkdir(path.join(baseDir, subdir), { recursive: true });
	await fs.writeFile(path.join(baseDir, relative), file.buffer, { mode: 0o644 });
	return { file: relative, name: cleanName(file.originalname), mime: type.mime };
}

function resolvePath(relative) {
	const full = path.resolve(baseDir, relative);
	return full.startsWith(baseDir + path.sep) ? full : null;
}

export async function deleteFile(relative) {
	const full = resolvePath(relative);
	if (full) await fs.rm(full, { force: true });
}

/**
 * Signed URL, valid for at least a week. The expiry is rounded to the day so
 * the same image keeps the same URL (and stays in the browser cache) all day.
 */
export function fileUrl(commentId) {
	const exp = (Math.floor(Date.now() / 1000 / 86400) + 1) * 86400 + URL_TTL;
	return `${config.publicUrl}/files/${commentId}?e=${exp}&s=${sign(['file', commentId, exp]).slice(0, 32)}`;
}

/** Express handler for GET /files/:id */
export async function serveFile(req, res) {
	res.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
	const id = Number(req.params.id) || 0;
	const exp = Number(req.query.e) || 0;
	const valid = exp > Date.now() / 1000 && safeEqual(sign(['file', id, exp]).slice(0, 32), req.query.s || '');
	const comment = valid ? await one('SELECT attachment_file, attachment_name, attachment_mime FROM comments WHERE id = $1', [id]) : null;
	const full = comment && comment.attachment_file ? resolvePath(comment.attachment_file) : null;
	if (!full) return res.status(404).set('Cache-Control', 'no-store').end();

	res.set({
		'Content-Type': comment.attachment_mime,
		'Content-Disposition': `inline; filename="${comment.attachment_name.replace(/"/g, '')}"`,
		'X-Content-Type-Options': 'nosniff',
		'Cache-Control': 'private, max-age=86400',
		'Cross-Origin-Resource-Policy': 'cross-origin',
	});
	res.sendFile(full, (err) => {
		if (err && !res.headersSent) res.status(404).end();
	});
}
