(function () {
	'use strict';

	// Never mount inside embedded iframes.
	if (window.self !== window.top) {
		return;
	}

	// Guard against duplicate script execution.
	if (document.getElementById('am-comments-root')) {
		return;
	}

	var scriptEl =
		document.currentScript || document.querySelector('script[data-am-comments-slug]');
	if (!scriptEl) {
		return;
	}

	var slug = (scriptEl.getAttribute('data-am-comments-slug') || '').trim();
	if (!slug || !/^[a-zA-Z0-9_-]+$/.test(slug)) {
		return;
	}

	var pagePath = (scriptEl.getAttribute('data-am-comments-page') || '').trim() || 'index.html';
	var rawEtag = (scriptEl.getAttribute('data-am-comments-etag') || '').trim();
	var fileEtag = rawEtag || null;

	// Build absolute URLs from window.location.origin so cross-origin <base href>
	// cannot hijack requests and user:pass@ credentials in location.href never leak.
	var ORIGIN = window.location.origin;

	var NAME_STORAGE_KEY = 'am-comments:reviewer-name';
	var KEY_STORAGE_KEY = 'am-comments:key:' + slug;
	var OWN_STORAGE_KEY = 'am-comments:own:' + slug;
	var FOCUS_SESSION_KEY = 'am-comments:focus:' + slug;
	var API_BASE = ORIGIN + '/content/' + encodeURIComponent(slug) + '/__comments';
	var POLL_INTERVAL_MS = 30000;
	var ANIM_WATCH_INTERVAL_MS = 250;
	var MAX_TRACK_MS = 15000;
	var MAX_NAME_LEN = 80;
	var MAX_BODY_LEN = 4000;
	var MAX_SLIDE_TITLE_LEN = 200;
	var MAX_QUOTE_LEN = 120;
	var TAP_MOVE_THRESHOLD_PX = 10;

	var memLocal = Object.create(null);
	var memSession = Object.create(null);

	function getBrowserStorage(kind) {
		try {
			return kind === 'session' ? window.sessionStorage : window.localStorage;
		} catch {
			return null;
		}
	}

	function storageGet(kind, key) {
		var store = getBrowserStorage(kind);
		if (store) {
			try {
				return store.getItem(key);
			} catch {
				// Fall through to in-memory store.
			}
		}
		var mem = kind === 'session' ? memSession : memLocal;
		return Object.prototype.hasOwnProperty.call(mem, key) ? mem[key] : null;
	}

	function storageSet(kind, key, value) {
		var str = String(value);
		var mem = kind === 'session' ? memSession : memLocal;
		mem[key] = str;
		var store = getBrowserStorage(kind);
		if (store) {
			try {
				store.setItem(key, str);
			} catch {
				// Keep in-memory fallback for current page.
			}
		}
	}

	function storageRemove(kind, key) {
		var mem = kind === 'session' ? memSession : memLocal;
		delete mem[key];
		var store = getBrowserStorage(kind);
		if (store) {
			try {
				store.removeItem(key);
			} catch {
				// Keep in-memory fallback for current page.
			}
		}
	}

	var state = {
		comments: [],
		localCreatedComments: new Map(),
		hasAppliedServerList: false,
		fetchSeq: 0,
		lastAppliedFetchSeq: 0,
		lastCompletedMutationEpoch: 0,
		commentMode: false,
		panelOpen: false,
		filter: 'all', // 'all' | 'open' | 'resolved'
		reviewerName: '',
		draftName: '',
		nameError: '',
		reviewerKey: '',
		ownIds: new Set(),
		nameEditorOpen: false,
		namePromptForCommentMode: false,
		composer: null, // { id, pagePath, slideIndex, slideTitle, quote, posX, posY, clientX, clientY, anchor, isWholeDocument, body, submitting, error }
		editingId: null,
		editingOriginalBody: '',
		editingDraft: '',
		editingError: '',
		editingSessionToken: 0,
		savingEdits: new Map(),
		failedEditDrafts: new Map(),
		userInteractionSeq: 0,
		resolveFocus: null,
		deleteFocus: null,
		confirmDeleteId: null,
		deletingId: null,
		resolvingId: null,
		highlightedId: null,
		hiddenSlideHintId: null,
		missingPageHintId: null,
		banner: null, // { kind: 'auth' | 'error', text: string, source: 'fetch' | 'mutation' | 'auth' }
		authExpired: false,
		pollTimer: null,
		animWatchTimer: null,
		repositionRaf: 0,
		trackRaf: 0,
		trackUntil: 0,
		trackHardCap: 0,
		lastSlideSnapshot: '',
		touchGesture: null, // { x, y, target, moved }
		lastTouchOpenAt: 0,
	};

	function generateUuid() {
		if (window.crypto && typeof window.crypto.randomUUID === 'function') {
			return window.crypto.randomUUID();
		}
		var bytes = new Uint8Array(16);
		if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
			window.crypto.getRandomValues(bytes);
		} else {
			for (var i = 0; i < 16; i++) {
				bytes[i] = Math.floor(Math.random() * 256);
			}
		}
		bytes[6] = (bytes[6] & 0x0f) | 0x40;
		bytes[8] = (bytes[8] & 0x3f) | 0x80;
		var hex = '';
		for (var j = 0; j < 16; j++) {
			hex += bytes[j].toString(16).padStart(2, '0');
		}
		return (
			hex.slice(0, 8) +
			'-' +
			hex.slice(8, 12) +
			'-' +
			hex.slice(12, 16) +
			'-' +
			hex.slice(16, 20) +
			'-' +
			hex.slice(20)
		);
	}

	function parseOwnIdsJson(raw) {
		var result = new Set();
		if (!raw) return result;
		try {
			var parsed = JSON.parse(raw);
			if (Array.isArray(parsed)) {
				for (var i = 0; i < parsed.length; i++) {
					if (typeof parsed[i] === 'string' && parsed[i]) {
						result.add(parsed[i]);
					}
				}
			}
		} catch {
			return new Set();
		}
		return result;
	}

	function loadLocalState() {
		var savedName = storageGet('local', NAME_STORAGE_KEY);
		state.reviewerName = savedName ? savedName.trim().slice(0, MAX_NAME_LEN) : '';

		var savedKey = storageGet('local', KEY_STORAGE_KEY);
		if (savedKey && savedKey.trim()) {
			state.reviewerKey = savedKey.trim();
		} else {
			state.reviewerKey = generateUuid();
			storageSet('local', KEY_STORAGE_KEY, state.reviewerKey);
		}

		state.ownIds = parseOwnIdsJson(storageGet('local', OWN_STORAGE_KEY));
	}

	function saveReviewerName(name) {
		var clean = String(name || '').trim().slice(0, MAX_NAME_LEN);
		state.reviewerName = clean;
		if (clean) {
			storageSet('local', NAME_STORAGE_KEY, clean);
		} else {
			storageRemove('local', NAME_STORAGE_KEY);
		}
	}

	function addOwnCommentId(id) {
		if (!id) return;
		var merged = parseOwnIdsJson(storageGet('local', OWN_STORAGE_KEY));
		state.ownIds.forEach(function (existingId) {
			merged.add(existingId);
		});
		merged.add(id);
		var bounded = Array.from(merged).slice(-500);
		state.ownIds = new Set(bounded);
		storageSet('local', OWN_STORAGE_KEY, JSON.stringify(bounded));
	}

	function removeOwnCommentId(id) {
		if (!id) return;
		var merged = parseOwnIdsJson(storageGet('local', OWN_STORAGE_KEY));
		state.ownIds.forEach(function (existingId) {
			merged.add(existingId);
		});
		merged.delete(id);
		var bounded = Array.from(merged).slice(-500);
		state.ownIds = new Set(bounded);
		storageSet('local', OWN_STORAGE_KEY, JSON.stringify(bounded));
	}

	function mergeCommentLists(baseList, extraMap) {
		var byId = new Map();
		for (var i = 0; i < baseList.length; i++) {
			byId.set(baseList[i].id, baseList[i]);
		}
		extraMap.forEach(function (comment, id) {
			if (!byId.has(id)) {
				byId.set(id, comment);
			}
		});
		return Array.from(byId.values()).sort(function (a, b) {
			return (a.commentNumber || 0) - (b.commentNumber || 0);
		});
	}

	function collapseWs(str) {
		return String(str || '')
			.replace(/\s+/g, ' ')
			.trim();
	}

	function clamp(val, min, max) {
		if (!Number.isFinite(val)) return min;
		if (val < min) return min;
		if (val > max) return max;
		return val;
	}

	function encodePathSegments(relPath) {
		return String(relPath || '')
			.split('/')
			.filter(Boolean)
			.map(function (seg) {
				return encodeURIComponent(seg);
			})
			.join('/');
	}

	function buildPageUrl(relPath) {
		return ORIGIN + '/content/' + encodeURIComponent(slug) + '/' + encodePathSegments(relPath);
	}

	function formatTime(epochMs) {
		try {
			return new Date(epochMs).toLocaleString(undefined, {
				month: 'short',
				day: 'numeric',
				hour: 'numeric',
				minute: '2-digit',
			});
		} catch {
			return '';
		}
	}

	function el(tag, attrs, children) {
		var node = document.createElement(tag);
		if (attrs) {
			var keys = Object.keys(attrs);
			for (var i = 0; i < keys.length; i++) {
				var k = keys[i];
				var v = attrs[k];
				if (v === null || v === undefined || v === false) continue;
				if (k === 'text') {
					node.textContent = String(v);
				} else if (k === 'class') {
					node.className = String(v);
				} else if (k === 'value') {
					node.value = String(v);
				} else if (k === 'style' && typeof v === 'object') {
					var sKeys = Object.keys(v);
					for (var j = 0; j < sKeys.length; j++) {
						node.style[sKeys[j]] = v[sKeys[j]];
					}
				} else if (k.indexOf('on') === 0 && typeof v === 'function') {
					node.addEventListener(k.slice(2), v);
				} else {
					node.setAttribute(k, v === true ? '' : String(v));
				}
			}
		}
		if (children) {
			for (var c = 0; c < children.length; c++) {
				var child = children[c];
				if (child === null || child === undefined || child === false) continue;
				node.appendChild(
					typeof child === 'string' || typeof child === 'number'
						? document.createTextNode(String(child))
						: child
				);
			}
		}
		return node;
	}

	function clearChildren(node) {
		while (node.firstChild) {
			node.removeChild(node.firstChild);
		}
	}

	function isEditableControl(target) {
		if (!target || typeof target !== 'object') return false;
		var tag = target.tagName ? String(target.tagName).toUpperCase() : '';
		return tag === 'INPUT' || tag === 'TEXTAREA' || Boolean(target.isContentEditable);
	}

	function isInteractiveControl(target) {
		if (!target || typeof target !== 'object') return false;
		var tag = target.tagName ? String(target.tagName).toUpperCase() : '';
		return (
			tag === 'INPUT' ||
			tag === 'TEXTAREA' ||
			tag === 'BUTTON' ||
			tag === 'SELECT' ||
			Boolean(target.isContentEditable)
		);
	}

	// ---- Shared page scroller detection (viewport-level, independent of click target) ----

	function isScrollableOverflow(val) {
		return val === 'auto' || val === 'scroll' || val === 'overlay';
	}

	function isHtmlOverflowNonVisible() {
		var de = document.documentElement;
		if (!de) return false;
		var cs = window.getComputedStyle(de);
		var ovY = cs.overflowY || 'visible';
		var ovX = cs.overflowX || 'visible';
		return ovY !== 'visible' || ovX !== 'visible';
	}

	function isVerticallyScrollableElement(node) {
		if (!node || node.nodeType !== 1) return false;
		if (node === document.documentElement) return false;
		if (node === document.body && !isHtmlOverflowNonVisible()) return false;
		var cs = window.getComputedStyle(node);
		return isScrollableOverflow(cs.overflowY) && (node.scrollHeight || 0) > (node.clientHeight || 0) + 1;
	}

	function isHorizontallyScrollableElement(node) {
		if (!node || node.nodeType !== 1) return false;
		if (node === document.documentElement) return false;
		if (node === document.body && !isHtmlOverflowNonVisible()) return false;
		var cs = window.getComputedStyle(node);
		return isScrollableOverflow(cs.overflowX) && (node.scrollWidth || 0) > (node.clientWidth || 0) + 1;
	}

	function isBodyPageScroller() {
		var b = document.body;
		if (!b || !isHtmlOverflowNonVisible()) return false;
		var cs = window.getComputedStyle(b);
		return (
			isScrollableOverflow(cs.overflowY) &&
			(b.scrollHeight || 0) > (b.clientHeight || 0) + 1
		);
	}

	function getViewportScrollRange(axis) {
		var de = document.documentElement;
		var vertical = axis === 'y';
		var key = vertical ? 'overflowY' : 'overflowX';
		var overflow = window.getComputedStyle(de)[key] || 'visible';
		if (overflow === 'visible' && document.body) {
			overflow = window.getComputedStyle(document.body)[key];
		}
		if (overflow === 'hidden' || overflow === 'clip') return 0;
		return Math.max(0, vertical
			? de.scrollHeight - window.innerHeight
			: de.scrollWidth - window.innerWidth);
	}

	var innerPageScroller = null;
	var pageScrollerDirty = true;
	var pageScrollerScannedAt = -Infinity;
	var pageScrollerTimer = null;
	var PAGE_SCROLLER_SCAN_INTERVAL_MS = 1000;

	function invalidatePageScroller() {
		pageScrollerDirty = true;
		scheduleReposition();
	}

	function findInnerPageScroller() {
		var all = document.body.querySelectorAll('*');
		var minHeight = window.innerHeight / 2;
		var best = null;
		var bestArea = 0;
		for (var i = 0; i < all.length; i++) {
			var candidate = all[i];
			if (candidate === host || host.contains(candidate)) continue;
			if (!isVerticallyScrollableElement(candidate) || !isElementDisplayed(candidate)) continue;
			var rect = candidate.getBoundingClientRect();
			if (rect.height < minHeight) continue;
			if (rect.width < Math.min(480, window.innerWidth / 2)) continue;
			var visibleWidth = Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0);
			var visibleHeight = Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0);
			if (visibleWidth <= 0 || visibleHeight <= 0) continue;
			var area = visibleWidth * visibleHeight;
			if (area > bestArea) {
				best = candidate;
				bestArea = area;
			}
		}
		return best;
	}

	// User actions get live coordinates. Drawing coalesces bursts of layout changes.
	function getPageScroller(options) {
		var windowRange = getViewportScrollRange('y');
		var preferWindow = windowRange > window.innerHeight * 0.25;
		if (!preferWindow && isBodyPageScroller()) {
			return { kind: 'body', element: document.body };
		}

		var remaining = PAGE_SCROLLER_SCAN_INTERVAL_MS - (getNow() - pageScrollerScannedAt);
		if ((options && options.forceScan) || (pageScrollerDirty && remaining <= 0)) {
			if (pageScrollerTimer !== null) {
				window.clearTimeout(pageScrollerTimer);
				pageScrollerTimer = null;
			}
			innerPageScroller = document.body ? findInnerPageScroller() : null;
			pageScrollerDirty = false;
			pageScrollerScannedAt = getNow();
		} else if (pageScrollerDirty && pageScrollerTimer === null) {
			pageScrollerTimer = window.setTimeout(function () {
				pageScrollerTimer = null;
				scheduleReposition();
			}, remaining);
		}

		if (innerPageScroller && innerPageScroller.isConnected && (
			!preferWindow || (
				innerPageScroller.getBoundingClientRect().height >= window.innerHeight * 0.9 &&
				innerPageScroller.scrollHeight - innerPageScroller.clientHeight > windowRange
			)
		)) {
			return { kind: 'element', element: innerPageScroller };
		}
		return { kind: 'window', element: null };
	}

	function getWholeDocumentMetrics(options) {
		var chosen = getPageScroller(options);
		var de = document.documentElement;
		var b = document.body;

		if (chosen.kind === 'body' && b) {
			// Sum window and body scroll offsets so body padding/margin overflow at the bottom
			// never loses the body scroll offset.
			var bodyWidth = Math.max(
				1,
				b.scrollWidth || 0,
				b.clientWidth || 0,
				de ? de.scrollWidth || 0 : 0,
				window.innerWidth || 0
			);
			var bodyHeight = Math.max(
				1,
				b.scrollHeight || 0,
				b.clientHeight || 0,
				de ? de.scrollHeight || 0 : 0,
				window.innerHeight || 0
			);
			return {
				kind: 'body',
				scroller: b,
				originX: 0,
				originY: 0,
				clipRect: null,
				scrollLeft: (window.scrollX || 0) + (b.scrollLeft || 0),
				scrollTop: (window.scrollY || 0) + (b.scrollTop || 0),
				clientWidth: b.clientWidth || window.innerWidth || 1,
				clientHeight: b.clientHeight || window.innerHeight || 1,
				width: bodyWidth,
				height: bodyHeight,
			};
		}

		if (chosen.kind === 'element' && chosen.element) {
			var sc = chosen.element;
			var rect = sc.getBoundingClientRect();
			return {
				kind: 'element',
				scroller: sc,
				originX: rect.left,
				originY: rect.top,
				clipRect: rect,
				scrollLeft: sc.scrollLeft || 0,
				scrollTop: sc.scrollTop || 0,
				clientWidth: sc.clientWidth || rect.width || window.innerWidth || 1,
				clientHeight: sc.clientHeight || rect.height || window.innerHeight || 1,
				width: Math.max(1, sc.scrollWidth || 0, sc.clientWidth || 0, rect.width || 0),
				height: Math.max(1, sc.scrollHeight || 0, sc.clientHeight || 0, rect.height || 0),
			};
		}

		var se = document.scrollingElement || de;
		return {
			kind: 'window',
			scroller: null,
			originX: 0,
			originY: 0,
			clipRect: null,
			scrollLeft: window.scrollX || (se ? se.scrollLeft || 0 : 0),
			scrollTop: window.scrollY || (se ? se.scrollTop || 0 : 0),
			clientWidth: window.innerWidth || 1,
			clientHeight: window.innerHeight || 1,
			width: Math.max(
				1,
				window.innerWidth || 0,
				de ? de.scrollWidth || 0 : 0,
				de ? de.clientWidth || 0 : 0,
				b ? b.scrollWidth || 0 : 0
			),
			height: Math.max(
				1,
				window.innerHeight || 0,
				de ? de.scrollHeight || 0 : 0,
				de ? de.clientHeight || 0 : 0,
				b ? b.scrollHeight || 0 : 0
			),
		};
	}

	function findVerticalScrollingAncestor(startNode) {
		var cur = startNode && startNode.parentElement ? startNode.parentElement : null;
		while (cur && cur.nodeType === 1) {
			if (cur === document.documentElement) break;
			if (isVerticallyScrollableElement(cur)) {
				return cur;
			}
			cur = cur.parentElement;
		}
		if (isBodyPageScroller()) {
			return document.body;
		}
		return null;
	}

	function findHorizontalScrollingAncestor(startNode) {
		var cur = startNode && startNode.parentElement ? startNode.parentElement : null;
		while (cur && cur.nodeType === 1) {
			if (cur === document.documentElement) break;
			if (isHorizontallyScrollableElement(cur)) {
				return cur;
			}
			cur = cur.parentElement;
		}
		return null;
	}

	// Collect both axes before issuing a single smooth scroll per destination.
	function planScrollAxis(plan, scroller, axis, position, start, end, range) {
		if (range <= 0 || (position >= start && position <= end)) return 0;
		var vertical = axis === 'y';
		var current = scroller
			? (vertical ? scroller.scrollTop : scroller.scrollLeft) || 0
			: (vertical ? window.scrollY : window.scrollX) || 0;
		var target = clamp(current + position - (start + end) / 2, 0, range);
		if (target === current) return 0;
		if (!plan.has(scroller)) plan.set(scroller, { behavior: 'smooth' });
		plan.get(scroller)[vertical ? 'top' : 'left'] = target;
		return target - current;
	}

	function planPinAxis(plan, scroller, axis, position, anchorRect) {
		var vertical = axis === 'y';
		var viewportSize = vertical ? window.innerHeight : window.innerWidth;
		var toolbarTop = vertical ? toolbarEl.getBoundingClientRect().top : 0;
		var visibleEnd = toolbarTop > 0 ? Math.min(viewportSize, toolbarTop) : viewportSize;
		var anchorStart = anchorRect && (vertical ? anchorRect.top : anchorRect.left);
		var anchorEnd = anchorRect && (vertical ? anchorRect.bottom : anchorRect.right);

		if (scroller) {
			var rect = scroller.getBoundingClientRect();
			var start = vertical ? rect.top : rect.left;
			var size = vertical ? scroller.clientHeight : scroller.clientWidth;
			var end = start + size;
			var range = (vertical ? scroller.scrollHeight : scroller.scrollWidth) - size;
			var shownStart = Math.max(start, 0);
			var shownEnd = Math.min(end, visibleEnd);
			var overlapsViewport = shownStart < shownEnd;
			var innerDelta = planScrollAxis(
				plan, scroller, axis, position,
				overlapsViewport ? shownStart : start,
				overlapsViewport ? shownEnd : end,
				range
			);
			position -= innerDelta;
			if (anchorRect) {
				anchorStart = Math.max(start, anchorStart - innerDelta);
				anchorEnd = Math.min(end, anchorEnd - innerDelta);
				if (anchorStart >= anchorEnd) return false;
			}
		}

		// The inner scroll may expose a pin in its container while the container is
		// still below the fold. Follow through with the window when it can move.
		var windowDelta = planScrollAxis(
			plan, null, axis, position, 0, visibleEnd, getViewportScrollRange(axis)
		);
		if (!anchorRect) return true;
		var pinAt = position - windowDelta;
		if (pinAt >= 0 && pinAt <= viewportSize) return true;
		var shown = Math.min(anchorEnd - windowDelta, viewportSize) - Math.max(anchorStart - windowDelta, 0);
		return shown >= Math.min(anchorEnd - anchorStart, viewportSize) / 2;
	}

	var lastCardScroll = new Set();

	function applyCardScroll(plan) {
		lastCardScroll.forEach(function (scroller) {
			if (plan.has(scroller)) return;
			var target = scroller || window;
			if (typeof target.scrollTo === 'function') {
				target.scrollTo({
					left: scroller ? scroller.scrollLeft : window.scrollX,
					top: scroller ? scroller.scrollTop : window.scrollY,
					behavior: 'auto',
				});
			}
		});
		lastCardScroll.clear();
		plan.forEach(function (options, scroller) {
			var target = scroller || window;
			if (typeof target.scrollTo === 'function') {
				target.scrollTo(options);
				lastCardScroll.add(scroller);
			} else {
				if (options.left !== undefined) target.scrollLeft = options.left;
				if (options.top !== undefined) target.scrollTop = options.top;
			}
		});
	}

	function scrollToPin(pinX, pinY, horizontalScroller, verticalScroller, anchorRect) {
		var plan = new Map();
		var reachableX = planPinAxis(plan, horizontalScroller, 'x', pinX, anchorRect);
		var reachableY = planPinAxis(plan, verticalScroller, 'y', pinY, anchorRect);
		var reachable = reachableX && reachableY;
		applyCardScroll(reachable ? plan : new Map());
		return reachable;
	}

	// ---- Set-level slide detection (no per-element size/visibility checks) ----

	function isExcludedSlideNode(node) {
		if (!node) return true;
		if (node.id === 'am-comments-root') return true;
		if (typeof node.closest === 'function') {
			if (node.closest('#am-comments-root')) return true;
			if (node.closest('nav')) return true;
		}
		var tag = node.tagName ? String(node.tagName).toUpperCase() : '';
		if (
			tag === 'BUTTON' ||
			tag === 'A' ||
			tag === 'INPUT' ||
			tag === 'SELECT' ||
			tag === 'TEXTAREA' ||
			tag === 'NAV'
		) {
			return true;
		}
		return false;
	}

	function filterTopLevelCandidates(rawList) {
		var valid = [];
		for (var i = 0; i < rawList.length; i++) {
			if (isExcludedSlideNode(rawList[i])) continue;
			valid.push(rawList[i]);
		}
		return valid.filter(function (node) {
			var p = node.parentElement;
			while (p) {
				if (valid.indexOf(p) !== -1) return false;
				p = p.parentElement;
			}
			return true;
		});
	}

	function detectSlides() {
		// Choose a selector for the whole deck so hidden slides retain their indices.
		var tier1 = filterTopLevelCandidates(document.querySelectorAll('section.slide'));
		if (tier1.length > 0) return tier1;

		var tier2 = filterTopLevelCandidates(document.querySelectorAll('.slide'));
		if (tier2.length > 0) return tier2;

		var tier3 = filterTopLevelCandidates(document.querySelectorAll('[data-slide]'));
		var blockContent = 'h1, h2, h3, h4, h5, h6, p, section, article, blockquote, ul, ol, table, figure, pre';
		if (tier3.some(function (node) { return node.querySelector(blockContent); })) return tier3;

		var sections = filterTopLevelCandidates(
			document.querySelectorAll('main > section, body > section')
		).filter(function (section) {
			return !tier3.some(function (node) { return node.contains(section); });
		});
		if (sections.length >= 2) return sections;

		var media = 'img, canvas, svg, video, iframe';
		if (tier3.some(function (node) {
			if (node.matches(media) || node.querySelector(media) || node.textContent.trim().length >= 20) return true;
			var background = window.getComputedStyle(node).backgroundImage;
			if (background && background !== 'none') return true;
			var rect = node.getBoundingClientRect();
			return rect.width >= window.innerWidth * 0.5 &&
				rect.height >= window.innerHeight * 0.5 && isElementDisplayed(node);
		})) {
			return tier3;
		}

		return [];
	}

	function getSlideTitle(slideEl) {
		if (!slideEl) return null;
		var attrTitle =
			typeof slideEl.getAttribute === 'function' ? slideEl.getAttribute('data-slide-title') : null;
		if (attrTitle && collapseWs(attrTitle)) {
			return collapseWs(attrTitle).slice(0, MAX_SLIDE_TITLE_LEN);
		}
		var heading =
			typeof slideEl.querySelector === 'function'
				? slideEl.querySelector('h1, h2, h3, [data-slide-title]')
				: null;
		if (!heading) return null;
		var raw =
			(typeof heading.getAttribute === 'function'
				? heading.getAttribute('data-slide-title')
				: null) ||
			heading.textContent ||
			'';
		var clean = collapseWs(raw);
		return clean ? clean.slice(0, MAX_SLIDE_TITLE_LEN) : null;
	}

	function normalizeHeading(title) {
		return collapseWs(title).toLowerCase();
	}

	function extractQuoteFromTarget(target, slideEl) {
		if (!target || typeof target !== 'object') return null;
		if (
			target === slideEl ||
			target === document.body ||
			target === document.documentElement
		) {
			return null;
		}
		var cur = target;
		for (var depth = 0; depth < 3 && cur; depth++) {
			if (
				cur === slideEl ||
				cur === document.body ||
				cur === document.documentElement
			) {
				break;
			}
			var text = collapseWs(cur.textContent || '');
			if (text) {
				return text.slice(0, MAX_QUOTE_LEN);
			}
			cur = cur.parentElement;
		}
		return null;
	}

	function isElementDisplayed(node) {
		if (!node || node.isConnected === false) return false;
		var rect = node.getBoundingClientRect();
		if (rect.width <= 0 || rect.height <= 0) return false;

		var cur = node;
		var child = null;
		while (cur && cur.nodeType === 1) {
			if (cur.hidden || (typeof cur.hasAttribute === 'function' && cur.hasAttribute('hidden'))) {
				return false;
			}
			// Some engines still report a rectangle for content inside a closed details.
			if (child && cur.tagName === 'DETAILS' && !cur.hasAttribute('open')) {
				if (child.tagName !== 'SUMMARY' || cur.querySelector('summary') !== child) return false;
			}
			var cs = window.getComputedStyle(cur);
			if (
				cs.display === 'none' ||
				cs.visibility === 'hidden' ||
				cs.visibility === 'collapse' ||
				parseFloat(cs.opacity) === 0
			) {
				return false;
			}
			child = cur;
			cur = cur.parentElement;
		}
		return true;
	}

	function computeSlideSnapshot(slides) {
		var parts = [];
		for (var i = 0; i < slides.length; i++) {
			var s = slides[i];
			var r = s.getBoundingClientRect();
			var cs = window.getComputedStyle(s);
			parts.push(
				Math.round(r.left) +
					',' +
					Math.round(r.top) +
					',' +
					Math.round(r.width) +
					',' +
					Math.round(r.height) +
					',' +
					cs.opacity +
					',' +
					cs.display +
					',' +
					(s.hidden ? '1' : '0')
			);
		}
		return parts.join('|');
	}

	function resolveCommentAnchor(comment, slides) {
		if (comment.pagePath !== pagePath) {
			return {
				onCurrentPage: false,
				anchor: null,
				isWholeDocument: false,
				earlierVersion: false,
				resolvedSlideIndex: comment.slideIndex,
			};
		}

		var commentEtag = comment.fileEtag ? String(comment.fileEtag).trim() : '';
		var currentEtag = fileEtag || '';
		var etagMismatch = Boolean(commentEtag) && commentEtag !== currentEtag;

		if (etagMismatch) {
			var wantedHeading = comment.slideTitle ? normalizeHeading(comment.slideTitle) : '';
			if (wantedHeading && slides.length > 0) {
				var matches = [];
				for (var i = 0; i < slides.length; i++) {
					var candidate = getSlideTitle(slides[i]);
					if (candidate && normalizeHeading(candidate) === wantedHeading) {
						matches.push({ el: slides[i], index: i });
					}
				}
				if (matches.length === 1) {
					return {
						onCurrentPage: true,
						anchor: matches[0].el,
						isWholeDocument: false,
						earlierVersion: false,
						resolvedSlideIndex: matches[0].index,
					};
				}
			}
			return {
				onCurrentPage: true,
				anchor: null,
				isWholeDocument: false,
				earlierVersion: true,
				resolvedSlideIndex: comment.slideIndex,
			};
		}

		if (comment.slideIndex !== null && comment.slideIndex !== undefined) {
			if (comment.slideIndex >= 0 && comment.slideIndex < slides.length) {
				return {
					onCurrentPage: true,
					anchor: slides[comment.slideIndex],
					isWholeDocument: false,
					earlierVersion: false,
					resolvedSlideIndex: comment.slideIndex,
				};
			}
			return {
				onCurrentPage: true,
				anchor: null,
				isWholeDocument: false,
				earlierVersion: true,
				resolvedSlideIndex: comment.slideIndex,
			};
		}

		return {
			onCurrentPage: true,
			anchor: document.documentElement || document.body,
			isWholeDocument: true,
			earlierVersion: false,
			resolvedSlideIndex: null,
		};
	}

	function formatLocationLabel(comment, resolvedSlideIndex) {
		var parts = [];
		if (comment.pagePath !== pagePath) {
			parts.push(comment.pagePath);
		}
		var idx =
			resolvedSlideIndex !== undefined ? resolvedSlideIndex : comment.slideIndex;
		if (idx !== null && idx !== undefined) {
			var slideLabel = 'Slide ' + (idx + 1);
			if (comment.slideTitle) {
				slideLabel += ' — ' + comment.slideTitle;
			}
			parts.push(slideLabel);
		} else if (comment.slideTitle) {
			parts.push(comment.slideTitle);
		} else if (parts.length === 0) {
			parts.push(comment.pagePath);
		}
		return parts.join(' · ');
	}

	// ---- Host & Shadow DOM setup ----

	var hostStyle = document.createElement('style');
	hostStyle.id = 'am-comments-host-style';
	hostStyle.textContent =
		'@media print { #am-comments-root { display: none !important; } }' +
		':fullscreen #am-comments-root, :-webkit-full-screen #am-comments-root { display: none !important; }' +
		'html.am-comments-mode, html.am-comments-mode * { cursor: crosshair !important; }' +
		'html.am-comments-mode #am-comments-root { cursor: auto !important; }';
	(document.head || document.documentElement).appendChild(hostStyle);

	var host = document.createElement('div');
	host.id = 'am-comments-root';
	host.setAttribute('data-am-comments-root', 'true');
	document.documentElement.appendChild(host);

	var shadow = host.attachShadow({ mode: 'open' });

	var shadowStyle = document.createElement('style');
	shadowStyle.textContent = [
		':host {',
		'  --am-ink: #0f172a;',
		'  --am-ink-hover: #1e293b;',
		'  --am-accent: #2563eb;',
		'  --am-accent-hover: #1d4ed8;',
		'  --am-accent-soft: #eff6ff;',
		'  --am-surface: #f8fafc;',
		'  --am-subtle: #f1f5f9;',
		'  --am-white: #ffffff;',
		'  --am-border: #e2e8f0;',
		'  --am-border-strong: #cbd5e1;',
		'  --am-slate: #475569;',
		'  --am-muted: #64748b;',
		'  --am-danger: #b91c1c;',
		'  --am-danger-bg: #fef2f2;',
		'  --am-danger-border: #fecaca;',
		'  --am-warn-bg: #fef3c7;',
		'  --am-warn-border: #fcd34d;',
		'  --am-warn-text: #b45309;',
		'  --am-ok-bg: #dcfce7;',
		'  --am-ok-border: #bbf7d0;',
		'  --am-ok-text: #15803d;',
		'  --am-font: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;',
		'  all: initial;',
		'  font-family: var(--am-font);',
		'  color: var(--am-ink);',
		'  font-size: 14px;',
		'  line-height: 1.45;',
		'}',
		'@media print { :host { display: none !important; } }',
		'*, *::before, *::after { box-sizing: border-box; font-family: inherit; }',
		'button, input, textarea { font: inherit; color: inherit; }',
		'button { cursor: pointer; }',
		'button:disabled, button[aria-disabled="true"] { opacity: 0.55; cursor: not-allowed; }',
		'textarea[readonly] { background: var(--am-surface); color: var(--am-slate); }',
		':focus-visible { outline: 2px solid var(--am-accent); outline-offset: 2px; box-shadow: 0 0 0 4px rgba(37, 99, 235, 0.2); }',

		// Pin overlay layer
		'.am-pins-layer {',
		'  position: fixed;',
		'  inset: 0;',
		'  pointer-events: none;',
		'  z-index: 2147483638;',
		'  overflow: hidden;',
		'}',
		'.am-pin {',
		'  position: fixed;',
		'  transform: translate(-50%, -50%);',
		'  pointer-events: auto;',
		'  min-width: 30px;',
		'  height: 30px;',
		'  padding: 0 8px;',
		'  border-radius: 9999px;',
		'  border: 2px solid var(--am-white);',
		'  background: var(--am-ink);',
		'  color: var(--am-white);',
		'  font-size: 12px;',
		'  font-weight: 700;',
		'  display: inline-flex;',
		'  align-items: center;',
		'  justify-content: center;',
		'  box-shadow: 0 4px 12px rgba(15, 23, 42, 0.28), 0 0 0 1px rgba(15, 23, 42, 0.14);',
		'  transition: transform 0.12s ease, background 0.12s ease, box-shadow 0.12s ease;',
		'}',
		'.am-pin[hidden] { display: none !important; }',
		'.am-pin:hover {',
		'  transform: translate(-50%, -50%) scale(1.08);',
		'  background: var(--am-accent);',
		'  color: var(--am-white);',
		'}',
		'.am-pin.is-resolved {',
		'  background: #64748b;',
		'  color: var(--am-white);',
		'  opacity: 0.86;',
		'}',
		'.am-pin.is-highlighted {',
		'  background: var(--am-accent);',
		'  color: var(--am-white);',
		'  border-color: var(--am-white);',
		'  transform: translate(-50%, -50%) scale(1.16);',
		'  box-shadow: 0 0 0 4px rgba(37, 99, 235, 0.35), 0 6px 16px rgba(15, 23, 42, 0.3);',
		'}',
		'.am-pin.is-draft {',
		'  background: var(--am-accent);',
		'  color: var(--am-white);',
		'  border-color: var(--am-white);',
		'  box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.28), 0 4px 12px rgba(15, 23, 42, 0.25);',
		'  pointer-events: none;',
		'}',

		// Floating bottom-right dock
		'.am-dock {',
		'  position: fixed;',
		'  right: 16px;',
		'  bottom: 16px;',
		'  z-index: 2147483642;',
		'  display: flex;',
		'  flex-direction: column;',
		'  align-items: flex-end;',
		'  gap: 8px;',
		'  max-width: calc(100vw - 20px);',
		'}',
		'.am-dock-slot { display: flex; flex-direction: column; align-items: flex-end; max-width: 100%; }',
		'.am-dock-slot:empty { display: none; }',
		'.am-mode-hint {',
		'  display: flex;',
		'  align-items: center;',
		'  gap: 10px;',
		'  background: var(--am-ink);',
		'  color: var(--am-white);',
		'  border: 1px solid var(--am-accent);',
		'  border-radius: 8px;',
		'  padding: 8px 12px;',
		'  font-size: 12px;',
		'  font-weight: 500;',
		'  box-shadow: 0 10px 25px -5px rgba(15, 23, 42, 0.28);',
		'  max-width: 100%;',
		'}',
		'.am-mode-hint-cancel {',
		'  border: 1px solid rgba(255, 255, 255, 0.28);',
		'  border-radius: 6px;',
		'  background: transparent;',
		'  color: var(--am-white);',
		'  font-size: 11px;',
		'  font-weight: 600;',
		'  padding: 3px 9px;',
		'  white-space: nowrap;',
		'}',
		'.am-mode-hint-cancel:hover {',
		'  background: var(--am-white);',
		'  color: var(--am-ink);',
		'  border-color: var(--am-white);',
		'}',
		'.am-banner {',
		'  display: flex;',
		'  align-items: center;',
		'  justify-content: space-between;',
		'  gap: 10px;',
		'  background: var(--am-danger-bg);',
		'  color: var(--am-danger);',
		'  border: 1px solid var(--am-danger-border);',
		'  border-radius: 8px;',
		'  padding: 8px 12px;',
		'  font-size: 12px;',
		'  font-weight: 500;',
		'  box-shadow: 0 8px 20px -4px rgba(15, 23, 42, 0.16);',
		'  max-width: min(380px, calc(100vw - 20px));',
		'  overflow-wrap: anywhere;',
		'}',
		'.am-banner-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }',
		'.am-banner-btn {',
		'  border: 1px solid var(--am-ink);',
		'  border-radius: 6px;',
		'  background: var(--am-ink);',
		'  color: var(--am-white);',
		'  font-size: 11px;',
		'  font-weight: 600;',
		'  padding: 4px 10px;',
		'  white-space: nowrap;',
		'}',
		'.am-banner-btn:hover { background: var(--am-ink-hover); }',
		'.am-banner-dismiss {',
		'  border: 1px solid var(--am-danger-border);',
		'  border-radius: 6px;',
		'  background: var(--am-white);',
		'  color: var(--am-danger);',
		'  font-size: 12px;',
		'  font-weight: 700;',
		'  padding: 2px 7px;',
		'}',

		// Toolbar
		'.am-toolbar {',
		'  display: flex;',
		'  align-items: stretch;',
		'  flex-wrap: nowrap;',
		'  background: var(--am-ink);',
		'  border: 1px solid var(--am-ink);',
		'  border-radius: 8px;',
		'  box-shadow: 0 10px 25px -5px rgba(15, 23, 42, 0.28), 0 0 0 1px rgba(255, 255, 255, 0.85);',
		'  max-width: 100%;',
		'}',
		'.am-tool-btn {',
		'  border: 0;',
		'  border-right: 1px solid rgba(255, 255, 255, 0.14);',
		'  background: var(--am-ink);',
		'  color: var(--am-white);',
		'  padding: 9px 13px;',
		'  font-size: 13px;',
		'  font-weight: 600;',
		'  display: inline-flex;',
		'  align-items: center;',
		'  justify-content: center;',
		'  gap: 6px;',
		'  white-space: nowrap;',
		'  min-height: 40px;',
		'  min-width: 0;',
		'}',
		'.am-tool-btn:first-child { border-radius: 7px 0 0 7px; }',
		'.am-tool-btn:last-child { border-right: 0; border-radius: 0 7px 7px 0; }',
		'.am-tool-btn:focus-visible { position: relative; z-index: 1; }',
		'.am-tool-btn:hover { background: var(--am-ink-hover); }',
		'.am-tool-btn.is-active {',
		'  background: var(--am-accent);',
		'  color: var(--am-white);',
		'}',
		'.am-tool-btn.is-active:hover {',
		'  background: var(--am-accent-hover);',
		'}',
		'.am-tool-btn.is-name {',
		'  background: var(--am-white);',
		'  color: var(--am-ink);',
		'  border-right: 1px solid var(--am-border);',
		'  max-width: 170px;',
		'}',
		'.am-tool-btn.is-name:hover { background: var(--am-subtle); }',
		'.am-name-text {',
		'  display: block;',
		'  max-width: 100%;',
		'  overflow: hidden;',
		'  text-overflow: ellipsis;',
		'  white-space: nowrap;',
		'}',
		'.am-count-pill {',
		'  display: inline-flex;',
		'  align-items: center;',
		'  justify-content: center;',
		'  min-width: 20px;',
		'  height: 20px;',
		'  padding: 0 6px;',
		'  border-radius: 9999px;',
		'  font-size: 11px;',
		'  font-weight: 700;',
		'  background: rgba(255, 255, 255, 0.18);',
		'  color: var(--am-white);',
		'  flex-shrink: 0;',
		'}',
		'.am-tool-btn.is-active .am-count-pill {',
		'  background: rgba(255, 255, 255, 0.24);',
		'  color: var(--am-white);',
		'}',

		// Inline name prompt popover above toolbar
		'.am-name-prompt {',
		'  background: var(--am-white);',
		'  border: 1px solid var(--am-border-strong);',
		'  border-top: 3px solid var(--am-accent);',
		'  border-radius: 8px;',
		'  padding: 12px;',
		'  width: min(320px, calc(100vw - 20px));',
		'  box-shadow: 0 12px 28px -6px rgba(15, 23, 42, 0.22), 0 4px 10px -2px rgba(15, 23, 42, 0.08);',
		'  display: flex;',
		'  flex-direction: column;',
		'  gap: 8px;',
		'}',
		'.am-name-prompt-title {',
		'  font-size: 12px;',
		'  font-weight: 600;',
		'  color: var(--am-ink);',
		'  margin: 0;',
		'}',
		'.am-name-prompt-row {',
		'  display: flex;',
		'  gap: 6px;',
		'}',
		'.am-input {',
		'  flex: 1;',
		'  min-width: 0;',
		'  border: 1px solid var(--am-border-strong);',
		'  border-radius: 6px;',
		'  background: var(--am-white);',
		'  color: var(--am-ink);',
		'  padding: 7px 10px;',
		'  font-size: 13px;',
		'}',
		'.am-textarea {',
		'  width: 100%;',
		'  border: 1px solid var(--am-border-strong);',
		'  border-radius: 6px;',
		'  background: var(--am-white);',
		'  color: var(--am-ink);',
		'  padding: 8px 10px;',
		'  font-size: 13px;',
		'  line-height: 1.45;',
		'  resize: vertical;',
		'  min-height: 76px;',
		'}',
		'.am-btn-primary {',
		'  border: 1px solid var(--am-ink);',
		'  border-radius: 6px;',
		'  background: var(--am-ink);',
		'  color: var(--am-white);',
		'  font-size: 12px;',
		'  font-weight: 600;',
		'  padding: 7px 12px;',
		'  white-space: nowrap;',
		'}',
		'.am-btn-primary:hover:not(:disabled) { background: var(--am-ink-hover); }',
		'.am-btn-secondary {',
		'  border: 1px solid var(--am-border-strong);',
		'  border-radius: 6px;',
		'  background: var(--am-white);',
		'  color: var(--am-ink);',
		'  font-size: 12px;',
		'  font-weight: 500;',
		'  padding: 7px 10px;',
		'  white-space: nowrap;',
		'}',
		'.am-btn-secondary:hover:not(:disabled) { background: var(--am-subtle); border-color: var(--am-muted); }',
		'.am-btn-danger {',
		'  border: 1px solid var(--am-danger-border);',
		'  border-radius: 6px;',
		'  background: var(--am-danger-bg);',
		'  color: var(--am-danger);',
		'  font-size: 12px;',
		'  font-weight: 600;',
		'  padding: 5px 9px;',
		'  white-space: nowrap;',
		'}',
		'.am-btn-danger:hover:not(:disabled) { background: var(--am-danger); color: var(--am-white); }',

		// Inline pin composer
		'.am-composer {',
		'  position: fixed;',
		'  z-index: 2147483645;',
		'  width: min(330px, calc(100vw - 24px));',
		'  max-width: calc(100vw - 24px);',
		'  max-height: calc(100vh - 24px);',
		'  overflow-y: auto;',
		'  overflow-x: hidden;',
		'  background: var(--am-white);',
		'  border: 1px solid var(--am-border-strong);',
		'  border-top: 3px solid var(--am-accent);',
		'  border-radius: 8px;',
		'  box-shadow: 0 16px 36px -8px rgba(15, 23, 42, 0.24), 0 4px 12px -2px rgba(15, 23, 42, 0.08);',
		'  padding: 12px;',
		'  display: flex;',
		'  flex-direction: column;',
		'  gap: 8px;',
		'}',
		'.am-composer-head {',
		'  display: flex;',
		'  align-items: flex-start;',
		'  justify-content: space-between;',
		'  gap: 8px;',
		'  min-width: 0;',
		'  max-width: 100%;',
		'}',
		'.am-composer-loc {',
		'  font-size: 11px;',
		'  font-weight: 600;',
		'  color: var(--am-slate);',
		'  min-width: 0;',
		'  max-width: 100%;',
		'  overflow-wrap: anywhere;',
		'}',
		'.am-composer-quote {',
		'  font-size: 11px;',
		'  font-style: italic;',
		'  color: var(--am-slate);',
		'  border-left: 2px solid var(--am-accent);',
		'  border-radius: 0 6px 6px 0;',
		'  background: var(--am-accent-soft);',
		'  padding: 5px 8px;',
		'  min-width: 0;',
		'  max-width: 100%;',
		'  overflow-wrap: anywhere;',
		'}',
		'.am-composer-meta {',
		'  display: flex;',
		'  flex-wrap: wrap;',
		'  align-items: center;',
		'  justify-content: space-between;',
		'  gap: 4px 8px;',
		'  font-size: 11px;',
		'  color: var(--am-muted);',
		'  min-width: 0;',
		'  max-width: 100%;',
		'}',
		'.am-composer-meta > span {',
		'  min-width: 0;',
		'  max-width: 100%;',
		'  overflow-wrap: anywhere;',
		'}',
		'.am-composer-actions {',
		'  display: flex;',
		'  align-items: center;',
		'  justify-content: flex-end;',
		'  gap: 8px;',
		'}',
		'.am-inline-error {',
		'  font-size: 12px;',
		'  color: var(--am-danger);',
		'  background: var(--am-danger-bg);',
		'  border: 1px solid var(--am-danger-border);',
		'  border-radius: 6px;',
		'  padding: 6px 8px;',
		'  margin: 0;',
		'  overflow-wrap: anywhere;',
		'}',

		// Side panel drawer
		'.am-panel {',
		'  position: fixed;',
		'  top: 0;',
		'  right: 0;',
		'  bottom: 0;',
		'  width: 380px;',
		'  max-width: 100vw;',
		'  z-index: 2147483644;',
		'  background: var(--am-surface);',
		'  border-left: 1px solid var(--am-border-strong);',
		'  box-shadow: -8px 0 32px rgba(15, 23, 42, 0.16);',
		'  display: flex;',
		'  flex-direction: column;',
		'  overflow: hidden;',
		'}',
		'.am-panel-header {',
		'  background: var(--am-ink);',
		'  color: var(--am-white);',
		'  border-bottom: 1px solid rgba(255, 255, 255, 0.1);',
		'  padding: 12px 14px;',
		'  display: flex;',
		'  align-items: center;',
		'  justify-content: space-between;',
		'  gap: 10px;',
		'}',
		'.am-panel-title-wrap { display: flex; align-items: center; gap: 8px; min-width: 0; }',
		'.am-panel-title { font-size: 15px; font-weight: 600; margin: 0; }',
		'.am-panel-close {',
		'  border: 1px solid rgba(255, 255, 255, 0.24);',
		'  border-radius: 6px;',
		'  background: transparent;',
		'  color: var(--am-white);',
		'  width: 30px;',
		'  height: 30px;',
		'  font-size: 16px;',
		'  font-weight: 600;',
		'  display: inline-flex;',
		'  align-items: center;',
		'  justify-content: center;',
		'  flex-shrink: 0;',
		'}',
		'.am-panel-close:hover { background: rgba(255, 255, 255, 0.16); border-color: rgba(255, 255, 255, 0.4); }',
		'.am-panel-sub {',
		'  background: var(--am-white);',
		'  border-bottom: 1px solid var(--am-border);',
		'  padding: 8px 14px;',
		'  display: flex;',
		'  align-items: center;',
		'  justify-content: space-between;',
		'  gap: 8px;',
		'  flex-wrap: wrap;',
		'}',
		'.am-filter-tabs { display: flex; gap: 4px; flex-wrap: wrap; }',
		'.am-filter-tab {',
		'  border: 1px solid var(--am-border);',
		'  border-radius: 6px;',
		'  background: var(--am-white);',
		'  color: var(--am-slate);',
		'  font-size: 11px;',
		'  font-weight: 600;',
		'  padding: 4px 10px;',
		'}',
		'.am-filter-tab:hover { background: var(--am-subtle); color: var(--am-ink); }',
		'.am-filter-tab.is-active {',
		'  background: var(--am-ink);',
		'  color: var(--am-white);',
		'  border-color: var(--am-ink);',
		'}',
		'.am-panel-body {',
		'  flex: 1;',
		'  overflow-y: auto;',
		'  overflow-x: hidden;',
		'  padding: 12px;',
		'  display: flex;',
		'  flex-direction: column;',
		'  gap: 10px;',
		'}',
		'.am-empty {',
		'  background: var(--am-white);',
		'  border: 1px dashed var(--am-border-strong);',
		'  border-radius: 8px;',
		'  padding: 24px 16px;',
		'  text-align: center;',
		'  font-size: 13px;',
		'  color: var(--am-slate);',
		'}',
		'.am-card {',
		'  background: var(--am-white);',
		'  border: 1px solid var(--am-border);',
		'  border-radius: 8px;',
		'  padding: 12px;',
		'  display: flex;',
		'  flex-direction: column;',
		'  gap: 7px;',
		'  cursor: pointer;',
		'  min-width: 0;',
		'  max-width: 100%;',
		'  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04);',
		'  transition: border-color 0.12s ease, box-shadow 0.12s ease;',
		'}',
		'.am-card:hover { border-color: var(--am-border-strong); box-shadow: 0 2px 6px rgba(15, 23, 42, 0.07); }',
		'.am-card.is-resolved { opacity: 0.85; background: #fcfcfd; }',
		'.am-card.is-highlighted {',
		'  border-color: var(--am-accent);',
		'  box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.2), 0 4px 12px rgba(15, 23, 42, 0.08);',
		'}',
		'.am-card-top {',
		'  display: flex;',
		'  align-items: flex-start;',
		'  flex-wrap: wrap;',
		'  gap: 6px;',
		'  min-width: 0;',
		'  max-width: 100%;',
		'}',
		'.am-num-badge {',
		'  display: inline-flex;',
		'  align-items: center;',
		'  padding: 1px 7px;',
		'  border-radius: 6px;',
		'  font-size: 11px;',
		'  font-weight: 700;',
		'  background: var(--am-ink);',
		'  color: var(--am-white);',
		'  flex-shrink: 0;',
		'}',
		'.am-card.is-resolved .am-num-badge {',
		'  background: #64748b;',
		'  color: var(--am-white);',
		'}',
		'.am-author {',
		'  font-size: 13px;',
		'  font-weight: 600;',
		'  color: var(--am-ink);',
		'  min-width: 0;',
		'  max-width: 100%;',
		'  overflow-wrap: anywhere;',
		'}',
		'.am-status-pill {',
		'  font-size: 10px;',
		'  font-weight: 600;',
		'  padding: 2px 7px;',
		'  border-radius: 6px;',
		'  text-transform: uppercase;',
		'  letter-spacing: 0.03em;',
		'  margin-left: auto;',
		'  min-width: 0;',
		'  max-width: 100%;',
		'  overflow-wrap: anywhere;',
		'  white-space: normal;',
		'}',
		'.am-status-pill.is-open { background: var(--am-subtle); color: var(--am-slate); border: 1px solid var(--am-border); }',
		'.am-status-pill.is-resolved { background: var(--am-ok-bg); color: var(--am-ok-text); border: 1px solid var(--am-ok-border); }',
		'.am-card-meta {',
		'  display: flex;',
		'  flex-wrap: wrap;',
		'  align-items: center;',
		'  gap: 6px;',
		'  font-size: 11px;',
		'  color: var(--am-muted);',
		'  min-width: 0;',
		'  max-width: 100%;',
		'  overflow-wrap: anywhere;',
		'}',
		'.am-earlier-badge {',
		'  display: inline-flex;',
		'  align-items: center;',
		'  font-size: 11px;',
		'  font-weight: 600;',
		'  background: var(--am-warn-bg);',
		'  color: var(--am-warn-text);',
		'  border: 1px solid var(--am-warn-border);',
		'  border-radius: 6px;',
		'  padding: 2px 7px;',
		'  align-self: flex-start;',
		'  max-width: 100%;',
		'  overflow-wrap: anywhere;',
		'}',
		'.am-hidden-hint {',
		'  font-size: 11px;',
		'  color: var(--am-slate);',
		'  background: var(--am-surface);',
		'  border: 1px solid var(--am-border);',
		'  border-radius: 6px;',
		'  padding: 5px 8px;',
		'  overflow-wrap: anywhere;',
		'}',
		'.am-card-quote {',
		'  font-size: 12px;',
		'  font-style: italic;',
		'  color: var(--am-slate);',
		'  border-left: 2px solid var(--am-border-strong);',
		'  padding-left: 8px;',
		'  min-width: 0;',
		'  max-width: 100%;',
		'  overflow-wrap: anywhere;',
		'}',
		'.am-card-body {',
		'  font-size: 13px;',
		'  color: var(--am-ink);',
		'  white-space: pre-wrap;',
		'  overflow-wrap: anywhere;',
		'  margin: 0;',
		'}',
		'.am-card-actions {',
		'  display: flex;',
		'  flex-wrap: wrap;',
		'  align-items: center;',
		'  gap: 6px;',
		'  padding-top: 6px;',
		'  border-top: 1px solid var(--am-subtle);',
		'}',
		'.am-mini-btn {',
		'  border: 1px solid var(--am-border-strong);',
		'  border-radius: 6px;',
		'  background: var(--am-white);',
		'  color: var(--am-ink);',
		'  font-size: 11px;',
		'  font-weight: 600;',
		'  padding: 4px 8px;',
		'}',
		'.am-mini-btn:hover:not(:disabled):not([aria-disabled="true"]) { background: var(--am-subtle); border-color: var(--am-muted); }',
		'.am-mini-btn.is-danger { color: var(--am-danger); border-color: var(--am-danger-border); }',
		'.am-mini-btn.is-danger:hover:not(:disabled):not([aria-disabled="true"]) { background: var(--am-danger-bg); border-color: var(--am-danger); }',
		'.am-delete-confirm {',
		'  display: flex;',
		'  flex-wrap: wrap;',
		'  align-items: center;',
		'  gap: 6px;',
		'  background: var(--am-danger-bg);',
		'  border: 1px solid var(--am-danger-border);',
		'  border-radius: 6px;',
		'  padding: 6px 8px;',
		'  font-size: 12px;',
		'  color: var(--am-danger);',
		'}',
		'.am-panel-banner-wrap { padding: 10px 12px 0; }',
		'.am-panel-banner-wrap:empty { display: none; }',
		'.am-panel-banner-wrap .am-banner { max-width: 100%; box-shadow: none; }',

		'@media (min-width: 481px) {',
		'  .am-dock.is-panel-open { right: 396px; }',
		'}',
		'@media (max-width: 480px) {',
		'  .am-dock { right: 10px; bottom: 10px; left: 10px; max-width: calc(100vw - 20px); }',
		'  .am-toolbar { width: 100%; }',
		'  .am-tool-btn { flex: 1 1 auto; padding: 9px 8px; font-size: 12px; }',
		'  .am-tool-btn.is-name { max-width: 130px; flex: 0 1 130px; }',
		'  .am-panel { width: 100vw; border-left: 0; }',
		'}',
	].join('\n');
	shadow.appendChild(shadowStyle);

	// Persistent structural containers.
	var pinsLayer = el('div', { class: 'am-pins-layer', 'aria-label': 'Slide comment pins' });
	var composerSlot = el('div', { class: 'am-composer-slot' });
	var dockSlot = el('div', { class: 'am-dock' });
	var dockBannerSlot = el('div', { class: 'am-dock-slot' });
	var dockNameSlot = el('div', { class: 'am-dock-slot' });
	var dockModeHintSlot = el('div', { class: 'am-dock-slot' });
	var panelSlot = el('div', { class: 'am-panel-slot' });

	// Persistent pin button map (never recreated during scroll/resize/mutation/animation redraws).
	var pinButtons = new Map();
	var draftPinEl = null;

	// Persistent toolbar controls.
	var toolbarNameText = el('span', { class: 'am-name-text', text: 'Your name' });
	var toolbarNameBtn = el(
		'button',
		{
			type: 'button',
			class: 'am-tool-btn is-name',
			'data-am-action': 'edit-name',
			title: 'Set your name',
			onclick: function () {
				if (state.nameEditorOpen) {
					closeNameEditor(true);
				} else {
					openNameEditor(false);
				}
			},
		},
		[toolbarNameText]
	);

	var toolbarCommentBtn = el('button', {
		type: 'button',
		class: 'am-tool-btn',
		'data-am-action': 'toggle-comment-mode',
		'aria-pressed': 'false',
		text: 'Comment',
		onclick: handleCommentButtonClick,
	});

	var toolbarCountPill = el('span', { class: 'am-count-pill', text: '0' });
	var toolbarCommentsBtn = el(
		'button',
		{
			type: 'button',
			class: 'am-tool-btn',
			'data-am-action': 'toggle-panel',
			'aria-expanded': 'false',
			onclick: function () {
				state.panelOpen = !state.panelOpen;
				updateToolbarUi();
				updateBannerUi();
				syncPanelMount();
			},
		},
		[el('span', { text: 'Comments' }), toolbarCountPill]
	);

	var toolbarEl = el(
		'div',
		{ class: 'am-toolbar', role: 'toolbar', 'aria-label': 'Shared comments' },
		[toolbarNameBtn, toolbarCommentBtn, toolbarCommentsBtn]
	);

	dockSlot.appendChild(dockBannerSlot);
	dockSlot.appendChild(dockNameSlot);
	dockSlot.appendChild(dockModeHintSlot);
	dockSlot.appendChild(toolbarEl);

	shadow.appendChild(pinsLayer);
	shadow.appendChild(composerSlot);
	shadow.appendChild(dockSlot);
	shadow.appendChild(panelSlot);

	// Persistent panel shell references when panel is open.
	var panelEls = null; // { root, countPill, tabAll, tabOpen, tabResolved, bannerWrap, body, closeBtn }

	function findCommentById(id) {
		for (var i = 0; i < state.comments.length; i++) {
			if (state.comments[i].id === id) return state.comments[i];
		}
		return null;
	}

	// ---- Safe focus helper (never steals focus, never scrolls panel) ----

	function focusNoScroll(targetEl) {
		if (!targetEl || typeof targetEl.focus !== 'function') return;
		try {
			targetEl.focus({ preventScroll: true });
		} catch {
			targetEl.focus();
		}
	}

	function blurBarFocus() {
		var active = shadow.activeElement;
		if (active && typeof active.blur === 'function') {
			active.blur();
		}
	}

	function isFocusLostOrOn(expectedPreviousEl) {
		var docActive = document.activeElement;
		var shActive = shadow.activeElement;
		if (expectedPreviousEl && (shActive === expectedPreviousEl || docActive === expectedPreviousEl)) {
			return true;
		}
		if (!docActive || docActive === document.body || docActive === document.documentElement) {
			return true;
		}
		if (docActive === host && !shActive) {
			return true;
		}
		return false;
	}

	function restoreFocusIfLost(targetEl, expectedPreviousEl) {
		if (!targetEl) return;
		if (!isFocusLostOrOn(expectedPreviousEl)) return;
		focusNoScroll(targetEl);
	}

	function findCardActionButton(cardId, actionCandidates) {
		if (!panelEls) return null;
		for (var i = 0; i < actionCandidates.length; i++) {
			var btn = panelEls.body.querySelector(
				'[data-am-card-id="' + cardId + '"] [data-am-action="' + actionCandidates[i] + '"]'
			);
			if (btn) return btn;
		}
		return null;
	}

	function getActiveFilterTab() {
		if (!panelEls) return null;
		if (state.filter === 'open') return panelEls.tabOpen;
		if (state.filter === 'resolved') return panelEls.tabResolved;
		return panelEls.tabAll;
	}

	function restoreCardFocusIfLost(cardId, actionCandidates, expectedPreviousEl) {
		var target =
			findCardActionButton(cardId, actionCandidates) ||
			getActiveFilterTab() ||
			(panelEls ? panelEls.closeBtn : null) ||
			toolbarCommentsBtn;
		restoreFocusIfLost(target, expectedPreviousEl);
	}

	// ---- Fullscreen auto-hide ----

	function updateFullscreenVisibility() {
		var isFs = Boolean(
			document.fullscreenElement ||
				document.webkitFullscreenElement ||
				document.mozFullScreenElement
		);
		if (isFs) {
			if (state.commentMode) {
				setCommentMode(false);
			}
			host.hidden = true;
			host.style.setProperty('display', 'none', 'important');
		} else {
			host.hidden = false;
			host.style.removeProperty('display');
			scheduleReposition();
		}
	}

	document.addEventListener('fullscreenchange', updateFullscreenVisibility);
	document.addEventListener('webkitfullscreenchange', updateFullscreenVisibility);

	// ---- API calls & error mapping ----

	function mapApiError(status, payload, context, source) {
		var errSource = source || 'fetch';
		if (status === 401) {
			state.authExpired = true;
			stopPolling();
			return { kind: 'auth', text: 'Reload the page to sign in again.', source: 'auth' };
		}
		if (status === 403) {
			if (payload && typeof payload.error === 'string' && payload.error.trim()) {
				return { kind: 'error', text: payload.error.trim(), source: errSource };
			}
			return {
				kind: 'error',
				text: 'Comments are turned off for this presentation.',
				source: errSource,
			};
		}
		if (status === 404) {
			if (context === 'item') {
				return { kind: 'error', text: 'That comment was already removed.', source: errSource };
			}
			return {
				kind: 'error',
				text: 'Comments are turned off for this presentation.',
				source: errSource,
			};
		}
		if (status === 409) {
			if (payload && payload.code === 'deck_full') {
				return {
					kind: 'error',
					text: 'This presentation has reached the 500-comment limit.',
					source: errSource,
				};
			}
			return {
				kind: 'error',
				text:
					(payload && typeof payload.error === 'string' && payload.error.trim()) ||
					'Conflict saving comment. Please try again.',
				source: errSource,
			};
		}
		if (status === 429) {
			return {
				kind: 'error',
				text: 'Too many comments posted recently. Please wait a minute and try again.',
				source: errSource,
			};
		}
		if (status >= 500) {
			return {
				kind: 'error',
				text: 'Comments are temporarily unavailable. Please try again shortly.',
				source: errSource,
			};
		}
		return {
			kind: 'error',
			text:
				(payload && typeof payload.error === 'string' && payload.error.trim()) ||
				'Could not complete comment request.',
			source: errSource,
		};
	}

	async function parseJsonSafe(res) {
		try {
			return await res.json();
		} catch {
			return null;
		}
	}

	function syncDataToUi() {
		renderPins();
		updateToolbarUi();
		updateBannerUi();
		if (state.panelOpen) {
			updatePanelData();
		}
		syncAnimationWatcher();
	}

	function confirmsMutation(banner, comments) {
		var expected = banner.expectedMutation;
		if (!expected) return false;
		var comment = comments.find(function (item) {
			return item.id === expected.commentId;
		});
		return !comment || (!expected.expectDeleted && (comment.resolvedAt !== null) === expected.expectedResolved);
	}

	function discardFailedEditDraft(commentId) {
		state.failedEditDrafts.delete(commentId);
		if (state.banner && state.banner.failedEditId === commentId) {
			state.banner = null;
			updateBannerUi();
		}
	}

	function clearBannerAfterSave() {
		if (state.banner && !state.banner.expectedMutation) state.banner = null;
	}

	async function fetchComments(options) {
		if (state.authExpired) return;
		var silent = options && options.silent;
		var mySeq = ++state.fetchSeq;
		var myEpoch = state.lastCompletedMutationEpoch;

		try {
			var res = await window.fetch(API_BASE, {
				method: 'GET',
				credentials: 'same-origin',
				cache: 'no-store',
			});
			var data = await parseJsonSafe(res);
			var staleBySeq = mySeq < state.lastAppliedFetchSeq;
			var staleByEpoch = myEpoch < state.lastCompletedMutationEpoch;

			// Allow a slow initial GET to populate the list (merged with locally created comments)
			// if no server list has been applied yet; otherwise discard stale responses.
			if (staleBySeq || (staleByEpoch && state.hasAppliedServerList)) {
				return;
			}
			if (!res.ok) {
				if (res.status === 404) {
					state.lastAppliedFetchSeq = mySeq;
					state.hasAppliedServerList = true;
					state.comments = [];
					state.localCreatedComments.clear();
					state.composer = null;
					state.editingId = null;
					state.editingOriginalBody = '';
					state.editingDraft = '';
					state.editingError = '';
					state.savingEdits.clear();
					state.failedEditDrafts.clear();
					renderComposer();
					if (state.commentMode) {
						setCommentMode(false);
					}
					state.banner = {
						kind: 'error',
						text: 'Comments are turned off for this presentation.',
						source: 'fetch',
					};
					syncDataToUi();
					return;
				}
				var err = mapApiError(res.status, data, 'list', 'fetch');
				if (err.kind === 'auth' || (!silent && !(state.banner && state.banner.expectedMutation))) {
					state.banner = err;
				}
				syncDataToUi();
				return;
			}
			if (data && Array.isArray(data.comments)) {
				state.lastAppliedFetchSeq = mySeq;
				state.hasAppliedServerList = true;
				if (staleByEpoch && state.localCreatedComments.size > 0) {
					state.comments = mergeCommentLists(data.comments, state.localCreatedComments);
				} else {
					state.comments = data.comments;
					state.localCreatedComments.clear();
				}
				if (state.banner && (
					state.banner.source === 'fetch' ||
					(!staleByEpoch && confirmsMutation(state.banner, data.comments))
				)) {
					state.banner = null;
				}
				syncDataToUi();
				applyPendingCrossPageFocus();
			}
		} catch {
			if (
				mySeq < state.lastAppliedFetchSeq ||
				(myEpoch < state.lastCompletedMutationEpoch && state.hasAppliedServerList)
			) {
				return;
			}
			if (!silent) {
				if (!(state.banner && state.banner.expectedMutation)) {
					state.banner = {
						kind: 'error',
						text: 'Could not connect to load comments. Check your connection and try again.',
						source: 'fetch',
					};
				}
				syncDataToUi();
			}
		}
	}

	async function submitComposer() {
		var comp = state.composer;
		if (!comp || comp.submitting) return;

		var name = state.reviewerName.trim();
		if (!name) {
			comp.error = 'Please enter your name before posting.';
			updateComposerStatus(comp);
			return;
		}
		var body = comp.body.trim();
		if (!body) {
			comp.error = 'Please write a comment before posting.';
			updateComposerStatus(comp);
			return;
		}
		if (body.length > MAX_BODY_LEN) {
			comp.error = 'Comments must be ' + MAX_BODY_LEN + ' characters or fewer.';
			updateComposerStatus(comp);
			return;
		}

		comp.submitting = true;
		comp.error = '';
		updateComposerStatus(comp);

		try {
			var res = await window.fetch(API_BASE, {
				method: 'POST',
				credentials: 'same-origin',
				headers: {
					'Content-Type': 'application/json',
					'X-Reviewer-Key': state.reviewerKey,
				},
				body: JSON.stringify({
					id: comp.id,
					authorName: name,
					body: body,
					pagePath: comp.pagePath,
					slideIndex: comp.slideIndex,
					slideTitle: comp.slideTitle,
					quote: comp.quote,
					posX: comp.posX,
					posY: comp.posY,
					fileEtag: fileEtag,
				}),
			});
			var data = await parseJsonSafe(res);
			if (!res.ok) {
				var mapped = mapApiError(res.status, data, 'create', 'mutation');
				comp.submitting = false;
				comp.error = mapped.text;
				if (mapped.kind === 'auth') {
					state.banner = mapped;
					updateBannerUi();
				}
				if (state.composer === comp) {
					updateComposerStatus(comp);
				}
				void fetchComments({ silent: true });
				return;
			}

			var savedComment = data && data.comment ? data.comment : null;
			if (savedComment && savedComment.id) {
				addOwnCommentId(savedComment.id);
			}

			// On an idempotent retry (200) where the reviewer edited the text before retrying,
			// follow up with PATCH so their updated text is actually saved.
			if (
				res.status === 200 &&
				savedComment &&
				savedComment.id &&
				typeof savedComment.body === 'string' &&
				savedComment.body !== body
			) {
				try {
					var patchRes = await window.fetch(
						API_BASE + '/' + encodeURIComponent(savedComment.id),
						{
							method: 'PATCH',
							credentials: 'same-origin',
							headers: {
								'Content-Type': 'application/json',
								'X-Reviewer-Key': state.reviewerKey,
							},
							body: JSON.stringify({ body: body }),
						}
					);
					var patchData = await parseJsonSafe(patchRes);
					if (!patchRes.ok) {
						var patchErr = mapApiError(patchRes.status, patchData, 'item', 'mutation');
						comp.submitting = false;
						comp.error = patchErr.text;
						if (patchErr.kind === 'auth') {
							state.banner = patchErr;
							updateBannerUi();
						}
						if (state.composer === comp) {
							updateComposerStatus(comp);
						}
						void fetchComments({ silent: true });
						return;
					}
					if (patchData && patchData.comment) {
						savedComment = patchData.comment;
					}
				} catch {
					comp.submitting = false;
					comp.error =
						'Your comment was created earlier, but saving your updated text failed. Try posting again.';
					if (state.composer === comp) {
						updateComposerStatus(comp);
					}
					void fetchComments({ silent: true });
					return;
				}
			}

			state.lastCompletedMutationEpoch += 1;
			if (savedComment && savedComment.id) {
				state.highlightedId = savedComment.id;
				state.localCreatedComments.set(savedComment.id, savedComment);
				state.comments = mergeCommentLists(state.comments, state.localCreatedComments);
			}
			var wasActiveComposer = state.composer === comp;
			if (wasActiveComposer) {
				// Release the composer control before removing it, so deck navigation can resume.
				if (composerSlot.contains(shadow.activeElement)) blurBarFocus();
				state.composer = null;
				renderComposer();
				setCommentMode(false);
			}
			clearBannerAfterSave();
			syncDataToUi();
			await fetchComments();
		} catch {
			comp.submitting = false;
			comp.error = 'Could not connect to save your comment. Try posting again.';
			if (state.composer === comp) {
				updateComposerStatus(comp);
			}
			void fetchComments({ silent: true });
		}
	}

	async function toggleResolveComment(comment, triggerBtn) {
		if (!comment || state.resolvingId) return;
		var targetId = comment.id;
		var nextResolved = comment.resolvedAt === null;
		var expectedMutation = { commentId: targetId, expectedResolved: nextResolved };
		var focus = { commentId: targetId, trigger: triggerBtn, seq: state.userInteractionSeq };
		state.resolveFocus = focus;
		state.resolvingId = targetId;
		if (triggerBtn) {
			triggerBtn.setAttribute('aria-disabled', 'true');
		}

		try {
			var res = await window.fetch(API_BASE + '/' + encodeURIComponent(targetId), {
				method: 'PATCH',
				credentials: 'same-origin',
				headers: {
					'Content-Type': 'application/json',
				},
				body: JSON.stringify({
					resolved: nextResolved,
					resolvedBy: nextResolved ? state.reviewerName || null : null,
				}),
			});
			var data = await parseJsonSafe(res);
			state.resolvingId = null;
			if (!res.ok) {
				state.banner = mapApiError(res.status, data, 'item', 'mutation');
				if (state.banner.kind === 'error') state.banner.expectedMutation = expectedMutation;
				syncDataToUi();
				void fetchComments({ silent: true });
				return;
			}
			state.lastCompletedMutationEpoch += 1;
			clearBannerAfterSave();
			await fetchComments();
		} catch {
			state.resolvingId = null;
			state.banner = {
				kind: 'error',
				text: 'Could not connect to update this comment. Check your connection and try again.',
				source: 'mutation',
				expectedMutation,
			};
			syncDataToUi();
			void fetchComments({ silent: true });
		} finally {
			if (state.resolveFocus === focus) {
				state.resolveFocus = null;
				if (state.userInteractionSeq === focus.seq) {
					restoreCardFocusIfLost(targetId, ['resolve', 'reopen'], triggerBtn);
				}
			}
		}
	}

	async function saveEditedComment(comment, triggerBtn) {
		if (!comment || state.editingId !== comment.id || state.savingEdits.has(comment.id)) return;
		var targetId = comment.id;
		var interactionSeq = state.userInteractionSeq;

		function isSameEditor() {
			return state.editingId === targetId && state.editingSessionToken === pendingEdit.sessionToken;
		}

		function finishSaving() {
			if (state.savingEdits.get(targetId) !== pendingEdit) return false;
			state.savingEdits.delete(targetId);
			return true;
		}

		function showSaveFailure(banner) {
			state.failedEditDrafts.set(targetId, pendingEdit.pendingBody);
			if (state.editingId === targetId) {
				state.editingError = banner.text;
				updateEditingCardStatus();
				if (banner.kind !== 'auth') return;
			} else if (banner.kind !== 'auth') {
				banner.text = 'Could not save changes to comment #' + comment.commentNumber + '. Open Edit to recover your draft.';
				banner.failedEditId = targetId;
			}
			state.banner = banner;
			updateBannerUi();
		}

		var nextBody = state.editingDraft.trim();
		if (!nextBody) {
			state.editingError = 'Comment text cannot be empty.';
			updateEditingCardStatus();
			return;
		}
		if (nextBody.length > MAX_BODY_LEN) {
			state.editingError = 'Comments must be ' + MAX_BODY_LEN + ' characters or fewer.';
			updateEditingCardStatus();
			return;
		}

		var pendingEdit = { sessionToken: state.editingSessionToken, pendingBody: nextBody };
		state.savingEdits.set(targetId, pendingEdit);
		state.editingError = '';
		updateEditingCardStatus();

		try {
			var res = await window.fetch(API_BASE + '/' + encodeURIComponent(targetId), {
				method: 'PATCH',
				credentials: 'same-origin',
				headers: {
					'Content-Type': 'application/json',
					'X-Reviewer-Key': state.reviewerKey,
				},
				body: JSON.stringify({ body: nextBody }),
			});
			var data = await parseJsonSafe(res);
			if (!finishSaving()) return;
			if (!res.ok) {
				showSaveFailure(mapApiError(res.status, data, 'item', 'mutation'));
				void fetchComments({ silent: true });
				return;
			}
			state.lastCompletedMutationEpoch += 1;
			state.failedEditDrafts.delete(targetId);
			var currentComment = findCommentById(targetId);
			if (currentComment) {
				currentComment.body = pendingEdit.pendingBody;
				if (data && data.comment) currentComment.editedAt = data.comment.editedAt;
			}
			if (state.localCreatedComments.has(targetId) && currentComment) {
				state.localCreatedComments.set(targetId, currentComment);
			}
			var wasSameEdit = isSameEditor();
			if (state.editingId === targetId) state.editingOriginalBody = pendingEdit.pendingBody;
			if (wasSameEdit) {
				state.editingId = null;
				state.editingOriginalBody = '';
				state.editingDraft = '';
				state.editingError = '';
			}
			clearBannerAfterSave();
			updateEditingCardStatus();
			await fetchComments();
			if (wasSameEdit && state.userInteractionSeq === interactionSeq) {
				restoreCardFocusIfLost(targetId, ['edit', 'resolve', 'reopen'], triggerBtn);
			}
		} catch {
			if (!finishSaving()) return;
			showSaveFailure({
				kind: 'error',
				text: 'Could not connect to save changes. Try again.',
				source: 'mutation',
			});
			void fetchComments({ silent: true });
		}
	}

	async function deleteComment(comment, triggerBtn) {
		if (!comment || state.deletingId) return;
		var targetId = comment.id;
		var expectedMutation = { commentId: targetId, expectDeleted: true };
		var focus = { commentId: targetId, trigger: triggerBtn, seq: state.userInteractionSeq };
		state.deleteFocus = focus;
		state.deletingId = targetId;
		if (triggerBtn) {
			triggerBtn.setAttribute('aria-disabled', 'true');
		}

		try {
			var res = await window.fetch(API_BASE + '/' + encodeURIComponent(targetId), {
				method: 'DELETE',
				credentials: 'same-origin',
				headers: {
					'X-Reviewer-Key': state.reviewerKey,
				},
			});
			var data = await parseJsonSafe(res);
			state.deletingId = null;
			if (!res.ok) {
				state.banner = mapApiError(res.status, data, 'item', 'mutation');
				if (state.banner.kind === 'error') state.banner.expectedMutation = expectedMutation;
				syncDataToUi();
				if (state.userInteractionSeq === focus.seq) {
					restoreCardFocusIfLost(targetId, ['confirm-delete', 'delete'], triggerBtn);
				}
				void fetchComments({ silent: true });
				return;
			}
			state.lastCompletedMutationEpoch += 1;
			state.localCreatedComments.delete(targetId);
			state.failedEditDrafts.delete(targetId);
			removeOwnCommentId(targetId);
			if (state.confirmDeleteId === targetId) state.confirmDeleteId = null;
			if (state.highlightedId === targetId) state.highlightedId = null;
			if (state.editingId === targetId) {
				state.editingId = null;
				state.editingOriginalBody = '';
				state.editingDraft = '';
				state.editingError = '';
			}
			clearBannerAfterSave();
			await fetchComments();
			if (state.userInteractionSeq === focus.seq) {
				restoreFocusIfLost((panelEls && panelEls.closeBtn) || toolbarCommentsBtn, triggerBtn);
			}
		} catch {
			state.deletingId = null;
			state.banner = {
				kind: 'error',
				text: 'Could not connect to delete this comment. Check your connection and try again.',
				source: 'mutation',
				expectedMutation,
			};
			syncDataToUi();
			if (state.userInteractionSeq === focus.seq) {
				restoreCardFocusIfLost(targetId, ['confirm-delete', 'delete'], triggerBtn);
			}
			void fetchComments({ silent: true });
		} finally {
			if (state.deleteFocus === focus) state.deleteFocus = null;
		}
	}

	// ---- Cross-page focus & navigation ----

	function hasUnsavedDraft() {
		if (state.composer && state.composer.body.trim().length > 0) {
			return true;
		}
		if (
			state.editingId !== null &&
			state.editingDraft.trim().length > 0 &&
			state.editingDraft.trim() !== state.editingOriginalBody.trim()
		) {
			return true;
		}
		return false;
	}

	function applyPendingCrossPageFocus() {
		var focusId = storageGet('session', FOCUS_SESSION_KEY);
		if (!focusId) return;
		var target = findCommentById(focusId);
		if (!target) return;
		storageRemove('session', FOCUS_SESSION_KEY);
		state.panelOpen = true;
		state.filter = 'all';
		state.highlightedId = target.id;
		updateToolbarUi();
		updateBannerUi();
		syncPanelMount();
		void focusCommentOnPage(target, false);
	}

	async function focusCommentOnPage(comment, allowCrossPageNavigate) {
		if (!comment) return;
		if (comment.pagePath !== pagePath) {
			if (!allowCrossPageNavigate) return;
			if (hasUnsavedDraft()) {
				var ok = window.confirm(
					'You have an unsaved comment draft. Leave this page and discard your draft?'
				);
				if (!ok) return;
			}
			var targetUrl = buildPageUrl(comment.pagePath);
			try {
				var headRes = await window.fetch(targetUrl, {
					method: 'HEAD',
					credentials: 'same-origin',
				});
				if (headRes.status === 405) {
					headRes = await window.fetch(targetUrl, {
						method: 'GET',
						credentials: 'same-origin',
					});
				}
				if (headRes.status === 404) {
					state.missingPageHintId = comment.id;
					state.highlightedId = comment.id;
					updatePanelData();
					return;
				}
				if (headRes.status === 401) {
					state.banner = mapApiError(401, null, 'list', 'auth');
					updateBannerUi();
					return;
				}
			} catch {
				state.banner = {
					kind: 'error',
					text: 'Could not open that page. Check your connection and try again.',
					source: 'mutation',
				};
				updateBannerUi();
				return;
			}
			storageSet('session', FOCUS_SESSION_KEY, comment.id);
			window.location.href = targetUrl;
			return;
		}

		state.highlightedId = comment.id;
		state.hiddenSlideHintId = null;
		state.missingPageHintId = null;

		var slides = detectSlides();
		var resolved = resolveCommentAnchor(comment, slides);
		if (resolved.isWholeDocument) {
			var metrics = getWholeDocumentMetrics({ forceScan: true });
			scrollToPin(
				metrics.originX + comment.posX * metrics.width - metrics.scrollLeft,
				metrics.originY + comment.posY * metrics.height - metrics.scrollTop,
				isHorizontallyScrollableElement(metrics.scroller) ? metrics.scroller : null,
				metrics.scroller
			);
		} else if (resolved.anchor) {
			if (!isElementDisplayed(resolved.anchor)) {
				applyCardScroll(new Map());
				state.hiddenSlideHintId = comment.id;
			} else {
				var rect = resolved.anchor.getBoundingClientRect();
				var reachable = scrollToPin(
					rect.left + rect.width * comment.posX,
					rect.top + rect.height * comment.posY,
					findHorizontalScrollingAncestor(resolved.anchor),
					findVerticalScrollingAncestor(resolved.anchor),
					rect
				);
				if (!reachable) state.hiddenSlideHintId = comment.id;
			}
		}

		// On narrow phone screens, close the full-width panel after tapping a visible comment
		// so the reviewer can see the pin on the slide.
		if (
			(window.innerWidth || 0) <= 480 &&
			state.panelOpen &&
			!resolved.earlierVersion &&
			state.hiddenSlideHintId !== comment.id &&
			state.missingPageHintId !== comment.id
		) {
			state.panelOpen = false;
			updateToolbarUi();
			updateBannerUi();
			syncPanelMount();
		} else {
			updatePanelData();
		}
		scheduleReposition();
	}

	// ---- Mode, name editor & composer helpers ----

	function setCommentMode(active) {
		state.commentMode = Boolean(active);
		if (state.commentMode) {
			document.documentElement.classList.add('am-comments-mode');
		} else {
			document.documentElement.classList.remove('am-comments-mode');
			state.touchGesture = null;
		}
		updateToolbarUi();
		renderModeHint();
	}

	function openNameEditor(forCommentMode) {
		state.nameEditorOpen = true;
		state.namePromptForCommentMode = Boolean(forCommentMode);
		state.draftName = state.reviewerName;
		state.nameError = '';
		renderNamePrompt();
		var inp = dockNameSlot.querySelector('[data-am-name-input]');
		if (inp) focusNoScroll(inp);
	}

	function closeNameEditor(restoreFocusToTrigger) {
		var wasForComment = state.namePromptForCommentMode;
		state.nameEditorOpen = false;
		state.namePromptForCommentMode = false;
		state.nameError = '';
		renderNamePrompt();
		if (restoreFocusToTrigger) {
			focusNoScroll(wasForComment ? toolbarCommentBtn : toolbarNameBtn);
		}
	}

	function handleCommentButtonClick() {
		if (state.commentMode) {
			state.composer = null;
			setCommentMode(false);
			renderComposer();
			renderPins();
			return;
		}
		if (!state.reviewerName) {
			openNameEditor(true);
			return;
		}
		closeNameEditor(false);
		setCommentMode(true);
	}

	function pickQuoteTargetForSlide(rawTarget, anchor, clientX, clientY) {
		if (rawTarget && typeof anchor.contains === 'function' && anchor.contains(rawTarget)) {
			return rawTarget;
		}
		// Fading stacked deck: rawTarget belonged to an opacity:0 slide on top.
		// Pick the first visible element under the pointer inside the chosen visible slide.
		if (typeof document.elementsFromPoint === 'function') {
			try {
				var stack = document.elementsFromPoint(clientX, clientY);
				for (var i = 0; i < stack.length; i++) {
					var hit = stack[i];
					if (
						hit &&
						hit !== anchor &&
						typeof anchor.contains === 'function' &&
						anchor.contains(hit) &&
						isElementDisplayed(hit)
					) {
						return hit;
					}
				}
			} catch {
				return null;
			}
		}
		return null;
	}

	function openComposerAtCoords(clientX, clientY, rawTarget) {
		var slides = detectSlides();
		var anchor = null;
		var slideIndex = null;
		var slideTitle = null;
		var isWholeDocument = false;

		if (slides.length > 0) {
			// Skip hidden / opacity:0 stacked slides when checking contains(rawTarget).
			for (var i = 0; i < slides.length; i++) {
				if (
					isElementDisplayed(slides[i]) &&
					rawTarget &&
					typeof slides[i].contains === 'function' &&
					slides[i].contains(rawTarget)
				) {
					anchor = slides[i];
					slideIndex = i;
					break;
				}
			}
			if (!anchor) {
				for (var j = 0; j < slides.length; j++) {
					if (!isElementDisplayed(slides[j])) continue;
					var sRect = slides[j].getBoundingClientRect();
					if (
						clientX >= sRect.left &&
						clientX <= sRect.right &&
						clientY >= sRect.top &&
						clientY <= sRect.bottom
					) {
						anchor = slides[j];
						slideIndex = j;
						break;
					}
				}
			}
			if (!anchor) {
				for (var k = 0; k < slides.length; k++) {
					if (isElementDisplayed(slides[k])) {
						anchor = slides[k];
						slideIndex = k;
						break;
					}
				}
			}
			if (anchor) {
				slideTitle = getSlideTitle(anchor);
			}
		}

		var posX;
		var posY;
		var quoteTarget = rawTarget;
		if (anchor) {
			var rect = anchor.getBoundingClientRect();
			posX = rect.width > 0 ? clamp((clientX - rect.left) / rect.width, 0, 1) : 0.5;
			posY = rect.height > 0 ? clamp((clientY - rect.top) / rect.height, 0, 1) : 0.5;
			quoteTarget = pickQuoteTargetForSlide(rawTarget, anchor, clientX, clientY);
		} else {
			isWholeDocument = true;
			anchor = document.documentElement || document.body;
			slideIndex = null;
			slideTitle = null;
			// Always use shared getWholeDocumentMetrics() with NO click target.
			var metrics = getWholeDocumentMetrics({ forceScan: true });
			posX = clamp((clientX - metrics.originX + metrics.scrollLeft) / metrics.width, 0, 1);
			posY = clamp((clientY - metrics.originY + metrics.scrollTop) / metrics.height, 0, 1);
		}

		var quote = extractQuoteFromTarget(quoteTarget, anchor);

		state.composer = {
			id: generateUuid(),
			pagePath: pagePath,
			slideIndex: slideIndex,
			slideTitle: slideTitle,
			quote: quote,
			posX: posX,
			posY: posY,
			clientX: clientX,
			clientY: clientY,
			anchor: anchor,
			isWholeDocument: isWholeDocument,
			body: '',
			submitting: false,
			error: '',
		};
		renderComposer();
		renderPins();
		var ta = composerSlot.querySelector('[data-am-composer-textarea]');
		if (ta) focusNoScroll(ta);
	}

	// ---- Rendering (separated by concern to keep inputs & pins stable) ----

	function buildBannerNode(banner) {
		if (!banner) return null;
		var actions = [];
		if (banner.kind === 'auth') {
			actions.push(
				el('button', {
					type: 'button',
					class: 'am-banner-btn',
					text: 'Reload',
					onclick: function () {
						window.location.reload();
					},
				})
			);
		} else {
			actions.push(
				el('button', {
					type: 'button',
					class: 'am-banner-dismiss',
					'aria-label': 'Dismiss message',
					text: '×',
					onclick: function () {
						state.banner = null;
						updateBannerUi();
					},
				})
			);
		}
		return el('div', { class: 'am-banner', role: 'alert' }, [
			el('span', { text: banner.text }),
			el('div', { class: 'am-banner-actions' }, actions),
		]);
	}

	function updateBannerUi() {
		clearChildren(dockBannerSlot);
		if (state.banner && !state.panelOpen) {
			var b1 = buildBannerNode(state.banner);
			if (b1) dockBannerSlot.appendChild(b1);
		}
		if (panelEls) {
			clearChildren(panelEls.bannerWrap);
			if (state.banner) {
				var b2 = buildBannerNode(state.banner);
				if (b2) panelEls.bannerWrap.appendChild(b2);
			}
		}
	}

	function updateToolbarUi() {
		dockSlot.className = 'am-dock' + (state.panelOpen ? ' is-panel-open' : '');
		toolbarNameText.textContent = state.reviewerName ? state.reviewerName : 'Your name';
		toolbarNameBtn.title = state.reviewerName ? 'Change reviewer name' : 'Set your name';

		toolbarCommentBtn.className = 'am-tool-btn' + (state.commentMode ? ' is-active' : '');
		toolbarCommentBtn.setAttribute('aria-pressed', state.commentMode ? 'true' : 'false');
		toolbarCommentBtn.textContent = state.commentMode ? 'Commenting' : 'Comment';

		toolbarCommentsBtn.className = 'am-tool-btn' + (state.panelOpen ? ' is-active' : '');
		toolbarCommentsBtn.setAttribute('aria-expanded', state.panelOpen ? 'true' : 'false');
		toolbarCountPill.textContent = String(state.comments.length);
	}

	function updateComposerAuthorLabel() {
		var authorSpan = composerSlot.querySelector('[data-am-composer-author]');
		if (authorSpan) {
			authorSpan.textContent = 'Posting as ' + state.reviewerName;
		}
	}

	function renderModeHint() {
		clearChildren(dockModeHintSlot);
		if (!state.commentMode) return;
		dockModeHintSlot.appendChild(
			el('div', { class: 'am-mode-hint', role: 'status' }, [
				el('span', { text: 'Click anywhere to drop a pin · Esc to cancel' }),
				el('button', {
					type: 'button',
					class: 'am-mode-hint-cancel',
					text: 'Cancel',
					onclick: function () {
						state.composer = null;
						setCommentMode(false);
						renderComposer();
						renderPins();
						blurBarFocus();
					},
				}),
			])
		);
	}

	function renderNamePrompt() {
		clearChildren(dockNameSlot);
		if (!state.nameEditorOpen) return;

		var nameErrEl = el('p', {
			class: 'am-inline-error',
			role: 'alert',
			text: state.nameError || '',
			style: { display: state.nameError ? 'block' : 'none' },
		});

		var nameInput = el('input', {
			type: 'text',
			class: 'am-input',
			'data-am-name-input': 'true',
			placeholder: 'Your name',
			maxlength: String(MAX_NAME_LEN),
			'aria-label': 'Your name',
			value: state.draftName,
			oninput: function (ev) {
				state.draftName = ev.target.value;
				if (state.nameError) {
					state.nameError = '';
					nameErrEl.style.display = 'none';
				}
			},
			onkeydown: function (ev) {
				if (ev.key === 'Enter') {
					ev.preventDefault();
					commitName();
				}
			},
		});

		var commitName = function () {
			var clean = String(state.draftName || '').trim();
			if (!clean) {
				state.nameError = 'Enter your name so other reviewers know who left each note.';
				nameErrEl.textContent = state.nameError;
				nameErrEl.style.display = 'block';
				focusNoScroll(nameInput);
				return;
			}
			saveReviewerName(clean);
			var shouldEnterCommentMode = state.namePromptForCommentMode;
			closeNameEditor(false);
			updateToolbarUi();
			updateComposerAuthorLabel();
			if (shouldEnterCommentMode) {
				setCommentMode(true);
				focusNoScroll(toolbarCommentBtn);
			} else {
				focusNoScroll(toolbarNameBtn);
			}
		};

		dockNameSlot.appendChild(
			el('div', { class: 'am-name-prompt', role: 'dialog', 'aria-label': 'Reviewer name' }, [
				el('p', {
					class: 'am-name-prompt-title',
					text: state.namePromptForCommentMode
						? 'Enter your name to start commenting'
						: 'Your reviewer name',
				}),
				el('div', { class: 'am-name-prompt-row' }, [
					nameInput,
					el('button', {
						type: 'button',
						class: 'am-btn-primary',
						'data-am-action': 'save-name',
						text: state.namePromptForCommentMode ? 'Continue' : 'Save',
						onclick: commitName,
					}),
					el('button', {
						type: 'button',
						class: 'am-btn-secondary',
						text: 'Cancel',
						onclick: function () {
							closeNameEditor(true);
						},
					}),
				]),
				nameErrEl,
			])
		);
	}

	function createPinButton(commentId) {
		return el('button', {
			type: 'button',
			class: 'am-pin',
			'data-am-pin-id': commentId,
			onclick: function (ev) {
				ev.stopPropagation();
				var current = findCommentById(commentId);
				if (!current) return;
				state.highlightedId = current.id;
				state.panelOpen = true;
				if (
					(state.filter === 'open' && current.resolvedAt !== null) ||
					(state.filter === 'resolved' && current.resolvedAt === null)
				) {
					state.filter = 'all';
				}
				updateToolbarUi();
				updateBannerUi();
				syncPanelMount();
				renderPins();
				if (panelEls) {
					var cardEl = panelEls.body.querySelector('[data-am-card-id="' + current.id + '"]');
					if (cardEl && typeof cardEl.scrollIntoView === 'function') {
						cardEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
					}
				}
			},
		});
	}

	function renderPins() {
		var slides = detectSlides();
		state.lastSlideSnapshot = computeSlideSnapshot(slides);
		var vw = window.innerWidth;
		var vh = window.innerHeight;
		var docMetrics = null;

		var activeIds = new Set();
		for (var i = 0; i < state.comments.length; i++) {
			activeIds.add(state.comments[i].id);
		}

		pinButtons.forEach(function (btn, id) {
			if (!activeIds.has(id)) {
				if (btn.parentNode) btn.parentNode.removeChild(btn);
				pinButtons.delete(id);
			}
		});

		for (var idx = 0; idx < state.comments.length; idx++) {
			var comment = state.comments[idx];
			var btn = pinButtons.get(comment.id);
			if (!btn) {
				btn = createPinButton(comment.id);
				pinButtons.set(comment.id, btn);
				pinsLayer.appendChild(btn);
			}

			var resolved = resolveCommentAnchor(comment, slides);
			var visible = false;
			var pinX = -1;
			var pinY = -1;

			if (resolved.onCurrentPage && (resolved.anchor || resolved.isWholeDocument)) {
				if (resolved.isWholeDocument) {
					if (!docMetrics) docMetrics = getWholeDocumentMetrics();
					pinX = docMetrics.originX + comment.posX * docMetrics.width - docMetrics.scrollLeft;
					pinY = docMetrics.originY + comment.posY * docMetrics.height - docMetrics.scrollTop;
					visible = pinX >= 0 && pinX <= vw && pinY >= 0 && pinY <= vh;
					if (visible && docMetrics.clipRect) {
						visible =
							pinX >= docMetrics.clipRect.left &&
							pinX <= docMetrics.clipRect.right &&
							pinY >= docMetrics.clipRect.top &&
							pinY <= docMetrics.clipRect.bottom;
					}
				} else if (isElementDisplayed(resolved.anchor)) {
					var rect = resolved.anchor.getBoundingClientRect();
					pinX = rect.left + comment.posX * rect.width;
					pinY = rect.top + comment.posY * rect.height;
					visible = pinX >= 0 && pinX <= vw && pinY >= 0 && pinY <= vh;
				}
			}

			var numStr = String(comment.commentNumber);
			if (btn.getAttribute('data-am-pin-number') !== numStr) {
				btn.setAttribute('data-am-pin-number', numStr);
			}
			if (btn.textContent !== numStr) {
				btn.textContent = numStr;
			}

			var isResolved = comment.resolvedAt !== null;
			var isHighlighted = state.highlightedId === comment.id;
			var pinClasses = 'am-pin';
			if (isResolved) pinClasses += ' is-resolved';
			if (isHighlighted) pinClasses += ' is-highlighted';
			if (btn.className !== pinClasses) {
				btn.className = pinClasses;
			}

			var ariaLabel =
				'Comment #' +
				numStr +
				' by ' +
				comment.authorName +
				(isResolved ? ' (resolved)' : '');
			if (btn.getAttribute('aria-label') !== ariaLabel) {
				btn.setAttribute('aria-label', ariaLabel);
			}

			if (!visible) {
				if (!btn.hidden) {
					btn.hidden = true;
					btn.setAttribute('hidden', '');
				}
				btn.style.display = 'none';
			} else {
				if (btn.hidden) {
					btn.hidden = false;
					btn.removeAttribute('hidden');
				}
				btn.style.removeProperty('display');
				btn.style.left = pinX.toFixed(1) + 'px';
				btn.style.top = pinY.toFixed(1) + 'px';
			}
		}

		// Reuse single draft pin element while composer is open
		if (state.composer) {
			var dx = -1;
			var dy = -1;
			if (state.composer.isWholeDocument) {
				if (!docMetrics) docMetrics = getWholeDocumentMetrics();
				dx = docMetrics.originX + state.composer.posX * docMetrics.width - docMetrics.scrollLeft;
				dy = docMetrics.originY + state.composer.posY * docMetrics.height - docMetrics.scrollTop;
			} else if (state.composer.anchor && isElementDisplayed(state.composer.anchor)) {
				var draftRect = state.composer.anchor.getBoundingClientRect();
				dx = draftRect.left + state.composer.posX * draftRect.width;
				dy = draftRect.top + state.composer.posY * draftRect.height;
			}
			var draftVisible = dx >= 0 && dx <= vw && dy >= 0 && dy <= vh;
			if (draftVisible) {
				if (!draftPinEl) {
					draftPinEl = el('div', {
						class: 'am-pin is-draft',
						'aria-hidden': 'true',
						text: '+',
					});
					pinsLayer.appendChild(draftPinEl);
				}
				draftPinEl.hidden = false;
				draftPinEl.removeAttribute('hidden');
				draftPinEl.style.removeProperty('display');
				draftPinEl.style.left = dx.toFixed(1) + 'px';
				draftPinEl.style.top = dy.toFixed(1) + 'px';
			} else if (draftPinEl) {
				draftPinEl.hidden = true;
				draftPinEl.style.display = 'none';
			}
		} else if (draftPinEl) {
			if (draftPinEl.parentNode) draftPinEl.parentNode.removeChild(draftPinEl);
			draftPinEl = null;
		}
	}

	function updateComposerStatus(comp) {
		if (!comp || state.composer !== comp) return;
		var postBtn = composerSlot.querySelector('[data-am-action="post-comment"]');
		if (postBtn) {
			postBtn.disabled = Boolean(comp.submitting);
			postBtn.textContent = comp.submitting ? 'Posting...' : 'Post';
		}
		var ta = composerSlot.querySelector('[data-am-composer-textarea]');
		if (ta) {
			ta.readOnly = Boolean(comp.submitting);
			if (comp.submitting) ta.setAttribute('readonly', '');
			else ta.removeAttribute('readonly');
		}
		var errEl = composerSlot.querySelector('[data-am-composer-error]');
		if (errEl) {
			errEl.textContent = comp.error || '';
			errEl.style.display = comp.error ? 'block' : 'none';
		}
	}

	function renderComposer() {
		clearChildren(composerSlot);
		var comp = state.composer;
		if (!comp) return;

		var vw = window.innerWidth;
		var vh = window.innerHeight;
		var compWidth = Math.min(330, vw - 24);
		var compEstHeight = 250;
		var left = clamp(comp.clientX + 16, 12, Math.max(12, vw - compWidth - 12));
		var top = clamp(comp.clientY + 16, 12, Math.max(12, vh - compEstHeight - 12));

		var locText = formatLocationLabel(comp, comp.slideIndex);
		var children = [
			el('div', { class: 'am-composer-head' }, [
				el('span', { class: 'am-composer-loc', text: 'New pin · ' + locText }),
				el('button', {
					type: 'button',
					class: 'am-mini-btn',
					'data-am-action': 'cancel-composer',
					'aria-label': 'Cancel new comment',
					text: '×',
					onclick: function () {
						state.composer = null;
						renderComposer();
						renderPins();
						blurBarFocus();
					},
				}),
			]),
		];

		if (comp.quote) {
			children.push(el('div', { class: 'am-composer-quote', text: '“' + comp.quote + '”' }));
		}

		children.push(
			el('div', { class: 'am-composer-meta' }, [
				el('span', {
					'data-am-composer-author': 'true',
					text: 'Posting as ' + state.reviewerName,
				}),
				el('span', { text: 'Cmd/Ctrl + Enter to post' }),
			])
		);

		var textarea = el('textarea', {
			class: 'am-textarea',
			'data-am-composer-textarea': 'true',
			placeholder: 'Add your comment...',
			maxlength: String(MAX_BODY_LEN),
			'aria-label': 'Comment note',
			value: comp.body,
			oninput: function (ev) {
				if (!comp.submitting) {
					comp.body = ev.target.value;
				}
			},
			onkeydown: function (ev) {
				if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
					ev.preventDefault();
					void submitComposer();
				}
			},
		});
		if (comp.submitting) {
			textarea.readOnly = true;
			textarea.setAttribute('readonly', '');
		}
		children.push(textarea);

		children.push(
			el('p', {
				class: 'am-inline-error',
				role: 'alert',
				'data-am-composer-error': 'true',
				text: comp.error || '',
				style: { display: comp.error ? 'block' : 'none' },
			})
		);

		children.push(
			el('div', { class: 'am-composer-actions' }, [
				el('button', {
					type: 'button',
					class: 'am-btn-secondary',
					text: 'Cancel',
					onclick: function () {
						state.composer = null;
						renderComposer();
						renderPins();
						blurBarFocus();
					},
				}),
				el('button', {
					type: 'button',
					class: 'am-btn-primary',
					'data-am-action': 'post-comment',
					text: comp.submitting ? 'Posting...' : 'Post',
					disabled: comp.submitting,
					onclick: function () {
						void submitComposer();
					},
				}),
			])
		);

		var box = el(
			'div',
			{
				class: 'am-composer',
				role: 'dialog',
				'aria-label': 'Add comment',
				style: {
					left: left.toFixed(0) + 'px',
					top: top.toFixed(0) + 'px',
				},
			},
			children
		);
		composerSlot.appendChild(box);
		var actualRect = box.getBoundingClientRect();
		if (actualRect.bottom > vh - 12) {
			box.style.top = Math.max(12, vh - actualRect.height - 12).toFixed(0) + 'px';
		}
		if (actualRect.right > vw - 12) {
			box.style.left = Math.max(12, vw - actualRect.width - 12).toFixed(0) + 'px';
		}
	}

	function updateEditingCardStatus() {
		if (!panelEls || !state.editingId) return;
		var card = panelEls.body.querySelector('[data-am-card-id="' + state.editingId + '"]');
		if (!card) return;
		var isThisSaving = state.savingEdits.has(state.editingId);
		var saveBtn = card.querySelector('[data-am-action="save-edit"]');
		if (saveBtn) {
			if (isThisSaving) saveBtn.setAttribute('aria-disabled', 'true');
			else saveBtn.removeAttribute('aria-disabled');
			saveBtn.textContent = isThisSaving ? 'Saving...' : 'Save';
		}
		var cancelBtn = card.querySelector('[data-am-action="cancel-edit"]');
		if (cancelBtn) {
			cancelBtn.disabled = isThisSaving;
		}
		var editTa = card.querySelector('[data-am-edit-textarea]');
		if (editTa) {
			editTa.readOnly = isThisSaving;
			if (isThisSaving) editTa.setAttribute('readonly', '');
			else editTa.removeAttribute('readonly');
		}
		var errEl = card.querySelector('[data-am-edit-error]');
		if (errEl) {
			errEl.textContent = state.editingError || '';
			errEl.style.display = state.editingError ? 'block' : 'none';
		}
	}

	function syncPreservedEditCardHeader(card, comment) {
		var isResolved = comment.resolvedAt !== null;
		var nextClasses = 'am-card';
		if (isResolved) nextClasses += ' is-resolved';
		if (state.highlightedId === comment.id) nextClasses += ' is-highlighted';
		card.className = nextClasses;

		var pill = card.querySelector('.am-status-pill');
		if (pill) {
			pill.className = 'am-status-pill ' + (isResolved ? 'is-resolved' : 'is-open');
			pill.textContent = isResolved
				? 'Resolved' + (comment.resolvedBy ? ' · ' + comment.resolvedBy : '')
				: 'Open';
		}
	}

	function buildCommentCard(comment, slides) {
		var resolvedInfo = resolveCommentAnchor(comment, slides);
		var isResolved = comment.resolvedAt !== null;
		var isOwn = state.ownIds.has(comment.id);
		var isEditing = state.editingId === comment.id;
		var isThisSaving = state.savingEdits.has(comment.id);
		var isConfirmingDelete = state.confirmDeleteId === comment.id;

		var cardClasses = 'am-card';
		if (isResolved) cardClasses += ' is-resolved';
		if (state.highlightedId === comment.id) cardClasses += ' is-highlighted';

		var cardChildren = [
			el('div', { class: 'am-card-top' }, [
				el('span', { class: 'am-num-badge', text: '#' + comment.commentNumber }),
				el('span', { class: 'am-author', text: comment.authorName }),
				el('span', {
					class: 'am-status-pill ' + (isResolved ? 'is-resolved' : 'is-open'),
					text: isResolved
						? 'Resolved' + (comment.resolvedBy ? ' · ' + comment.resolvedBy : '')
						: 'Open',
				}),
			]),
			el('div', { class: 'am-card-meta' }, [
				el('span', { text: formatLocationLabel(comment, resolvedInfo.resolvedSlideIndex) }),
				el('span', { text: '·' }),
				el('span', { text: formatTime(comment.createdAt) }),
				comment.editedAt !== null ? el('span', { text: '(edited)' }) : null,
			]),
		];

		if (resolvedInfo.earlierVersion) {
			cardChildren.push(
				el('span', {
					class: 'am-earlier-badge',
					'data-am-earlier-version': 'true',
					text: 'Left on an earlier version',
				})
			);
		}

		var hintSlideIndex =
			resolvedInfo.resolvedSlideIndex !== null && resolvedInfo.resolvedSlideIndex !== undefined
				? resolvedInfo.resolvedSlideIndex
				: comment.slideIndex;
		if (state.hiddenSlideHintId === comment.id && hintSlideIndex !== null) {
			cardChildren.push(
				el('div', {
					class: 'am-hidden-hint',
					text:
						'On Slide ' +
						(hintSlideIndex + 1) +
						' — switch to that slide in the deck to view its pin.',
				})
			);
		}

		if (state.missingPageHintId === comment.id) {
			cardChildren.push(
				el('div', {
					class: 'am-hidden-hint',
					'data-am-missing-page': 'true',
					text: 'That page is no longer in this presentation.',
				})
			);
		}

		if (comment.quote) {
			cardChildren.push(
				el('div', { class: 'am-card-quote', text: '“' + comment.quote + '”' })
			);
		}

		if (isEditing) {
			var editTa = el('textarea', {
				class: 'am-textarea',
				'data-am-edit-textarea': 'true',
				maxlength: String(MAX_BODY_LEN),
				'aria-label': 'Edit comment #' + comment.commentNumber,
				value: state.editingDraft,
				onclick: function (ev) {
					ev.stopPropagation();
				},
				oninput: function (ev) {
					if (!state.savingEdits.has(comment.id)) {
						state.editingDraft = ev.target.value;
					}
				},
			});
			if (isThisSaving) {
				editTa.readOnly = true;
				editTa.setAttribute('readonly', '');
			}
			cardChildren.push(editTa);
			cardChildren.push(
				el('p', {
					class: 'am-inline-error',
					role: 'alert',
					'data-am-edit-error': 'true',
					text: state.editingError || '',
					style: { display: state.editingError ? 'block' : 'none' },
				})
			);
			cardChildren.push(
				el('div', { class: 'am-card-actions' }, [
					el('button', {
						type: 'button',
						class: 'am-btn-primary',
						'data-am-action': 'save-edit',
						text: isThisSaving ? 'Saving...' : 'Save',
						'aria-disabled': isThisSaving ? 'true' : null,
						onclick: function (ev) {
							ev.stopPropagation();
							focusNoScroll(ev.currentTarget);
							void saveEditedComment(comment, ev.currentTarget);
						},
					}),
					el('button', {
						type: 'button',
						class: 'am-btn-secondary',
						'data-am-action': 'cancel-edit',
						text: 'Cancel',
						disabled: isThisSaving,
						onclick: function (ev) {
							ev.stopPropagation();
							var cid = comment.id;
							var btn = ev.currentTarget;
							discardFailedEditDraft(cid);
							state.editingId = null;
							state.editingOriginalBody = '';
							state.editingDraft = '';
							state.editingError = '';
							updatePanelData();
							restoreCardFocusIfLost(cid, ['edit', 'resolve', 'reopen'], btn);
						},
					}),
				])
			);
		} else {
			cardChildren.push(el('p', { class: 'am-card-body', text: comment.body }));

			// Use aria-disabled (not HTML disabled) on Resolve/Reopen while in flight so focus never drops to BODY.
			var actionButtons = [
				el('button', {
					type: 'button',
					class: 'am-mini-btn',
					'data-am-action': isResolved ? 'reopen' : 'resolve',
					'aria-disabled': state.resolvingId === comment.id ? 'true' : null,
					text: isResolved ? 'Reopen' : 'Resolve',
					onclick: function (ev) {
						ev.stopPropagation();
						void toggleResolveComment(comment, ev.currentTarget);
					},
				}),
			];

			if (isOwn) {
				actionButtons.push(
					el('button', {
						type: 'button',
						class: 'am-mini-btn',
						'data-am-action': 'edit',
						text: 'Edit',
						onclick: function (ev) {
							ev.stopPropagation();
							state.editingId = comment.id;
							state.editingSessionToken += 1;
							state.editingOriginalBody = comment.body;
							var pendingEdit = state.savingEdits.get(comment.id);
							state.editingDraft = pendingEdit
								? pendingEdit.pendingBody
								: (state.failedEditDrafts.get(comment.id) || comment.body);
							state.editingError = '';
							state.confirmDeleteId = null;
							updatePanelData(true);
							if (panelEls) {
								var taNode = panelEls.body.querySelector('[data-am-edit-textarea]');
								if (taNode) focusNoScroll(taNode);
							}
						},
					})
				);
				actionButtons.push(
					el('button', {
						type: 'button',
						class: 'am-mini-btn is-danger',
						'data-am-action': 'delete',
						text: 'Delete',
						onclick: function (ev) {
							ev.stopPropagation();
							state.confirmDeleteId = comment.id;
							updatePanelData();
							var nextTarget = findCardActionButton(comment.id, [
								'confirm-delete',
								'cancel-delete',
							]);
							if (nextTarget) {
								focusNoScroll(nextTarget);
								nextTarget.closest('.am-delete-confirm').scrollIntoView({ block: 'nearest' });
							}
						},
					})
				);
			}

			cardChildren.push(el('div', { class: 'am-card-actions' }, actionButtons));

			if (isConfirmingDelete) {
				cardChildren.push(
					el(
						'div',
						{
							class: 'am-delete-confirm',
							onclick: function (ev) {
								ev.stopPropagation();
							},
						},
						[
							el('span', { text: 'Delete this comment?' }),
							el('button', {
								type: 'button',
								class: 'am-btn-danger',
								'data-am-action': 'confirm-delete',
								'aria-disabled': state.deletingId === comment.id ? 'true' : null,
								text: state.deletingId === comment.id ? 'Deleting...' : 'Confirm delete',
								onclick: function (ev) {
									ev.stopPropagation();
									void deleteComment(comment, ev.currentTarget);
								},
							}),
							el('button', {
								type: 'button',
								class: 'am-mini-btn',
								'data-am-action': 'cancel-delete',
								text: 'Cancel',
								onclick: function (ev) {
									ev.stopPropagation();
									var cid = comment.id;
									var btn = ev.currentTarget;
									state.confirmDeleteId = null;
									updatePanelData();
									restoreCardFocusIfLost(cid, ['delete', 'resolve', 'reopen'], btn);
								},
							}),
						]
					)
				);
			}
		}

		return el(
			'article',
			{
				class: cardClasses,
				'data-am-card-id': comment.id,
				'data-am-comment-number': String(comment.commentNumber),
				onclick: function () {
					if (state.editingId === comment.id) return;
					void focusCommentOnPage(comment, true);
				},
			},
			cardChildren
		);
	}

	function syncPanelMount() {
		if (!state.panelOpen) {
			if (panelEls) {
				clearChildren(panelSlot);
				panelEls = null;
			}
			return;
		}
		if (!panelEls) {
			var countPill = el('span', { class: 'am-count-pill', text: '0' });
			var makeTab = function (key) {
				return el('button', {
					type: 'button',
					class: 'am-filter-tab',
					'data-am-filter': key,
					'aria-pressed': 'false',
					onclick: function () {
						state.filter = key;
						updatePanelData();
					},
				});
			};
			var tabAll = makeTab('all');
			var tabOpen = makeTab('open');
			var tabResolved = makeTab('resolved');
			var bannerWrap = el('div', { class: 'am-panel-banner-wrap' });
			var body = el('div', { class: 'am-panel-body' });
			var closeBtn = el('button', {
				type: 'button',
				class: 'am-panel-close',
				'data-am-action': 'close-panel',
				'aria-label': 'Close comments panel',
				text: '×',
				onclick: function () {
					state.panelOpen = false;
					updateToolbarUi();
					updateBannerUi();
					syncPanelMount();
					focusNoScroll(toolbarCommentsBtn);
				},
			});

			var root = el('aside', { class: 'am-panel', 'aria-label': 'Comments panel' }, [
				el('header', { class: 'am-panel-header' }, [
					el('div', { class: 'am-panel-title-wrap' }, [
						el('h2', { class: 'am-panel-title', text: 'Comments' }),
						countPill,
					]),
					closeBtn,
				]),
				el('div', { class: 'am-panel-sub' }, [
					el('div', { class: 'am-filter-tabs', role: 'group', 'aria-label': 'Filter comments' }, [
						tabAll,
						tabOpen,
						tabResolved,
					]),
				]),
				bannerWrap,
				body,
			]);
			panelSlot.appendChild(root);
			panelEls = {
				root: root,
				countPill: countPill,
				tabAll: tabAll,
				tabOpen: tabOpen,
				tabResolved: tabResolved,
				bannerWrap: bannerWrap,
				body: body,
				closeBtn: closeBtn,
			};
			updateBannerUi();
		}
		updatePanelData();
	}

	function updatePanelData(forceRebuildEditingCard) {
		if (!panelEls) return;

		var slides = detectSlides();
		var openCount = 0;
		var resolvedCount = 0;
		for (var i = 0; i < state.comments.length; i++) {
			if (state.comments[i].resolvedAt === null) openCount++;
			else resolvedCount++;
		}

		panelEls.countPill.textContent = String(state.comments.length);
		panelEls.tabAll.textContent = 'All (' + state.comments.length + ')';
		panelEls.tabOpen.textContent = 'Open (' + openCount + ')';
		panelEls.tabResolved.textContent = 'Resolved (' + resolvedCount + ')';

		var tabs = [
			['all', panelEls.tabAll],
			['open', panelEls.tabOpen],
			['resolved', panelEls.tabResolved],
		];
		for (var t = 0; t < tabs.length; t++) {
			var active = state.filter === tabs[t][0];
			tabs[t][1].className = 'am-filter-tab' + (active ? ' is-active' : '');
			tabs[t][1].setAttribute('aria-pressed', active ? 'true' : 'false');
		}

		// Always retain an actively edited comment in the visible list regardless of Open/Resolved filter.
		var visibleComments = state.comments.filter(function (c) {
			if (state.editingId && c.id === state.editingId) return true;
			if (state.filter === 'open') return c.resolvedAt === null;
			if (state.filter === 'resolved') return c.resolvedAt !== null;
			return true;
		});

		var prevScrollTop = panelEls.body.scrollTop;

		// Preserve an active editing card DOM node in place so background refreshes
		// never detach its textarea, drop focus/selection, or interrupt IME composition.
		var preservedEditCard = null;
		var editingCommentData = null;
		if (state.editingId && !forceRebuildEditingCard) {
			var existingCard = panelEls.body.querySelector(
				'[data-am-card-id="' + state.editingId + '"]'
			);
			for (var v = 0; v < visibleComments.length; v++) {
				if (visibleComments[v].id === state.editingId) {
					editingCommentData = visibleComments[v];
					break;
				}
			}
			if (existingCard && editingCommentData) {
				preservedEditCard = existingCard;
			}
		}

		// Remember focused action button inside body (even when another card is being edited,
		// as long as focus is NOT inside the preservedEditCard itself!).
		var focusedCardId = null;
		var focusedAction = null;
		var prevFocusedEl = shadow.activeElement;
		var focusInsidePreservedEdit =
			Boolean(preservedEditCard) &&
			Boolean(prevFocusedEl) &&
			typeof preservedEditCard.contains === 'function' &&
			preservedEditCard.contains(prevFocusedEl);
		if (
			!focusInsidePreservedEdit &&
			prevFocusedEl &&
			panelEls.body.contains(prevFocusedEl) &&
			typeof prevFocusedEl.getAttribute === 'function'
		) {
			focusedAction = prevFocusedEl.getAttribute('data-am-action');
			var parentCard =
				typeof prevFocusedEl.closest === 'function'
					? prevFocusedEl.closest('[data-am-card-id]')
					: null;
			if (parentCard) {
				focusedCardId = parentCard.getAttribute('data-am-card-id');
			}
		}

		var mutationFocus = (focusedAction === 'resolve' || focusedAction === 'reopen')
			? state.resolveFocus
			: (focusedAction === 'delete' || focusedAction === 'confirm-delete') ? state.deleteFocus : null;
		if (
			mutationFocus &&
			state.userInteractionSeq !== mutationFocus.seq &&
			focusedCardId === mutationFocus.commentId
		) {
			focusedCardId = null;
		}

		if (visibleComments.length === 0) {
			clearChildren(panelEls.body);
			panelEls.body.appendChild(
				el('div', {
					class: 'am-empty',
					text:
						state.comments.length === 0
							? 'No comments yet. Click Comment to drop a pin on any slide.'
							: 'No comments match this filter.',
				})
			);
			panelEls.body.scrollTop = 0;
			if (focusedCardId) {
				restoreFocusIfLost(getActiveFilterTab() || panelEls.closeBtn, null);
			}
			return;
		}

		if (preservedEditCard) {
			syncPreservedEditCardHeader(preservedEditCard, editingCommentData);
			var child = panelEls.body.firstChild;
			while (child) {
				var next = child.nextSibling;
				if (child !== preservedEditCard) {
					panelEls.body.removeChild(child);
				}
				child = next;
			}
			var seenEditCard = false;
			for (var idx = 0; idx < visibleComments.length; idx++) {
				var comment = visibleComments[idx];
				if (comment.id === state.editingId) {
					seenEditCard = true;
					continue;
				}
				var cardNode = buildCommentCard(comment, slides);
				if (!seenEditCard) {
					panelEls.body.insertBefore(cardNode, preservedEditCard);
				} else {
					panelEls.body.appendChild(cardNode);
				}
			}
		} else {
			clearChildren(panelEls.body);
			for (var idx2 = 0; idx2 < visibleComments.length; idx2++) {
				panelEls.body.appendChild(buildCommentCard(visibleComments[idx2], slides));
			}
		}

		panelEls.body.scrollTop = prevScrollTop;

		if (focusedCardId && focusedAction) {
			var fallbackActions = {
				resolve: ['resolve', 'reopen'],
				reopen: ['reopen', 'resolve'],
				'save-edit': ['edit', 'resolve', 'reopen'],
			}[focusedAction] || [focusedAction];
			restoreCardFocusIfLost(focusedCardId, fallbackActions, prevFocusedEl);
		}
	}

	// ---- Pin repositioning & animated transition / WAAPI tracking ----

	function getNow() {
		return window.performance && typeof window.performance.now === 'function'
			? window.performance.now()
			: Date.now();
	}

	function getMaxRemainingFiniteAnimationMs() {
		if (typeof document.getAnimations !== 'function') return 0;
		var maxRem = 0;
		try {
			var anims = document.getAnimations();
			for (var i = 0; i < anims.length; i++) {
				var a = anims[i];
				if (!a || a.playState !== 'running') continue;
				var effect = a.effect;
				if (effect && effect.target && !isOutsideHost(effect.target)) continue;
				var timing =
					effect && typeof effect.getTiming === 'function' ? effect.getTiming() : null;
				if (!timing) continue;
				if (timing.iterations === Infinity || timing.duration === Infinity) continue;
				if (
					typeof timing.duration === 'number' &&
					Number.isFinite(timing.duration) &&
					timing.duration > 0
				) {
					var iters =
						typeof timing.iterations === 'number' && Number.isFinite(timing.iterations)
							? timing.iterations
							: 1;
					var delay =
						typeof timing.delay === 'number' && Number.isFinite(timing.delay)
							? timing.delay
							: 0;
					var totalEnd = delay + timing.duration * iters;
					var cur =
						typeof a.currentTime === 'number' && Number.isFinite(a.currentTime)
							? a.currentTime
							: 0;
					var rem = Math.max(100, totalEnd - cur);
					if (rem > maxRem) maxRem = rem;
				}
			}
		} catch {
			return 0;
		}
		return Math.min(maxRem, MAX_TRACK_MS);
	}

	function hasAnyVisiblePin() {
		if (draftPinEl && !draftPinEl.hidden) return true;
		var found = false;
		pinButtons.forEach(function (btn) {
			if (!btn.hidden) found = true;
		});
		return found;
	}

	function scheduleReposition() {
		if (state.repositionRaf) return;
		state.repositionRaf = window.requestAnimationFrame(function () {
			state.repositionRaf = 0;
			renderPins();
		});
	}

	function startTrackingLoop(minDurationMs) {
		var now = getNow();
		var animRem = getMaxRemainingFiniteAnimationMs();
		var desired = Math.min(MAX_TRACK_MS, Math.max(minDurationMs, animRem > 0 ? animRem + 150 : 0));
		var ceiling = now + Math.min(MAX_TRACK_MS, Math.max(5000, desired + 250));
		if (ceiling > state.trackHardCap) {
			state.trackHardCap = ceiling;
		}
		var targetUntil = Math.min(state.trackHardCap, now + desired);
		if (targetUntil > state.trackUntil) {
			state.trackUntil = targetUntil;
		}
		if (state.trackRaf) return;

		var tick = function () {
			state.trackRaf = 0;
			renderPins();
			var t = getNow();
			var rem = getMaxRemainingFiniteAnimationMs();
			if (rem > 0) {
				var extCap = t + Math.min(MAX_TRACK_MS, rem + 250);
				if (extCap > state.trackHardCap) state.trackHardCap = extCap;
			}
			if (t < state.trackHardCap && (t < state.trackUntil || rem > 0)) {
				state.trackRaf = window.requestAnimationFrame(tick);
			}
		};
		state.trackRaf = window.requestAnimationFrame(tick);
	}

	function syncAnimationWatcher() {
		var shouldWatch =
			document.visibilityState === 'visible' &&
			typeof document.getAnimations === 'function' &&
			(state.comments.length > 0 || Boolean(state.composer));
		if (shouldWatch && !state.animWatchTimer) {
			state.animWatchTimer = window.setInterval(function () {
				if (document.visibilityState !== 'visible') return;
				if (!hasAnyVisiblePin() && state.comments.length === 0) return;
				var rem = getMaxRemainingFiniteAnimationMs();
				if (rem > 0) {
					startTrackingLoop(rem + 150);
				}
			}, ANIM_WATCH_INTERVAL_MS);
		} else if (!shouldWatch && state.animWatchTimer) {
			window.clearInterval(state.animWatchTimer);
			state.animWatchTimer = null;
		}
	}

	function isOutsideHost(target) {
		if (!target) return true;
		if (target === host) return false;
		if (typeof target.closest === 'function' && target.closest('#am-comments-root')) {
			return false;
		}
		return true;
	}

	function onMotionStart(ev) {
		if (!isOutsideHost(ev.target)) return;
		startTrackingLoop(600);
	}

	function onMotionEnd(ev) {
		if (!isOutsideHost(ev.target)) return;
		invalidatePageScroller();
		var rem = getMaxRemainingFiniteAnimationMs();
		if (rem > 0) {
			startTrackingLoop(rem + 120);
		}
	}

	function onResourceLoad(ev) {
		if (isOutsideHost(ev.target)) invalidatePageScroller();
	}

	function checkForStartedAnimations() {
		window.requestAnimationFrame(function () {
			var rem = getMaxRemainingFiniteAnimationMs();
			if (rem > 0) {
				startTrackingLoop(rem + 150);
			}
		});
	}

	var resizeObserver = null;
	var observedResizeNodes = new Set();

	function syncResizeObservers() {
		if (typeof window.ResizeObserver !== 'function') return;
		if (!resizeObserver) {
			resizeObserver = new window.ResizeObserver(function () {
				scheduleReposition();
			});
		}
		var nextSet = new Set();
		if (document.documentElement) nextSet.add(document.documentElement);
		if (document.body) nextSet.add(document.body);
		var slides = detectSlides();
		for (var i = 0; i < slides.length; i++) {
			nextSet.add(slides[i]);
		}
		observedResizeNodes.forEach(function (node) {
			if (!nextSet.has(node)) {
				try {
					resizeObserver.unobserve(node);
				} catch {
					// Ignore disconnected node errors.
				}
				observedResizeNodes.delete(node);
			}
		});
		nextSet.forEach(function (node) {
			if (!observedResizeNodes.has(node)) {
				try {
					resizeObserver.observe(node);
					observedResizeNodes.add(node);
				} catch {
					// Ignore unobservable node errors.
				}
			}
		});
	}

	// ---- Event containment & Escape handling ----

	function handleEscapeKey(ev) {
		if (ev.key !== 'Escape') return false;
		// Only intercept Escape when a comment UI surface or Comment mode is active.
		if (state.composer) {
			ev.preventDefault();
			ev.stopPropagation();
			state.composer = null;
			renderComposer();
			renderPins();
			blurBarFocus();
			return true;
		}
		if (state.nameEditorOpen) {
			ev.preventDefault();
			ev.stopPropagation();
			closeNameEditor(true);
			return true;
		}
		if (state.editingId) {
			ev.preventDefault();
			ev.stopPropagation();
			var cid = state.editingId;
			var prev = shadow.activeElement;
			discardFailedEditDraft(cid);
			state.editingId = null;
			state.editingOriginalBody = '';
			state.editingDraft = '';
			state.editingError = '';
			updatePanelData();
			restoreCardFocusIfLost(cid, ['edit', 'resolve', 'reopen'], prev);
			return true;
		}
		if (state.commentMode) {
			ev.preventDefault();
			ev.stopPropagation();
			setCommentMode(false);
			blurBarFocus();
			return true;
		}
		if (state.panelOpen) {
			ev.preventDefault();
			ev.stopPropagation();
			state.panelOpen = false;
			updateToolbarUi();
			updateBannerUi();
			syncPanelMount();
			focusNoScroll(toolbarCommentsBtn);
			return true;
		}
		// Idle Browse mode: never hijack Escape.
		return false;
	}

	// Editable fields block all keys from reaching the deck; buttons block only Space and Enter
	// so deck navigation keys (ArrowRight, ArrowLeft, PageUp/Down, Home/End) continue working!
	['keydown', 'keypress', 'keyup'].forEach(function (eventName) {
		shadow.addEventListener(eventName, function (ev) {
			if (eventName === 'keydown' && ev.key === 'Escape') {
				handleEscapeKey(ev);
				return;
			}
			if (isEditableControl(ev.target)) {
				ev.stopPropagation();
				return;
			}
			if (isInteractiveControl(ev.target)) {
				if (ev.key === ' ' || ev.key === 'Spacebar' || ev.key === 'Enter') {
					ev.stopPropagation();
				}
			}
		});
	});

	// Stop pointer, mouse, touch, click, dblclick, contextmenu, and wheel events inside the bar from reaching the deck.
	[
		'click',
		'dblclick',
		'contextmenu',
		'pointerdown',
		'pointermove',
		'pointerup',
		'mousedown',
		'mouseup',
		'touchstart',
		'touchmove',
		'touchend',
		'touchcancel',
		'wheel',
	].forEach(function (eventName) {
		shadow.addEventListener(eventName, function (ev) {
			ev.stopPropagation();
		});
	});

	document.addEventListener('keydown', function (ev) {
		if (ev.key === 'Escape') {
			handleEscapeKey(ev);
		} else if (!isEventInsideHost(ev)) {
			checkForStartedAnimations();
		}
	});

	function isEventInsideHost(ev) {
		var path = typeof ev.composedPath === 'function' ? ev.composedPath() : [];
		return path.indexOf(host) !== -1 || ev.target === host;
	}

	['pointerdown', 'mousedown', 'touchstart', 'keydown'].forEach(function (eventName) {
		document.addEventListener(eventName, function (ev) {
			if (!isEventInsideHost(ev)) {
				state.userInteractionSeq += 1;
				return;
			}
			var target = typeof ev.composedPath === 'function' ? ev.composedPath()[0] : ev.target;
			var control = target && typeof target.closest === 'function' && target.closest('button, input, textarea, select, a, [contenteditable], [tabindex]');
			if (!control) return;
			state.userInteractionSeq += 1;
			if (state.resolveFocus && state.resolveFocus.trigger === control) {
				state.resolveFocus.seq = state.userInteractionSeq;
			}
			if (state.deleteFocus && state.deleteFocus.trigger === control) {
				state.deleteFocus.seq = state.userInteractionSeq;
			}
		}, true);
	});

	// In Comment mode, always stop propagation on pointer/mouse events for deck targets so
	// pointerdown/pointerup-to-advance decks do not advance, while avoiding preventDefault()
	// on touch pointers so touch scrolling remains smooth.
	['pointerdown', 'pointerup', 'mousedown', 'mouseup'].forEach(function (eventName) {
		document.addEventListener(
			eventName,
			function (ev) {
				if (!state.commentMode) return;
				if (isEventInsideHost(ev)) return;
				ev.stopPropagation();
				if (ev.pointerType !== 'touch') {
					ev.preventDefault();
				}
			},
			true
		);
	});

	// Passive touchstart: stopPropagation() (NO preventDefault) blocks touchstart-to-advance decks
	// while keeping native touch scrolling completely smooth with zero passive-listener warnings.
	document.addEventListener(
		'touchstart',
		function (ev) {
			if (!state.commentMode || isEventInsideHost(ev)) {
				state.touchGesture = null;
				return;
			}
			ev.stopPropagation();
			if (!ev.touches || ev.touches.length !== 1) {
				state.touchGesture = null;
				return;
			}
			var t = ev.touches[0];
			state.touchGesture = {
				x: t.clientX,
				y: t.clientY,
				target: ev.target,
				moved: false,
			};
		},
		{ capture: true, passive: true }
	);

	document.addEventListener(
		'touchmove',
		function (ev) {
			if (!state.commentMode || isEventInsideHost(ev)) return;
			ev.stopPropagation();
			var g = state.touchGesture;
			if (!g) return;
			if (!ev.touches || ev.touches.length !== 1) {
				state.touchGesture = null;
				return;
			}
			var t = ev.touches[0];
			if (Math.hypot(t.clientX - g.x, t.clientY - g.y) >= TAP_MOVE_THRESHOLD_PX) {
				g.moved = true;
			}
		},
		{ capture: true, passive: true }
	);

	document.addEventListener(
		'touchcancel',
		function (ev) {
			if (state.commentMode && !isEventInsideHost(ev)) ev.stopPropagation();
			state.touchGesture = null;
		},
		{ capture: true, passive: true }
	);

	document.addEventListener(
		'touchend',
		function (ev) {
			if (!state.commentMode || isEventInsideHost(ev)) {
				state.touchGesture = null;
				return;
			}
			ev.stopPropagation();
			var g = state.touchGesture;
			state.touchGesture = null;
			if (!g || g.moved || (ev.touches && ev.touches.length > 0)) {
				return;
			}
			var touch = ev.changedTouches && ev.changedTouches[0];
			if (!touch) return;
			if (Math.hypot(touch.clientX - g.x, touch.clientY - g.y) >= TAP_MOVE_THRESHOLD_PX) {
				return;
			}
			ev.preventDefault();
			if (state.composer) return;
			state.lastTouchOpenAt = Date.now();
			openComposerAtCoords(touch.clientX, touch.clientY, g.target || ev.target);
		},
		true
	);

	document.addEventListener(
		'click',
		function (ev) {
			if (!state.commentMode) {
				if (!isEventInsideHost(ev)) {
					checkForStartedAnimations();
				}
				return;
			}
			if (isEventInsideHost(ev)) return;
			ev.preventDefault();
			ev.stopPropagation();
			if (state.composer) return;
			if (Date.now() - state.lastTouchOpenAt < 400) return;
			openComposerAtCoords(ev.clientX, ev.clientY, ev.target);
		},
		true
	);

	// ---- Multi-tab storage sync ----

	window.addEventListener('storage', function (ev) {
		if (!ev) return;
		if (ev.key === OWN_STORAGE_KEY) {
			var latestStored = parseOwnIdsJson(storageGet('local', OWN_STORAGE_KEY));
			var merged = new Set(state.ownIds);
			latestStored.forEach(function (id) {
				merged.add(id);
			});
			state.ownIds = merged;
			if (state.panelOpen) {
				updatePanelData();
			}
		} else if (ev.key === NAME_STORAGE_KEY) {
			var nextName = ev.newValue ? String(ev.newValue).trim().slice(0, MAX_NAME_LEN) : '';
			state.reviewerName = nextName;
			updateToolbarUi();
			updateComposerAuthorLabel();
		}
	});

	// ---- Polling & layout observers ----

	function startPolling() {
		if (state.pollTimer || state.authExpired) return;
		if (document.visibilityState !== 'visible') return;
		state.pollTimer = window.setInterval(function () {
			if (document.visibilityState === 'visible' && !state.authExpired) {
				void fetchComments({ silent: true });
			}
		}, POLL_INTERVAL_MS);
	}

	function stopPolling() {
		if (state.pollTimer) {
			window.clearInterval(state.pollTimer);
			state.pollTimer = null;
		}
	}

	document.addEventListener('visibilitychange', function () {
		if (document.visibilityState === 'visible') {
			void fetchComments({ silent: true });
			startPolling();
			syncAnimationWatcher();
			scheduleReposition();
		} else {
			stopPolling();
			syncAnimationWatcher();
		}
	});

	window.addEventListener('focus', function () {
		if (document.visibilityState === 'visible') {
			void fetchComments({ silent: true });
		}
	});

	window.addEventListener('scroll', scheduleReposition, { passive: true, capture: true });
	document.addEventListener('scroll', scheduleReposition, { passive: true, capture: true });
	window.addEventListener('resize', invalidatePageScroller, { passive: true });
	document.addEventListener('transitionrun', onMotionStart, true);
	document.addEventListener('transitionstart', onMotionStart, true);
	document.addEventListener('animationstart', onMotionStart, true);
	document.addEventListener('transitionend', onMotionEnd, true);
	document.addEventListener('transitioncancel', onMotionEnd, true);
	document.addEventListener('animationend', onMotionEnd, true);
	document.addEventListener('animationcancel', onMotionEnd, true);
	document.addEventListener('load', onResourceLoad, true);
	document.addEventListener('toggle', onResourceLoad, true);

	if (document.fonts && document.fonts.ready && typeof document.fonts.ready.then === 'function') {
		document.fonts.ready.then(invalidatePageScroller, function () {});
	}

	if (typeof window.MutationObserver === 'function') {
		var mutationObserver = new window.MutationObserver(function (records) {
			var sawChildList = false;
			var sawRelevant = false;
			for (var i = 0; i < records.length; i++) {
				var target = records[i].target;
				if (!isOutsideHost(target)) continue;
				sawRelevant = true;
				if (records[i].type === 'childList') {
					sawChildList = true;
				}
			}
			if (!sawRelevant) return;
			if (sawChildList) syncResizeObservers();
			invalidatePageScroller();
			var nextSnap = computeSlideSnapshot(detectSlides());
			var slidesChanged = nextSnap !== state.lastSlideSnapshot;
			var rem = getMaxRemainingFiniteAnimationMs();
			if (slidesChanged || rem > 0) {
				startTrackingLoop(Math.max(600, rem));
			}
		});
		mutationObserver.observe(document.documentElement, {
			attributes: true,
			attributeFilter: ['class', 'style', 'hidden', 'open', 'aria-hidden', 'data-active', 'data-slide'],
			childList: true,
			subtree: true,
		});
	}

	// ---- Boot ----

	function boot() {
		loadLocalState();
		updateFullscreenVisibility();
		updateToolbarUi();
		renderModeHint();
		renderPins();
		syncResizeObservers();
		syncAnimationWatcher();
		void fetchComments();
		startPolling();
	}

	if (document.readyState === 'loading') {
		document.addEventListener('DOMContentLoaded', boot, { once: true });
	} else {
		boot();
	}
})();
