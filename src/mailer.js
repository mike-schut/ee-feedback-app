/**
 * Sends email through Resend's HTTP API (RESEND_API_KEY) or SMTP (SMTP_URL).
 * With neither set, emails are written to the log so development still works.
 */
import nodemailer from 'nodemailer';
import { config } from './config.js';
import { getSetting } from './db.js';

let transport = null;

async function fromHeader() {
	const s = (await getSetting('mail', {})) || {};
	if (s.from_email) {
		return s.from_name ? `"${String(s.from_name).replace(/"/g, '')}" <${s.from_email}>` : s.from_email;
	}
	return config.mailFrom || `${config.brandName} <no-reply@${new URL(config.publicUrl).hostname}>`;
}

export function mailConfigured() {
	return !!(config.resendApiKey || config.smtpUrl);
}

export async function sendMail(to, subject, html) {
	const from = await fromHeader();

	if (config.resendApiKey) {
		const res = await fetch('https://api.resend.com/emails', {
			method: 'POST',
			headers: { Authorization: `Bearer ${config.resendApiKey}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({ from, to: [to], subject, html }),
		});
		if (!res.ok) throw new Error(`Resend ${res.status}: ${await res.text()}`);
		return;
	}

	if (config.smtpUrl) {
		transport = transport || nodemailer.createTransport(config.smtpUrl);
		await transport.sendMail({ from, to, subject, html });
		return;
	}

	console.log(`[mail] (no RESEND_API_KEY or SMTP_URL set, not sent) to=${to} subject=${JSON.stringify(subject)}`);
}

export function esc(text) {
	return String(text ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

export function excerpt(text, max) {
	const s = String(text || '').replace(/\s+/g, ' ').trim();
	return s.length > max ? s.slice(0, max - 1).trimEnd() + '…' : s;
}

export function wrapEmail(inner) {
	return (
		'<!doctype html><html><body style="margin:0;padding:24px;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#222;">' +
		'<div style="max-width:600px;margin:0 auto;background:#fff;border-radius:10px;padding:28px;">' +
		inner +
		'</div></body></html>'
	);
}
