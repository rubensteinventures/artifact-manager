import {
	escapeHtml,
	loadBrandingConfig,
	renderAccessDeniedHtml,
	renderExpiredHtml,
} from './branding.ts';
import {
	buildCommentAuthSetCookieHeader,
	createCommentAuthToken,
	verifyCommentAuthCookieHeader,
} from './comment-auth-cookie.ts';
import { isSchemaMissingError, readCommentsEnabled } from './comments.ts';
import { isPresentationExpired } from './presentation-expiration.ts';
import {
	parseBasicAuth,
	timingSafeEqualStrings,
	verifyPresentationPassword,
} from './presentation-password.ts';

export const SLUG_PATTERN = /^[a-zA-Z0-9_-]+$/;

const UTF8_ENCODER = new TextEncoder();
const ALLOWED_HTML_CHARSETS = new Set(['utf-8', 'utf8', 'us-ascii', 'ascii']);

export type PresentationAccessResult =
	| { status: 'ok'; isProtected: boolean; authMethod: 'public' | 'basic' | 'cookie' }
	| { status: 'unauthorized' }
	| { status: 'expired' }
	| { status: 'db_error' };

export type AuthorizePresentationAccessOptions = {
	allowCommentAuthCookie?: boolean;
	nowMs?: number;
};

type InternalPresentationAccessResult =
	| {
			status: 'ok';
			isProtected: boolean;
			authMethod: 'public' | 'basic' | 'cookie';
			hasExpiration: boolean;
			username?: string;
			passwordHash?: string;
	  }
	| { status: 'unauthorized' }
	| { status: 'expired' }
	| { status: 'db_error' };

export function inferContentType(path: string): string {
	const ext = path.split('.').pop()?.toLowerCase() ?? '';
	const types: Record<string, string> = {
		html: 'text/html',
		htm: 'text/html',
		css: 'text/css',
		js: 'application/javascript',
		mjs: 'application/javascript',
		json: 'application/json',
		png: 'image/png',
		jpg: 'image/jpeg',
		jpeg: 'image/jpeg',
		gif: 'image/gif',
		svg: 'image/svg+xml',
		webp: 'image/webp',
		ico: 'image/x-icon',
		woff: 'font/woff',
		woff2: 'font/woff2',
		ttf: 'font/ttf',
		pdf: 'application/pdf',
	};
	return types[ext] ?? 'application/octet-stream';
}

export function isSafeContentPath(pathname: string, slug: string): boolean {
	if (!SLUG_PATTERN.test(slug)) {
		return false;
	}
	try {
		const decoded = decodeURIComponent(pathname);
		if (decoded.includes('\0') || decoded.includes('\\') || decoded.includes('..')) {
			return false;
		}
		const segments = decoded.split('/').filter(Boolean);
		if (segments[0] !== 'content' || segments[1] !== slug) {
			return false;
		}
		return segments.every((seg) => seg !== '.' && seg !== '..');
	} catch {
		return false;
	}
}

export function applyViewerSecurityHeaders(response: Response): Response {
	const headers = new Headers(response.headers);
	if (!headers.has('X-Content-Type-Options')) {
		headers.set('X-Content-Type-Options', 'nosniff');
	}
	if (!headers.has('X-Frame-Options')) {
		headers.set('X-Frame-Options', 'SAMEORIGIN');
	}
	if (!headers.has('Referrer-Policy')) {
		headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
	}
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

function unauthorizedResponse(accessDeniedHtml: string, slug: string): Response {
	return new Response(accessDeniedHtml, {
		status: 401,
		headers: {
			'WWW-Authenticate': `Basic realm="Presentation: ${slug}"`,
			'Content-Type': 'text/html; charset=utf-8',
		},
	});
}

function expiredResponse(expiredHtml: string): Response {
	return new Response(expiredHtml, {
		status: 410,
		headers: {
			'Content-Type': 'text/html; charset=utf-8',
			'Cache-Control': 'no-store',
		},
	});
}

function isCompatibleHtmlContentType(contentTypeHeader: string | null): boolean {
	if (!contentTypeHeader) {
		return false;
	}
	const parts = contentTypeHeader.split(';');
	const mediaType = parts[0]?.trim().toLowerCase() ?? '';
	if (mediaType !== 'text/html') {
		return false;
	}
	for (let i = 1; i < parts.length; i++) {
		const param = parts[i].trim();
		if (!param) continue;
		const eqIdx = param.indexOf('=');
		if (eqIdx <= 0) continue;
		const name = param.slice(0, eqIdx).trim().toLowerCase();
		if (name !== 'charset') continue;
		let value = param.slice(eqIdx + 1).trim();
		if (
			(value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
			(value.startsWith("'") && value.endsWith("'") && value.length >= 2)
		) {
			value = value.slice(1, -1).trim();
		}
		if (!ALLOWED_HTML_CHARSETS.has(value.toLowerCase())) {
			return false;
		}
	}
	return true;
}

export function isEligibleForCommentBarAppend(
	request: Request,
	responseStatus: number,
	headers: Headers,
	httpMetadata?: { contentDisposition?: string; contentEncoding?: string } | null
): boolean {
	if (request.method.toUpperCase() !== 'GET') {
		return false;
	}

	const secFetchDest = request.headers.get('Sec-Fetch-Dest')?.trim().toLowerCase() ?? '';
	if (secFetchDest && secFetchDest !== 'document') {
		return false;
	}

	if (responseStatus !== 200) {
		return false;
	}

	const disposition =
		httpMetadata?.contentDisposition ?? headers.get('Content-Disposition') ?? '';
	if (disposition.toLowerCase().includes('attachment')) {
		return false;
	}

	const encoding = (
		httpMetadata?.contentEncoding ??
		headers.get('Content-Encoding') ??
		''
	)
		.trim()
		.toLowerCase();
	if (encoding && encoding !== 'identity') {
		return false;
	}

	return isCompatibleHtmlContentType(headers.get('Content-Type'));
}

function appendBytesToBody(
	body: ReadableStream<Uint8Array> | BodyInit | null | undefined,
	trailerBytes: Uint8Array
): ReadableStream<Uint8Array> | Uint8Array {
	if (body === null || body === undefined) {
		return trailerBytes;
	}

	const sourceStream = body instanceof ReadableStream ? body : new Response(body).body;
	if (!sourceStream) {
		return trailerBytes;
	}

	const transform = new TransformStream<Uint8Array, Uint8Array>({
		transform(chunk, controller) {
			controller.enqueue(chunk);
		},
		flush(controller) {
			controller.enqueue(trailerBytes);
		},
	});

	return sourceStream.pipeThrough(transform);
}

async function authorizePresentationAccessInternal(
	request: Request,
	db: Pick<D1Database, 'prepare'>,
	slug: string,
	options?: AuthorizePresentationAccessOptions
): Promise<InternalPresentationAccessResult> {
	let presentation: {
		username: string | null;
		password: string | null;
		expires_at?: string | null;
	} | null = null;
	try {
		presentation = await db
			.prepare('SELECT username, password, expires_at FROM presentations WHERE slug = ?')
			.bind(slug)
			.first<{
				username: string | null;
				password: string | null;
				expires_at?: string | null;
			}>();
	} catch (err) {
		if (isSchemaMissingError(err)) {
			try {
				presentation = await db
					.prepare('SELECT username, password FROM presentations WHERE slug = ?')
					.bind(slug)
					.first<{ username: string | null; password: string | null }>();
			} catch {
				return { status: 'db_error' };
			}
		} else {
			return { status: 'db_error' };
		}
	}

	if (!presentation) {
		return { status: 'unauthorized' };
	}

	const hasUsername =
		typeof presentation.username === 'string' && presentation.username.trim().length > 0;
	const hasPassword =
		typeof presentation.password === 'string' && presentation.password.length > 0;
	const nowDate = options?.nowMs !== undefined ? new Date(options.nowMs) : new Date();
	const hasExpiration =
		typeof presentation.expires_at === 'string' && presentation.expires_at.trim().length > 0;

	if (hasUsername || hasPassword) {
		if (!hasUsername || !hasPassword || !presentation.username || !presentation.password) {
			return { status: 'unauthorized' };
		}

		const rawAuthHeader = request.headers.get('Authorization');
		if (rawAuthHeader !== null) {
			// When Authorization is present, validate Basic Auth strictly; never fall back to cookie.
			const parsedAuth = parseBasicAuth(rawAuthHeader);
			if (!parsedAuth) {
				return { status: 'unauthorized' };
			}

			const [isUsernameValid, isPasswordValid] = await Promise.all([
				timingSafeEqualStrings(parsedAuth.username, presentation.username),
				verifyPresentationPassword(parsedAuth.password, presentation.password),
			]);

			if (!isUsernameValid || !isPasswordValid) {
				return { status: 'unauthorized' };
			}

			if (isPresentationExpired(presentation.expires_at, nowDate)) {
				return { status: 'expired' };
			}

			return {
				status: 'ok',
				isProtected: true,
				authMethod: 'basic',
				hasExpiration,
				username: presentation.username,
				passwordHash: presentation.password,
			};
		}

		if (options?.allowCommentAuthCookie) {
			const cookieOk = await verifyCommentAuthCookieHeader(
				request.headers.get('Cookie'),
				slug,
				presentation.username,
				presentation.password,
				options.nowMs
			);
			if (cookieOk) {
				if (isPresentationExpired(presentation.expires_at, nowDate)) {
					return { status: 'expired' };
				}
				return {
					status: 'ok',
					isProtected: true,
					authMethod: 'cookie',
					hasExpiration,
				};
			}
		}

		return { status: 'unauthorized' };
	}

	if (isPresentationExpired(presentation.expires_at, nowDate)) {
		return { status: 'expired' };
	}

	return { status: 'ok', isProtected: false, authMethod: 'public', hasExpiration };
}

/**
 * Shared presentation access check used by both deck file delivery and the comments API.
 * Checks credentials and artifact expiration (falling back cleanly if `expires_at` is absent on
 * an unmigrated DB) without querying comments columns, so an unmigrated comments schema or
 * comments error can never weaken password or expiration enforcement.
 */
export async function authorizePresentationAccess(
	request: Request,
	db: Pick<D1Database, 'prepare'>,
	slug: string,
	options?: AuthorizePresentationAccessOptions
): Promise<PresentationAccessResult> {
	const result = await authorizePresentationAccessInternal(request, db, slug, options);
	if (result.status !== 'ok') {
		return result;
	}
	return {
		status: 'ok',
		isProtected: result.isProtected,
		authMethod: result.authMethod,
	};
}

export async function handleContentRequest(
	request: Request,
	env: { DB: D1Database; BUCKET: R2Bucket } & Record<string, unknown>,
	options?: { nowMs?: number }
): Promise<Response> {
	const url = new URL(request.url);
	const contentMatch = url.pathname.match(/^\/content\/([^/]+)/);
	const slug = contentMatch ? contentMatch[1] : null;

	if (!slug || !isSafeContentPath(url.pathname, slug)) {
		return new Response('Invalid path', { status: 400 });
	}

	// Redirect slashless `/content/{slug}` to `/content/{slug}/` BEFORE Basic Auth
	// so browsers scope saved credentials cleanly under `/content/{slug}/`.
	if (url.pathname === `/content/${slug}`) {
		return new Response(null, {
			status: 302,
			headers: {
				Location: `/content/${slug}/${url.search}`,
			},
		});
	}

	// Defense-in-depth: never serve the reserved `__comments` prefix from R2.
	const decodedSegments = decodeURIComponent(url.pathname).split('/').filter(Boolean);
	if (decodedSegments[2] === '__comments') {
		return new Response('Not Found', { status: 404 });
	}

	// Deck files never accept the comment-auth fallback cookie (Basic Auth only).
	const access = await authorizePresentationAccessInternal(request, env.DB, slug, {
		nowMs: options?.nowMs,
	});
	if (access.status === 'db_error') {
		return new Response('Service Unavailable', { status: 503 });
	}
	if (access.status === 'unauthorized') {
		const branding = await loadBrandingConfig(env, url);
		const accessDeniedHtml = renderAccessDeniedHtml(branding);
		return unauthorizedResponse(accessDeniedHtml, slug);
	}
	if (access.status === 'expired') {
		const branding = await loadBrandingConfig(env, url);
		return expiredResponse(renderExpiredHtml(branding));
	}

	const isSlugRoot = /^\/content\/[^/]+\/?$/.test(url.pathname);
	const r2Key = isSlugRoot ? `content/${slug}/index.html` : url.pathname.slice(1);
	if (
		!r2Key ||
		r2Key.includes('..') ||
		r2Key.startsWith('/') ||
		!r2Key.startsWith(`content/${slug}/`)
	) {
		return new Response('Invalid key', { status: 400 });
	}

	const object = await env.BUCKET.get(r2Key);
	if (!object) {
		return new Response('Not Found', { status: 404 });
	}

	const headers = new Headers();
	if (object.httpMetadata?.contentType) {
		headers.set('Content-Type', object.httpMetadata.contentType);
	} else {
		headers.set('Content-Type', inferContentType(r2Key));
	}
	if (access.hasExpiration) {
		headers.set('Cache-Control', 'private, no-store');
	} else if (object.httpMetadata?.cacheControl) {
		headers.set('Cache-Control', object.httpMetadata.cacheControl);
	}
	const isHeadHtml =
		request.method.toUpperCase() === 'HEAD' &&
		isCompatibleHtmlContentType(headers.get('Content-Type'));
	if (
		!isHeadHtml &&
		typeof object.size === 'number' &&
		Number.isFinite(object.size) &&
		object.size >= 0
	) {
		headers.set('Content-Length', String(object.size));
	}
	if (object.httpEtag) {
		headers.set('ETag', object.httpEtag);
	} else if (object.etag) {
		headers.set('ETag', `"${object.etag.replace(/^"|"$/g, '')}"`);
	}

	if (isEligibleForCommentBarAppend(request, 200, headers, object.httpMetadata)) {
		const commentsEnabled = await readCommentsEnabled(env.DB, slug);
		if (commentsEnabled.status === 'enabled') {
			const pagePath = r2Key.slice(`content/${slug}/`.length);
			const fileEtag = headers.get('ETag') ?? '';
			const scriptSrc = `${url.origin}/comments-bar.js`;
			const snippet = `\n<script defer charset="utf-8" src="${escapeHtml(scriptSrc)}" data-am-comments-slug="${escapeHtml(slug)}" data-am-comments-page="${escapeHtml(pagePath)}" data-am-comments-etag="${escapeHtml(fileEtag)}"></script>\n`;
			const bodyWithScript = appendBytesToBody(
				object.body as ReadableStream<Uint8Array> | BodyInit | null | undefined,
				UTF8_ENCODER.encode(snippet)
			);

			headers.delete('ETag');
			headers.delete('Content-Length');
			headers.set('Cache-Control', 'private, no-store');

			if (
				access.isProtected &&
				access.authMethod === 'basic' &&
				access.username &&
				access.passwordHash
			) {
				const token = await createCommentAuthToken(
					slug,
					access.username,
					access.passwordHash,
					options?.nowMs
				);
				headers.append(
					'Set-Cookie',
					buildCommentAuthSetCookieHeader(slug, token, url.protocol === 'https:')
				);
			}

			return new Response(bodyWithScript as BodyInit, { status: 200, headers });
		}
	}

	return new Response(object.body, { status: 200, headers });
}
