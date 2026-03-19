-- Catalog of Project Gutenberg books (metadata only: title, authors, categories).
-- Used to browse/filter by category; full-text ingestion is separate (documents/chunks).
CREATE TABLE IF NOT EXISTS gutenberg_catalog (
  id            BIGSERIAL PRIMARY KEY,
  gutenberg_id  INT NOT NULL UNIQUE,
  title         TEXT NOT NULL,
  authors       TEXT[] NOT NULL DEFAULT '{}',
  subjects      TEXT[] NOT NULL DEFAULT '{}',
  bookshelves   TEXT[] NOT NULL DEFAULT '{}',
  languages     TEXT[] NOT NULL DEFAULT '{}',
  download_count INT,
  updated_at    TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_gutenberg_catalog_subjects ON gutenberg_catalog USING GIN (subjects);
CREATE INDEX IF NOT EXISTS idx_gutenberg_catalog_bookshelves ON gutenberg_catalog USING GIN (bookshelves);
CREATE INDEX IF NOT EXISTS idx_gutenberg_catalog_authors ON gutenberg_catalog USING GIN (authors);
CREATE INDEX IF NOT EXISTS idx_gutenberg_catalog_title ON gutenberg_catalog USING GIN (to_tsvector('english', title));
