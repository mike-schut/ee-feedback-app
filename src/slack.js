/**
 * Slack delivery for staff notifications.
 *
 * Setup: an admin creates a Slack app (manifest on the Settings page) and saves
 * its Client ID/Secret. Each staff member then clicks "Connect Slack" on their
 * profile (OAuth 2.0 v2), which links their Slack user and stores the app's bot
 * token (encrypted). They choose "Direct message" or a channel as destination.
 */
import { config } from './config.js';
import { query, getSetting } from './db.js';
import { encrypt, decrypt, signedState, verifyState } from './auth.js';
import { excerpt } from './mailer.js';

export const SCOPES = 'chat:write,chat:write.public,channels:read,groups:read';
const API = 'https://slack.com/api/';

export function redirectUri() {
	return `${config.publicUrl}/admin/slack/callback`;
}

export async function credentials() {
	const s = (await getSetting('slack', {})) || {};
	return { clientId: s.client_id || '', clientSecret: s.client_secret ? decrypt(s.client_secret) : '' };
}

export async function configured() {
	const c = await credentials();
	return !!(c.clientId && c.clientSecret);
}

export function manifest() {
	const name = `${config.brandName}`.slice(0, 35);
	return {
		display_information: { name, description: `Feedback notifications from ${config.publicUrl}` },
		features: {
			app_home: { messages_tab_enabled: true, messages_tab_read_only_enabled: true },
			bot_user: { display_name: name, always_online: false },
		},
		oauth_config: { redirect_urls: [redirectUri()], scopes: { bot: SCOPES.split(',') } },
		settings: { org_deploy_enabled: false, socket_mode_enabled: false, token_rotation_enabled: false },
	};
}

export function connection(staff) {
	return staff.slack && staff.slack.token ? staff.slack : null;
}

async function updateConnection(staff, changes) {
	const conn = connection(staff);
	if (!conn) return;
	staff.slack = { ...conn, ...changes };
	await query('UPDATE staff SET slack = $1 WHERE id = $2', [staff.slack, staff.id]);
}

export async function wantsSlack(staff) {
	return staff.notify_method === 'slack' && !!connection(staff) && (await configured());
}

/* ------------------------------------------------------------------ */
/* Slack API                                                            */
/* ------------------------------------------------------------------ */

async function api(method, args, token = '', json = true) {
	const headers = {};
	if (token) headers.Authorization = `Bearer ${token}`;
	let body;
	if (json) {
		headers['Content-Type'] = 'application/json; charset=utf-8';
		body = JSON.stringify(args);
	} else {
		body = new URLSearchParams(Object.entries(args).map(([k, v]) => [k, String(v)]));
	}
	try {
		const res = await fetch(API + method, { method: 'POST', headers, body, signal: AbortSignal.timeout(15000) });
		const data = await res.json();
		return data && typeof data === 'object' ? data : { ok: false, error: 'invalid_response' };
	} catch (err) {
		return { ok: false, error: err.message };
	}
}

export function errorMessage(code) {
	switch (code) {
		case 'invalid_auth':
		case 'token_revoked':
		case 'account_inactive':
		case 'not_authed':
		case 'team_access_not_granted':
			return 'Your Slack connection has expired or the app was removed. Please reconnect.';
		case 'not_in_channel':
		case 'channel_not_found':
		case 'is_archived':
			return 'The Slack app can’t post to that channel. For private channels, invite the app with /invite, or choose another destination.';
		default:
			return `Slack returned an error: ${code}`;
	}
}

const channelCache = new Map();

/** Public channels + private channels the app is in, as [[id, label]], or { error }. */
export async function channels(staff) {
	const conn = connection(staff);
	if (!conn) return [];
	const hit = channelCache.get(conn.team_id);
	if (hit && hit.at > Date.now() - 600_000) return hit.list;

	const token = decrypt(conn.token);
	const list = [];
	let cursor = '';
	for (let page = 0; page < 10; page++) {
		const res = await api(
			'conversations.list',
			{ types: 'public_channel,private_channel', exclude_archived: 'true', limit: 1000, cursor },
			token,
			false
		);
		if (!res.ok) return { error: errorMessage(res.error || 'unknown') };
		for (const ch of res.channels) list.push([ch.id, (ch.is_private ? '🔒 ' : '#') + ch.name]);
		cursor = res.response_metadata && res.response_metadata.next_cursor;
		if (!cursor) break;
	}
	list.sort((a, b) => a[1].localeCompare(b[1], undefined, { numeric: true, sensitivity: 'base' }));
	channelCache.set(conn.team_id, { list, at: Date.now() });
	return list;
}

/** Post to the staff member's chosen destination. Returns an error message or null. */
async function post(staff, text, blocks) {
	const conn = connection(staff);
	if (!conn) return 'Slack is not connected.';
	const res = await api(
		'chat.postMessage',
		{
			channel: conn.target === 'dm' ? conn.slack_user_id : conn.target,
			text,
			blocks,
			unfurl_links: false,
			unfurl_media: false,
		},
		decrypt(conn.token)
	);
	if (!res.ok) {
		const message = errorMessage(res.error || 'unknown');
		await updateConnection(staff, { error: message });
		return message;
	}
	if (conn.error) await updateConnection(staff, { error: '' });
	return null;
}

/* ------------------------------------------------------------------ */
/* Digest                                                               */
/* ------------------------------------------------------------------ */

function esc(text) {
	return String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function link(url, label) {
	return `<${String(url).replace(/\|/g, '%7C').replace(/>/g, '%3E')}|${esc(label)}>`;
}

/**
 * Send a digest to Slack. Returns true when delivered (or nothing new to
 * post), false when the caller should fall back to email.
 *
 * @param {Map<number, {thread: object, comments: Map<number, object>}>} threads
 */
export async function sendDigest(staff, site, threads) {
	const { threadLink, dashboardUrl } = await import('./notifier.js');
	const conn = connection(staff);
	if (!conn) return false;

	// When several people route to the same channel, post each comment there once.
	let target = null;
	if (conn.target !== 'dm') {
		target = `${conn.team_id}|${conn.target}`;
		const ids = [...threads.values()].flatMap((g) => [...g.comments.keys()]);
		const posted = new Set(
			(await query('SELECT comment_id FROM slack_posted WHERE target = $1 AND comment_id = ANY($2::int[])', [target, ids])).map((r) => r.comment_id)
		);
		for (const [tid, group] of threads) {
			for (const cid of posted) group.comments.delete(cid);
			if (!group.comments.size) threads.delete(tid);
		}
		if (!threads.size) return true;
	}

	let count = 0;
	for (const g of threads.values()) count += g.comments.size;

	const text = `${count} new feedback comment${count === 1 ? '' : 's'} on ${site.name}`;
	const blocks = [{ type: 'section', text: { type: 'mrkdwn', text: `💬 *${esc(text)}*` } }];

	let shown = 0;
	for (const { thread, comments } of threads.values()) {
		if (blocks.length > 42) break;
		const url = threadLink(thread);
		let heading = `*${link(url, thread.page_title || thread.page_url)}*`;
		if (thread.element_text) heading += `\n_${esc(`On “${excerpt(thread.element_text, 80)}”`)}_`;
		blocks.push({ type: 'divider' });
		blocks.push({
			type: 'section',
			text: { type: 'mrkdwn', text: heading },
			accessory: { type: 'button', text: { type: 'plain_text', text: 'View on page' }, url },
		});
		for (const c of [...comments.values()].slice(0, 5)) {
			let body = c.body ? esc(excerpt(c.body, 500)) : '';
			if (c.attachment_file) body += (body ? '\n' : '') + '📎 Image attached';
			blocks.push({ type: 'section', text: { type: 'mrkdwn', text: `*${esc(c.author_name)}*\n${body}` } });
			shown++;
		}
	}
	if (shown < count) {
		blocks.push({
			type: 'context',
			elements: [{ type: 'mrkdwn', text: `+${count - shown} more. ${link(dashboardUrl(site), 'Open the feedback dashboard')}` }],
		});
	}

	if (await post(staff, text, blocks)) return false;

	if (target) {
		for (const g of threads.values()) {
			for (const cid of g.comments.keys()) {
				await query('INSERT INTO slack_posted (target, comment_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [target, cid]);
			}
		}
	}
	return true;
}

/* ------------------------------------------------------------------ */
/* OAuth                                                                */
/* ------------------------------------------------------------------ */

export async function authorizeUrl(staff) {
	const { clientId } = await credentials();
	const params = new URLSearchParams({
		client_id: clientId,
		scope: SCOPES,
		redirect_uri: redirectUri(),
		state: signedState('slack', staff.id),
	});
	return `https://slack.com/oauth/v2/authorize?${params}`;
}

/** @returns {Promise<{ok: boolean, message: string}>} */
export async function handleCallback(staff, q) {
	if (!verifyState('slack', q.state, staff.id)) {
		return { ok: false, message: 'The Slack connection request expired or was invalid. Please try again.' };
	}
	if (q.error) return { ok: false, message: 'Slack connection was cancelled.' };

	const { clientId, clientSecret } = await credentials();
	const res = await api(
		'oauth.v2.access',
		{ client_id: clientId, client_secret: clientSecret, code: String(q.code || ''), redirect_uri: redirectUri() },
		'',
		false
	);
	if (!res.ok || !res.access_token || !res.authed_user || !res.authed_user.id) {
		return { ok: false, message: errorMessage(res.error || 'unknown') };
	}

	const slack = {
		team_id: res.team.id,
		team_name: res.team.name,
		slack_user_id: res.authed_user.id,
		token: encrypt(res.access_token),
		target: 'dm',
		target_name: '',
		error: '',
	};
	await query("UPDATE staff SET slack = $1, notify_method = 'slack', notify_enabled = true WHERE id = $2", [slack, staff.id]);
	channelCache.delete(res.team.id);
	return {
		ok: true,
		message: `Connected to Slack (${res.team.name}). Feedback notifications will be sent to you as a direct message. You can pick a channel instead below.`,
	};
}

export async function disconnect(staff) {
	await query("UPDATE staff SET slack = NULL, notify_method = 'email' WHERE id = $1", [staff.id]);
}

export async function setTarget(staff, target) {
	const conn = connection(staff);
	if (!conn || target === conn.target) return;
	if (target !== 'dm' && !/^[CG][A-Z0-9]{6,}$/.test(target)) return;
	const list = await channels(staff);
	const found = Array.isArray(list) ? list.find(([id]) => id === target) : null;
	await updateConnection(staff, { target, target_name: found ? found[1] : '', error: '' });
}

export async function sendTest(staff) {
	const text = `Test message: feedback notifications from ${config.brandName} will arrive here.`;
	return post(staff, text, [
		{ type: 'section', text: { type: 'mrkdwn', text: `✅ ${esc(text)} ${link(`${config.publicUrl}/admin/feedback`, 'Open dashboard')}` } },
	]);
}
