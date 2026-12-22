---
name: presentations-manager
license: MIT
description: >-
  Creates or fully replaces HTML presentations on the unified presentations
  manager (Cloudflare Worker) using the Bearer Skill API. Use when the user asks
  to deploy a deck, upload presentation files to R2, create or update a
  presentation via the skill API, or automate the presentations manager worker
  without the admin UI.
---

# Presentations Manager Skill API

Call the Worker’s **Skill API** with a **Bearer token**. Do **not** use admin session cookies; this API is separate from the `/admin` dashboard login.

## Prerequisites

Read from environment (never embed secrets in chat or commit them):

| Variable | Purpose |
|----------|---------|
| `PRESENTATIONS_MANAGER_ORIGIN` | Base URL, no trailing slash (e.g. `https://presentations.example.com`). |
| `PRESENTATIONS_SKILL_API_TOKEN` | Same value as the Worker secret `SKILL_API_TOKEN`. |

If variables are missing, ask the user to set them (or use `.dev.vars` for local Worker development).

## Endpoints

| Action | Method | Path |
|--------|--------|------|
| Create presentation | `POST` | `{ORIGIN}/admin/api/v1/skill/presentations` |
| Full replace (metadata + all files) | `PUT` | `{ORIGIN}/admin/api/v1/skill/presentations/{slug}` |

**Headers (both):**

- `Authorization: Bearer ${PRESENTATIONS_SKILL_API_TOKEN}`
- `Content-Type: application/json`

Use `fetch` in a script or `curl` in the terminal with these headers.

## Full replace warning (PUT)

`PUT` validates the complete `files` manifest before mutating D1 or R2—if any path, base64 payload, file count, or file size fails validation, the request returns `400` or `413` and leaves the existing presentation metadata, credentials, expiration, and R2 files untouched. Once validation succeeds, `PUT` **deletes every object** under `content/{slug}/` in R2, then uploads **only** the files in the request body. Always send the **complete** set of files that should exist after the operation. Omitting a file that used to exist **removes** it. An empty `files` array clears all files under that slug (after wiping the prefix, nothing is re-uploaded).

## JSON body

### POST (create)

- `slug` (string): required. Lowercase letters, numbers, hyphens only; pattern like `q1-marketing` (no leading/trailing or doubled hyphens).
- `name` (string): display name; non-empty after trim.
- `access`:
  - `{ "mode": "public" }`, or
  - `{ "mode": "protected", "publicUsername": "<slug-style>", "visitorPassword": "<plain password>" }`
  For protected mode, visitor password must meet app rules: at least 12 characters with upper, lower, number, and symbol **or** a generated-style passphrase of three hyphen-separated lowercase segments (each segment at least 4 letters). See repo `src/lib/presentation-password.ts` if details are needed.
- `expiresAt` (string | null, optional): future ISO-8601 timestamp or `YYYY-MM-DD` date, or `null` for no expiration (omitting applies the site-wide default expiration setting).
- `files` (array, optional on POST): default `[]` when omitted (explicit `null` returns `400`). Each item: `{ "path": "relative/path", "data": "<base64>", "contentType": "text/html" }` (contentType optional).

### PUT (update)

Same as POST except **omit `slug`** (the slug is **only** in the URL path), **`access` is optional**, and **`files` is required**:

- Omit `access` to preserve the presentation's existing public or password-protected settings.
- Include `access` (`{ "mode": "public" }` or `{ "mode": "protected", ... }`) only when intentionally changing visitor access.
- Passing explicit `"access": null` is rejected with `400`.
- Omit `expiresAt` to preserve the presentation's existing expiration date; pass a future ISO-8601 timestamp / `YYYY-MM-DD` date to update it, or `"expiresAt": null` to clear expiration.
- `files` must be an explicit array (omitting `files` or sending `"files": null` returns `400`). Send `"files": []` only when intentionally clearing all files under the slug.

## Files array rules

- Paths are relative to `content/{slug}/` (e.g. `index.html`, `assets/logo.png`). Leading `/` characters are stripped during normalization, and backslashes are normalized to `/`.
- No `..`, no absolute paths, and no reserved top-level `__comments` path segment (`__comments` or `__comments/...`); invalid paths return `400`.
- Path traversal segments (`.` or `..`), NUL bytes, empty paths, duplicate normalized paths in the same request, and full object keys (`content/{slug}/{path}`) exceeding **1,024 UTF-8 bytes** return `400`.
- `data` is standard base64 for the raw file bytes. Empty string is allowed for a zero-byte object.
- Optional `contentType` (string) is passed through to R2.

## Limits

- At most **200** files per request.
- Each decoded file **≤ 15 MiB**.
- Total decoded files **≤ 15 MiB** per request (and raw JSON request body **≤ 22 MiB**).
- Full object key (`content/{slug}/{path}`) **≤ 1,024 UTF-8 bytes**.
- Because each `PUT` replaces the entire deck, do not split files across multiple `PUT` calls; use smaller assets or upload individual files incrementally in the Admin UI (`/admin/presentations/{slug}`).

## HTTP responses

| Status | Meaning |
|--------|---------|
| `201` | POST succeeded (`{ "ok": true, "slug", "name", "expiresAt" }`). |
| `200` | PUT succeeded (same shape). |
| `400` | Validation, bad path, bad base64, invalid JSON body. |
| `401` | Missing or invalid Bearer token. |
| `404` | PUT: unknown `slug`. |
| `409` | POST: slug already exists. |
| `413` | A decoded file, the decoded total, or the raw request body is over its limit. |
| `415` | `Content-Type` is not `application/json`. |
| `503` | `SKILL_API_TOKEN` not configured on the Worker. |

## Minimal examples

Replace `$ORIGIN` and `$TOKEN` with env-backed values in practice.

**Create:**

```bash
curl -sS -X POST "$ORIGIN/admin/api/v1/skill/presentations" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"slug":"my-deck","name":"My Deck","access":{"mode":"public"},"files":[]}'
```

**Full replace (preserving existing access and expiration settings):**

```bash
curl -sS -X PUT "$ORIGIN/admin/api/v1/skill/presentations/my-deck" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"My Deck","files":[{"path":"index.html","contentType":"text/html","data":"<BASE64_ENCODED_FILE_CONTENT>"}]}'
```

Include `"access": { "mode": "public" }` or `"access": { "mode": "protected", ... }` in the `PUT` body only if you want to change visitor access.

## Bundled Script: update_presentation.js

For convenience, a generic Node.js script is bundled with this skill to handle the multi-file upload and base64 encoding.

**Path:** `scripts/update_presentation.js`

**Usage:**
```bash
node skills/presentations-manager/scripts/update_presentation.js <slug> "<display name>" [optional-file-list]
```

- If no file list is provided, it automatically uploads `index.html`, `favicon.svg`, and any `.png` files found in the current directory.
- It omits `access` from the `PUT` payload so existing public or password-protected settings on the deck are preserved.
- It requires `PRESENTATIONS_MANAGER_ORIGIN` and `PRESENTATIONS_SKILL_API_TOKEN` environment variables.

## Reference in repo

- API details and curl: [README.md](../../README.md#skill-api-bearer-token)
- Operator runbook: [docs/skill-api-runbook.md](../../docs/skill-api-runbook.md)
