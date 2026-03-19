#!/usr/bin/env node
/**
 * Ingest a static HTML URL: fetch, extract text, normalize, chunk, store in documents + chunks.
 * No embeddings (run embed-chunks after, or use admin "Ingest URL" which does both).
 * Usage: node scripts/ingest-url.js <url>
 */
require('dotenv').config();

const { Pool } = require('pg');
const { crawlUrl } = require('../lib/html-to-text');
const { chunkText } = require('../lib/chunk-text');

const pool = new Pool({
  host: process.env.PGHOST || 'localhost',
  port: parseInt(process.env.PGPORT || '5432', 10),
  user: process.env.PGUSER || 'rag',
  password: process.env.PGPASSWORD || 'rag_secret',
  database: process.env.PGDATABASE || 'rag',
});

function slugFromUrl(url) {
  try {
    const u = new URL(url);
    let name = u.hostname.replace(/^www\./, '') + (u.pathname === '/' ? '' : u.pathname.replace(/\//g, '_'));
    if (name.length > 200) name = name.slice(0, 200);
    return name.replace(/[^a-zA-Z0-9_.-]/g, '_') || 'url';
  } catch (_) {
    return 'url_' + Date.now();
  }
}

async function main() {
  const url = process.argv[2] || process.env.INGEST_URL;
  if (!url || !url.startsWith('http')) {
    console.error('Usage: node scripts/ingest-url.js <url>');
    process.exit(1);
  }

  console.log('Fetching:', url);
  const { text } = await crawlUrl(url, { timeout: 30000 });
  if (!text || text.length < 50) {
    console.error('Too little text extracted (or fetch failed).');
    process.exit(1);
  }
  console.log('Extracted text length:', text.length);

  const docName = slugFromUrl(url);
  const chunks = chunkText(text);
  console.log('Chunks:', chunks.length);

  const client = await pool.connect();
  try {
    const existing = await client.query(
      'SELECT id FROM documents WHERE source_type = $1 AND source_id = $2',
      ['url', url]
    );
    let documentId;
    if (existing.rows.length > 0) {
      documentId = existing.rows[0].id;
      await client.query('DELETE FROM chunks WHERE document_id = $1', [documentId]);
      await client.query('UPDATE documents SET name = $1, content = $2 WHERE id = $3', [docName, text, documentId]);
    } else {
      const docRes = await client.query(
        'INSERT INTO documents (name, content, source_type, source_id) VALUES ($1, $2, $3, $4) RETURNING id',
        [docName, text, 'url', url]
      );
      documentId = docRes.rows[0].id;
    }
    for (const { content, position } of chunks) {
      await client.query(
        'INSERT INTO chunks (document_id, content, position) VALUES ($1, $2, $3)',
        [documentId, content, position]
      );
    }
    console.log('Document id:', documentId, 'chunks:', chunks.length);
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
