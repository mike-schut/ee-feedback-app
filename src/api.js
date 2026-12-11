/**
 * Widget API: /api/<site id>/…
 *
 * Called cross-origin from the client's site. Every request is checked
 * against the site's allowed origins (CORS), and identified by the device
 * token in `Authorization: Bearer …`. Tokens are never cookies, so there is no
 * CSRF surface. To anyone without a valid token the API only answers 404s,
 * except /session (which exchanges links for tokens) and /register (guests).
 */
import express from 'express';
import multer from 'multer';
import * as auth from './auth.js';
import * as store from './store.js';
import { HttpError } from './errors.js';
import { saveUpload } from './files.js';
import { onComment } from './notifier.js';
import { config } from './config.js';

const MAX_CHARS = 5000;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024, files: 1, fields: 30 } });

export const api = express.Router({ mergeParams: true });

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/* ------------------------------------------------------------------ */
/* Site, CORS, identity                                                 */
/* ------------------------------------------------------------------ */

api.use(
	wrap(async (req, res, next) => {
		res.set('Cache-Control', 'no-store, private, max-age=0');
		const site = await store.getSite(req.params.site);
		const origin = req.get('Origin');
		if (!site) throw new HttpError(404, 'eef_unknown_site', 'Unknown site.');
		if (origin) {
			if (!auth.siteOrigins(site).includes(origin)) {
				throw new HttpError(403, 'eef_bad_origin', `${origin} is not an allowed origin for this site. Add it in the dashboard.`);
			}
			res.set({
				'Access-Control-Allow-Origin': origin,
				'Access-Control-Allow-Headers': 'Authorization, Content-Type',
				'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE',
				'Access-Control-Expose-Headers': 'X-EEF-Version',
				'Access-Control-Max-Age': '600',
				Vary: 'Origin',
			});
		}
		if (req.method === 'OPTIONS') return res.status(204).end();

		req.site = site;
		const header = req.get('Authorization') || '';
		const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
		req.identity = await auth.identify(token, site);
		req.actor = req.identity.actor;
		next();
	})
);

/** Everything below /session and /register needs a known actor. */
function requireActor(req, res, next) {
	if (req.actor) return next();
	if (req.identity.present) {
		return next(new HttpError(403, 'eef_access_revoked', 'Your feedback access has ended. Please ask the site owner for the current link.'));
	}
	next(new HttpError(404, 'rest_no_route', 'Not found.'));
}

/** Config the widget needs once it knows who this is. */
function sessionPayload(site, actor, token, extra = {}) {
	const staff = actor && actor.moderator;
	return {
		token,
		actor: auth.publicActor(actor),
		siteName: site.name,
		maxUploadMb: site.max_upload_mb,
		showForStaff: site.show_for_staff,
		joinToken: staff ? auth.joinToken(site) : '',
		adminUrl: staff ? `${config.publicUrl}/admin/feedback?site=${encodeURIComponent(site.id)}` : '',
		reviewersUrl: staff ? `${config.publicUrl}/admin/sites/${encodeURIComponent(site.id)}/reviewers` : '',
		...extra,
	};
}

/**
 * POST /session — the widget's first call.
 *
 *  { join }    shared link (?eef_join=…) → guest token, or "welcome back" if already registered
 *  { invite }  personal link from a reviewer's email → reviewer token
 *  { staff }   hand-over from the dashboard → staff token
 *  {}          just check the stored token
 */
api.post(
	'/session',
	express.json(),
	wrap(async (req, res) => {
		const { site } = req;
		const body = req.body || {};

		if (body.staff) {
			const staff = await auth.verifyHandoff(body.staff, site);
			if (!staff) throw new HttpError(403, 'eef_link_expired', 'This sign-in link has expired. Open the site again from the feedback dashboard.');
			return res.json(sessionPayload(site, auth.staffActor(staff), auth.staffToken(staff)));
		}

		if (body.invite) {
			const reviewer = await auth.verifyInvite(body.invite, site);
			if (!reviewer) throw new HttpError(403, 'eef_link_expired', 'This feedback link is no longer active. Please ask the site owner for the current link.');
			await auth.touchReviewer(reviewer);
			return res.json(sessionPayload(site, auth.reviewerActor(reviewer), auth.reviewerToken(reviewer)));
		}

		if (body.join) {
			if (!auth.safeEqual(auth.joinToken(site), String(body.join))) {
				throw new HttpError(403, 'eef_link_expired', 'This feedback link is no longer active. Please ask the site owner for the current link.');
			}
			if (req.actor) {
				// Already registered on this device: confirm who they are rather than
				// silently carrying on as whoever registered here last.
				return res.json(sessionPayload(site, req.actor, null, { welcomeBack: req.actor.type === 'reviewer' }));
			}
			return res.json(sessionPayload(site, null, auth.guestToken(site)));
		}

		if (req.actor) return res.json(sessionPayload(site, req.actor, null));
		if (req.identity.guest) return res.json(sessionPayload(site, null, null));
		if (req.identity.present) {
			throw new HttpError(403, 'eef_access_revoked', 'Your feedback access has ended. Please ask the site owner for the current link.');
		}
		throw new HttpError(404, 'rest_no_route', 'Not found.');
	})
);

/** Registration popup: a guest enters their name and email, and this device becomes that reviewer. */
api.post(
	'/register',
	express.json(),
	wrap(async (req, res) => {
		if (!req.identity.guest) throw new HttpError(403, 'eef_not_guest', 'Please open the feedback link again.');
		const body = req.body || {};
		const reviewer = await store.registerReviewer(req.site.id, body.name, body.email);
		await auth.touchReviewer(reviewer);
		res.json({ token: auth.reviewerToken(reviewer), actor: auth.publicActor(auth.reviewerActor(reviewer)) });
	})
);

api.use(requireActor);

/** "Not you?": forget this device's reviewer; it goes back to guest so someone else can register. */
api.post(
	'/signout',
	wrap(async (req, res) => {
		if (req.actor.type !== 'reviewer') throw new HttpError(400, 'eef_not_reviewer', 'Only reviewers can sign out here.');
		res.json({ signed_out: true, token: auth.guestToken(req.site) });
	})
);

/* ------------------------------------------------------------------ */
/* Threads                                                              */
/* ------------------------------------------------------------------ */

function cleanBody(body) {
	return String(body ?? '')
		.replace(/\r\n?/g, '\n')
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
		.trim()
		.slice(0, MAX_CHARS);
}

function cleanText(text, max) {
	return String(text ?? '').replace(/[\u0000-\u001f]/g, ' ').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * Full thread list for a page, or 204 when the client's `v` (from a previous
 * X-EEF-Version header) shows nothing has changed.
 */
api.get(
	'/threads',
	wrap(async (req, res) => {
		const { site, actor } = req;
		if (!store.isSiteUrl(site, req.query.page_url)) throw new HttpError(400, 'eef_bad_url', 'Invalid page URL.');
		const key = store.pageKey(req.query.page_url);
		const version = await store.pageVersion(site.id, key);
		res.set('X-EEF-Version', version);
		if (req.query.v && req.query.v === version) return res.status(204).end();

		const threads = await store.threadsForPage(site.id, key);
		const groups = await store.commentsForThreads(threads.map((t) => t.id));
		const out = [];
		for (const t of threads) {
			const comments = groups.get(t.id) || [];
			if (comments.length) out.push(store.formatThread(t, comments, actor));
		}
		res.json(out);
	})
);

api.post(
	'/threads',
	upload.single('attachment'),
	wrap(async (req, res) => {
		const { site, actor } = req;
		const b = req.body || {};
		const pageUrl = String(b.page_url || '');
		if (!store.isSiteUrl(site, pageUrl)) throw new HttpError(400, 'eef_bad_url', 'Invalid page URL.');

		const selector = String(b.selector || '').replace(/<[^>]*>/g, '').trim();
		if (!selector || selector.length > 2000) throw new HttpError(400, 'eef_bad_anchor', 'Could not identify the element you clicked.');

		const body = cleanBody(b.body);
		const attachment = req.file ? await saveUpload(req.file, site.max_upload_mb) : null;
		if (!body && !attachment) throw new HttpError(400, 'eef_empty', 'Please write some feedback.');

		const unit = (v) => Math.max(0, Math.min(1, Number(v) || 0));
		const pos = (v) => Math.max(0, Number(v) || 0);
		const threadId = await store.insertThread(
			site.id,
			{
				page_url: pageUrl,
				page_title: cleanText(b.page_title, 255),
				selector,
				element_tag: String(b.element_tag || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 40),
				element_text: cleanText(b.element_text, 250),
				offset_x: unit(b.offset_x),
				offset_y: unit(b.offset_y),
				page_x: pos(b.page_x),
				page_y: pos(b.page_y),
				viewport_w: Math.round(pos(b.viewport_w)),
				viewport_h: Math.round(pos(b.viewport_h)),
			},
			actor
		);
		const commentId = await store.insertComment(threadId, body, actor, attachment);
		await onComment(site, threadId, commentId, actor, true);
		res.status(201).json(await store.threadPayload(threadId, site.id, actor));
	})
);

api.post(
	'/threads/:id/comments',
	upload.single('attachment'),
	wrap(async (req, res) => {
		const { site, actor } = req;
		const thread = await store.getThread(req.params.id, site.id);
		if (!thread) throw new HttpError(404, 'eef_not_found', 'Feedback not found.');

		const body = cleanBody(req.body && req.body.body);
		const attachment = req.file ? await saveUpload(req.file, site.max_upload_mb) : null;
		if (!body && !attachment) throw new HttpError(400, 'eef_empty', 'Please write a reply.');

		const commentId = await store.insertComment(thread.id, body, actor, attachment);
		await onComment(site, thread.id, commentId, actor, false);
		res.status(201).json(await store.threadPayload(thread.id, site.id, actor));
	})
);

api.post(
	'/threads/:id/status',
	express.json(),
	wrap(async (req, res) => {
		const { site, actor } = req;
		const thread = await store.getThread(req.params.id, site.id);
		if (!thread) throw new HttpError(404, 'eef_not_found', 'Feedback not found.');
		if (!actor.moderator && !store.owns(thread, actor)) {
			throw new HttpError(403, 'eef_forbidden', 'You can’t change the status of this feedback.');
		}
		const status = req.body && req.body.status === 'resolved' ? 'resolved' : 'open';
		await store.setStatus(thread.id, status, actor.name);
		res.json(await store.threadPayload(thread.id, site.id, actor));
	})
);

api.delete(
	'/threads/:id',
	wrap(async (req, res) => {
		const { site, actor } = req;
		const payload = await store.threadPayload(req.params.id, site.id, actor);
		if (!payload) throw new HttpError(404, 'eef_not_found', 'Feedback not found.');
		if (!payload.can_delete) throw new HttpError(403, 'eef_forbidden', 'You can’t delete this feedback.');
		await store.deleteThread(payload.id);
		res.json({ deleted: true });
	})
);

/* ------------------------------------------------------------------ */
/* Comments                                                             */
/* ------------------------------------------------------------------ */

api.put(
	'/comments/:id',
	express.json(),
	wrap(async (req, res) => {
		const { site, actor } = req;
		const comment = await store.getComment(req.params.id, site.id);
		if (!comment) throw new HttpError(404, 'eef_not_found', 'Comment not found.');
		if (!store.owns(comment, actor)) throw new HttpError(403, 'eef_forbidden', 'You can only edit your own comments.');

		const body = cleanBody(req.body && req.body.body);
		if (!body && !comment.attachment_file) throw new HttpError(400, 'eef_empty', 'Comments can’t be empty.');
		await store.updateCommentBody(comment.id, body);
		res.json(await store.threadPayload(comment.thread_id, site.id, actor));
	})
);

api.delete(
	'/comments/:id',
	wrap(async (req, res) => {
		const { site, actor } = req;
		const comment = await store.getComment(req.params.id, site.id);
		if (!comment) throw new HttpError(404, 'eef_not_found', 'Comment not found.');
		if (!actor.moderator && !store.owns(comment, actor)) throw new HttpError(403, 'eef_forbidden', 'You can’t delete this comment.');

		// The first comment *is* the thread; delete the thread instead.
		const groups = await store.commentsForThreads([comment.thread_id]);
		if (groups.get(comment.thread_id)[0].id === comment.id) {
			throw new HttpError(400, 'eef_first_comment', 'Delete the whole thread to remove its first comment.');
		}
		await store.deleteComment(comment);
		res.json(await store.threadPayload(comment.thread_id, site.id, actor));
	})
);

/* ------------------------------------------------------------------ */
/* Errors: always JSON { code, message }                                */
/* ------------------------------------------------------------------ */

// eslint-disable-next-line no-unused-vars
api.use((err, req, res, next) => {
	if (err instanceof multer.MulterError) {
		err = new HttpError(400, 'eef_upload_failed', err.code === 'LIMIT_FILE_SIZE' ? 'That image is too large.' : 'The upload failed. Please try again.');
	}
	if (!(err instanceof HttpError)) {
		console.error('[api]', err);
		err = new HttpError(500, 'eef_server_error', 'Something went wrong. Please try again.');
	}
	res.status(err.status).json({ code: err.code, message: err.message });
});
