import express from 'express';
import compression from 'compression';
import path from 'node:path';
import { config } from './config.js';
import { migrate, one, query } from './db.js';
import { hashPassword } from './auth.js';
import { api } from './api.js';
import { admin } from './admin/routes.js';
import { serveFile } from './files.js';
import { startNotifier } from './notifier.js';

const app = express();
app.set('trust proxy', 1); // Railway terminates TLS in front of us.
app.disable('x-powered-by');
app.use(compression());

const publicDir = path.resolve(new URL('../public', import.meta.url).pathname);

// The widget, its stylesheet and images are loaded cross-origin by client sites.
app.use(
	express.static(publicDir, {
		maxAge: '5m',
		setHeaders(res, file) {
			res.set('Cross-Origin-Resource-Policy', 'cross-origin');
			if (/\.(css|svg)$/.test(file)) res.set('Access-Control-Allow-Origin', '*');
		},
	})
);

app.get('/healthz', async (req, res) => {
	await one('SELECT 1');
	res.send('ok');
});

app.use('/api/:site', api);
app.get('/files/:id', (req, res, next) => serveFile(req, res).catch(next));
app.use('/admin', admin);
app.get('/', (req, res) => res.redirect('/admin/feedback'));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
	console.error(err);
	res.status(500).send('Something went wrong.');
});

/**
 * ADMIN_EMAIL + ADMIN_PASSWORD: creates that administrator if missing, or resets
 * its password if it exists (a recovery path). Remove ADMIN_PASSWORD once you
 * can sign in, or every restart will reset the password back to it.
 */
async function seedAdmin() {
	// Trim stray spaces and wrapping quotes that sneak in when pasting into Railway.
	const clean = (v) => v.trim().replace(/^(['"])(.*)\1$/, '$2').trim();
	const email = clean(config.adminEmail);
	const password = clean(config.adminPassword);
	if (!email || !password) {
		const { n } = await one('SELECT COUNT(*)::int AS n FROM staff');
		const missing = [!email && 'ADMIN_EMAIL', !password && 'ADMIN_PASSWORD'].filter(Boolean).join(' and ');
		console.log(`Admin setup skipped: ${missing} not set on this service. ${n} team account(s) exist.`);
		return;
	}
	const existing = await one('SELECT id FROM staff WHERE lower(email) = lower($1)', [email]);
	if (existing) {
		await query('UPDATE staff SET password_hash = $2, is_admin = true WHERE id = $1', [existing.id, hashPassword(password)]);
		console.log(`Reset the password for administrator ${email} from ADMIN_PASSWORD. Remove ADMIN_PASSWORD once you can sign in.`);
		return;
	}
	await query('INSERT INTO staff (name, email, password_hash, is_admin) VALUES ($1, $2, $3, true)', [
		email.split('@')[0],
		email,
		hashPassword(password),
	]);
	console.log(`Created administrator ${email}. Remove ADMIN_PASSWORD once you can sign in.`);
}

try {
	await migrate();
} catch (err) {
	let host = '(unparseable)';
	try { host = new URL(config.databaseUrl).host || '(empty)'; } catch {}
	console.error(`Could not connect to the database at host ${host}: ${err.code || err.message}`);
	console.error('On Railway, set DATABASE_URL to a reference to your Postgres service, e.g. ${{Postgres.DATABASE_URL}}.');
	process.exit(1);
}
await seedAdmin();
startNotifier();
app.listen(config.port, () => console.log(`EE Feedback listening on :${config.port} (${config.publicUrl})`));
