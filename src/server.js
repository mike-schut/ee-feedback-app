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

async function seedAdmin() {
	const { n } = await one('SELECT COUNT(*)::int AS n FROM staff');
	if (n > 0) return;
	if (!config.adminEmail || !config.adminPassword) {
		console.warn('No team members yet. Set ADMIN_EMAIL and ADMIN_PASSWORD and restart to create the first administrator.');
		return;
	}
	await query('INSERT INTO staff (name, email, password_hash, is_admin) VALUES ($1, $2, $3, true)', [
		config.adminEmail.split('@')[0],
		config.adminEmail,
		hashPassword(config.adminPassword),
	]);
	console.log(`Created administrator ${config.adminEmail}. You can remove ADMIN_PASSWORD from the environment now.`);
}

await migrate();
await seedAdmin();
startNotifier();
app.listen(config.port, () => console.log(`EE Feedback listening on :${config.port} (${config.publicUrl})`));
