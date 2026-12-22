import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('wrangler.jsonc configures DB, BUCKET, and SESSION without hardcoded vars block', () => {
	const raw = fs.readFileSync(path.join(rootDir, 'wrangler.jsonc'), 'utf8');
	assert.match(raw, /"binding":\s*"DB"/);
	assert.match(raw, /"binding":\s*"BUCKET"/);
	assert.match(raw, /"binding":\s*"SESSION"/);
	assert.match(raw, /"workers_dev":\s*true/);
	assert.doesNotMatch(raw, /"vars"\s*:/);
	assert.doesNotMatch(raw, /YOUR_PREVIEW_KV_NAMESPACE_ID/);
	assert.doesNotMatch(raw, /SESSION_SECRET/);
	assert.doesNotMatch(raw, /single-page-application/);
	assert.match(raw, /"database_id":\s*"00000000-0000-0000-0000-000000000000"/);
	assert.match(raw, /"id":\s*"YOUR_KV_NAMESPACE_ID"/);
});

test('D1 migrations 0001_init.sql, 0002_search_indexing.sql, 0003_artifact_expiration.sql, and 0004_shared_comments.sql define schema and columns', () => {
	const migrationsDir = path.join(rootDir, 'migrations');
	const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();
	assert.ok(files.includes('0001_init.sql'));
	assert.ok(files.includes('0002_search_indexing.sql'));
	assert.ok(files.includes('0003_artifact_expiration.sql'));
	assert.ok(files.includes('0004_shared_comments.sql'));

	const m1 = fs.readFileSync(path.join(migrationsDir, '0001_init.sql'), 'utf8');
	assert.match(m1, /CREATE TABLE IF NOT EXISTS admins/);
	assert.match(m1, /CREATE TABLE IF NOT EXISTS presentations/);
	assert.match(m1, /uploaded_at TEXT/);
	assert.match(m1, /CREATE TABLE IF NOT EXISTS settings/);
	assert.match(m1, /favicon_url TEXT/);

	const m3 = fs.readFileSync(path.join(migrationsDir, '0003_artifact_expiration.sql'), 'utf8');
	assert.match(m3, /ALTER TABLE presentations ADD COLUMN expires_at TEXT/i);
	assert.match(m3, /ALTER TABLE settings ADD COLUMN default_expiration TEXT/i);

	const m4 = fs.readFileSync(path.join(migrationsDir, '0004_shared_comments.sql'), 'utf8');
	assert.match(m4, /ADD COLUMN comments_enabled/i);
	assert.match(m4, /ADD COLUMN comment_seq/i);
	assert.match(m4, /CREATE TABLE comments/i);
	assert.match(m4, /ON UPDATE CASCADE ON DELETE CASCADE/i);
	assert.match(m4, /CREATE INDEX comments_slug_created_at/i);
});

test('package.json configures Deploy to Cloudflare scripts (using DB binding) and binding descriptions without pre-seeded admin scripts', () => {
	const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
	assert.equal(pkg.scripts['db:migrate:remote'], 'wrangler d1 migrations apply DB --remote');
	assert.equal(
		pkg.scripts['deploy'],
		'npm run build && npm run db:migrate:remote && wrangler deploy'
	);
	assert.equal(pkg.scripts['db:seed:local'], undefined);
	assert.equal(pkg.scripts['db:setup:local'], undefined);
	assert.equal(fs.existsSync(path.join(rootDir, 'seed')), false);
	assert.ok(pkg.cloudflare?.bindings?.DB?.description);
	assert.ok(pkg.cloudflare?.bindings?.BUCKET?.description);
	assert.ok(pkg.cloudflare?.bindings?.SESSION?.description);
});

test('repository includes MIT LICENSE, SECURITY.md disclosure policy, and package.json license field', () => {
	const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
	assert.equal(pkg.license, 'MIT');

	const license = fs.readFileSync(path.join(rootDir, 'LICENSE'), 'utf8');
	assert.match(license, /^MIT License/m);
	assert.match(license, /Permission is hereby granted, free of charge/);

	const securityMd = fs.readFileSync(path.join(rootDir, 'SECURITY.md'), 'utf8');
	assert.match(securityMd, /Security Policy/i);
});
