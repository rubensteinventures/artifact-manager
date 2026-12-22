import { authorizePresentationAccess, SLUG_PATTERN } from './content-viewer.ts';
import {
	COMMENTS_MAX_REQUEST_BYTES,
	createCommentAtomic,
	deleteOwnComment,
	editCommentBody,
	hashReviewerKey,
	listCommentsForDeck,
	normalizeCommentUuid,
	normalizeReviewerKey,
	readCommentsEnabled,
	setCommentResolution,
	validateCreateCommentPayload,
	validatePatchCommentPayload,
} from './comments.ts';
import { RESERVED_COMMENTS_SEGMENT } from './r2-path.ts';

export type CommentsEnv = {
	DB: Pick<D1Database, 'prepare' | 'batch'>;
};

export type ParsedCommentsRoute =
	| { isCommentsPath: false }
	| { isCommentsPath: true; valid: true; slug: string; commentId: string | null }
	| { isCommentsPath: true; valid: false; reason: 'bad_slug' | 'bad_id' | 'not_found' };

function safeDecodeSegment(raw: string): string | null {
	try {
		return decodeURIComponent(raw);
	} catch {
		return null;
	}
}

/**
 * Determines whether a `/content/...` pathname targets the reserved `__comments` API namespace.
 * Note: Astro rejects malformed percent-encoding (such as `%ZZ`) before middleware runs.
 * This parser still claims the `/content/{slug}/__comments` namespace defensively before
 * decoding trailing segments so direct/non-Astro callers and structurally invalid paths
 * still receive JSON errors with `Cache-Control: private, no-store` and NEVER fall through to R2.
 */
export function parseCommentsRoute(pathname: string): ParsedCommentsRoute {
	if (pathname.includes('\0') || pathname.includes('\\')) {
		return { isCommentsPath: false };
	}

	const rawParts = pathname.split('/').filter((seg) => seg.length > 0);
	if (rawParts.length < 3 || rawParts[0] !== 'content') {
		return { isCommentsPath: false };
	}

	const decodedSlug = safeDecodeSegment(rawParts[1]);
	const decodedThird = safeDecodeSegment(rawParts[2]);
	if (
		rawParts[1] === '.' ||
		rawParts[1] === '..' ||
		(decodedSlug !== null && (decodedSlug.includes('..') || decodedSlug.includes('/') || decodedSlug.includes('\\') || decodedSlug.includes('\0')))
	) {
		return { isCommentsPath: false };
	}

	const targetsCommentsSegment =
		rawParts[2] === RESERVED_COMMENTS_SEGMENT || decodedThird === RESERVED_COMMENTS_SEGMENT;
	if (!targetsCommentsSegment) {
		return { isCommentsPath: false };
	}

	if (decodedSlug === null || decodedSlug !== rawParts[1] || !SLUG_PATTERN.test(decodedSlug)) {
		return { isCommentsPath: true, valid: false, reason: 'bad_slug' };
	}

	// Reject percent-encoded `__comments`, trailing slash, or deeper paths without falling through to R2.
	if (rawParts[2] !== RESERVED_COMMENTS_SEGMENT || pathname.endsWith('/') || rawParts.length > 4) {
		return { isCommentsPath: true, valid: false, reason: 'not_found' };
	}

	if (rawParts.length === 3) {
		return { isCommentsPath: true, valid: true, slug: decodedSlug, commentId: null };
	}

	const decodedId = safeDecodeSegment(rawParts[3]);
	if (
		decodedId === null ||
		decodedId.includes('\0') ||
		decodedId.includes('\\') ||
		decodedId.includes('/') ||
		decodedId === '.' ||
		decodedId === '..'
	) {
		return { isCommentsPath: true, valid: false, reason: 'bad_id' };
	}

	return { isCommentsPath: true, valid: true, slug: decodedSlug, commentId: decodedId };
}

function commentJson(
	data: unknown,
	status: number,
	extraHeaders?: Record<string, string>
): Response {
	const headers = new Headers({
		'Content-Type': 'application/json; charset=utf-8',
		'Cache-Control': 'private, no-store',
	});
	if (extraHeaders) {
		for (const [key, value] of Object.entries(extraHeaders)) {
			headers.set(key, value);
		}
	}
	return new Response(JSON.stringify(data), { status, headers });
}

/**
 * Strict same-origin gate for comment mutations (`POST`, `PATCH`, `DELETE`):
 * - If `Origin` is present, it must strictly match `requestUrl.origin`.
 * - If `Sec-Fetch-Site` is present, it must equal `same-origin`.
 * - If `Sec-Fetch-Site` is absent, `Origin` must be present and match `requestUrl.origin`.
 */
export function isAllowedCommentWriteOrigin(request: Request, requestUrl: URL): boolean {
	const secFetchSite = request.headers.get('Sec-Fetch-Site')?.trim() ?? '';
	const origin = request.headers.get('Origin')?.trim() ?? '';

	if (origin && origin !== requestUrl.origin) {
		return false;
	}

	if (secFetchSite) {
		return secFetchSite === 'same-origin';
	}

	return origin === requestUrl.origin;
}

function hasJsonContentType(request: Request): boolean {
	const ct = request.headers.get('Content-Type');
	if (!ct) return false;
	const mediaType = ct.split(';')[0]?.trim().toLowerCase();
	return mediaType === 'application/json';
}

type ReadCommentJsonResult = { ok: true; value: unknown } | { ok: false; response: Response };

async function readCommentJsonBody(
	request: Request,
	maxBytes: number = COMMENTS_MAX_REQUEST_BYTES
): Promise<ReadCommentJsonResult> {
	const contentLength = request.headers.get('Content-Length');
	if (contentLength !== null) {
		const trimmed = contentLength.trim();
		if (/^\d+$/.test(trimmed) && Number(trimmed) > maxBytes) {
			return {
				ok: false,
				response: commentJson({ error: `Request body exceeds ${maxBytes} bytes.` }, 413),
			};
		}
	}

	if (!request.body) {
		return {
			ok: false,
			response: commentJson({ error: 'Invalid JSON request body.' }, 400),
		};
	}

	const reader = request.body.getReader();
	const decoder = new TextDecoder();
	let text = '';
	let totalBytes = 0;

	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			totalBytes += value.byteLength;
			if (totalBytes > maxBytes) {
				void reader.cancel().catch(() => {});
				return {
					ok: false,
					response: commentJson({ error: `Request body exceeds ${maxBytes} bytes.` }, 413),
				};
			}
			text += decoder.decode(value, { stream: true });
		}
		text += decoder.decode();
	} catch {
		return {
			ok: false,
			response: commentJson({ error: 'Invalid JSON request body.' }, 400),
		};
	} finally {
		reader.releaseLock();
	}

	try {
		return { ok: true, value: JSON.parse(text) };
	} catch {
		return {
			ok: false,
			response: commentJson({ error: 'Invalid JSON request body.' }, 400),
		};
	}
}

async function handleCommentsRequestInner(
	request: Request,
	env: CommentsEnv,
	options?: { nowMs?: number; route?: ParsedCommentsRoute }
): Promise<Response> {
	const url = new URL(request.url);
	const route = options?.route ?? parseCommentsRoute(url.pathname);

	if (!route.isCommentsPath) {
		return commentJson({ error: 'Not Found.' }, 404);
	}
	if (!route.valid) {
		if (route.reason === 'bad_slug') {
			return commentJson({ error: 'Invalid presentation slug.' }, 400);
		}
		if (route.reason === 'bad_id') {
			return commentJson({ error: 'Invalid comment ID.' }, 400);
		}
		return commentJson({ error: 'Not Found.' }, 404);
	}

	const { slug, commentId } = route;
	const method = request.method.toUpperCase();

	if (commentId === null) {
		if (method !== 'GET' && method !== 'POST') {
			return commentJson({ error: 'Method Not Allowed.' }, 405, { Allow: 'GET, POST' });
		}
	} else {
		if (method !== 'PATCH' && method !== 'DELETE') {
			return commentJson({ error: 'Method Not Allowed.' }, 405, { Allow: 'PATCH, DELETE' });
		}
	}

	const nowMs = options?.nowMs ?? Date.now();

	// Shared presentation access + expiration check — NEVER returns WWW-Authenticate so background
	// refreshes do not trigger browser Basic Auth dialogs. Allows the scoped HMAC
	// fallback cookie (when Authorization is absent) so nested protected pages work.
	const access = await authorizePresentationAccess(request, env.DB, slug, {
		allowCommentAuthCookie: true,
		nowMs,
	});
	if (access.status === 'db_error') {
		console.error('Comments access check failed due to D1 error:', slug);
		return commentJson({ error: 'Service Unavailable.' }, 503);
	}
	if (access.status === 'unauthorized') {
		return commentJson({ error: 'Authentication required.' }, 401);
	}
	if (access.status === 'expired') {
		return commentJson({ error: 'This presentation has expired.' }, 410);
	}

	if (method === 'GET') {
		const enabled = await readCommentsEnabled(env.DB, slug);
		if (enabled.status === 'db_error') {
			console.error('Comments enabled check (GET) failed due to D1 error:', slug);
			return commentJson({ error: 'Service Unavailable.' }, 503);
		}
		if (enabled.status !== 'enabled') {
			return commentJson({ error: 'Comments are not enabled for this presentation.' }, 404);
		}

		const comments = await listCommentsForDeck(env.DB, slug);
		return commentJson({ comments }, 200);
	}

	// Write security gate for POST, PATCH, DELETE
	if (!isAllowedCommentWriteOrigin(request, url)) {
		return commentJson({ error: 'Forbidden: cross-origin write blocked.' }, 403);
	}

	if (method === 'POST') {
		if (!hasJsonContentType(request)) {
			return commentJson({ error: 'Content-Type must be application/json.' }, 415);
		}

		const reviewerKey = normalizeReviewerKey(request.headers.get('X-Reviewer-Key'));
		if (!reviewerKey) {
			return commentJson({ error: 'Missing or invalid X-Reviewer-Key header.' }, 400);
		}

		const bodyResult = await readCommentJsonBody(request);
		if (!bodyResult.ok) return bodyResult.response;

		const validated = validateCreateCommentPayload(bodyResult.value);
		if (!validated.ok) {
			return commentJson({ error: validated.error }, 400);
		}

		const authorKeyHash = await hashReviewerKey(reviewerKey);
		const result = await createCommentAtomic(
			env.DB,
			slug,
			validated.value,
			authorKeyHash,
			nowMs
		);

		switch (result.status) {
			case 'created':
				return commentJson({ comment: result.comment }, 201);
			case 'duplicate_own':
				return commentJson({ comment: result.comment }, 200);
			case 'not_found':
				return commentJson({ error: 'Presentation not found.' }, 404);
			case 'disabled':
				return commentJson({ error: 'Comments are disabled for this presentation.' }, 403);
			case 'id_conflict':
				return commentJson(
					{ error: 'A comment with this ID already exists.', code: 'id_conflict' },
					409
				);
			case 'deck_full':
				return commentJson(
					{
						error: 'This presentation has reached the maximum of 500 comments.',
						code: 'deck_full',
					},
					409
				);
			case 'rate_limited':
				return commentJson(
					{ error: 'Too many comments posted recently. Please wait a minute.' },
					429,
					{ 'Retry-After': '60' }
				);
			case 'error':
				console.error('Comment insert failed:', result.detail);
				return commentJson({ error: 'Could not save comment.' }, 500);
		}
	}

	// PATCH or DELETE on `/content/{slug}/__comments/{id}`
	const enabled = await readCommentsEnabled(env.DB, slug);
	if (enabled.status === 'db_error') {
		console.error('Comments enabled check (mutation) failed due to D1 error:', slug);
		return commentJson({ error: 'Service Unavailable.' }, 503);
	}
	if (enabled.status === 'not_found') {
		return commentJson({ error: 'Presentation not found.' }, 404);
	}
	if (enabled.status !== 'enabled') {
		return commentJson({ error: 'Comments are disabled for this presentation.' }, 403);
	}

	const normalizedId = normalizeCommentUuid(commentId);
	if (!normalizedId) {
		return commentJson({ error: 'Invalid comment ID.' }, 400);
	}

	if (method === 'PATCH') {
		if (!hasJsonContentType(request)) {
			return commentJson({ error: 'Content-Type must be application/json.' }, 415);
		}

		const bodyResult = await readCommentJsonBody(request);
		if (!bodyResult.ok) return bodyResult.response;

		const validated = validatePatchCommentPayload(bodyResult.value);
		if (!validated.ok) {
			return commentJson({ error: validated.error }, 400);
		}

		if (validated.value.mode === 'edit') {
			const reviewerKey = normalizeReviewerKey(request.headers.get('X-Reviewer-Key'));
			if (!reviewerKey) {
				return commentJson({ error: 'Missing or invalid X-Reviewer-Key header.' }, 400);
			}
			const authorKeyHash = await hashReviewerKey(reviewerKey);
			const editResult = await editCommentBody(
				env.DB,
				slug,
				normalizedId,
				validated.value.body,
				authorKeyHash,
				nowMs
			);
			if (editResult.status === 'not_found') {
				return commentJson({ error: 'Comment not found.' }, 404);
			}
			if (editResult.status === 'forbidden') {
				return commentJson({ error: 'You can only edit your own comments.' }, 403);
			}
			return commentJson({ comment: editResult.comment }, 200);
		}

		// Resolve / reopen — reversible, allowed for anyone with deck access
		const resolveResult = await setCommentResolution(
			env.DB,
			slug,
			normalizedId,
			validated.value.resolved,
			validated.value.resolvedBy,
			nowMs
		);
		if (resolveResult.status === 'not_found') {
			return commentJson({ error: 'Comment not found.' }, 404);
		}
		return commentJson({ comment: resolveResult.comment }, 200);
	}

	// DELETE
	const reviewerKey = normalizeReviewerKey(request.headers.get('X-Reviewer-Key'));
	if (!reviewerKey) {
		return commentJson({ error: 'Missing or invalid X-Reviewer-Key header.' }, 400);
	}
	const authorKeyHash = await hashReviewerKey(reviewerKey);
	const deleteResult = await deleteOwnComment(env.DB, slug, normalizedId, authorKeyHash);
	if (deleteResult.status === 'not_found') {
		return commentJson({ error: 'Comment not found.' }, 404);
	}
	if (deleteResult.status === 'forbidden') {
		return commentJson({ error: 'You can only delete your own comments.' }, 403);
	}
	return commentJson({ ok: true, id: normalizedId }, 200);
}

export async function handleCommentsRequest(
	request: Request,
	env: CommentsEnv,
	options?: { nowMs?: number; route?: ParsedCommentsRoute }
): Promise<Response> {
	try {
		return await handleCommentsRequestInner(request, env, options);
	} catch (err) {
		console.error('Unhandled error in comments handler:', err);
		return commentJson({ error: 'Service Unavailable.' }, 503);
	}
}
