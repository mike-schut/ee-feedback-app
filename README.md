# EE Feedback (hosted)

Figma-style pinned feedback for any website. A port of the `ee-feedback` WordPress plugin to a
standalone Node service plus one embeddable script, so it works on Next.js (or any) sites.

- **Service** (this repo): widget API, image attachments, email/Slack digests, and a dashboard
  at `/admin` (all feedback, sites, reviewers + share links, team, settings).
- **Widget** (`/widget.js`): the same toolbar, pins, threads, replies, image paste, resolve,
  "view at reported size", share link and registration popup as the plugin.

## Deploy on Railway

1. Push this folder to a GitHub repo and create a Railway project from it.
2. Add a **PostgreSQL** database to the project.
3. Add a **Volume** to the service, mounted at `/data`.
4. Set variables on the service:

   | Variable | Value |
   | --- | --- |
   | `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` |
   | `PUBLIC_URL` | the service's public URL, e.g. `https://feedback.example.com` |
   | `APP_SECRET` | a long random string (`openssl rand -hex 32`). Changing it signs everyone out. |
   | `UPLOAD_DIR` | `/data/uploads` |
   | `ADMIN_EMAIL`, `ADMIN_PASSWORD` | creates this administrator on boot, or resets its password if it exists; remove `ADMIN_PASSWORD` once you can sign in |
   | `RESEND_API_KEY` *or* `SMTP_URL` | email delivery (Railway blocks outbound SMTP on some plans, so Resend is the safe choice) |
   | `MAIL_FROM` | e.g. `Feedback <feedback@yourdomain.com>` |

5. Generate a domain (Settings → Networking). Railway runs `npm start`; the schema is created on boot.
   Health check path: `/healthz`.

## Add it to a Next.js site

In the dashboard: **Sites → Add a site**, give it an ID (e.g. `acme`) and its origins, one per line
(production, preview domains, `http://localhost:3000`). Then in `app/layout.tsx`:

```tsx
import Script from 'next/script';

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        {children}
        <Script src="https://feedback.example.com/widget.js" data-site="acme" strategy="afterInteractive" />
      </body>
    </html>
  );
}
```

(Pages router: put the same `<Script>` in `pages/_app.tsx`. Any other site:
`<script src="https://feedback.example.com/widget.js" data-site="acme" defer></script>`.)

If the site sends a Content-Security-Policy, allow the service in `script-src`, `style-src`,
`img-src` and `connect-src`.

## Who sees what

- **Anonymous visitors**: nothing. The script exits immediately without a request unless the
  browser has a feedback token or the URL carries a feedback link.
- **Reviewers**: open the site's shared review link (Sites → Reviewers, or the share icon in the
  toolbar), enter name + email once. Same rules as the plugin: same email = same reviewer, reset
  link kills the old link and unregistered guests, revoke signs a reviewer out everywhere.
- **Team**: sign in at `/admin`, then **Open site with feedback** on a site. That hands a
  short-lived token to the widget, which keeps a staff token in that browser. "Sign out" in the
  feedback panel removes it.

## How it differs from the WordPress plugin

| Plugin | Hosted |
| --- | --- |
| WP users with `edit_others_posts` | Team accounts in the dashboard (Administrator / Editor) |
| Signed `comment_author_eef` cookie | Signed token in the site's `localStorage`, sent as `Authorization: Bearer` (third-party cookies are blocked by browsers) |
| `?eef_file=` behind the WP session | Signed, expiring image URLs served by the service |
| WP-Cron per-recipient timers + sweep | In-process loop every 30 s (safe with multiple instances) |
| Settings per WordPress site | One service, many sites; per-site recipients, quiet period, upload size; Slack app and sender are global |
| Notify opt-in on WP profile | Notify opt-in on the dashboard profile (covers all sites) |
| Full page reloads | Also follows Next.js client-side navigation (pushState/popstate) |

Not carried over: the WordPress-specific cache/REST workarounds and hooks/filters.

## Local development

```sh
docker run -d --name eef-pg -e POSTGRES_PASSWORD=pw -e POSTGRES_DB=eef -p 5432:5432 postgres:16-alpine
cp .env.example .env   # adjust
npm install
npm run dev            # http://localhost:4100/admin
```
