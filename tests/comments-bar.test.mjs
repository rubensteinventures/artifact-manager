import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BAR_SOURCE = fs.readFileSync(path.join(rootDir, 'public/comments-bar.js'), 'utf8');

function createDeferred() {
	let resolve;
	let reject;
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function flushMicrotasks(turns = 10) {
	return new Promise((resolve) => {
		let left = turns;
		function step() {
			if (--left <= 0) resolve();
			else setImmediate(step);
		}
		setImmediate(step);
	});
}

function createMemoryStorage(backingMap = new Map()) {
	return {
		_map: backingMap,
		getItem(k) {
			return backingMap.has(String(k)) ? backingMap.get(String(k)) : null;
		},
		setItem(k, v) {
			backingMap.set(String(k), String(v));
		},
		removeItem(k) {
			backingMap.delete(String(k));
		},
	};
}

function matchSimpleSelector(node, selector) {
	if (!node || node.nodeType !== 1) return false;
	const parts = selector.split(',').map((s) => s.trim()).filter(Boolean);
	for (const part of parts) {
		if (matchSingleSelector(node, part)) return true;
	}
	return false;
}

function matchSingleSelector(node, sel) {
	if (sel === '*') return node.nodeType === 1;
	// Descendant / child combinators (e.g. `main > section`, `body > section`, `[a="1"] [b="2"]`)
	if (sel.includes('>')) {
		const [parentSel, childSel] = sel.split('>').map((s) => s.trim());
		return (
			matchSingleSelector(node, childSel) &&
			Boolean(node.parentElement) &&
			matchSingleSelector(node.parentElement, parentSel)
		);
	}
	if (sel.includes(' ')) {
		const segs = sel.split(/\s+/).filter(Boolean);
		if (!matchSingleSelector(node, segs[segs.length - 1])) return false;
		let cur = node.parentElement;
		let idx = segs.length - 2;
		while (cur && idx >= 0) {
			if (matchSingleSelector(cur, segs[idx])) idx--;
			cur = cur.parentElement;
		}
		return idx < 0;
	}

	let rest = sel;
	// Tag prefix
	const tagMatch = rest.match(/^([a-zA-Z0-9_-]+)/);
	if (tagMatch) {
		if (node.tagName !== tagMatch[1].toUpperCase()) return false;
		rest = rest.slice(tagMatch[0].length);
	}
	// ID, class, attribute tokens
	while (rest.length > 0) {
		if (rest.startsWith('#')) {
			const m = rest.match(/^#([a-zA-Z0-9_-]+)/);
			if (!m || node.id !== m[1]) return false;
			rest = rest.slice(m[0].length);
		} else if (rest.startsWith('.')) {
			const m = rest.match(/^\.([a-zA-Z0-9_-]+)/);
			if (!m || !node.classList.contains(m[1])) return false;
			rest = rest.slice(m[0].length);
		} else if (rest.startsWith('[')) {
			const m = rest.match(/^\[([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/);
			if (!m) return false;
			const attrName = m[1];
			const expected = m[2] ?? m[3] ?? m[4];
			if (!node.hasAttribute(attrName)) return false;
			if (expected !== undefined && node.getAttribute(attrName) !== expected) return false;
			rest = rest.slice(m[0].length);
		} else {
			return false;
		}
	}
	return true;
}

function createFakeDomHarness({
	origin = 'https://decks.example.com',
	href,
	slug = 'demo-deck',
	pagePath = 'index.html',
	etag = '"etag-v1"',
	fetchImpl,
	localStorageMap,
	throwStorage = false,
	innerWidth = 1280,
	innerHeight = 800,
	scrollX = 0,
	scrollY = 0,
	docScrollWidth = 1280,
	docScrollHeight = 800,
	confirmReturn = true,
} = {}) {
	let activeElement = null;
	const listenersMap = new WeakMap();

	function getListenerList(target, type, capture) {
		let byType = listenersMap.get(target);
		if (!byType) {
			byType = new Map();
			listenersMap.set(target, byType);
		}
		const key = `${type}:${capture ? 'cap' : 'bub'}`;
		let list = byType.get(key);
		if (!list) {
			list = [];
			byType.set(key, list);
		}
		return list;
	}

	function addEvent(target, type, fn, opts) {
		const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
		getListenerList(target, type, capture).push(fn);
	}

	function removeEvent(target, type, fn, opts) {
		const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
		const list = getListenerList(target, type, capture);
		const idx = list.indexOf(fn);
		if (idx >= 0) list.splice(idx, 1);
	}

	class FakeNode {
		constructor(nodeType, tagName = '') {
			this.nodeType = nodeType;
			this.tagName = tagName.toUpperCase();
			this.childNodes = [];
			this.parentNode = null;
			this._text = '';
			this.attributes = new Map();
			this.style = {
				setProperty(k, v) {
					this[k] = v;
				},
				removeProperty(k) {
					delete this[k];
				},
			};
			this.hidden = false;
			this.disabled = false;
			this.readOnly = false;
			this.value = '';
			this.scrollLeft = 0;
			this.scrollTop = 0;
			this.scrollWidth = 0;
			this.scrollHeight = 0;
			this.clientWidth = 0;
			this.clientHeight = 0;
			this._rect = { left: 0, top: 0, width: 1000, height: 600, right: 1000, bottom: 600 };
			this._computed = { display: 'block', visibility: 'visible', opacity: '1' };
			this._focusCalls = [];
			this.shadowRoot = null;
			this.host = null;
			this.classList = {
				add: (...cls) => {
					const cur = new Set(this.className.split(/\s+/).filter(Boolean));
					cls.forEach((c) => cur.add(c));
					this.className = [...cur].join(' ');
				},
				remove: (...cls) => {
					const cur = new Set(this.className.split(/\s+/).filter(Boolean));
					cls.forEach((c) => cur.delete(c));
					this.className = [...cur].join(' ');
				},
				contains: (c) => this.className.split(/\s+/).includes(c),
			};
		}

		get parentElement() {
			return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
		}

		get children() {
			return this.childNodes.filter((c) => c.nodeType === 1);
		}

		get isConnected() {
			let cur = this;
			while (cur) {
				if (cur === doc.documentElement || cur === doc) return true;
				cur = cur.parentNode || cur.host;
			}
			return false;
		}

		get firstChild() {
			return this.childNodes[0] ?? null;
		}

		get nextSibling() {
			if (!this.parentNode) return null;
			const idx = this.parentNode.childNodes.indexOf(this);
			return idx >= 0 ? this.parentNode.childNodes[idx + 1] ?? null : null;
		}

		get id() {
			return this.attributes.get('id') ?? '';
		}
		set id(v) {
			this.attributes.set('id', String(v));
		}

		get className() {
			return this.attributes.get('class') ?? '';
		}
		set className(v) {
			this.attributes.set('class', String(v));
		}

		get textContent() {
			if (this.nodeType === 3) return this._text;
			if (this.childNodes.length === 0) return this._text;
			return this.childNodes.map((c) => c.textContent).join('');
		}
		set textContent(v) {
			this.childNodes = [];
			this._text = String(v ?? '');
		}

		setAttribute(k, v) {
			this.attributes.set(k, String(v));
			if (k === 'hidden') this.hidden = true;
		}
		getAttribute(k) {
			return this.attributes.has(k) ? this.attributes.get(k) : null;
		}
		hasAttribute(k) {
			return this.attributes.has(k) || (k === 'hidden' && this.hidden);
		}
		removeAttribute(k) {
			this.attributes.delete(k);
			if (k === 'hidden') this.hidden = false;
		}

		appendChild(child) {
			if (child.parentNode) child.parentNode.removeChild(child);
			child.parentNode = this;
			this.childNodes.push(child);
			return child;
		}
		insertBefore(child, ref) {
			if (!ref) return this.appendChild(child);
			if (child.parentNode) child.parentNode.removeChild(child);
			const idx = this.childNodes.indexOf(ref);
			if (idx < 0) return this.appendChild(child);
			child.parentNode = this;
			this.childNodes.splice(idx, 0, child);
			return child;
		}
		removeChild(child) {
			const idx = this.childNodes.indexOf(child);
			if (idx >= 0) {
				this.childNodes.splice(idx, 1);
				child.parentNode = null;
				if (activeElement === child || child.contains(activeElement)) {
					activeElement = doc.body;
				}
			}
			return child;
		}
		contains(other) {
			let cur = other;
			while (cur) {
				if (cur === this) return true;
				cur = cur.parentNode;
			}
			return false;
		}
		matches(sel) {
			return matchSimpleSelector(this, sel);
		}
		closest(sel) {
			let cur = this;
			while (cur && cur.nodeType === 1) {
				if (matchSimpleSelector(cur, sel)) return cur;
				cur = cur.parentElement;
			}
			return null;
		}
		querySelectorAll(sel) {
			const out = [];
			const walk = (n) => {
				for (const c of n.childNodes) {
					if (c.nodeType === 1) {
						if (matchSimpleSelector(c, sel)) out.push(c);
						walk(c);
					}
				}
			};
			walk(this);
			return out;
		}
		querySelector(sel) {
			return this.querySelectorAll(sel)[0] ?? null;
		}
		getBoundingClientRect() {
			return { ...this._rect };
		}
		attachShadow() {
			const sr = new FakeNode(11, '#shadow-root');
			sr.host = this;
			Object.defineProperty(sr, 'activeElement', {
				get() {
					return activeElement && sr.contains(activeElement) ? activeElement : null;
				},
			});
			this.shadowRoot = sr;
			return sr;
		}
		focus(opts) {
			this._focusCalls.push(opts ?? null);
			activeElement = this;
		}
		blur() {
			if (activeElement === this) {
				activeElement = doc.body;
			}
		}
		scrollIntoView() {}
		addEventListener(type, fn, opts) {
			addEvent(this, type, fn, opts);
		}
		removeEventListener(type, fn, opts) {
			removeEvent(this, type, fn, opts);
		}
	}

	function dispatchEvent(target, type, props = {}) {
		const pathNodes = [];
		let cur = target;
		while (cur) {
			pathNodes.push(cur);
			if (cur.parentNode) cur = cur.parentNode;
			else if (cur.host) cur = cur.host;
			else break;
		}
		if (!pathNodes.includes(doc)) pathNodes.push(doc);
		if (!pathNodes.includes(win)) pathNodes.push(win);

		const ev = {
			type,
			target,
			defaultPrevented: false,
			propagationStopped: false,
			preventDefault() {
				this.defaultPrevented = true;
			},
			stopPropagation() {
				this.propagationStopped = true;
			},
			composedPath() {
				return [...pathNodes];
			},
			...props,
		};

		// Capture phase (window -> document -> ... -> target)
		for (let i = pathNodes.length - 1; i >= 0; i--) {
			const node = pathNodes[i];
			ev.currentTarget = node;
			for (const fn of [...getListenerList(node, type, true)]) {
				fn.call(node, ev);
			}
			if (ev.propagationStopped) return ev;
		}
		// Bubble phase (target -> ... -> document -> window)
		for (let i = 0; i < pathNodes.length; i++) {
			const node = pathNodes[i];
			ev.currentTarget = node;
			for (const fn of [...getListenerList(node, type, false)]) {
				fn.call(node, ev);
			}
			if (ev.propagationStopped) return ev;
		}
		return ev;
	}

	const docEl = new FakeNode(1, 'html');
	docEl.scrollWidth = docScrollWidth;
	docEl.scrollHeight = docScrollHeight;
	docEl.clientWidth = innerWidth;
	docEl.clientHeight = innerHeight;
	docEl._rect = { left: 0, top: 0, width: innerWidth, height: innerHeight, right: innerWidth, bottom: innerHeight };

	const head = new FakeNode(1, 'head');
	const body = new FakeNode(1, 'body');
	body.scrollWidth = docScrollWidth;
	body.scrollHeight = docScrollHeight;
	body._rect = { left: 0, top: 0, width: innerWidth, height: innerHeight, right: innerWidth, bottom: innerHeight };
	docEl.appendChild(head);
	docEl.appendChild(body);
	activeElement = body;

	const scriptEl = new FakeNode(1, 'script');
	scriptEl.src = `${origin}/comments-bar.js`;
	scriptEl.setAttribute('data-am-comments-slug', slug);
	scriptEl.setAttribute('data-am-comments-page', pagePath);
	scriptEl.setAttribute('data-am-comments-etag', etag);

	const intervals = new Map();
	let nextIntervalId = 1;
	let elementsFromPointImpl = () => [];
	let getAnimationsImpl = () => [];
	let notifyMutation;

	const doc = {
		nodeType: 9,
		readyState: 'complete',
		visibilityState: 'visible',
		documentElement: docEl,
		head,
		body,
		currentScript: scriptEl,
		fullscreenElement: null,
		get activeElement() {
			if (!activeElement) return body;
			const rootHost = docEl.querySelector('#am-comments-root');
			if (rootHost && rootHost.shadowRoot && rootHost.shadowRoot.contains(activeElement)) {
				return rootHost;
			}
			return activeElement;
		},
		createElement(tag) {
			return new FakeNode(1, tag);
		},
		createTextNode(text) {
			const n = new FakeNode(3);
			n._text = String(text);
			return n;
		},
		getElementById(id) {
			return docEl.querySelector(`#${id}`);
		},
		querySelector(sel) {
			return docEl.querySelector(sel);
		},
		querySelectorAll(sel) {
			return docEl.querySelectorAll(sel);
		},
		elementsFromPoint(x, y) {
			return elementsFromPointImpl(x, y);
		},
		getAnimations() {
			return getAnimationsImpl();
		},
		addEventListener(type, fn, opts) {
			addEvent(doc, type, fn, opts);
		},
		removeEventListener(type, fn, opts) {
			removeEvent(doc, type, fn, opts);
		},
	};

	const localStore = createMemoryStorage(localStorageMap ?? new Map());
	const sessionStore = createMemoryStorage();
	const confirmCalls = [];
	const scrollCalls = [];
	const locationObj = {
		origin,
		href: href ?? `${origin}/content/${slug}/${pagePath}`,
		reloadCalls: 0,
		reload() {
			this.reloadCalls++;
		},
	};

	let rafId = 0;
	const rafQueue = [];
	const timers = new Map();
	let nextTimeoutId = 1;

	const win = {
		Element: FakeNode,
		URL,
		crypto: globalThis.crypto ?? crypto.webcrypto,
		innerWidth,
		innerHeight,
		scrollX,
		scrollY,
		location: locationObj,
		performance: { now: () => Date.now() },
		fetch: fetchImpl ?? (async () => new Response(JSON.stringify({ comments: [] }), { status: 200 })),
		confirm(msg) {
			confirmCalls.push(msg);
			return confirmReturn;
		},
		scrollTo(opts) {
			scrollCalls.push(opts);
			if (opts && typeof opts.top === 'number') {
				win.scrollY = opts.top;
			}
			if (opts && typeof opts.left === 'number') {
				win.scrollX = opts.left;
			}
		},
		getComputedStyle(node) {
			return node?._computed ?? { display: 'block', visibility: 'visible', opacity: '1' };
		},
		requestAnimationFrame(cb) {
			const id = ++rafId;
			rafQueue.push({ id, cb });
			return id;
		},
		cancelAnimationFrame() {},
		setInterval(cb, ms) {
			const id = nextIntervalId++;
			intervals.set(id, { cb, ms });
			return id;
		},
		clearInterval(id) {
			intervals.delete(id);
		},
		setTimeout(cb, delay) {
			const id = nextTimeoutId++;
			timers.set(id, { cb, due: win.performance.now() + delay });
			return id;
		},
		clearTimeout(id) {
			timers.delete(id);
		},
		addEventListener(type, fn, opts) {
			addEvent(win, type, fn, opts);
		},
		removeEventListener(type, fn, opts) {
			removeEvent(win, type, fn, opts);
		},
		MutationObserver: class {
			constructor(callback) { notifyMutation = callback; }
			observe() {}
			disconnect() {}
		},
		ResizeObserver: class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	};
	win.window = win;
	win.self = win;
	win.top = win;
	win.document = doc;

	if (throwStorage) {
		Object.defineProperty(win, 'localStorage', {
			get() {
				throw new Error('SecurityError: localStorage blocked');
			},
		});
		Object.defineProperty(win, 'sessionStorage', {
			get() {
				throw new Error('SecurityError: sessionStorage blocked');
			},
		});
	} else {
		win.localStorage = localStore;
		win.sessionStorage = sessionStore;
	}

	function runScript() {
		const context = vm.createContext(win);
		vm.runInContext(BAR_SOURCE, context, { filename: 'public/comments-bar.js' });
		const root = doc.getElementById('am-comments-root');
		return { root, shadow: root?.shadowRoot ?? null };
	}

	function flushRaf(frames = 1) {
		for (let f = 0; f < frames && rafQueue.length > 0; f++) {
			const batch = rafQueue.splice(0, rafQueue.length);
			for (const item of batch) {
				item.cb(Date.now());
			}
		}
	}

	return {
		win,
		doc,
		body,
		docEl,
		FakeNode,
		dispatchEvent,
		runScript,
		flushRaf,
		pendingFrames: () => rafQueue.length,
		notifyMutation: (target, type = 'attributes', attributeName) =>
			notifyMutation([{ type, target, attributeName }]),
		runTimeouts() {
			for (const [id, timer] of timers) {
				if (timer.due > win.performance.now()) continue;
				timers.delete(id);
				timer.cb();
			}
		},
		runIntervals(filterMs) {
			for (const entry of [...intervals.values()]) {
				if (filterMs === undefined || entry.ms === filterMs) {
					entry.cb();
				}
			}
		},
		setElementsFromPoint(fn) {
			elementsFromPointImpl = fn;
		},
		setGetAnimations(fn) {
			getAnimationsImpl = fn;
		},
		confirmCalls,
		scrollCalls,
		localStore,
		sessionStore,
		getActiveElement: () => activeElement,
	};
}

test('background refresh preserves composer input, focus, unsaved reviewer name, and panel scrollTop', async () => {
	let commentsData = [
		{
			id: '11111111-1111-4111-8111-111111111111',
			slug: 'demo-deck',
			commentNumber: 1,
			authorName: 'Jordan',
			body: 'First note',
			pagePath: 'index.html',
			slideIndex: 0,
			slideTitle: 'Slide One',
			quote: null,
			posX: 0.3,
			posY: 0.3,
			fileEtag: '"etag-v1"',
			createdAt: Date.now(),
			editedAt: null,
			resolvedAt: null,
			resolvedBy: null,
		},
	];
	const harness = createFakeDomHarness({
		fetchImpl: async () =>
			new Response(JSON.stringify({ comments: commentsData }), {
				status: 200,
				headers: { 'Content-Type': 'application/json' },
			}),
	});
	const slide1 = harness.doc.createElement('section');
	slide1.className = 'slide';
	const h1 = harness.doc.createElement('h1');
	h1.textContent = 'Slide One';
	slide1.appendChild(h1);
	harness.body.appendChild(slide1);

	const { shadow } = harness.runScript();
	await flushMicrotasks();

	// 1. Open name editor, type partial name, trigger focus refresh -> input node & draft survive!
	const commentBtn = shadow.querySelector('[data-am-action="toggle-comment-mode"]');
	harness.dispatchEvent(commentBtn, 'click');
	const nameInputBefore = shadow.querySelector('[data-am-name-input]');
	assert.ok(nameInputBefore);
	nameInputBefore.focus();
	nameInputBefore.value = 'May';
	harness.dispatchEvent(nameInputBefore, 'input');

	// Trigger background refresh via window focus
	harness.dispatchEvent(harness.win, 'focus');
	await flushMicrotasks();

	const nameInputAfter = shadow.querySelector('[data-am-name-input]');
	assert.equal(nameInputAfter, nameInputBefore, 'Name input DOM node must not be destroyed on refresh');
	assert.equal(nameInputAfter.value, 'May', 'Unsaved draft name must survive refresh');
	assert.equal(harness.getActiveElement(), nameInputBefore, 'Focus must remain on name input');

	// Complete name entry -> enters Comment mode -> click slide to open composer
	nameInputAfter.value = 'Maya Chen';
	harness.dispatchEvent(nameInputAfter, 'input');
	harness.dispatchEvent(shadow.querySelector('[data-am-action="save-name"]'), 'click');

	harness.dispatchEvent(slide1, 'click', { clientX: 200, clientY: 200 });
	const compTaBefore = shadow.querySelector('[data-am-composer-textarea]');
	assert.ok(compTaBefore);
	compTaBefore.focus();
	compTaBefore.value = 'hello ';
	harness.dispatchEvent(compTaBefore, 'input');

	// Open panel and scroll it to 1500 before triggering refresh
	harness.dispatchEvent(shadow.querySelector('[data-am-action="toggle-panel"]'), 'click');
	const panelBody = shadow.querySelector('.am-panel-body');
	panelBody.scrollTop = 1500;
	compTaBefore.focus();

	// Trigger another refresh with an additional comment from another reviewer
	commentsData = [
		...commentsData,
		{
			...commentsData[0],
			id: '22222222-2222-4222-8222-222222222222',
			commentNumber: 2,
			body: 'Second note',
		},
	];
	harness.dispatchEvent(harness.win, 'focus');
	await flushMicrotasks();

	assert.equal(
		shadow.querySelector('[data-am-composer-textarea]'),
		compTaBefore,
		'Composer textarea must remain mounted across background refreshes'
	);
	assert.equal(harness.getActiveElement(), compTaBefore, 'Focus must stay in composer textarea');
	assert.equal(panelBody.scrollTop, 1500, 'Panel scrollTop must be preserved on refresh');
});

test('stale out-of-order GET response is discarded and never overwrites newer state', async () => {
	const d1 = createDeferred();
	const d2 = createDeferred();
	let getCount = 0;

	const harness = createFakeDomHarness({
		fetchImpl: async () => {
			getCount++;
			return getCount === 1 ? d1.promise : d2.promise;
		},
	});

	const { shadow } = harness.runScript();
	// Boot started GET #1 (pending). Trigger GET #2 via focus.
	harness.dispatchEvent(harness.win, 'focus');

	// Resolve GET #2 FIRST with newer comment #2
	d2.resolve(
		new Response(
			JSON.stringify({
				comments: [
					{
						id: '22222222-2222-4222-8222-222222222222',
						slug: 'demo-deck',
						commentNumber: 2,
						authorName: 'Newer',
						body: 'Newer state',
						pagePath: 'index.html',
						slideIndex: null,
						slideTitle: null,
						quote: null,
						posX: 0.5,
						posY: 0.5,
						fileEtag: '"etag-v1"',
						createdAt: Date.now(),
						editedAt: null,
						resolvedAt: null,
						resolvedBy: null,
					},
				],
			}),
			{ status: 200 }
		)
	);
	await flushMicrotasks();
	assert.equal(shadow.querySelector('.am-count-pill').textContent, '1');

	// Now resolve stale GET #1 with empty array -> MUST be ignored!
	d1.resolve(new Response(JSON.stringify({ comments: [] }), { status: 200 }));
	await flushMicrotasks();
	assert.equal(
		shadow.querySelector('.am-count-pill').textContent,
		'1',
		'Stale GET #1 must not overwrite newer GET #2 state'
	);
});

test('whole-document fallback saves full-document coordinates when html/body height is 100% and renders at exact viewport offset', async () => {
	let postedBody = null;
	const harness = createFakeDomHarness({
		innerWidth: 1280,
		innerHeight: 800,
		scrollX: 0,
		scrollY: 1600,
		docScrollWidth: 1280,
		docScrollHeight: 2400,
		fetchImpl: async (url, init) => {
			if (init?.method === 'POST') {
				postedBody = JSON.parse(init.body);
				return new Response(
					JSON.stringify({
						comment: {
							...postedBody,
							slug: 'demo-deck',
							commentNumber: 1,
							createdAt: Date.now(),
							editedAt: null,
							resolvedAt: null,
							resolvedBy: null,
						},
					}),
					{ status: 201 }
				);
			}
			return new Response(
				JSON.stringify({
					comments: postedBody
						? [
								{
									...postedBody,
									slug: 'demo-deck',
									commentNumber: 1,
									createdAt: Date.now(),
									editedAt: null,
									resolvedAt: null,
									resolvedBy: null,
								},
							]
						: [],
				}),
				{ status: 200 }
			);
		},
	});
	// Simulate `html, body { height: 100% }` (rect height only 800, while scrollHeight is 2400)
	harness.body._rect = { left: 0, top: -1600, width: 1280, height: 800, right: 1280, bottom: -800 };
	harness.localStore.setItem('am-comments:reviewer-name', 'Alex');

	const { shadow } = harness.runScript();
	await flushMicrotasks();

	// Enter comment mode & click at clientY=300 while scrollY=1600 (docY = 1900 / 2400 = 0.79166...)
	harness.dispatchEvent(shadow.querySelector('[data-am-action="toggle-comment-mode"]'), 'click');
	harness.dispatchEvent(harness.body, 'click', { clientX: 640, clientY: 300 });
	const ta = shadow.querySelector('[data-am-composer-textarea]');
	ta.value = 'Deep scroll note';
	harness.dispatchEvent(ta, 'input');
	harness.dispatchEvent(shadow.querySelector('[data-am-action="post-comment"]'), 'click');
	await flushMicrotasks();

	assert.ok(postedBody);
	assert.equal(postedBody.slideIndex, null);
	assert.ok(
		Math.abs(postedBody.posY - 1900 / 2400) < 0.001,
		`Expected posY ~0.792, got ${postedBody.posY}`
	);

	// Rendered pin must appear at top ~300px in viewport
	const pin = shadow.querySelector('[data-am-pin-number="1"]');
	assert.ok(pin, 'Pin must render at scrolled viewport location');
	assert.equal(pin.style.top, '300.0px');
});

test('excludes nav <button data-slide> dots from slide count and uses resolvedSlideIndex after republish rematch', async () => {
	let postedBody = null;
	const comments = [
		{
			id: '33333333-3333-4333-8333-333333333333',
			slug: 'demo-deck',
			commentNumber: 1,
			authorName: 'Casey',
			body: 'Moved slide note',
			pagePath: 'index.html',
			slideIndex: 0, // Was Slide 1 on v1
			slideTitle: 'Alpha Strategy',
			quote: null,
			posX: 0.5,
			posY: 0.5,
			fileEtag: '"old-etag-v1"', // Mismatches current "etag-v2"
			createdAt: Date.now(),
			editedAt: null,
			resolvedAt: null,
			resolvedBy: null,
		},
	];
	const harness = createFakeDomHarness({
		etag: '"etag-v2"',
		fetchImpl: async (url, init) => {
			if (init?.method === 'POST') {
				postedBody = JSON.parse(init.body);
				return new Response(
					JSON.stringify({ comment: { ...postedBody, commentNumber: 2, createdAt: Date.now(), editedAt: null, resolvedAt: null, resolvedBy: null } }),
					{ status: 201 }
				);
			}
			return new Response(JSON.stringify({ comments }), { status: 200 });
		},
	});
	harness.localStore.setItem('am-comments:reviewer-name', 'Casey');

	// Add 3 <button data-slide> nav dots BEFORE 3 real slides
	const nav = harness.doc.createElement('nav');
	for (let i = 0; i < 3; i++) {
		const dot = harness.doc.createElement('button');
		dot.setAttribute('data-slide', String(i));
		nav.appendChild(dot);
	}
	harness.body.appendChild(nav);

	const titles = ['New Cover', 'Agenda', 'Alpha Strategy'];
	const slides = titles.map((t, i) => {
		const sec = harness.doc.createElement('section');
		sec.className = 'slide';
		if (i === 2) sec.hidden = true; // Hidden slide to verify hidden-slide hint too!
		const h = harness.doc.createElement('h1');
		h.textContent = t;
		sec.appendChild(h);
		harness.body.appendChild(sec);
		return sec;
	});

	const { shadow } = harness.runScript();
	await flushMicrotasks();

	// Clicking real Slide 1 (`New Cover`) must record slideIndex: 0 (NOT 3!)
	harness.dispatchEvent(shadow.querySelector('[data-am-action="toggle-comment-mode"]'), 'click');
	harness.dispatchEvent(slides[0], 'click', { clientX: 100, clientY: 100 });
	const ta = shadow.querySelector('[data-am-composer-textarea]');
	ta.value = 'Slide one check';
	harness.dispatchEvent(ta, 'input');
	harness.dispatchEvent(shadow.querySelector('[data-am-action="post-comment"]'), 'click');
	await flushMicrotasks();
	assert.equal(postedBody.slideIndex, 0, 'Nav buttons must not shift slideIndex');

	// Open panel: comment #1 rematched to Slide 3 (`Alpha Strategy`) -> must label "Slide 3 — Alpha Strategy"
	harness.dispatchEvent(shadow.querySelector('[data-am-action="toggle-panel"]'), 'click');
	const card1 = shadow.querySelector('[data-am-comment-number="1"]');
	assert.match(card1.textContent, /Slide 3 — Alpha Strategy/);
	assert.doesNotMatch(card1.textContent, /Slide 1 — Alpha Strategy/);

	// Clicking hidden slide card shows "On Slide 3" hint (using resolvedSlideIndex)
	harness.dispatchEvent(card1, 'click');
	await flushMicrotasks();
	assert.match(shadow.querySelector('[data-am-comment-number="1"]').textContent, /On Slide 3/);
});

test('clicks/pointer/wheel inside bar do not reach deck; Comment mode captures pointerdown & click on deck', async () => {
	const harness = createFakeDomHarness();
	harness.localStore.setItem('am-comments:reviewer-name', 'Robin');
	let deckEvents = 0;
	harness.doc.addEventListener('click', () => deckEvents++);
	harness.doc.addEventListener('pointerdown', () => deckEvents++);
	harness.doc.addEventListener('wheel', () => deckEvents++);

	const slide = harness.doc.createElement('section');
	slide.className = 'slide';
	harness.body.appendChild(slide);

	const { shadow } = harness.runScript();
	await flushMicrotasks();

	// Clicking Comments button or wheeling inside panel must NOT reach deck
	const commentsBtn = shadow.querySelector('[data-am-action="toggle-panel"]');
	harness.dispatchEvent(commentsBtn, 'pointerdown');
	harness.dispatchEvent(commentsBtn, 'click');
	const panelBody = shadow.querySelector('.am-panel-body');
	harness.dispatchEvent(panelBody, 'wheel');
	assert.equal(deckEvents, 0, 'Bar clicks/pointer/wheel must never bubble to deck');

	// Enter Comment mode and dispatch pointerdown + click on deck slide -> captured & blocked from deck
	harness.dispatchEvent(shadow.querySelector('[data-am-action="toggle-comment-mode"]'), 'click');
	harness.dispatchEvent(slide, 'pointerdown', { clientX: 150, clientY: 150 });
	harness.dispatchEvent(slide, 'click', { clientX: 150, clientY: 150 });
	assert.equal(deckEvents, 0, 'Comment mode must intercept deck pointerdown & click');
	assert.ok(shadow.querySelector('[data-am-composer-textarea]'), 'Composer should open on deck click');
});

test('protects replacement draft when in-flight POST finishes, PATCHes edited idempotent 200 retry, and confirms before cross-page navigation with draft', async () => {
	const postDeferred = createDeferred();
	const requests = [];
	const harness = createFakeDomHarness({
		confirmReturn: false,
		fetchImpl: async (url, init) => {
			const method = init?.method ?? 'GET';
			requests.push({ method, url, body: init?.body ? JSON.parse(init.body) : null });
			if (method === 'POST' && requests.filter((r) => r.method === 'POST').length === 1) {
				return postDeferred.promise;
			}
			if (method === 'POST') {
				// Simulate idempotent 200 retry returning earlier v1 text
				const sent = JSON.parse(init.body);
				return new Response(
					JSON.stringify({
						comment: {
							...sent,
							body: 'v1 old text',
							commentNumber: 2,
							createdAt: Date.now(),
							editedAt: null,
							resolvedAt: null,
							resolvedBy: null,
						},
					}),
					{ status: 200 }
				);
			}
			if (method === 'PATCH') {
				const sent = JSON.parse(init.body);
				return new Response(
					JSON.stringify({ comment: { id: 'patched', body: sent.body, commentNumber: 2 } }),
					{ status: 200 }
				);
			}
			return new Response(
				JSON.stringify({
					comments: [
						{
							id: '44444444-4444-4444-8444-444444444444',
							slug: 'demo-deck',
							commentNumber: 1,
							authorName: 'Other',
							body: 'On detail page',
							pagePath: 'pages/detail.html',
							slideIndex: 0,
							slideTitle: 'Detail',
							quote: null,
							posX: 0.5,
							posY: 0.5,
							fileEtag: '"other"',
							createdAt: Date.now(),
							editedAt: null,
							resolvedAt: null,
							resolvedBy: null,
						},
					],
				}),
				{ status: 200 }
			);
		},
	});
	harness.localStore.setItem('am-comments:reviewer-name', 'Pat');
	const slide = harness.doc.createElement('section');
	slide.className = 'slide';
	harness.body.appendChild(slide);

	const { shadow } = harness.runScript();
	await flushMicrotasks();

	// 1. Start POST A (stays in flight), cancel composer, open draft B, resolve POST A -> draft B MUST stay intact!
	harness.dispatchEvent(shadow.querySelector('[data-am-action="toggle-comment-mode"]'), 'click');
	harness.dispatchEvent(slide, 'click', { clientX: 100, clientY: 100 });
	const taA = shadow.querySelector('[data-am-composer-textarea]');
	taA.value = 'Draft A';
	harness.dispatchEvent(taA, 'input');
	harness.dispatchEvent(shadow.querySelector('[data-am-action="post-comment"]'), 'click');

	// Cancel composer A while POST A is in flight and start Draft B
	harness.dispatchEvent(shadow.querySelector('[data-am-action="cancel-composer"]'), 'click');
	harness.dispatchEvent(slide, 'click', { clientX: 200, clientY: 200 });
	const taB = shadow.querySelector('[data-am-composer-textarea]');
	taB.value = 'Draft B must survive';
	harness.dispatchEvent(taB, 'input');

	// Finish POST A
	postDeferred.resolve(
		new Response(
			JSON.stringify({
				comment: {
					id: '55555555-5555-4555-8555-555555555555',
					body: 'Draft A',
					commentNumber: 1,
					createdAt: Date.now(),
				},
			}),
			{ status: 201 }
		)
	);
	await flushMicrotasks();

	assert.equal(
		shadow.querySelector('[data-am-composer-textarea]')?.value,
		'Draft B must survive',
		'Completing cancelled POST A must never wipe replacement Draft B'
	);

	// 2. Clicking another page's comment while Draft B is open triggers confirm() and stays on page when declined
	harness.dispatchEvent(shadow.querySelector('[data-am-action="toggle-panel"]'), 'click');
	harness.dispatchEvent(shadow.querySelector('[data-am-comment-number="1"]'), 'click');
	await flushMicrotasks();
	assert.equal(harness.confirmCalls.length, 1, 'Must confirm before discarding draft on cross-page nav');
	assert.equal(harness.win.location.href, 'https://decks.example.com/content/demo-deck/index.html');

	// 3. Submit Draft B -> server returns 200 with older "v1 old text" -> client must follow up with PATCH { body: "Draft B must survive" }
	harness.dispatchEvent(shadow.querySelector('[data-am-action="post-comment"]'), 'click');
	await flushMicrotasks();
	const patchReq = requests.find((r) => r.method === 'PATCH');
	assert.ok(patchReq, 'Edited idempotent 200 retry must automatically follow up with PATCH');
	assert.deepEqual(patchReq.body, { body: 'Draft B must survive' });
});

test('two open tabs union-merge am-comments:own:{slug} and sync via storage events', async () => {
	const sharedStorage = new Map();
	sharedStorage.set('am-comments:reviewer-name', 'Morgan');

	let postSeq = 0;
	const makeTab = () =>
		createFakeDomHarness({
			localStorageMap: sharedStorage,
			fetchImpl: async (url, init) => {
				if (init?.method === 'POST') {
					const sent = JSON.parse(init.body);
					postSeq++;
					return new Response(
						JSON.stringify({ comment: { ...sent, commentNumber: postSeq, createdAt: Date.now(), editedAt: null, resolvedAt: null, resolvedBy: null } }),
						{ status: 201 }
					);
				}
				return new Response(JSON.stringify({ comments: [] }), { status: 200 });
			},
		});

	const tabA = makeTab();
	const tabB = makeTab();
	const { shadow: shA } = tabA.runScript();
	const { shadow: shB } = tabB.runScript();
	await flushMicrotasks();

	// Tab A posts a comment
	tabA.dispatchEvent(shA.querySelector('[data-am-action="toggle-comment-mode"]'), 'click');
	tabA.dispatchEvent(tabA.body, 'click', { clientX: 50, clientY: 50 });
	const taA = shA.querySelector('[data-am-composer-textarea]');
	taA.value = 'From tab A';
	tabA.dispatchEvent(taA, 'input');
	tabA.dispatchEvent(shA.querySelector('[data-am-action="post-comment"]'), 'click');
	await flushMicrotasks();

	// Tab B posts a comment without having received Tab A's storage event yet
	tabB.dispatchEvent(shB.querySelector('[data-am-action="toggle-comment-mode"]'), 'click');
	tabB.dispatchEvent(tabB.body, 'click', { clientX: 80, clientY: 80 });
	const taB = shB.querySelector('[data-am-composer-textarea]');
	taB.value = 'From tab B';
	tabB.dispatchEvent(taB, 'input');
	tabB.dispatchEvent(shB.querySelector('[data-am-action="post-comment"]'), 'click');
	await flushMicrotasks();

	const storedOwn = JSON.parse(sharedStorage.get('am-comments:own:demo-deck'));
	assert.equal(storedOwn.length, 2, 'Tab B write must union-merge Tab A own ID rather than overwriting');
});

test('blocked storage boots cleanly, origin-anchored URLs ignore credentials, 404 clears pins, missing target page stays in panel, and XSS stays plain text', async () => {
	const fetchedUrls = [];
	let listStatus = 200;
	const xssPayload = '<script>window.__xss=1</script><img src=x onerror=alert(1)>';
	const harness = createFakeDomHarness({
		origin: 'https://decks.example.com',
		href: 'https://user:secret@decks.example.com/content/demo-deck/index.html',
		throwStorage: true,
		fetchImpl: async (url, init) => {
			fetchedUrls.push({ url: String(url), method: init?.method ?? 'GET' });
			if (init?.method === 'HEAD') {
				return new Response(null, { status: 404 });
			}
			if (listStatus === 404) {
				return new Response(JSON.stringify({ error: 'Disabled' }), { status: 404 });
			}
			return new Response(
				JSON.stringify({
					comments: [
						{
							id: '66666666-6666-4666-8666-666666666666',
							slug: 'demo-deck',
							commentNumber: 1,
							authorName: xssPayload,
							body: xssPayload,
							pagePath: 'pages/removed.html',
							slideIndex: 0,
							slideTitle: xssPayload,
							quote: xssPayload,
							posX: 0.5,
							posY: 0.5,
							fileEtag: '"etag-v1"',
							createdAt: Date.now(),
							editedAt: null,
							resolvedAt: null,
							resolvedBy: null,
						},
					],
				}),
				{ status: 200 }
			);
		},
	});

	// Boots cleanly even when localStorage/sessionStorage getters throw
	const { root, shadow } = harness.runScript();
	assert.ok(root && shadow, 'Bar must boot even when browser storage throws SecurityError');
	await flushMicrotasks();

	// Requests use window.location.origin, not user:secret@ or relative URLs
	assert.equal(fetchedUrls[0].url, 'https://decks.example.com/content/demo-deck/__comments');
	assert.doesNotMatch(fetchedUrls[0].url, /user:secret@/);

	// XSS: zero <script> or <img> nodes created inside Shadow DOM
	harness.dispatchEvent(shadow.querySelector('[data-am-action="toggle-panel"]'), 'click');
	assert.equal(shadow.querySelectorAll('script').length, 0);
	assert.equal(shadow.querySelectorAll('img').length, 0);
	assert.ok(shadow.querySelector('.am-card-body').textContent.includes(xssPayload));

	// Clicking a comment on a removed page checks HEAD -> 404 -> shows message instead of navigating
	harness.dispatchEvent(shadow.querySelector('[data-am-comment-number="1"]'), 'click');
	await flushMicrotasks();
	assert.ok(
		fetchedUrls.some(
			(f) => f.method === 'HEAD' && f.url === 'https://decks.example.com/content/demo-deck/pages/removed.html'
		)
	);
	assert.equal(
		harness.win.location.href,
		'https://user:secret@decks.example.com/content/demo-deck/index.html',
		'Must not navigate to removed 404 page'
	);
	assert.match(shadow.querySelector('[data-am-missing-page="true"]').textContent, /no longer in this presentation/);

	// 404 on refresh clears comments/pins and displays turned-off message
	listStatus = 404;
	harness.dispatchEvent(harness.win, 'focus');
	await flushMicrotasks();
	assert.equal(shadow.querySelector('.am-count-pill').textContent, '0');
	assert.equal(shadow.querySelectorAll('.am-pin').length, 0);
	assert.match(shadow.querySelector('.am-banner').textContent, /Comments are turned off/);
});

test('fading slide hit-test, scrolling body & <main>, touch swipe vs tap, persistent pin nodes, Open-filter inline edit survival, delayed storage merge, <span data-slide>, live Posting-as, and failed-GET resilience', async () => {
	// 1. Fading stacked deck: invisible opacity:0 slide does NOT capture click meant for visible slide
	{
		let posted = null;
		const h = createFakeDomHarness({
			fetchImpl: async (url, init) => {
				if (init?.method === 'POST') {
					posted = JSON.parse(init.body);
					return new Response(JSON.stringify({ comment: { ...posted, commentNumber: 1, createdAt: Date.now(), editedAt: null, resolvedAt: null, resolvedBy: null } }), { status: 201 });
				}
				return new Response(JSON.stringify({ comments: [] }), { status: 200 });
			},
		});
		h.localStore.setItem('am-comments:reviewer-name', 'Alex');

		// Tiny <span data-slide> dot must be ignored so <section> slides are used!
		const dot = h.doc.createElement('span');
		dot.setAttribute('data-slide', '0');
		dot._rect = { left: 0, top: 0, width: 10, height: 10, right: 10, bottom: 10 };
		h.body.appendChild(dot);

		const s1 = h.doc.createElement('section');
		s1._computed = { display: 'block', visibility: 'visible', opacity: '0' };
		const s1Child = h.doc.createElement('p');
		s1Child.textContent = 'Hidden slide 1';
		s1.appendChild(s1Child);
		const s2 = h.doc.createElement('section');
		s2._computed = { display: 'block', visibility: 'visible', opacity: '1' };
		const s2h = h.doc.createElement('h1');
		s2h.textContent = 'Visible Slide 2';
		s2.appendChild(s2h);
		h.body.appendChild(s1);
		h.body.appendChild(s2);

		const { shadow } = h.runScript();
		await flushMicrotasks();

		h.dispatchEvent(shadow.querySelector('[data-am-action="toggle-comment-mode"]'), 'click');
		// Click event target hits invisible s1Child at (200, 200) -> must fall through to visible s2 (slideIndex 1)!
		h.dispatchEvent(s1Child, 'click', { clientX: 200, clientY: 200 });
		assert.match(shadow.querySelector('[data-am-composer-author]').textContent, /Posting as Alex/);

		// Changing reviewer name while composer is open updates "Posting as" live!
		h.dispatchEvent(shadow.querySelector('[data-am-action="edit-name"]'), 'click');
		const ni = shadow.querySelector('[data-am-name-input]');
		ni.value = 'Jordan Lee';
		h.dispatchEvent(ni, 'input');
		h.dispatchEvent(shadow.querySelector('[data-am-action="save-name"]'), 'click');
		assert.match(shadow.querySelector('[data-am-composer-author]').textContent, /Posting as Jordan Lee/);

		const ta = shadow.querySelector('[data-am-composer-textarea]');
		ta.value = 'On visible slide';
		h.dispatchEvent(ta, 'input');
		h.dispatchEvent(shadow.querySelector('[data-am-action="post-comment"]'), 'click');
		await flushMicrotasks();
		assert.equal(posted.slideIndex, 1);
		assert.equal(posted.slideTitle, 'Visible Slide 2');
	}

	// 2. Touch swipe (> 30px) in Comment mode does NOT open composer; stationary tap (< 5px) DOES
	{
		const h = createFakeDomHarness();
		h.localStore.setItem('am-comments:reviewer-name', 'TouchUser');
		const { shadow } = h.runScript();
		await flushMicrotasks();
		h.dispatchEvent(shadow.querySelector('[data-am-action="toggle-comment-mode"]'), 'click');

		// Swipe 40px vertically -> must NOT open composer
		h.dispatchEvent(h.body, 'touchstart', { touches: [{ clientX: 100, clientY: 300 }] });
		h.dispatchEvent(h.body, 'touchmove', { touches: [{ clientX: 100, clientY: 260 }] });
		h.dispatchEvent(h.body, 'touchend', { touches: [], changedTouches: [{ clientX: 100, clientY: 260 }] });
		assert.equal(shadow.querySelector('[data-am-composer-textarea]'), null, 'Touch swipe must not open composer');

		// Single-finger tap (moved 3px) -> MUST open composer
		h.dispatchEvent(h.body, 'touchstart', { touches: [{ clientX: 120, clientY: 200 }] });
		h.dispatchEvent(h.body, 'touchend', { touches: [], changedTouches: [{ clientX: 122, clientY: 202 }] });
		assert.ok(shadow.querySelector('[data-am-composer-textarea]'), 'Stationary touch tap must open composer');
	}

	// 3. Persistent pin button node + Open-filter active inline edit survives remote resolve + delayed storage union merge + failed GET doesn't discard valid GET
	{
		let commentsList = [
			{
				id: '77777777-7777-4777-8777-777777777777',
				slug: 'demo-deck',
				commentNumber: 1,
				authorName: 'Taylor',
				body: 'Initial text',
				pagePath: 'index.html',
				slideIndex: null,
				slideTitle: null,
				quote: null,
				posX: 0.3,
				posY: 0.3,
				fileEtag: '"etag-v1"',
				createdAt: Date.now(),
				editedAt: null,
				resolvedAt: null,
				resolvedBy: null,
			},
		];
		const sharedMap = new Map([
			['am-comments:reviewer-name', 'Taylor'],
			['am-comments:own:demo-deck', JSON.stringify(['77777777-7777-4777-8777-777777777777'])],
		]);
		const h = createFakeDomHarness({
			localStorageMap: sharedMap,
			fetchImpl: async () => new Response(JSON.stringify({ comments: commentsList }), { status: 200 }),
		});
		const { shadow } = h.runScript();
		await flushMicrotasks();

		// Persistent pin DOM node across scroll & refresh redraws
		const pinBefore = shadow.querySelector('[data-am-pin-number="1"]');
		assert.ok(pinBefore);
		pinBefore.focus();
		h.dispatchEvent(h.win, 'scroll');
		h.flushRaf();
		h.dispatchEvent(h.win, 'focus');
		await flushMicrotasks();
		assert.equal(shadow.querySelector('[data-am-pin-number="1"]'), pinBefore, 'Pin button node must be reused, never recreated');
		assert.equal(h.getActiveElement(), pinBefore, 'Focus on pin must survive redraw and refresh');

		// Open panel under Open filter, start editing #1, then another reviewer resolves #1 -> edit textarea MUST stay mounted!
		h.dispatchEvent(shadow.querySelector('[data-am-action="toggle-panel"]'), 'click');
		h.dispatchEvent(shadow.querySelector('[data-am-filter="open"]'), 'click');
		h.dispatchEvent(shadow.querySelector('[data-am-action="edit"]'), 'click');
		const editTaBefore = shadow.querySelector('[data-am-edit-textarea]');
		assert.ok(editTaBefore);
		editTaBefore.focus();
		editTaBefore.value = 'Mid-edit draft';
		h.dispatchEvent(editTaBefore, 'input');

		commentsList = [{ ...commentsList[0], resolvedAt: Date.now(), resolvedBy: 'Other Reviewer' }];
		h.dispatchEvent(h.win, 'focus');
		await flushMicrotasks();

		assert.equal(
			shadow.querySelector('[data-am-edit-textarea]'),
			editTaBefore,
			'Active inline edit textarea must remain mounted even when remotely resolved under Open filter'
		);
		assert.equal(h.getActiveElement(), editTaBefore);
		assert.match(shadow.querySelector('[data-am-card-id="77777777-7777-4777-8777-777777777777"] .am-status-pill').textContent, /Resolved/);

		// Delayed out-of-order storage event carrying only an older ID must NOT drop local own ID
		h.dispatchEvent(h.win, 'storage', {
			key: 'am-comments:own:demo-deck',
			newValue: JSON.stringify(['88888888-8888-4888-8888-888888888888']),
		});
		// Exit edit mode and confirm Edit button is still present for #1
		h.dispatchEvent(shadow.querySelector('[data-am-action="cancel-edit"]'), 'click');
		h.dispatchEvent(shadow.querySelector('[data-am-filter="all"]'), 'click');
		assert.ok(
			shadow.querySelector('[data-am-card-id="77777777-7777-4777-8777-777777777777"] [data-am-action="edit"]'),
			'Delayed storage event must union-merge and never remove local Edit control'
		);
	}

	// 4. Scrolling <body> report saves & scrolls using body.scrollTop (when window.scrollY === 0)
	{
		let postedBody = null;
		const h = createFakeDomHarness({
			innerWidth: 1280,
			innerHeight: 800,
			scrollY: 0,
			docScrollHeight: 800,
			fetchImpl: async (url, init) => {
				if (init?.method === 'POST') {
					postedBody = JSON.parse(init.body);
					return new Response(
						JSON.stringify({ comment: { ...postedBody, commentNumber: 1, createdAt: Date.now(), editedAt: null, resolvedAt: null, resolvedBy: null } }),
						{ status: 201 }
					);
				}
				return new Response(JSON.stringify({ comments: postedBody ? [{ ...postedBody, commentNumber: 1, createdAt: Date.now(), editedAt: null, resolvedAt: null, resolvedBy: null }] : [] }), { status: 200 });
			},
		});
		h.localStore.setItem('am-comments:reviewer-name', 'BodyScroller');
		// Real CSS `html, body { height: 100%; overflow-x: hidden }` makes <body> the scroller
		h.docEl._computed = { display: 'block', visibility: 'visible', opacity: '1', overflowY: 'auto', overflowX: 'hidden' };
		h.body._computed = { display: 'block', visibility: 'visible', opacity: '1', overflowY: 'auto', overflowX: 'hidden' };
		h.body.scrollHeight = 4000;
		h.body.clientHeight = 800;
		h.body.scrollTop = 1600;
		let bodyScrolledTo = null;
		h.body.scrollTo = (opts) => {
			bodyScrolledTo = opts.top;
			h.body.scrollTop = opts.top;
		};

		const { shadow } = h.runScript();
		await flushMicrotasks();

		h.dispatchEvent(shadow.querySelector('[data-am-action="toggle-comment-mode"]'), 'click');
		h.dispatchEvent(h.body, 'click', { clientX: 200, clientY: 300 });
		const ta = shadow.querySelector('[data-am-composer-textarea]');
		ta.value = 'Body scroll note';
		h.dispatchEvent(ta, 'input');
		h.dispatchEvent(shadow.querySelector('[data-am-action="post-comment"]'), 'click');
		await flushMicrotasks();

		// (300 + 1600) / 4000 = 0.475
		assert.ok(Math.abs(postedBody.posY - 0.475) < 0.002, `Expected posY ~0.475, got ${postedBody.posY}`);

		// Scroll body back to 0, click card in panel -> body.scrollTo scrolls back near 1500
		h.body.scrollTop = 0;
		h.dispatchEvent(shadow.querySelector('[data-am-action="toggle-panel"]'), 'click');
		h.dispatchEvent(shadow.querySelector('[data-am-comment-number="1"]'), 'click');
		await flushMicrotasks();
		assert.ok(bodyScrolledTo !== null && Math.abs(bodyScrolledTo - 1500) < 5, `Expected body scrollTo ~1500, got ${bodyScrolledTo}`);
	}
});


test('getPageScroller ignores tables/<pre>, handles nested #app > .content, window vs body scroll with padding, sideways slides, and phone panel auto-close', async () => {
	// 1A. Clicking inside an overflow-x:auto table or scrolling <pre> inside a normal report saves against the PAGE scroller, not the table/<pre> box!
	{
		let posted = null;
		const h = createFakeDomHarness({
			innerWidth: 1280,
			innerHeight: 800,
			scrollY: 1200,
			docScrollWidth: 1280,
			docScrollHeight: 4000,
			fetchImpl: async (url, init) => {
				if (init?.method === 'POST') {
					posted = JSON.parse(init.body);
					return new Response(
						JSON.stringify({ comment: { ...posted, commentNumber: 1, createdAt: Date.now(), editedAt: null, resolvedAt: null, resolvedBy: null } }),
						{ status: 201 }
					);
				}
				return new Response(
					JSON.stringify({ comments: posted ? [{ ...posted, commentNumber: 1, createdAt: Date.now(), editedAt: null, resolvedAt: null, resolvedBy: null }] : [] }),
					{ status: 200 }
				);
			},
		});
		h.localStore.setItem('am-comments:reviewer-name', 'ReportReader');
		// Wide overflow-x:auto table wrapper AND scrolling <pre> block inside a window-scrolling report
		const tableWrap = h.doc.createElement('div');
		tableWrap._computed = { display: 'block', visibility: 'visible', opacity: '1', overflowX: 'auto', overflowY: 'visible' };
		tableWrap.scrollWidth = 1800;
		tableWrap.clientWidth = 900;
		tableWrap.scrollHeight = 260;
		tableWrap.clientHeight = 260;
		tableWrap._rect = { left: 100, top: 200, width: 900, height: 260, right: 1000, bottom: 460 };
		const pre = h.doc.createElement('pre');
		pre._computed = { display: 'block', visibility: 'visible', opacity: '1', overflowX: 'auto', overflowY: 'auto' };
		pre.scrollWidth = 1200;
		pre.clientWidth = 500;
		pre.scrollHeight = 600;
		pre.clientHeight = 200;
		pre.scrollTop = 100;
		pre._rect = { left: 100, top: 250, width: 500, height: 200, right: 600, bottom: 450 };
		tableWrap.appendChild(pre);
		h.body.appendChild(tableWrap);

		const { shadow } = h.runScript();
		await flushMicrotasks();

		h.dispatchEvent(shadow.querySelector('[data-am-action="toggle-comment-mode"]'), 'click');
		h.dispatchEvent(pre, 'click', { clientX: 300, clientY: 320 });
		const ta = shadow.querySelector('[data-am-composer-textarea]');
		ta.value = 'Inside code block';
		h.dispatchEvent(ta, 'input');
		h.dispatchEvent(shadow.querySelector('[data-am-action="post-comment"]'), 'click');
		await flushMicrotasks();

		// Must save against window/document (320 + 1200) / 4000 = 0.38, NOT pre's 200px box!
		assert.ok(Math.abs(posted.posY - 1520 / 4000) < 0.002, `Expected page posY ~0.38, got ${posted.posY}`);
		const pin = shadow.querySelector('[data-am-pin-number="1"]');
		assert.equal(pin.hidden, false, 'Pin must stay visible on screen');
		assert.equal(pin.style.top, '320.0px');
	}

	// 1B. Nested app-shell `#app > .content` scroller saves, draws, moves on scroll, and scrolls on card click
	{
		let posted = null;
		const h = createFakeDomHarness({
			innerWidth: 1280,
			innerHeight: 800,
			scrollY: 0,
			docScrollWidth: 1280,
			docScrollHeight: 800,
			fetchImpl: async (url, init) => {
				if (init?.method === 'POST') {
					posted = JSON.parse(init.body);
					return new Response(
						JSON.stringify({ comment: { ...posted, commentNumber: 1, createdAt: Date.now(), editedAt: null, resolvedAt: null, resolvedBy: null } }),
						{ status: 201 }
					);
				}
				return new Response(
					JSON.stringify({ comments: posted ? [{ ...posted, commentNumber: 1, createdAt: Date.now(), editedAt: null, resolvedAt: null, resolvedBy: null }] : [] }),
					{ status: 200 }
				);
			},
		});
		h.localStore.setItem('am-comments:reviewer-name', 'ShellUser');
		const app = h.doc.createElement('div');
		app.id = 'app';
		const content = h.doc.createElement('div');
		content.className = 'content';
		content._computed = { display: 'block', visibility: 'visible', opacity: '1', overflowY: 'auto', overflowX: 'hidden' };
		content.scrollWidth = 1000;
		content.clientWidth = 1000;
		content.scrollHeight = 3200;
		content.clientHeight = 700;
		content.scrollTop = 800;
		content._rect = { left: 280, top: 100, width: 1000, height: 700, right: 1280, bottom: 800 };
		let contentScrolledTo = null;
		content.scrollTo = (opts) => {
			contentScrolledTo = opts.top;
			content.scrollTop = opts.top;
		};
		const para = h.doc.createElement('p');
		para.textContent = 'App shell content';
		content.appendChild(para);
		app.appendChild(content);
		h.body.appendChild(app);

		const { shadow } = h.runScript();
		await flushMicrotasks();

		h.dispatchEvent(shadow.querySelector('[data-am-action="toggle-comment-mode"]'), 'click');
		// Click at clientY=400 (300px below content.top=100, plus scrollTop=800 => 1100 / 3200)
		h.dispatchEvent(para, 'click', { clientX: 500, clientY: 400 });
		const ta = shadow.querySelector('[data-am-composer-textarea]');
		ta.value = 'Nested scroller note';
		h.dispatchEvent(ta, 'input');
		h.dispatchEvent(shadow.querySelector('[data-am-action="post-comment"]'), 'click');
		await flushMicrotasks();

		assert.ok(Math.abs(posted.posY - 1100 / 3200) < 0.002, `Expected nested scroller posY ~0.34375, got ${posted.posY}`);
		const pin = shadow.querySelector('[data-am-pin-number="1"]');
		assert.equal(pin.style.top, '400.0px');

		// Scrolling `#app > .content` by +100px moves pin up by 100px to 300.0px
		content.scrollTop = 900;
		h.dispatchEvent(content, 'scroll');
		h.flushRaf();
		assert.equal(pin.style.top, '300.0px');

		// Clicking comment card scrolls `#app > .content` to center pin (1100 - 350 = 750)
		content.scrollTop = 0;
		h.dispatchEvent(shadow.querySelector('[data-am-action="toggle-panel"]'), 'click');
		h.dispatchEvent(shadow.querySelector('[data-am-comment-number="1"]'), 'click');
		await flushMicrotasks();
		assert.ok(contentScrolledTo !== null && Math.abs(contentScrolledTo - 750) < 3, `Expected content scrollTo ~750, got ${contentScrolledTo}`);
	}

	// 1C. `html, body { height: 100% } body { overflow-x: hidden }` (<html> overflow visible -> WINDOW scrolls!)
	// AND `html, body { height: 100%; overflow-x: hidden; padding: 24px }` (<body> scrolls AND window.scrollY=48 summed!)
	{
		let posted = null;
		const h = createFakeDomHarness({
			innerWidth: 1280,
			innerHeight: 800,
			scrollY: 1400,
			docScrollWidth: 1280,
			docScrollHeight: 3600,
			fetchImpl: async (url, init) => {
				if (init?.method === 'POST') {
					posted = JSON.parse(init.body);
					return new Response(
						JSON.stringify({ comment: { ...posted, commentNumber: 1, createdAt: Date.now(), editedAt: null, resolvedAt: null, resolvedBy: null } }),
						{ status: 201 }
					);
				}
				return new Response(JSON.stringify({ comments: [] }), { status: 200 });
			},
		});
		h.localStore.setItem('am-comments:reviewer-name', 'WinUser');
		h.docEl._computed = { display: 'block', visibility: 'visible', opacity: '1', overflowX: 'visible', overflowY: 'visible' };
		h.body._computed = { display: 'block', visibility: 'visible', opacity: '1', overflowX: 'hidden', overflowY: 'auto' };
		h.body.scrollHeight = 3600;
		h.body.clientHeight = 800;
		h.body.scrollTop = 0;

		const { shadow } = h.runScript();
		await flushMicrotasks();
		h.dispatchEvent(shadow.querySelector('[data-am-action="toggle-comment-mode"]'), 'click');
		h.dispatchEvent(h.body, 'click', { clientX: 200, clientY: 200 });
		const ta = shadow.querySelector('[data-am-composer-textarea]');
		ta.value = 'Window scrolled';
		h.dispatchEvent(ta, 'input');
		h.dispatchEvent(shadow.querySelector('[data-am-action="post-comment"]'), 'click');
		await flushMicrotasks();
		assert.ok(Math.abs(posted.posY - 1600 / 3600) < 0.002, `Expected window posY ~0.444, got ${posted.posY}`);
	}
	{
		let posted = null;
		const h = createFakeDomHarness({
			innerWidth: 1280,
			innerHeight: 800,
			scrollY: 48, // e.g., body padding: 24px overflow at bottom!
			docScrollWidth: 1280,
			docScrollHeight: 848,
			fetchImpl: async (url, init) => {
				if (init?.method === 'POST') {
					posted = JSON.parse(init.body);
					return new Response(
						JSON.stringify({ comment: { ...posted, commentNumber: 1, createdAt: Date.now(), editedAt: null, resolvedAt: null, resolvedBy: null } }),
						{ status: 201 }
					);
				}
				return new Response(JSON.stringify({ comments: [] }), { status: 200 });
			},
		});
		h.localStore.setItem('am-comments:reviewer-name', 'PadUser');
		h.docEl._computed = { display: 'block', visibility: 'visible', opacity: '1', overflowX: 'hidden', overflowY: 'auto' };
		h.body._computed = { display: 'block', visibility: 'visible', opacity: '1', overflowX: 'hidden', overflowY: 'auto' };
		h.body.scrollHeight = 4000;
		h.body.clientHeight = 800;
		h.body.scrollTop = 2000;

		const { shadow } = h.runScript();
		await flushMicrotasks();
		h.dispatchEvent(shadow.querySelector('[data-am-action="toggle-comment-mode"]'), 'click');
		h.dispatchEvent(h.body, 'click', { clientX: 200, clientY: 200 });
		const ta = shadow.querySelector('[data-am-composer-textarea]');
		ta.value = 'Body + padding offset';
		h.dispatchEvent(ta, 'input');
		h.dispatchEvent(shadow.querySelector('[data-am-action="post-comment"]'), 'click');
		await flushMicrotasks();
		// Must sum window.scrollY (48) + body.scrollTop (2000) + clientY (200) = 2248 / 4000 = 0.562
		assert.ok(Math.abs(posted.posY - 2248 / 4000) < 0.002, `Expected summed posY ~0.562, got ${posted.posY}`);
	}

	// 1D. CSS-transform sideways off-screen slide shows "On Slide N" hint; phone (400px) card tap closes panel
	{
		const comments = [
			{
				id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
				slug: 'demo-deck',
				commentNumber: 1,
				authorName: 'Sam',
				body: 'On visible slide',
				pagePath: 'index.html',
				slideIndex: 0,
				slideTitle: 'Slide One',
				quote: null,
				posX: 0.5,
				posY: 0.5,
				fileEtag: '"etag-v1"',
				createdAt: Date.now(),
				editedAt: null,
				resolvedAt: null,
				resolvedBy: null,
			},
			{
				id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
				slug: 'demo-deck',
				commentNumber: 2,
				authorName: 'Sam',
				body: 'Off-screen CSS track slide',
				pagePath: 'index.html',
				slideIndex: 1,
				slideTitle: 'Slide Two',
				quote: null,
				posX: 0.5,
				posY: 0.5,
				fileEtag: '"etag-v1"',
				createdAt: Date.now(),
				editedAt: null,
				resolvedAt: null,
				resolvedBy: null,
			},
		];
		const h = createFakeDomHarness({
			innerWidth: 400,
			innerHeight: 844,
			docScrollWidth: 400,
			docScrollHeight: 844,
			fetchImpl: async () => new Response(JSON.stringify({ comments }), { status: 200 }),
		});
		const s1 = h.doc.createElement('section');
		s1.className = 'slide';
		s1._rect = { left: 0, top: 0, width: 400, height: 700, right: 400, bottom: 700 };
		const s2 = h.doc.createElement('section');
		s2.className = 'slide';
		// Off-screen to the right via CSS transform, with no horizontal scroller
		s2._rect = { left: 800, top: 0, width: 400, height: 700, right: 1200, bottom: 700 };
		h.body.appendChild(s1);
		h.body.appendChild(s2);

		const { shadow } = h.runScript();
		await flushMicrotasks();

		h.dispatchEvent(shadow.querySelector('[data-am-action="toggle-panel"]'), 'click');
		assert.ok(shadow.querySelector('.am-panel'), 'Panel should open');

		// Clicking off-screen CSS-transform Slide 2 keeps panel open and shows "On Slide 2" hint
		h.dispatchEvent(shadow.querySelector('[data-am-comment-number="2"]'), 'click');
		await flushMicrotasks();
		assert.ok(shadow.querySelector('.am-panel'), 'Panel stays open to show hint for off-screen slide');
		assert.match(shadow.querySelector('[data-am-comment-number="2"]').textContent, /On Slide 2/);

		// Clicking visible Slide 1 on phone (400px) closes the full-width panel so reviewer sees the pin
		h.dispatchEvent(shadow.querySelector('[data-am-comment-number="1"]'), 'click');
		await flushMicrotasks();
		assert.equal(shadow.querySelector('.am-panel'), null, 'Phone panel must close when tapping visible comment');
	}
});

test('set-level [data-slide] keeps hidden slide indices, button ArrowRight bubbles & post/cancel blurs, and focus management stays non-stealing with empty filter restore', async () => {
	// 2. Set-level [data-slide]: hidden 0x0 <div data-slide> with only <blockquote> keeps Slide 3 at slideIndex 2
	{
		let posted = null;
		const h = createFakeDomHarness({
			fetchImpl: async (url, init) => {
				if (init?.method === 'POST') {
					posted = JSON.parse(init.body);
					return new Response(
						JSON.stringify({ comment: { ...posted, commentNumber: 1, createdAt: Date.now(), editedAt: null, resolvedAt: null, resolvedBy: null } }),
						{ status: 201 }
					);
				}
				return new Response(JSON.stringify({ comments: [] }), { status: 200 });
			},
		});
		h.localStore.setItem('am-comments:reviewer-name', 'SlideCounter');
		let deckArrowCount = 0;
		let deckSpaceCount = 0;
		h.doc.addEventListener('keydown', (ev) => {
			if (ev.key === 'ArrowRight') deckArrowCount++;
			if (ev.key === ' ') deckSpaceCount++;
		});

		const d1 = h.doc.createElement('div');
		d1.setAttribute('data-slide', '1');
		d1.hidden = true;
		d1._rect = { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
		const bq1 = h.doc.createElement('blockquote');
		bq1.textContent = 'Quote only slide';
		d1.appendChild(bq1);

		const d2 = h.doc.createElement('div');
		d2.setAttribute('data-slide', '2');
		d2.hidden = true;
		d2._rect = { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
		const sp2 = h.doc.createElement('span');
		sp2.textContent = 'Span only slide';
		d2.appendChild(sp2);

		const d3 = h.doc.createElement('div');
		d3.setAttribute('data-slide', '3');
		d3._rect = { left: 0, top: 0, width: 1200, height: 700, right: 1200, bottom: 700 };
		const h3 = h.doc.createElement('h1');
		h3.textContent = 'Third Slide';
		d3.appendChild(h3);

		h.body.appendChild(d1);
		h.body.appendChild(d2);
		h.body.appendChild(d3);

		const { shadow } = h.runScript();
		await flushMicrotasks();

		// Button ArrowRight bubbles to deck; button Space stays blocked!
		const commentsBtn = shadow.querySelector('[data-am-action="toggle-panel"]');
		commentsBtn.focus();
		h.dispatchEvent(commentsBtn, 'keydown', { key: 'ArrowRight' });
		h.dispatchEvent(commentsBtn, 'keydown', { key: ' ' });
		assert.equal(deckArrowCount, 1, 'ArrowRight on bar button must bubble to deck');
		assert.equal(deckSpaceCount, 0, 'Space on bar button must NOT bubble to deck');

		// Click Slide 3 -> must save slideIndex === 2 (NOT 0!)
		h.dispatchEvent(shadow.querySelector('[data-am-action="toggle-comment-mode"]'), 'click');
		h.dispatchEvent(d3, 'click', { clientX: 200, clientY: 200 });
		const ta = shadow.querySelector('[data-am-composer-textarea]');
		ta.focus();
		// Both ArrowRight & Space stay blocked inside textarea
		h.dispatchEvent(ta, 'keydown', { key: 'ArrowRight' });
		h.dispatchEvent(ta, 'keydown', { key: ' ' });
		assert.equal(deckArrowCount, 1);
		assert.equal(deckSpaceCount, 0);

		ta.value = 'Exact index check';
		h.dispatchEvent(ta, 'input');
		h.dispatchEvent(shadow.querySelector('[data-am-action="post-comment"]'), 'click');
		await flushMicrotasks();
		assert.equal(posted.slideIndex, 2, 'Hidden 0x0 [data-slide] elements must preserve slide indices');

		// After posting, focus is blurred back to document.body so both ArrowRight & Space reach deck
		assert.equal(h.getActiveElement(), h.body);
		h.dispatchEvent(h.getActiveElement(), 'keydown', { key: 'ArrowRight' });
		h.dispatchEvent(h.getActiveElement(), 'keydown', { key: ' ' });
		assert.equal(deckArrowCount, 2);
		assert.equal(deckSpaceCount, 1);
	}

	// 3. Safe focus helper + preventScroll + aria-disabled + empty Open filter focus restoration
	{
		const resolveDeferred = createDeferred();
		let comments = [
			{
				id: '11111111-1111-4111-8111-111111111111',
				slug: 'demo-deck',
				commentNumber: 1,
				authorName: 'A',
				body: 'First',
				pagePath: 'index.html',
				slideIndex: null,
				slideTitle: null,
				quote: null,
				posX: 0.2,
				posY: 0.2,
				fileEtag: '"etag-v1"',
				createdAt: Date.now(),
				editedAt: null,
				resolvedAt: null,
				resolvedBy: null,
			},
			{
				id: '22222222-2222-4222-8222-222222222222',
				slug: 'demo-deck',
				commentNumber: 2,
				authorName: 'A',
				body: 'Second',
				pagePath: 'index.html',
				slideIndex: null,
				slideTitle: null,
				quote: null,
				posX: 0.4,
				posY: 0.4,
				fileEtag: '"etag-v1"',
				createdAt: Date.now(),
				editedAt: null,
				resolvedAt: null,
				resolvedBy: null,
			},
		];
		const h = createFakeDomHarness({
			localStorageMap: new Map([
				['am-comments:reviewer-name', 'A'],
				[
					'am-comments:own:demo-deck',
					JSON.stringify([
						'11111111-1111-4111-8111-111111111111',
						'22222222-2222-4222-8222-222222222222',
					]),
				],
			]),
			fetchImpl: async (url, init) => {
				if (init?.method === 'PATCH') {
					return resolveDeferred.promise;
				}
				return new Response(JSON.stringify({ comments }), { status: 200 });
			},
		});
		const { shadow } = h.runScript();
		await flushMicrotasks();

		h.dispatchEvent(shadow.querySelector('[data-am-action="toggle-panel"]'), 'click');
		const panelBody = shadow.querySelector('.am-panel-body');
		panelBody.scrollTop = 900;

		// Click Resolve on #1 -> uses aria-disabled (NOT disabled), then start editing #2 while Resolve #1 is in flight!
		const resolveBtn1 = shadow.querySelector('[data-am-card-id="11111111-1111-4111-8111-111111111111"] [data-am-action="resolve"]');
		resolveBtn1.focus();
		h.dispatchEvent(resolveBtn1, 'click');
		assert.equal(resolveBtn1.getAttribute('aria-disabled'), 'true');
		assert.equal(resolveBtn1.disabled, false, 'Resolve button uses aria-disabled so focus is not dropped');

		const editBtn2 = shadow.querySelector('[data-am-card-id="22222222-2222-4222-8222-222222222222"] [data-am-action="edit"]');
		h.dispatchEvent(editBtn2, 'click');
		const editTa2 = shadow.querySelector('[data-am-edit-textarea]');
		editTa2.focus();

		// Finish Resolve #1 -> must NOT steal focus away from editTa2 AND must preserve scrollTop!
		comments = [
			{ ...comments[0], resolvedAt: Date.now(), resolvedBy: 'A' },
			comments[1],
		];
		resolveDeferred.resolve(new Response(JSON.stringify({ comment: comments[0] }), { status: 200 }));
		await flushMicrotasks();
		assert.equal(h.getActiveElement(), editTa2, 'Completing Resolve #1 must never steal focus from active Edit #2');
		assert.equal(panelBody.scrollTop, 900, 'Panel scrollTop must stay preserved');

		// Cancel edit #2, switch to Open filter (only #2 left), resolve #2 -> last card disappears -> focus restored with preventScroll!
		h.dispatchEvent(shadow.querySelector('[data-am-action="cancel-edit"]'), 'click');
		h.dispatchEvent(shadow.querySelector('[data-am-filter="open"]'), 'click');
		const resolveBtn2 = shadow.querySelector('[data-am-card-id="22222222-2222-4222-8222-222222222222"] [data-am-action="resolve"]');
		resolveBtn2.focus();
		// Trigger empty state via background refresh resolving #2
		comments = comments.map((c) => ({ ...c, resolvedAt: Date.now(), resolvedBy: 'A' }));
		h.dispatchEvent(h.win, 'focus');
		await flushMicrotasks();
		const activeFilterTab = shadow.querySelector('[data-am-filter="open"]');
		assert.equal(h.getActiveElement(), activeFilterTab, 'Empty Open filter must restore focus to active filter tab');
		assert.equal(activeFilterTab._focusCalls.at(-1)?.preventScroll, true);
	}
});

test('per-comment edit saving, mutation error survival, failed-GET & slow-first-GET merge, touch stopPropagation & touchcancel, containment events, fading quote, and idle WAAPI watcher', async () => {
	// 1. Per-comment savingEditId + readOnly while saving + mutation error banner survives follow-up refresh
	{
		const patchEdit1 = createDeferred();
		let patchCall = 0;
		const comments = [
			{
				id: '11111111-1111-4111-8111-111111111111',
				slug: 'demo-deck',
				commentNumber: 1,
				authorName: 'A',
				body: 'One',
				pagePath: 'index.html',
				slideIndex: null,
				slideTitle: null,
				quote: null,
				posX: 0.2,
				posY: 0.2,
				fileEtag: '"etag-v1"',
				createdAt: Date.now(),
				editedAt: null,
				resolvedAt: null,
				resolvedBy: null,
			},
			{
				id: '22222222-2222-4222-8222-222222222222',
				slug: 'demo-deck',
				commentNumber: 2,
				authorName: 'A',
				body: 'Two',
				pagePath: 'index.html',
				slideIndex: null,
				slideTitle: null,
				quote: null,
				posX: 0.4,
				posY: 0.4,
				fileEtag: '"etag-v1"',
				createdAt: Date.now(),
				editedAt: null,
				resolvedAt: null,
				resolvedBy: null,
			},
		];
		const h = createFakeDomHarness({
			localStorageMap: new Map([
				['am-comments:reviewer-name', 'A'],
				[
					'am-comments:own:demo-deck',
					JSON.stringify([
						'11111111-1111-4111-8111-111111111111',
						'22222222-2222-4222-8222-222222222222',
					]),
				],
			]),
			fetchImpl: async (url, init) => {
				if (init?.method === 'PATCH') {
					patchCall++;
					if (patchCall === 1) return patchEdit1.promise;
					// Second PATCH (resolve failure) fails 500
					return new Response(JSON.stringify({ error: 'Boom' }), { status: 500 });
				}
				return new Response(JSON.stringify({ comments }), { status: 200 });
			},
		});
		const { shadow } = h.runScript();
		await flushMicrotasks();

		h.dispatchEvent(shadow.querySelector('[data-am-action="toggle-panel"]'), 'click');
		// Start editing #1 and click Save (stays in flight -> textarea becomes readOnly)
		h.dispatchEvent(shadow.querySelector('[data-am-card-id="11111111-1111-4111-8111-111111111111"] [data-am-action="edit"]'), 'click');
		const ta1 = shadow.querySelector('[data-am-edit-textarea]');
		ta1.value = 'One edited';
		h.dispatchEvent(ta1, 'input');
		h.dispatchEvent(shadow.querySelector('[data-am-action="save-edit"]'), 'click');
		assert.equal(ta1.readOnly, true, 'Edit textarea must be readOnly while saving');

		// Press Escape to cancel #1 and immediately start editing #2 -> #2 must NOT be locked!
		h.dispatchEvent(h.doc, 'keydown', { key: 'Escape' });
		h.dispatchEvent(shadow.querySelector('[data-am-card-id="22222222-2222-4222-8222-222222222222"] [data-am-action="edit"]'), 'click');
		const ta2 = shadow.querySelector('[data-am-edit-textarea]');
		assert.equal(ta2.readOnly, false, 'Edit #2 must NOT be locked while Edit #1 is in flight');

		// Finish Edit #1 -> Edit #2 stays open & editable!
		patchEdit1.resolve(new Response(JSON.stringify({ comment: { ...comments[0], body: 'One edited' } }), { status: 200 }));
		await flushMicrotasks();
		assert.equal(shadow.querySelector('[data-am-edit-textarea]'), ta2);
		assert.equal(ta2.readOnly, false);

		// Cancel #2, trigger failed Resolve on #2 -> banner stays visible even after follow-up silent GET 200!
		h.dispatchEvent(shadow.querySelector('[data-am-action="cancel-edit"]'), 'click');
		h.dispatchEvent(shadow.querySelector('[data-am-card-id="22222222-2222-4222-8222-222222222222"] [data-am-action="resolve"]'), 'click');
		await flushMicrotasks();
		assert.ok(shadow.querySelector('.am-banner'), 'Failed resolve must show mutation error banner');
		assert.match(shadow.querySelector('.am-banner').textContent, /temporarily unavailable/);
	}

	// 2. Explicit failed-GET ordering + slow first load + successful POST + failed follow-up GET
	{
		const slowInitGet = createDeferred();
		let getCalls = 0;
		const h = createFakeDomHarness({
			localStorageMap: new Map([['am-comments:reviewer-name', 'SlowNet']]),
			fetchImpl: async (url, init) => {
				if (init?.method === 'POST') {
					const sent = JSON.parse(init.body);
					return new Response(
						JSON.stringify({ comment: { ...sent, commentNumber: 1, createdAt: Date.now(), editedAt: null, resolvedAt: null, resolvedBy: null } }),
						{ status: 201 }
					);
				}
				getCalls++;
				if (getCalls === 1) return slowInitGet.promise; // slow initial GET
				return new Response(JSON.stringify({ error: 'Temporary 503' }), { status: 503 }); // follow-up GET fails!
			},
		});
		const { shadow } = h.runScript();

		// Before slowInitGet finishes, user posts a comment; follow-up GET #2 fails 503 -> locally created comment stays visible!
		h.dispatchEvent(shadow.querySelector('[data-am-action="toggle-comment-mode"]'), 'click');
		h.dispatchEvent(h.body, 'click', { clientX: 200, clientY: 200 });
		const ta = shadow.querySelector('[data-am-composer-textarea]');
		ta.value = 'Posted during slow load';
		h.dispatchEvent(ta, 'input');
		h.dispatchEvent(shadow.querySelector('[data-am-action="post-comment"]'), 'click');
		await flushMicrotasks();
		assert.equal(shadow.querySelector('.am-count-pill').textContent, '1', 'Locally posted comment must stay visible when follow-up GET fails');

		// Now slowInitGet resolves with an older comment #99 -> must merge BOTH (#99 + locally posted #1)!
		slowInitGet.resolve(
			new Response(
				JSON.stringify({
					comments: [
						{
							id: '99999999-9999-4999-8999-999999999999',
							slug: 'demo-deck',
							commentNumber: 99,
							authorName: 'Earlier',
							body: 'From slow initial load',
							pagePath: 'index.html',
							slideIndex: null,
							slideTitle: null,
							quote: null,
							posX: 0.1,
							posY: 0.1,
							fileEtag: '"etag-v1"',
							createdAt: Date.now() - 1000,
							editedAt: null,
							resolvedAt: null,
							resolvedBy: null,
						},
					],
				}),
				{ status: 200 }
			)
		);
		await flushMicrotasks();
		assert.equal(shadow.querySelector('.am-count-pill').textContent, '2', 'Slow initial GET must merge with locally posted comment');
	}

	// 2B. Explicit failed-GET ordering: newer GET #2 fails 500 -> earlier in-flight valid GET #1 STILL applies!
	{
		const d1 = createDeferred();
		const d2 = createDeferred();
		let getN = 0;
		const h = createFakeDomHarness({
			fetchImpl: async () => {
				getN++;
				return getN === 1 ? d1.promise : d2.promise;
			},
		});
		const { shadow } = h.runScript();
		h.dispatchEvent(h.win, 'focus'); // starts GET #2

		// Newer GET #2 fails 500 FIRST
		d2.resolve(new Response(JSON.stringify({ error: 'Transient 500' }), { status: 500 }));
		await flushMicrotasks();
		assert.equal(shadow.querySelector('.am-count-pill').textContent, '0');

		// Earlier GET #1 resolves with valid list -> MUST STILL APPLY (failed #2 did not advance lastAppliedFetchSeq!)
		d1.resolve(
			new Response(
				JSON.stringify({
					comments: [
						{
							id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
							slug: 'demo-deck',
							commentNumber: 1,
							authorName: 'ValidFirst',
							body: 'Survived failed newer GET',
							pagePath: 'index.html',
							slideIndex: null,
							slideTitle: null,
							quote: null,
							posX: 0.3,
							posY: 0.3,
							fileEtag: '"etag-v1"',
							createdAt: Date.now(),
							editedAt: null,
							resolvedAt: null,
							resolvedBy: null,
						},
					],
				}),
				{ status: 200 }
			)
		);
		await flushMicrotasks();
		assert.equal(shadow.querySelector('.am-count-pill').textContent, '1', 'Valid GET #1 must still apply after newer GET #2 fails');
	}

	// 3. Touch stopPropagation without preventDefault, touchcancel, 5 containment events, fading quote, & idle WAAPI watcher
	{
		let posted = null;
		const h = createFakeDomHarness({
			localStorageMap: new Map([['am-comments:reviewer-name', 'TouchTester']]),
			fetchImpl: async (url, init) => {
				if (init?.method === 'POST') {
					posted = JSON.parse(init.body);
					return new Response(
						JSON.stringify({ comment: { ...posted, commentNumber: 1, createdAt: Date.now(), editedAt: null, resolvedAt: null, resolvedBy: null } }),
						{ status: 201 }
					);
				}
				return new Response(
					JSON.stringify({ comments: posted ? [{ ...posted, commentNumber: 1, createdAt: Date.now(), editedAt: null, resolvedAt: null, resolvedBy: null }] : [] }),
					{ status: 200 }
				);
			},
		});

		let leakedDeckEvents = 0;
		for (const evType of ['touchmove', 'touchcancel', 'pointermove', 'dblclick', 'contextmenu', 'touchstart', 'pointerdown']) {
			h.body.addEventListener(evType, () => leakedDeckEvents++);
		}

		// Fading stacked deck: hidden slide 1 + visible slide 2
		const s1 = h.doc.createElement('section');
		s1.className = 'slide';
		s1._computed = { display: 'block', visibility: 'visible', opacity: '0' };
		const s1p = h.doc.createElement('p');
		s1p.textContent = 'SECRET HIDDEN SLIDE QUOTE';
		s1.appendChild(s1p);
		const s2 = h.doc.createElement('section');
		s2.className = 'slide';
		s2._computed = { display: 'block', visibility: 'visible', opacity: '1' };
		s2._rect = { left: 0, top: 0, width: 1000, height: 600, right: 1000, bottom: 600 };
		const s2p = h.doc.createElement('p');
		s2p.textContent = 'Visible slide quote text';
		s2p._rect = { left: 50, top: 50, width: 400, height: 40, right: 450, bottom: 90 };
		s2.appendChild(s2p);
		h.body.appendChild(s1);
		h.body.appendChild(s2);
		h.setElementsFromPoint(() => [s1p, s1, s2p, s2, h.body]);

		const { shadow } = h.runScript();
		await flushMicrotasks();

		// All 5 extra containment events inside Shadow DOM must NOT leak to deck body
		const btn = shadow.querySelector('[data-am-action="toggle-panel"]');
		for (const evType of ['touchmove', 'touchcancel', 'pointermove', 'dblclick', 'contextmenu']) {
			h.dispatchEvent(btn, evType);
		}
		assert.equal(leakedDeckEvents, 0, 'Shadow DOM containment must stop touchmove/touchcancel/pointermove/dblclick/contextmenu');

		// Enter Comment mode: touchstart + pointerdown(touch) stop propagation WITHOUT preventDefault; touchcancel cancels tap!
		h.dispatchEvent(shadow.querySelector('[data-am-action="toggle-comment-mode"]'), 'click');
		const pdTouch = h.dispatchEvent(s2, 'pointerdown', { pointerType: 'touch', clientX: 100, clientY: 100 });
		assert.equal(pdTouch.propagationStopped, true);
		assert.equal(pdTouch.defaultPrevented, false, 'Touch pointerdown must not preventDefault');
		const ts = h.dispatchEvent(s2, 'touchstart', { touches: [{ clientX: 100, clientY: 100 }] });
		assert.equal(ts.propagationStopped, true);
		assert.equal(ts.defaultPrevented, false, 'Passive touchstart must not preventDefault');
		assert.equal(leakedDeckEvents, 0, 'Deck body must not receive touchstart/pointerdown in Comment mode');

		// touchcancel clears gesture so subsequent touchend does NOT open composer
		h.dispatchEvent(s2, 'touchcancel');
		h.dispatchEvent(s2, 'touchend', { touches: [], changedTouches: [{ clientX: 100, clientY: 100 }] });
		assert.equal(shadow.querySelector('[data-am-composer-textarea]'), null, 'touchcancel must prevent composer open');

		// Click hits hidden s1p -> quote must come from visible s2p via elementsFromPoint!
		h.dispatchEvent(s1p, 'click', { clientX: 200, clientY: 70 });
		const ta = shadow.querySelector('[data-am-composer-textarea]');
		ta.value = 'Fading quote check';
		h.dispatchEvent(ta, 'input');
		h.dispatchEvent(shadow.querySelector('[data-am-action="post-comment"]'), 'click');
		await flushMicrotasks();
		assert.equal(posted.quote, 'Visible slide quote text', 'Fading deck quote must come from visible slide, not hidden slide');

		// Idle timer-started element.animate(): move s2._rect while returning a running finite animation from document.getAnimations()
		const pin = shadow.querySelector('[data-am-pin-number="1"]');
		assert.equal(pin.style.left, '200.0px');
		h.flushRaf(10);
		assert.equal(h.pendingFrames(), 0, 'Boot and interaction frames must drain before the idle animation');
		s2._rect = { left: 300, top: 0, width: 1000, height: 600, right: 1300, bottom: 600 };
		h.setGetAnimations(() => [
			{
				playState: 'running',
				currentTime: 50,
				effect: {
					target: s2,
					getTiming: () => ({ duration: 1000, iterations: 1, delay: 0 }),
				},
			},
		]);
		h.runIntervals(250);
		assert.equal(h.pendingFrames(), 1, 'Only the interval may restart animation tracking');
		h.flushRaf();
		assert.equal(pin.style.left, '500.0px', 'Idle WAAPI animation watcher must detect running animation and move pin');
	}
});

function round4Comment(number, fields = {}) {
	return {
		id: `11111111-1111-4111-8111-${String(number).padStart(12, '0')}`,
		slug: 'demo-deck',
		commentNumber: number,
		authorName: 'Sam',
		body: `Note ${number}`,
		pagePath: 'index.html',
		slideIndex: null,
		slideTitle: null,
		quote: null,
		posX: 0.5,
		posY: 0.5,
		fileEtag: '"etag-v1"',
		createdAt: Date.now(),
		editedAt: null,
		resolvedAt: null,
		resolvedBy: null,
		...fields,
	};
}

function barControls(h, shadow) {
	const action = (name, scope = shadow) => scope.querySelector(`[data-am-action="${name}"]`);
	const click = (node) => h.dispatchEvent(node, 'click', { clientX: 200, clientY: 200 });
	return {
		action,
		click,
		act: (name, scope) => click(action(name, scope)),
		card: (number) => shadow.querySelector(`[data-am-comment-number="${number}"]`),
		edit: () => shadow.querySelector('[data-am-edit-textarea]'),
		type(node, value) {
			node.value = value;
			h.dispatchEvent(node, 'input');
		},
		escape: () => h.dispatchEvent(h.getActiveElement(), 'keydown', { key: 'Escape' }),
	};
}

test('page scroller selection uses the visible inner content and caches pin drawing', async () => {
	for (const { width, docHeight, bodyOverflow, hasMain, expectedY } of [
		{ width: 1280, docHeight: 816, hasMain: true, expectedY: 800 / 3200 },
		{ width: 1280, docHeight: 5000, bodyOverflow: 'hidden', hasMain: true, expectedY: 800 / 3200 },
		{ width: 1920, docHeight: 800, hasMain: true, expectedY: 800 / 3200 },
		{ width: 1280, docHeight: 5000, hasMain: true, expectedY: 200 / 5000 },
		{ width: 1280, docHeight: 800, hasMain: false, expectedY: 200 / 800 },
	]) {
		let posted;
		const h = createFakeDomHarness({
			innerWidth: width, docScrollWidth: width, docScrollHeight: docHeight,
			fetchImpl: async (_url, init) => {
				if (init.method === 'POST') {
					posted = JSON.parse(init.body);
					return Response.json({ comment: { ...round4Comment(1), ...posted } }, { status: 201 });
				}
				return Response.json({ comments: posted ? [{ ...round4Comment(1), ...posted }] : [] });
			},
		});
		h.localStore.setItem('am-comments:reviewer-name', 'Sam');
		h.body._computed.overflowY = bodyOverflow;
		const main = h.doc.createElement('main');
		Object.assign(main, {
			_rect: { left: 0, top: 0, width: 900, height: 800, right: 900, bottom: 800 },
			clientWidth: 900, clientHeight: 800, scrollWidth: 900, scrollHeight: 3200, scrollTop: 600,
		});
		main._computed.overflowY = 'auto';
		if (hasMain) h.body.appendChild(main);
		for (const tag of ['pre', 'table']) {
			const small = h.doc.createElement(tag);
			// More vertical range than any page scroller, but too short to qualify.
			Object.assign(small, { _rect: { top: 50, left: 0, width: 1280, height: 250 }, clientHeight: 250, scrollHeight: 10000 });
			small._computed.overflowY = 'auto';
			h.body.appendChild(small);
		}
		const scan = h.body.querySelectorAll.bind(h.body);
		let scans = 0;
		h.body.querySelectorAll = (selector) => {
			if (selector === '*') scans++;
			return scan(selector);
		};
		let now = 0;
		h.win.performance.now = () => now;
		const { shadow } = h.runScript();
		const ui = barControls(h, shadow);
		await flushMicrotasks();
		ui.act('toggle-comment-mode');
		ui.click(hasMain ? main : h.body);
		ui.type(shadow.querySelector('[data-am-composer-textarea]'), 'Pin coordinate');
		ui.act('post-comment');
		await flushMicrotasks();
		assert.equal(posted.posY, expectedY);
		const pin = shadow.querySelector('[data-am-pin-number="1"]');
		assert.equal(pin.style.top, '200.0px');
		const firstScanCount = scans;
		assert.equal(firstScanCount, 1);
		if (hasMain) main.scrollTop += 75;
		for (let frame = 0; frame < 3; frame++) {
			h.dispatchEvent(hasMain ? main : h.win, 'scroll');
			h.flushRaf();
		}
		assert.equal(scans, firstScanCount, 'Scroll frames must reuse the discovered candidate');
		if (hasMain && expectedY === 800 / 3200) assert.equal(pin.style.top, '125.0px');
		h.dispatchEvent(h.win, 'resize');
		h.flushRaf();
		assert.equal(scans, firstScanCount, 'Invalidation during the throttle interval must wait');
		now = 1000;
		h.runTimeouts();
		h.flushRaf();
		assert.equal(scans, firstScanCount * 2);
		now = 2000;
		h.body.appendChild(h.doc.createElement('div'));
		h.notifyMutation(h.body, 'childList');
		h.flushRaf();
		assert.equal(scans, firstScanCount * 3);
	}
});

test('card navigation scrolls both axes together and leaves hidden or unreachable decks in place', async () => {
	for (const mode of ['window', 'inner', 'htmlY', 'bodyX', 'bodyY', 'negativeX', 'visibleX']) {
		const inner = mode === 'inner';
		const comment = round4Comment(1, { slideIndex: 2 });
		const h = createFakeDomHarness({
			docScrollWidth: inner ? 1280 : 4000,
			docScrollHeight: inner ? 800 : 3000,
			fetchImpl: async () => Response.json({ comments: [comment] }),
		});
		if (mode === 'htmlY') h.docEl._computed.overflowY = 'clip';
		if (mode === 'bodyX') h.body._computed.overflowX = 'hidden';
		if (mode === 'bodyY') h.body._computed.overflowY = 'hidden';
		const main = h.doc.createElement('main');
		const calls = inner ? [] : h.scrollCalls;
		if (inner) {
			Object.assign(main, {
				_rect: { left: 0, top: 0, width: 1200, height: 760, right: 1200, bottom: 760 },
				clientWidth: 1200, clientHeight: 760, scrollWidth: 4000, scrollHeight: 3000,
				scrollTo(options) { calls.push(options); },
			});
			Object.assign(main._computed, { overflowX: 'auto', overflowY: 'auto' });
			h.body.appendChild(main);
		}
		for (let i = 0; i < 3; i++) {
			const slide = h.doc.createElement('section');
			slide.className = 'slide';
			const x = ['htmlY', 'bodyY', 'visibleX'].includes(mode) ? 0 : mode === 'negativeX' ? -2200 : 2200;
			const y = ['bodyX', 'negativeX'].includes(mode) ? 0 : 1800;
			slide._rect = { left: x, top: y, width: 400, height: 400, right: x + 400, bottom: y + 400 };
			(inner ? main : h.body).appendChild(slide);
		}
		const { shadow } = h.runScript();
		const ui = barControls(h, shadow);
		await flushMicrotasks();
		ui.act('toggle-panel');
		ui.click(ui.card(1));
		if (['window', 'inner', 'visibleX'].includes(mode)) {
			assert.equal(calls.length, 1, mode);
			assert.equal(calls[0].behavior, 'smooth');
			assert.equal(calls[0].top, inner ? 1620 : 1600);
			assert.equal(calls[0].left, mode === 'visibleX' ? undefined : inner ? 1800 : 1760);
			assert.doesNotMatch(ui.card(1).textContent, /switch to that slide/);
		} else {
			assert.equal(calls.length, 0, mode);
			assert.match(ui.card(1).textContent, /On Slide 3 — switch to that slide/);
		}
	}
});

test('numbered and icon dots yield to real sections, and list slides are indexed as a set', async () => {
	for (const useList of [false, true]) {
		let posted;
		const h = createFakeDomHarness({
			fetchImpl: async (_url, init) => {
				if (init.method !== 'POST') return Response.json({ comments: [] });
				posted = JSON.parse(init.body);
				return Response.json({ comment: { ...round4Comment(1), ...posted } }, { status: 201 });
			},
		});
		h.localStore.setItem('am-comments:reviewer-name', 'Sam');
		const parent = h.doc.createElement(useList ? 'ol' : 'main');
		h.body.appendChild(parent);
		let second;
		for (let i = 0; i < 2; i++) {
			const slide = h.doc.createElement(useList ? 'li' : 'section');
			if (useList) slide.setAttribute('data-slide', String(i));
			slide.hidden = i === 0;
			const title = h.doc.createElement(i === 0 ? 'blockquote' : 'h1');
			title.textContent = i === 0 ? 'Intro' : 'Second';
			slide.appendChild(title);
			parent.appendChild(slide);
			if (i === 1) second = slide;
			if (!useList) {
				const dot = h.doc.createElement('div');
				dot.setAttribute('data-slide', String(i));
				const label = h.doc.createElement(i === 0 ? 'span' : 'i');
				if (i === 0) label.textContent = '1';
				dot.appendChild(label);
				h.body.appendChild(dot);
			}
		}
		const { shadow } = h.runScript();
		const ui = barControls(h, shadow);
		await flushMicrotasks();
		ui.act('toggle-comment-mode');
		ui.click(second);
		ui.type(shadow.querySelector('[data-am-composer-textarea]'), 'On second slide');
		ui.act('post-comment');
		await flushMicrotasks();
		assert.equal(posted.slideIndex, 1);
		assert.equal(posted.slideTitle, 'Second');
	}
});

test('empty periodic refresh keeps focus and text in name and composer fields', async () => {
	const h = createFakeDomHarness();
	const { shadow } = h.runScript();
	const ui = barControls(h, shadow);
	await flushMicrotasks();
	ui.act('toggle-panel');
	ui.act('toggle-comment-mode');
	const name = shadow.querySelector('[data-am-name-input]');
	const checkRefresh = async (field) => {
		ui.type(field, 'before');
		h.runIntervals(30000);
		await flushMicrotasks();
		assert.equal(h.getActiveElement(), field);
		assert.equal(field.value, 'before');
		ui.type(field, 'before after');
		assert.equal(field.value, 'before after');
	};
	await checkRefresh(name);
	ui.act('save-name');
	ui.click(h.body);
	await checkRefresh(shadow.querySelector('[data-am-composer-textarea]'));
	ui.escape();
	assert.equal(shadow.activeElement, null, 'Escape must release composer focus back to the deck');
});

test('overlapping edits keep Save focused and unlock a replacement editor without closing it', async () => {
	const comments = [round4Comment(1), round4Comment(2)];
	const pending = comments.map(() => createDeferred());
	const requests = [];
	const h = createFakeDomHarness({
		fetchImpl: async (url, init) => {
			if (init.method !== 'PATCH') return Response.json({ comments });
			const index = comments.findIndex(({ id }) => url.endsWith(id));
			requests.push(index);
			return pending[index].promise;
		},
	});
	h.localStore.setItem('am-comments:own:demo-deck', JSON.stringify(comments.map(({ id }) => id)));
	const { shadow } = h.runScript();
	const ui = barControls(h, shadow);
	await flushMicrotasks();
	ui.act('toggle-panel');
	for (const number of [1, 2]) {
		ui.act('edit', ui.card(number));
		ui.type(ui.edit(), `Saving ${number}`);
		const save = ui.action('save-edit');
		save.focus();
		ui.click(save);
		assert.equal(save.disabled, false);
		assert.equal(save.getAttribute('aria-disabled'), 'true');
		assert.equal(shadow.activeElement, save);
		ui.click(save);
		ui.escape();
	}
	assert.deepEqual(requests, [0, 1], 'Repeating Save while pending cannot send a second PATCH');
	ui.act('edit', ui.card(1));
	const replacement = ui.edit();
	assert.equal(replacement.readOnly, true, 'The same comment still has a pending save');
	assert.equal(replacement.value, 'Saving 1');
	const replacementSave = ui.action('save-edit');
	assert.equal(replacementSave.getAttribute('aria-disabled'), 'true');
	comments[0].body = 'Saving 1';
	pending[0].resolve(Response.json({ comment: comments[0] }));
	await flushMicrotasks();
	assert.equal(ui.edit(), replacement);
	assert.equal(shadow.activeElement, replacement);
	assert.equal(replacement.readOnly, false);
	assert.equal(replacement.value, 'Saving 1');
	assert.equal(replacementSave.getAttribute('aria-disabled'), null);
	ui.type(replacement, 'Replacement draft');
	comments[1].body = 'Saving 2';
	pending[1].resolve(Response.json({ comment: comments[1] }));
	await flushMicrotasks();
	assert.equal(ui.edit(), replacement);
	assert.equal(replacement.value, 'Replacement draft');
});

test('Post finishing while an edit is in progress preserves the edit focus and text', async () => {
	const pendingPost = createDeferred();
	const comments = [round4Comment(1)];
	let payload;
	const h = createFakeDomHarness({
		fetchImpl: async (_url, init) => {
			if (init.method === 'POST') {
				payload = JSON.parse(init.body);
				return pendingPost.promise;
			}
			return Response.json({ comments });
		},
	});
	h.localStore.setItem('am-comments:reviewer-name', 'Sam');
	h.localStore.setItem('am-comments:own:demo-deck', JSON.stringify([comments[0].id]));
	const { shadow } = h.runScript();
	const ui = barControls(h, shadow);
	await flushMicrotasks();
	ui.act('toggle-panel');
	ui.act('toggle-comment-mode');
	ui.click(h.body);
	ui.type(shadow.querySelector('[data-am-composer-textarea]'), 'New note');
	ui.act('post-comment');
	ui.act('edit', ui.card(1));
	const editor = ui.edit();
	ui.type(editor, 'Draft edit');
	comments.push({ ...round4Comment(2), ...payload });
	pendingPost.resolve(Response.json({ comment: comments[1] }, { status: 201 }));
	await flushMicrotasks();
	assert.equal(shadow.activeElement, editor);
	assert.equal(editor.value, 'Draft edit');
	assert.equal(shadow.querySelector('[data-am-composer-textarea]'), null);
});

test('Comment mode contains all swipe touch events while preserving their default behavior', async () => {
	const h = createFakeDomHarness();
	h.localStore.setItem('am-comments:reviewer-name', 'Sam');
	const { shadow } = h.runScript();
	const ui = barControls(h, shadow);
	await flushMicrotasks();
	ui.act('toggle-comment-mode');
	const events = ['touchstart', 'touchmove', 'touchend'];
	const received = [];
	for (const type of events) h.body.addEventListener(type, () => received.push(type));
	const start = { clientX: 300, clientY: 300 };
	const end = { clientX: 300, clientY: 100 };
	for (const [type, touches] of [[events[0], [start]], [events[1], [end]], [events[2], []]]) {
		const event = h.dispatchEvent(h.body, type, { touches, changedTouches: [end] });
		assert.equal(event.defaultPrevented, false, type);
	}
	assert.deepEqual(received, []);
	assert.equal(shadow.querySelector('[data-am-composer-textarea]'), null);
});

test('Resolve leaves focus with the deck after an outside gesture and preserves another card’s active control on refresh', async () => {
	const resolve = createDeferred();
	const comments = [round4Comment(1), round4Comment(2)];
	const h = createFakeDomHarness({
		fetchImpl: async (_url, init) => init.method === 'PATCH' ? resolve.promise : Response.json({ comments }),
	});
	h.localStore.setItem('am-comments:own:demo-deck', JSON.stringify([comments[1].id]));
	const { shadow } = h.runScript();
	const ui = barControls(h, shadow);
	await flushMicrotasks();
	ui.act('toggle-panel');
	ui.act('edit', ui.card(2));
	const editor = ui.edit();
	const button = ui.action('resolve', ui.card(1));
	button.focus();
	h.runIntervals(30000);
	await flushMicrotasks();
	const refreshedButton = ui.action('resolve', ui.card(1));
	assert.notEqual(refreshedButton, button);
	assert.equal(shadow.activeElement, refreshedButton);
	assert.equal(ui.edit(), editor);
	ui.click(refreshedButton);
	h.dispatchEvent(h.body, 'pointerdown');
	refreshedButton.blur();
	comments[0].resolvedAt = Date.now();
	resolve.resolve(Response.json({ comment: comments[0] }));
	await flushMicrotasks();
	assert.equal(shadow.activeElement, null);
	assert.ok(ui.action('reopen', ui.card(1)));
});

test('Resolve and Delete error banners clear only when a refresh confirms the requested result', async () => {
	for (const operation of ['resolve', 'reopen', 'delete']) {
		const comment = round4Comment(1, { resolvedAt: operation === 'reopen' ? Date.now() : null });
		const comments = [comment, round4Comment(2)];
		const h = createFakeDomHarness({
			fetchImpl: async (_url, init) => init.method === 'GET'
				? Response.json({ comments })
				: new Response(null, { status: 500 }),
		});
		h.localStore.setItem('am-comments:own:demo-deck', JSON.stringify([comment.id]));
		let scrolledRow;
		h.FakeNode.prototype.scrollIntoView = function (options) { scrolledRow = [this, options.block]; };
		const { shadow } = h.runScript();
		const ui = barControls(h, shadow);
		await flushMicrotasks();
		ui.act('toggle-panel');
		ui.act(operation, ui.card(1));
		if (operation === 'delete') {
			const confirm = ui.action('confirm-delete', ui.card(1));
			assert.equal(shadow.activeElement, confirm);
			assert.deepEqual(scrolledRow, [confirm.closest('.am-delete-confirm'), 'nearest']);
			ui.click(confirm);
		}
		await flushMicrotasks();
		const errorBanner = shadow.querySelector('.am-banner');
		assert.ok(errorBanner, `Unable to ${operation} remains visible until confirmed`);
		assert.match(errorBanner.textContent, /temporarily unavailable/);
		comments[1].resolvedAt = Date.now();
		h.runIntervals(30000);
		await flushMicrotasks();
		assert.ok(shadow.querySelector('.am-banner'), 'Another comment changing is insufficient');
		if (operation === 'delete') comments.shift();
		else comment.resolvedAt = operation === 'resolve' ? Date.now() : null;
		h.runIntervals(30000);
		await flushMicrotasks();
		assert.equal(shadow.querySelector('.am-banner'), null);
	}
});

test('pins still track a seven-second transition after the five-second deadline', async () => {
	const h = createFakeDomHarness({
		fetchImpl: async () => Response.json({ comments: [round4Comment(1, { slideIndex: 0 })] }),
	});
	const slide = h.doc.createElement('section');
	slide.className = 'slide';
	h.body.appendChild(slide);
	let now = 0;
	h.win.performance.now = () => now;
	const { shadow } = h.runScript();
	await flushMicrotasks();
	h.flushRaf(10);
	assert.equal(h.pendingFrames(), 0);

	// Some engines only report the running transition after transitionrun fires.
	h.dispatchEvent(slide, 'transitionrun');
	h.setGetAnimations(() => now < 7000 ? [{
		playState: 'running',
		currentTime: now,
		effect: { target: slide, getTiming: () => ({ duration: 7000, iterations: 1 }) },
	}] : []);
	for (const time of [16, 4900, 5100, 6200, 7000]) {
		now = time;
		slide._rect.left = time / 25;
		h.flushRaf();
		assert.equal(shadow.querySelector('[data-am-pin-number="1"]').style.left, (500 + time / 25).toFixed(1) + 'px');
	}
});

function setBox(node, left, top, width, height) {
	node._rect = { left, top, width, height, right: left + width, bottom: top + height };
	node.clientWidth = width;
	node.clientHeight = height;
	node.scrollWidth = width;
	node.scrollHeight = height;
	return node;
}

test('layout changes rescan once per second for pins and synchronously for clicks', async () => {
	for (const change of ['class', 'style', 'hidden', 'open', 'load', 'toggle', 'transitionend']) {
		const comment = round4Comment(1, { posY: 0.5 });
		const h = createFakeDomHarness({ fetchImpl: async () => Response.json({ comments: [comment] }) });
		h.localStore.setItem('am-comments:reviewer-name', 'Sam');
		const main = setBox(h.doc.createElement('main'), 0, 0, 900, 800);
		const details = change === 'open' || change === 'toggle' ? h.doc.createElement('details') : null;
		Object.assign(main._computed, { display: details ? 'block' : 'none', overflowY: 'auto' });
		main.scrollHeight = 2400;
		main.scrollTop = 550;
		if (details) h.body.appendChild(details);
		(details || h.body).appendChild(main);
		let now = 0;
		h.win.performance.now = () => now;
		let scans = 0;
		const scan = h.body.querySelectorAll.bind(h.body);
		h.body.querySelectorAll = (selector) => {
			if (selector === '*') scans++;
			return scan(selector);
		};
		const { shadow } = h.runScript();
		const ui = barControls(h, shadow);
		await flushMicrotasks();
		const pin = shadow.querySelector('[data-am-pin-number="1"]');
		assert.equal(pin.style.top, '400.0px');

		main._computed.display = 'block';
		if (details) details.setAttribute('open', '');
		for (now = 100; now < 1000; now += 100) {
			if (['load', 'toggle', 'transitionend'].includes(change)) h.dispatchEvent(details || main, change);
			else h.notifyMutation(details || main, 'attributes', change);
			h.flushRaf();
		}
		assert.equal(scans, 1, change);
		h.runTimeouts();
		h.flushRaf();
		assert.equal(scans, 2, change);
		assert.equal(pin.style.top, '650.0px', change);

		// Cache cannot fix up the stored coordinates after this click. Switch layout
		// and click before a MutationObserver or another animation frame can run.
		main._computed.display = 'none';
		const replacement = setBox(h.doc.createElement('main'), 0, 0, 900, 700);
		replacement._computed.overflowY = 'auto';
		replacement.scrollHeight = 2000;
		replacement.scrollTop = 600;
		h.body.appendChild(replacement);
		ui.act('toggle-comment-mode');
		ui.click(replacement);
		assert.equal(scans, 3, change);
		assert.equal(shadow.querySelector('.am-pin.is-draft').style.top, '200.0px');

		ui.escape();
		replacement._computed.display = 'none';
		main._computed.display = 'block';
		main.scrollTop = 0;
		ui.act('toggle-panel');
		ui.click(ui.card(1));
		assert.equal(scans, 4, change);
		assert.equal(main.scrollTop, 800, change);
		assert.equal(replacement.scrollTop, 600, change);
	}
});

test('visible content wins over narrow or off-screen scrollers while a long page beats its log', async () => {
	for (const mode of ['sidebar', 'drawer', 'log']) {
		const h = createFakeDomHarness({
			docScrollHeight: mode === 'log' ? 2500 : 800,
			fetchImpl: async () => Response.json({ comments: [round4Comment(1, { posY: 0.5 })] }),
		});
		const main = setBox(h.doc.createElement('main'), 0, 0, 900, 800);
		main._computed.overflowY = 'auto';
		main.scrollHeight = 2400;
		main.scrollTop = 600;
		if (mode !== 'log') h.body.appendChild(main);
		const small = setBox(h.doc.createElement('aside'), mode === 'drawer' ? 1280 : 0, 0, 260, mode === 'log' ? 480 : 800);
		small._computed.overflowY = 'auto';
		small.scrollHeight = 7200;
		h.body.appendChild(small);
		const { shadow } = h.runScript();
		const ui = barControls(h, shadow);
		await flushMicrotasks();
		ui.act('toggle-panel');
		ui.click(ui.card(1));
		if (mode === 'log') assert.equal(h.win.scrollY, 850);
		else assert.equal(shadow.querySelector('[data-am-pin-number="1"]').style.top, '600.0px', mode);
		assert.equal(small.scrollTop, 0, mode);
	}
});

test('media, backgrounds and text-only slide sets keep their indices without overriding real sections', async () => {
	for (const mode of ['img', 'canvas', 'video', 'iframe', 'background', 'short-text', 'long-text', 'outline']) {
		let posted;
		const h = createFakeDomHarness({
			fetchImpl: async (_url, init) => {
				if (init.method !== 'POST') return Response.json({ comments: [] });
				posted = JSON.parse(init.body);
				return Response.json({ comment: { ...round4Comment(1), ...posted } }, { status: 201 });
			},
		});
		h.localStore.setItem('am-comments:reviewer-name', 'Sam');
		let target;
		for (let index = 0; index < 2; index++) {
			// Media and long text are deliberately too small to qualify by dimensions.
			const slide = setBox(h.doc.createElement(mode === 'outline' ? 'section' : 'div'), 0, 0,
				mode === 'short-text' ? 1000 : 360, mode === 'short-text' ? 600 : 300);
			slide.hidden = index === 0;
			if (mode !== 'outline') slide.setAttribute('data-slide', String(index));
			if (mode === 'background') slide._computed.backgroundImage = 'linear-gradient(red, blue)';
			else if (mode === 'short-text') slide.textContent = 'Summary';
			else if (mode === 'long-text') slide.textContent = 'This is a long standalone slide caption';
			else if (mode === 'outline') {
				slide.appendChild(h.doc.createElement('h1'));
				for (const [tag, child] of [['li', 'span'], ['span', 'svg'], ['div', 'img']]) {
					const dot = setBox(h.doc.createElement(tag), 0, 0, 80, 30);
					dot.setAttribute('data-slide', String(index));
					dot.appendChild(h.doc.createElement(child));
					if (tag === 'li') dot.textContent = 'A long label in the table of contents';
					h.body.appendChild(dot);
				}
			} else slide.appendChild(h.doc.createElement(mode));
			h.body.appendChild(slide);
			if (index === 1) target = slide;
		}
		const { shadow } = h.runScript();
		const ui = barControls(h, shadow);
		await flushMicrotasks();
		ui.act('toggle-comment-mode');
		ui.click(target);
		ui.type(shadow.querySelector('[data-am-composer-textarea]'), mode);
		ui.act('post-comment');
		await flushMicrotasks();
		assert.equal(posted.slideIndex, 1, mode);
	}
});

test('card scroll handles partially clipped pins, layered scrollers, toolbar overlap and an interrupted scroll', async () => {
	for (const mode of ['wide-slide', 'whole-page', 'nested', 'body', 'toolbar', 'fixed-toolbar', 'interrupt']) {
		const comments = [round4Comment(1, {
			slideIndex: mode === 'whole-page' ? null : 0,
			posX: 0.95,
			posY: ['toolbar', 'fixed-toolbar'].includes(mode) ? 0.96 : 0.5,
		})];
		const h = createFakeDomHarness({
			docScrollWidth: 1500,
			docScrollHeight: mode === 'fixed-toolbar' ? 800 : 3900,
			fetchImpl: async () => Response.json({ comments }),
		});
		h.docEl._computed.overflowX = 'hidden';
		const layered = mode === 'nested' || mode === 'body';
		const container = mode === 'body' ? h.body : h.doc.createElement('main');
		if (layered) {
			setBox(container, 0, mode === 'body' ? 0 : 1100, 1280, 700);
			container.scrollHeight = 2300;
			container._computed.overflowY = 'auto';
			if (mode === 'nested') h.body.appendChild(container);
		}
		if (mode !== 'whole-page') {
			const slide = setBox(h.doc.createElement('section'), 0,
				['toolbar', 'fixed-toolbar'].includes(mode) ? 0 : mode === 'body' ? 2050 : mode === 'nested' ? 2420 : 1700,
				1440, 800);
			slide.className = 'slide';
			(layered ? container : h.body).appendChild(slide);
		}
		if (mode === 'interrupt') {
			const slide = setBox(h.doc.createElement('section'), 0, 0, 1200, 600);
			slide.className = 'slide';
			h.body.appendChild(slide);
			comments.push(round4Comment(2, { slideIndex: 1 }));
			// Model a preceding smooth scroll still at its starting point.
			h.win.scrollTo = (options) => h.scrollCalls.push(options);
		}
		const { shadow } = h.runScript();
		const ui = barControls(h, shadow);
		await flushMicrotasks();
		if (mode.endsWith('toolbar')) setBox(shadow.querySelector('.am-toolbar'), 950, 736, 320, 48);
		ui.act('toggle-panel');
		ui.click(ui.card(1));
		assert.doesNotMatch(ui.card(1).textContent, /switch to that slide/, mode);
		assert.equal(h.win.scrollX, 0, mode);
		if (mode === 'fixed-toolbar') assert.equal(h.scrollCalls.length, 0, mode);
		else assert.ok(h.scrollCalls[0].top > 0, mode);
		if (layered) assert.ok(container.scrollTop > 1000, mode);
		if (mode === 'interrupt') {
			ui.click(ui.card(2));
			assert.equal(h.scrollCalls.length, 2);
			assert.equal(h.scrollCalls[1].behavior, 'auto');
			assert.equal(h.scrollCalls[1].top, 0);
			assert.equal(h.scrollCalls[1].left, 0);
		}
	}
});

test('reopened edit keeps pending text through failure and a successful retry restores Edit focus', async () => {
	const comment = round4Comment(1);
	const failed = createDeferred();
	let attempts = 0;
	const h = createFakeDomHarness({
		fetchImpl: async (_url, init) => {
			if (init.method !== 'PATCH') return Response.json({ comments: [comment] });
			if (++attempts === 1) return failed.promise;
			comment.body = JSON.parse(init.body).body;
			return Response.json({ comment });
		},
	});
	h.localStore.setItem('am-comments:own:demo-deck', JSON.stringify([comment.id]));
	const { shadow } = h.runScript();
	const ui = barControls(h, shadow);
	await flushMicrotasks();
	ui.act('toggle-panel');
	ui.act('edit', ui.card(1));
	ui.type(ui.edit(), 'My pending text');
	ui.act('save-edit');
	assert.equal(shadow.activeElement, ui.action('save-edit'));
	ui.escape();
	ui.act('edit', ui.card(1));
	assert.equal(ui.edit().value, 'My pending text');
	assert.equal(ui.edit().readOnly, true);
	failed.resolve(new Response(null, { status: 503 }));
	await flushMicrotasks();
	assert.equal(ui.edit().value, 'My pending text');
	assert.equal(ui.edit().readOnly, false);
	assert.match(shadow.querySelector('[data-am-edit-error]').textContent, /temporarily unavailable/);
	ui.act('save-edit');
	await flushMicrotasks();
	assert.equal(comment.body, 'My pending text');
	assert.equal(shadow.activeElement, ui.action('edit', ui.card(1)));
});

test('Resolve focuses Reopen, an unrelated edit preserves a failed Resolve notice, and deletion clears it', async () => {
	const comments = [round4Comment(1), round4Comment(2)];
	const h = createFakeDomHarness({
		fetchImpl: async (url, init) => {
			if (init.method === 'GET') return Response.json({ comments });
			const payload = JSON.parse(init.body);
			if (url.endsWith(comments[0].id) && payload.resolved) return new Response(null, { status: 500 });
			const target = comments[1];
			if (payload.resolved) target.resolvedAt = Date.now();
			else target.body = payload.body;
			return Response.json({ comment: target });
		},
	});
	h.localStore.setItem('am-comments:own:demo-deck', JSON.stringify([comments[1].id]));
	const { shadow } = h.runScript();
	const ui = barControls(h, shadow);
	await flushMicrotasks();
	ui.act('toggle-panel');
	ui.act('resolve', ui.card(1));
	await flushMicrotasks();
	ui.act('edit', ui.card(2));
	ui.type(ui.edit(), 'Unrelated edit');
	ui.act('save-edit');
	await flushMicrotasks();
	assert.ok(shadow.querySelector('.am-banner'));
	const resolve = ui.action('resolve', ui.card(2));
	resolve.focus();
	ui.click(resolve);
	await flushMicrotasks();
	assert.equal(shadow.activeElement, ui.action('reopen', ui.card(2)));
	assert.ok(shadow.querySelector('.am-banner'));
	comments.shift();
	h.runIntervals(30000);
	await flushMicrotasks();
	assert.equal(shadow.querySelector('.am-banner'), null);
});

test('Delete completion leaves focus with the deck after outside interaction', async () => {
	const deletion = createDeferred();
	const comments = [round4Comment(1), round4Comment(2)];
	const h = createFakeDomHarness({
		fetchImpl: async (_url, init) => init.method === 'DELETE' ? deletion.promise : Response.json({ comments }),
	});
	h.localStore.setItem('am-comments:own:demo-deck', JSON.stringify([comments[0].id]));
	const { shadow } = h.runScript();
	const ui = barControls(h, shadow);
	await flushMicrotasks();
	ui.act('toggle-panel');
	ui.act('delete', ui.card(1));
	const confirm = ui.action('confirm-delete', ui.card(1));
	ui.click(confirm);
	h.dispatchEvent(h.body, 'pointerdown');
	confirm.blur();
	comments.shift();
	deletion.resolve(Response.json({ ok: true }));
	await flushMicrotasks();
	assert.equal(ui.card(1), null);
	assert.equal(shadow.activeElement, null);
});

test('whole-page coordinates ignore thin scrollers and prefer the full-height main over header and footer overflow', async () => {
	for (const [layout, docHeight, width, height, top, useInner] of [
		['sidebar', 880, 260, 800, 0, false],
		['below half height', 800, 900, 399, 0, false],
		['at half height', 800, 900, 400, 0, true],
		['header and footer', 1040, 900, 800, 60, true],
		['window with shorter scroller', 1040, 900, 600, 60, false],
	]) {
		let posted;
		const h = createFakeDomHarness({
			docScrollHeight: docHeight,
			fetchImpl: async (_url, init) => {
				if (init.method !== 'POST') return Response.json({ comments: [] });
				posted = JSON.parse(init.body);
				return Response.json({ comment: { ...round4Comment(1), ...posted } }, { status: 201 });
			},
		});
		h.localStore.setItem('am-comments:reviewer-name', 'Sam');
		const scroller = setBox(h.doc.createElement(layout === 'sidebar' ? 'aside' : 'main'), 0, top, width, height);
		scroller._computed.overflowY = 'auto';
		scroller.scrollHeight = 3200;
		scroller.scrollTop = 600;
		h.body.appendChild(scroller);
		const { shadow } = h.runScript();
		const ui = barControls(h, shadow);
		await flushMicrotasks();
		ui.act('toggle-comment-mode');
		h.dispatchEvent(width > 500 ? scroller : h.body, 'click', { clientX: 500, clientY: 200 });
		ui.type(shadow.querySelector('[data-am-composer-textarea]'), layout);
		ui.act('post-comment');
		await flushMicrotasks();
		assert.equal(posted.posX, useInner ? 500 / width : 500 / 1280, layout);
		assert.equal(posted.posY, useInner ? (800 - top) / 3200 : 200 / docHeight, layout);
	}
});

test('off-screen pins in a fractional slide sliver or a 40px peek show the slide hint', async () => {
	for (const left of [-1279.99, 1240]) {
		const note = round4Comment(1, { slideIndex: 0 });
		const h = createFakeDomHarness({
			docScrollWidth: 3840,
			fetchImpl: async () => Response.json({ comments: [note] }),
		});
		h.body._computed.overflowX = 'hidden';
		const slide = setBox(h.doc.createElement('section'), left, 0, 1280, 800);
		slide.className = 'slide';
		h.body.appendChild(slide);
		const { shadow } = h.runScript();
		const ui = barControls(h, shadow);
		await flushMicrotasks();
		ui.act('toggle-panel');
		ui.click(ui.card(1));
		assert.match(ui.card(1).textContent, /On Slide 1 — switch to that slide/);
		assert.deepEqual(h.scrollCalls, []);
	}
});

test('an edit that fails after Escape shows a banner and recovers until cancelled or saved', async () => {
	for (const failure of ['http', 'network']) {
		const gate = createDeferred();
		const comment = round4Comment(1);
		let attempts = 0;
		const h = createFakeDomHarness({
			fetchImpl: async (_url, init) => {
				if (init.method === 'GET') return Response.json({ comments: [comment] });
				if (++attempts === 1) return gate.promise;
				comment.body = JSON.parse(init.body).body;
				return Response.json({ comment });
			},
		});
		h.localStore.setItem('am-comments:own:demo-deck', JSON.stringify([comment.id]));
		const { shadow } = h.runScript();
		const ui = barControls(h, shadow);
		await flushMicrotasks();
		ui.act('toggle-panel');
		ui.act('edit', ui.card(1));
		ui.type(ui.edit(), 'Unsaved changes');
		ui.act('save-edit');
		ui.escape();
		assert.equal(ui.edit(), null);
		if (failure === 'http') gate.resolve(new Response(null, { status: 503 }));
		else gate.reject(new Error('Test connection failure'));
		await flushMicrotasks();
		assert.match(shadow.querySelector('.am-banner').textContent, /Open Edit to recover your draft/);
		assert.match(ui.card(1).textContent, /Note 1/);
		ui.act('edit', ui.card(1));
		assert.equal(ui.edit().value, 'Unsaved changes');
		assert.equal(ui.edit().readOnly, false);
		if (failure === 'http') {
			ui.type(ui.edit(), 'Successful replacement');
			ui.act('save-edit');
			await flushMicrotasks();
			ui.act('edit', ui.card(1));
			assert.equal(ui.edit().value, 'Successful replacement');
			assert.equal(shadow.querySelector('.am-banner'), null);
		} else {
			ui.act('cancel-edit');
			assert.equal(shadow.querySelector('.am-banner'), null);
			ui.act('edit', ui.card(1));
			assert.equal(ui.edit().value, 'Note 1');
		}
	}
});
