-- Applied on every boot; everything is idempotent.

CREATE TABLE IF NOT EXISTS sites (
	id                text PRIMARY KEY,           -- short slug used in the script tag (data-site)
	name              text NOT NULL,
	origins           text NOT NULL DEFAULT '',   -- one origin per line, e.g. https://www.example.com
	link_version      integer NOT NULL DEFAULT 1, -- bump to reset the shared review link
	recipients        text NOT NULL DEFAULT '',
	debounce_minutes  integer NOT NULL DEFAULT 15,
	max_delay_minutes integer NOT NULL DEFAULT 120,
	max_upload_mb     integer NOT NULL DEFAULT 5,
	show_for_staff    boolean NOT NULL DEFAULT true,
	created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS staff (
	id              serial PRIMARY KEY,
	name            text NOT NULL,
	email           text NOT NULL,
	password_hash   text NOT NULL DEFAULT '',
	is_admin        boolean NOT NULL DEFAULT false,
	session_version integer NOT NULL DEFAULT 1,
	notify_enabled  boolean NOT NULL DEFAULT false,
	notify_method   text NOT NULL DEFAULT 'email',
	slack           jsonb,
	created_at      timestamptz NOT NULL DEFAULT now(),
	last_login_at   timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS staff_email ON staff (lower(email));

CREATE TABLE IF NOT EXISTS reviewers (
	id              serial PRIMARY KEY,
	site_id         text NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
	name            text NOT NULL,
	email           text NOT NULL,
	session_version integer NOT NULL DEFAULT 1,
	created_at      timestamptz NOT NULL DEFAULT now(),
	last_seen_at    timestamptz,
	revoked_at      timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS reviewers_site_email ON reviewers (site_id, lower(email));

CREATE TABLE IF NOT EXISTS threads (
	id           serial PRIMARY KEY,
	site_id      text NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
	page_key     text NOT NULL,
	page_url     text NOT NULL,
	page_title   text NOT NULL DEFAULT '',
	selector     text NOT NULL,
	element_tag  text NOT NULL DEFAULT '',
	element_text text NOT NULL DEFAULT '',
	offset_x     real NOT NULL DEFAULT 0,
	offset_y     real NOT NULL DEFAULT 0,
	page_x       real NOT NULL DEFAULT 0,
	page_y       real NOT NULL DEFAULT 0,
	viewport_w   integer NOT NULL DEFAULT 0,
	viewport_h   integer NOT NULL DEFAULT 0,
	status       text NOT NULL DEFAULT 'open',
	author_type  text NOT NULL,                  -- 'user' (staff) | 'reviewer'
	author_id    integer NOT NULL,
	author_name  text NOT NULL DEFAULT '',
	author_email text NOT NULL DEFAULT '',
	created_at   timestamptz NOT NULL DEFAULT now(),
	updated_at   timestamptz NOT NULL DEFAULT now(),
	resolved_at  timestamptz,
	resolved_by  text NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS threads_page ON threads (site_id, page_key);
CREATE INDEX IF NOT EXISTS threads_status ON threads (site_id, status);

CREATE TABLE IF NOT EXISTS comments (
	id              serial PRIMARY KEY,
	thread_id       integer NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
	author_type     text NOT NULL,
	author_id       integer NOT NULL,
	author_name     text NOT NULL DEFAULT '',
	author_email    text NOT NULL DEFAULT '',
	body            text NOT NULL DEFAULT '',
	attachment_file text NOT NULL DEFAULT '',
	attachment_name text NOT NULL DEFAULT '',
	attachment_mime text NOT NULL DEFAULT '',
	created_at      timestamptz NOT NULL DEFAULT now(),
	updated_at      timestamptz
);
CREATE INDEX IF NOT EXISTS comments_thread ON comments (thread_id);

CREATE TABLE IF NOT EXISTS notify_queue (
	id              serial PRIMARY KEY,
	site_id         text NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
	recipient_email text NOT NULL,
	recipient_name  text NOT NULL DEFAULT '',
	recipient_type  text NOT NULL,               -- 'admin' | 'reviewer'
	thread_id       integer NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
	comment_id      integer NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
	created_at      timestamptz NOT NULL DEFAULT now(),
	sent_at         timestamptz,
	batch           text NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS notify_pending ON notify_queue (site_id, recipient_email) WHERE sent_at IS NULL;
CREATE INDEX IF NOT EXISTS notify_batch ON notify_queue (batch);

CREATE TABLE IF NOT EXISTS settings (
	key   text PRIMARY KEY,
	value jsonb NOT NULL
);

-- Comments already posted to a shared Slack channel (several staff may route there).
CREATE TABLE IF NOT EXISTS slack_posted (
	target     text NOT NULL,
	comment_id integer NOT NULL,
	created_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (target, comment_id)
);
