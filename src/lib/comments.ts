import { normalizeContentRelativePath, RESERVED_COMMENTS_SEGMENT } from './r2-path.ts';

export const COMMENTS_MAX_PER_DECK = 500;
export const COMMENTS_MAX_PER_MINUTE = 30;
export const COMMENTS_RATE_WINDOW_MS = 60_000;
export const COMMENTS_MAX_REQUEST_BYTES = 16_384;

export const COMMENT_AUTHOR_MAX_LEN = 80;
export const COMMENT_BODY_MAX_LEN = 4000;
export const COMMENT_PAGE_PATH_MAX_LEN = 500;
export const COMMENT_SLIDE_TITLE_MAX_LEN = 200;
export const COMMENT_QUOTE_MAX_LEN = 300;
export const COMMENT_ETAG_MAX_LEN = 100;
export const COMMENT_REVIEWER_KEY_MAX_LEN = 256;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UTF8_ENCODER = new TextEncoder();

export type PublicComment = {
	id: string;
	slug: string;
	commentNumber: number;
	authorName: string;
	body: string;
	pagePath: string;
	slideIndex: number | null;
	slideTitle: string | null;
	quote: string | null;
	posX: number;
	posY: number;
	fileEtag: string | null;
	createdAt: number;
	editedAt: number | null;
	resolvedAt: number | null;
	resolvedBy: string | null;
};

type CommentRow = {
	id: string;
	slug: string;
	comment_number: number;
	author_name: string;
	body: string;
	page_path: string;
	slide_index: number | null;
	slide_title: string | null;
	quote: string | null;
	pos_x: number;
	pos_y: number;
	file_etag: string | null;
	created_at: number;
	edited_at: number | null;
	resolved_at: number | null;
	resolved_by: string | null;
};

// Explicit column list — NEVER selects `author_key_hash`.
const PUBLIC_COMMENT_COLUMNS =
	'id, slug, comment_number, author_name, body, page_path, slide_index, slide_title, quote, pos_x, pos_y, file_etag, created_at, edited_at, resolved_at, resolved_by';

function mapCommentRow(row: CommentRow): PublicComment {
	return {
		id: String(row.id),
		slug: String(row.slug),
		commentNumber: Number(row.comment_number),
		authorName: String(row.author_name),
		body: String(row.body),
		pagePath: String(row.page_path),
		slideIndex: row.slide_index === null || row.slide_index === undefined ? null : Number(row.slide_index),
		slideTitle: row.slide_title === null || row.slide_title === undefined ? null : String(row.slide_title),
		quote: row.quote === null || row.quote === undefined ? null : String(row.quote),
		posX: Number(row.pos_x),
		posY: Number(row.pos_y),
		fileEtag: row.file_etag === null || row.file_etag === undefined ? null : String(row.file_etag),
		createdAt: Number(row.created_at),
		editedAt: row.edited_at === null || row.edited_at === undefined ? null : Number(row.edited_at),
		resolvedAt: row.resolved_at === null || row.resolved_at === undefined ? null : Number(row.resolved_at),
		resolvedBy: row.resolved_by === null || row.resolved_by === undefined ? null : String(row.resolved_by),
	};
}

export function normalizeCommentUuid(raw: unknown): string | null {
	if (typeof raw !== 'string') return null;
	const trimmed = raw.trim();
	if (!UUID_PATTERN.test(trimmed)) return null;
	return trimmed.toLowerCase();
}

export function normalizeReviewerKey(raw: string | null): string | null {
	if (typeof raw !== 'string') return null;
	const trimmed = raw.trim();
	if (trimmed.length < 1 || trimmed.length > COMMENT_REVIEWER_KEY_MAX_LEN) return null;
	return trimmed;
}

export async function hashReviewerKey(reviewerKey: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', UTF8_ENCODER.encode(reviewerKey));
	const bytes = new Uint8Array(digest);
	let hex = '';
	for (let i = 0; i < bytes.length; i++) {
		hex += bytes[i].toString(16).padStart(2, '0');
	}
	return hex;
}

export type CreateCommentInput = {
	id: string;
	authorName: string;
	body: string;
	pagePath: string;
	slideIndex: number | null;
	slideTitle: string | null;
	quote: string | null;
	posX: number;
	posY: number;
	fileEtag: string | null;
};

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateOptionalTrimmedString(
	value: unknown,
	fieldName: string,
	maxLength: number
): ValidationResult<string | null> {
	if (value === undefined || value === null) {
		return { ok: true, value: null };
	}
	if (typeof value !== 'string') {
		return { ok: false, error: `${fieldName} must be a string or null.` };
	}
	if (value.includes('\0')) {
		return { ok: false, error: `${fieldName} contains invalid characters.` };
	}
	const trimmed = value.trim();
	if (trimmed.length === 0) {
		return { ok: true, value: null };
	}
	if (trimmed.length > maxLength) {
		return { ok: false, error: `${fieldName} must be at most ${maxLength} characters.` };
	}
	return { ok: true, value: trimmed };
}

export function validateCreateCommentPayload(payload: unknown): ValidationResult<CreateCommentInput> {
	if (!isPlainObject(payload)) {
		return { ok: false, error: 'Request body must be a JSON object.' };
	}

	const id = normalizeCommentUuid(payload.id);
	if (!id) {
		return { ok: false, error: 'id must be a valid 36-character UUID.' };
	}

	if (typeof payload.authorName !== 'string' || payload.authorName.includes('\0')) {
		return { ok: false, error: 'authorName must be a non-empty string.' };
	}
	const authorName = payload.authorName.trim();
	if (authorName.length < 1 || authorName.length > COMMENT_AUTHOR_MAX_LEN) {
		return {
			ok: false,
			error: `authorName must be between 1 and ${COMMENT_AUTHOR_MAX_LEN} characters.`,
		};
	}

	if (typeof payload.body !== 'string' || payload.body.includes('\0')) {
		return { ok: false, error: 'body must be a non-empty string.' };
	}
	const body = payload.body.trim();
	if (body.length < 1 || body.length > COMMENT_BODY_MAX_LEN) {
		return {
			ok: false,
			error: `body must be between 1 and ${COMMENT_BODY_MAX_LEN} characters.`,
		};
	}

	if (typeof payload.pagePath !== 'string') {
		return { ok: false, error: 'pagePath must be a valid deck-relative path.' };
	}
	const pagePath = normalizeContentRelativePath(payload.pagePath);
	if (!pagePath || pagePath.length < 1 || pagePath.length > COMMENT_PAGE_PATH_MAX_LEN) {
		return {
			ok: false,
			error: `pagePath must be a valid relative path (1..${COMMENT_PAGE_PATH_MAX_LEN} characters).`,
		};
	}

	let slideIndex: number | null = null;
	if (payload.slideIndex !== undefined && payload.slideIndex !== null) {
		if (
			typeof payload.slideIndex !== 'number' ||
			!Number.isInteger(payload.slideIndex) ||
			payload.slideIndex < 0
		) {
			return { ok: false, error: 'slideIndex must be a non-negative integer or null.' };
		}
		slideIndex = payload.slideIndex;
	}

	const slideTitleCheck = validateOptionalTrimmedString(
		payload.slideTitle,
		'slideTitle',
		COMMENT_SLIDE_TITLE_MAX_LEN
	);
	if (!slideTitleCheck.ok) return slideTitleCheck;

	const quoteCheck = validateOptionalTrimmedString(
		payload.quote,
		'quote',
		COMMENT_QUOTE_MAX_LEN
	);
	if (!quoteCheck.ok) return quoteCheck;

	if (
		typeof payload.posX !== 'number' ||
		!Number.isFinite(payload.posX) ||
		payload.posX < 0 ||
		payload.posX > 1
	) {
		return { ok: false, error: 'posX must be a finite number between 0 and 1.' };
	}

	if (
		typeof payload.posY !== 'number' ||
		!Number.isFinite(payload.posY) ||
		payload.posY < 0 ||
		payload.posY > 1
	) {
		return { ok: false, error: 'posY must be a finite number between 0 and 1.' };
	}

	const etagCheck = validateOptionalTrimmedString(
		payload.fileEtag,
		'fileEtag',
		COMMENT_ETAG_MAX_LEN
	);
	if (!etagCheck.ok) return etagCheck;

	return {
		ok: true,
		value: {
			id,
			authorName,
			body,
			pagePath,
			slideIndex,
			slideTitle: slideTitleCheck.value,
			quote: quoteCheck.value,
			posX: payload.posX,
			posY: payload.posY,
			fileEtag: etagCheck.value,
		},
	};
}

export type PatchCommentPayload =
	| { mode: 'edit'; body: string }
	| { mode: 'resolve'; resolved: boolean; resolvedBy: string | null };

export function validatePatchCommentPayload(payload: unknown): ValidationResult<PatchCommentPayload> {
	if (!isPlainObject(payload)) {
		return { ok: false, error: 'Request body must be a JSON object.' };
	}

	const keys = Object.keys(payload);
	if (keys.length === 0) {
		return {
			ok: false,
			error: 'Provide either { body } to edit or { resolved, resolvedBy? } to resolve/reopen.',
		};
	}

	const hasBody = 'body' in payload;
	const hasResolved = 'resolved' in payload;
	const hasResolvedBy = 'resolvedBy' in payload;

	if (hasBody && !hasResolved && !hasResolvedBy && keys.length === 1) {
		if (typeof payload.body !== 'string' || payload.body.includes('\0')) {
			return { ok: false, error: 'body must be a non-empty string.' };
		}
		const body = payload.body.trim();
		if (body.length < 1 || body.length > COMMENT_BODY_MAX_LEN) {
			return {
				ok: false,
				error: `body must be between 1 and ${COMMENT_BODY_MAX_LEN} characters.`,
			};
		}
		return { ok: true, value: { mode: 'edit', body } };
	}

	if (hasResolved && !hasBody && keys.every((k) => k === 'resolved' || k === 'resolvedBy')) {
		if (typeof payload.resolved !== 'boolean') {
			return { ok: false, error: 'resolved must be a boolean.' };
		}
		const resolvedByCheck = validateOptionalTrimmedString(
			payload.resolvedBy,
			'resolvedBy',
			COMMENT_AUTHOR_MAX_LEN
		);
		if (!resolvedByCheck.ok) return resolvedByCheck;

		return {
			ok: true,
			value: {
				mode: 'resolve',
				resolved: payload.resolved,
				resolvedBy: payload.resolved ? resolvedByCheck.value : null,
			},
		};
	}

	return {
		ok: false,
		error: 'Provide either { body } to edit or { resolved, resolvedBy? } to resolve/reopen.',
	};
}

export function isSchemaMissingError(err: unknown): boolean {
	const msg = err instanceof Error ? err.message : String(err ?? '');
	return /no such (table|column)/i.test(msg);
}

export type CommentsEnabledReadResult =
	| { status: 'enabled' }
	| { status: 'disabled' }
	| { status: 'not_found' }
	| { status: 'db_error' };

/** Reads `comments_enabled` separately from visitor credentials; treats an unmigrated schema as disabled. */
export async function readCommentsEnabled(
	db: Pick<D1Database, 'prepare'>,
	slug: string
): Promise<CommentsEnabledReadResult> {
	try {
		const row = await db
			.prepare('SELECT comments_enabled FROM presentations WHERE slug = ?')
			.bind(slug)
			.first<{ comments_enabled: number | null }>();
		if (!row) {
			return { status: 'not_found' };
		}
		return Number(row.comments_enabled) === 1
			? { status: 'enabled' }
			: { status: 'disabled' };
	} catch (err) {
		if (isSchemaMissingError(err)) {
			return { status: 'disabled' };
		}
		return { status: 'db_error' };
	}
}

export async function listCommentsForDeck(
	db: Pick<D1Database, 'prepare'>,
	slug: string
): Promise<PublicComment[]> {
	const res = await db
		.prepare(
			`SELECT ${PUBLIC_COMMENT_COLUMNS} FROM comments WHERE slug = ? ORDER BY comment_number ASC`
		)
		.bind(slug)
		.all<CommentRow>();
	return (res.results ?? []).map(mapCommentRow);
}

export async function getCommentById(
	db: Pick<D1Database, 'prepare'>,
	slug: string,
	id: string
): Promise<PublicComment | null> {
	const row = await db
		.prepare(`SELECT ${PUBLIC_COMMENT_COLUMNS} FROM comments WHERE id = ? AND slug = ?`)
		.bind(id, slug)
		.first<CommentRow>();
	return row ? mapCommentRow(row) : null;
}

export type CreateCommentAtomicResult =
	| { status: 'created'; comment: PublicComment }
	| { status: 'duplicate_own'; comment: PublicComment }
	| { status: 'not_found' }
	| { status: 'disabled' }
	| { status: 'id_conflict' }
	| { status: 'deck_full' }
	| { status: 'rate_limited' }
	| { status: 'error'; detail: string };

type PostBatchStateRow = {
	enabled: number;
	total: number;
	recent: number;
	own_number: number | null;
	id_taken: number;
};

// Atomic 3-statement D1 batch: insert if eligible, advance comment_seq, and read post-insert state.
const INSERT_COMMENT_SQL = `
INSERT INTO comments (
    id, slug, comment_number, created_at, author_key_hash, author_name, body,
    page_path, slide_index, slide_title, quote, pos_x, pos_y, file_etag
)
SELECT
    ?1,
    p.slug,
    MAX(p.comment_seq, COALESCE((SELECT MAX(c.comment_number) FROM comments c WHERE c.slug = p.slug), 0)) + 1,
    ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13
FROM presentations p
WHERE p.slug = ?2
  AND p.comments_enabled = 1
  AND NOT EXISTS (SELECT 1 FROM comments c WHERE c.id = ?1)
  AND (SELECT COUNT(*) FROM comments c WHERE c.slug = p.slug) < ${COMMENTS_MAX_PER_DECK}
  AND (SELECT COUNT(*) FROM comments c WHERE c.slug = p.slug AND c.created_at > ?3 - ${COMMENTS_RATE_WINDOW_MS}) < ${COMMENTS_MAX_PER_MINUTE}
`.trim();

const ADVANCE_SEQ_SQL = `
UPDATE presentations
SET comment_seq = MAX(comment_seq, (SELECT c.comment_number FROM comments c WHERE c.id = ?1))
WHERE slug = ?2
  AND EXISTS (SELECT 1 FROM comments c WHERE c.id = ?1 AND c.slug = ?2)
`.trim();

const READ_POST_STATE_SQL = `
SELECT
    p.comments_enabled AS enabled,
    (SELECT COUNT(*) FROM comments c WHERE c.slug = p.slug) AS total,
    (SELECT COUNT(*) FROM comments c WHERE c.slug = p.slug AND c.created_at > ?3 - ${COMMENTS_RATE_WINDOW_MS}) AS recent,
    (SELECT c.comment_number FROM comments c WHERE c.id = ?1 AND c.slug = p.slug AND c.author_key_hash = ?4) AS own_number,
    (SELECT COUNT(*) FROM comments c WHERE c.id = ?1) AS id_taken
FROM presentations p
WHERE p.slug = ?2
`.trim();

export async function createCommentAtomic(
	db: Pick<D1Database, 'prepare' | 'batch'>,
	slug: string,
	input: CreateCommentInput,
	authorKeyHash: string,
	nowMs: number = Date.now()
): Promise<CreateCommentAtomicResult> {
	const createdAt = Math.max(1, Math.trunc(nowMs));
	const stmt1 = db
		.prepare(INSERT_COMMENT_SQL)
		.bind(
			input.id,
			slug,
			createdAt,
			authorKeyHash,
			input.authorName,
			input.body,
			input.pagePath,
			input.slideIndex,
			input.slideTitle,
			input.quote,
			input.posX,
			input.posY,
			input.fileEtag
		);
	const stmt2 = db.prepare(ADVANCE_SEQ_SQL).bind(input.id, slug);
	const stmt3 = db.prepare(READ_POST_STATE_SQL).bind(input.id, slug, createdAt, authorKeyHash);

	let batchResults: D1Result[];
	try {
		batchResults = await db.batch([stmt1, stmt2, stmt3]);
	} catch (err) {
		if (isSchemaMissingError(err)) {
			return { status: 'disabled' };
		}
		return { status: 'error', detail: err instanceof Error ? err.message : 'Database error' };
	}

	const insertChanges = Number(batchResults[0]?.meta?.changes ?? 0);
	const stateRows = (batchResults[2]?.results ?? []) as PostBatchStateRow[];
	const state = stateRows[0];

	if (insertChanges === 1) {
		if (!state || state.own_number === null || state.own_number === undefined) {
			return { status: 'error', detail: 'Created comment number missing from batch result.' };
		}
		return {
			status: 'created',
			comment: {
				id: input.id,
				slug,
				commentNumber: Number(state.own_number),
				authorName: input.authorName,
				body: input.body,
				pagePath: input.pagePath,
				slideIndex: input.slideIndex,
				slideTitle: input.slideTitle,
				quote: input.quote,
				posX: input.posX,
				posY: input.posY,
				fileEtag: input.fileEtag,
				createdAt,
				editedAt: null,
				resolvedAt: null,
				resolvedBy: null,
			},
		};
	}

	if (!state) {
		return { status: 'not_found' };
	}
	if (Number(state.enabled) === 0) {
		return { status: 'disabled' };
	}
	if (state.own_number !== null && state.own_number !== undefined) {
		const existing = await getCommentById(db, slug, input.id);
		if (existing) {
			return { status: 'duplicate_own', comment: existing };
		}
		return { status: 'not_found' };
	}
	if (Number(state.id_taken) >= 1) {
		return { status: 'id_conflict' };
	}
	if (Number(state.total) >= COMMENTS_MAX_PER_DECK) {
		return { status: 'deck_full' };
	}
	if (Number(state.recent) >= COMMENTS_MAX_PER_MINUTE) {
		return { status: 'rate_limited' };
	}

	return { status: 'error', detail: 'Unexpected insert rejection state.' };
}

export type EditCommentResult =
	| { status: 'ok'; comment: PublicComment }
	| { status: 'not_found' }
	| { status: 'forbidden' };

export async function editCommentBody(
	db: Pick<D1Database, 'prepare'>,
	slug: string,
	id: string,
	body: string,
	authorKeyHash: string,
	nowMs: number = Date.now()
): Promise<EditCommentResult> {
	const exists = await db
		.prepare('SELECT id FROM comments WHERE id = ? AND slug = ?')
		.bind(id, slug)
		.first<{ id: string }>();
	if (!exists) {
		return { status: 'not_found' };
	}

	const editedAt = Math.max(1, Math.trunc(nowMs));
	const res = await db
		.prepare(
			'UPDATE comments SET body = ?, edited_at = ? WHERE id = ? AND slug = ? AND author_key_hash = ?'
		)
		.bind(body, editedAt, id, slug, authorKeyHash)
		.run();

	if (Number(res.meta?.changes ?? 0) === 0) {
		return { status: 'forbidden' };
	}

	const updated = await getCommentById(db, slug, id);
	if (!updated) {
		return { status: 'not_found' };
	}
	return { status: 'ok', comment: updated };
}

export type ResolveCommentResult =
	| { status: 'ok'; comment: PublicComment }
	| { status: 'not_found' };

export async function setCommentResolution(
	db: Pick<D1Database, 'prepare'>,
	slug: string,
	id: string,
	resolved: boolean,
	resolvedBy: string | null,
	nowMs: number = Date.now()
): Promise<ResolveCommentResult> {
	const resolvedAt = resolved ? Math.max(1, Math.trunc(nowMs)) : null;
	const resolvedByValue = resolved ? resolvedBy : null;

	const res = await db
		.prepare(
			'UPDATE comments SET resolved_at = ?, resolved_by = ? WHERE id = ? AND slug = ?'
		)
		.bind(resolvedAt, resolvedByValue, id, slug)
		.run();

	if (Number(res.meta?.changes ?? 0) === 0) {
		return { status: 'not_found' };
	}

	const updated = await getCommentById(db, slug, id);
	if (!updated) {
		return { status: 'not_found' };
	}
	return { status: 'ok', comment: updated };
}

export type DeleteCommentResult =
	| { status: 'ok' }
	| { status: 'not_found' }
	| { status: 'forbidden' };

export async function deleteOwnComment(
	db: Pick<D1Database, 'prepare'>,
	slug: string,
	id: string,
	authorKeyHash: string
): Promise<DeleteCommentResult> {
	const exists = await db
		.prepare('SELECT id FROM comments WHERE id = ? AND slug = ?')
		.bind(id, slug)
		.first<{ id: string }>();
	if (!exists) {
		return { status: 'not_found' };
	}

	const res = await db
		.prepare('DELETE FROM comments WHERE id = ? AND slug = ? AND author_key_hash = ?')
		.bind(id, slug, authorKeyHash)
		.run();

	if (Number(res.meta?.changes ?? 0) === 0) {
		return { status: 'forbidden' };
	}

	return { status: 'ok' };
}

/** Admin single-comment delete strictly scoped to `slug`; never touches `comment_seq`. */
export async function deleteCommentAsAdmin(
	db: Pick<D1Database, 'prepare'>,
	slug: string,
	id: string
): Promise<{ deleted: boolean }> {
	const normalizedId = normalizeCommentUuid(id);
	if (!normalizedId) {
		return { deleted: false };
	}
	const res = await db
		.prepare('DELETE FROM comments WHERE id = ? AND slug = ?')
		.bind(normalizedId, slug)
		.run();
	return { deleted: Number(res.meta?.changes ?? 0) > 0 };
}

/** Admin bulk clear strictly scoped to `slug`; never touches `comment_seq`. */
export async function clearCommentsAsAdmin(
	db: Pick<D1Database, 'prepare'>,
	slug: string
): Promise<{ deletedCount: number }> {
	const res = await db.prepare('DELETE FROM comments WHERE slug = ?').bind(slug).run();
	return { deletedCount: Number(res.meta?.changes ?? 0) };
}

export type AdminCommentsState =
	| { migrated: true; commentsEnabled: boolean; comments: PublicComment[] }
	| { migrated: false; commentsEnabled: false; comments: [] };

export async function loadAdminCommentsState(
	db: Pick<D1Database, 'prepare'>,
	slug: string
): Promise<AdminCommentsState> {
	try {
		const row = await db
			.prepare('SELECT comments_enabled FROM presentations WHERE slug = ?')
			.bind(slug)
			.first<{ comments_enabled: number | null }>();
		const comments = await listCommentsForDeck(db, slug);
		return {
			migrated: true,
			commentsEnabled: Number(row?.comments_enabled ?? 0) === 1,
			comments,
		};
	} catch (err) {
		if (isSchemaMissingError(err)) {
			return { migrated: false, commentsEnabled: false, comments: [] };
		}
		throw err;
	}
}

export async function loadAdminCommentCounts(
	db: Pick<D1Database, 'prepare'>
): Promise<Map<string, number>> {
	const counts = new Map<string, number>();
	try {
		const res = await db
			.prepare('SELECT slug, COUNT(*) AS count FROM comments GROUP BY slug')
			.all<{ slug: string; count: number }>();
		for (const row of res.results ?? []) {
			counts.set(String(row.slug), Number(row.count));
		}
	} catch {
		// Unmigrated database or transient error: leave counts empty so Admin dashboard stays usable.
	}
	return counts;
}

/**
 * Checks whether R2 already holds any object at `content/{slug}/__comments`
 * or under `content/{slug}/__comments/`.
 */
export async function hasReservedCommentsR2Conflict(
	bucket: Pick<R2Bucket, 'head' | 'list'>,
	slug: string
): Promise<boolean> {
	const exactKey = `content/${slug}/${RESERVED_COMMENTS_SEGMENT}`;
	const prefix = `${exactKey}/`;
	const [exact, listed] = await Promise.all([
		bucket.head(exactKey),
		bucket.list({ prefix, limit: 1 }),
	]);
	return exact !== null || (listed?.objects?.length ?? 0) > 0;
}
