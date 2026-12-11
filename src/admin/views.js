/**
 * Tiny HTML helpers for the dashboard. Every dynamic value goes through esc().
 */
import { config } from '../config.js';
import { esc } from '../mailer.js';

export { esc };

/** Tagged template: interpolations are escaped unless wrapped in raw(). */
export function html(strings, ...values) {
	let out = '';
	strings.forEach((s, i) => {
		out += s;
		if (i < values.length) out += render(values[i]);
	});
	return new Raw(out);
}

class Raw {
	constructor(value) {
		this.value = value;
	}
	toString() {
		return this.value;
	}
}

export function raw(value) {
	return new Raw(String(value ?? ''));
}

function render(value) {
	if (value === null || value === undefined || value === false) return '';
	if (value instanceof Raw) return value.value;
	if (Array.isArray(value)) return value.map(render).join('');
	return esc(value);
}

export function ago(value) {
	if (!value) return '';
	const s = Math.max(0, (Date.now() - new Date(value).getTime()) / 1000);
	if (s < 60) return 'just now';
	if (s < 3600) return `${Math.floor(s / 60)} min ago`;
	if (s < 86400) return `${Math.floor(s / 3600)} hours ago`;
	if (s < 86400 * 30) return `${Math.floor(s / 86400)} days ago`;
	return new Date(value).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

export function excerpt(text, max) {
	const s = String(text || '').replace(/\s+/g, ' ').trim();
	return s.length > max ? s.slice(0, max - 1).trimEnd() + '…' : s;
}

export function layout({ title, staff, active = '', flash = null, body }) {
	const nav = staff
		? html`<nav class="nav">
				<a class="brand" href="/admin/feedback"><img src="/images/EachEveryLogo.svg" alt="" /><span>${config.brandName}</span></a>
				<a href="/admin/feedback" class="${active === 'feedback' ? 'on' : ''}">Feedback</a>
				<a href="/admin/sites" class="${active === 'sites' ? 'on' : ''}">Sites</a>
				${staff.is_admin ? html`<a href="/admin/staff" class="${active === 'staff' ? 'on' : ''}">Team</a>` : ''}
				${staff.is_admin ? html`<a href="/admin/settings" class="${active === 'settings' ? 'on' : ''}">Settings</a>` : ''}
				<span class="grow"></span>
				<a href="/admin/profile" class="${active === 'profile' ? 'on' : ''}">${staff.name}</a>
				<form method="post" action="/admin/logout"><button class="linkish">Sign out</button></form>
			</nav>`
		: '';
	return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex, nofollow" />
<title>${title} · ${config.brandName}</title>
<link rel="stylesheet" href="/admin.css" />
</head>
<body>
${nav}
<main class="wrap">
${flash ? html`<div class="notice notice-${flash.type || 'success'}"><p>${flash.message}</p>${flash.link ? html`<p class="copy-row"><input type="text" readonly class="code copy-input" value="${flash.link}" /><button type="button" class="button copy-btn">Copy link</button></p>` : ''}</div>` : ''}
${body}
</main>
<script src="/admin.js"></script>
</body>
</html>`.toString();
}
