/**
 * Tokens and identities.
 *
 * The widget runs on the client's site (e.g. www.example.com) and talks to this
 * service on another domain, where browsers increasingly block third-party
 * cookies. So identity lives in a signed token the widget keeps in the site's
 * own localStorage and sends as `Authorization: Bearer …`.
 *
 *  - Guest     g.<link version>.<sig>  opened the site's shared review link, not registered yet
 *  - Reviewer  r.<reviewer id>.<sig>   registered with name + email (per site)
 *  - Staff     s.<staff id>.<sig>      a dashboard user, handed over from the dashboard
 *
 * Everything is HMAC-signed with APP_SECRET, so nothing secret is stored in the
 * DB. Resetting a site's shared link bumps link_version (old link and
 * unregistered guests stop working). Revoking a reviewer, or signing a staff
 * member out everywhere, bumps their session_version (all devices stop working).
 */
import crypto from 'node:crypto';
import { config } from './config.js';
import { one, query } from './db.js';

export function sign(parts) {
	return crypto.createHmac('sha256', config.secret + '|eef').update(parts.join('|')).digest('hex');
}

export function safeEqual(a, b) {
	const x = Buffer.from(String(a));
	const y = Buffer.from(String(b));
	return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export function randomToken(bytes = 24) {
	return crypto.randomBytes(bytes).toString('base64url');
}

/* ------------------------------------------------------------------ */
/* Passwords                                                            */
/* ------------------------------------------------------------------ */

export function hashPassword(password) {
	const salt = crypto.randomBytes(16);
	const hash = crypto.scryptSync(String(password), salt, 32);
	return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function verifyPassword(password, stored) {
	const [scheme, salt, hash] = String(stored || '').split('$');
	if (scheme !== 'scrypt' || !salt || !hash) return false;
	const actual = crypto.scryptSync(String(password), Buffer.from(salt, 'base64'), 32);
	return crypto.timingSafeEqual(actual, Buffer.from(hash, 'base64'));
}

/* ------------------------------------------------------------------ */
/* Encryption (Slack tokens and client secret at rest)                 */
/* ------------------------------------------------------------------ */

const encKey = crypto.createHash('sha256').update(config.secret + '|eef-encrypt').digest();

export function encrypt(plain) {
	const iv = crypto.randomBytes(12);
	const cipher = crypto.createCipheriv('aes-256-gcm', encKey, iv);
	const data = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
	return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
}

export function decrypt(stored) {
	try {
		const raw = Buffer.from(String(stored || ''), 'base64');
		if (raw.length < 29) return '';
		const decipher = crypto.createDecipheriv('aes-256-gcm', encKey, raw.subarray(0, 12));
		decipher.setAuthTag(raw.subarray(12, 28));
		return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
	} catch {
		return '';
	}
}

/* ------------------------------------------------------------------ */
/* The shared review link                                              */
/* ------------------------------------------------------------------ */

export function joinToken(site) {
	return sign(['join', site.id, site.link_version]).slice(0, 32);
}

/** The shared review link, landing on `url` (defaults to the site's first origin). */
export function joinUrl(site, url = '') {
	const target = new URL(url || firstOrigin(site) + '/');
	target.searchParams.set('eef_join', joinToken(site));
	return target.toString();
}

export function firstOrigin(site) {
	return siteOrigins(site)[0] || '';
}

export function siteOrigins(site) {
	return String(site.origins || '')
		.split(/[\s,]+/)
		.map((o) => o.trim().replace(/\/+$/, ''))
		.filter(Boolean);
}

/* ------------------------------------------------------------------ */
/* Device tokens                                                        */
/* ------------------------------------------------------------------ */

export function guestToken(site) {
	return `g.${site.link_version}.${sign(['guest', site.id, site.link_version])}`;
}

export function reviewerToken(reviewer) {
	return `r.${reviewer.id}.${sign(['reviewer', reviewer.id, reviewer.session_version])}`;
}

export function staffToken(staff) {
	return `s.${staff.id}.${sign(['staff', staff.id, staff.session_version])}`;
}

/** Personal sign-in link for a reviewer, only used inside their notification emails. */
export function inviteToken(reviewer) {
	return `${reviewer.id}.${sign(['invite', reviewer.id, reviewer.session_version])}`;
}

/** Short-lived hand-over from the dashboard to a site ("Open site with feedback"). */
export function staffHandoff(staff, site) {
	const exp = Math.floor(Date.now() / 1000) + 300;
	return `${staff.id}.${exp}.${sign(['handoff', staff.id, staff.session_version, site.id, exp])}`;
}

export async function getReviewer(id) {
	return one('SELECT * FROM reviewers WHERE id = $1', [Number(id) || 0]);
}

export async function getStaff(id) {
	return one('SELECT * FROM staff WHERE id = $1', [Number(id) || 0]);
}

export async function verifyInvite(token, site) {
	const [id, sig] = String(token || '').split('.');
	const reviewer = await getReviewer(id);
	if (!reviewer || reviewer.revoked_at || reviewer.site_id !== site.id) return null;
	return safeEqual(sign(['invite', reviewer.id, reviewer.session_version]), sig) ? reviewer : null;
}

export async function verifyHandoff(token, site) {
	const [id, exp, sig] = String(token || '').split('.');
	if (!exp || Number(exp) < Date.now() / 1000) return null;
	const staff = await getStaff(id);
	if (!staff) return null;
	return safeEqual(sign(['handoff', staff.id, staff.session_version, site.id, exp]), sig) ? staff : null;
}

function staffActor(staff) {
	return { type: 'user', id: staff.id, name: staff.name, email: staff.email, moderator: true };
}

function reviewerActor(reviewer) {
	return { type: 'reviewer', id: reviewer.id, name: reviewer.name, email: reviewer.email, moderator: false };
}

/**
 * Works out who a device token belongs to on `site`.
 *
 * @returns {Promise<{actor: object|null, guest: boolean, present: boolean}>}
 *   present: a token was sent at all (valid or not), so a revoked device can be told.
 */
export async function identify(token, site) {
	const result = { actor: null, guest: false, present: !!token };
	if (!token) return result;
	const [kind, a, sig] = String(token).split('.');

	if (kind === 'g') {
		result.guest = Number(a) === site.link_version && safeEqual(sign(['guest', site.id, site.link_version]), sig);
	} else if (kind === 'r') {
		const reviewer = await getReviewer(a);
		if (
			reviewer &&
			!reviewer.revoked_at &&
			reviewer.site_id === site.id &&
			safeEqual(sign(['reviewer', reviewer.id, reviewer.session_version]), sig)
		) {
			await touchReviewer(reviewer);
			result.actor = reviewerActor(reviewer);
		}
	} else if (kind === 's') {
		const staff = await getStaff(a);
		if (staff && safeEqual(sign(['staff', staff.id, staff.session_version]), sig)) {
			result.actor = staffActor(staff);
		}
	}
	return result;
}

export { staffActor, reviewerActor };

export async function touchReviewer(reviewer) {
	if (reviewer.last_seen_at && new Date(reviewer.last_seen_at).getTime() > Date.now() - 3600_000) return;
	await query('UPDATE reviewers SET last_seen_at = now() WHERE id = $1', [reviewer.id]);
}

/** Public shape of the actor for the widget. */
export function publicActor(actor) {
	return actor ? { name: actor.name, type: actor.type, moderator: actor.moderator } : null;
}

/* ------------------------------------------------------------------ */
/* Dashboard session cookie                                             */
/* ------------------------------------------------------------------ */

export const SESSION_COOKIE = 'eef_session';

export function sessionValue(staff) {
	return `${staff.id}.${sign(['session', staff.id, staff.session_version])}`;
}

export async function staffFromSession(value) {
	const [id, sig] = String(value || '').split('.');
	const staff = await getStaff(id);
	if (!staff) return null;
	return safeEqual(sign(['session', staff.id, staff.session_version]), sig) ? staff : null;
}

/** Signed, expiring state for forms and OAuth round trips. */
export function signedState(purpose, staffId, ttlSeconds = 600) {
	const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
	return `${staffId}.${exp}.${sign(['state', purpose, staffId, exp])}`;
}

export function verifyState(purpose, value, staffId) {
	const [id, exp, sig] = String(value || '').split('.');
	if (Number(id) !== Number(staffId) || !exp || Number(exp) < Date.now() / 1000) return false;
	return safeEqual(sign(['state', purpose, id, exp]), sig);
}
