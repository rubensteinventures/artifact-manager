import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
	applyViewerSecurityHeaders,
	handleContentRequest,
} from '../../src/lib/content-viewer.ts';
import {
	handleCommentsRequest,
	parseCommentsRoute,
} from '../../src/lib/comments-handler.ts';
import { hashPresentationPassword } from '../../src/lib/presentation-password.ts';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ALL_MIGRATIONS = [
	'migrations/0001_init.sql',
	'migrations/0002_search_indexing.sql',
	'migrations/0003_artifact_expiration.sql',
	'migrations/0004_shared_comments.sql',
];

async function loadPlaywright() {
	const candidates = [
		process.env.PLAYWRIGHT_PATH,
		'playwright',
		'playwright-core',
	].filter(Boolean);

	for (const spec of candidates) {
		try {
			const target = spec.startsWith('/') ? pathToFileURL(spec).href : spec;
			const mod = await import(target);
			if (mod.chromium && mod.webkit) return mod;
			if (mod.default?.chromium && mod.default?.webkit) return mod.default;
		} catch {
			// Try next candidate
		}
	}
	throw new Error(
		'Playwright is not installed in Node module resolution path. Install `playwright` or set PLAYWRIGHT_PATH to run `npm run test:browser`.'
	);
}

async function createRealSqliteD1() {
	const sqlite = new DatabaseSync(':memory:');
	sqlite.exec('PRAGMA foreign_keys = ON');
	for (const rel of ALL_MIGRATIONS) {
		sqlite.exec(await readFile(path.join(rootDir, rel), 'utf8'));
	}

	function makeStatement(sql, bound = []) {
		const isSelect = /^\s*SELECT\b/i.test(sql);
		return {
			__sql: sql,
			__bound: bound,
			__isSelect: isSelect,
			bind(...values) {
				return makeStatement(sql, values);
			},
			async first() {
				return sqlite.prepare(sql).get(...bound) ?? null;
			},
			async all() {
				return { success: true, results: sqlite.prepare(sql).all(...bound), meta: { changes: 0 } };
			},
			async run() {
				const res = sqlite.prepare(sql).run(...bound);
				return { success: true, results: [], meta: { changes: Number(res.changes) } };
			},
		};
	}

	const db = {
		prepare(sql) {
			return makeStatement(sql, []);
		},
		async batch(statements) {
			sqlite.exec('BEGIN IMMEDIATE');
			try {
				const results = [];
				for (const stmt of statements) {
					const query = sqlite.prepare(stmt.__sql);
					if (stmt.__isSelect) {
						results.push({ success: true, results: query.all(...stmt.__bound), meta: { changes: 0 } });
					} else {
						const res = query.run(...stmt.__bound);
						results.push({ success: true, results: [], meta: { changes: Number(res.changes) } });
					}
				}
				sqlite.exec('COMMIT');
				return results;
			} catch (err) {
				sqlite.exec('ROLLBACK');
				throw err;
			}
		},
	};
	return { sqlite, db };
}

function createRealHandlerServer(sqlite, db, r2Map, hooks = {}) {
	const barJs = fs.readFileSync(path.join(rootDir, 'public/comments-bar.js'));
	const tinyPng = Buffer.from(
		'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
		'base64'
	);

	const env = {
		DB: db,
		BUCKET: {
			async get(key) {
				const entry = r2Map.get(key);
				if (!entry) return null;
				const bytes = Buffer.isBuffer(entry.body) ? entry.body : Buffer.from(entry.body, 'utf8');
				return {
					body: new ReadableStream({
						start(controller) {
							controller.enqueue(new Uint8Array(bytes));
							controller.close();
						},
					}),
					size: bytes.byteLength,
					httpMetadata: entry.httpMetadata ?? { contentType: 'text/html; charset=utf-8' },
					httpEtag: entry.httpEtag ?? '"etag-v1"',
				};
			},
		},
	};

	const server = http.createServer(async (req, res) => {
		try {
			const origin = `http://127.0.0.1:${server.address().port}`;
			const url = new URL(req.url, origin);

			if (url.pathname === '/comments-bar.js') {
				res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
				res.end(barJs);
				return;
			}
			if (url.pathname === '/delayed-banner.png') {
				const delayMs = Number(url.searchParams.get('delay') || '250');
				await new Promise((r) => setTimeout(r, delayMs));
				res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
				res.end(tinyPng);
				return;
			}

			const chunks = [];
			for await (const chunk of req) chunks.push(chunk);
			const rawBody = chunks.length > 0 ? Buffer.concat(chunks) : undefined;

			const headers = new Headers();
			for (const [k, v] of Object.entries(req.headers)) {
				if (Array.isArray(v)) {
					for (const item of v) headers.append(k, item);
				} else if (v !== undefined) {
					headers.set(k, v);
				}
			}

			const webReq = new Request(url.toString(), {
				method: req.method,
				headers,
				body: req.method === 'GET' || req.method === 'HEAD' ? undefined : rawBody,
			});

			let webRes;
			if (hooks.intercept) {
				const intercepted = await hooks.intercept(webReq, url);
				if (intercepted) webRes = intercepted;
			}

			if (!webRes && (url.pathname === '/content' || url.pathname.startsWith('/content/'))) {
				const commentsRoute = parseCommentsRoute(url.pathname);
				if (commentsRoute.isCommentsPath) {
					webRes = applyViewerSecurityHeaders(
						await handleCommentsRequest(webReq, env, { route: commentsRoute })
					);
				} else {
					webRes = applyViewerSecurityHeaders(await handleContentRequest(webReq, env));
				}
			}

			if (!webRes) {
				webRes = new Response('Not Found', { status: 404 });
			}

			const outHeaders = {};
			const setCookies = typeof webRes.headers.getSetCookie === 'function' ? webRes.headers.getSetCookie() : [];
			for (const [k, v] of webRes.headers.entries()) {
				if (k.toLowerCase() === 'set-cookie') continue;
				outHeaders[k] = v;
			}
			if (setCookies.length > 0) {
				outHeaders['set-cookie'] = setCookies;
			}
			res.writeHead(webRes.status, outHeaders);
			if (req.method === 'HEAD') {
				res.end();
				return;
			}
			const buf = Buffer.from(await webRes.arrayBuffer());
			res.end(buf);
		} catch (err) {
			res.writeHead(500, { 'Content-Type': 'text/plain' });
			res.end(String(err));
		}
	});

	return server;
}

function seedDeck(sqlite, slug, { name = 'Sample Deck', username = null, password = null, commentsEnabled = 1 } = {}) {
	sqlite
		.prepare(
			'INSERT INTO presentations (slug, name, username, password, uploaded_at, comments_enabled) VALUES (?, ?, ?, ?, ?, ?)'
		)
		.run(slug, name, username, password, '2026-12-19T00:00:00.000Z', commentsEnabled);
}

async function runAuthMatrix(browserType, origin) {
	const results = {};
	const browser = await browserType.launch();
	try {
		// 1. Slashless root
		let ctx = await browser.newContext({
			httpCredentials: { username: 'alpha-viewer', password: 'Alpha-Cedar-Flint1!' },
		});
		let page = await ctx.newPage();
		let resp = await page.goto(`${origin}/content/deck-a`, { waitUntil: 'networkidle' });
		assert.equal(resp.status(), 200);
		assert.ok(page.url().endsWith('/content/deck-a/'));
		assert.equal(
			await page.evaluate(async () => (await fetch('/content/deck-a/__comments', { credentials: 'same-origin' })).status),
			200
		);
		results['1_slashless_root'] = 'PASS';
		await ctx.close();

		// 2. Slash root
		ctx = await browser.newContext({
			httpCredentials: { username: 'alpha-viewer', password: 'Alpha-Cedar-Flint1!' },
		});
		page = await ctx.newPage();
		resp = await page.goto(`${origin}/content/deck-a/`, { waitUntil: 'networkidle' });
		assert.equal(resp.status(), 200);
		assert.equal(
			await page.evaluate(async () => (await fetch('/content/deck-a/__comments', { credentials: 'same-origin' })).status),
			200
		);
		results['2_slash_root'] = 'PASS';
		await ctx.close();

		// 3. index.html
		ctx = await browser.newContext({
			httpCredentials: { username: 'alpha-viewer', password: 'Alpha-Cedar-Flint1!' },
		});
		page = await ctx.newPage();
		resp = await page.goto(`${origin}/content/deck-a/index.html`, { waitUntil: 'networkidle' });
		assert.equal(resp.status(), 200);
		assert.equal(
			await page.evaluate(async () => (await fetch('/content/deck-a/__comments', { credentials: 'same-origin' })).status),
			200
		);
		results['3_index_html'] = 'PASS';
		await ctx.close();

		// 4. Direct nested page (fresh context, no prior root visit)
		ctx = await browser.newContext({
			httpCredentials: { username: 'alpha-viewer', password: 'Alpha-Cedar-Flint1!' },
		});
		page = await ctx.newPage();
		resp = await page.goto(`${origin}/content/deck-a/pages/detail.html`, { waitUntil: 'networkidle' });
		assert.equal(resp.status(), 200);
		const nested = await page.evaluate(async () => {
			const getRes = await fetch('/content/deck-a/__comments', { credentials: 'same-origin' });
			const cid = crypto.randomUUID();
			const postRes = await fetch('/content/deck-a/__comments', {
				method: 'POST',
				credentials: 'same-origin',
				headers: { 'Content-Type': 'application/json', 'X-Reviewer-Key': 'nested-key' },
				body: JSON.stringify({
					id: cid,
					authorName: 'Nested Reviewer',
					body: 'Direct nested note',
					pagePath: 'pages/detail.html',
					slideIndex: 0,
					slideTitle: 'Deck A Nested',
					quote: null,
					posX: 0.4,
					posY: 0.4,
					fileEtag: null,
				}),
			});
			const patchRes = await fetch(`/content/deck-a/__comments/${cid}`, {
				method: 'PATCH',
				credentials: 'same-origin',
				headers: { 'Content-Type': 'application/json', 'X-Reviewer-Key': 'nested-key' },
				body: JSON.stringify({ body: 'Updated nested note' }),
			});
			const delRes = await fetch(`/content/deck-a/__comments/${cid}`, {
				method: 'DELETE',
				credentials: 'same-origin',
				headers: { 'X-Reviewer-Key': 'nested-key' },
			});
			return { get: getRes.status, post: postRes.status, patch: patchRes.status, del: delRes.status };
		});
		assert.deepEqual(nested, { get: 200, post: 201, patch: 200, del: 200 });
		results['4_direct_nested_page'] = 'PASS';
		await ctx.close();

		// 5. Two alternating protected decks (`deck-a` -> `deck-b` -> `deck-a`)
		ctx = await browser.newContext();
		page = await ctx.newPage();
		const rA401 = await ctx.request.get(`${origin}/content/deck-a/`);
		const rB401 = await ctx.request.get(`${origin}/content/deck-b/`);
		assert.equal(rA401.status(), 401);
		assert.equal(rA401.headers()['www-authenticate'], 'Basic realm="Presentation: deck-a"');
		assert.equal(rB401.status(), 401);
		assert.equal(rB401.headers()['www-authenticate'], 'Basic realm="Presentation: deck-b"');

		const authA = 'Basic ' + Buffer.from('alpha-viewer:Alpha-Cedar-Flint1!').toString('base64');
		const authB = 'Basic ' + Buffer.from('bravo-viewer:Bravo-Maple-Stone2!').toString('base64');

		await page.setExtraHTTPHeaders({ Authorization: authA });
		assert.equal((await page.goto(`${origin}/content/deck-a/`, { waitUntil: 'networkidle' })).status(), 200);
		await page.setExtraHTTPHeaders({});
		assert.equal(
			await page.evaluate(async () => (await fetch('/content/deck-a/__comments', { credentials: 'same-origin' })).status),
			200
		);

		await page.setExtraHTTPHeaders({ Authorization: authB });
		assert.equal((await page.goto(`${origin}/content/deck-b/`, { waitUntil: 'networkidle' })).status(), 200);
		await page.setExtraHTTPHeaders({});
		assert.equal(
			await page.evaluate(async () => (await fetch('/content/deck-b/__comments', { credentials: 'same-origin' })).status),
			200
		);

		await page.setExtraHTTPHeaders({ Authorization: authA });
		assert.equal((await page.goto(`${origin}/content/deck-a/pages/detail.html`, { waitUntil: 'networkidle' })).status(), 200);
		await page.setExtraHTTPHeaders({});
		assert.equal(
			await page.evaluate(async () => (await fetch('/content/deck-a/__comments', { credentials: 'same-origin' })).status),
			200
		);
		const paths = (await ctx.cookies())
			.filter((c) => c.name === 'am_comment_auth')
			.map((c) => c.path)
			.sort();
		assert.deepEqual(paths, ['/content/deck-a/', '/content/deck-b/']);
		results['5_alternating_two_decks'] = 'PASS';
		await ctx.close();

		// 6. Same-origin POST/PATCH/DELETE on protected root
		ctx = await browser.newContext({
			httpCredentials: { username: 'alpha-viewer', password: 'Alpha-Cedar-Flint1!' },
		});
		page = await ctx.newPage();
		assert.equal((await page.goto(`${origin}/content/deck-a/`, { waitUntil: 'networkidle' })).status(), 200);
		const mut = await page.evaluate(async () => {
			const cid = crypto.randomUUID();
			const post = await fetch('/content/deck-a/__comments', {
				method: 'POST',
				credentials: 'same-origin',
				headers: { 'Content-Type': 'application/json', 'X-Reviewer-Key': 'mut-key' },
				body: JSON.stringify({
					id: cid,
					authorName: 'Mut Tester',
					body: 'Note',
					pagePath: 'index.html',
					slideIndex: 0,
					slideTitle: 'Deck A',
					quote: null,
					posX: 0.5,
					posY: 0.5,
					fileEtag: null,
				}),
			});
			const resolve = await fetch(`/content/deck-a/__comments/${cid}`, {
				method: 'PATCH',
				credentials: 'same-origin',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ resolved: true, resolvedBy: 'Mut Tester' }),
			});
			const edit = await fetch(`/content/deck-a/__comments/${cid}`, {
				method: 'PATCH',
				credentials: 'same-origin',
				headers: { 'Content-Type': 'application/json', 'X-Reviewer-Key': 'mut-key' },
				body: JSON.stringify({ body: 'Edited' }),
			});
			const del = await fetch(`/content/deck-a/__comments/${cid}`, {
				method: 'DELETE',
				credentials: 'same-origin',
				headers: { 'X-Reviewer-Key': 'mut-key' },
			});
			return { post: post.status, resolve: resolve.status, edit: edit.status, del: del.status };
		});
		assert.deepEqual(mut, { post: 201, resolve: 200, edit: 200, del: 200 });
		results['6_same_origin_mutations'] = 'PASS';
		await ctx.close();
	} finally {
		await browser.close();
	}
	return results;
}

async function runCommentBarRegressionChecks(browser, origin, sqlite, r2Map) {
	const prefix = `r4-${browser.browserType().name()}-`;
	const insertPin = sqlite.prepare(
		`INSERT INTO comments (id, slug, comment_number, author_name, author_key_hash, body, page_path,
			slide_index, slide_title, pos_x, pos_y, file_etag, created_at)
		VALUES (?, ?, 1, 'Sam', ?, 'Note on slide', 'index.html', ?, ?, 0.5, 0.5, '"r4"', ?)`
	);
	function fixture(name, css, markup, script = '', pinTitle) {
		const slug = prefix + name;
		seedDeck(sqlite, slug);
		r2Map.set(`content/${slug}/index.html`, {
			body: `<!doctype html><html><head><style>${css}</style></head><body>
				${markup}${script ? `<script>${script}</script>` : ''}
			</body></html>`,
			httpEtag: '"r4"',
		});
		if (pinTitle) {
			insertPin.run(crypto.randomUUID(), slug, 'a'.repeat(64), pinTitle === 'Third' ? 2 : 1, pinTitle, Date.now());
			sqlite.prepare('UPDATE presentations SET comment_seq = 1 WHERE slug = ?').run(slug);
		}
		return `${origin}/content/${slug}/`;
	}

	const results = {};
	const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, hasTouch: true });
	context.setDefaultTimeout(10000);
	await context.addInitScript(() => { localStorage.setItem('am-comments:reviewer-name', 'Sam'); });
	const page = await context.newPage();
	const bar = page.locator('#am-comments-root');
	const action = (name, scope = bar) => scope.locator(`[data-am-action="${name}"]`);
	const card = (number) => bar.locator(`[data-am-comment-number="${number}"]`);
	const pin = (number) => bar.locator(`[data-am-pin-number="${number}"]`);
	const composer = bar.locator('[data-am-composer-textarea]');
	const editor = bar.locator('[data-am-edit-textarea]');
	const banner = bar.locator('.am-banner');
	const panel = () => action('toggle-panel').click();
	const isComments = (url) => url.includes('/__comments');
	const waitForList = () => page.waitForResponse((response) =>
		isComments(response.url()) && response.request().method() === 'GET'
	);
	const go = async (url) => {
		await page.goto(url);
		await action('toggle-comment-mode').waitFor({ state: 'visible' });
	};
	const compose = async (body, x = 200, y = 200) => {
		await action('toggle-comment-mode').click();
		await page.mouse.click(x, y);
		await composer.fill(body);
	};
	const post = async () => {
		const saved = page.waitForResponse((response) => isComments(response.url()) && response.request().method() === 'POST');
		await action('post-comment').click();
		const response = await saved;
		assert.equal(response.status(), 201);
		await composer.waitFor({ state: 'detached' });
		return (await response.json()).comment;
	};
	const focusIs = (locator) => locator.evaluate((el) => el.getRootNode().activeElement === el);
	const pageScroll = () => page.evaluate(() => [window.scrollX, window.scrollY]);
	const noOuterScroll = async (mode) => assert.deepEqual(await pageScroll(), [0, 0], mode);
	const finishSwipe = (gesture) => page.evaluate(({ swipe }) => {
		const target = document.querySelector('h1');
		const emit = (type, y, active) => {
			const touch = { identifier: 1, target, clientX: 300, clientY: y, pageX: 300, pageY: y };
			const event = new Event(type, { bubbles: true, cancelable: true });
			Object.defineProperties(event, {
				touches: { value: active ? [touch] : [] },
				changedTouches: { value: [touch] },
			});
			target.dispatchEvent(event);
			return event.defaultPrevented;
		};
		const verdicts = [emit('touchstart', 250, true)];
		if (swipe) verdicts.push(emit('touchmove', 100, true));
		verdicts.push(emit('touchend', swipe ? 100 : 250, false));
		return { verdicts, received: window.deckTouches };
	}, { swipe: gesture === 'swipe' });

	try {
		for (const [name, bodyStyle, drawer, width] of [
			['margin', '', '', 1280],
			['drawer', 'body { overflow: hidden; }', '<aside style="position:absolute;top:4500px;left:2500px">Drawer</aside>', 1280],
			['narrow', 'body { margin:0; }', '', 1920],
			['small-boxes', 'body { margin:0; }', '', 1280],
		]) {
			const hasMain = name !== 'small-boxes';
			await page.setViewportSize({ width, height: 800 });
			await go(fixture(name, `${bodyStyle}
				main { height:100vh; max-width:900px; overflow:auto; }
				.content { height:3200px; }
				pre, table { display:block; height:150px; overflow:auto; margin:0; }
				td, .small-content { height:4000px; }
			`, hasMain
				? `<main><div class="content"><h1>Report</h1></div></main>${drawer}`
				: '<h1>Report</h1><pre><span class="small-content" style="display:block">Code</span></pre><table><tr><td>Table</td></tr></table>'));
			if (hasMain) await page.locator('main').evaluate((main) => { main.scrollTop = 900; });
			const pointY = hasMain ? 200 : 110;
			await compose('Report note', 200, pointY);
			const expected = await page.evaluate(({ hasMain, pointY }) => {
				const main = document.querySelector('main');
				return hasMain ? (pointY - main.getBoundingClientRect().top + main.scrollTop) / main.scrollHeight : pointY / innerHeight;
			}, { hasMain, pointY });
			const note = await post();
			assert.ok(Math.abs(note.posY - expected) < 0.002, `${name}: expected ${expected}, got ${note.posY}`);
			await pin(1).waitFor({ state: 'visible' });
			if (hasMain) {
				await page.locator('main').evaluate((main) => { main.scrollTop += 80; });
				await page.waitForFunction((y) =>
					parseFloat(document.querySelector('#am-comments-root').shadowRoot.querySelector('[data-am-pin-number="1"]').style.top) < y - 70,
				pointY);
				await page.locator('main').evaluate((main) => { main.scrollTop = 0; });
				await panel();
				await card(1).click();
				await page.waitForFunction(() => document.querySelector('main').scrollTop > 250);
				await pin(1).waitFor({ state: 'visible' });
			}
		}
		results.page_scroller_layouts = 'PASS';

		for (const mode of ['fade', 'tabs', 'late-css', 'details']) {
			const report = '<main id="report"><div class="report-content"><h1>Report</h1></div></main>';
			const markup = mode === 'details'
				? `<details><summary>Open report</summary>${report}</details>`
				: mode === 'tabs' ? '<main id="old-tab"><div style="height:1600px">First tab</div></main>' + report : report;
			const css = `body{margin:0;overflow:hidden} h1{margin:0}
				main{width:900px;height:100vh;overflow:auto}
				.report-content{height:2400px}
				${{
					fade: '#report{opacity:0;transition:opacity 120ms} #report.revealed{opacity:1}',
					tabs: '#report{display:none} #report.revealed{display:block} #old-tab[hidden]{display:none}',
					'late-css': '#report{overflow:hidden}',
					details: '',
				}[mode]}`;
			await go(fixture(`live-${mode}`, css, markup));
			if (mode === 'tabs') await page.locator('#old-tab').evaluate((tab) => { tab.scrollTop = 400; });
			await compose('Existing pin', 160, 400);
			const existing = await post();
			assert.equal(existing.posY, 0.5, mode);
			await pin(1).waitFor({ state: 'visible' });

			if (mode === 'late-css') {
				const asset = '**/r4-*/late-layout.css';
				await page.route(asset, (route) => route.fulfill({
					contentType: 'text/css', body: '#report{overflow:auto}',
				}));
				await page.evaluate(async () => {
					const link = document.createElement('link');
					link.rel = 'stylesheet';
					link.href = 'late-layout.css';
					await new Promise((resolve, reject) => {
						link.onload = resolve;
						link.onerror = reject;
						document.head.appendChild(link);
					});
					document.querySelector('#report').scrollTop = 600;
				});
				await page.unroute(asset);
			} else if (mode === 'tabs') {
				await action('toggle-comment-mode').click();
				await page.evaluate(() => {
					document.querySelector('#old-tab').hidden = true;
					const report = document.querySelector('#report');
					report.classList.add('revealed');
					report.scrollTop = 600;
					// Open in the same task as the switch, before the observer or next frame.
					report.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 160, clientY: 200 }));
				});
				await composer.fill('Pin on new tab');
				assert.equal((await post()).posY, 800 / 2400);
			} else {
				await page.evaluate((layout) => {
					if (layout === 'details') document.querySelector('details').open = true;
					else document.querySelector('#report').classList.add('revealed');
					document.querySelector('#report').scrollTop = 600;
				}, mode);
			}

			const expectedPinY = await page.locator('#report').evaluate((report) =>
				report.getBoundingClientRect().top + report.scrollHeight * 0.5 - report.scrollTop
			);
			await page.waitForFunction((y) => {
				const pin = document.querySelector('#am-comments-root').shadowRoot.querySelector('[data-am-pin-number="1"]');
				return Math.abs(parseFloat(pin.style.top) - y) < 1;
			}, expectedPinY);
			if (mode !== 'tabs') {
				await compose('Pin after layout change', 160, 200);
				const expected = await page.locator('#report').evaluate((report) =>
					(200 - report.getBoundingClientRect().top + report.scrollTop) / report.scrollHeight
				);
				assert.ok(Math.abs((await post()).posY - expected) < 0.001, mode);
			}
		}
		results.live_scroller_layout_changes = 'PASS';

		for (const mode of ['sidebar', 'offscreen-drawer', 'log']) {
			const ordinaryPage = mode === 'log';
			await go(fixture(mode, `body{margin:0;${ordinaryPage ? '' : 'overflow:hidden'}} h1{margin:0}
				main{width:900px;${ordinaryPage ? 'height:2400px' : 'height:800px;overflow:auto'}}
				.content{height:2400px}
				aside{position:absolute;top:0;left:${mode === 'offscreen-drawer' ? '1500px' : '900px'};
					width:260px;height:${ordinaryPage ? 480 : 800}px;overflow:auto}
				aside div{height:7000px}`,
			'<main><div class="content"><h1>Report</h1></div></main><aside><div>Long sidebar</div></aside>'));
			await page.evaluate((windowScroll) => {
				if (windowScroll) window.scrollTo(0, 600);
				else document.querySelector('main').scrollTop = 600;
			}, ordinaryPage);
			await compose('Pin inside the report', 200, 200);
			const { posY } = await post();
			assert.ok(Math.abs(posY - 800 / 2400) < 0.002, `${mode}: saved ${posY}`);
		}
		results.visible_scroller_preference = 'PASS';

		for (const hasFullMain of [false, true]) {
			const name = hasFullMain ? 'header-footer' : 'short-sidebar';
			const main = '<main><div><h1>Report</h1></div></main>';
			await go(fixture(name, `body{margin:0} h1{margin:0}
				${hasFullMain
					? 'header{height:60px} footer{height:180px} main{width:900px;height:100vh;overflow:auto} main div{height:3200px}'
					: 'main{height:880px;margin-left:270px} aside{position:absolute;top:0;left:0;width:260px;height:100vh;overflow:auto} aside div{height:5000px}'}
			`, hasFullMain
				? `<header>Header</header>${main}<footer>Footer</footer>`
				: `<aside><div>Contents</div></aside>${main}`
			));
			if (hasFullMain) await page.locator('main').evaluate((main) => { main.scrollTop = 600; });
			await compose('Pin on report', 500, 200);
			const note = await post();
			assert.ok(Math.abs(note.posX - (hasFullMain ? 500 / 900 : 500 / 1280)) < 0.002, name);
			assert.ok(Math.abs(note.posY - (hasFullMain ? 740 / 3200 : 200 / 880)) < 0.002, name);
		}
		results.short_sidebar_and_full_height_main = 'PASS';

		await page.setViewportSize({ width: 1280, height: 800 });
		const slides = ['First', 'Second', 'Third'].map((title, index) =>
			`<section class="slide" data-index="${index}"><h1>${title}</h1></section>`
		).join('');
		for (const mode of ['body-x', 'body-y', 'html-x', 'negative-x']) {
			const vertical = mode === 'body-y';
			const placed = mode === 'negative-x';
			const css = `body{ margin:0; ${mode.startsWith('body') ? 'overflow:hidden' : ''} }
				${mode === 'html-x' ? 'html{overflow-x:clip}' : ''}
				#track { ${vertical ? '' : 'display:flex'}; }
				.slide { flex:0 0 100vw; width:100vw; height:100vh; }
				${placed ? '.slide{position:absolute;inset:0}.slide:nth-child(2){transform:translateX(-100vw)}.slide:nth-child(3){transform:translateX(100vw)}' : ''}
				h1 { margin:0; padding:25px; }`;
			const markup = placed ? slides : `<div id="track">${slides}</div>`;
			const script = `document.addEventListener('keydown', (event) => {
				if (event.key !== 'ArrowRight') return;
				event.preventDefault();
				${placed ? `document.querySelector('.slide').style.transform='translateX(-100vw)';
					document.querySelectorAll('.slide')[1].style.transform='translateX(0)';`
					: `document.querySelector('#track').style.transform='${vertical ? 'translateY(-100vh)' : 'translateX(-100vw)'}';`}
			});`;
			await go(fixture(mode, css, markup, script, 'Second'));
			await panel();
			await card(1).click();
			assert.match(await card(1).innerText(), /On Slide 2 — switch to that slide/);
			await noOuterScroll(mode);
			await page.keyboard.press('ArrowRight');
			await pin(1).waitFor({ state: 'visible' });
			await noOuterScroll(mode);
			assert.equal(await page.evaluate(() => document.elementFromPoint(100, 100).closest('.slide').querySelector('h1').textContent), 'Second');
		}
		results.transform_decks = 'PASS';

		for (const [name, translate, slideIndex, visibleWidth] of [
			['fractional', '-33.333%', 0, 0.0128],
			['peek', '-40px', 1, 40],
		]) {
			const slug = `sliver-${name}`;
			const address = fixture(slug, `body{margin:0;overflow:hidden}
				#track{display:flex;width:300vw;transform:translateX(${translate})}
				.slide{flex:0 0 100vw;height:100vh} h1{margin:0}
			`, `<div id="track">${slides}</div>`, '', slideIndex === 0 ? 'First' : 'Second');
			sqlite.prepare('UPDATE comments SET slide_index = ? WHERE slug = ?').run(slideIndex, prefix + slug);
			await go(address);
			const shown = await page.locator('.slide').nth(slideIndex).evaluate((node) => {
				const bounds = node.getBoundingClientRect();
				return Math.min(innerWidth, bounds.right) - Math.max(0, bounds.left);
			});
			assert.ok(shown > 0 && Math.abs(shown - visibleWidth) < 0.05, name);
			await panel();
			await card(1).click();
			assert.match(await card(1).innerText(), new RegExp(`On Slide ${slideIndex + 1} — switch to that slide`));
			await noOuterScroll(name);
		}
		results.slide_sliver_hint = 'PASS';

		for (const inner of [false, true]) {
			const css = `body{margin:0}
				main{position:relative;width:3800px;height:2500px}
				${inner ? 'body{overflow:hidden} #scroll{width:95vw;height:95vh;overflow:auto}' : ''}
				.slide{position:absolute;width:400px;height:400px}
				.slide:nth-child(3){left:2000px;top:1600px}`;
			await go(fixture(inner ? 'xy-inner' : 'xy-window', css, `<div id="scroll"><main>${slides}</main></div>`,
				`const scroller = ${inner ? 'document.querySelector("#scroll")' : 'window'};
				const scroll = scroller.scrollTo.bind(scroller);
				window.calls = [];
				scroller.scrollTo = (options) => { window.calls.push(options); scroll(options); };`, 'Third'));
			await panel();
			await card(1).click();
			await pin(1).waitFor({ state: 'visible' });
			const calls = await page.evaluate(() => window.calls);
			assert.equal(calls.length, 1);
			assert.equal(calls[0].behavior, 'smooth');
			assert.ok(calls[0].left > 1500 && calls[0].top > 1300);
		}
		results.combined_axis_scroll = 'PASS';

		for (const mode of ['wide-slide', 'whole-page', 'nested', 'body', 'toolbar', 'interrupt']) {
			const inner = mode === 'nested';
			const bodyScrolls = mode === 'body';
			const lowPin = mode === 'toolbar';
			const interrupted = mode === 'interrupt';
			const plain = mode === 'whole-page';
			const css = `html{overflow-x:hidden} body{margin:0;overflow-x:hidden}
				${bodyScrolls ? 'body{margin-top:900px;height:800px;overflow-y:auto}' : ''}
				${plain ? 'main{width:1440px;height:3800px}' : ''}
				${inner ? '#box{position:absolute;top:1100px;width:100vw;height:650px;overflow:auto}' : ''}
				.slides{position:relative;height:3800px}
				.slide{position:absolute;left:0;top:0;width:1440px;height:800px}
				.slide:nth-child(2){top:800px}
				.slide:nth-child(3){top:${lowPin ? 0 : bodyScrolls ? 2150 : 1500}px}
				h1{margin:0}`;
			const address = fixture(`navigation-${mode}`, css,
				plain ? '<main><h1>Wide report</h1></main>'
					: `<div id="box"><div class="slides">${slides}</div></div>`, '', plain ? undefined : 'Third');
			if (plain) {
				await go(address);
				await page.evaluate(() => window.scrollTo(0, 1700));
				await compose('Pin near a clipped edge', 1150, 190);
				await post();
				await page.setViewportSize({ width: 960, height: 800 });
				await page.evaluate(() => window.scrollTo(0, 0));
			} else {
				const slug = prefix + `navigation-${mode}`;
				sqlite.prepare('UPDATE comments SET pos_x = ?, pos_y = ? WHERE slug = ?')
					.run(interrupted || lowPin ? 0.5 : 0.95, lowPin ? 0.97 : 0.5, slug);
				if (interrupted) {
					sqlite.prepare(
						`INSERT INTO comments (id, slug, comment_number, author_name, author_key_hash, body,
							page_path, slide_index, slide_title, pos_x, pos_y, file_etag, created_at)
						VALUES (?, ?, 2, 'Sam', ?, 'First slide note', 'index.html', 0, 'First', 0.45, 0.3, '"r4"', ?)`
					).run(crypto.randomUUID(), slug, 'a'.repeat(64), Date.now());
				}
				await go(address);
			}
			await panel();
			if (interrupted) {
				await card(2).waitFor({ state: 'visible' });
				await bar.evaluate((host) => {
					window.scrollCalls = [];
					const scroll = window.scrollTo.bind(window);
					window.scrollTo = (options) => { window.scrollCalls.push(options); scroll(options); };
					host.shadowRoot.querySelector('[data-am-comment-number="1"]').click();
					host.shadowRoot.querySelector('[data-am-comment-number="2"]').click();
				});
				const calls = await page.evaluate(() => window.scrollCalls);
				assert.equal(calls.length, 2);
				assert.equal(calls[0].behavior, 'smooth');
				assert.equal(calls[1].behavior, 'auto');
				assert.equal(calls[1].top, 0);
				await noOuterScroll(mode);
			} else {
				await card(1).click();
				await page.waitForFunction((min) => window.scrollY > min, lowPin ? 90 : 600);
				assert.doesNotMatch(await card(1).innerText(), /switch to that slide/, mode);
				assert.equal((await pageScroll())[0], 0, mode);
				if (inner || bodyScrolls) {
					await page.waitForFunction((selector) => document.querySelector(selector).scrollTop > 1000,
						inner ? '#box' : 'body');
				}
				if (lowPin) {
					await page.waitForFunction(() => {
						const root = document.querySelector('#am-comments-root').shadowRoot;
						return parseFloat(root.querySelector('[data-am-pin-number="1"]').style.top) <
							root.querySelector('.am-toolbar').getBoundingClientRect().top;
					});
				}
			}
			await page.setViewportSize({ width: 1280, height: 800 });
		}
		results.partial_pin_and_layered_scroll = 'PASS';

		for (const useList of [false, true]) {
			await go(fixture(
				useList ? 'list-slides' : 'dot-controls',
				'body{margin:0}.actual{width:100vw;height:100vh}h1{margin:0}',
				useList
					? '<ol><li class="actual" hidden data-slide="0"><blockquote>First</blockquote></li><li class="actual" data-slide="1"><h1>Second</h1></li></ol>'
					: '<main><section class="actual" hidden><h1>First</h1></section><section class="actual"><h1>Second</h1></section></main><div data-slide="0"><span>1</span></div><div data-slide="1"><i></i></div>',
			));
			await compose('On the second slide');
			const note = await post();
			assert.equal(note.slideIndex, 1);
			assert.equal(note.slideTitle, 'Second');
		}
		results.data_slide_detection = 'PASS';

		for (const mode of ['background', 'video', 'iframe', 'image', 'canvas', 'short-text', 'long-text', 'outline']) {
			const media = {
				video: '<video></video>',
				iframe: '<iframe title="Sample"></iframe>',
				image: '<img alt="">',
				canvas: '<canvas></canvas>',
				'long-text': 'A longer slide caption without block content',
				'short-text': 'Next',
			}[mode] || '';
			const markup = mode === 'outline'
				? '<main><section hidden><h1>First</h1></section><section><h1>Second</h1></section></main><ol><li data-slide="0">A lengthy table of contents label</li></ol><span data-slide="0"><svg width="24" height="24"></svg></span><div data-slide="1"><img alt=""></div>'
				: `<div data-slide="0" hidden>${media}</div><div data-slide="1">${media}</div>`;
			await go(fixture(`content-${mode}`, `body{margin:0}
				[data-slide]{width:360px;height:300px}
				iframe{width:100px;height:60px}
				${mode === 'background' ? '[data-slide]{background-image:linear-gradient(white, blue)}' : ''}
				${mode === 'short-text' ? '[data-slide]{width:100vw;height:100vh}' : ''}
				section{height:800px} h1{margin:0}`, markup));
			await compose('Slide note');
			assert.equal((await post()).slideIndex, 1, mode);
		}
		results.media_slides_and_section_priority = 'PASS';

		const interaction = fixture('interaction', 'body{margin:0}', '<h1>Review draft</h1>',
			`window.deckTouches = [];
			for (const type of ['touchstart', 'touchmove', 'touchend']) {
				document.body.addEventListener(type, () => window.deckTouches.push(type));
			}
			window.deckKeys = [];
			document.addEventListener('keydown', (event) => window.deckKeys.push(event.key));`);
		await page.clock.install();
		await go(interaction);
		await panel();
		const name = bar.locator('[data-am-name-input]');
		await action('edit-name').click();
		await name.fill('Sam before');
		let refresh = waitForList();
		await page.clock.fastForward(30000);
		await refresh;
		await page.keyboard.type(' after');
		assert.equal(await name.inputValue(), 'Sam before after');
		await action('save-name').click();
		await compose('Before');
		refresh = waitForList();
		await page.clock.fastForward(30000);
		await refresh;
		await page.keyboard.type(' after');
		assert.equal(await composer.inputValue(), 'Before after');
		await page.keyboard.press('Escape');
		await composer.waitFor({ state: 'detached' });
		assert.equal(await bar.evaluate((host) => host.shadowRoot.activeElement), null);
		await page.keyboard.press(' ');
		assert.ok(await page.evaluate(() => window.deckKeys.includes(' ')));
		results.empty_poll_focus_and_escape = 'PASS';

		// Escape closes the composer; the bar stays in Comment mode until Browse is selected.
		assert.deepEqual(await finishSwipe('swipe'), { verdicts: [false, false, false], received: [] });
		assert.equal(await composer.count(), 0);
		assert.deepEqual(await finishSwipe('tap'), { verdicts: [false, true], received: [] });
		await composer.waitFor({ state: 'visible' });
		await composer.fill('First note');
		await post();
		await page.clock.fastForward(500);
		await compose('Second note', 330, 200);
		await post();
		results.touch_swipe_containment = 'PASS';

		const commentRoutes = /\/r4-[^/]+\/__comments(?:\/|$)/;
		const saveGates = new Map(['Saving one', 'Saving two', 'Posting later'].map((body) => [
			body, Promise.withResolvers(),
		]));
		await page.route(commentRoutes, async (route) => {
			const gate = saveGates.get(route.request().postDataJSON()?.body);
			if (gate) await gate.promise;
			await route.continue();
		});
		for (const [number, body] of [[1, 'Saving one'], [2, 'Saving two']]) {
			await action('edit', card(number)).click();
			await editor.fill(body);
			const saveButton = action('save-edit');
			await saveButton.focus();
			const request = page.waitForRequest((req) => req.method() === 'PATCH' && req.postDataJSON()?.body === body);
			await page.keyboard.press('Enter');
			await request;
			assert.equal(await saveButton.getAttribute('aria-disabled'), 'true');
			assert.equal(await focusIs(saveButton), true);
			assert.equal(await editor.evaluate((node) => node.readOnly), true);
			await page.keyboard.press('Escape');
		}
		await action('edit', card(1)).click();
		assert.equal(await editor.evaluate((node) => node.readOnly), true);
		await page.keyboard.type('Ignored while saving');
		assert.equal(await editor.inputValue(), 'Saving one');
		saveGates.get('Saving one').resolve();
		await page.waitForFunction(() => !document.querySelector('#am-comments-root').shadowRoot.querySelector('[data-am-edit-textarea]').readOnly);
		assert.equal(await focusIs(editor), true);
		await editor.fill('Replacement draft');
		refresh = waitForList();
		saveGates.get('Saving two').resolve();
		await refresh;
		assert.equal(await editor.inputValue(), 'Replacement draft');
		await action('cancel-edit').click();
		results.overlapping_edits_and_save_focus = 'PASS';

		await compose('Posting later', 450, 200);
		const postRequest = page.waitForRequest((req) => req.method() === 'POST' && req.postDataJSON()?.body === 'Posting later');
		await action('post-comment').click();
		await postRequest;
		await action('edit', card(2)).click();
		await editor.fill('Typing edit');
		saveGates.get('Posting later').resolve();
		await composer.waitFor({ state: 'detached' });
		await page.keyboard.type(' after post');
		assert.equal(await editor.inputValue(), 'Typing edit after post');
		await action('cancel-edit').click();
		await page.unroute(commentRoutes);
		results.post_preserves_edit_focus = 'PASS';

		const resolveGate = Promise.withResolvers();
		await page.route('**/r4-*/__comments/*', async (route) => {
			if (route.request().method() === 'PATCH') await resolveGate.promise;
			await route.continue();
		});
		await action('edit', card(2)).click();
		const resolveBtn = action('resolve', card(1));
		await resolveBtn.focus();
		const previousButton = await resolveBtn.elementHandle();
		refresh = waitForList();
		await page.clock.fastForward(30000);
		await refresh;
		await page.waitForFunction((button) => !button.isConnected, previousButton);
		assert.equal(await focusIs(resolveBtn), true);
		const resolveRequest = page.waitForRequest((req) => req.method() === 'PATCH' && isComments(req.url()));
		await resolveBtn.click();
		await resolveRequest;
		await page.mouse.click(100, 100);
		resolveGate.resolve();
		await action('reopen', card(1)).waitFor({ state: 'visible' });
		await page.keyboard.press(' ');
		assert.equal(await bar.evaluate((host) => host.shadowRoot.activeElement), null);
		assert.equal(await page.evaluate(() => window.deckKeys.at(-1)), ' ');
		await action('cancel-edit').click();
		await page.unroute('**/r4-*/__comments/*');
		results.resolve_respects_new_focus = 'PASS';

		// Constrain the scroll region so the third card's confirmation opens below its edge.
		await bar.locator('.am-panel-body').evaluate((body) => { body.style.maxHeight = '190px'; });
		await action('delete', card(3)).click();
		const confirm = action('confirm-delete', card(3));
		assert.equal(await focusIs(confirm), true);
		assert.equal(await confirm.evaluate((button) => {
			const pane = button.closest('.am-panel-body').getBoundingClientRect();
			const row = button.closest('.am-delete-confirm').getBoundingClientRect();
			return row.bottom <= pane.bottom + 1 && row.top >= pane.top - 1;
		}), true, 'Delete confirmation should scroll into view');

		// Reject each mutation, then update the database as though its response had been lost.
		await page.route('**/r4-*/__comments/*', (route) => route.fulfill({ status: 500, json: { error: 'sample failure' } }));
		await confirm.click();
		await banner.waitFor({ state: 'visible' });
		refresh = waitForList();
		await page.clock.fastForward(30000);
		await refresh;
		assert.match(await banner.innerText(), /temporarily unavailable/);
		sqlite.prepare('DELETE FROM comments WHERE slug = ? AND comment_number = 3').run(prefix + 'interaction');
		refresh = waitForList();
		await page.clock.fastForward(30000);
		await refresh;
		await banner.waitFor({ state: 'detached' });
		await action('resolve', card(2)).click();
		await banner.waitFor({ state: 'visible' });
		refresh = waitForList();
		await page.clock.fastForward(30000);
		await refresh;
		assert.match(await banner.innerText(), /temporarily unavailable/);
		sqlite.prepare('UPDATE comments SET resolved_at = ? WHERE slug = ? AND comment_number = 2').run(Date.now(), prefix + 'interaction');
		refresh = waitForList();
		await page.clock.fastForward(30000);
		await refresh;
		await banner.waitFor({ state: 'detached' });
		await action('reopen', card(2)).waitFor({ state: 'visible' });
		results.delete_visibility_and_mutation_banners = 'PASS';
		await page.unroute('**/r4-*/__comments/*');

		const rejectSave = Promise.withResolvers();
		const requests = '**/r4-*/__comments/*';
		let rejectNext = true;
		await page.route(requests, async (route) => {
			if (route.request().method() === 'PATCH' && rejectNext) {
				rejectNext = false;
				await rejectSave.promise;
				await route.fulfill({ status: 503 });
			} else await route.continue();
		});
		await action('edit', card(1)).click();
		await editor.fill('Keep this pending text');
		const failedRequest = page.waitForRequest((req) => req.method() === 'PATCH' && isComments(req.url()));
		await action('save-edit').click();
		await failedRequest;
		assert.equal(await focusIs(action('save-edit')), true, 'Mouse activation keeps Save focused in WebKit');
		const keysBefore = await page.evaluate(() => window.deckKeys.length);
		await page.keyboard.press(' ');
		assert.equal(await page.evaluate(() => window.deckKeys.length), keysBefore);
		await page.keyboard.press('Escape');
		await action('edit', card(1)).click();
		assert.equal(await editor.inputValue(), 'Keep this pending text');
		assert.equal(await editor.evaluate((node) => node.readOnly), true);
		rejectSave.resolve();
		const editError = bar.locator('[data-am-edit-error]');
		await editError.waitFor({ state: 'visible' });
		assert.match(await editError.innerText(), /temporarily unavailable/);
		assert.equal(await editor.inputValue(), 'Keep this pending text');
		assert.equal(await editor.evaluate((node) => node.readOnly), false);
		await action('save-edit').click();
		await editor.waitFor({ state: 'detached' });
		assert.equal(await focusIs(action('edit', card(1))), true);
		assert.match(await card(1).innerText(), /Keep this pending text/);
		await page.unroute(requests);
		results.reopened_edit_failure_and_save_focus = 'PASS';

		const deleteGate = Promise.withResolvers();
		await page.route(requests, async (route) => {
			if (route.request().method() === 'DELETE') await deleteGate.promise;
			await route.continue();
		});
		await action('reopen', card(1)).focus();
		await page.keyboard.press('Enter');
		await action('resolve', card(1)).waitFor({ state: 'visible' });
		assert.equal(await focusIs(action('resolve', card(1))), true);
		await action('delete', card(2)).click();
		const request = page.waitForRequest((req) => req.method() === 'DELETE' && isComments(req.url()));
		await action('confirm-delete', card(2)).click();
		await request;
		await page.mouse.click(100, 100);
		deleteGate.resolve();
		await card(2).waitFor({ state: 'detached' });
		await page.keyboard.press(' ');
		assert.equal(await bar.evaluate((host) => host.shadowRoot.activeElement), null);
		assert.equal(await page.evaluate(() => window.deckKeys.at(-1)), ' ');
		await page.unroute(requests);
		results.resolve_and_delete_focus = 'PASS';

		// A collaborator removes the target after Resolve reports a failure. Unrelated
		// saves must keep the notice until polling sees that target disappear.
		await compose('Other note', 650, 200);
		const other = await post();
		await page.route(requests, (route) => {
			const payload = route.request().postDataJSON();
			return payload?.resolved === true
				? route.fulfill({ status: 404, json: { error: 'Already removed' } })
				: route.continue();
		});
		await action('resolve', card(1)).click();
		await banner.waitFor({ state: 'visible' });
		assert.match(await banner.innerText(), /already removed/i);
		await action('edit', card(other.commentNumber)).click();
		await editor.fill('Updated other note');
		await action('save-edit').click();
		await editor.waitFor({ state: 'detached' });
		assert.match(await banner.innerText(), /already removed/i);
		sqlite.prepare('DELETE FROM comments WHERE slug = ? AND comment_number = 1').run(prefix + 'interaction');
		refresh = waitForList();
		await page.clock.fastForward(30000);
		await refresh;
		await banner.waitFor({ state: 'detached' });
		await page.unroute(requests);
		results.removed_target_banner = 'PASS';

		const failAfterEscape = Promise.withResolvers();
		await page.route(requests, async (route) => {
			await failAfterEscape.promise;
			await route.fulfill({ status: 503 });
		});
		await action('edit', card(other.commentNumber)).click();
		await editor.fill('Recover this draft');
		const lateSave = page.waitForRequest((req) => req.method() === 'PATCH' && isComments(req.url()));
		await action('save-edit').click();
		await lateSave;
		await page.keyboard.press('Escape');
		await editor.waitFor({ state: 'detached' });
		failAfterEscape.resolve();
		await banner.waitFor({ state: 'visible' });
		assert.match(await banner.innerText(), /Open Edit to recover your draft/);
		await action('edit', card(other.commentNumber)).click();
		assert.equal(await editor.inputValue(), 'Recover this draft');
		await action('cancel-edit').click();
		await banner.waitFor({ state: 'detached' });
		await action('edit', card(other.commentNumber)).click();
		assert.equal(await editor.inputValue(), 'Updated other note');
		await page.unroute(requests);
		results.failed_edit_after_escape = 'PASS';

	} finally {
		await context.close();
	}
	return results;
}

async function runCommentBarBrowserChecks(browserType, origin, sqlite, r2Map, serverHooks) {
	const results = {};
	const shotDir = process.env.SCREENSHOT_DIR || '';
	const browser = await browserType.launch();

	try {
		// 1. Typing + Space across background refresh, unsaved name preserved, panel scroll preserved, charset="utf-8", keyboard focus retained
		{
			const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
			const page = await ctx.newPage();
			await page.goto(`${origin}/content/h1-deck/`, { waitUntil: 'networkidle' });
			await page.locator('#am-comments-root >> .am-toolbar').waitFor({ state: 'visible' });

			// Injected script tag includes charset="utf-8"
			assert.equal(
				await page.evaluate(() => document.querySelector('script[data-am-comments-slug]')?.getAttribute('charset')),
				'utf-8'
			);

			// Unsaved name survives focus refresh
			await page.locator('#am-comments-root >> [data-am-action="toggle-comment-mode"]').click();
			const nameInput = page.locator('#am-comments-root >> [data-am-name-input]');
			await nameInput.fill('May');
			await page.evaluate(() => window.dispatchEvent(new Event('focus')));
			await page.waitForTimeout(200);
			assert.equal(await nameInput.inputValue(), 'May');
			await nameInput.fill('Maya Chen');
			await page.locator('#am-comments-root >> [data-am-action="save-name"]').click();

			// Typing + Space across refresh keeps focus in textarea and never advances deck
			await page.locator('#h1-s1-text').click();
			const ta = page.locator('#am-comments-root >> [data-am-composer-textarea]');
			await ta.type('hello ');
			await page.evaluate(() => window.dispatchEvent(new Event('focus')));
			await page.waitForTimeout(200);
			await page.keyboard.type('a b c');
			assert.equal(await ta.inputValue(), 'hello a b c');
			assert.equal(await page.evaluate(() => window.__slideAdvanceCount), 0);

			// Cancel composer, open panel, test panel scrollTop preservation across refresh
			await page.locator('#am-comments-root >> [data-am-action="cancel-composer"]').click();
			await page.locator('#am-comments-root >> [data-am-action="toggle-panel"]').click();
			await page.evaluate(() => {
				const body = document.getElementById('am-comments-root').shadowRoot.querySelector('.am-panel-body');
				body.scrollTop = 420;
			});
			const beforeScroll = await page.evaluate(
				() => document.getElementById('am-comments-root').shadowRoot.querySelector('.am-panel-body').scrollTop
			);
			assert.ok(beforeScroll > 200, `Expected scrollable panel, got ${beforeScroll}`);
			await page.evaluate(() => window.dispatchEvent(new Event('focus')));
			await page.waitForTimeout(200);
			const afterScroll = await page.evaluate(
				() => document.getElementById('am-comments-root').shadowRoot.querySelector('.am-panel-body').scrollTop
			);
			assert.equal(afterScroll, beforeScroll);

			// Pressing Enter on toolbar Comments button preserves focus inside Shadow DOM (never drops to BODY)
			await page.locator('#am-comments-root >> [data-am-action="close-panel"]').click();
			const toggleBtn = page.locator('#am-comments-root >> [data-am-action="toggle-panel"]');
			await toggleBtn.focus();
			await page.keyboard.press('Enter');
			const activeTag = await page.evaluate(() => ({
				docActive: document.activeElement?.id,
				shadowActive: document.getElementById('am-comments-root').shadowRoot.activeElement?.getAttribute('data-am-action'),
			}));
			assert.equal(activeTag.docActive, 'am-comments-root');
			assert.equal(activeTag.shadowActive, 'toggle-panel');
			// Next Space activates button inside shadow, does NOT bubble to deck
			await page.keyboard.press('Space');
			assert.equal(await page.evaluate(() => window.__slideAdvanceCount), 0);
			await ctx.close();
			results.background_refresh_and_viewport = 'PASS';
		}

		// 2. Animated fading slide transition + late-loading image + ResizeObserver
		{
			const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
			const page = await ctx.newPage();
			await page.goto(`${origin}/content/anim-deck/`, { waitUntil: 'domcontentloaded' });
			await page.locator('#am-comments-root >> [data-am-pin-number="1"]').waitFor({ state: 'visible' });
			assert.equal(await page.locator('#am-comments-root >> [data-am-pin-number="2"]:visible').count(), 0);

			// Trigger 400ms CSS fade transition to slide 2
			await page.click('#go-slide-2');
			await page.waitForTimeout(800);
			assert.equal(await page.locator('#am-comments-root >> [data-am-pin-number="1"]:visible').count(), 0);
			await page.locator('#am-comments-root >> [data-am-pin-number="2"]').waitFor({ state: 'visible' });

			// Inject late-loading image (300px tall) above slide 2 content -> pin #2 must shift down
			const topBefore = await page.evaluate(() =>
				parseFloat(document.getElementById('am-comments-root').shadowRoot.querySelector('[data-am-pin-number="2"]').style.top)
			);
			await page.evaluate(() => {
				const img = document.createElement('img');
				img.src = '/delayed-banner.png';
				img.style.display = 'block';
				img.style.width = '400px';
				img.style.height = '300px';
				document.getElementById('anim-top-spacer').appendChild(img);
			});
			await page.waitForTimeout(500);
			const topAfter = await page.evaluate(() =>
				parseFloat(document.getElementById('am-comments-root').shadowRoot.querySelector('[data-am-pin-number="2"]').style.top)
			);
			assert.ok(topAfter - topBefore >= 250, `Expected pin to shift ~300px, moved ${topAfter - topBefore}px`);
			await ctx.close();
			results.animated_and_late_image = 'PASS';
		}

		// 3. Delayed GET race never overwrites newer POST
		{
			let releaseStaleGet;
			let delayedOnce = false;
			serverHooks.intercept = async (req, url) => {
				if (url.pathname === '/content/race-deck/__comments' && req.method === 'GET' && delayedOnce) {
					delayedOnce = false;
					const staleRes = new Response(JSON.stringify({ comments: [] }), {
						status: 200,
						headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' },
					});
					await new Promise((r) => {
						releaseStaleGet = r;
					});
					return staleRes;
				}
				return null;
			};
			const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
			const page = await ctx.newPage();
			await page.goto(`${origin}/content/race-deck/`, { waitUntil: 'networkidle' });
			await page.locator('#am-comments-root >> .am-toolbar').waitFor({ state: 'visible' });

			// Trigger delayed GET via focus
			delayedOnce = true;
			await page.evaluate(() => window.dispatchEvent(new Event('focus')));
			await page.waitForTimeout(100);

			// Post a new comment while stale GET is still pending
			await page.locator('#am-comments-root >> [data-am-action="toggle-comment-mode"]').click();
			await page.locator('#am-comments-root >> [data-am-name-input]').fill('Race Tester');
			await page.locator('#am-comments-root >> [data-am-action="save-name"]').click();
			await page.locator('#race-p').click();
			await page.locator('#am-comments-root >> [data-am-composer-textarea]').fill('Must not vanish');
			await page.locator('#am-comments-root >> [data-am-action="post-comment"]').click();
			await page.locator('#am-comments-root >> [data-am-pin-number="1"]').waitFor({ state: 'visible' });

			// Now release stale empty GET -> pin #1 MUST remain visible!
			releaseStaleGet?.();
			await page.waitForTimeout(250);
			assert.equal(await page.locator('#am-comments-root >> [data-am-pin-number="1"]').count(), 1);
			serverHooks.intercept = null;
			await ctx.close();
			results.stale_get_race = 'PASS';
		}

		// 4. html, body { height: 100% } report scrolled to 1600px
		{
			const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
			const page = await ctx.newPage();
			await page.goto(`${origin}/content/report-deck/`, { waitUntil: 'networkidle' });
			await page.locator('#am-comments-root >> .am-toolbar').waitFor({ state: 'visible' });

			await page.evaluate(() => window.scrollTo(0, 1600));
			await page.waitForTimeout(100);
			await page.locator('#am-comments-root >> [data-am-action="toggle-comment-mode"]').click();
			await page.locator('#am-comments-root >> [data-am-name-input]').fill('Report Reader');
			await page.locator('#am-comments-root >> [data-am-action="save-name"]').click();
			await page.mouse.click(400, 300);
			await page.locator('#am-comments-root >> [data-am-composer-textarea]').fill('Bottom section note');
			await page.locator('#am-comments-root >> [data-am-action="post-comment"]').click();
			await page.locator('#am-comments-root >> [data-am-pin-number="1"]').waitFor({ state: 'visible' });

			const savedRow = sqlite.prepare('SELECT pos_y, slide_index FROM comments WHERE slug = ?').get('report-deck');
			assert.equal(savedRow.slide_index, null);
			assert.ok(savedRow.pos_y > 0.5 && savedRow.pos_y < 0.95, `Expected realistic doc posY, got ${savedRow.pos_y}`);
			const pinTop = await page.evaluate(() =>
				parseFloat(document.getElementById('am-comments-root').shadowRoot.querySelector('[data-am-pin-number="1"]').style.top)
			);
			assert.ok(Math.abs(pinTop - 300) < 15, `Expected pin near y=300, got ${pinTop}`);
			await ctx.close();
			results.html_body_100pct = 'PASS';
		}

		// 5. <button data-slide> nav dots, republish resolvedSlideIndex, click-to-advance containment
		{
			const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
			const page = await ctx.newPage();
			await page.goto(`${origin}/content/navdots-deck/`, { waitUntil: 'networkidle' });
			await page.locator('#am-comments-root >> .am-toolbar').waitFor({ state: 'visible' });

			// Opening Comments panel must NOT trigger click-to-advance deck
			await page.locator('#am-comments-root >> [data-am-action="toggle-panel"]').click();
			assert.equal(await page.evaluate(() => window.__clickAdvance), 0);

			// Rematched comment #1 (moved from Slide 1 -> Slide 3) displays "Slide 3 — Alpha"
			const card1Text = await page.locator('#am-comments-root >> [data-am-comment-number="1"]').innerText();
			assert.match(card1Text, /Slide 3 — Alpha/);
			await page.locator('#am-comments-root >> [data-am-action="close-panel"]').click();

			// Comment mode intercepts pointerdown & click on click-to-advance deck AND saves slideIndex: 0
			await page.locator('#am-comments-root >> [data-am-action="toggle-comment-mode"]').click();
			await page.locator('#am-comments-root >> [data-am-name-input]').fill('Deck Reviewer');
			await page.locator('#am-comments-root >> [data-am-action="save-name"]').click();
			await page.locator('#nd-slide-1-p').click();
			assert.equal(await page.evaluate(() => window.__clickAdvance), 0);
			await page.locator('#am-comments-root >> [data-am-composer-textarea]').fill('First real slide');
			await page.locator('#am-comments-root >> [data-am-action="post-comment"]').click();
			await page.locator('#am-comments-root >> [data-am-pin-number="2"]').waitFor({ state: 'visible' });
			const row2 = sqlite
				.prepare('SELECT slide_index FROM comments WHERE slug = ? AND comment_number = 2')
				.get('navdots-deck');
			assert.equal(row2.slide_index, 0);
			await ctx.close();
			results.nav_dots_rematch_containment = 'PASS';
		}

		// 6. Cancel in-flight POST A while writing draft B + edited idempotent retry + cross-page confirm
		{
			let releasePostA;
			let interceptMode = 'delayPostA';
			serverHooks.intercept = async (req, url) => {
				if (url.pathname === '/content/m6-deck/__comments' && req.method === 'POST') {
					if (interceptMode === 'delayPostA') {
						interceptMode = 'none';
						const body = await req.json();
						await new Promise((r) => {
							releasePostA = r;
						});
						const innerReq = new Request(req.url, {
							method: 'POST',
							headers: req.headers,
							body: JSON.stringify(body),
						});
						return applyViewerSecurityHeaders(await handleCommentsRequest(innerReq, { DB: serverHooks.db }));
					}
					if (interceptMode === 'failFirstThenRetry') {
						interceptMode = 'none';
						const body = await req.json();
						// Persist original v1 on server, then simulate dropped network response (503) so reviewer edits to v2 and retries!
						const innerReq = new Request(req.url, {
							method: 'POST',
							headers: req.headers,
							body: JSON.stringify(body),
						});
						await handleCommentsRequest(innerReq, { DB: serverHooks.db });
						return new Response(JSON.stringify({ error: 'Simulated timeout' }), {
							status: 503,
							headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' },
						});
					}
				}
				return null;
			};

			const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
			const page = await ctx.newPage();
			await page.goto(`${origin}/content/m6-deck/`, { waitUntil: 'networkidle' });
			await page.locator('#am-comments-root >> [data-am-action="toggle-comment-mode"]').click();
			await page.locator('#am-comments-root >> [data-am-name-input]').fill('Draft Tester');
			await page.locator('#am-comments-root >> [data-am-action="save-name"]').click();

			// Start POST A, cancel it immediately, open Draft B, release POST A -> Draft B survives!
			await page.locator('#m6-p').click();
			await page.locator('#am-comments-root >> [data-am-composer-textarea]').fill('In-flight A');
			await page.locator('#am-comments-root >> [data-am-action="post-comment"]').click();
			await page.waitForTimeout(80);
			await page.locator('#am-comments-root >> [data-am-action="cancel-composer"]').click();
			await page.locator('#m6-p').click();
			await page.locator('#am-comments-root >> [data-am-composer-textarea]').fill('Replacement draft B');
			releasePostA?.();
			await page.waitForTimeout(250);
			assert.equal(await page.locator('#am-comments-root >> [data-am-composer-textarea]').inputValue(), 'Replacement draft B');

			// Cross-page navigation with Draft B open asks confirm and aborts when dismissed
			let dialogCount = 0;
			page.once('dialog', async (d) => {
				dialogCount++;
				await d.dismiss();
			});
			await page.locator('#am-comments-root >> [data-am-action="toggle-panel"]').click();
			await page.locator('#am-comments-root >> [data-am-comment-number="1"]').click();
			await page.waitForTimeout(150);
			assert.equal(dialogCount, 1);
			assert.ok(page.url().endsWith('/content/m6-deck/'));
			await page.locator('#am-comments-root >> [data-am-action="close-panel"]').click();

			// Edited idempotent retry: first send fails with 503 after storing v1, reviewer edits to v2 and retries -> server ends with v2!
			interceptMode = 'failFirstThenRetry';
			await page.locator('#am-comments-root >> [data-am-composer-textarea]').fill('v1 initial');
			await page.locator('#am-comments-root >> [data-am-action="post-comment"]').click();
			await page.locator('#am-comments-root >> [data-am-composer-error]').waitFor({ state: 'visible' });
			await page.locator('#am-comments-root >> [data-am-composer-textarea]').fill('v2 corrected');
			await page.locator('#am-comments-root >> [data-am-action="post-comment"]').click();
			await page.locator('#am-comments-root >> [data-am-composer-textarea]').waitFor({ state: 'detached' });

			const bodies = sqlite
				.prepare('SELECT body FROM comments WHERE slug = ? ORDER BY comment_number ASC')
				.all('m6-deck')
				.map((r) => r.body);
			assert.ok(bodies.includes('v2 corrected'), `Expected v2 corrected in ${JSON.stringify(bodies)}`);
			serverHooks.intercept = null;
			await ctx.close();
			results.draft_safety = 'PASS';
		}

		// 7. Two open tabs keep Edit & Delete on both comments
		{
			const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
			const tabA = await ctx.newPage();
			const tabB = await ctx.newPage();
			await tabA.goto(`${origin}/content/tabs-deck/`, { waitUntil: 'networkidle' });
			await tabB.goto(`${origin}/content/tabs-deck/`, { waitUntil: 'networkidle' });

			await tabA.locator('#am-comments-root >> [data-am-action="toggle-comment-mode"]').click();
			await tabA.locator('#am-comments-root >> [data-am-name-input]').fill('Tab Reviewer');
			await tabA.locator('#am-comments-root >> [data-am-action="save-name"]').click();
			await tabA.locator('#tabs-p').click();
			await tabA.locator('#am-comments-root >> [data-am-composer-textarea]').fill('Tab A note');
			await tabA.locator('#am-comments-root >> [data-am-action="post-comment"]').click();
			await tabA.locator('#am-comments-root >> [data-am-pin-number="1"]').waitFor({ state: 'visible' });

			await tabB.locator('#am-comments-root >> [data-am-action="toggle-comment-mode"]').click();
			await tabB.locator('#tabs-p').click();
			await tabB.locator('#am-comments-root >> [data-am-composer-textarea]').fill('Tab B note');
			await tabB.locator('#am-comments-root >> [data-am-action="post-comment"]').click();
			await tabB.locator('#am-comments-root >> [data-am-pin-number="2"]').waitFor({ state: 'visible' });

			await tabA.reload({ waitUntil: 'networkidle' });
			await tabA.locator('#am-comments-root >> [data-am-action="toggle-panel"]').click();
			assert.equal(await tabA.locator('#am-comments-root >> [data-am-comment-number="1"] [data-am-action="edit"]').count(), 1);
			assert.equal(await tabA.locator('#am-comments-root >> [data-am-comment-number="2"] [data-am-action="edit"]').count(), 1);
			await ctx.close();
			results.two_tabs_sync = 'PASS';
		}

		// 8. 4,000px tall section scrolls directly to pin at 5%
		{
			const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
			const page = await ctx.newPage();
			await page.goto(`${origin}/content/tall-deck/`, { waitUntil: 'networkidle' });
			await page.locator('#am-comments-root >> [data-am-action="toggle-panel"]').click();
			await page.locator('#am-comments-root >> [data-am-comment-number="1"]').click();
			await page.waitForTimeout(700);
			await page.locator('#am-comments-root >> [data-am-pin-number="1"]').waitFor({ state: 'visible' });
			const pinRect = await page.evaluate(() =>
				document.getElementById('am-comments-root').shadowRoot.querySelector('[data-am-pin-number="1"]').getBoundingClientRect().top
			);
			assert.ok(pinRect >= 0 && pinRect <= 800, `Expected pin visible in viewport, got top=${pinRect}`);
			await ctx.close();
			results.tall_section_scroll = 'PASS';
		}

		// 9. 80-char unbroken author & resolver name at 400px phone with zero overflow (+ screenshot)
		{
			const ctx = await browser.newContext({ viewport: { width: 400, height: 844 } });
			const page = await ctx.newPage();
			await page.goto(`${origin}/content/longname-deck/`, { waitUntil: 'networkidle' });
			await page.locator('#am-comments-root >> .am-toolbar').waitFor({ state: 'visible' });

			// Set 80-char unbroken reviewer name and open composer + panel
			const long80 = 'A'.repeat(80);
			await page.locator('#am-comments-root >> [data-am-action="toggle-comment-mode"]').click();
			await page.locator('#am-comments-root >> [data-am-name-input]').fill(long80);
			await page.locator('#am-comments-root >> [data-am-action="save-name"]').click();
			await page.locator('#long-p').click();
			await page.locator('#am-comments-root >> [data-am-composer-textarea]').waitFor({ state: 'visible' });

			const compBounds = await page.evaluate(() => {
				const sr = document.getElementById('am-comments-root').shadowRoot;
				const comp = sr.querySelector('.am-composer');
				const bar = sr.querySelector('.am-toolbar');
				return {
					compScrollW: comp.scrollWidth,
					compClientW: comp.clientWidth,
					compRight: comp.getBoundingClientRect().right,
					barRight: bar.getBoundingClientRect().right,
				};
			});
			assert.ok(compBounds.compRight <= 400, `Composer overflowed 400px: ${JSON.stringify(compBounds)}`);
			assert.ok(compBounds.compScrollW <= compBounds.compClientW + 1, `Composer inner overflow: ${JSON.stringify(compBounds)}`);
			assert.ok(compBounds.barRight <= 400, `Toolbar overflowed 400px: ${JSON.stringify(compBounds)}`);

			await page.locator('#am-comments-root >> [data-am-action="cancel-composer"]').click();
			await page.locator('#am-comments-root >> [data-am-action="toggle-panel"]').click();
			const panelBounds = await page.evaluate(() => {
				const sr = document.getElementById('am-comments-root').shadowRoot;
				const body = sr.querySelector('.am-panel-body');
				const card = sr.querySelector('.am-card');
				return {
					bodyScrollW: body.scrollWidth,
					bodyClientW: body.clientWidth,
					cardRight: card.getBoundingClientRect().right,
				};
			});
			assert.ok(panelBounds.cardRight <= 400, `Panel card overflowed 400px: ${JSON.stringify(panelBounds)}`);
			assert.ok(panelBounds.bodyScrollW <= panelBounds.bodyClientW + 1, `Panel inner overflow: ${JSON.stringify(panelBounds)}`);

			if (shotDir) {
				fs.mkdirSync(shotDir, { recursive: true });
				await page.screenshot({ path: path.join(shotDir, 'phone-panel-long-names.png') });
			}
			await ctx.close();
			results.long_names_400px = 'PASS';
		}

		// 10. Blocked browser storage
		{
			const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
			await ctx.addInitScript(() => {
				Object.defineProperty(window, 'localStorage', {
					get() {
						throw new DOMException('Blocked', 'SecurityError');
					},
				});
				Object.defineProperty(window, 'sessionStorage', {
					get() {
						throw new DOMException('Blocked', 'SecurityError');
					},
				});
			});
			const page = await ctx.newPage();
			await page.goto(`${origin}/content/h1-deck/`, { waitUntil: 'networkidle' });
			await page.locator('#am-comments-root >> .am-toolbar').waitFor({ state: 'visible' });
			await ctx.close();
			results.blocked_storage = 'PASS';
		}

		// 11. Cross-origin <base href> still calls window.location.origin
		{
			const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
			const page = await ctx.newPage();
			const requestedUrls = [];
			page.on('request', (r) => requestedUrls.push(r.url()));
			await page.goto(`${origin}/content/basehref-deck/`, { waitUntil: 'networkidle' });
			await page.locator('#am-comments-root >> .am-toolbar').waitFor({ state: 'visible' });
			assert.ok(
				requestedUrls.some((u) => u === `${origin}/content/basehref-deck/__comments`),
				`Expected origin-anchored comments fetch, saw ${JSON.stringify(requestedUrls)}`
			);
			assert.ok(!requestedUrls.some((u) => u.includes('cdn.invalid/content/')));
			await ctx.close();
			results.base_href_isolation = 'PASS';
		}

		// 12. Turning comments off clears pins in open tab; clicking removed page shows panel message
		{
			const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
			const page = await ctx.newPage();
			await page.goto(`${origin}/content/l6l8-deck/`, { waitUntil: 'networkidle' });
			await page.locator('#am-comments-root >> [data-am-pin-number="1"]').waitFor({ state: 'visible' });

			// Click comment #2 (targets removed pages/gone.html) -> stays on page and shows message
			await page.locator('#am-comments-root >> [data-am-action="toggle-panel"]').click();
			await page.locator('#am-comments-root >> [data-am-comment-number="2"]').click();
			await page.locator('#am-comments-root >> [data-am-missing-page="true"]').waitFor({ state: 'visible' });
			assert.ok(page.url().endsWith('/content/l6l8-deck/'));

			// Turn comments off in DB -> next refresh clears pins and shows banner
			sqlite.prepare('UPDATE presentations SET comments_enabled = 0 WHERE slug = ?').run('l6l8-deck');
			await page.evaluate(() => window.dispatchEvent(new Event('focus')));
			await page.locator('#am-comments-root >> [data-am-pin-number="1"]').waitFor({ state: 'detached' });
			assert.match(
				await page.locator('#am-comments-root >> .am-banner').innerText(),
				/Comments are turned off/
			);
			await ctx.close();
			results.disable_and_missing_page = 'PASS';
		}

		// 13. Fading stacked invisible slide hit-test + scrolling <body> + scrolling <main>
		{
			const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
			const page = await ctx.newPage();

			// 13a. Stacked fading deck: opacity:0 slide on top of visible slide saves to visible slide & extracts quote from visible slide
			await page.goto(`${origin}/content/stackfade-deck/`, { waitUntil: 'networkidle' });
			await page.locator('#am-comments-root >> [data-am-action="toggle-comment-mode"]').click();
			await page.locator('#am-comments-root >> [data-am-name-input]').fill('Fade Tester');
			await page.locator('#am-comments-root >> [data-am-action="save-name"]').click();
			const sf2PBox = await page.locator('#sf2 p').boundingBox();
			await page.mouse.click(sf2PBox.x + sf2PBox.width / 2, sf2PBox.y + sf2PBox.height / 2);
			await page.locator('#am-comments-root >> [data-am-composer-textarea]').fill('Stacked visible slide');
			await page.locator('#am-comments-root >> [data-am-action="post-comment"]').click();
			await page.locator('#am-comments-root >> [data-am-pin-number="1"]').waitFor({ state: 'visible' });
			const stackRow = sqlite.prepare('SELECT slide_index, slide_title FROM comments WHERE slug = ?').get('stackfade-deck');
			assert.equal(stackRow.slide_index, 1, 'Must anchor to visible Slide 2, not opacity:0 Slide 1');
			assert.equal(stackRow.slide_title, 'Visible Stacked Slide 2');

			// 13b. Scrolling <body> (`html, body { height: 100%; overflow-x: hidden }`) saves accurate posY, moves pin on scroll, scrolls body on card click
			await page.goto(`${origin}/content/bodyscroll-deck/`, { waitUntil: 'networkidle' });
			await page.evaluate(() => {
				document.body.scrollTop = 1600;
			});
			await page.waitForTimeout(100);
			await page.locator('#am-comments-root >> [data-am-action="toggle-comment-mode"]').click();
			await page.mouse.click(300, 300);
			await page.locator('#am-comments-root >> [data-am-composer-textarea]').fill('Body scroll pin');
			await page.locator('#am-comments-root >> [data-am-action="post-comment"]').click();
			await page.locator('#am-comments-root >> [data-am-pin-number="1"]').waitFor({ state: 'visible' });
			const bodyRow = sqlite.prepare('SELECT pos_y FROM comments WHERE slug = ?').get('bodyscroll-deck');
			assert.ok(bodyRow.pos_y > 0.4 && bodyRow.pos_y < 0.55, `Expected pos_y ~0.475 on 4000px body, got ${bodyRow.pos_y}`);

			// Scroll body up 800px -> pin must move DOWN by ~800px (and leave viewport / hide)
			await page.evaluate(() => {
				document.body.scrollTop = 0;
			});
			await page.waitForTimeout(150);
			assert.equal(await page.locator('#am-comments-root >> [data-am-pin-number="1"]:visible').count(), 0);
			// Click comment card in panel -> body scrolls back to pin and pin becomes visible!
			await page.locator('#am-comments-root >> [data-am-action="toggle-panel"]').click();
			await page.locator('#am-comments-root >> [data-am-comment-number="1"]').click();
			await page.waitForTimeout(700);
			assert.ok(
				(await page.evaluate(() => document.body.scrollTop)) > 1000,
				'Clicking comment card must scroll <body> container to the pin'
			);
			await page.locator('#am-comments-root >> [data-am-pin-number="1"]').waitFor({ state: 'visible' });

			// 13c. Inner scrolling <main> container with slides: clicking Slide 3 card scrolls <main> to pin
			await page.goto(`${origin}/content/mainscroll-deck/`, { waitUntil: 'networkidle' });
			await page.locator('#am-comments-root >> [data-am-action="toggle-panel"]').click();
			await page.locator('#am-comments-root >> [data-am-comment-number="1"]').click();
			await page.waitForTimeout(700);
			const mainScroll = await page.evaluate(() => document.querySelector('main').scrollTop);
			assert.ok(mainScroll > 1500, `Expected <main> scrollTop > 1500, got ${mainScroll}`);
			await page.locator('#am-comments-root >> [data-am-pin-number="1"]').waitFor({ state: 'visible' });

			await ctx.close();
			results.fading_body_main_scroll = 'PASS';
		}

		// 14. Touch swipe (> 30px) in Comment mode does NOT open composer; tap DOES; live-updating deck keeps pin node & 10/10 clicks
		{
			const ctx = await browser.newContext({ viewport: { width: 400, height: 844 }, hasTouch: true });
			const page = await ctx.newPage();
			await page.goto(`${origin}/content/livecounter-deck/`, { waitUntil: 'networkidle' });
			await page.locator('#am-comments-root >> [data-am-pin-number="1"]').waitFor({ state: 'visible' });

			// Persistent pin button + 10/10 clicks with 90ms hold while deck mutates DOM every 40ms
			await page.evaluate(() => {
				window.__pinRef = document.getElementById('am-comments-root').shadowRoot.querySelector('[data-am-pin-number="1"]');
			});
			let openedCount = 0;
			for (let k = 0; k < 10; k++) {
				const box = await page.locator('#am-comments-root >> [data-am-pin-number="1"]').boundingBox();
				assert.ok(box, `Pin missing on click ${k}`);
				await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
				await page.mouse.down();
				await page.waitForTimeout(90);
				await page.mouse.up();
				if ((await page.locator('#am-comments-root >> .am-panel').count()) === 1) {
					openedCount++;
					await page.locator('#am-comments-root >> [data-am-action="close-panel"]').click();
				}
			}
			assert.equal(openedCount, 10, `Expected 10/10 pin clicks on live-updating deck, got ${openedCount}/10`);
			assert.equal(
				await page.evaluate(
					() =>
						window.__pinRef ===
						document.getElementById('am-comments-root').shadowRoot.querySelector('[data-am-pin-number="1"]')
				),
				true,
				'Pin button DOM node must stay identical across deck DOM mutations'
			);

			// Touch swipe (> 30px) in Comment mode must NOT open composer; tap (< 5px) MUST open composer
			await page.locator('#am-comments-root >> [data-am-action="toggle-comment-mode"]').click();
			await page.locator('#am-comments-root >> [data-am-name-input]').fill('Touch Reviewer');
			await page.locator('#am-comments-root >> [data-am-action="save-name"]').click();

			await page.evaluate(() => {
				const target = document.getElementById('lc-copy');
				const mk = (type, x, y, touchesCount) => {
					const touchObj = { identifier: 1, target, clientX: x, clientY: y, pageX: x, pageY: y };
					let ev;
					try {
						const t = new Touch(touchObj);
						ev = new TouchEvent(type, {
							bubbles: true,
							cancelable: true,
							touches: touchesCount ? [t] : [],
							targetTouches: touchesCount ? [t] : [],
							changedTouches: [t],
						});
					} catch {
						ev = new Event(type, { bubbles: true, cancelable: true });
						Object.defineProperties(ev, {
							touches: { value: touchesCount ? [touchObj] : [] },
							targetTouches: { value: touchesCount ? [touchObj] : [] },
							changedTouches: { value: [touchObj] },
						});
					}
					target.dispatchEvent(ev);
				};
				mk('touchstart', 150, 300, 1);
				mk('touchmove', 150, 220, 1);
				mk('touchend', 150, 220, 0);
			});
			await page.waitForTimeout(100);
			assert.equal(await page.locator('#am-comments-root >> [data-am-composer-textarea]').count(), 0);

			await page.evaluate(() => {
				const target = document.getElementById('lc-copy');
				const mk = (type, x, y, touchesCount) => {
					const touchObj = { identifier: 2, target, clientX: x, clientY: y, pageX: x, pageY: y };
					let ev;
					try {
						const t = new Touch(touchObj);
						ev = new TouchEvent(type, {
							bubbles: true,
							cancelable: true,
							touches: touchesCount ? [t] : [],
							targetTouches: touchesCount ? [t] : [],
							changedTouches: [t],
						});
					} catch {
						ev = new Event(type, { bubbles: true, cancelable: true });
						Object.defineProperties(ev, {
							touches: { value: touchesCount ? [touchObj] : [] },
							targetTouches: { value: touchesCount ? [touchObj] : [] },
							changedTouches: { value: [touchObj] },
						});
					}
					target.dispatchEvent(ev);
				};
				mk('touchstart', 150, 220, 1);
				mk('touchend', 152, 222, 0);
			});
			await page.locator('#am-comments-root >> [data-am-composer-textarea]').waitFor({ state: 'visible' });
			await ctx.close();
			results.touch_and_persistent_pins = 'PASS';
		}

		// 15. Open-filter remote resolve keeps inline edit mounted + delayed storage event union-merge + 2s transition mid-flight & zero-preheight late image
		{
			const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
			const page = await ctx.newPage();

			// 15a. Open filter + remote resolve keeps inline edit textarea mounted with focus & selection intact; delayed storage event keeps own ID
			await page.goto(`${origin}/content/editfilter-deck/`, { waitUntil: 'networkidle' });
			await page.locator('#am-comments-root >> [data-am-action="toggle-comment-mode"]').click();
			await page.locator('#am-comments-root >> [data-am-name-input]').fill('Editor');
			await page.locator('#am-comments-root >> [data-am-action="save-name"]').click();
			await page.locator('#ef-p').click();
			await page.locator('#am-comments-root >> [data-am-composer-textarea]').fill('Will be resolved remotely');
			await page.locator('#am-comments-root >> [data-am-action="post-comment"]').click();
			await page.locator('#am-comments-root >> [data-am-pin-number="1"]').waitFor({ state: 'visible' });

			await page.locator('#am-comments-root >> [data-am-action="toggle-panel"]').click();
			await page.locator('#am-comments-root >> [data-am-filter="open"]').click();
			await page.locator('#am-comments-root >> [data-am-action="edit"]').click();
			const editTa = page.locator('#am-comments-root >> [data-am-edit-textarea]');
			await editTa.fill('Still typing ');
			await page.evaluate(() => {
				const sr = document.getElementById('am-comments-root').shadowRoot;
				window.__editTaRef = sr.querySelector('[data-am-edit-textarea]');
				window.__editTaRef.focus();
				window.__editTaRef.setSelectionRange(6, 12);
			});

			// Resolve remotely in SQLite & refresh!
			sqlite.prepare('UPDATE comments SET resolved_at = ?, resolved_by = ? WHERE slug = ?').run(Date.now(), 'Remote Peer', 'editfilter-deck');
			await page.evaluate(() => window.dispatchEvent(new Event('focus')));
			await page.waitForTimeout(200);
			const editCheck = await page.evaluate(() => {
				const sr = document.getElementById('am-comments-root').shadowRoot;
				const ta = sr.querySelector('[data-am-edit-textarea]');
				return {
					sameNode: ta === window.__editTaRef,
					focused: sr.activeElement === ta,
					selStart: ta?.selectionStart,
					selEnd: ta?.selectionEnd,
					pillText: sr.querySelector('.am-status-pill')?.textContent || '',
				};
			});
			assert.equal(editCheck.sameNode, true, 'Edit textarea must stay mounted under Open filter after remote resolve');
			assert.equal(editCheck.focused, true);
			assert.equal(editCheck.selStart, 6);
			assert.equal(editCheck.selEnd, 12);
			assert.match(editCheck.pillText, /Resolved/i);

			// Delayed stale storage event must NOT drop local Edit control (without reload!)
			await page.evaluate(() => {
				window.dispatchEvent(
					new StorageEvent('storage', {
						key: 'am-comments:own:editfilter-deck',
						newValue: JSON.stringify(['99999999-9999-4999-8999-999999999999']),
					})
				);
			});
			await page.locator('#am-comments-root >> [data-am-action="cancel-edit"]').click();
			await page.locator('#am-comments-root >> [data-am-filter="all"]').click();
			assert.equal(await page.locator('#am-comments-root >> [data-am-action="edit"]').count(), 1);

			// 15b. 2-second translation (> 1200ms) keeps pin aligned mid-transition (~1500ms) & at end, AND late image with ZERO pre-assigned height shifts pin
			await page.goto(`${origin}/content/longanim-deck/`, { waitUntil: 'networkidle' });
			await page.locator('#am-comments-root >> [data-am-pin-number="1"]').waitFor({ state: 'visible' });
			await page.click('#start-2s-move');
			await page.waitForTimeout(1500);
			const midCheck = await page.evaluate(() => {
				const slideRect = document.getElementById('la-slide').getBoundingClientRect();
				const pinLeft = parseFloat(
					document.getElementById('am-comments-root').shadowRoot.querySelector('[data-am-pin-number="1"]').style.left
				);
				const expectedLeft = slideRect.left + 0.5 * slideRect.width;
				return { diff: Math.abs(pinLeft - expectedLeft), slideLeft: slideRect.left };
			});
			assert.ok(midCheck.slideLeft > 150, `Expected slide mid-transition (>150px), got ${midCheck.slideLeft}`);
			assert.ok(midCheck.diff < 30, `Pin drifted during 2s transition at 1500ms: diff=${midCheck.diff}px`);
			await page.waitForTimeout(800);

			// Now wait past any rAF window and load an image with ZERO pre-assigned CSS height (scaled via HTML width/height natural aspect)
			const topBeforeImg = await page.evaluate(() =>
				parseFloat(document.getElementById('am-comments-root').shadowRoot.querySelector('[data-am-pin-number="1"]').style.top)
			);
			await page.evaluate(() => {
				const img = document.createElement('img');
				// No height set before load; once 1x1 PNG loads, CSS width:200px gives it 200px height!
				img.style.display = 'block';
				img.style.width = '200px';
				img.src = '/delayed-banner.png?delay=150';
				document.getElementById('la-img-host').appendChild(img);
			});
			await page.waitForTimeout(500);
			const topAfterImg = await page.evaluate(() =>
				parseFloat(document.getElementById('am-comments-root').shadowRoot.querySelector('[data-am-pin-number="1"]').style.top)
			);
			assert.ok(topAfterImg - topBeforeImg >= 180, `Late zero-preheight image did not move pin: delta=${topAfterImg - topBeforeImg}`);

			await ctx.close();
			results.open_edit_storage_longanim_lateimg = 'PASS';
		}

		// 16. Scrollers: tables/<pre>, nested #app > .content, window vs body+padding scroll, sideways scroll/track, & phone panel close
		{
			const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
			const page = await ctx.newPage();

			// 16a. Wide overflow-x:auto table & scrolling <pre> inside ordinary report
			await page.goto(`${origin}/content/tablepre-deck/`, { waitUntil: 'networkidle' });
			await page.evaluate(() => window.scrollTo(0, 1200));
			await page.waitForTimeout(100);
			await page.locator('#am-comments-root >> [data-am-action="toggle-comment-mode"]').click();
			await page.locator('#am-comments-root >> [data-am-name-input]').fill('Report Reviewer');
			await page.locator('#am-comments-root >> [data-am-action="save-name"]').click();
			const preBox = await page.locator('#tp-pre').boundingBox();
			await page.mouse.click(preBox.x + 80, preBox.y + 60);
			await page.locator('#am-comments-root >> [data-am-composer-textarea]').fill('Inside scrolling pre');
			await page.locator('#am-comments-root >> [data-am-action="post-comment"]').click();
			await page.locator('#am-comments-root >> [data-am-pin-number="1"]').waitFor({ state: 'visible' });
			const tpRow = sqlite.prepare('SELECT pos_y FROM comments WHERE slug = ? AND comment_number = 1').get('tablepre-deck');
			const expectedTpPosY = (preBox.y + 60 + 1200) / (await page.evaluate(() => document.documentElement.scrollHeight));
			assert.ok(Math.abs(tpRow.pos_y - expectedTpPosY) < 0.02, `Expected page posY ~${expectedTpPosY}, got ${tpRow.pos_y}`);

			const tblBox = await page.locator('#tp-table-cell').boundingBox();
			await page.locator('#am-comments-root >> [data-am-action="toggle-comment-mode"]').click();
			await page.mouse.click(tblBox.x + 40, tblBox.y + 20);
			await page.locator('#am-comments-root >> [data-am-composer-textarea]').fill('Inside wide table');
			await page.locator('#am-comments-root >> [data-am-action="post-comment"]').click();
			await page.locator('#am-comments-root >> [data-am-pin-number="2"]').waitFor({ state: 'visible' });

			// 16b. Nested `#app > .content` app-shell scroller saves, draws, moves on scroll, & scrolls on card click
			await page.goto(`${origin}/content/appshell-deck/`, { waitUntil: 'networkidle' });
			await page.evaluate(() => {
				document.querySelector('#app > .content').scrollTop = 900;
			});
			await page.waitForTimeout(100);
			await page.locator('#am-comments-root >> [data-am-action="toggle-comment-mode"]').click();
			await page.mouse.click(640, 350);
			await page.locator('#am-comments-root >> [data-am-composer-textarea]').fill('App shell note');
			await page.locator('#am-comments-root >> [data-am-action="post-comment"]').click();
			await page.locator('#am-comments-root >> [data-am-pin-number="1"]').waitFor({ state: 'visible' });
			const pinTopBefore = await page.evaluate(() =>
				parseFloat(document.getElementById('am-comments-root').shadowRoot.querySelector('[data-am-pin-number="1"]').style.top)
			);
			assert.ok(Math.abs(pinTopBefore - 350) < 15, `Expected app-shell pin near 350, got ${pinTopBefore}`);
			await page.evaluate(() => {
				document.querySelector('#app > .content').scrollTop = 1050;
			});
			await page.waitForTimeout(150);
			const pinTopAfter = await page.evaluate(() =>
				parseFloat(document.getElementById('am-comments-root').shadowRoot.querySelector('[data-am-pin-number="1"]').style.top)
			);
			assert.ok(Math.abs(pinTopBefore - pinTopAfter - 150) < 15, `Expected pin to shift up 150px, moved ${pinTopBefore - pinTopAfter}px`);

			// Scroll #app > .content back to 0 and click card -> scrolls back near pin!
			await page.evaluate(() => {
				document.querySelector('#app > .content').scrollTop = 0;
			});
			await page.waitForTimeout(150);
			await page.locator('#am-comments-root >> [data-am-action="toggle-panel"]').click();
			await page.locator('#am-comments-root >> [data-am-comment-number="1"]').click();
			await page.waitForTimeout(700);
			const appScrollAfter = await page.evaluate(() => document.querySelector('#app > .content').scrollTop);
			assert.ok(appScrollAfter > 600, `Expected #app > .content scrollTop > 600, got ${appScrollAfter}`);
			await page.locator('#am-comments-root >> [data-am-pin-number="1"]').waitFor({ state: 'visible' });

			// 16c-1. `html, body { height: 100% } body { overflow-x: hidden }` -> WINDOW scrolls!
			await page.goto(`${origin}/content/winscroll-deck/`, { waitUntil: 'networkidle' });
			await page.evaluate(() => window.scrollTo(0, 1400));
			await page.waitForTimeout(100);
			await page.locator('#am-comments-root >> [data-am-action="toggle-comment-mode"]').click();
			await page.mouse.click(400, 300);
			await page.locator('#am-comments-root >> [data-am-composer-textarea]').fill('Window scroll note');
			await page.locator('#am-comments-root >> [data-am-action="post-comment"]').click();
			await page.locator('#am-comments-root >> [data-am-pin-number="1"]').waitFor({ state: 'visible' });
			const wsRow = sqlite.prepare('SELECT pos_y FROM comments WHERE slug = ?').get('winscroll-deck');
			assert.ok(wsRow.pos_y > 0.35 && wsRow.pos_y < 0.55, `Expected window-scroll posY ~0.425, got ${wsRow.pos_y}`);
			await page.evaluate(() => window.scrollTo(0, 0));
			await page.locator('#am-comments-root >> [data-am-action="toggle-panel"]').click();
			await page.locator('#am-comments-root >> [data-am-comment-number="1"]').click();
			await page.waitForFunction(() => window.scrollY > 1000);
			await page.locator('#am-comments-root >> [data-am-pin-number="1"]').waitFor({ state: 'visible' });

			// 16c-2. `html, body { height: 100%; overflow-x: hidden; padding: 24px }` -> body scrolled to end with padding!
			await page.goto(`${origin}/content/padbody-deck/`, { waitUntil: 'networkidle' });
			await page.evaluate(() => {
				document.body.scrollTop = document.body.scrollHeight;
				window.scrollTo(0, 100);
			});
			await page.waitForTimeout(100);
			await page.locator('#am-comments-root >> [data-am-action="toggle-comment-mode"]').click();
			await page.mouse.click(400, 300);
			await page.locator('#am-comments-root >> [data-am-composer-textarea]').fill('Padded body end note');
			await page.locator('#am-comments-root >> [data-am-action="post-comment"]').click();
			await page.locator('#am-comments-root >> [data-am-pin-number="1"]').waitFor({ state: 'visible' });
			const pbRow = sqlite.prepare('SELECT pos_y FROM comments WHERE slug = ?').get('padbody-deck');
			assert.ok(pbRow.pos_y > 0.75, `Expected near-bottom posY > 0.75 on padded scrolling body, got ${pbRow.pos_y}`);
			const pbPinTop = await page.evaluate(() =>
				parseFloat(document.getElementById('am-comments-root').shadowRoot.querySelector('[data-am-pin-number="1"]').style.top)
			);
			assert.ok(Math.abs(pbPinTop - 300) < 20, `Expected padded-body pin near 300, got ${pbPinTop}`);

			// 16d-1. Sideways-scrolling container scrolls horizontally to Slide 3 pin
			await page.goto(`${origin}/content/sideways-scroll-deck/`, { waitUntil: 'networkidle' });
			await page.locator('#am-comments-root >> [data-am-action="toggle-panel"]').click();
			await page.locator('#am-comments-root >> [data-am-comment-number="1"]').click();
			await page.waitForTimeout(700);
			const hScrollLeft = await page.evaluate(() => document.getElementById('h-track').scrollLeft);
			assert.ok(hScrollLeft > 1500, `Expected horizontal scrollLeft > 1500, got ${hScrollLeft}`);
			await page.locator('#am-comments-root >> [data-am-pin-number="1"]').waitFor({ state: 'visible' });

			// 16d-2. CSS-transform sideways track shows "On Slide 2" hint for off-screen slide
			await page.goto(`${origin}/content/sideways-track-deck/`, { waitUntil: 'networkidle' });
			await page.locator('#am-comments-root >> [data-am-action="toggle-panel"]').click();
			await page.locator('#am-comments-root >> [data-am-comment-number="1"]').click();
			await page.waitForTimeout(150);
			assert.match(
				await page.locator('#am-comments-root >> [data-am-comment-number="1"]').innerText(),
				/On Slide 2/
			);
			await ctx.close();

			// 16e. Phone (400x844): tapping visible comment card closes full-width panel
			const pCtx = await browser.newContext({ viewport: { width: 400, height: 844 } });
			const pPage = await pCtx.newPage();
			await pPage.goto(`${origin}/content/h1-deck/`, { waitUntil: 'networkidle' });
			await pPage.locator('#am-comments-root >> [data-am-action="toggle-panel"]').click();
			await pPage.locator('#am-comments-root >> .am-panel').waitFor({ state: 'visible' });
			await pPage.locator('#am-comments-root >> [data-am-comment-number="1"]').click();
			await pPage.locator('#am-comments-root >> .am-panel').waitFor({ state: 'detached' });
			await pCtx.close();
			results.scroller_edge_cases = 'PASS';
		}

		// 17. Slide detection, keyboard handling, and focus management: set-level [data-slide], ArrowRight/Space after post & cancel, non-stealing focus & preventScroll, empty Open filter focus
		{
			const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
			const page = await ctx.newPage();

			// 17a & 17b: One-at-a-time <div data-slide> with <blockquote>-only hidden slides keeps slide_index=2, and ArrowRight immediately advances after post!
			await page.goto(`${origin}/content/dataslide-deck/`, { waitUntil: 'networkidle' });
			await page.locator('#am-comments-root >> [data-am-action="toggle-comment-mode"]').click();
			await page.locator('#am-comments-root >> [data-am-name-input]').fill('Slide Tester');
			await page.locator('#am-comments-root >> [data-am-action="save-name"]').click();
			await page.locator('#ds-s3-p').click();
			await page.locator('#am-comments-root >> [data-am-composer-textarea]').fill('On Slide 3');
			await page.locator('#am-comments-root >> [data-am-action="post-comment"]').click();
			await page.locator('#am-comments-root >> [data-am-pin-number="1"]').waitFor({ state: 'visible' });
			const dsRow = sqlite.prepare('SELECT slide_index FROM comments WHERE slug = ?').get('dataslide-deck');
			assert.equal(dsRow.slide_index, 2, 'Hidden 0x0 <blockquote>-only [data-slide] must keep Slide 3 at index 2');

			// Press ArrowRight immediately after posting -> deck advances!
			await page.keyboard.press('ArrowRight');
			assert.equal(await page.evaluate(() => window.__dsAdvance), 1, 'ArrowRight right after posting must advance deck');
			await page.keyboard.press('Space');
			assert.equal(await page.evaluate(() => window.__dsAdvance), 2, 'Space right after posting must advance deck');

			// 17c: Resolve #1 (in flight) -> type in Edit #2 -> Resolve #1 completes without stealing focus OR jumping panel scrollTop!
			let releaseResolve1;
			let interceptResolveOnce = true;
			serverHooks.intercept = async (req, url) => {
				if (
					url.pathname.startsWith('/content/focus-deck/__comments/') &&
					req.method === 'PATCH' &&
					interceptResolveOnce
				) {
					interceptResolveOnce = false;
					const bodyText = await req.text();
					await new Promise((r) => {
						releaseResolve1 = r;
					});
					const innerReq = new Request(req.url, {
						method: 'PATCH',
						headers: req.headers,
						body: bodyText,
					});
					return applyViewerSecurityHeaders(await handleCommentsRequest(innerReq, { DB: serverHooks.db }));
				}
				return null;
			};

			await page.goto(`${origin}/content/focus-deck/`, { waitUntil: 'networkidle' });
			await page.locator('#am-comments-root >> [data-am-action="toggle-comment-mode"]').click();
			await page.mouse.click(160, 140);
			await page.locator('#am-comments-root >> [data-am-composer-textarea]').fill('Own #1');
			await page.locator('#am-comments-root >> [data-am-action="post-comment"]').click();
			await page.locator('#am-comments-root >> [data-am-pin-number="1"]').waitFor({ state: 'visible' });

			await page.locator('#am-comments-root >> [data-am-action="toggle-comment-mode"]').click();
			await page.mouse.click(360, 140);
			await page.locator('#am-comments-root >> [data-am-composer-textarea]').fill('Own #2');
			await page.locator('#am-comments-root >> [data-am-action="post-comment"]').click();
			await page.locator('#am-comments-root >> [data-am-pin-number="2"]').waitFor({ state: 'visible' });

			await page.locator('#am-comments-root >> [data-am-action="toggle-panel"]').click();
			// Click Resolve on #1 (stays in flight), immediately open Edit on #2 and type
			await page.locator('#am-comments-root >> [data-am-comment-number="1"] [data-am-action="resolve"]').click();
			await page.locator('#am-comments-root >> [data-am-comment-number="2"] [data-am-action="edit"]').click();
			const edit2 = page.locator('#am-comments-root >> [data-am-edit-textarea]');
			await edit2.focus();
			await edit2.fill('Typing in #2 ');
			releaseResolve1?.();
			await page.waitForTimeout(250);
			await page.keyboard.type('still focused');
			assert.equal(await edit2.inputValue(), 'Typing in #2 still focused', 'Resolve #1 finishing must NOT steal focus from Edit #2');

			// Cancel edit #2, switch to Open filter (only #2 left), resolve #2 -> empty Open state keeps focus inside Shadow DOM!
			await page.locator('#am-comments-root >> [data-am-action="cancel-edit"]').click();
			await page.locator('#am-comments-root >> [data-am-filter="open"]').click();
			await page.locator('#am-comments-root >> [data-am-comment-number="2"] [data-am-action="resolve"]').click();
			await page.locator('#am-comments-root >> .am-empty').waitFor({ state: 'visible' });
			const focusAfterEmpty = await page.evaluate(() => ({
				docActive: document.activeElement?.id,
				hasShadowActive: Boolean(document.getElementById('am-comments-root').shadowRoot.activeElement),
			}));
			assert.equal(focusAfterEmpty.docActive, 'am-comments-root');
			assert.equal(focusAfterEmpty.hasShadowActive, true);

			serverHooks.intercept = null;
			await ctx.close();
			results.slides_keys_focus = 'PASS';
		}

		// 18. Per-comment edit saving, mutation error banner survival, touch pointerdown-deck, fading quote, & idle timer-started element.animate()
		{
			const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, hasTouch: true });
			const page = await ctx.newPage();

			// 18a & 18b: Saving Edit #1 + Escape + Edit #2 does not lock #2; failed Resolve error banner survives silent refresh
			let releaseEdit1;
			let patchCount = 0;
			serverHooks.intercept = async (req, url) => {
				if (url.pathname.startsWith('/content/surg-deck/__comments/') && req.method === 'PATCH') {
					patchCount++;
					if (patchCount === 1) {
						const bodyText = await req.text();
						await new Promise((r) => {
							releaseEdit1 = r;
						});
						const innerReq = new Request(req.url, {
							method: 'PATCH',
							headers: req.headers,
							body: bodyText,
						});
						return applyViewerSecurityHeaders(await handleCommentsRequest(innerReq, { DB: serverHooks.db }));
					}
					return new Response(JSON.stringify({ error: 'Forced 500' }), {
						status: 500,
						headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' },
					});
				}
				return null;
			};

			await page.goto(`${origin}/content/surg-deck/`, { waitUntil: 'networkidle' });
			await page.locator('#am-comments-root >> [data-am-action="toggle-comment-mode"]').click();
			await page.locator('#am-comments-root >> [data-am-name-input]').fill('Surg Tester');
			await page.locator('#am-comments-root >> [data-am-action="save-name"]').click();
			await page.mouse.click(160, 140);
			await page.locator('#am-comments-root >> [data-am-composer-textarea]').fill('Surg 1');
			await page.locator('#am-comments-root >> [data-am-action="post-comment"]').click();
			await page.locator('#am-comments-root >> [data-am-pin-number="1"]').waitFor({ state: 'visible' });
			await page.locator('#am-comments-root >> [data-am-action="toggle-comment-mode"]').click();
			await page.mouse.click(360, 140);
			await page.locator('#am-comments-root >> [data-am-composer-textarea]').fill('Surg 2');
			await page.locator('#am-comments-root >> [data-am-action="post-comment"]').click();
			await page.locator('#am-comments-root >> [data-am-pin-number="2"]').waitFor({ state: 'visible' });

			await page.locator('#am-comments-root >> [data-am-action="toggle-panel"]').click();
			await page.locator('#am-comments-root >> [data-am-comment-number="1"] [data-am-action="edit"]').click();
			await page.locator('#am-comments-root >> [data-am-edit-textarea]').fill('Surg 1 updated');
			await page.locator('#am-comments-root >> [data-am-action="save-edit"]').click();
			// Textarea #1 is readOnly while saving
			assert.equal(
				await page.evaluate(() => document.getElementById('am-comments-root').shadowRoot.querySelector('[data-am-edit-textarea]').readOnly),
				true
			);
			await page.keyboard.press('Escape');
			await page.locator('#am-comments-root >> [data-am-comment-number="2"] [data-am-action="edit"]').click();
			assert.equal(
				await page.evaluate(() => document.getElementById('am-comments-root').shadowRoot.querySelector('[data-am-edit-textarea]').readOnly),
				false,
				'Edit #2 must NOT be locked while Edit #1 is saving'
			);
			releaseEdit1?.();
			await page.waitForTimeout(200);
			await page.locator('#am-comments-root >> [data-am-action="cancel-edit"]').click();

			// Failed Resolve (500) banner must stay visible even after follow-up silent GET 200!
			await page.locator('#am-comments-root >> [data-am-comment-number="2"] [data-am-action="resolve"]').click();
			await page.waitForTimeout(250);
			assert.match(await page.locator('#am-comments-root >> .am-banner').innerText(), /temporarily unavailable/);
			serverHooks.intercept = null;

			// 18c: Touch tap on pointerdown/touchstart-to-advance deck does NOT advance slide; touchcancel cancels tap
			await page.goto(`${origin}/content/touchadvance-deck/`, { waitUntil: 'networkidle' });
			await page.locator('#am-comments-root >> [data-am-action="toggle-comment-mode"]').click();
			await page.evaluate(() => {
				const t = document.getElementById('ta-p');
				t.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'touch', clientX: 200, clientY: 200 }));
				const touchObj = { identifier: 5, target: t, clientX: 200, clientY: 200, pageX: 200, pageY: 200 };
				const dispatchTouch = (type, active) => {
					let ev;
					try {
						const to = new Touch(touchObj);
						ev = new TouchEvent(type, { bubbles: true, cancelable: true, touches: active ? [to] : [], targetTouches: active ? [to] : [], changedTouches: [to] });
					} catch {
						ev = new Event(type, { bubbles: true, cancelable: true });
						Object.defineProperties(ev, { touches: { value: active ? [touchObj] : [] }, targetTouches: { value: active ? [touchObj] : [] }, changedTouches: { value: [touchObj] } });
					}
					t.dispatchEvent(ev);
				};
				dispatchTouch('touchstart', true);
				dispatchTouch('touchcancel', false);
				dispatchTouch('touchend', false);
			});
			await page.waitForTimeout(100);
			assert.equal(await page.evaluate(() => window.__touchAdvance), 0, 'Touch events in Comment mode must not advance pointerdown/touchstart deck');
			assert.equal(await page.locator('#am-comments-root >> [data-am-composer-textarea]').count(), 0, 'touchcancel must prevent opening composer');

			// 18d: Fading stacked deck quote comes from visible Slide 2 (NOT hidden Slide 1)
			const sfRow = sqlite.prepare('SELECT quote FROM comments WHERE slug = ?').get('stackfade-deck');
			assert.equal(sfRow.quote, 'Should receive pin', `Expected visible slide quote, got ${sfRow.quote}`);

			// 18e: Idle timer-started element.animate() moves pin to final position
			await page.goto(`${origin}/content/waapi-deck/`, { waitUntil: 'networkidle' });
			await page.locator('#am-comments-root >> [data-am-pin-number="1"]').waitFor({ state: 'visible' });
			const waapiBefore = await page.evaluate(() =>
				parseFloat(document.getElementById('am-comments-root').shadowRoot.querySelector('[data-am-pin-number="1"]').style.left)
			);
			// Start through a timer after the page has settled, without dispatching a user event.
			await page.waitForTimeout(650);
			await page.evaluate(() => window.startIdleAnimation());
			await page.waitForFunction((before) =>
				parseFloat(document.querySelector('#am-comments-root').shadowRoot.querySelector('[data-am-pin-number="1"]').style.left) - before >= 295,
			waapiBefore);
			const waapiAfter = await page.evaluate(() =>
				parseFloat(document.getElementById('am-comments-root').shadowRoot.querySelector('[data-am-pin-number="1"]').style.left)
			);
			assert.ok(waapiAfter - waapiBefore >= 295, `Expected idle element.animate() to move pin ~300px, moved ${waapiAfter - waapiBefore}px`);
			await page.evaluate(() => {
				const slide = document.getElementById('wa-slide');
				slide.style.transform = 'translateX(300px)';
				for (const animation of slide.getAnimations()) animation.cancel();
				slide.style.transition = 'transform 6.5s linear';
				void slide.getBoundingClientRect();
				slide.style.transform = 'translateX(500px)';
			});
			await page.waitForFunction((before) =>
				parseFloat(document.querySelector('#am-comments-root').shadowRoot.querySelector('[data-am-pin-number="1"]').style.left) - before > 185,
			waapiAfter, { timeout: 12000 });
			results.long_transition = 'PASS';

			await ctx.close();
			results.edit_banners_and_waapi = 'PASS';
		}

		// 19. Toolbar keyboard focus ring visibility (no overflow:hidden clipping)
		{
			const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
			const page = await ctx.newPage();
			await page.goto(`${origin}/content/showcase-deck/`, { waitUntil: 'networkidle' });
			await page.locator('#am-comments-root >> .am-toolbar').waitFor({ state: 'visible' });

			const toolbarOverflow = await page.evaluate(() => {
				const root = document.querySelector('#am-comments-root').shadowRoot;
				const bar = root.querySelector('.am-toolbar');
				const cs = getComputedStyle(bar);
				return { overflowX: cs.overflowX, overflowY: cs.overflowY };
			});
			assert.equal(toolbarOverflow.overflowX, 'visible', 'Toolbar must not clip horizontal focus rings');
			assert.equal(toolbarOverflow.overflowY, 'visible', 'Toolbar must not clip vertical focus rings');

			// Tab through all toolbar buttons and verify each gets a visible focus ring without clipping
			// (macOS WebKit requires Alt+Tab to focus <button> controls by default).
			const tabKey = browserType.name() === 'webkit' ? 'Alt+Tab' : 'Tab';
			const focusedActions = new Set();
			for (let step = 0; step < 12 && focusedActions.size < 3; step++) {
				await page.keyboard.press(tabKey);
				const info = await page.evaluate(() => {
					const root = document.querySelector('#am-comments-root').shadowRoot;
					const active = root.activeElement;
					if (!active || !active.classList.contains('am-tool-btn')) return null;
					const cs = getComputedStyle(active);
					return {
						action: active.getAttribute('data-am-action'),
						focusVisible: active.matches(':focus-visible'),
						outlineStyle: cs.outlineStyle,
						outlineWidth: parseFloat(cs.outlineWidth),
						zIndex: cs.zIndex,
					};
				});
				if (info && info.action) {
					assert.equal(info.focusVisible, true, `Toolbar button ${info.action} must match :focus-visible on Tab`);
					assert.notEqual(info.outlineStyle, 'none', `Toolbar button ${info.action} must show outline`);
					assert.ok(info.outlineWidth >= 2, `Toolbar button ${info.action} outlineWidth must be >= 2px`);
					assert.equal(info.zIndex, '1', `Focused toolbar button ${info.action} must paint above siblings`);
					focusedActions.add(info.action);
				}
			}
			assert.equal(focusedActions.size, 3, 'All 3 toolbar buttons must be keyboard-reachable with visible focus rings');
			await ctx.close();
			results.toolbar_keyboard_focus_ring = 'PASS';
		}

		Object.assign(results, await runCommentBarRegressionChecks(browser, origin, sqlite, r2Map));

		// Optional full screenshot suite capture (Chromium only when SCREENSHOT_DIR is set)
		if (shotDir) {
			fs.mkdirSync(shotDir, { recursive: true });
			// Desktop screenshots (1280x800): browse, comment-composer, panel, print
			const dCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
			const dPage = await dCtx.newPage();
			await dPage.goto(`${origin}/content/showcase-deck/`, { waitUntil: 'networkidle' });
			await dPage.locator('#am-comments-root >> [data-am-pin-number="1"]').waitFor({ state: 'visible' });
			await dPage.evaluate(() => {
				localStorage.setItem('am-comments:reviewer-name', 'Maya Chen');
			});
			await dPage.reload({ waitUntil: 'networkidle' });
			await dPage.locator('#am-comments-root >> [data-am-pin-number="1"]').waitFor({ state: 'visible' });
			await dPage.screenshot({ path: path.join(shotDir, 'desktop-browse.png') });

			// Desktop comment composer
			await dPage.locator('#am-comments-root >> [data-am-action="toggle-comment-mode"]').click();
			await dPage.mouse.click(480, 320);
			await dPage.locator('#am-comments-root >> [data-am-composer-textarea]').fill('Tighten the KPI callout contrast against the metric card.');
			await dPage.screenshot({ path: path.join(shotDir, 'desktop-comment-composer.png') });
			await dPage.locator('#am-comments-root >> [data-am-action="cancel-composer"]').click();

			// Desktop panel (open, resolved, and "Left on an earlier version")
			await dPage.locator('#am-comments-root >> [data-am-action="toggle-panel"]').click();
			await dPage.locator('#am-comments-root >> .am-panel').waitFor({ state: 'visible' });
			await dPage.screenshot({ path: path.join(shotDir, 'desktop-panel.png') });

			// Desktop print (@media print hides #am-comments-root)
			await dPage.emulateMedia({ media: 'print' });
			await dPage.waitForTimeout(100);
			await dPage.screenshot({ path: path.join(shotDir, 'desktop-print.png') });
			await dCtx.close();

			// Phone screenshots (400x844): browse, comment-composer, panel
			const pCtx = await browser.newContext({ viewport: { width: 400, height: 844 } });
			const pPage = await pCtx.newPage();
			await pPage.goto(`${origin}/content/showcase-deck/`, { waitUntil: 'networkidle' });
			await pPage.evaluate(() => {
				localStorage.setItem('am-comments:reviewer-name', 'Maya Chen');
			});
			await pPage.reload({ waitUntil: 'networkidle' });
			await pPage.locator('#am-comments-root >> [data-am-pin-number="1"]').waitFor({ state: 'visible' });
			await pPage.screenshot({ path: path.join(shotDir, 'phone-browse.png') });

			await pPage.locator('#am-comments-root >> [data-am-action="toggle-comment-mode"]').click();
			await pPage.mouse.click(200, 280);
			await pPage.locator('#am-comments-root >> [data-am-composer-textarea]').fill('Check line wrap on mobile headline.');
			await pPage.screenshot({ path: path.join(shotDir, 'phone-comment-composer.png') });
			await pPage.locator('#am-comments-root >> [data-am-action="cancel-composer"]').click();

			await pPage.locator('#am-comments-root >> [data-am-action="toggle-panel"]').click();
			await pPage.locator('#am-comments-root >> .am-panel').waitFor({ state: 'visible' });
			await pPage.screenshot({ path: path.join(shotDir, 'phone-panel.png') });
			await pCtx.close();
		}
	} finally {
		await browser.close();
	}
	return results;
}

async function main() {
	const pw = await loadPlaywright();
	const { sqlite, db } = await createRealSqliteD1();
	const r2Map = new Map();
	const serverHooks = { intercept: null, db };

	const pwA = await hashPresentationPassword('Alpha-Cedar-Flint1!');
	const pwB = await hashPresentationPassword('Bravo-Maple-Stone2!');

	seedDeck(sqlite, 'deck-a', { username: 'alpha-viewer', password: pwA, commentsEnabled: 1 });
	r2Map.set('content/deck-a/index.html', { body: '<!doctype html><html><body><section class="slide"><h1>Deck A</h1></section></body></html>', httpEtag: '"da1"' });
	r2Map.set('content/deck-a/pages/detail.html', { body: '<!doctype html><html><body><section class="slide"><h1>Deck A Nested</h1></section></body></html>', httpEtag: '"da2"' });

	seedDeck(sqlite, 'deck-b', { username: 'bravo-viewer', password: pwB, commentsEnabled: 1 });
	r2Map.set('content/deck-b/index.html', { body: '<!doctype html><html><body><section class="slide"><h1>Deck B</h1></section></body></html>', httpEtag: '"db1"' });

	// Background refresh deck + 15 pre-seeded comments so panel scrolls past 420px
	seedDeck(sqlite, 'h1-deck', { commentsEnabled: 1 });
	r2Map.set('content/h1-deck/index.html', {
		body: `<!doctype html><html><body>
			<section class="slide"><h1>Slide One</h1><p id="h1-s1-text">Main body text for background refresh test.</p></section>
			<script>
				window.__slideAdvanceCount = 0;
				document.addEventListener('keydown', (e) => { if (e.key === ' ' || e.key === 'ArrowRight') window.__slideAdvanceCount++; });
			</script></body></html>`,
		httpEtag: '"h1-etag"',
	});
	const insertComment = sqlite.prepare(
		`INSERT INTO comments (id, slug, comment_number, author_name, author_key_hash, body, page_path, slide_index, slide_title, quote, pos_x, pos_y, file_etag, created_at, resolved_at, resolved_by)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
	);
	const keyHash = 'a'.repeat(64);
	for (let i = 1; i <= 15; i++) {
		insertComment.run(
			`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
			'h1-deck', i, `Reviewer ${i}`, keyHash, `Comment body number ${i} with enough copy to fill panel height.`,
			'index.html', 0, 'Slide One', null, 0.2, 0.2, '"h1-etag"', Date.now() - i * 1000, null, null
		);
	}
	sqlite.prepare('UPDATE presentations SET comment_seq = 15 WHERE slug = ?').run('h1-deck');

	// Animated fading deck + late image
	seedDeck(sqlite, 'anim-deck', { commentsEnabled: 1 });
	r2Map.set('content/anim-deck/index.html', {
		body: `<!doctype html><html><head><style>
			body{margin:0;font-family:system-ui,sans-serif;}
			.deck{position:relative;min-height:500px;}
			section.slide{position:absolute;inset:0;padding:40px;opacity:0;pointer-events:none;transition:opacity 0.4s ease;}
			section.slide.active{opacity:1;pointer-events:auto;}
		</style></head><body>
			<button id="go-slide-2" type="button" onclick="document.getElementById('as1').classList.remove('active');document.getElementById('as2').classList.add('active')">Next</button>
			<div id="anim-top-spacer"></div>
			<div class="deck">
				<section id="as1" class="slide active"><h1>Fade Slide 1</h1><p>First fade slide</p></section>
				<section id="as2" class="slide"><h1>Fade Slide 2</h1><p>Second fade slide</p></section>
			</div></body></html>`,
		httpEtag: '"anim-1"',
	});
	insertComment.run('11111111-1111-4111-8111-000000000001', 'anim-deck', 1, 'Anim', keyHash, 'On fade 1', 'index.html', 0, 'Fade Slide 1', null, 0.3, 0.5, '"anim-1"', Date.now(), null, null);
	insertComment.run('11111111-1111-4111-8111-000000000002', 'anim-deck', 2, 'Anim', keyHash, 'On fade 2', 'index.html', 1, 'Fade Slide 2', null, 0.4, 0.5, '"anim-1"', Date.now(), null, null);
	sqlite.prepare('UPDATE presentations SET comment_seq = 2 WHERE slug = ?').run('anim-deck');

	// Stale GET race deck
	seedDeck(sqlite, 'race-deck', { commentsEnabled: 1 });
	r2Map.set('content/race-deck/index.html', {
		body: '<!doctype html><html><body><section class="slide"><h1>Race Deck</h1><p id="race-p">Race content</p></section></body></html>',
		httpEtag: '"race-1"',
	});

	// html, body { height: 100% } report (no slides)
	seedDeck(sqlite, 'report-deck', { commentsEnabled: 1 });
	r2Map.set('content/report-deck/index.html', {
		body: `<!doctype html><html><head><style>html,body{height:100%;margin:0;font-family:system-ui,sans-serif;} .report{height:2400px;padding:32px;background:linear-gradient(#f8fafc,#dbeafe);}</style></head>
			<body><div class="report"><h1>Annual Report</h1><p style="margin-top:1800px">Deep paragraph</p></div></body></html>`,
		httpEtag: '"rep-1"',
	});

	// Nav dots + moved heading + click-to-advance deck
	seedDeck(sqlite, 'navdots-deck', { commentsEnabled: 1 });
	r2Map.set('content/navdots-deck/index.html', {
		body: `<!doctype html><html><body>
			<nav><button data-slide="0">1</button><button data-slide="1">2</button><button data-slide="2">3</button></nav>
			<section class="slide"><h1>Intro Cover</h1><p id="nd-slide-1-p">Slide one text</p></section>
			<section class="slide"><h2>Agenda</h2></section>
			<section class="slide"><h2>Alpha</h2></section>
			<script>
				window.__clickAdvance = 0;
				document.addEventListener('click', () => window.__clickAdvance++);
				document.addEventListener('pointerdown', () => window.__clickAdvance++);
			</script></body></html>`,
		httpEtag: '"nd-v2"',
	});
	insertComment.run('22222222-2222-4222-8222-000000000001', 'navdots-deck', 1, 'Casey', keyHash, 'Moved Alpha comment', 'index.html', 0, 'Alpha', null, 0.5, 0.5, '"nd-v1"', Date.now(), null, null);
	sqlite.prepare('UPDATE presentations SET comment_seq = 1 WHERE slug = ?').run('navdots-deck');

	// Draft safety deck (with a cross-page comment #1 on pages/other.html)
	seedDeck(sqlite, 'm6-deck', { commentsEnabled: 1 });
	r2Map.set('content/m6-deck/index.html', {
		body: '<!doctype html><html><body><section class="slide"><h1>Draft Safety Deck</h1><p id="m6-p">Draft safety test</p></section></body></html>',
		httpEtag: '"m6-1"',
	});
	r2Map.set('content/m6-deck/pages/other.html', {
		body: '<!doctype html><html><body><section class="slide"><h1>Other Page</h1></section></body></html>',
		httpEtag: '"m6-2"',
	});
	insertComment.run('33333333-3333-4333-8333-000000000001', 'm6-deck', 1, 'Other', keyHash, 'Comment on other page', 'pages/other.html', 0, 'Other Page', null, 0.5, 0.5, '"m6-2"', Date.now(), null, null);
	sqlite.prepare('UPDATE presentations SET comment_seq = 1 WHERE slug = ?').run('m6-deck');

	// Multi-tab sync deck
	seedDeck(sqlite, 'tabs-deck', { commentsEnabled: 1 });
	r2Map.set('content/tabs-deck/index.html', {
		body: '<!doctype html><html><body><section class="slide"><h1>Tabs Deck</h1><p id="tabs-p">Multi-tab own IDs</p></section></body></html>',
		httpEtag: '"tabs-1"',
	});

	// Tall 4000px sections deck
	seedDeck(sqlite, 'tall-deck', { commentsEnabled: 1 });
	r2Map.set('content/tall-deck/index.html', {
		body: `<!doctype html><html><head><style>body{margin:0;} section.slide{height:4000px;padding:40px;border-bottom:1px solid #ccc;}</style></head>
			<body><section class="slide"><h1>Tall 1</h1></section><section class="slide"><h1>Tall 2</h1></section></body></html>`,
		httpEtag: '"tall-1"',
	});
	insertComment.run('44444444-4444-4444-8444-000000000001', 'tall-deck', 1, 'Tall', keyHash, 'Near top of tall slide 2', 'index.html', 1, 'Tall 2', null, 0.4, 0.05, '"tall-1"', Date.now(), null, null);
	sqlite.prepare('UPDATE presentations SET comment_seq = 1 WHERE slug = ?').run('tall-deck');

	// 80-char unbroken author & resolver name deck
	seedDeck(sqlite, 'longname-deck', { commentsEnabled: 1 });
	r2Map.set('content/longname-deck/index.html', {
		body: '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;padding:24px;font-family:system-ui,sans-serif;"><section class="slide"><h1>Long Name Stress Test</h1><p id="long-p">Checks wrapping at 400px phone width.</p></section></body></html>',
		httpEtag: '"long-1"',
	});
	const longAuthor = 'ReviewerWithAnExtremelyLongUnbrokenSingleTokenNameToVerifyMobileWrappingAt400PxX';
	const longResolver = 'ResolverWithAnExtremelyLongUnbrokenSingleTokenNameToVerifyStatusPillWrappingNowX';
	insertComment.run('55555555-5555-4555-8555-000000000001', 'longname-deck', 1, longAuthor, keyHash, 'Verifying zero horizontal overflow when both author and resolver names hit the 80-character limit.', 'index.html', 0, 'Long Name Stress Test', null, 0.4, 0.4, '"long-1"', Date.now(), Date.now(), longResolver);
	sqlite.prepare('UPDATE presentations SET comment_seq = 1 WHERE slug = ?').run('longname-deck');

	// Cross-origin <base href> deck
	seedDeck(sqlite, 'basehref-deck', { commentsEnabled: 1 });
	r2Map.set('content/basehref-deck/index.html', {
		body: '<!doctype html><html><head><base href="http://cdn.invalid/assets/"></head><body><section class="slide"><h1>Base Href Deck</h1></section></body></html>',
		httpEtag: '"base-1"',
	});

	// Disable comments + missing target page deck
	seedDeck(sqlite, 'l6l8-deck', { commentsEnabled: 1 });
	r2Map.set('content/l6l8-deck/index.html', {
		body: '<!doctype html><html><body><section class="slide"><h1>Disable & Missing Page</h1></section></body></html>',
		httpEtag: '"l6l8-1"',
	});
	insertComment.run('66666666-6666-4666-8666-000000000001', 'l6l8-deck', 1, 'Tester', keyHash, 'Active pin', 'index.html', 0, 'Disable & Missing Page', null, 0.4, 0.4, '"l6l8-1"', Date.now(), null, null);
	insertComment.run('66666666-6666-4666-8666-000000000002', 'l6l8-deck', 2, 'Tester', keyHash, 'Points to deleted page', 'pages/gone.html', 0, 'Deleted Page', null, 0.4, 0.4, '"gone-1"', Date.now(), null, null);
	sqlite.prepare('UPDATE presentations SET comment_seq = 2 WHERE slug = ?').run('l6l8-deck');

	// Stacked, scrolling, and animated decks:
	// 13a. Stacked fading deck (opacity:0 Slide 1 stacked on top of visible Slide 2)
	seedDeck(sqlite, 'stackfade-deck', { commentsEnabled: 1 });
	r2Map.set('content/stackfade-deck/index.html', {
		body: `<!doctype html><html><head><style>
			body{margin:0;} .wrap{position:relative;height:600px;}
			section.slide{position:absolute;inset:0;padding:40px;}
			#sf1{opacity:0;z-index:2;} #sf2{opacity:1;z-index:1;}
		</style></head><body><div class="wrap">
			<section id="sf1" class="slide"><h1>Invisible Stacked Slide 1</h1><p>Should not catch pin</p></section>
			<section id="sf2" class="slide"><h1>Visible Stacked Slide 2</h1><p>Should receive pin</p></section>
		</div></body></html>`,
		httpEtag: '"sf-1"',
	});

	// 13b. Scrolling <body> report (`html, body { height: 100%; overflow-x: hidden }`)
	seedDeck(sqlite, 'bodyscroll-deck', { commentsEnabled: 1 });
	r2Map.set('content/bodyscroll-deck/index.html', {
		body: `<!doctype html><html><head><style>
			html,body{height:100%;margin:0;overflow-x:hidden;font-family:system-ui,sans-serif;}
			.tall-report{height:4000px;padding:32px;background:linear-gradient(#f8fafc,#dbeafe);}
		</style></head><body><div class="tall-report"><h1>Body Scrolling Report</h1></div></body></html>`,
		httpEtag: '"bs-1"',
	});

	// 13c. Inner scrolling <main> container with slides
	seedDeck(sqlite, 'mainscroll-deck', { commentsEnabled: 1 });
	r2Map.set('content/mainscroll-deck/index.html', {
		body: `<!doctype html><html><head><style>
			html,body{height:100%;margin:0;overflow:hidden;}
			main{height:100vh;overflow-y:auto;}
			section.slide{height:1400px;padding:40px;border-bottom:1px solid #cbd5e1;}
		</style></head><body><main>
			<section class="slide"><h1>Main Slide 1</h1></section>
			<section class="slide"><h1>Main Slide 2</h1></section>
			<section class="slide"><h1>Main Slide 3</h1></section>
		</main></body></html>`,
		httpEtag: '"ms-1"',
	});
	insertComment.run('77777777-7777-4777-8777-000000000001', 'mainscroll-deck', 1, 'MainUser', keyHash, 'On Main Slide 3', 'index.html', 2, 'Main Slide 3', null, 0.4, 0.2, '"ms-1"', Date.now(), null, null);
	sqlite.prepare('UPDATE presentations SET comment_seq = 1 WHERE slug = ?').run('mainscroll-deck');

	// 14. Live-updating counter deck + touch target
	seedDeck(sqlite, 'livecounter-deck', { commentsEnabled: 1 });
	r2Map.set('content/livecounter-deck/index.html', {
		body: `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head>
		<body style="margin:0;padding:24px;font-family:system-ui,sans-serif;">
			<section class="slide" style="min-height:900px;">
				<h1>Live Counter Deck</h1>
				<p id="lc-copy">Counter: <span id="lc-num">0</span></p>
			</section>
			<script>
				let n = 0;
				setInterval(() => {
					n++;
					const el = document.getElementById('lc-num');
					if (el) { el.textContent = String(n); el.className = 'tick-' + (n % 2); }
				}, 40);
			</script></body></html>`,
		httpEtag: '"lc-1"',
	});
	insertComment.run('88888888-8888-4888-8888-000000000001', 'livecounter-deck', 1, 'LiveUser', keyHash, 'Clickable pin', 'index.html', 0, 'Live Counter Deck', null, 0.5, 0.25, '"lc-1"', Date.now(), null, null);
	sqlite.prepare('UPDATE presentations SET comment_seq = 1 WHERE slug = ?').run('livecounter-deck');

	// 15a. Edit-filter & delayed storage deck
	seedDeck(sqlite, 'editfilter-deck', { commentsEnabled: 1 });
	r2Map.set('content/editfilter-deck/index.html', {
		body: '<!doctype html><html><body><section class="slide"><h1>Edit Filter Deck</h1><p id="ef-p">Paragraph</p></section></body></html>',
		httpEtag: '"ef-1"',
	});

	// 15b. 2-second CSS translation + zero-preheight late image deck
	seedDeck(sqlite, 'longanim-deck', { commentsEnabled: 1 });
	r2Map.set('content/longanim-deck/index.html', {
		body: `<!doctype html><html><head><style>
			body{margin:0;}
			#la-slide{width:400px;height:300px;background:#f8fafc;padding:24px;transform:translateX(0px);transition:transform 2s linear;}
			#la-slide.moved{transform:translateX(400px);}
		</style></head><body>
			<button id="start-2s-move" type="button" onclick="document.getElementById('la-slide').classList.add('moved')">Move 2s</button>
			<div id="la-img-host"></div>
			<section id="la-slide" class="slide"><h1>Long Anim Slide</h1></section>
		</body></html>`,
		httpEtag: '"la-1"',
	});
	insertComment.run('99999999-9999-4999-8999-000000000001', 'longanim-deck', 1, 'AnimUser', keyHash, 'Follows 2s move', 'index.html', 0, 'Long Anim Slide', null, 0.5, 0.5, '"la-1"', Date.now(), null, null);
	sqlite.prepare('UPDATE presentations SET comment_seq = 1 WHERE slug = ?').run('longanim-deck');

	// Additional layout and interaction decks:
	// 16a. Wide overflow-x:auto table & scrolling <pre> inside ordinary report
	seedDeck(sqlite, 'tablepre-deck', { commentsEnabled: 1 });
	r2Map.set('content/tablepre-deck/index.html', {
		body: `<!doctype html><html><head><style>
			body{margin:0;padding:24px;font-family:system-ui,sans-serif;}
			.spacer{height:1100px;}
			.tbl-wrap{overflow-x:auto;width:800px;border:1px solid #cbd5e1;margin:24px 0;}
			table{width:1800px;border-collapse:collapse;}
			td{padding:16px;border:1px solid #cbd5e1;}
			#tp-pre{overflow:auto;width:500px;height:180px;background:#f8fafc;border:1px solid #cbd5e1;padding:12px;}
		</style></head><body>
			<div class="spacer"><h1>Long Technical Report</h1></div>
			<pre id="tp-pre">${'line of sample code output for scrolling pre test\n'.repeat(40)}</pre>
			<div class="tbl-wrap"><table><tr><td id="tp-table-cell">Wide Metric Column A</td><td>Wide Metric Column B</td><td>Wide Metric Column C</td></tr></table></div>
			<div class="spacer"></div>
		</body></html>`,
		httpEtag: '"tp-1"',
	});

	// 16b. Nested `#app > .content` app-shell scroller
	seedDeck(sqlite, 'appshell-deck', { commentsEnabled: 1 });
	r2Map.set('content/appshell-deck/index.html', {
		body: `<!doctype html><html><head><style>
			html,body{height:100%;margin:0;overflow:hidden;font-family:system-ui,sans-serif;}
			#app{display:flex;height:100vh;}
			.sidebar{width:220px;background:#0f172a;color:#fff;padding:20px;}
			#app > .content{flex:1;height:100vh;overflow-y:auto;padding:24px;}
			.inner{height:3200px;background:linear-gradient(#f8fafc,#dbeafe);padding:24px;}
		</style></head><body><div id="app"><aside class="sidebar">Nav</aside><div class="content"><div class="inner"><h1>App Shell Report</h1></div></div></div></body></html>`,
		httpEtag: '"as-1"',
	});

	// 16c-1. `html, body { height: 100% } body { overflow-x: hidden }` -> window scrolls
	seedDeck(sqlite, 'winscroll-deck', { commentsEnabled: 1 });
	r2Map.set('content/winscroll-deck/index.html', {
		body: `<!doctype html><html><head><style>
			html,body{height:100%;margin:0;}
			body{overflow-x:hidden;font-family:system-ui,sans-serif;}
			.tall{height:4000px;padding:32px;background:linear-gradient(#fff,#f8fafc);}
		</style></head><body><div class="tall"><h1>Window Scrolling Report</h1></div></body></html>`,
		httpEtag: '"ws-1"',
	});

	// 16c-2. `html, body { height: 100%; overflow-x: hidden; padding: 24px }` -> body scrolls with padding
	seedDeck(sqlite, 'padbody-deck', { commentsEnabled: 1 });
	r2Map.set('content/padbody-deck/index.html', {
		body: `<!doctype html><html><head><style>
			html,body{height:100%;margin:0;overflow-x:hidden;padding:24px;font-family:system-ui,sans-serif;}
			.tall{height:3600px;background:linear-gradient(#f8fafc,#cbd5e1);}
		</style></head><body><div class="tall"><h1>Padded Body Scroller</h1></div></body></html>`,
		httpEtag: '"pb-1"',
	});

	// 16d-1. Sideways-scrolling horizontal container deck
	seedDeck(sqlite, 'sideways-scroll-deck', { commentsEnabled: 1 });
	r2Map.set('content/sideways-scroll-deck/index.html', {
		body: `<!doctype html><html><head><style>
			html,body{margin:0;height:100%;overflow:hidden;}
			#h-track{display:flex;width:100vw;height:100vh;overflow-x:auto;overflow-y:hidden;}
			section.slide{flex:0 0 1200px;height:100vh;padding:40px;box-sizing:border-box;border-right:1px solid #cbd5e1;}
		</style></head><body><div id="h-track">
			<section class="slide"><h1>Horizontal 1</h1></section>
			<section class="slide"><h1>Horizontal 2</h1></section>
			<section class="slide"><h1>Horizontal 3</h1></section>
		</div></body></html>`,
		httpEtag: '"hs-1"',
	});
	insertComment.run('aaaa1111-1111-4111-8111-000000000001', 'sideways-scroll-deck', 1, 'HorizUser', keyHash, 'On Horizontal 3', 'index.html', 2, 'Horizontal 3', null, 0.5, 0.5, '"hs-1"', Date.now(), null, null);
	sqlite.prepare('UPDATE presentations SET comment_seq = 1 WHERE slug = ?').run('sideways-scroll-deck');

	// 16d-2. CSS-transform sideways track deck (overflow:hidden viewport)
	seedDeck(sqlite, 'sideways-track-deck', { commentsEnabled: 1 });
	r2Map.set('content/sideways-track-deck/index.html', {
		body: `<!doctype html><html><head><style>
			html,body{margin:0;height:100%;overflow:hidden;}
			.viewport{width:100vw;height:100vh;overflow:hidden;}
			.track{display:flex;width:200vw;height:100vh;transform:translateX(0);}
			section.slide{flex:0 0 100vw;height:100vh;padding:40px;box-sizing:border-box;}
		</style></head><body><div class="viewport"><div class="track">
			<section class="slide"><h1>Track Slide 1</h1></section>
			<section class="slide"><h1>Track Slide 2</h1></section>
		</div></div></body></html>`,
		httpEtag: '"st-1"',
	});
	insertComment.run('aaaa2222-2222-4222-8222-000000000001', 'sideways-track-deck', 1, 'TrackUser', keyHash, 'On off-screen Track Slide 2', 'index.html', 1, 'Track Slide 2', null, 0.5, 0.5, '"st-1"', Date.now(), null, null);
	sqlite.prepare('UPDATE presentations SET comment_seq = 1 WHERE slug = ?').run('sideways-track-deck');

	// 17a. One-at-a-time <div data-slide> with <blockquote>-only hidden slides
	seedDeck(sqlite, 'dataslide-deck', { commentsEnabled: 1 });
	r2Map.set('content/dataslide-deck/index.html', {
		body: `<!doctype html><html><head><style>
			body{margin:0;padding:32px;font-family:system-ui,sans-serif;}
			[data-slide]{display:none;min-height:500px;padding:32px;}
			[data-slide].active{display:block;}
		</style></head><body>
			<div data-slide="1"><blockquote>Hidden quote slide one</blockquote></div>
			<div data-slide="2"><span>Hidden span slide two</span></div>
			<div data-slide="3" class="active"><h1>Active Slide Three</h1><p id="ds-s3-p">Slide three content</p></div>
			<script>
				window.__dsAdvance = 0;
				document.addEventListener('keydown', (e) => { if (e.key === 'ArrowRight' || e.key === ' ') window.__dsAdvance++; });
			</script></body></html>`,
		httpEtag: '"ds-1"',
	});

	// 17c. Focus & scrollTop deck
	seedDeck(sqlite, 'focus-deck', { commentsEnabled: 1 });
	r2Map.set('content/focus-deck/index.html', {
		body: '<!doctype html><html><body><section class="slide"><h1>Focus Deck</h1><p id="fc-p">Focus test target</p></section></body></html>',
		httpEtag: '"fc-1"',
	});

	// 18a/b. Surgical fixes deck
	seedDeck(sqlite, 'surg-deck', { commentsEnabled: 1 });
	r2Map.set('content/surg-deck/index.html', {
		body: '<!doctype html><html><body><section class="slide"><h1>Surgical Deck</h1><p id="sg-p">Surgical test target</p></section></body></html>',
		httpEtag: '"sg-1"',
	});

	// 18c. Touch pointerdown/touchstart-to-advance deck
	seedDeck(sqlite, 'touchadvance-deck', { commentsEnabled: 1 });
	r2Map.set('content/touchadvance-deck/index.html', {
		body: `<!doctype html><html><body><section class="slide"><h1>Touch Advance Deck</h1><p id="ta-p">Touch target</p></section>
			<script>
				window.__touchAdvance = 0;
				document.addEventListener('pointerdown', () => window.__touchAdvance++);
				document.addEventListener('touchstart', () => window.__touchAdvance++);
			</script></body></html>`,
		httpEtag: '"ta-1"',
	});

	// 18e. Idle timer-started element.animate() deck
	seedDeck(sqlite, 'waapi-deck', { commentsEnabled: 1 });
	r2Map.set('content/waapi-deck/index.html', {
		body: `<!doctype html><html><head><style>
			body{margin:0;padding:24px;}
			#wa-slide{width:400px;height:300px;background:#f8fafc;padding:24px;}
		</style></head><body>
			<section id="wa-slide" class="slide"><h1>WAAPI Slide</h1></section>
			<script>
				window.startIdleAnimation = () => setTimeout(() => {
					const el = document.getElementById('wa-slide');
					el.animate([{ transform: 'translateX(0px)' }, { transform: 'translateX(300px)' }], { duration: 700, fill: 'forwards' });
				}, 50);
			</script></body></html>`,
		httpEtag: '"wa-1"',
	});
	insertComment.run('aaaa3333-3333-4333-8333-000000000001', 'waapi-deck', 1, 'WaapiUser', keyHash, 'Tracks idle WAAPI', 'index.html', 0, 'WAAPI Slide', null, 0.5, 0.5, '"wa-1"', Date.now(), null, null);
	sqlite.prepare('UPDATE presentations SET comment_seq = 1 WHERE slug = ?').run('waapi-deck');

	// Showcase deck for polished desktop & phone visual evidence screenshots (100% invented sample data)
	seedDeck(sqlite, 'showcase-deck', { commentsEnabled: 1 });
	r2Map.set('content/showcase-deck/index.html', {
		body: `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>
			*{box-sizing:border-box;}
			body{margin:0;font-family:system-ui,-apple-system,sans-serif;background:#f8fafc;color:#0f172a;}
			section.slide{min-height:100vh;padding:56px 48px;display:flex;flex-direction:column;justify-content:center;gap:24px;border-bottom:1px solid #e2e8f0;}
			.eyebrow{display:inline-block;background:#0f172a;color:#ffffff;border-radius:6px;font-size:12px;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;padding:6px 10px;width:fit-content;}
			h1{margin:0;font-size:44px;line-height:1.1;letter-spacing:-0.02em;max-width:720px;}
			p.lead{margin:0;font-size:18px;line-height:1.55;max-width:620px;color:#334155;}
			.grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px;max-width:860px;}
			.card{background:#fff;border:1px solid #e2e8f0;border-radius:8px;padding:20px;}
			.kpi{font-size:32px;font-weight:700;color:#0f172a;margin:0 0 6px;}
			.lbl{font-size:13px;color:#475569;margin:0;}
			@media (max-width:600px){section.slide{padding:28px 20px 96px;} h1{font-size:28px;} .grid{grid-template-columns:1fr;}}
		</style></head><body>
			<section class="slide">
				<span class="eyebrow">Q4 Product Review · Sample Deck</span>
				<h1>Shared Review &amp; Slide Annotation Rollout</h1>
				<p class="lead">Reviewers leave pinned notes directly on slides, track open items, and collaborate across public or password-protected decks.</p>
				<div class="grid">
					<div class="card"><p class="kpi">98.4%</p><p class="lbl">On-time milestone completion</p></div>
					<div class="card"><p class="kpi">14 days</p><p class="lbl">Average review cycle time</p></div>
					<div class="card"><p class="kpi">3 teams</p><p class="lbl">Design, strategy, and operations</p></div>
				</div>
			</section>
		</body></html>`,
		httpEtag: '"show-v2"',
	});
	insertComment.run('bbbb1111-1111-4111-8111-000000000001', 'showcase-deck', 1, 'Jordan Park', keyHash, 'Swap the Q4 headline to highlight the regional launch timeline.', 'index.html', 0, 'Shared Review & Slide Annotation Rollout', 'Shared Review & Slide Annotation Rollout', 0.34, 0.28, '"show-v2"', Date.now() - 3600000, null, null);
	insertComment.run('bbbb2222-2222-4222-8222-000000000002', 'showcase-deck', 2, 'Maya Chen', keyHash, 'Confirmed the 98.4% milestone metric against the quarterly ledger.', 'index.html', 0, 'Shared Review & Slide Annotation Rollout', '98.4%', 0.22, 0.64, '"show-v2"', Date.now() - 7200000, Date.now() - 1800000, 'Jordan Park');
	insertComment.run('bbbb3333-3333-4333-8333-000000000003', 'showcase-deck', 3, 'Sam Rivera', keyHash, 'Keep the appendix staffing breakdown aligned with the revised budget table.', 'index.html', 1, 'Archived Appendix Staffing', null, 0.5, 0.5, '"show-v1"', Date.now() - 10800000, null, null);
	sqlite.prepare('UPDATE presentations SET comment_seq = 3 WHERE slug = ?').run('showcase-deck');

	const server = createRealHandlerServer(sqlite, db, r2Map, serverHooks);
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const origin = `http://127.0.0.1:${server.address().port}`;

	try {
		const chromiumAuth = await runAuthMatrix(pw.chromium, origin);
		const webkitAuth = await runAuthMatrix(pw.webkit, origin);
		const chromiumBar = await runCommentBarBrowserChecks(pw.chromium, origin, sqlite, r2Map, serverHooks);

		// Reset mutable test decks for clean WebKit run
		sqlite.prepare('UPDATE presentations SET comments_enabled = 1 WHERE slug = ?').run('l6l8-deck');
		sqlite.prepare("DELETE FROM comments WHERE slug IN ('race-deck','report-deck','tabs-deck','stackfade-deck','bodyscroll-deck','editfilter-deck','tablepre-deck','appshell-deck','winscroll-deck','padbody-deck','dataslide-deck','focus-deck','surg-deck')").run();
		sqlite.prepare("DELETE FROM comments WHERE slug = 'navdots-deck' AND comment_number > 1").run();
		sqlite.prepare("DELETE FROM comments WHERE slug = 'm6-deck' AND comment_number > 1").run();
		sqlite.prepare("UPDATE presentations SET comment_seq = 0 WHERE slug IN ('race-deck','report-deck','tabs-deck','stackfade-deck','bodyscroll-deck','editfilter-deck','tablepre-deck','appshell-deck','winscroll-deck','padbody-deck','dataslide-deck','focus-deck','surg-deck')").run();
		sqlite.prepare("UPDATE presentations SET comment_seq = 1 WHERE slug IN ('navdots-deck','m6-deck')").run();

		const savedShotDir = process.env.SCREENSHOT_DIR;
		delete process.env.SCREENSHOT_DIR;
		const webkitBar = await runCommentBarBrowserChecks(pw.webkit, origin, sqlite, r2Map, serverHooks);
		if (savedShotDir) process.env.SCREENSHOT_DIR = savedShotDir;

		console.log(
			JSON.stringify(
				{
					chromium_auth: chromiumAuth,
					webkit_auth: webkitAuth,
					chromium_bar: chromiumBar,
					webkit_bar: webkitBar,
				},
				null,
				2
			)
		);
	} finally {
		server.close();
		sqlite.close();
	}
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
