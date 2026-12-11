/**
 * Dashboard: /admin/…  (All feedback, Sites + reviewers, Team, Settings, Profile)
 *
 * Staff sign in with email + password. The session is a signed cookie on this
 * service's own domain (SameSite=Lax); POSTs must also come from this origin.
 */
import express from 'express';
import * as auth from '../auth.js';
import * as store from '../store.js';
import * as slack from '../slack.js';
import { query, one, getSetting, setSetting } from '../db.js';
import { config } from '../config.js';
import { mailConfigured } from '../mailer.js';
import { html, raw, layout, ago, excerpt } from './views.js';

export const admin = express.Router();
const PER_PAGE = 20;
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

admin.use(express.urlencoded({ extended: false, limit: '200kb' }));
admin.use((req, res, next) => {
	res.set({ 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'X-Robots-Tag': 'noindex, nofollow' });
	next();
});

/* ------------------------------------------------------------------ */
/* Cookies, flash, CSRF                                                 */
/* ------------------------------------------------------------------ */

function cookies(req) {
	const out = {};
	for (const part of String(req.headers.cookie || '').split(';')) {
		const i = part.indexOf('=');
		if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
	}
	return out;
}

function setCookie(res, name, value, maxAge) {
	res.append(
		'Set-Cookie',
		`${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${config.secureCookies ? '; Secure' : ''}`
	);
}

function flash(res, message, type = 'success', link = '') {
	setCookie(res, 'eef_flash', Buffer.from(JSON.stringify({ message, type, link })).toString('base64url'), 60);
}

function takeFlash(req, res) {
	const value = cookies(req).eef_flash;
	if (!value) return null;
	setCookie(res, 'eef_flash', '', 0);
	try {
		return JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
	} catch {
		return null;
	}
}

// Cross-site form posts are refused (SameSite=Lax already withholds the cookie; this is belt and braces).
admin.use((req, res, next) => {
	if (req.method !== 'POST') return next();
	const origin = req.get('Origin');
	const expected = new URL(config.publicUrl).origin;
	if (origin && origin !== expected) {
		console.warn(`Refused dashboard POST from ${origin}; PUBLIC_URL is ${expected}.`);
		return res.status(403).send(`This form was sent from ${origin.replace(/[<>&"]/g, '')}, but PUBLIC_URL is set to ${expected}. Set PUBLIC_URL to the address you use for the dashboard and redeploy.`);
	}
	if (!origin && req.get('Sec-Fetch-Site') && req.get('Sec-Fetch-Site') !== 'same-origin') return res.status(403).send('Bad origin');
	next();
});

/* ------------------------------------------------------------------ */
/* Sign in                                                              */
/* ------------------------------------------------------------------ */

const attempts = new Map();

function loginPage(res, error = '', email = '') {
	res.send(
		layout({
			title: 'Sign in',
			body: html`<form method="post" action="/admin/login" class="card narrow">
				<p class="center"><img src="/images/EachEveryLogo.svg" alt="" width="44" /></p>
				<h1 class="center">${config.brandName}</h1>
				${error ? html`<div class="notice notice-error"><p>${error}</p></div>` : ''}
				<label class="field"><span>Email</span><input type="email" name="email" value="${email}" required autofocus autocomplete="username" /></label>
				<label class="field"><span>Password</span><input type="password" name="password" required autocomplete="current-password" /></label>
				<button class="button primary block">Sign in</button>
			</form>`,
		})
	);
}

admin.get('/login', (req, res) => loginPage(res));

admin.post(
	'/login',
	wrap(async (req, res) => {
		const ip = req.ip;
		const now = Date.now();
		const recent = (attempts.get(ip) || []).filter((t) => t > now - 15 * 60_000);
		if (recent.length >= 10) return loginPage(res.status(429), 'Too many attempts. Please wait a few minutes.');

		const email = String(req.body.email || '').trim();
		const staff = await one('SELECT * FROM staff WHERE lower(email) = lower($1)', [email]);
		if (!staff || !auth.verifyPassword(req.body.password, staff.password_hash)) {
			const { n } = await one('SELECT COUNT(*)::int AS n FROM staff');
			console.warn(`Sign-in failed for "${email}": ${staff ? 'wrong password' : `no account with that email (${n} account(s) exist)`}.`);
			recent.push(now);
			attempts.set(ip, recent);
			return loginPage(res.status(401), 'Wrong email or password.', email);
		}
		attempts.delete(ip);
		await query('UPDATE staff SET last_login_at = now() WHERE id = $1', [staff.id]);
		setCookie(res, auth.SESSION_COOKIE, auth.sessionValue(staff), 30 * 86400);
		const next = String(req.query.next || '');
		res.redirect(next.startsWith('/admin/') ? next : '/admin/feedback');
	})
);

admin.post('/logout', (req, res) => {
	setCookie(res, auth.SESSION_COOKIE, '', 0);
	res.redirect('/admin/login');
});

admin.use(
	wrap(async (req, res, next) => {
		const staff = await auth.staffFromSession(cookies(req)[auth.SESSION_COOKIE]);
		if (!staff) {
			if (req.method === 'GET') return res.redirect(`/admin/login?next=${encodeURIComponent(req.originalUrl)}`);
			return res.redirect('/admin/login');
		}
		req.staff = staff;
		next();
	})
);

function requireAdmin(req, res, next) {
	if (req.staff.is_admin) return next();
	res.status(403).send(layout({ title: 'Not allowed', staff: req.staff, body: html`<h1>Not allowed</h1><p>Only administrators can do that.</p>` }));
}

function page(req, res, opts) {
	res.send(layout({ staff: req.staff, flash: takeFlash(req, res), ...opts }));
}

function back(req, res, fallback) {
	const ref = req.get('Referer');
	res.redirect(ref && ref.startsWith(config.publicUrl + '/admin/') ? ref : fallback);
}

admin.get('/', (req, res) => res.redirect('/admin/feedback'));

/* ------------------------------------------------------------------ */
/* All feedback                                                         */
/* ------------------------------------------------------------------ */

admin.get(
	'/feedback',
	wrap(async (req, res) => {
		const sites = await query('SELECT id, name FROM sites ORDER BY name');
		const q = req.query;
		const status = ['open', 'resolved', 'all'].includes(q.status) ? q.status : 'open';
		const siteId = String(q.site || '');
		const pageKey = String(q.page_key || '');
		const author = String(q.author || '');
		const search = String(q.s || '');
		const paged = Math.max(1, Number(q.paged) || 1);

		const where = ['1=1'];
		const args = [];
		const add = (sql, value) => {
			args.push(value);
			where.push(sql.replace('?', `$${args.length}`));
		};
		if (status !== 'all') add('t.status = ?', status);
		if (siteId) add('t.site_id = ?', siteId);
		if (pageKey) add('t.page_key = ?', pageKey);
		if (author) add('t.author_email = ?', author);
		if (search) add('EXISTS (SELECT 1 FROM comments sc WHERE sc.thread_id = t.id AND sc.body ILIKE ?)', `%${search.replace(/[\\%_]/g, '\\$&')}%`);
		const whereSql = where.join(' AND ');

		const total = Number((await one(`SELECT COUNT(*) n FROM threads t WHERE ${whereSql}`, args)).n);
		const threads = await query(
			`SELECT t.*, s.name AS site_name, (SELECT MAX(created_at) FROM comments lc WHERE lc.thread_id = t.id) AS last_activity
			 FROM threads t JOIN sites s ON s.id = t.site_id WHERE ${whereSql}
			 ORDER BY last_activity DESC NULLS LAST LIMIT ${PER_PAGE} OFFSET ${(paged - 1) * PER_PAGE}`,
			args
		);
		const groups = await store.commentsForThreads(threads.map((t) => t.id));
		const scope = siteId ? 'WHERE site_id = $1' : '';
		const scopeArgs = siteId ? [siteId] : [];
		const pages = await query(`SELECT page_key, MAX(page_title) AS page_title FROM threads ${scope} GROUP BY page_key ORDER BY 2`, scopeArgs);
		const authors = await query(`SELECT author_email, MAX(author_name) AS author_name FROM threads ${scope} GROUP BY author_email ORDER BY 2`, scopeArgs);

		const link = (changes) => {
			const params = new URLSearchParams({ status, site: siteId, page_key: pageKey, author, s: search, ...changes });
			for (const [k, v] of [...params]) if (!v) params.delete(k);
			return `/admin/feedback?${params}`;
		};
		const pagesTotal = Math.ceil(total / PER_PAGE);

		page(req, res, {
			title: 'Feedback',
			active: 'feedback',
			body: html`
				<h1>Feedback</h1>
				${!sites.length ? html`<div class="notice notice-info"><p>No sites yet. <a href="/admin/sites">Add your first site</a> to get the embed snippet.</p></div>` : ''}
				<ul class="tabs">
					${['open', 'resolved', 'all'].map((s) => html`<li><a href="${link({ status: s, paged: '' })}" class="${status === s ? 'on' : ''}">${s[0].toUpperCase() + s.slice(1)}</a></li>`)}
				</ul>
				<form method="get" class="filters">
					<input type="hidden" name="status" value="${status}" />
					<select name="site" onchange="this.form.page_key.value='';this.form.author.value='';this.form.submit()">
						<option value="">All sites</option>
						${sites.map((s) => html`<option value="${s.id}" ${s.id === siteId ? raw('selected') : ''}>${s.name}</option>`)}
					</select>
					<select name="page_key">
						<option value="">All pages</option>
						${pages.map((p) => html`<option value="${p.page_key}" ${p.page_key === pageKey ? raw('selected') : ''}>${p.page_title || p.page_key}</option>`)}
					</select>
					<select name="author">
						<option value="">All authors</option>
						${authors.map((a) => html`<option value="${a.author_email}" ${a.author_email === author ? raw('selected') : ''}>${a.author_name}</option>`)}
					</select>
					<input type="search" name="s" value="${search}" placeholder="Search feedback…" />
					<button class="button">Filter</button>
				</form>
				<table class="table">
					<thead><tr><th class="col-feedback">Feedback</th><th>Author</th><th>Page</th><th>Status</th><th>Last activity</th></tr></thead>
					<tbody>
						${!threads.length ? html`<tr><td colspan="5">No feedback found.</td></tr>` : ''}
						${threads.map((t) => {
							const comments = groups.get(t.id) || [];
							const first = comments[0];
							const replies = comments.slice(1);
							return html`<tr>
								<td class="col-feedback">
									<strong>${first ? excerpt(first.body, 160) || '(image)' : ''}</strong>
									${first && first.attachment_file ? html` <span class="muted" title="Has image">📎</span>` : ''}
									<div class="meta">
										${t.element_tag ? `On <${t.element_tag}>${t.element_text ? ` “${excerpt(t.element_text, 60)}”` : ''} · ` : ''}${t.viewport_h ? `${t.viewport_w}×${t.viewport_h}` : `${t.viewport_w}px wide`}
									</div>
									${replies.length
										? html`<details class="replies"><summary>${replies.length} ${replies.length === 1 ? 'reply' : 'replies'}</summary>
											${replies.map((r) => html`<div class="reply"><strong>${r.author_name}</strong> <span class="meta">${ago(r.created_at)}</span><div class="pre">${r.body}</div></div>`)}
										</details>`
										: ''}
									<div class="row-actions">
										<a href="/admin/threads/${t.id}/view" target="_blank" rel="noopener">View on page</a> ·
										<form method="post" action="/admin/threads/${t.id}/${t.status === 'open' ? 'resolve' : 'reopen'}" class="inline"><button class="linkish">${t.status === 'open' ? 'Resolve' : 'Reopen'}</button></form> ·
										<form method="post" action="/admin/threads/${t.id}/delete" class="inline"><button class="linkish danger confirm" data-confirm="Delete this feedback thread and all its replies?">Delete</button></form>
									</div>
								</td>
								<td>${t.author_name}<div class="meta">${t.author_type === 'reviewer' ? 'Reviewer' : 'Team'}</div></td>
								<td><a href="${link({ site: t.site_id, page_key: t.page_key, paged: '' })}">${t.page_title || t.page_key}</a>${!siteId && sites.length > 1 ? html`<div class="meta">${t.site_name}</div>` : ''}</td>
								<td><span class="status status-${t.status}">${t.status === 'open' ? 'Open' : 'Resolved'}</span>${t.status === 'resolved' && t.resolved_by ? html`<div class="meta">by ${t.resolved_by}</div>` : ''}</td>
								<td>${ago(t.last_activity)}</td>
							</tr>`;
						})}
					</tbody>
				</table>
				${pagesTotal > 1
					? html`<p class="pager">${Array.from({ length: pagesTotal }, (_, i) => i + 1).map((n) =>
							n === paged ? html`<strong>${n}</strong>` : html`<a href="${link({ paged: String(n) })}">${n}</a>`
						)}</p>`
					: ''}`,
		});
	})
);

admin.post(
	'/threads/:id/:action',
	wrap(async (req, res) => {
		const thread = await one('SELECT * FROM threads WHERE id = $1', [Number(req.params.id) || 0]);
		if (thread) {
			if (req.params.action === 'resolve' || req.params.action === 'reopen') {
				await store.setStatus(thread.id, req.params.action === 'resolve' ? 'resolved' : 'open', req.staff.name);
				flash(res, req.params.action === 'resolve' ? 'Feedback resolved.' : 'Feedback reopened.');
			} else if (req.params.action === 'delete') {
				await store.deleteThread(thread.id);
				flash(res, 'Feedback deleted.');
			}
		}
		back(req, res, '/admin/feedback');
	})
);

/* ------------------------------------------------------------------ */
/* Sites                                                                */
/* ------------------------------------------------------------------ */

function snippet(site) {
	return `<Script\n  src="${config.publicUrl}/widget.js"\n  data-site="${site.id}"\n  strategy="afterInteractive"\n/>`;
}

admin.get(
	'/sites',
	wrap(async (req, res) => {
		const sites = await query(
			`SELECT s.*, (SELECT COUNT(*) FROM threads t WHERE t.site_id = s.id AND t.status = 'open') AS open_count
			 FROM sites s ORDER BY s.name`
		);
		page(req, res, {
			title: 'Sites',
			active: 'sites',
			body: html`
				<h1>Sites</h1>
				<table class="table">
					<thead><tr><th>Site</th><th>Origins</th><th>Open feedback</th><th></th></tr></thead>
					<tbody>
						${!sites.length ? html`<tr><td colspan="4">No sites yet.</td></tr>` : ''}
						${sites.map(
							(s) => html`<tr>
								<td><strong><a href="/admin/sites/${s.id}">${s.name}</a></strong><div class="meta code">${s.id}</div></td>
								<td class="code small">${auth.siteOrigins(s).join('\n')}</td>
								<td><a href="/admin/feedback?site=${s.id}">${s.open_count}</a></td>
								<td class="actions">
									<a class="button small primary" href="/admin/sites/${s.id}/open" target="_blank" rel="noopener">Open site with feedback</a>
									<a class="button small" href="/admin/sites/${s.id}/reviewers">Reviewers</a>
									<a class="button small" href="/admin/sites/${s.id}">Settings</a>
								</td>
							</tr>`
						)}
					</tbody>
				</table>
				${req.staff.is_admin
					? html`<form method="post" action="/admin/sites" class="card">
						<h2>Add a site</h2>
						<label class="field"><span>Name</span><input name="name" required placeholder="Acme marketing site" /></label>
						<label class="field"><span>ID <small class="muted">(used in the script tag; letters, numbers and dashes)</small></span><input name="id" required pattern="[a-z0-9-]{2,40}" placeholder="acme" /></label>
						<label class="field"><span>Origins <small class="muted">(one per line: production, previews, local dev)</small></span><textarea name="origins" rows="3" required placeholder="https://www.acme.com&#10;http://localhost:3000"></textarea></label>
						<button class="button primary">Add site</button>
					</form>`
					: ''}`,
		});
	})
);

function cleanOrigins(text) {
	const out = [];
	for (const line of String(text || '').split(/[\s,]+/)) {
		if (!line.trim()) continue;
		try {
			const url = new URL(line.trim());
			if (/^https?:$/.test(url.protocol) && !out.includes(url.origin)) out.push(url.origin);
		} catch {
			/* skip */
		}
	}
	return out.join('\n');
}

admin.post(
	'/sites',
	requireAdmin,
	wrap(async (req, res) => {
		const id = String(req.body.id || '').trim().toLowerCase();
		const name = String(req.body.name || '').trim().slice(0, 100);
		const origins = cleanOrigins(req.body.origins);
		if (!/^[a-z0-9-]{2,40}$/.test(id) || !name || !origins) {
			flash(res, 'Please give the site a name, an ID (letters, numbers, dashes) and at least one origin like https://www.example.com.', 'error');
			return res.redirect('/admin/sites');
		}
		if (await store.getSite(id)) {
			flash(res, `A site with the ID “${id}” already exists.`, 'error');
			return res.redirect('/admin/sites');
		}
		store.forgetSite(id);
		await query('INSERT INTO sites (id, name, origins, recipients) VALUES ($1, $2, $3, $4)', [id, name, origins, req.staff.email]);
		flash(res, 'Site added. Add the snippet below to the site’s root layout.');
		res.redirect(`/admin/sites/${id}`);
	})
);

async function loadSite(req, res, next) {
	const site = await one('SELECT * FROM sites WHERE id = $1', [req.params.id]);
	if (!site) return res.status(404).send(layout({ title: 'Not found', staff: req.staff, body: html`<h1>Site not found</h1>` }));
	req.site = site;
	next();
}

/** Hand the signed-in staff member over to the site, where the widget picks them up. */
admin.get(
	'/sites/:id/open',
	wrap(loadSite),
	(req, res) => {
		const page = String(req.query.url || '');
		const target = page && store.isSiteUrl(req.site, page) ? new URL(page) : new URL((auth.firstOrigin(req.site) || '') + '/');
		target.hash = /^\d+$/.test(String(req.query.thread || '')) ? `eef-thread-${req.query.thread}` : '';
		target.searchParams.set('eef_staff', auth.staffHandoff(req.staff, req.site));
		res.redirect(target.toString());
	}
);

/** "View on page" for team members: signs this browser in on the site, then opens the thread. */
admin.get(
	'/threads/:id/view',
	wrap(async (req, res) => {
		const t = await one('SELECT id, site_id, page_url FROM threads WHERE id = $1', [Number(req.params.id) || 0]);
		if (!t) return res.status(404).send(layout({ title: 'Not found', staff: req.staff, body: html`<h1>That feedback no longer exists.</h1>` }));
		res.redirect(`/admin/sites/${encodeURIComponent(t.site_id)}/open?url=${encodeURIComponent(t.page_url)}&thread=${t.id}`);
	})
);

admin.get(
	'/sites/:id',
	wrap(loadSite),
	(req, res) => {
		const s = req.site;
		const disabled = req.staff.is_admin ? '' : raw('disabled');
		page(req, res, {
			title: s.name,
			active: 'sites',
			body: html`
				<p class="crumbs"><a href="/admin/sites">Sites</a> /</p>
				<h1>${s.name}</h1>
				<p>
					<a class="button primary" href="/admin/sites/${s.id}/open" target="_blank" rel="noopener">Open site with feedback</a>
					<a class="button" href="/admin/sites/${s.id}/reviewers">Reviewers &amp; share link</a>
					<a class="button" href="/admin/feedback?site=${s.id}">Feedback</a>
				</p>
				<div class="card">
					<h2>Install</h2>
					<p>Add this to the site’s root layout (<code>app/layout.tsx</code>, or <code>pages/_app.tsx</code>), with <code>import Script from 'next/script'</code>:</p>
					<p class="copy-row"><textarea readonly rows="5" class="code copy-input">${snippet(s)}</textarea><button type="button" class="button copy-btn">Copy</button></p>
					<p class="muted">Any other site: <code>&lt;script src="${config.publicUrl}/widget.js" data-site="${s.id}" defer&gt;&lt;/script&gt;</code>. Visitors without a review link or staff sign-in get nothing beyond the (cached) script file.</p>
				</div>
				<form method="post" action="/admin/sites/${s.id}" class="card">
					<h2>Settings</h2>
					<label class="field"><span>Name</span><input name="name" value="${s.name}" required ${disabled} /></label>
					<label class="field"><span>Allowed origins <small class="muted">(one per line; the widget only works on these)</small></span><textarea name="origins" rows="4" class="code" ${disabled}>${s.origins}</textarea></label>
					<label class="field"><span>Notify these addresses <small class="muted">(new threads and reviewer replies; blank = off)</small></span><textarea name="recipients" rows="2" ${disabled}>${s.recipients}</textarea></label>
					<div class="grid3">
						<label class="field"><span>Quiet period (minutes)</span><input type="number" min="1" max="1440" name="debounce_minutes" value="${s.debounce_minutes}" ${disabled} /></label>
						<label class="field"><span>Maximum delay (minutes)</span><input type="number" min="1" max="10080" name="max_delay_minutes" value="${s.max_delay_minutes}" ${disabled} /></label>
						<label class="field"><span>Max image size (MB)</span><input type="number" min="1" max="50" name="max_upload_mb" value="${s.max_upload_mb}" ${disabled} /></label>
					</div>
					<p class="muted">Digests wait until there has been no new activity for the quiet period, then send everything as one message. During a long, busy session a digest still goes out at least every “maximum delay”.</p>
					<label class="check"><input type="checkbox" name="show_for_staff" value="1" ${s.show_for_staff ? raw('checked') : ''} ${disabled} /> Show the feedback toolbar to signed-in team members</label>
					${req.staff.is_admin ? html`<p><button class="button primary">Save</button></p>` : ''}
				</form>
				${req.staff.is_admin
					? html`<form method="post" action="/admin/sites/${s.id}/delete" class="card danger-zone">
						<h2>Delete site</h2>
						<p>Removes the site with all its feedback, reviewers and images.</p>
						<button class="button danger confirm" data-confirm="Delete ${s.name} and all its feedback? This can’t be undone.">Delete site</button>
					</form>`
					: ''}`,
		});
	}
);

const clampInt = (v, min, max, fallback) => Math.max(min, Math.min(max, Math.round(Number(v)) || fallback));

admin.post(
	'/sites/:id',
	requireAdmin,
	wrap(loadSite),
	wrap(async (req, res) => {
		const b = req.body;
		const debounce = clampInt(b.debounce_minutes, 1, 1440, 15);
		const origins = cleanOrigins(b.origins);
		if (!origins) {
			flash(res, 'Add at least one origin like https://www.example.com.', 'error');
			return res.redirect(`/admin/sites/${req.site.id}`);
		}
		await query(
			`UPDATE sites SET name = $1, origins = $2, recipients = $3, debounce_minutes = $4, max_delay_minutes = $5,
			 max_upload_mb = $6, show_for_staff = $7 WHERE id = $8`,
			[
				String(b.name || req.site.name).trim().slice(0, 100) || req.site.name,
				origins,
				String(b.recipients || '').slice(0, 2000),
				debounce,
				Math.max(debounce, clampInt(b.max_delay_minutes, 1, 10080, 120)),
				clampInt(b.max_upload_mb, 1, 50, 5),
				!!b.show_for_staff,
				req.site.id,
			]
		);
		store.forgetSite(req.site.id);
		flash(res, 'Settings saved.');
		res.redirect(`/admin/sites/${req.site.id}`);
	})
);

admin.post(
	'/sites/:id/delete',
	requireAdmin,
	wrap(loadSite),
	wrap(async (req, res) => {
		const { deleteFile } = await import('../files.js');
		const files = await query(
			"SELECT c.attachment_file FROM comments c JOIN threads t ON t.id = c.thread_id WHERE t.site_id = $1 AND c.attachment_file <> ''",
			[req.site.id]
		);
		for (const f of files) await deleteFile(f.attachment_file);
		await query('DELETE FROM sites WHERE id = $1', [req.site.id]);
		store.forgetSite(req.site.id);
		flash(res, `${req.site.name} deleted.`);
		res.redirect('/admin/sites');
	})
);

/* ------------------------------------------------------------------ */
/* Reviewers + the shared link                                          */
/* ------------------------------------------------------------------ */

admin.get(
	'/sites/:id/reviewers',
	wrap(loadSite),
	wrap(async (req, res) => {
		const s = req.site;
		const reviewers = await query(
			`SELECT r.*, (SELECT COUNT(*) FROM comments c WHERE c.author_type = 'reviewer' AND c.author_id = r.id) AS comment_count
			 FROM reviewers r WHERE r.site_id = $1 ORDER BY r.created_at DESC`,
			[s.id]
		);
		page(req, res, {
			title: `Reviewers · ${s.name}`,
			active: 'sites',
			body: html`
				<p class="crumbs"><a href="/admin/sites">Sites</a> / <a href="/admin/sites/${s.id}">${s.name}</a> /</p>
				<h1>Reviewers</h1>
				<div class="card">
					<h2>Shared review link</h2>
					<p>Send this one link to everyone who should give feedback. When someone opens it, they enter their name and email once and that device is registered. It works on any page: use “Share” in the toolbar on the site to get it for a specific page.</p>
					${auth.firstOrigin(s)
						? html`<p class="copy-row"><input type="text" readonly class="code copy-input" value="${auth.joinUrl(s)}" /><button type="button" class="button primary copy-btn">Copy link</button></p>`
						: html`<p class="muted">Add an origin in the site settings first.</p>`}
					<form method="post" action="/admin/sites/${s.id}/reset-link">
						<button class="button confirm" data-confirm="Create a new link? The current link stops working immediately, and anyone who opened it but hasn’t registered yet loses access. People who already registered keep their access.">Reset link</button>
						<span class="muted">Use this if the link was shared somewhere it shouldn’t be.</span>
					</form>
				</div>
				<h2>Registered reviewers</h2>
				<p class="muted">People who registered through the shared link. Registering again with the same email on another device joins the same reviewer. Revoking signs them out everywhere and stops that email from registering again. There is no email verification, so reset the link if it leaks.</p>
				<table class="table">
					<thead><tr><th>Name</th><th>Email</th><th>Comments</th><th>Registered</th><th>Last seen</th><th>Status</th><th>Actions</th></tr></thead>
					<tbody>
						${!reviewers.length ? html`<tr><td colspan="7">No one has registered yet.</td></tr>` : ''}
						${reviewers.map(
							(r) => html`<tr>
								<td><strong>${r.name}</strong></td>
								<td>${r.email}</td>
								<td>${r.comment_count}</td>
								<td>${ago(r.created_at)}</td>
								<td>${r.last_seen_at ? ago(r.last_seen_at) : '—'}</td>
								<td>${r.revoked_at ? html`<span class="status status-revoked">Revoked</span>` : html`<span class="status status-open">Active</span>`}</td>
								<td class="actions">
									${!r.revoked_at
										? html`<form method="post" action="/admin/reviewers/${r.id}/revoke" class="inline"><button class="button small confirm" data-confirm="Revoke access? They’ll be signed out on every device and can’t register again with this email.">Revoke</button></form>`
										: html`<form method="post" action="/admin/reviewers/${r.id}/restore" class="inline"><button class="button small">Restore</button></form>
											<form method="post" action="/admin/reviewers/${r.id}/delete" class="inline"><button class="button small danger confirm" data-confirm="Delete this reviewer? Their existing feedback is kept, and they could register again with the shared link.">Delete</button></form>`}
								</td>
							</tr>`
						)}
					</tbody>
				</table>`,
		});
	})
);

admin.post(
	'/sites/:id/reset-link',
	wrap(loadSite),
	wrap(async (req, res) => {
		const site = await one('UPDATE sites SET link_version = link_version + 1 WHERE id = $1 RETURNING *', [req.site.id]);
		store.forgetSite(site.id);
		flash(res, 'New shared link created. The old one no longer works. Send this one instead:', 'success', auth.firstOrigin(site) ? auth.joinUrl(site) : '');
		res.redirect(`/admin/sites/${site.id}/reviewers`);
	})
);

admin.post(
	'/reviewers/:id/:action',
	wrap(async (req, res) => {
		const id = Number(req.params.id) || 0;
		const reviewer = await one('SELECT * FROM reviewers WHERE id = $1', [id]);
		if (!reviewer) return res.redirect('/admin/sites');
		switch (req.params.action) {
			case 'revoke':
				// Bumping the session version kills every token and personal link at once.
				await query('UPDATE reviewers SET revoked_at = now(), session_version = session_version + 1 WHERE id = $1', [id]);
				flash(res, 'Access revoked. They’ve been signed out on every device.');
				break;
			case 'restore':
				await query('UPDATE reviewers SET revoked_at = NULL WHERE id = $1', [id]);
				flash(res, 'Access restored. They can register again with the shared link.');
				break;
			case 'delete':
				await query('DELETE FROM reviewers WHERE id = $1', [id]);
				flash(res, 'Reviewer deleted.');
				break;
		}
		res.redirect(`/admin/sites/${reviewer.site_id}/reviewers`);
	})
);

/* ------------------------------------------------------------------ */
/* Team (admins)                                                        */
/* ------------------------------------------------------------------ */

admin.get(
	'/staff',
	requireAdmin,
	wrap(async (req, res) => {
		const staff = await query('SELECT * FROM staff ORDER BY name');
		page(req, res, {
			title: 'Team',
			active: 'staff',
			body: html`
				<h1>Team</h1>
				<p class="muted">Team members sign in here, see every site’s feedback, can resolve or delete anything, and manage reviewers. Administrators also manage sites, the team and settings.</p>
				<table class="table">
					<thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Last sign-in</th><th>Actions</th></tr></thead>
					<tbody>
						${staff.map(
							(s) => html`<tr>
								<td><strong>${s.name}</strong>${s.id === req.staff.id ? html` <span class="muted">(you)</span>` : ''}</td>
								<td>${s.email}</td>
								<td>${s.is_admin ? 'Administrator' : 'Editor'}</td>
								<td>${s.last_login_at ? ago(s.last_login_at) : '—'}</td>
								<td class="actions">
									${s.id !== req.staff.id
										? html`<form method="post" action="/admin/staff/${s.id}/role" class="inline"><button class="button small">${s.is_admin ? 'Make editor' : 'Make administrator'}</button></form>
											<form method="post" action="/admin/staff/${s.id}/password" class="inline"><button class="button small confirm" data-confirm="Set a new temporary password for ${s.name}? They’ll be signed out everywhere.">Reset password</button></form>
											<form method="post" action="/admin/staff/${s.id}/delete" class="inline"><button class="button small danger confirm" data-confirm="Remove ${s.name}? Their feedback is kept.">Remove</button></form>`
										: ''}
								</td>
							</tr>`
						)}
					</tbody>
				</table>
				<form method="post" action="/admin/staff" class="card">
					<h2>Add a team member</h2>
					<div class="grid3">
						<label class="field"><span>Name</span><input name="name" required /></label>
						<label class="field"><span>Email</span><input type="email" name="email" required /></label>
						<label class="field"><span>Role</span><select name="is_admin"><option value="">Editor</option><option value="1">Administrator</option></select></label>
					</div>
					<p class="muted">You’ll get a temporary password to send them. They can change it under their profile.</p>
					<button class="button primary">Add</button>
				</form>`,
		});
	})
);

function tempPassword() {
	return auth.randomToken(9);
}

admin.post(
	'/staff',
	requireAdmin,
	wrap(async (req, res) => {
		const name = String(req.body.name || '').trim().slice(0, 100);
		const email = String(req.body.email || '').trim();
		if (!name || !store.isEmail(email)) {
			flash(res, 'Please enter a name and a valid email.', 'error');
			return res.redirect('/admin/staff');
		}
		if (await one('SELECT 1 FROM staff WHERE lower(email) = lower($1)', [email])) {
			flash(res, 'Someone with that email is already on the team.', 'error');
			return res.redirect('/admin/staff');
		}
		const password = tempPassword();
		await query('INSERT INTO staff (name, email, password_hash, is_admin) VALUES ($1, $2, $3, $4)', [name, email, auth.hashPassword(password), !!req.body.is_admin]);
		flash(res, `${name} added. Send them the sign-in page and this temporary password:`, 'success', `${config.publicUrl}/admin/login  ·  ${password}`);
		res.redirect('/admin/staff');
	})
);

admin.post(
	'/staff/:id/:action',
	requireAdmin,
	wrap(async (req, res) => {
		const id = Number(req.params.id) || 0;
		const target = await one('SELECT * FROM staff WHERE id = $1', [id]);
		if (!target || id === req.staff.id) return res.redirect('/admin/staff');
		if (req.params.action === 'role') {
			await query('UPDATE staff SET is_admin = NOT is_admin WHERE id = $1', [id]);
			flash(res, `${target.name} is now ${target.is_admin ? 'an editor' : 'an administrator'}.`);
		} else if (req.params.action === 'password') {
			const password = tempPassword();
			await query('UPDATE staff SET password_hash = $1, session_version = session_version + 1 WHERE id = $2', [auth.hashPassword(password), id]);
			flash(res, `New temporary password for ${target.name}:`, 'success', password);
		} else if (req.params.action === 'delete') {
			await query('DELETE FROM staff WHERE id = $1', [id]);
			flash(res, `${target.name} removed.`);
		}
		res.redirect('/admin/staff');
	})
);

/* ------------------------------------------------------------------ */
/* Settings (admins): email sender, Slack app                           */
/* ------------------------------------------------------------------ */

admin.get(
	'/settings',
	requireAdmin,
	wrap(async (req, res) => {
		const mail = (await getSetting('mail', {})) || {};
		const s = (await getSetting('slack', {})) || {};
		page(req, res, {
			title: 'Settings',
			active: 'settings',
			body: html`
				<h1>Settings</h1>
				<form method="post" action="/admin/settings">
					<div class="card">
						<h2>Email</h2>
						${!mailConfigured() ? html`<div class="notice notice-warning"><p>No email provider is configured, so digests are only written to the server log. Set <code>RESEND_API_KEY</code> or <code>SMTP_URL</code> in Railway.</p></div>` : ''}
						<div class="grid3">
							<label class="field"><span>From name</span><input name="from_name" value="${mail.from_name || ''}" placeholder="${config.brandName}" /></label>
							<label class="field"><span>From email</span><input type="email" name="from_email" value="${mail.from_email || ''}" placeholder="feedback@yourdomain.com" /></label>
						</div>
						<p class="muted">Leave blank to use <code>MAIL_FROM</code>. With Resend, the domain must be verified there.</p>
					</div>
					<div class="card" id="slack">
						<h2>Slack</h2>
						<p>Team members can get feedback summaries in Slack instead of by email, from their profile. You need a Slack app first:</p>
						<ol>
							<li>Go to <a href="https://api.slack.com/apps" target="_blank" rel="noopener">api.slack.com/apps</a>, click “Create New App”, choose “From an app manifest”, and pick your workspace.</li>
							<li>Paste this manifest (JSON), then create the app:
								<textarea readonly rows="8" class="code copy-input" onclick="this.select()">${JSON.stringify(slack.manifest(), null, 2)}</textarea></li>
							<li>Under “Basic Information → App Credentials”, copy the Client ID and Client Secret below and save.</li>
						</ol>
						${!config.publicUrl.startsWith('https://') ? html`<div class="notice notice-warning"><p>Slack requires HTTPS for the redirect URL, so it can’t connect until PUBLIC_URL uses https://.</p></div>` : ''}
						<p class="muted">Redirect URL (already in the manifest): <code>${slack.redirectUri()}</code></p>
						<div class="grid3">
							<label class="field"><span>Client ID</span><input name="slack_client_id" value="${s.client_id || ''}" class="code" autocomplete="off" /></label>
							<label class="field"><span>Client Secret</span><input type="password" name="slack_client_secret" value="" class="code" autocomplete="new-password" placeholder="${s.client_secret ? 'Saved. Leave blank to keep it.' : ''}" /></label>
						</div>
						${s.client_id || s.client_secret ? html`<label class="check"><input type="checkbox" name="slack_clear" value="1" /> Remove Slack credentials</label>` : ''}
					</div>
					<button class="button primary">Save settings</button>
				</form>`,
		});
	})
);

admin.post(
	'/settings',
	requireAdmin,
	wrap(async (req, res) => {
		const b = req.body;
		await setSetting('mail', {
			from_name: String(b.from_name || '').trim().slice(0, 100),
			from_email: store.isEmail(String(b.from_email || '').trim()) ? String(b.from_email).trim() : '',
		});
		const current = (await getSetting('slack', {})) || {};
		const secret = String(b.slack_client_secret || '').trim();
		const next = b.slack_clear
			? {}
			: {
					client_id: String(b.slack_client_id || '').trim().slice(0, 100),
					client_secret: secret ? auth.encrypt(secret) : current.client_secret || '',
				};
		await setSetting('slack', next);
		flash(res, 'Settings saved.');
		res.redirect('/admin/settings');
	})
);

/* ------------------------------------------------------------------ */
/* Profile: name, password, notifications, Slack                        */
/* ------------------------------------------------------------------ */

admin.get(
	'/profile',
	wrap(async (req, res) => {
		const me = req.staff;
		const slackReady = await slack.configured();
		const conn = slack.connection(me);
		const list = conn ? await slack.channels(me) : [];
		const channelList = Array.isArray(list) ? list : [];
		const sites = await query('SELECT * FROM sites ORDER BY name LIMIT 1');
		const debounce = sites[0] ? sites[0].debounce_minutes : 15;

		page(req, res, {
			title: 'Your profile',
			active: 'profile',
			body: html`
				<h1>Your profile</h1>
				<form method="post" action="/admin/profile" class="card">
					<h2>Account</h2>
					<div class="grid3">
						<label class="field"><span>Name <small class="muted">(shown on your comments)</small></span><input name="name" value="${me.name}" required /></label>
						<label class="field"><span>Email</span><input value="${me.email}" disabled /></label>
					</div>
					<div class="grid3">
						<label class="field"><span>Current password</span><input type="password" name="current_password" autocomplete="current-password" /></label>
						<label class="field"><span>New password <small class="muted">(10+ characters)</small></span><input type="password" name="new_password" autocomplete="new-password" minlength="10" /></label>
					</div>
					<p class="muted">Changing your password signs you out of every other browser and of the feedback toolbar on every site.</p>

					<h2 id="notifications">Feedback notifications</h2>
					<label class="check"><input type="checkbox" name="notify_enabled" value="1" ${me.notify_enabled ? raw('checked') : ''} /> Send me a summary when new feedback or reviewer replies come in, on any site</label>
					<p class="muted">Summaries go out after about ${debounce} minutes without new activity.</p>
					<fieldset class="radios">
						<legend>Deliver via</legend>
						<label><input type="radio" name="notify_method" value="email" ${me.notify_method !== 'slack' ? raw('checked') : ''} /> Email (${me.email})</label>
						<label><input type="radio" name="notify_method" value="slack" ${me.notify_method === 'slack' ? raw('checked') : ''} ${!conn ? raw('disabled') : ''} /> Slack</label>
					</fieldset>
					${conn
						? html`<label class="field"><span>Send Slack messages to</span>
							<select name="slack_target">
								<option value="dm" ${conn.target === 'dm' ? raw('selected') : ''}>Direct message to me</option>
								${conn.target !== 'dm' && !channelList.some(([id]) => id === conn.target) ? html`<option value="${conn.target}" selected>${conn.target_name || conn.target}</option>` : ''}
								${channelList.length ? html`<optgroup label="Channels">${channelList.map(([id, label]) => html`<option value="${id}" ${id === conn.target ? raw('selected') : ''}>${label}</option>`)}</optgroup>` : ''}
							</select></label>
							<p class="muted">${!Array.isArray(list) ? list.error : 'Private channels only appear after you invite the app to them (/invite).'}</p>`
						: ''}
					<button class="button primary">Save profile</button>
				</form>

				<div class="card">
					<h2>Slack</h2>
					${!slackReady
						? html`<p class="muted">Slack isn’t set up yet. ${me.is_admin ? html`Add your Slack app credentials in <a href="/admin/settings#slack">Settings</a>.` : 'Ask an administrator to configure it.'}</p>`
						: !conn
							? html`<p><a class="button" href="/admin/slack/connect">Connect Slack</a></p>`
							: html`
								${conn.error ? html`<div class="notice notice-error"><p>${conn.error} Notifications are being sent by email until this is fixed.</p></div>` : ''}
								<p>Connected to the <strong>${conn.team_name}</strong> workspace.</p>
								<div class="actions">
									<form method="post" action="/admin/slack/test" class="inline"><button class="button">Send test message</button></form>
									<a class="button" href="/admin/slack/connect">Reconnect</a>
									<form method="post" action="/admin/slack/disconnect" class="inline"><button class="button danger">Disconnect</button></form>
								</div>
								<p class="muted">Save your profile after changing the destination, then send a test message.</p>`}
				</div>`,
		});
	})
);

admin.post(
	'/profile',
	wrap(async (req, res) => {
		const me = req.staff;
		const b = req.body;
		const name = String(b.name || '').trim().slice(0, 100) || me.name;

		if (b.new_password) {
			if (String(b.new_password).length < 10) {
				flash(res, 'New passwords need at least 10 characters.', 'error');
				return res.redirect('/admin/profile');
			}
			if (!auth.verifyPassword(b.current_password, me.password_hash)) {
				flash(res, 'Your current password was wrong, so nothing was changed.', 'error');
				return res.redirect('/admin/profile');
			}
			const updated = await one('UPDATE staff SET password_hash = $1, session_version = session_version + 1 WHERE id = $2 RETURNING *', [
				auth.hashPassword(b.new_password),
				me.id,
			]);
			setCookie(res, auth.SESSION_COOKIE, auth.sessionValue(updated), 30 * 86400);
		}

		const method = b.notify_method === 'slack' && slack.connection(me) ? 'slack' : 'email';
		await query('UPDATE staff SET name = $1, notify_enabled = $2, notify_method = $3 WHERE id = $4', [name, !!b.notify_enabled, method, me.id]);
		if (b.slack_target) await slack.setTarget(me, String(b.slack_target));
		flash(res, 'Profile saved.');
		res.redirect('/admin/profile');
	})
);

admin.get(
	'/slack/connect',
	wrap(async (req, res) => {
		if (!(await slack.configured())) return res.redirect('/admin/profile');
		res.redirect(await slack.authorizeUrl(req.staff));
	})
);

admin.get(
	'/slack/callback',
	wrap(async (req, res) => {
		const result = await slack.handleCallback(req.staff, req.query);
		flash(res, result.message, result.ok ? 'success' : 'error');
		res.redirect('/admin/profile#notifications');
	})
);

admin.post(
	'/slack/disconnect',
	wrap(async (req, res) => {
		await slack.disconnect(req.staff);
		flash(res, 'Slack disconnected. Notifications will be sent by email.');
		res.redirect('/admin/profile');
	})
);

admin.post(
	'/slack/test',
	wrap(async (req, res) => {
		const error = await slack.sendTest(req.staff);
		flash(res, error || 'Test message sent to Slack.', error ? 'error' : 'success');
		res.redirect('/admin/profile');
	})
);
