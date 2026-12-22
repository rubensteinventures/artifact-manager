-- Comments belong to a presentation and are deleted with it (ON DELETE CASCADE).
-- Never drop or rebuild the presentations table and never INSERT OR REPLACE into it:
-- both delete every comment, even with PRAGMA defer_foreign_keys = on.
ALTER TABLE presentations
ADD COLUMN comments_enabled INTEGER NOT NULL DEFAULT 0 CHECK (comments_enabled IN (0, 1));

ALTER TABLE presentations
ADD COLUMN comment_seq INTEGER NOT NULL DEFAULT 0 CHECK (comment_seq >= 0);

CREATE TABLE comments (
    id TEXT PRIMARY KEY NOT NULL CHECK (length(id) = 36),
    slug TEXT NOT NULL REFERENCES presentations(slug) ON UPDATE CASCADE ON DELETE CASCADE,
    comment_number INTEGER NOT NULL CHECK (comment_number > 0),
    author_name TEXT NOT NULL CHECK (length(author_name) BETWEEN 1 AND 80),
    author_key_hash TEXT NOT NULL CHECK (length(author_key_hash) = 64),
    body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 4000),
    page_path TEXT NOT NULL CHECK (length(page_path) BETWEEN 1 AND 500),
    slide_index INTEGER CHECK (slide_index IS NULL OR slide_index >= 0),
    slide_title TEXT CHECK (slide_title IS NULL OR length(slide_title) <= 200),
    quote TEXT CHECK (quote IS NULL OR length(quote) <= 300),
    pos_x REAL NOT NULL CHECK (pos_x BETWEEN 0 AND 1),
    pos_y REAL NOT NULL CHECK (pos_y BETWEEN 0 AND 1),
    file_etag TEXT CHECK (file_etag IS NULL OR length(file_etag) <= 100),
    created_at INTEGER NOT NULL CHECK (created_at > 0),
    edited_at INTEGER,
    resolved_at INTEGER,
    resolved_by TEXT CHECK (resolved_by IS NULL OR length(resolved_by) BETWEEN 1 AND 80),
    UNIQUE (slug, comment_number)
);

CREATE INDEX comments_slug_created_at ON comments (slug, created_at);
