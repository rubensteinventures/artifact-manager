const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();

export const COMMENT_AUTH_COOKIE_NAME = 'am_comment_auth';
export const COMMENT_AUTH_COOKIE_TTL_SECONDS = 43_200; // 12 hours

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const MAX_COOKIE_CANDIDATES = 8;

function toBase64Url(bytes: Uint8Array): string {
	let binary = '';
	for (let i = 0; i < bytes.length; i++) {
		binary += String.fromCharCode(bytes[i]);
	}
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(encoded: string): Uint8Array | null {
	if (!encoded || !BASE64URL_PATTERN.test(encoded)) {
		return null;
	}
	const remainder = encoded.length % 4;
	if (remainder === 1) {
		return null;
	}
	const padded =
		encoded.replace(/-/g, '+').replace(/_/g, '/') +
		(remainder === 0 ? '' : '='.repeat(4 - remainder));
	try {
		const binary = atob(padded);
		const bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) {
			bytes[i] = binary.charCodeAt(i);
		}
		return bytes;
	} catch {
		return null;
	}
}

async function importDeckCommentAuthKey(
	slug: string,
	username: string,
	passwordHash: string
): Promise<CryptoKey> {
	const rawMaterial = UTF8_ENCODER.encode(
		`am-comment-auth-v1:${slug}:${username}:${passwordHash}`
	);
	return crypto.subtle.importKey(
		'raw',
		rawMaterial,
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign', 'verify']
	);
}

/**
 * Creates a short-lived HMAC-SHA256 fallback cookie token scoped to a single protected deck.
 * Keyed from the deck's stored D1 credentials so changing the username or password
 * immediately invalidates all previously issued tokens without needing extra Worker secrets.
 */
export async function createCommentAuthToken(
	slug: string,
	username: string,
	passwordHash: string,
	nowMs: number = Date.now()
): Promise<string> {
	const nowSec = Math.floor(nowMs / 1000);
	const payload = JSON.stringify({
		s: slug,
		exp: nowSec + COMMENT_AUTH_COOKIE_TTL_SECONDS,
	});
	const payloadB64 = toBase64Url(UTF8_ENCODER.encode(payload));
	const key = await importDeckCommentAuthKey(slug, username, passwordHash);
	const signature = await crypto.subtle.sign('HMAC', key, UTF8_ENCODER.encode(payloadB64));
	return `${payloadB64}.${toBase64Url(new Uint8Array(signature))}`;
}

export async function verifyCommentAuthToken(
	token: string,
	slug: string,
	username: string,
	passwordHash: string,
	nowMs: number = Date.now()
): Promise<boolean> {
	if (typeof token !== 'string' || token.length === 0 || token.length > 1024) {
		return false;
	}
	const dotIdx = token.indexOf('.');
	if (dotIdx <= 0 || dotIdx !== token.lastIndexOf('.')) {
		return false;
	}
	const payloadB64 = token.slice(0, dotIdx);
	const sigB64 = token.slice(dotIdx + 1);
	if (!payloadB64 || !sigB64) {
		return false;
	}

	const sigBytes = fromBase64Url(sigB64);
	if (!sigBytes || sigBytes.byteLength !== 32) {
		return false;
	}

	const key = await importDeckCommentAuthKey(slug, username, passwordHash);
	const validSig = await crypto.subtle.verify(
		'HMAC',
		key,
		sigBytes as BufferSource,
		UTF8_ENCODER.encode(payloadB64)
	);
	if (!validSig) {
		return false;
	}

	const payloadBytes = fromBase64Url(payloadB64);
	if (!payloadBytes) {
		return false;
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(UTF8_DECODER.decode(payloadBytes));
	} catch {
		return false;
	}

	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
		return false;
	}
	const record = parsed as Record<string, unknown>;
	if (record.s !== slug) {
		return false;
	}
	if (typeof record.exp !== 'number' || !Number.isFinite(record.exp)) {
		return false;
	}
	const nowSec = Math.floor(nowMs / 1000);
	return record.exp > nowSec;
}

export function extractCommentAuthCookies(cookieHeader: string | null): string[] {
	if (!cookieHeader) {
		return [];
	}
	const values: string[] = [];
	const parts = cookieHeader.split(';');
	for (const part of parts) {
		const trimmed = part.trim();
		if (!trimmed) continue;
		const eqIdx = trimmed.indexOf('=');
		if (eqIdx <= 0) continue;
		const name = trimmed.slice(0, eqIdx).trim();
		if (name !== COMMENT_AUTH_COOKIE_NAME) continue;
		const val = trimmed.slice(eqIdx + 1).trim();
		if (val) {
			values.push(val);
			if (values.length >= MAX_COOKIE_CANDIDATES) {
				break;
			}
		}
	}
	return values;
}

export async function verifyCommentAuthCookieHeader(
	cookieHeader: string | null,
	slug: string,
	username: string,
	passwordHash: string,
	nowMs: number = Date.now()
): Promise<boolean> {
	const candidates = extractCommentAuthCookies(cookieHeader);
	for (const candidate of candidates) {
		if (await verifyCommentAuthToken(candidate, slug, username, passwordHash, nowMs)) {
			return true;
		}
	}
	return false;
}

export function buildCommentAuthSetCookieHeader(
	slug: string,
	token: string,
	isHttps: boolean
): string {
	let cookie = `${COMMENT_AUTH_COOKIE_NAME}=${token}; Path=/content/${slug}/; HttpOnly; SameSite=Strict; Max-Age=${COMMENT_AUTH_COOKIE_TTL_SECONDS}`;
	if (isHttps) {
		cookie += '; Secure';
	}
	return cookie;
}
