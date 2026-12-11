import fs from 'node:fs';
import pg from 'pg';
import { config } from './config.js';

const local = /@(localhost|127\.0\.0\.1|[^/]*\.railway\.internal)[:/]/.test(config.databaseUrl);

export const pool = new pg.Pool({
	connectionString: config.databaseUrl,
	// Railway's public proxy uses TLS; the private network and local dev don't.
	ssl: local || /sslmode=disable/.test(config.databaseUrl) ? false : { rejectUnauthorized: false },
	max: 10,
});

export async function query(sql, params = []) {
	const res = await pool.query(sql, params);
	return res.rows;
}

export async function one(sql, params = []) {
	const rows = await query(sql, params);
	return rows[0] || null;
}

export async function migrate() {
	const sql = fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
	await pool.query(sql);
}

/* Global settings (key/value). */

export async function getSetting(key, fallback = null) {
	const row = await one('SELECT value FROM settings WHERE key = $1', [key]);
	return row ? row.value : fallback;
}

export async function setSetting(key, value) {
	await query(
		'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
		[key, JSON.stringify(value)]
	);
}
