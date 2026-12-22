import test from 'node:test';
import assert from 'node:assert/strict';
import {
	handleContentRequest,
	applyViewerSecurityHeaders,
	authorizePresentationAccess,
	isEligibleForCommentBarAppend,
} from '../src/lib/content-viewer.ts';
import {
	COMMENT_AUTH_COOKIE_NAME,
	COMMENT_AUTH_COOKIE_TTL_SECONDS,
	createCommentAuthToken,
	verifyCommentAuthToken,
} from '../src/lib/comment-auth-cookie.ts';
import { hashPresentationPassword } from '../src/lib/presentation-password.ts';

function createMockEnv(options = {}) {
	const presentations = options.presentations ?? {};
	const r2Objects = options.r2Objects ?? {};
	const queries = options.queries ?? [];
	return {
		...(options.vars ?? {}),
		DB: {
			prepare(sql) {
				queries.push(sql);
				return {
					bind(slug) {
						return {
							async first() {
								if (options.throwDbError) {
									throw new Error('D1 connection timeout');
								}
								if (/comments_enabled/i.test(sql)) {
									if (options.unmigratedComments) {
										throw new Error('SQLITE_ERROR: no such column: comments_enabled');
									}
									if (options.throwCommentsDbError) {
										throw new Error('D1 transient comments read failure');
									}
								}
								return presentations[slug] ?? null;
							},
						};
					},
				};
			},
		},
		BUCKET: {
			async get(key) {
				options.onR2Get?.(key);
				const obj = r2Objects[key];
				if (!obj) return null;
				return {
					body: obj.body,
					size: obj.size,
					httpMetadata: obj.httpMetadata,
					etag: obj.etag,
					httpEtag: obj.httpEtag,
				};
			},
		},
	};
}

test('serves public presentation at /content/{slug}/ from R2 index.html with SAMEORIGIN and quoted ETag', async () => {
	const env = createMockEnv({
		presentations: {
			'demo-deck': { username: null, password: null },
		},
		r2Objects: {
			'content/demo-deck/index.html': {
				body: '<html>Public Deck</html>',
				httpMetadata: { contentType: 'text/html' },
				etag: 'raw-etag',
				httpEtag: '"raw-etag"',
			},
		},
	});

	const rawRes = await handleContentRequest(
		new Request('https://decks.example.com/content/demo-deck/'),
		env
	);
	const res = applyViewerSecurityHeaders(rawRes);
	assert.equal(res.status, 200);
	assert.equal(await res.text(), '<html>Public Deck</html>');
	assert.equal(res.headers.get('ETag'), '"raw-etag"');
	assert.equal(res.headers.get('X-Frame-Options'), 'SAMEORIGIN');
	assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
	assert.equal(res.headers.get('Referrer-Policy'), 'strict-origin-when-cross-origin');
});

test('authenticates protected presentation with Basic Auth (including colons in password) and rejects bad credentials', async () => {
	const pw = 'p@ss:word:with:colons!1A';
	const storedHash = await hashPresentationPassword(pw);
	const env = createMockEnv({
		vars: { ORG_NAME: 'Acme Studio' },
		presentations: {
			secret: { username: 'client', password: storedHash },
		},
		r2Objects: {
			'content/secret/index.html': {
				body: '<html>Secret Deck</html>',
				httpMetadata: { contentType: 'text/html' },
			},
		},
	});

	const unauthRes = await handleContentRequest(
		new Request('https://decks.example.com/content/secret/index.html'),
		env
	);
	assert.equal(unauthRes.status, 401);
	assert.equal(unauthRes.headers.get('WWW-Authenticate'), 'Basic realm="Presentation: secret"');
	const unauthHtml = await unauthRes.text();
	assert.match(unauthHtml, /<span class="brand-text">Acme Studio<\/span>/);
	assert.doesNotMatch(unauthHtml, /<span class="brand-text">Presentation Manager<\/span>/);

	const badBase64Res = await handleContentRequest(
		new Request('https://decks.example.com/content/secret/index.html', {
			headers: { Authorization: 'Basic !!!invalid!!!' },
		}),
		env
	);
	assert.equal(badBase64Res.status, 401);

	const okRes = await handleContentRequest(
		new Request('https://decks.example.com/content/secret/index.html', {
			headers: { Authorization: `Basic ${btoa(`client:${pw}`)}` },
		}),
		env
	);
	assert.equal(okRes.status, 200);
	assert.equal(await okRes.text(), '<html>Secret Deck</html>');
});

test('locks presentation (401) when username is set in D1 but password is null or empty ("Needs password" state)', async () => {
	const env = createMockEnv({
		presentations: {
			halfsetup: { username: 'client', password: null },
		},
		r2Objects: {
			'content/halfsetup/index.html': { body: '<html>Should Not Leak</html>' },
		},
	});

	const res = await handleContentRequest(
		new Request('https://decks.example.com/content/halfsetup/index.html'),
		env
	);
	assert.equal(res.status, 401);
	assert.equal(res.headers.get('WWW-Authenticate'), 'Basic realm="Presentation: halfsetup"');
});

test('rejects percent-encoded path traversal with 400 before querying R2 and returns 503 on D1 error', async () => {
	let r2Queried = false;
	const env = createMockEnv({
		presentations: {
			publicdeck: { username: null, password: null },
		},
		onR2Get() {
			r2Queried = true;
		},
	});

	const traversalRes = await handleContentRequest(
		new Request('https://decks.example.com/content/publicdeck/..%2fsecret/index.html'),
		env
	);
	assert.equal(traversalRes.status, 400);
	assert.equal(r2Queried, false);

	const dbErrEnv = createMockEnv({ throwDbError: true });
	const dbErrRes = await handleContentRequest(
		new Request('https://decks.example.com/content/publicdeck/index.html'),
		dbErrEnv
	);
	assert.equal(dbErrRes.status, 503);
});

test('returns 410 Gone with branded expired HTML and Cache-Control: no-store for expired public root and sub-assets without querying R2', async () => {
	let r2Queried = false;
	const env = createMockEnv({
		vars: { ORG_NAME: 'Acme Studio' },
		presentations: {
			'expired-deck': {
				username: null,
				password: null,
				expires_at: '2020-01-01T00:00:00.000Z',
			},
		},
		r2Objects: {
			'content/expired-deck/index.html': { body: '<html>Expired Deck</html>' },
			'content/expired-deck/assets/slide.png': { body: 'png-bytes' },
		},
		onR2Get() {
			r2Queried = true;
		},
	});

	for (const reqPath of ['/content/expired-deck/', '/content/expired-deck/assets/slide.png']) {
		const res = await handleContentRequest(new Request(`https://decks.example.com${reqPath}`), env);
		assert.equal(res.status, 410);
		assert.equal(res.headers.get('Cache-Control'), 'no-store');
		assert.match(res.headers.get('Content-Type') ?? '', /text\/html/);
		const html = await res.text();
		assert.match(html, /Presentation Expired/);
		assert.match(html, /Acme Studio/);
		assert.equal(r2Queried, false);
	}
});

test('serves future-expiring presentation with Cache-Control: private, no-store', async () => {
	const futureIso = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
	const env = createMockEnv({
		presentations: {
			'active-deck': {
				username: null,
				password: null,
				expires_at: futureIso,
			},
		},
		r2Objects: {
			'content/active-deck/index.html': {
				body: '<html>Active Deck</html>',
				httpMetadata: { contentType: 'text/html', cacheControl: 'public, max-age=3600' },
			},
		},
	});

	const res = await handleContentRequest(
		new Request('https://decks.example.com/content/active-deck/'),
		env
	);
	assert.equal(res.status, 200);
	assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
	assert.equal(await res.text(), '<html>Active Deck</html>');
});

test('protected expired presentation returns 401 when unauthenticated and 410 when authenticated without querying R2', async () => {
	const pw = 'StrongPass!123';
	const storedHash = await hashPresentationPassword(pw);
	let r2Queried = false;
	const env = createMockEnv({
		presentations: {
			'secret-expired': {
				username: 'client',
				password: storedHash,
				expires_at: '2020-01-01T00:00:00.000Z',
			},
		},
		r2Objects: {
			'content/secret-expired/index.html': { body: '<html>Secret Expired</html>' },
		},
		onR2Get() {
			r2Queried = true;
		},
	});

	const unauthRes = await handleContentRequest(
		new Request('https://decks.example.com/content/secret-expired/'),
		env
	);
	assert.equal(unauthRes.status, 401);
	assert.equal(r2Queried, false);

	const authRes = await handleContentRequest(
		new Request('https://decks.example.com/content/secret-expired/', {
			headers: { Authorization: `Basic ${btoa(`client:${pw}`)}` },
		}),
		env
	);
	assert.equal(authRes.status, 410);
	assert.equal(r2Queried, false);
});

test('corrupted expires_at timestamp in D1 fails closed with 410 without querying R2', async () => {
	let r2Queried = false;
	const env = createMockEnv({
		presentations: {
			'corrupt-deck': {
				username: null,
				password: null,
				expires_at: 'invalid-date',
			},
		},
		r2Objects: {
			'content/corrupt-deck/index.html': { body: '<html>Should Not Serve</html>' },
		},
		onR2Get() {
			r2Queried = true;
		},
	});

	const res = await handleContentRequest(
		new Request('https://decks.example.com/content/corrupt-deck/'),
		env
	);
	assert.equal(res.status, 410);
	assert.equal(r2Queried, false);
});

test('redirects slashless /content/{slug} to /content/{slug}/ before Basic Auth', async () => {
	let dbTouched = false;
	const env = {
		DB: {
			prepare() {
				dbTouched = true;
				throw new Error('DB should not be queried for slashless redirect');
			},
		},
		BUCKET: {
			async get() {
				throw new Error('R2 should not be queried for slashless redirect');
			},
		},
	};
	const res = await handleContentRequest(
		new Request('https://decks.example.com/content/my-deck?slide=2'),
		env
	);
	assert.equal(res.status, 302);
	assert.equal(res.headers.get('Location'), '/content/my-deck/?slide=2');
	assert.equal(dbTouched, false);
});

test('byte-safe TransformStream appends comment bar script on eligible HTML, strips ETag/Content-Length, sets private no-store, and preserves raw deck bytes', async () => {
	// Include raw non-UTF-8 bytes + multi-byte UTF-8 split across chunks to prove zero decoding/re-encoding.
	const chunk1 = new Uint8Array([0x3c, 0x21, 0x64, 0x6f, 0x63, 0x74, 0x79, 0x70, 0x65, 0x20, 0x68, 0x74, 0x6d, 0x6c, 0x3e, 0x3c, 0x68, 0x31, 0x3e, 0xe2, 0x80]); // split em-dash UTF-8
	const chunk2 = new Uint8Array([0x94, 0xff, 0xfe, 0x3c, 0x2f, 0x68, 0x31, 0x3e]); // completion + raw non-UTF-8 bytes, no <body> tag!
	const expectedPrefix = new Uint8Array([...chunk1, ...chunk2]);

	const bodyStream = new ReadableStream({
		start(controller) {
			controller.enqueue(chunk1);
			controller.enqueue(chunk2);
			controller.close();
		},
	});

	const env = createMockEnv({
		presentations: {
			'stream-deck': { username: null, password: null, comments_enabled: 1 },
		},
		r2Objects: {
			'content/stream-deck/pages/detail.html': {
				body: bodyStream,
				size: expectedPrefix.length,
				httpMetadata: {
					contentType: 'text/html; charset=UTF-8',
					cacheControl: 'public, max-age=600',
					contentEncoding: 'identity',
				},
				httpEtag: '"etag-abc-123"',
			},
		},
	});

	const rawRes = await handleContentRequest(
		new Request('https://decks.example.com/content/stream-deck/pages/detail.html', {
			headers: { 'Sec-Fetch-Dest': 'document' },
		}),
		env
	);
	const res = applyViewerSecurityHeaders(rawRes);
	assert.equal(res.status, 200);
	assert.equal(res.headers.get('ETag'), null);
	assert.equal(res.headers.get('Content-Length'), null);
	assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
	assert.equal(res.headers.get('Set-Cookie'), null, 'Public deck must never set am_comment_auth cookie');

	const allBytes = new Uint8Array(await res.arrayBuffer());
	assert.deepEqual(
		allBytes.slice(0, expectedPrefix.length),
		expectedPrefix,
		'Original HTML bytes must be forwarded byte-for-byte unchanged'
	);
	const trailerText = new TextDecoder().decode(allBytes.slice(expectedPrefix.length));
	assert.equal(
		trailerText,
		'\n<script defer charset="utf-8" src="https://decks.example.com/comments-bar.js" data-am-comments-slug="stream-deck" data-am-comments-page="pages/detail.html" data-am-comments-etag="&quot;etag-abc-123&quot;"></script>\n'
	);
});

test('handles empty/null R2 body cleanly and accepts us-ascii / ascii / utf8 charsets', async () => {
	for (const ct of ['text/html', 'text/html; charset=utf8', 'text/html; charset="us-ascii"', 'text/html; charset=ASCII']) {
		const env = createMockEnv({
			presentations: {
				bare: { username: null, password: null, comments_enabled: 1 },
			},
			r2Objects: {
				'content/bare/index.html': {
					body: null,
					httpMetadata: { contentType: ct },
					etag: 'e1',
				},
			},
		});
		const res = await handleContentRequest(
			new Request('https://decks.example.com/content/bare/'),
			env
		);
		assert.equal(res.status, 200);
		const text = await res.text();
		assert.match(text, /<script defer charset="utf-8" src="https:\/\/decks\.example\.com\/comments-bar\.js"/);
		assert.match(text, /data-am-comments-page="index\.html"/);
	}
});

test('all 6 script-append eligibility rules skip D1 comments_enabled query and leave response byte-unchanged when ineligible', async () => {
	const cases = [
		{
			label: 'HEAD request',
			req: new Request('https://decks.example.com/content/deck-a/', { method: 'HEAD' }),
			obj: { body: '<html>Hi</html>', httpMetadata: { contentType: 'text/html' }, httpEtag: '"e1"' },
		},
		{
			label: 'Sec-Fetch-Dest: iframe',
			req: new Request('https://decks.example.com/content/deck-a/', {
				headers: { 'Sec-Fetch-Dest': 'iframe' },
			}),
			obj: { body: '<html>Hi</html>', httpMetadata: { contentType: 'text/html' }, httpEtag: '"e1"' },
		},
		{
			label: 'Sec-Fetch-Dest: fetch',
			req: new Request('https://decks.example.com/content/deck-a/', {
				headers: { 'Sec-Fetch-Dest': 'fetch' },
			}),
			obj: { body: '<html>Hi</html>', httpMetadata: { contentType: 'text/html' }, httpEtag: '"e1"' },
		},
		{
			label: 'Content-Disposition: attachment',
			req: new Request('https://decks.example.com/content/deck-a/'),
			obj: {
				body: '<html>Hi</html>',
				httpMetadata: {
					contentType: 'text/html',
					contentDisposition: 'Attachment; filename="deck.html"',
				},
				httpEtag: '"e1"',
			},
		},
		{
			label: 'Content-Encoding: gzip',
			req: new Request('https://decks.example.com/content/deck-a/'),
			obj: {
				body: '<html>Hi</html>',
				httpMetadata: { contentType: 'text/html', contentEncoding: 'gzip' },
				httpEtag: '"e1"',
			},
		},
		{
			label: 'Non-UTF-8 charset (iso-8859-1)',
			req: new Request('https://decks.example.com/content/deck-a/'),
			obj: {
				body: '<html>Hi</html>',
				httpMetadata: { contentType: 'text/html; charset=iso-8859-1' },
				httpEtag: '"e1"',
			},
		},
		{
			label: 'Non-HTML asset (text/css)',
			req: new Request('https://decks.example.com/content/deck-a/style.css'),
			key: 'content/deck-a/style.css',
			obj: { body: 'body{color:red}', httpMetadata: { contentType: 'text/css' }, httpEtag: '"css1"' },
		},
	];

	for (const c of cases) {
		const queries = [];
		const key = c.key ?? 'content/deck-a/index.html';
		const env = createMockEnv({
			queries,
			presentations: {
				'deck-a': { username: null, password: null, comments_enabled: 1 },
			},
			r2Objects: { [key]: c.obj },
		});
		const res = await handleContentRequest(c.req, env);
		assert.equal(res.status, 200, c.label);
		assert.equal(
			queries.some((q) => /comments_enabled/i.test(q)),
			false,
			`${c.label}: must NOT query comments_enabled before eligibility passes`
		);
		assert.equal(res.headers.get('ETag'), c.obj.httpEtag, `${c.label}: ETag preserved`);
		if (c.req.method !== 'HEAD') {
			assert.equal(await res.text(), c.obj.body, `${c.label}: body byte-identical`);
		}
	}

	const htmlHeaders = new Headers({ 'Content-Type': 'text/html; charset=utf-8' });
	const getReq = new Request('https://decks.example.com/content/deck-a/');
	assert.equal(isEligibleForCommentBarAppend(getReq, 200, htmlHeaders, null), true);
	for (const non200 of [206, 304, 404, 500]) {
		assert.equal(
			isEligibleForCommentBarAppend(getReq, non200, htmlHeaders, null),
			false,
			`Status ${non200} must not be eligible for script append`
		);
	}

	const clOffEnv = createMockEnv({
		presentations: { 'cl-deck': { username: null, password: null, comments_enabled: 0 } },
		r2Objects: {
			'content/cl-deck/index.html': {
				body: '<html>12345</html>',
				size: 18,
				httpMetadata: { contentType: 'text/html' },
				httpEtag: '"cl-1"',
			},
		},
	});
	const clOffRes = await handleContentRequest(
		new Request('https://decks.example.com/content/cl-deck/'),
		clOffEnv
	);
	assert.equal(clOffRes.headers.get('Content-Length'), '18');

	const clOnEnv = createMockEnv({
		presentations: { 'cl-deck': { username: null, password: null, comments_enabled: 1 } },
		r2Objects: {
			'content/cl-deck/index.html': {
				body: '<html>12345</html>',
				size: 18,
				httpMetadata: { contentType: 'text/html' },
				httpEtag: '"cl-1"',
			},
		},
	});
	const clOnRes = await handleContentRequest(
		new Request('https://decks.example.com/content/cl-deck/'),
		clOnEnv
	);
	assert.equal(clOnRes.headers.get('Content-Length'), null);

	const headHtmlRes = await handleContentRequest(
		new Request('https://decks.example.com/content/cl-deck/', { method: 'HEAD' }),
		clOnEnv
	);
	assert.equal(headHtmlRes.headers.get('Content-Length'), null);

	const clCssEnv = createMockEnv({
		presentations: { 'cl-deck': { username: null, password: null, comments_enabled: 1 } },
		r2Objects: {
			'content/cl-deck/style.css': {
				body: 'body{color:red}',
				size: 15,
				httpMetadata: { contentType: 'text/css' },
				httpEtag: '"css-cl"',
			},
		},
	});
	const headCssRes = await handleContentRequest(
		new Request('https://decks.example.com/content/cl-deck/style.css', { method: 'HEAD' }),
		clCssEnv
	);
	assert.equal(headCssRes.headers.get('Content-Length'), '15');
});

test('unmigrated DB or comments_enabled D1 error returns original R2 HTML byte-for-byte unchanged without breaking deck viewing', async () => {
	for (const mode of ['unmigratedComments', 'throwCommentsDbError']) {
		const env = createMockEnv({
			[mode]: true,
			presentations: {
				safe: { username: null, password: null },
			},
			r2Objects: {
				'content/safe/index.html': {
					body: '<html>Still Works</html>',
					httpMetadata: { contentType: 'text/html', cacheControl: 'public, max-age=60' },
					httpEtag: '"etag-keep"',
				},
			},
		});

		const res = await handleContentRequest(
			new Request('https://decks.example.com/content/safe/'),
			env
		);
		assert.equal(res.status, 200, mode);
		assert.equal(await res.text(), '<html>Still Works</html>', mode);
		assert.equal(res.headers.get('ETag'), '"etag-keep"', mode);
		assert.equal(res.headers.get('Cache-Control'), 'public, max-age=60', mode);
	}
});

test('am_comment_auth HMAC cookie: issuance conditions, Set-Cookie preservation, verification, expiry, password rotation, cross-slug rejection, and strict Basic Auth precedence', async () => {
	const pw1 = 'AlphaSecretPass123!';
	const pw2 = 'BravoRotatedPass456!';
	const hash1 = await hashPresentationPassword(pw1);
	const hash2 = await hashPresentationPassword(pw2);
	const t0 = 1_797_650_000_000;

	const presentations = {
		'deck-a': { username: 'client-a', password: hash1, comments_enabled: 1 },
		'deck-b': { username: 'client-b', password: hash1, comments_enabled: 1 },
		'deck-off': { username: 'client-off', password: hash1, comments_enabled: 0 },
	};
	const env = createMockEnv({
		presentations,
		r2Objects: {
			'content/deck-a/pages/detail.html': {
				body: '<html>Nested Detail</html>',
				httpMetadata: { contentType: 'text/html' },
				httpEtag: '"nested-etag"',
			},
			'content/deck-a/app.js': {
				body: 'console.log(1);',
				httpMetadata: { contentType: 'application/javascript' },
				httpEtag: '"js-etag"',
			},
			'content/deck-off/index.html': {
				body: '<html>Comments Off</html>',
				httpMetadata: { contentType: 'text/html' },
				httpEtag: '"off-etag"',
			},
		},
	});

	const authA = `Basic ${btoa(`client-a:${pw1}`)}`;
	const authOff = `Basic ${btoa(`client-off:${pw1}`)}`;

	const rawHttpsRes = await handleContentRequest(
		new Request('https://decks.example.com/content/deck-a/pages/detail.html', {
			headers: { Authorization: authA },
		}),
		env,
		{ nowMs: t0 }
	);
	const httpsRes = applyViewerSecurityHeaders(rawHttpsRes);
	assert.equal(httpsRes.status, 200);
	const setCookieHttps = httpsRes.headers.get('Set-Cookie');
	assert.ok(setCookieHttps, 'applyViewerSecurityHeaders must preserve Set-Cookie');
	assert.match(setCookieHttps, /^am_comment_auth=[^;]+/);
	assert.match(setCookieHttps, /Path=\/content\/deck-a\//);
	assert.match(setCookieHttps, /HttpOnly/);
	assert.match(setCookieHttps, /SameSite=Strict/);
	assert.match(setCookieHttps, new RegExp(`Max-Age=${COMMENT_AUTH_COOKIE_TTL_SECONDS}`));
	assert.match(setCookieHttps, /;\s*Secure\b/);

	const tokenA = setCookieHttps.split(';')[0].slice(`${COMMENT_AUTH_COOKIE_NAME}=`.length);

	const httpRes = await handleContentRequest(
		new Request('http://127.0.0.1:8787/content/deck-a/pages/detail.html', {
			headers: { Authorization: authA },
		}),
		env,
		{ nowMs: t0 }
	);
	const setCookieHttp = httpRes.headers.get('Set-Cookie');
	assert.ok(setCookieHttp);
	assert.doesNotMatch(setCookieHttp, /;\s*Secure\b/);

	const assetRes = await handleContentRequest(
		new Request('https://decks.example.com/content/deck-a/app.js', {
			headers: { Authorization: authA },
		}),
		env,
		{ nowMs: t0 }
	);
	assert.equal(assetRes.status, 200);
	assert.equal(assetRes.headers.get('Set-Cookie'), null);

	const iframeRes = await handleContentRequest(
		new Request('https://decks.example.com/content/deck-a/pages/detail.html', {
			headers: { Authorization: authA, 'Sec-Fetch-Dest': 'iframe' },
		}),
		env,
		{ nowMs: t0 }
	);
	assert.equal(iframeRes.status, 200);
	assert.equal(iframeRes.headers.get('Set-Cookie'), null);

	const offRes = await handleContentRequest(
		new Request('https://decks.example.com/content/deck-off/index.html', {
			headers: { Authorization: authOff },
		}),
		env,
		{ nowMs: t0 }
	);
	assert.equal(offRes.status, 200);
	assert.equal(offRes.headers.get('Set-Cookie'), null);

	const fileWithCookieOnly = await handleContentRequest(
		new Request('https://decks.example.com/content/deck-a/pages/detail.html', {
			headers: { Cookie: `${COMMENT_AUTH_COOKIE_NAME}=${tokenA}` },
		}),
		env,
		{ nowMs: t0 + 1000 }
	);
	assert.equal(fileWithCookieOnly.status, 401);

	const cookieOk = await authorizePresentationAccess(
		new Request('https://decks.example.com/content/deck-a/__comments', {
			headers: { Cookie: `other=1; ${COMMENT_AUTH_COOKIE_NAME}=${tokenA}` },
		}),
		env.DB,
		'deck-a',
		{ allowCommentAuthCookie: true, nowMs: t0 + 1000 }
	);
	assert.deepEqual(cookieOk, { status: 'ok', isProtected: true, authMethod: 'cookie' });

	const wrongBasicWithGoodCookie = await authorizePresentationAccess(
		new Request('https://decks.example.com/content/deck-a/__comments', {
			headers: {
				Authorization: `Basic ${btoa('client-a:wrong-password')}`,
				Cookie: `${COMMENT_AUTH_COOKIE_NAME}=${tokenA}`,
			},
		}),
		env.DB,
		'deck-a',
		{ allowCommentAuthCookie: true, nowMs: t0 + 1000 }
	);
	assert.deepEqual(wrongBasicWithGoodCookie, { status: 'unauthorized' });

	const crossSlug = await authorizePresentationAccess(
		new Request('https://decks.example.com/content/deck-b/__comments', {
			headers: { Cookie: `${COMMENT_AUTH_COOKIE_NAME}=${tokenA}` },
		}),
		env.DB,
		'deck-b',
		{ allowCommentAuthCookie: true, nowMs: t0 + 1000 }
	);
	assert.deepEqual(crossSlug, { status: 'unauthorized' });

	const expired = await authorizePresentationAccess(
		new Request('https://decks.example.com/content/deck-a/__comments', {
			headers: { Cookie: `${COMMENT_AUTH_COOKIE_NAME}=${tokenA}` },
		}),
		env.DB,
		'deck-a',
		{
			allowCommentAuthCookie: true,
			nowMs: t0 + COMMENT_AUTH_COOKIE_TTL_SECONDS * 1000,
		}
	);
	assert.deepEqual(expired, { status: 'unauthorized' });

	presentations['deck-a'].password = hash2;
	const afterRotation = await authorizePresentationAccess(
		new Request('https://decks.example.com/content/deck-a/__comments', {
			headers: { Cookie: `${COMMENT_AUTH_COOKIE_NAME}=${tokenA}` },
		}),
		env.DB,
		'deck-a',
		{ allowCommentAuthCookie: true, nowMs: t0 + 1000 }
	);
	assert.deepEqual(afterRotation, { status: 'unauthorized' });

	const tokenBeforeUsernameChange = await createCommentAuthToken('deck-a', 'client-a', hash2, t0);
	assert.deepEqual(
		await authorizePresentationAccess(
			new Request('https://decks.example.com/content/deck-a/__comments', {
				headers: { Cookie: `${COMMENT_AUTH_COOKIE_NAME}=${tokenBeforeUsernameChange}` },
			}),
			env.DB,
			'deck-a',
			{ allowCommentAuthCookie: true, nowMs: t0 + 1000 }
		),
		{ status: 'ok', isProtected: true, authMethod: 'cookie' }
	);
	presentations['deck-a'].username = 'client-a-renamed';
	const afterUsernameChange = await authorizePresentationAccess(
		new Request('https://decks.example.com/content/deck-a/__comments', {
			headers: { Cookie: `${COMMENT_AUTH_COOKIE_NAME}=${tokenBeforeUsernameChange}` },
		}),
		env.DB,
		'deck-a',
		{ allowCommentAuthCookie: true, nowMs: t0 + 1000 }
	);
	assert.deepEqual(afterUsernameChange, { status: 'unauthorized' });

	const tokenBeforeDelete = await createCommentAuthToken('deck-a', 'client-a-renamed', hash2, t0);
	delete presentations['deck-a'];
	const afterDelete = await authorizePresentationAccess(
		new Request('https://decks.example.com/content/deck-a/__comments', {
			headers: { Cookie: `${COMMENT_AUTH_COOKIE_NAME}=${tokenBeforeDelete}` },
		}),
		env.DB,
		'deck-a',
		{ allowCommentAuthCookie: true, nowMs: t0 + 1000 }
	);
	assert.deepEqual(afterDelete, { status: 'unauthorized' });

	const freshToken = await createCommentAuthToken('deck-a', 'client-a-renamed', hash2, t0);
	assert.equal(
		await verifyCommentAuthToken(freshToken, 'deck-a', 'client-a-renamed', hash2, t0 + 1000),
		true
	);
	const [payloadPart, sigPart] = freshToken.split('.');
	const tamperedSig = (sigPart[0] === 'a' ? 'b' : 'a') + sigPart.slice(1);
	const tampered = `${payloadPart}.${tamperedSig}`;
	assert.equal(
		await verifyCommentAuthToken(tampered, 'deck-a', 'client-a-renamed', hash2, t0 + 1000),
		false
	);
});
