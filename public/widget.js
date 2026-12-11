/**
 * EE Feedback: embeddable, Figma-style pinned feedback for any website.
 *
 * Everything renders inside a Shadow DOM so theme CSS can't break it and our
 * CSS can't leak out. Pins are anchored to elements (CSS selector + relative
 * click offset) and re-positioned every animation frame they're visible.
 */
( function () {
	'use strict';

	var VERSION = '1.0.0';

	/* ------------------------------------------------------------------
	 * Bootstrap
	 *
	 * <script src="https://feedback.example.com/widget.js" data-site="acme">
	 *
	 * Identity is a signed token kept in this site's localStorage (not a
	 * cookie: the API lives on another domain, where browsers block
	 * third-party cookies). Anonymous visitors, with no token and no
	 * feedback link in the URL, get nothing: no request, no UI.
	 * ---------------------------------------------------------------- */

	var SCRIPT = document.currentScript || document.querySelector( 'script[src*="/widget.js"][data-site]' );
	if ( ! SCRIPT || window.__eefLoaded || ! window.fetch || ! Element.prototype.attachShadow ) return;

	var SITE = SCRIPT.getAttribute( 'data-site' );
	var BASE = ( SCRIPT.getAttribute( 'data-api' ) || new URL( SCRIPT.src, location.href ).origin ).replace( /\/+$/, '' );
	var TOKEN_KEY = 'eef_token:' + SITE;
	if ( ! SITE ) {
		console.warn( '[EE Feedback] Add data-site="<site id>" to the script tag.' );
		return;
	}

	// True inside the "view at reported size" preview iframe.
	var IN_FRAME = window.self !== window.top;

	function readToken() {
		try { return localStorage.getItem( TOKEN_KEY ) || ''; } catch ( e ) { return ''; }
	}

	function saveToken( token ) {
		try {
			if ( token ) localStorage.setItem( TOKEN_KEY, token );
			else localStorage.removeItem( TOKEN_KEY );
		} catch ( e ) {}
	}

	/** Resolves to { res, data }; rejects with an Error carrying the API error code. */
	function apiRequest( method, path, body, params ) {
		var url = BASE + '/api/' + encodeURIComponent( SITE ) + '/' + path;
		if ( params ) url += '?' + new URLSearchParams( params ).toString();
		var headers = {};
		var token = readToken();
		if ( token ) headers.Authorization = 'Bearer ' + token;

		var opts = { method: method, headers: headers, credentials: 'omit', cache: 'no-store', mode: 'cors' };
		if ( body instanceof FormData ) {
			opts.body = body;
		} else if ( body ) {
			headers[ 'Content-Type' ] = 'application/json';
			opts.body = JSON.stringify( body );
		}

		return fetch( url, opts ).then( function ( res ) {
			if ( res.status === 204 ) return { res: res, data: null };
			return res.json().catch( function () { return {}; } ).then( function ( data ) {
				if ( ! res.ok ) {
					var err = new Error( data && data.message ? data.message : 'Something went wrong. Please try again.' );
					err.code = data && data.code;
					throw err;
				}
				return { res: res, data: data };
			} );
		} );
	}

	/** Calls fn whenever the URL changes, including client-side (pushState) navigation. */
	function onUrlChange( fn ) {
		[ 'pushState', 'replaceState' ].forEach( function ( name ) {
			var original = history[ name ];
			history[ name ] = function () {
				var result = original.apply( this, arguments );
				fn();
				return result;
			};
		} );
		window.addEventListener( 'popstate', fn );
	}

	/** Small standalone message, for links that no longer work. */
	function notice( message ) {
		var el = document.createElement( 'div' );
		el.style.cssText = 'all:initial;position:fixed;z-index:2147483646;left:50%;bottom:24px;transform:translateX(-50%);max-width:min(420px,calc(100vw - 32px));' +
			'background:#1d1d1f;color:#fff;font:14px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;padding:14px 44px 14px 16px;border-radius:10px;box-shadow:0 10px 30px rgba(0,0,0,.25);';
		el.textContent = message;
		var close = document.createElement( 'button' );
		close.type = 'button';
		close.textContent = '×';
		close.setAttribute( 'aria-label', 'Close' );
		close.style.cssText = 'all:initial;position:absolute;top:8px;right:12px;color:#fff;font:20px/1 sans-serif;cursor:pointer;';
		close.onclick = function () { el.remove(); };
		el.appendChild( close );
		document.body.appendChild( el );
		setTimeout( function () { el.remove(); }, 12000 );
	}

	var params = new URLSearchParams( location.search );
	var link = { join: params.get( 'eef_join' ), invite: params.get( 'eef_invite' ), staff: params.get( 'eef_staff' ) };
	var hasLink = !! ( link.join || link.invite || link.staff );
	if ( ! hasLink && ! readToken() ) return;
	window.__eefLoaded = true;

	// Take the one-time link out of the address bar (and out of anything copied from it).
	if ( hasLink ) {
		var clean = new URL( location.href );
		[ 'eef_join', 'eef_invite', 'eef_staff' ].forEach( function ( key ) { clean.searchParams.delete( key ); } );
		history.replaceState( history.state, '', clean.toString() );
	}

	function whenReady( fn ) {
		if ( document.body ) fn();
		else document.addEventListener( 'DOMContentLoaded', fn, { once: true } );
	}

	var session = {};
	if ( link.staff ) session.staff = link.staff;
	else if ( link.invite ) session.invite = link.invite;
	else if ( link.join ) session.join = link.join;

	apiRequest( 'POST', 'session', session ).then( function ( r ) {
		var cfg = r.data;
		if ( cfg.token ) saveToken( cfg.token );
		if ( cfg.actor && cfg.actor.moderator && ! cfg.showForStaff ) return;
		whenReady( function () { boot( cfg ); } );
	} ).catch( function ( err ) {
		if ( err.code === 'eef_access_revoked' || err.code === 'rest_no_route' ) {
			saveToken( null );
		}
		if ( hasLink && err.code === 'eef_link_expired' ) {
			whenReady( function () { notice( err.message ); } );
		} else if ( ! err.code ) {
			console.warn( '[EE Feedback] Couldn’t reach ' + BASE + '. Is this origin (' + location.origin + ') listed in the site’s allowed origins?', err );
		} else if ( err.code !== 'eef_access_revoked' && err.code !== 'rest_no_route' ) {
			console.warn( '[EE Feedback] ' + err.message );
		}
	} );

	/**
	 * Builds the toolbar and everything else, once the session is known.
	 */
	function boot( CFG ) {
		/* ------------------------------------------------------------------
		 * Utilities
		 * ---------------------------------------------------------------- */

		function h( tag, attrs, children ) {
			var el = document.createElement( tag );
			if ( attrs ) {
				Object.keys( attrs ).forEach( function ( key ) {
					var val = attrs[ key ];
					if ( val === null || val === undefined || val === false ) return;
					if ( key === 'class' ) el.className = val;
					else if ( key === 'text' ) el.textContent = val;
					else if ( key === 'html' ) el.innerHTML = val; // Only ever used for static icon SVGs.
					else if ( key.slice( 0, 2 ) === 'on' ) el.addEventListener( key.slice( 2 ), val );
					else el.setAttribute( key, val === true ? '' : val );
				} );
			}
			( children || [] ).forEach( function ( child ) {
				if ( child === null || child === undefined || child === false ) return;
				el.appendChild( typeof child === 'string' ? document.createTextNode( child ) : child );
			} );
			return el;
		}

		var ICONS = {
			comment: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.4 8.4 0 0 1-9 8.4 8.6 8.6 0 0 1-3.8-.9L3 21l1.9-5.2A8.4 8.4 0 0 1 12 3a8.4 8.4 0 0 1 9 8.5z"/></svg>',
			list: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/></svg>',
			check: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>',
			eye: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></svg>',
			close: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>',
			clip: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.4 11.1-9.2 9.2a6 6 0 0 1-8.5-8.5l9.2-9.2a4 4 0 0 1 5.7 5.7l-9.2 9.2a2 2 0 0 1-2.8-2.8l8.5-8.5"/></svg>',
			trash: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/></svg>',
			resize: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="14" height="11" rx="1.5"/><rect x="15" y="9" width="7" height="11" rx="1.5"/><path d="M6 19h6"/></svg>',
			share: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="m8.6 13.5 6.8 4M15.4 6.5l-6.8 4"/></svg>',
			send: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg>'
		};

		function icon( name ) {
			return h( 'span', { class: 'eef-i', 'aria-hidden': 'true', html: ICONS[ name ] } );
		}

		function initials( name ) {
			var parts = String( name || '?' ).trim().split( /\s+/ );
			return ( ( parts[ 0 ] || '' ).charAt( 0 ) + ( parts.length > 1 ? parts[ parts.length - 1 ].charAt( 0 ) : '' ) ).toUpperCase() || '?';
		}

		function hue( str ) {
			var n = 0;
			for ( var i = 0; i < str.length; i++ ) n = ( n * 31 + str.charCodeAt( i ) ) % 360;
			return n;
		}

		function ago( iso ) {
			var s = Math.max( 0, ( Date.now() - new Date( iso ).getTime() ) / 1000 );
			if ( s < 60 ) return 'just now';
			if ( s < 3600 ) return Math.floor( s / 60 ) + 'm ago';
			if ( s < 86400 ) return Math.floor( s / 3600 ) + 'h ago';
			if ( s < 604800 ) return Math.floor( s / 86400 ) + 'd ago';
			return new Date( iso ).toLocaleDateString();
		}

		function clamp( v, min, max ) {
			return Math.max( min, Math.min( max, v ) );
		}

		function snippet( el ) {
			if ( ! el ) return '';
			var text = el.tagName === 'IMG' ? el.alt : ( el.innerText || el.getAttribute( 'aria-label' ) || el.title || '' );
			return String( text || '' ).replace( /\s+/g, ' ' ).trim().slice( 0, 120 );
		}

		function pageUrl() {
			return location.href.split( '#' )[ 0 ];
		}

		function isEditable( el ) {
			return el && ( el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test( el.tagName ) );
		}

		/* ------------------------------------------------------------------
		 * API
		 * ---------------------------------------------------------------- */

		/** Resolves to { res, data }; rejects with an Error carrying the REST error code. */
		function request( method, path, body, params ) {
			return apiRequest( method, path, body, params );
		}

		function api( method, path, body, params ) {
			return request( method, path, body, params ).then( function ( r ) { return r.data; } );
		}

		/* ------------------------------------------------------------------
		 * Anchoring
		 * ---------------------------------------------------------------- */

		function stableId( id ) {
			return id && id.length < 64 && ! /^\d|\d{4,}|[0-9a-f]{8,}|^(ember|react|yui_|ui-id|mce_|__)/i.test( id );
		}

		function cssPath( el ) {
			if ( el === document.body || el === document.documentElement ) return 'body';
			var parts = [];
			var node = el;
			while ( node && node.nodeType === 1 && node !== document.body && node !== document.documentElement ) {
				if ( stableId( node.id ) ) {
					var idSel = '#' + CSS.escape( node.id );
					if ( document.querySelectorAll( idSel ).length === 1 ) {
						parts.unshift( idSel );
						return parts.join( ' > ' );
					}
				}
				var part = node.tagName.toLowerCase();
				var parent = node.parentElement;
				if ( parent ) {
					var same = Array.prototype.filter.call( parent.children, function ( c ) { return c.tagName === node.tagName; } );
					if ( same.length > 1 ) part += ':nth-of-type(' + ( same.indexOf( node ) + 1 ) + ')';
				}
				parts.unshift( part );
				node = parent;
			}
			return 'body > ' + parts.join( ' > ' );
		}

		function pickTarget( x, y ) {
			var el = document.elementFromPoint( x, y );
			if ( ! el || el === host ) return null;
			if ( el === document.documentElement ) el = document.body;
			var svg = el.closest && el.closest( 'svg' );
			return svg || el;
		}

		function buildAnchor( el, x, y ) {
			var r = el.getBoundingClientRect();
			return {
				selector: cssPath( el ),
				element_tag: el.tagName.toLowerCase(),
				element_text: snippet( el ),
				offset_x: r.width ? clamp( ( x - r.left ) / r.width, 0, 1 ) : 0,
				offset_y: r.height ? clamp( ( y - r.top ) / r.height, 0, 1 ) : 0,
				page_x: x + window.scrollX,
				page_y: y + window.scrollY,
				viewport_w: window.innerWidth,
				viewport_h: window.innerHeight
			};
		}

		/* ------------------------------------------------------------------
		 * Resolving a saved anchor back to an element
		 *
		 * The saved selector is a DOM path, which can drift: the admin bar,
		 * cookie banners, chat widgets or browser extensions may inject elements
		 * (shifting :nth-of-type indices), and themes may build parts of the page
		 * with JS. So instead of "exact path, else first element with the same
		 * text" (which picks the header logo for a footer logo), we gather
		 * candidates and score them on text, ancestor structure and position.
		 * ---------------------------------------------------------------- */

		function normText( s ) {
			return String( s || '' ).replace( /\s+/g, ' ' ).trim().toLowerCase();
		}

		/** "div:nth-of-type(2)" → { tag: 'div', nth: 2 }, "#main" → { id: 'main' } */
		function parseSegments( selector ) {
			return String( selector ).split( '>' ).map( function ( seg ) {
				seg = seg.trim();
				if ( seg.charAt( 0 ) === '#' ) return { id: seg.slice( 1 ).replace( /\\/g, '' ) };
				var m = /^([a-z0-9-]+)(?::nth-of-type\((\d+)\))?$/i.exec( seg );
				return m ? { tag: m[ 1 ].toLowerCase(), nth: m[ 2 ] ? Number( m[ 2 ] ) : 1 } : { tag: seg };
			} );
		}

		function nthOfType( node ) {
			var n = 1;
			for ( var s = node.previousElementSibling; s; s = s.previousElementSibling ) {
				if ( s.tagName === node.tagName && s !== host ) n++;
			}
			return n;
		}

		/**
		 * How well does `el` fit the saved anchor? Walks the saved path from the
		 * leaf upwards alongside el's ancestors: matching tags score, matching
		 * positions score a little more, an ancestor with the saved #id scores a lot.
		 */
		function scoreCandidate( el, t, segs ) {
			var score = 0;
			if ( t.element_text ) {
				score += normText( snippet( el ) ) === normText( t.element_text ) ? 10 : -4;
			}
			var node = el;
			for ( var i = segs.length - 1; i >= 0 && node && node !== document.documentElement; i-- ) {
				var seg = segs[ i ];
				if ( seg.id ) {
					for ( var a = node; a; a = a.parentElement ) {
						if ( a.id === seg.id ) { score += 6; break; }
					}
					break;
				}
				if ( seg.tag === 'body' ) break;
				if ( node.tagName.toLowerCase() !== seg.tag ) break;
				score += 2 + ( nthOfType( node ) === seg.nth ? 1 : 0 );
				node = node.parentElement;
			}
			// Tie-breaker only: closeness to where the pin was originally dropped.
			var r = el.getBoundingClientRect();
			score -= Math.min( 1, Math.abs( r.top + window.scrollY - t.page_y ) / 100000 );
			return score;
		}

		function findElement( t ) {
			var exact = null;
			try { exact = document.querySelector( t.selector ); } catch ( e ) {}
			var hasText = !! t.element_text;
			if ( exact && ( ! hasText || normText( snippet( exact ) ) === normText( t.element_text ) ) ) {
				return { el: exact, sure: true };
			}

			var candidates = [];
			var add = function ( el ) {
				if ( el && el !== host && candidates.indexOf( el ) === -1 && ! host.contains( el ) ) candidates.push( el );
			};
			add( exact );
			try { document.querySelectorAll( t.selector.replace( /:nth-of-type\(\d+\)/g, '' ) ).forEach( add ); } catch ( e ) {}
			if ( hasText && t.element_tag ) {
				var sameTag = document.getElementsByTagName( t.element_tag );
				for ( var i = 0; i < sameTag.length; i++ ) {
					if ( normText( snippet( sameTag[ i ] ) ) === normText( t.element_text ) ) add( sameTag[ i ] );
				}
			}

			var segs = parseSegments( t.selector );
			var best = null;
			var bestScore = -Infinity;
			candidates.forEach( function ( el ) {
				var s = scoreCandidate( el, t, segs );
				if ( s > bestScore ) { best = el; bestScore = s; }
			} );

			// Needs a text match or a reasonably deep structural match to count.
			return bestScore >= 7 ? { el: best, sure: false } : { el: null, sure: false };
		}

		/**
		 * Exact matches are cached; fuzzy matches and misses are re-checked (at
		 * most once a second) so a page that's still building can correct itself.
		 */
		function resolveEl( t ) {
			if ( t._el && t._el.isConnected && t._sure ) return t._el;
			var now = Date.now();
			if ( t._at && now - t._at < 1000 && ( ! t._el || t._el.isConnected ) ) return t._el;
			var found = findElement( t );
			t._el = found.el;
			t._sure = found.sure;
			t._at = now;
			return t._el;
		}

		/**
		 * Where a thread's pin should sit right now (viewport coords).
		 * state: 'ok' | 'hidden' (element exists but isn't rendered at this size) | 'detached' (element gone)
		 */
		function pinPoint( t ) {
			var el = resolveEl( t );
			if ( el ) {
				var r = el.getBoundingClientRect();
				if ( r.width === 0 && r.height === 0 ) return { state: 'hidden' };
				return { state: 'ok', x: r.left + t.offset_x * r.width, y: r.top + t.offset_y * r.height };
			}
			var scale = t.viewport_w ? window.innerWidth / t.viewport_w : 1;
			return { state: 'detached', x: t.page_x * scale - window.scrollX, y: t.page_y - window.scrollY };
		}

		/* ------------------------------------------------------------------
		 * State + DOM
		 * ---------------------------------------------------------------- */

		/* ------------------------------------------------------------------
		 * View filter (eye menu), remembered in a cookie across pages
		 * ---------------------------------------------------------------- */

		var VIEWS = [
			{ key: 'all', label: 'Show all' },
			{ key: 'open', label: 'Show unresolved only' },
			{ key: 'resolved', label: 'Show resolved only' }
		];
		var VIEW_COOKIE = 'eef_view';

		function readView() {
			var m = new RegExp( '(?:^|; )' + VIEW_COOKIE + '=(all|open|resolved)(?:;|$)' ).exec( document.cookie );
			return m ? m[ 1 ] : 'open';
		}

		function saveView( view ) {
			document.cookie = VIEW_COOKIE + '=' + view + '; path=/; max-age=31536000; SameSite=Lax' + ( location.protocol === 'https:' ? '; Secure' : '' );
		}

		function matchesView( t ) {
			return state.view === 'all' || t.status === state.view;
		}

		var state = {
			threads: [],
			mode: false,
			view: readView(), // 'open' | 'all' | 'resolved'
			panel: false,
			openId: null,
			forceVisible: null,
			composer: null, // { anchor, el }
			editing: false
		};

		var host = h( 'div', { id: 'eef-root' } );
		host.style.cssText = 'all:initial;position:fixed;top:0;left:0;width:0;height:0;z-index:2147483646;';
		var root = host.attachShadow( { mode: 'open' } );

		var app = h( 'div', { class: 'eef-app', hidden: true } );
		var cssLink = h( 'link', { rel: 'stylesheet', href: BASE + '/widget.css?v=' + VERSION } );
		cssLink.addEventListener( 'load', function () { app.hidden = false; } );
		root.appendChild( cssLink );
		root.appendChild( app );

		var layer = h( 'div', { class: 'eef-layer' } );
		var highlight = h( 'div', { class: 'eef-highlight', hidden: true } );
		var hint = h( 'div', { class: 'eef-hint', hidden: true }, [ 'Click anywhere to leave feedback · ', h( 'kbd', { text: 'Esc' } ), ' to exit' ] );
		var popover = h( 'div', { class: 'eef-pop', role: 'dialog', hidden: true } );
		var panel = h( 'aside', { class: 'eef-panel', hidden: true } );
		var toast = h( 'div', { class: 'eef-toast', hidden: true } );

		var badge = h( 'span', { class: 'eef-badge', hidden: true } );
		/** Toolbar artwork from assets/images (the brand icon set). */
		function tbImage( name, cls ) {
			return h( 'img', { class: cls || 'eef-tb-img', src: BASE + '/images/' + name + '.svg', alt: '', draggable: 'false' } );
		}

		var logo = h( 'span', { class: 'eef-tb-logo' }, [ tbImage( 'EachEveryLogo', 'eef-tb-logo-img' ) ] );
		var btnComment = h( 'button', { type: 'button', class: 'eef-tb-btn eef-tb-icon eef-tb-comment', 'aria-label': 'Comment', 'aria-pressed': 'false', onclick: function () { setMode( ! state.mode ); } }, [ tbImage( 'comments' ) ] );
		var btnJoin = h( 'button', { type: 'button', class: 'eef-tb-btn eef-tb-join', title: 'Register to leave feedback', onclick: function () { openJoin(); } }, [ icon( 'comment' ), h( 'span', { class: 'eef-tb-label', text: 'Join to leave feedback' } ) ] );
		var btnList = h( 'button', { type: 'button', class: 'eef-tb-btn eef-tb-icon', title: 'All feedback on this page', 'aria-label': 'All feedback on this page', 'aria-pressed': 'false', onclick: function () { setPanel( ! state.panel ); } }, [ tbImage( 'checklist' ), badge ] );
		var viewMenu = h( 'div', { class: 'eef-menu', role: 'menu', hidden: true } );
		var btnResolved = h( 'button', { type: 'button', class: 'eef-tb-btn eef-tb-icon', title: 'Which feedback to show', 'aria-label': 'Which feedback to show', 'aria-haspopup': 'menu', 'aria-expanded': 'false', onclick: function () { toggleViewMenu(); } }, [ tbImage( 'visibility' ) ] );
		var viewWrap = h( 'div', { class: 'eef-tb-menu-wrap' }, [ viewMenu, btnResolved ] );
		var sharePanel = h( 'div', { class: 'eef-share', role: 'dialog', 'aria-label': 'Share a review link', hidden: true } );
		var btnShare = CFG.actor && CFG.actor.moderator && ! IN_FRAME
			? h( 'button', { type: 'button', class: 'eef-tb-btn eef-tb-icon', title: 'Share the review link', 'aria-label': 'Share the review link', 'aria-pressed': 'false', onclick: function () { toggleShare(); } }, [ tbImage( 'link' ) ] )
			: null;
		var toolbar = h( 'div', { class: 'eef-toolbar' }, [ logo, btnJoin, btnComment, btnList, viewWrap, btnShare ] );
		var joinModal = h( 'div', { class: 'eef-join', hidden: true } );

		[ layer, highlight, hint, popover, panel, sharePanel, toolbar, toast, joinModal ].forEach( function ( el ) { app.appendChild( el ); } );

		/** Guests (opened the shared link, not registered yet) only see the Join button. */
		function updateIdentity() {
			var member = !! CFG.actor;
			btnJoin.hidden = member;
			btnComment.hidden = btnList.hidden = btnResolved.hidden = ! member;
			btnComment.title = member ? 'Comment (C) · posting as ' + CFG.actor.name : '';
		}
		updateIdentity();

		// Crosshair cursor on the page while commenting (light DOM style).
		var pageStyle = document.createElement( 'style' );
		pageStyle.textContent = 'html.eef-commenting, html.eef-commenting * { cursor: crosshair !important; }';
		document.head.appendChild( pageStyle );

		document.body.appendChild( host );

		function showToast( msg ) {
			toast.textContent = msg;
			toast.hidden = false;
			clearTimeout( showToast._t );
			showToast._t = setTimeout( function () { toast.hidden = true; }, 4000 );
		}

		function findThread( id ) {
			for ( var i = 0; i < state.threads.length; i++ ) if ( state.threads[ i ].id === id ) return state.threads[ i ];
			return null;
		}

		function upsertThread( t ) {
			for ( var i = 0; i < state.threads.length; i++ ) {
				if ( state.threads[ i ].id === t.id ) { state.threads[ i ] = t; return; }
			}
			state.threads.push( t );
			state.threads.sort( function ( a, b ) { return a.id - b.id; } );
		}

		function threadNumber( t ) {
			return state.threads.indexOf( t ) + 1;
		}

		function isVisible( t ) {
			return matchesView( t ) || state.forceVisible === t.id;
		}

		/* ------------------------------------------------------------------
		 * Modes
		 * ---------------------------------------------------------------- */

		function setMode( on ) {
			if ( on && ! CFG.actor ) { openJoin(); return; }
			state.mode = on;
			document.documentElement.classList.toggle( 'eef-commenting', on );
			if ( ! on ) {
				closePopover();
				highlight.hidden = true;
			}
			render();
			if ( on ) checkNow();
		}

		function setPanel( on ) {
			if ( on && ! CFG.actor ) { openJoin(); return; }
			state.panel = on;
			render();
			if ( on ) checkNow();
		}

		/* ------------------------------------------------------------------
		 * Rendering
		 * ---------------------------------------------------------------- */

		var pinEls = {};

		function render() {
			btnComment.setAttribute( 'aria-pressed', String( state.mode ) );
			btnList.setAttribute( 'aria-pressed', String( state.panel ) );
			btnResolved.setAttribute( 'aria-expanded', String( ! viewMenu.hidden ) );
			hint.hidden = ! state.mode || !! state.composer || !! state.openId;

			var open = state.threads.filter( function ( t ) { return t.status === 'open'; } ).length;
			badge.textContent = open;
			badge.hidden = ! open;

			renderPins();
			renderPanel();
			scheduleLayout();
		}

		function renderPins() {
			var keep = {};
			var showPins = state.mode || state.panel;

			state.threads.forEach( function ( t ) {
				if ( ! showPins || ! isVisible( t ) ) return;
				keep[ t.id ] = true;
				var pin = pinEls[ t.id ];
				if ( ! pin ) {
					pin = h( 'button', {
						type: 'button',
						class: 'eef-pin',
						onclick: function ( e ) {
							e.stopPropagation();
							if ( state.openId === t.id ) closePopover();
							else openThread( t.id );
						}
					} );
					pinEls[ t.id ] = pin;
					layer.appendChild( pin );
				}
				var a = t.comments[ 0 ] ? t.comments[ 0 ].author : t.author;
				pin.textContent = threadNumber( t );
				pin.title = a.name + ': ' + ( t.comments[ 0 ] ? t.comments[ 0 ].body.slice( 0, 80 ) : '' );
				pin.className = 'eef-pin' + ( t.status === 'resolved' ? ' is-resolved' : '' ) + ( state.openId === t.id ? ' is-active' : '' );
			} );

			Object.keys( pinEls ).forEach( function ( id ) {
				if ( ! keep[ id ] ) {
					pinEls[ id ].remove();
					delete pinEls[ id ];
				}
			} );

			// Temporary pin for the comment being composed.
			var draft = layer.querySelector( '.eef-pin.is-draft' );
			if ( state.composer && ! draft ) layer.appendChild( h( 'div', { class: 'eef-pin is-draft', text: '+' } ) );
			if ( ! state.composer && draft ) draft.remove();
		}

		function renderPanel() {
			panel.hidden = ! state.panel;
			if ( ! state.panel ) return;
			panel.textContent = '';

			var open = state.threads.filter( function ( t ) { return t.status === 'open'; } );
			var resolved = state.threads.filter( function ( t ) { return t.status === 'resolved'; } );
			var list = state.threads.filter( matchesView );

			panel.appendChild( h( 'header', { class: 'eef-panel-head' }, [
				h( 'strong', { text: 'Feedback on this page' } ),
				h( 'button', { type: 'button', class: 'eef-icon-btn', title: 'Close', onclick: function () { setPanel( false ); } }, [ icon( 'close' ) ] )
			] ) );

			panel.appendChild( h( 'div', { class: 'eef-panel-sub' }, [
				open.length + ' open · ' + resolved.length + ' resolved',
				h( 'span', { text: VIEWS.filter( function ( v ) { return v.key === state.view; } )[ 0 ].label } )
			] ) );

			var ul = h( 'div', { class: 'eef-panel-list' } );
			if ( ! list.length && ! state.threads.length ) {
				ul.appendChild( h( 'p', { class: 'eef-empty' }, [ 'No feedback yet. Click ', h( 'strong', { text: 'Comment' } ), ', then click anything on the page.' ] ) );
			} else if ( ! list.length ) {
				ul.appendChild( h( 'p', { class: 'eef-empty', text: state.view === 'resolved' ? 'Nothing has been resolved on this page yet.' : 'Everything on this page is resolved.' } ) );
			}
			list.forEach( function ( t ) {
				var first = t.comments[ 0 ];
				var where = pinPoint( t ).state;
				ul.appendChild( h( 'button', {
					type: 'button',
					class: 'eef-panel-item' + ( t.status === 'resolved' ? ' is-resolved' : '' ) + ( state.openId === t.id ? ' is-active' : '' ),
					onclick: function () { focusThread( t.id ); }
				}, [
					h( 'span', { class: 'eef-pin eef-pin-static' + ( t.status === 'resolved' ? ' is-resolved' : '' ), text: String( threadNumber( t ) ) } ),
					h( 'span', { class: 'eef-panel-body' }, [
						h( 'span', { class: 'eef-panel-meta' }, [ h( 'strong', { text: first.author.name } ), ' · ' + ago( first.created_at ) ] ),
						h( 'span', { class: 'eef-panel-text', text: first.body || '(image)' } ),
						h( 'span', { class: 'eef-panel-meta' }, [
							t.comments.length > 1 ? ( t.comments.length - 1 ) + ( t.comments.length === 2 ? ' reply' : ' replies' ) : '',
							where === 'hidden' ? ' · Not visible at this screen size (left at ' + sizeLabel( t ) + ')' : '',
							where === 'detached' ? ' · Element has changed or moved' : ''
						] )
					] )
				] ) );
			} );
			panel.appendChild( ul );

			if ( CFG.adminUrl ) {
				panel.appendChild( h( 'div', { class: 'eef-panel-foot eef-panel-who' }, [
					h( 'a', { class: 'eef-link', href: CFG.adminUrl, target: '_blank', rel: 'noopener' }, [ 'Open feedback dashboard →' ] ),
					h( 'span', { class: 'eef-spacer' } ),
					h( 'button', { type: 'button', class: 'eef-link', title: 'Remove the feedback toolbar from this browser. Open the site from the dashboard to get it back.', onclick: staffSignOut }, [ 'Sign out' ] )
				] ) );
			} else if ( CFG.actor && CFG.actor.type === 'reviewer' ) {
				panel.appendChild( h( 'div', { class: 'eef-panel-foot eef-panel-who' }, [
					h( 'span', { class: 'eef-muted', text: 'Commenting as ' } ),
					h( 'strong', { text: CFG.actor.name } ),
					h( 'span', { class: 'eef-spacer' } ),
					h( 'button', { type: 'button', class: 'eef-link', onclick: signOut }, [ 'Not you?' ] )
				] ) );
			}
		}

		/* ------------------------------------------------------------------
		 * Layout loop: keep pins + popover glued to their elements
		 * ---------------------------------------------------------------- */

		var layoutQueued = false;

		function scheduleLayout() {
			if ( layoutQueued ) return;
			layoutQueued = true;
			requestAnimationFrame( function () {
				layoutQueued = false;
				layout();
			} );
		}

		function layout() {
			Object.keys( pinEls ).forEach( function ( id ) {
				var t = findThread( Number( id ) );
				var pin = pinEls[ id ];
				var p = t ? pinPoint( t ) : { state: 'hidden' };
				pin.hidden = p.state === 'hidden';
				pin.classList.toggle( 'is-detached', p.state === 'detached' );
				if ( p.state !== 'hidden' ) pin.style.transform = 'translate(' + Math.round( p.x ) + 'px,' + Math.round( p.y - 30 ) + 'px)';
			} );

			var anchorPoint = null;
			if ( state.composer ) {
				anchorPoint = pinPoint( Object.assign( { _el: state.composer.el, _sure: true }, state.composer.anchor ) );
				var draft = layer.querySelector( '.eef-pin.is-draft' );
				if ( draft && anchorPoint.state !== 'hidden' ) draft.style.transform = 'translate(' + Math.round( anchorPoint.x ) + 'px,' + Math.round( anchorPoint.y - 30 ) + 'px)';
			} else if ( state.openId ) {
				var open = findThread( state.openId );
				if ( open ) anchorPoint = pinPoint( open );
			}
			if ( anchorPoint && ! popover.hidden ) positionPopover( anchorPoint );
		}

		function positionPopover( p ) {
			if ( window.innerWidth < 600 ) {
				popover.style.transform = '';
				return; // CSS turns it into a bottom sheet.
			}
			var w = popover.offsetWidth;
			var ph = popover.offsetHeight;
			var x = p.state === 'hidden' ? window.innerWidth / 2 - w / 2 : p.x + 36;
			var y = p.state === 'hidden' ? 80 : p.y - 30;
			if ( x + w > window.innerWidth - 12 ) x = ( p.x || 0 ) - w - 16;
			x = clamp( x, 12, Math.max( 12, window.innerWidth - w - 12 ) );
			y = clamp( y, 12, Math.max( 12, window.innerHeight - ph - 12 ) );
			popover.style.transform = 'translate(' + Math.round( x ) + 'px,' + Math.round( y ) + 'px)';
		}

		window.addEventListener( 'scroll', scheduleLayout, { passive: true, capture: true } );
		window.addEventListener( 'resize', scheduleLayout );
		new MutationObserver( function ( records ) {
			for ( var i = 0; i < records.length; i++ ) {
				if ( records[ i ].target !== host && records[ i ].target !== document.documentElement ) {
					if ( state.mode || state.panel ) scheduleLayout();
					return;
				}
			}
		} ).observe( document.body, { childList: true, subtree: true, attributes: true, attributeFilter: [ 'style', 'class', 'hidden', 'open' ] } );

		/* ------------------------------------------------------------------
		 * Comment mode: intercept clicks on the page
		 * ---------------------------------------------------------------- */

		/** Events on our own UI are never intercepted. */
		function isOwnEvent( e ) {
			return !! ( e.composedPath && e.composedPath().indexOf( host ) !== -1 );
		}

		function onPointerMove( e ) {
			if ( ! state.mode || state.composer || e.pointerType === 'touch' ) return;
			if ( isOwnEvent( e ) ) { highlight.hidden = true; return; }
			var el = pickTarget( e.clientX, e.clientY );
			if ( ! el || el === document.body ) { highlight.hidden = true; return; }
			var r = el.getBoundingClientRect();
			highlight.hidden = false;
			highlight.style.transform = 'translate(' + r.left + 'px,' + r.top + 'px)';
			highlight.style.width = r.width + 'px';
			highlight.style.height = r.height + 'px';
		}

		function swallow( e ) {
			if ( e.type === 'pointerdown' ) closeViewMenuIfOutside( e );
			if ( ! state.mode || isOwnEvent( e ) ) return;
			e.preventDefault();
			e.stopPropagation();
			e.stopImmediatePropagation();
		}

		function onClick( e ) {
			if ( ! state.mode || isOwnEvent( e ) ) return;
			swallow( e );

			// Clicking away from an open popover just closes it (like Figma).
			if ( state.composer || state.openId ) {
				if ( state.composer && state.composer.textarea.value.trim() ) {
					state.composer.textarea.focus();
					return;
				}
				closePopover();
				return;
			}

			var el = pickTarget( e.clientX, e.clientY );
			if ( el ) openComposer( el, buildAnchor( el, e.clientX, e.clientY ) );
		}

		window.addEventListener( 'pointermove', onPointerMove, true );
		window.addEventListener( 'click', onClick, true );
		[ 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'dblclick', 'auxclick', 'submit', 'contextmenu' ].forEach( function ( type ) {
			window.addEventListener( type, swallow, true );
		} );

		window.addEventListener( 'keydown', function ( e ) {
			var target = e.composedPath ? e.composedPath()[ 0 ] : e.target;
			if ( e.key === 'Escape' ) {
				if ( ! viewMenu.hidden ) toggleViewMenu( false );
				else if ( preview ) closePreview();
				else if ( ! joinModal.hidden ) closeJoin();
				else if ( ! sharePanel.hidden ) toggleShare( false );
				else if ( state.composer || state.openId ) closePopover();
				else if ( state.panel ) setPanel( false );
				else if ( state.mode ) setMode( false );
				return;
			}
			if ( isEditable( target ) || e.metaKey || e.ctrlKey || e.altKey ) return;
			if ( e.key === 'c' || e.key === 'C' ) {
				e.preventDefault();
				setMode( ! state.mode );
			}
		} );

		/* ------------------------------------------------------------------
		 * Composer + reply forms
		 * ---------------------------------------------------------------- */

		/**
		 * Builds a textarea + attach + submit form. onSubmit(body, file) must return a promise.
		 */
		function buildForm( opts ) {
			var file = null;
			var textarea = h( 'textarea', { class: 'eef-input', rows: opts.rows || 3, placeholder: opts.placeholder, maxlength: '5000' } );
			var preview = h( 'div', { class: 'eef-attach-preview', hidden: true } );
			var error = h( 'div', { class: 'eef-error', hidden: true } );
			var fileInput = h( 'input', { type: 'file', accept: 'image/jpeg,image/png,image/gif,image/webp', hidden: true } );
			var submit = h( 'button', { type: 'submit', class: 'eef-btn eef-btn-primary' }, [ opts.submitLabel ] );

			function setFile( f ) {
				error.hidden = true;
				if ( f && f.size > CFG.maxUploadMb * 1024 * 1024 ) {
					error.textContent = 'Images must be smaller than ' + CFG.maxUploadMb + ' MB.';
					error.hidden = false;
					return;
				}
				file = f;
				preview.textContent = '';
				preview.hidden = ! f;
				if ( ! f ) return;
				var img = h( 'img', { alt: '' } );
				img.src = URL.createObjectURL( f );
				preview.appendChild( img );
				preview.appendChild( h( 'span', { class: 'eef-attach-name', text: f.name || 'Pasted image' } ) );
				preview.appendChild( h( 'button', { type: 'button', class: 'eef-icon-btn', title: 'Remove image', onclick: function () { setFile( null ); fileInput.value = ''; } }, [ icon( 'close' ) ] ) );
			}

			fileInput.addEventListener( 'change', function () { setFile( fileInput.files[ 0 ] || null ); } );
			textarea.addEventListener( 'paste', function ( e ) {
				var items = ( e.clipboardData && e.clipboardData.files ) || [];
				for ( var i = 0; i < items.length; i++ ) {
					if ( /^image\//.test( items[ i ].type ) ) {
						e.preventDefault();
						setFile( items[ i ] );
						return;
					}
				}
			} );
			textarea.addEventListener( 'keydown', function ( e ) {
				if ( e.key === 'Enter' && ( e.metaKey || e.ctrlKey ) ) {
					e.preventDefault();
					form.requestSubmit ? form.requestSubmit() : form.dispatchEvent( new Event( 'submit', { cancelable: true } ) );
				}
			} );

			var form = h( 'form', {
				class: 'eef-form',
				onsubmit: function ( e ) {
					e.preventDefault();
					var body = textarea.value.trim();
					if ( ! body && ! file ) { textarea.focus(); return; }
					submit.disabled = true;
					error.hidden = true;
					opts.onSubmit( body, file ).then( function () {
						textarea.value = '';
						setFile( null );
					} ).catch( function ( err ) {
						error.textContent = err.message;
						error.hidden = false;
					} ).then( function () {
						submit.disabled = false;
					} );
				}
			}, [
				textarea,
				preview,
				error,
				h( 'div', { class: 'eef-form-actions' }, [
					h( 'button', { type: 'button', class: 'eef-icon-btn', title: 'Attach an image (or paste one)', onclick: function () { fileInput.click(); } }, [ icon( 'clip' ) ] ),
					fileInput,
					h( 'span', { class: 'eef-spacer' } ),
					opts.onCancel ? h( 'button', { type: 'button', class: 'eef-btn', onclick: opts.onCancel }, [ 'Cancel' ] ) : null,
					submit
				] )
			] );

			return { form: form, textarea: textarea };
		}

		function openComposer( el, anchor ) {
			closePopover();
			var built = buildForm( {
				placeholder: 'Leave feedback…',
				submitLabel: 'Post',
				onCancel: closePopover,
				onSubmit: function ( body, file ) {
					var fd = new FormData();
					Object.keys( anchor ).forEach( function ( k ) { fd.append( k, anchor[ k ] ); } );
					fd.append( 'body', body );
					fd.append( 'page_url', pageUrl() );
					fd.append( 'page_title', document.title );
					if ( file ) fd.append( 'attachment', file, file.name || 'pasted-image.png' );
					return api( 'POST', 'threads', fd ).then( function ( t ) {
						upsertThread( t );
						// The user may have moved on (e.g. opened another pin) while this was saving.
						if ( state.composer && state.composer.textarea === built.textarea ) closePopover();
						else render();
						showToast( 'Feedback posted' );
					} );
				}
			} );

			state.composer = { anchor: anchor, el: el, textarea: built.textarea };
			highlight.hidden = true;
			popover.textContent = '';
			popover.className = 'eef-pop eef-composer';
			popover.appendChild( h( 'div', { class: 'eef-pop-head' }, [
				h( 'span', { class: 'eef-avatar', style: 'background:hsl(' + hue( CFG.actor.name ) + ',55%,45%)', text: initials( CFG.actor.name ) } ),
				h( 'span', { class: 'eef-pop-title', text: 'New feedback' } ),
				h( 'span', { class: 'eef-spacer' } ),
				h( 'button', { type: 'button', class: 'eef-icon-btn', title: 'Close', onclick: closePopover }, [ icon( 'close' ) ] )
			] ) );
			popover.appendChild( built.form );
			popover.hidden = false;
			render();
			requestAnimationFrame( function () { built.textarea.focus(); } );
		}

		function closePopover() {
			state.composer = null;
			state.openId = null;
			state.forceVisible = null;
			state.editing = false;
			popover.hidden = true;
			popover.textContent = '';
			render();
		}

		/* ------------------------------------------------------------------
		 * Thread popover
		 * ---------------------------------------------------------------- */

		var threadUi = null; // { comments: Element, id }

		function openThread( id ) {
			var t = findThread( id );
			if ( ! t ) return;
			state.composer = null;
			state.openId = id;
			state.editing = false;

			var reply = buildForm( {
				placeholder: 'Reply…',
				submitLabel: 'Reply',
				rows: 2,
				onSubmit: function ( body, file ) {
					var fd = new FormData();
					fd.append( 'body', body );
					if ( file ) fd.append( 'attachment', file, file.name || 'pasted-image.png' );
					return api( 'POST', 'threads/' + id + '/comments', fd ).then( function ( updated ) {
						upsertThread( updated );
						refreshOpenThread( true );
					} );
				}
			} );

			var head = h( 'div', { class: 'eef-pop-head' } );
			var comments = h( 'div', { class: 'eef-comments' } );

			popover.textContent = '';
			popover.className = 'eef-pop eef-thread';
			popover.appendChild( head );
			popover.appendChild( comments );
			popover.appendChild( reply.form );
			popover.hidden = false;

			threadUi = { head: head, comments: comments, id: id };
			refreshOpenThread( true );
			render();
		}

		function refreshOpenThread( scrollToEnd ) {
			var t = findThread( state.openId );
			if ( ! t || ! threadUi || threadUi.id !== t.id ) return;

			threadUi.head.textContent = '';
			threadUi.head.appendChild( h( 'span', { class: 'eef-pin eef-pin-static' + ( t.status === 'resolved' ? ' is-resolved' : '' ), text: String( threadNumber( t ) ) } ) );
			threadUi.head.appendChild( h( 'span', { class: 'eef-pop-title' }, [
				t.status === 'resolved' ? 'Resolved' : 'Open',
				t.status === 'resolved' && t.resolved_by ? h( 'span', { class: 'eef-muted', text: ' by ' + t.resolved_by } ) : null
			] ) );
			threadUi.head.appendChild( h( 'span', { class: 'eef-spacer' } ) );
			if ( ! IN_FRAME && t.viewport_w ) {
				threadUi.head.appendChild( h( 'button', {
					type: 'button',
					class: 'eef-icon-btn',
					title: 'View at reported size (' + sizeLabel( t ) + ')',
					onclick: function () { openPreview( t ); }
				}, [ icon( 'resize' ) ] ) );
			}
			if ( t.can_resolve ) {
				threadUi.head.appendChild( h( 'button', {
					type: 'button',
					class: 'eef-icon-btn' + ( t.status === 'resolved' ? ' is-on' : '' ),
					title: t.status === 'resolved' ? 'Reopen' : 'Resolve',
					onclick: function () {
						api( 'POST', 'threads/' + t.id + '/status', { status: t.status === 'resolved' ? 'open' : 'resolved' } ).then( function ( updated ) {
							upsertThread( updated );
							showToast( updated.status === 'resolved' ? 'Marked as resolved' : 'Reopened' );
							if ( ! matchesView( updated ) ) { closePopover(); return; }
							refreshOpenThread();
							render();
						} ).catch( function ( err ) { showToast( err.message ); } );
					}
				}, [ icon( 'check' ) ] ) );
			}
			if ( t.can_delete ) {
				threadUi.head.appendChild( confirmButton( 'trash', 'Delete thread', function () {
					return api( 'DELETE', 'threads/' + t.id ).then( function () {
						state.threads = state.threads.filter( function ( x ) { return x.id !== t.id; } );
						closePopover();
						showToast( 'Thread deleted' );
					} );
				} ) );
			}
			threadUi.head.appendChild( h( 'button', { type: 'button', class: 'eef-icon-btn', title: 'Close', onclick: closePopover }, [ icon( 'close' ) ] ) );

			var where = pinPoint( t ).state;
			var meta = [];
			if ( t.element_tag ) meta.push( 'On <' + t.element_tag + '>' + ( t.element_text ? ' “' + t.element_text.slice( 0, 50 ) + ( t.element_text.length > 50 ? '…' : '' ) + '”' : '' ) );
			if ( t.viewport_w ) meta.push( sizeLabel( t ) );

			threadUi.comments.textContent = '';
			threadUi.comments.appendChild( h( 'div', { class: 'eef-thread-meta', text: meta.join( ' · ' ) } ) );
			if ( where !== 'ok' ) {
				threadUi.comments.appendChild( h( 'div', { class: 'eef-warn' }, [
					where === 'hidden'
						? 'This element isn’t visible at your current screen size. It was left at ' + sizeLabel( t ) + '. '
						: 'The original element has changed or moved, so this pin shows its approximate position. ',
					! IN_FRAME && t.viewport_w ? h( 'button', { type: 'button', class: 'eef-link', onclick: function () { openPreview( t ); } }, [ 'View at ' + sizeLabel( t ) ] ) : null
				] ) );
			}
			t.comments.forEach( function ( c, i ) {
				threadUi.comments.appendChild( renderComment( t, c, i === 0 ) );
			} );
			if ( scrollToEnd ) threadUi.comments.scrollTop = threadUi.comments.scrollHeight;
			scheduleLayout();
		}

		function confirmButton( iconName, title, action ) {
			var wrap = h( 'span', { class: 'eef-confirm-wrap' } );
			var btn = h( 'button', {
				type: 'button',
				class: 'eef-icon-btn',
				title: title,
				onclick: function () {
					wrap.textContent = '';
					wrap.appendChild( h( 'span', { class: 'eef-muted', text: title + '? ' } ) );
					wrap.appendChild( h( 'button', { type: 'button', class: 'eef-link eef-danger', onclick: function () {
						action().catch( function ( err ) { showToast( err.message ); } );
					} }, [ 'Yes' ] ) );
					wrap.appendChild( h( 'button', { type: 'button', class: 'eef-link', onclick: function () {
						wrap.textContent = '';
						wrap.appendChild( btn );
					} }, [ 'No' ] ) );
				}
			}, [ icon( iconName ) ] );
			wrap.appendChild( btn );
			return wrap;
		}

		function renderComment( t, c, isFirst ) {
			var bodyEl = h( 'div', { class: 'eef-comment-body', text: c.body } );
			var actions = h( 'span', { class: 'eef-comment-actions' } );

			if ( c.can_edit ) {
				actions.appendChild( h( 'button', { type: 'button', class: 'eef-link', onclick: function () { startEdit( c, bodyEl ); } }, [ 'Edit' ] ) );
			}
			if ( c.can_delete && ! isFirst ) {
				actions.appendChild( confirmButton( 'trash', 'Delete', function () {
					return api( 'DELETE', 'comments/' + c.id ).then( function ( updated ) {
						upsertThread( updated );
						refreshOpenThread();
						render();
					} );
				} ) );
			}

			return h( 'div', { class: 'eef-comment' }, [
				h( 'div', { class: 'eef-comment-head' }, [
					h( 'span', { class: 'eef-avatar', style: 'background:hsl(' + hue( c.author.name ) + ',55%,45%)', text: initials( c.author.name ) } ),
					h( 'strong', { text: c.author.name } ),
					c.author.type === 'user' ? h( 'span', { class: 'eef-tag', text: 'Team' } ) : null,
					h( 'span', { class: 'eef-muted', text: ago( c.created_at ) + ( c.edited ? ' · edited' : '' ) } ),
					h( 'span', { class: 'eef-spacer' } ),
					actions
				] ),
				c.body ? bodyEl : null,
				c.attachment ? h( 'a', { class: 'eef-attachment', href: c.attachment.url, target: '_blank', rel: 'noopener' }, [
					h( 'img', { src: c.attachment.url, alt: c.attachment.name, loading: 'lazy' } )
				] ) : null
			] );
		}

		function startEdit( c, bodyEl ) {
			state.editing = true;
			var textarea = h( 'textarea', { class: 'eef-input', rows: 3 } );
			textarea.value = c.body;
			var error = h( 'div', { class: 'eef-error', hidden: true } );
			var form = h( 'form', {
				class: 'eef-form',
				onsubmit: function ( e ) {
					e.preventDefault();
					api( 'PUT', 'comments/' + c.id, { body: textarea.value } ).then( function ( updated ) {
						state.editing = false;
						upsertThread( updated );
						refreshOpenThread();
						render();
					} ).catch( function ( err ) {
						error.textContent = err.message;
						error.hidden = false;
					} );
				}
			}, [
				textarea,
				error,
				h( 'div', { class: 'eef-form-actions' }, [
					h( 'span', { class: 'eef-spacer' } ),
					h( 'button', { type: 'button', class: 'eef-btn', onclick: function () { state.editing = false; refreshOpenThread(); } }, [ 'Cancel' ] ),
					h( 'button', { type: 'submit', class: 'eef-btn eef-btn-primary' }, [ 'Save' ] )
				] )
			] );
			if ( bodyEl.parentNode ) bodyEl.replaceWith( form );
			textarea.focus();
		}

		/** Scroll a thread's element into view and open it. */
		function focusThread( id ) {
			var t = findThread( id );
			if ( ! t ) return;
			if ( ! matchesView( t ) ) state.forceVisible = id;
			if ( ! state.mode ) setMode( true );

			var p = pinPoint( t );
			if ( p.state === 'ok' ) {
				var el = resolveEl( t );
				var r = el.getBoundingClientRect();
				if ( r.top < 60 || r.bottom > window.innerHeight - 60 ) el.scrollIntoView( { behavior: 'smooth', block: 'center' } );
			} else if ( p.state === 'detached' ) {
				window.scrollTo( { top: Math.max( 0, t.page_y - window.innerHeight / 2 ), behavior: 'smooth' } );
			}

			var forced = state.forceVisible;
			openThread( id );
			state.forceVisible = forced;
			render();
			if ( window.innerWidth < 600 ) setPanel( false );
		}

		/* ------------------------------------------------------------------
		 * Eye menu: Show all / unresolved only / resolved only
		 * ---------------------------------------------------------------- */

		function toggleViewMenu( force ) {
			var open = typeof force === 'boolean' ? force : viewMenu.hidden;
			viewMenu.hidden = ! open;
			if ( open ) renderViewMenu();
			btnResolved.setAttribute( 'aria-expanded', String( open ) );
			btnResolved.setAttribute( 'aria-pressed', String( open ) );
		}

		function renderViewMenu() {
			viewMenu.textContent = '';
			VIEWS.forEach( function ( v ) {
				var active = v.key === state.view;
				viewMenu.appendChild( h( 'button', {
					type: 'button',
					role: 'menuitemradio',
					'aria-checked': String( active ),
					class: 'eef-menu-item' + ( active ? ' is-active' : '' ),
					onclick: function () {
						state.view = v.key;
						saveView( v.key );
						state.forceVisible = null;
						if ( state.openId && ! matchesView( findThread( state.openId ) || {} ) ) closePopover();
						toggleViewMenu( false );
						render();
					}
				}, [
					h( 'span', { text: v.label } ),
					active ? icon( 'check' ) : null
				] ) );
			} );
		}

		/** Clicking anywhere outside the menu closes it. */
		function closeViewMenuIfOutside( e ) {
			if ( viewMenu.hidden ) return;
			var path = e.composedPath ? e.composedPath() : [];
			if ( path.indexOf( viewWrap ) === -1 ) toggleViewMenu( false );
		}
		window.addEventListener( 'pointerdown', closeViewMenuIfOutside, true );

		/* ------------------------------------------------------------------
		 * Share (staff): the site's single review link, landing on this page
		 * ---------------------------------------------------------------- */

		function copyText( text, input ) {
			if ( navigator.clipboard && window.isSecureContext ) return navigator.clipboard.writeText( text );
			input.select();
			document.execCommand( 'copy' );
			return Promise.resolve();
		}

		function shareUrl() {
			var url = new URL( location.href );
			Array.from( url.searchParams.keys() ).forEach( function ( key ) {
				if ( /^eef_/.test( key ) ) url.searchParams.delete( key );
			} );
			url.searchParams.set( 'eef_join', CFG.joinToken );
			url.hash = '';
			return url.toString();
		}

		function toggleShare( force ) {
			var open = typeof force === 'boolean' ? force : sharePanel.hidden;
			sharePanel.hidden = ! open;
			if ( btnShare ) btnShare.setAttribute( 'aria-pressed', String( open ) );
			if ( open ) renderShare();
		}

		function renderShare() {
			var link = shareUrl();
			var input = h( 'input', { type: 'text', class: 'eef-input eef-code', readonly: true, value: link, onclick: function () { input.select(); } } );
			var copyBtn = h( 'button', { type: 'button', class: 'eef-btn eef-btn-primary', onclick: function () {
				copyText( link, input ).then( function () {
					copyBtn.textContent = 'Copied!';
					setTimeout( function () { copyBtn.textContent = 'Copy link'; }, 1500 );
				} );
			} }, [ 'Copy link' ] );

			sharePanel.textContent = '';
			sharePanel.appendChild( h( 'div', { class: 'eef-pop-head' }, [
				icon( 'share' ),
				h( 'span', { class: 'eef-pop-title', text: 'Share for review' } ),
				h( 'span', { class: 'eef-spacer' } ),
				h( 'button', { type: 'button', class: 'eef-icon-btn', title: 'Close', onclick: function () { toggleShare( false ); } }, [ icon( 'close' ) ] )
			] ) );
			sharePanel.appendChild( h( 'div', { class: 'eef-form' }, [
				h( 'p', { class: 'eef-muted', text: 'Send this link to anyone who should give feedback. They’ll enter their name and email once, then can comment from that device. The link opens this page.' } ),
				h( 'div', { class: 'eef-share-link' }, [ input, copyBtn ] ),
				CFG.reviewersUrl ? h( 'a', { class: 'eef-link', href: CFG.reviewersUrl }, [ 'See who’s registered or reset the link →' ] ) : null
			] ) );
			input.select();
		}

		/* ------------------------------------------------------------------
		 * Join: guests register their name + email for this device
		 * ---------------------------------------------------------------- */

		function openJoin( message ) {
			var name = h( 'input', { type: 'text', class: 'eef-input', required: true, autocomplete: 'name', maxlength: '100' } );
			var email = h( 'input', { type: 'email', class: 'eef-input', required: true, autocomplete: 'email' } );
			var error = h( 'div', { class: 'eef-error', hidden: ! message, text: message || '' } );
			var submit = h( 'button', { type: 'submit', class: 'eef-btn eef-btn-primary eef-btn-block' }, [ 'Start reviewing' ] );

			var card = h( 'form', {
				class: 'eef-join-card',
				role: 'dialog',
				'aria-modal': 'true',
				'aria-labelledby': 'eef-join-title',
				onsubmit: function ( e ) {
					e.preventDefault();
					submit.disabled = true;
					error.hidden = true;
					api( 'POST', 'register', { name: name.value.trim(), email: email.value.trim() } ).then( function ( res ) {
						saveToken( res.token );
						CFG.actor = res.actor;
						closeJoin();
						updateIdentity();
						showToast( 'Welcome, ' + res.actor.name + '! Click Comment, then click anything on the page.' );
						start();
					} ).catch( function ( err ) {
						error.textContent = err.message;
						error.hidden = false;
						submit.disabled = false;
					} );
				}
			}, [
				h( 'button', { type: 'button', class: 'eef-icon-btn eef-join-close', title: 'Not now', onclick: closeJoin }, [ icon( 'close' ) ] ),
				h( 'div', { class: 'eef-join-icon' }, [ icon( 'comment' ) ] ),
				h( 'h2', { id: 'eef-join-title', text: 'Leave feedback on ' + ( CFG.siteName || 'this site' ) } ),
				h( 'p', { class: 'eef-muted', text: 'Share your name and email below to leave comments and receive updates.' } ),
				h( 'label', { class: 'eef-field' }, [ h( 'span', { text: 'Your name' } ), name ] ),
				h( 'label', { class: 'eef-field' }, [ h( 'span', { text: 'Email' } ), email ] ),
				error,
				submit,
				h( 'p', { class: 'eef-muted eef-join-note', text: 'Saved on this device only, so you won’t be asked again here.' } )
			] );

			joinModal.textContent = '';
			joinModal.appendChild( card );
			joinModal.hidden = false;
			requestAnimationFrame( function () { name.focus(); } );
		}

		function closeJoin() {
			joinModal.hidden = true;
			joinModal.textContent = '';
		}

		/** Shared link opened on an already-registered device: confirm who this is. */
		function openWelcomeBack() {
			var name = CFG.actor.name;
			var card = h( 'div', { class: 'eef-join-card', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'eef-join-title' }, [
				h( 'div', { class: 'eef-join-icon' }, [ icon( 'comment' ) ] ),
				h( 'h2', { id: 'eef-join-title', text: 'Welcome back, ' + name } ),
				h( 'p', { class: 'eef-muted', text: 'This device is registered to ' + name + ', so your feedback will be posted under that name.' } ),
				h( 'button', { type: 'button', class: 'eef-btn eef-btn-primary eef-btn-block', onclick: closeJoin }, [ 'Continue as ' + name ] ),
				h( 'p', { class: 'eef-join-note' }, [
					h( 'button', { type: 'button', class: 'eef-link', onclick: function () { closeJoin(); signOut(); } }, [ 'I’m someone else' ] )
				] )
			] );
			joinModal.textContent = '';
			joinModal.appendChild( card );
			joinModal.hidden = false;
			requestAnimationFrame( function () { card.querySelector( '.eef-btn' ).focus(); } );
		}

		/** "Not you?": forget who this device is and ask again. */
		function signOut() {
			api( 'POST', 'signout' ).then( function ( res ) {
				saveToken( res.token );
				stopPolling();
				CFG.actor = null;
				version = '';
				state.threads = [];
				state.loaded = false;
				setPanel( false );
				setMode( false );
				updateIdentity();
				render();
				openJoin();
			} ).catch( function ( err ) { showToast( err.message ); } );
		}

		/** Staff: forget the staff token in this browser and remove the toolbar. */
		function staffSignOut() {
			saveToken( null );
			teardown();
		}

		function teardown() {
			stopPolling();
			setMode( false );
			host.remove();
			pageStyle.remove();
		}

		/* ------------------------------------------------------------------
		 * "View at reported size" preview
		 *
		 * Browsers don't let a page resize its own tab, and shrinking <html>
		 * wouldn't change vw/vh or media queries. An iframe does: inside it, the
		 * viewport *is* the iframe, so the page lays out exactly as the reviewer
		 * saw it. If the size doesn't fit on screen, the iframe is scaled down
		 * visually (layout still happens at full size).
		 * ---------------------------------------------------------------- */

		var preview = null;

		function sizeLabel( t ) {
			return t.viewport_h ? t.viewport_w + ' × ' + t.viewport_h : t.viewport_w + 'px wide';
		}

		function previewUrl( t ) {
			var url = new URL( location.href );
			url.searchParams.set( 'eef_frame', '1' );
			url.hash = 'eef-thread-' + t.id;
			return url.toString();
		}

		function openPreview( t ) {
			if ( preview ) closePreview( true );
			closePopover();

			var w = t.viewport_w || window.innerWidth;
			var ht = t.viewport_h || window.innerHeight;
			var url = previewUrl( t );

			var openWindow = function () {
				window.open( url, 'eef-preview', 'width=' + w + ',height=' + ht + ',resizable=yes,scrollbars=yes' );
			};

			var frame = h( 'iframe', { class: 'eef-frame', src: url, title: 'Page at ' + w + ' × ' + ht } );
			frame.style.width = w + 'px';
			frame.style.height = ht + 'px';

			var blocked = h( 'div', { class: 'eef-preview-blocked', hidden: true }, [
				h( 'p', { text: 'This site doesn’t allow itself to be shown in a frame, possibly because of a security plugin.' } ),
				h( 'button', { type: 'button', class: 'eef-btn eef-btn-primary', onclick: function () { openWindow(); closePreview(); } }, [ 'Open in a ' + w + ' × ' + ht + ' window' ] )
			] );

			var stage = h( 'div', { class: 'eef-stage' }, [ frame ] );
			var label = h( 'span', { class: 'eef-preview-label' } );
			var el = h( 'div', { class: 'eef-preview', role: 'dialog', 'aria-label': 'Page at reported size' }, [
				h( 'div', { class: 'eef-preview-bar' }, [
					icon( 'resize' ),
					label,
					h( 'span', { class: 'eef-spacer' } ),
					h( 'button', { type: 'button', class: 'eef-btn', title: 'Open the page in a separate window at this size', onclick: openWindow }, [ 'Open in window' ] ),
					h( 'button', { type: 'button', class: 'eef-icon-btn', title: 'Close (Esc)', onclick: function () { closePreview(); } }, [ icon( 'close' ) ] )
				] ),
				h( 'div', { class: 'eef-preview-body' }, [ stage, blocked ] )
			] );

			frame.addEventListener( 'load', function () {
				var ok = false;
				try {
					ok = !! frame.contentDocument && frame.contentDocument.URL !== 'about:blank';
				} catch ( err ) {}
				if ( ! ok ) {
					stage.hidden = true;
					blocked.hidden = false;
					return;
				}
				// Esc inside the frame closes the preview too (when nothing is open there).
				frame.contentWindow.addEventListener( 'keydown', function ( e ) {
					if ( e.key === 'Escape' && ! frame.contentDocument.documentElement.classList.contains( 'eef-commenting' ) ) closePreview();
				} );
			} );

			app.appendChild( el );
			preview = { el: el, frame: frame, stage: stage, label: label, w: w, h: ht };
			fitPreview();
			render();
		}

		function fitPreview() {
			if ( ! preview ) return;
			var availW = window.innerWidth - 32;
			var availH = window.innerHeight - 56 - 32;
			var scale = Math.min( 1, availW / preview.w, availH / preview.h );
			preview.frame.style.transform = 'scale(' + scale + ')';
			preview.stage.style.width = Math.floor( preview.w * scale ) + 'px';
			preview.stage.style.height = Math.floor( preview.h * scale ) + 'px';
			preview.label.textContent = 'Viewing at ' + preview.w + ' × ' + preview.h + ( scale < 1 ? ' · shown at ' + Math.round( scale * 100 ) + '%' : '' );
		}

		function closePreview( silent ) {
			if ( ! preview ) return;
			preview.el.remove();
			preview = null;
			// Replies or status changes made inside the preview.
			if ( ! silent ) load();
		}

		window.addEventListener( 'resize', fitPreview );

		/* ------------------------------------------------------------------
		 * Loading + polling
		 * ---------------------------------------------------------------- */

		/*
		 * Live updates via cheap polling. Each check sends the version we last saw
		 * (a short hash of this page's threads/comments). If nothing changed the
		 * server answers 204 with no body; only real changes return the full list.
		 * Faster while comment mode or the panel is open, paused while the tab is
		 * hidden, with backoff on errors.
		 */
		var POLL_ACTIVE = 10000;
		var POLL_IDLE = 30000;
		var POLL_MAX = 300000;
		var version = '';
		var pollTimer = null;
		var inFlight = null;
		var failures = 0;

		function othersCommentCount( threads ) {
			return threads.reduce( function ( n, t ) {
				return n + t.comments.filter( function ( c ) { return ! c.can_edit; } ).length;
			}, 0 );
		}

		function load() {
			if ( inFlight ) return inFlight;
			inFlight = request( 'GET', 'threads', null, { page_url: pageUrl(), v: version } ).then( function ( r ) {
				failures = 0;
				version = r.res.headers.get( 'X-EEF-Version' ) || version;
				if ( r.data ) applyThreads( r.data );
			} ).catch( function ( err ) {
				failures++;
				if ( err.code === 'eef_access_revoked' ) {
					saveToken( null );
					teardown();
					return;
				}
				// Anything else (blocked by a security plugin, network, server error):
				// keep the toolbar and say what happened, once, rather than vanishing.
				if ( failures === 1 ) {
					showToast( 'Couldn’t load feedback' + ( err.code ? ' (' + err.code + ')' : '' ) + '. Retrying…' );
				}
			} ).then( function () {
				inFlight = null;
			} );
			return inFlight;
		}

		function schedulePoll() {
			clearTimeout( pollTimer );
			if ( document.visibilityState !== 'visible' || ! host.isConnected ) return;
			var base = state.mode || state.panel ? POLL_ACTIVE : POLL_IDLE;
			pollTimer = setTimeout( function () {
				load().then( schedulePoll );
			}, Math.min( base * Math.pow( 2, failures ), POLL_MAX ) );
		}

		function checkNow() {
			load().then( schedulePoll );
		}

		function stopPolling() {
			clearTimeout( pollTimer );
		}

		function applyThreads( threads ) {
			var firstLoad = ! state.loaded;
			var before = othersCommentCount( state.threads );
			state.loaded = true;
			var openId = state.openId;
			state.threads = threads.map( function ( t ) {
				var prev = findThread( t.id );
				if ( prev && prev._el && prev._sure && prev.selector === t.selector ) {
					t._el = prev._el;
					t._sure = true;
				}
				return t;
			} );
			if ( openId && ! findThread( openId ) ) closePopover();
			else if ( openId && ! state.editing && ! popover.contains( root.activeElement ) ) refreshOpenThread();
			render();

			var added = othersCommentCount( state.threads ) - before;
			if ( ! firstLoad && added > 0 ) {
				showToast( added === 1 ? 'New feedback on this page' : added + ' new comments on this page' );
			}
		}

		function handleHash() {
			var m = /^#eef-thread-(\d+)$/.exec( location.hash );
			if ( ! m ) return;
			var id = Number( m[ 1 ] );
			var go = function () {
				// Give the page a moment after load (fonts, sliders, JS-built sections).
				setTimeout( function () {
					var t = findThread( id );
					if ( ! t ) { showToast( 'That feedback is no longer available.' ); return; }
					t._at = 0; // Resolve fresh against the finished page.
					focusThread( id );
				}, 400 );
			};
			if ( document.readyState === 'complete' ) go();
			else window.addEventListener( 'load', go, { once: true } );
		}

		document.addEventListener( 'visibilitychange', function () {
			if ( ! CFG.actor ) return;
			if ( document.visibilityState === 'visible' ) checkNow();
			else stopPolling();
		} );
		window.addEventListener( 'hashchange', function () {
			if ( CFG.actor ) handleHash();
		} );

		/*
		 * Client-side navigation (Next.js <Link>, router.push, back/forward) changes
		 * the URL without reloading the page. Treat a new path or query as a new
		 * page: close everything and load that page's feedback.
		 */
		var currentPage = pageUrl();

		function onLocationChange() {
			var now = pageUrl();
			if ( now === currentPage ) return;
			currentPage = now;
			if ( preview ) closePreview( true );
			closePopover();
			toggleShare( false );
			version = '';
			state.threads = [];
			state.loaded = false;
			state.forceVisible = null;
			render();
			if ( CFG.actor ) start();
		}

		onUrlChange( function () {
			// Let the router render the new page before resolving pins against it.
			setTimeout( onLocationChange, 50 );
		} );

		/** Load feedback and start live updates (once we know who this is). */
		function start() {
			load().then( function () {
				handleHash();
				schedulePoll();
			} );
		}

		if ( CFG.actor ) {
			start();
			if ( CFG.welcomeBack && ! IN_FRAME ) openWelcomeBack();
		} else if ( ! IN_FRAME ) {
			openJoin();
		}
	}
} )();
