-- Speeds up /ask and /gutenberg/search by avoiding full table scan on 70k+ rows.
-- Run once after the catalog is fully embedded: PGPASSWORD=rag_secret psql -h localhost -U rag -d rag -f postgres/init/07-gutenberg-catalog-embedding-index.sql
CREATE INDEX IF NOT EXISTS idx_gutenberg_catalog_embedding
  ON gutenberg_catalog USING ivfflat (embedding vector_cosine_ops)
  WITH (lists = 100);
