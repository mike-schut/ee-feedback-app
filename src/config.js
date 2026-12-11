/**
 * All configuration comes from environment variables (Railway → Variables).
 */

function required(name) {
	const value = process.env[name];
	if (!value) {
		console.error(`Missing required environment variable ${name}. See README.md.`);
		process.exit(1);
	}
	return value;
}

const publicUrl = required('PUBLIC_URL').replace(/\/+$/, '');

export const config = {
	port: Number(process.env.PORT || 3000),
	// Where this service is reachable, e.g. https://feedback.example.com
	publicUrl,
	databaseUrl: required('DATABASE_URL'),
	// Signs every token and link. Changing it signs everyone out.
	secret: required('APP_SECRET'),
	// Railway volume mount (or any writable directory) for image attachments.
	uploadDir: process.env.UPLOAD_DIR || './data/uploads',
	brandName: process.env.BRAND_NAME || 'EE Feedback',

	// First admin account, created on boot if no staff exist yet.
	adminEmail: process.env.ADMIN_EMAIL || '',
	adminPassword: process.env.ADMIN_PASSWORD || '',

	// Email: Resend's HTTP API (works on every Railway plan) or SMTP.
	resendApiKey: process.env.RESEND_API_KEY || '',
	smtpUrl: process.env.SMTP_URL || '', // smtp://user:pass@host:587
	mailFrom: process.env.MAIL_FROM || '', // "Feedback <feedback@example.com>"

	secureCookies: publicUrl.startsWith('https://'),
};
