#!/usr/bin/env node
/**
 * Build search_text (title + author + categories + summary + excerpts) and embed each catalog row.
 * Enables semantic search for book discovery and recommendations via GET /gutenberg/search.
 *
 * Usage:
 *   BACKEND_URL=http://localhost:3000 node scripts/embed-gutenberg-catalog.js   # use backend's embed endpoint
 *   Or run with embedding service on 3001 and set EMBEDDING_SERVICE_URL (script calls it directly below).
 *
 * Requires: Postgres, embedding service (or backend that proxies to it). Run after sync-gutenberg-catalog.
 */
require('dotenv').config();

const { Pool } = require('pg');

const pool = new Pool({
  host: process.env.PGHOST || 'localhost',
  port: parseInt(process.env.PGPORT || '5432', 10),
  user: process.env.PGUSER || 'rag',
  password: process.env.PGPASSWORD || 'rag_secret',
  database: process.env.PGDATABASE || 'rag',
});

const EMBEDDING_SERVICE_URL = (process.env.EMBEDDING_SERVICE_URL || 'http://localhost:3001').replace(/\/$/, '');
const BATCH_SIZE = 32;

function buildSearchText(row) {
  const parts = [];
  if (row.title) parts.push(`Title: ${row.title}`);
  if (row.authors && row.authors.length) parts.push(`Author(s): ${row.authors.join(', ')}`);
  const categories = [...(row.subjects || []), ...(row.bookshelves || [])];
  if (categories.length) parts.push(`Categories: ${categories.join('; ')}`);
  if (row.summary) parts.push(`Summary: ${row.summary}`);
  if (row.excerpts) parts.push(`Excerpt: ${row.excerpts}`);
  const text = parts.join('\n\n');
  return text.trim().slice(0, 8000);
}

async function getEmbeddings(texts) {
  if (!texts.length) return [];
  const trimmed = texts.map((t) => String(t).trim().slice(0, 8000));
  let res;
  try {
    res = await fetch(`${EMBEDDING_SERVICE_URL}/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ texts: trimmed }),
      signal: AbortSignal.timeout(120000),
    });
  } catch (err) {
    const hint = err.cause?.code === 'ECONNREFUSED'
      ? ` Is the embedding service running? Start it: cd embedding-service && node server.js (or: docker compose up -d embedding-service)`
      : '';
    throw new Error(`Embedding service at ${EMBEDDING_SERVICE_URL} unreachable: ${err.message}.${hint}`);
  }
  if (!res.ok) throw new Error(`Embedding service ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return data.embeddings || [];
}

async function main() {
  const client = await pool.connect();
  try {
    const { rows } = await client.query(
      `SELECT id, gutenberg_id, title, authors, subjects, bookshelves, summary, excerpts
       FROM gutenberg_catalog
       WHERE embedding IS NULL
       ORDER BY id`
    );
    if (rows.length === 0) {
      console.log('No catalog rows missing embeddings. Done.');
      return;
    }
    console.log(`Building search_text and embedding ${rows.length} catalog entries...`);
    let done = 0;
    for (let i = 0; i < rows.length; i += BATCH_SIZE) {
      const batch = rows.slice(i, i + BATCH_SIZE);
      const searchTexts = batch.map((r) => buildSearchText(r));
      const embeddings = await getEmbeddings(searchTexts);
      for (let j = 0; j < batch.length && j < embeddings.length; j++) {
        const row = batch[j];
        const searchText = searchTexts[j];
        const vectorStr = '[' + embeddings[j].join(',') + ']';
        await client.query(
          `UPDATE gutenberg_catalog SET search_text = $1, embedding = $2::vector WHERE id = $3`,
          [searchText, vectorStr, row.id]
        );
        done++;
      }
      console.log(`Embedded ${done}/${rows.length}`);
    }
    console.log('Done. Semantic search: GET /gutenberg/search?q=...');
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
