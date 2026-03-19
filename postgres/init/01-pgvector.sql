-- Enable pgvector extension
CREATE EXTENSION IF NOT EXISTS vector;

-- Users (e.g. for ownership and auth)
CREATE TABLE IF NOT EXISTS users (
  id         BIGSERIAL PRIMARY KEY,
  email      TEXT UNIQUE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Documents (source files; name + raw extracted text)
CREATE TABLE IF NOT EXISTS documents (
  id         BIGSERIAL PRIMARY KEY,
  user_id    BIGINT REFERENCES users(id) ON DELETE SET NULL,
  name       TEXT NOT NULL,
  content    TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Chunks (splits of document content for retrieval)
CREATE TABLE IF NOT EXISTS chunks (
  id          BIGSERIAL PRIMARY KEY,
  document_id BIGINT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  content     TEXT NOT NULL,
  position    INT NOT NULL,
  created_at  TIMESTAMPTZ DEFAULT NOW()
);

-- Embeddings (one vector per chunk; 384 = local model e.g. all-MiniLM-L6-v2)
CREATE TABLE IF NOT EXISTS embeddings (
  id         BIGSERIAL PRIMARY KEY,
  chunk_id   BIGINT NOT NULL UNIQUE REFERENCES chunks(id) ON DELETE CASCADE,
  embedding  vector(384) NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
