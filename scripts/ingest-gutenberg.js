#!/usr/bin/env node
/**
 * Ingest Project Gutenberg ebooks: fetch plain text, chunk, store in DB (no full content = less storage).
 * Embeddings are created separately via POST /embed-chunks (run backend + embedding service).
 *
 * Usage:
 *   node scripts/ingest-gutenberg.js 1342 11 84          # ingest by book ID(s)
 *   node scripts/ingest-gutenberg.js --list 50            # ingest first 50 books from Gutendex (plain-text)
 *   node scripts/ingest-gutenberg.js --ids-file ids.txt  # one Gutenberg ID per line
 *
 * Storage: documents.content is left NULL for Gutenberg books; only chunks are stored for retrieval.
 * Requires: Postgres. Optional: BACKEND_URL for later embedding (or run embed-chunks manually).
 */
require('dotenv').config();

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { chunkText } = require('../lib/chunk-text');

const pool = new Pool({
  host: process.env.PGHOST || 'localhost',
  port: parseInt(process.env.PGPORT || '5432', 10),
  user: process.env.PGUSER || 'rag',
  password: process.env.PGPASSWORD || 'rag_secret',
  database: process.env.PGDATABASE || 'rag',
});

const GUTENBERG_CACHE = 'https://www.gutenberg.org/cache/epub';
const GUTENBERG_FILES = 'https://www.gutenberg.org/files';
const GUTENDEX_URL = 'https://gutendex.com/books';
const REQUEST_DELAY_MS = 1100; // be nice to Gutenberg

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** Strip common Gutenberg header/footer to improve chunk quality */
function stripGutenbergBoilerplate(text) {
  if (!text || typeof text !== 'string') return '';
  let out = text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
  const startMarkers = [
    '\n*** START OF',
    '\n*** START OF THIS PROJECT GUTENBERG',
    '\n*END THE SMALL PRINT',
  ];
  const endMarkers = [
    '\n*** END OF THIS PROJECT GUTENBERG',
    '\n*** END OF THE PROJECT GUTENBERG',
    '\n*** END OF',
  ];
  for (const m of startMarkers) {
    const i = out.indexOf(m);
    if (i !== -1) out = out.slice(i + 1).replace(/^\s*\S[^\n]*\n?/, '').trimStart();
  }
  for (const m of endMarkers) {
    const i = out.indexOf(m);
    if (i !== -1) out = out.slice(0, i).trim();
  }
  return out.trim();
}

/** Fetch plain text for a Gutenberg book ID. Tries cache first, then files. */
async function fetchBookText(id) {
  const idStr = String(id).trim();
  const urls = [
    `${GUTENBERG_CACHE}/${idStr}/pg${idStr}.txt`,
    `${GUTENBERG_FILES}/${idStr}/${idStr}-0.txt`,
    `${GUTENBERG_FILES}/${idStr}/${idStr}.txt`,
  ];
  for (const url of urls) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'RAG-ingest/1.0 (https://example.com)' },
        signal: AbortSignal.timeout(60000),
      });
      if (res.ok) {
        const text = await res.text();
        if (text && text.length > 100) return stripGutenbergBoilerplate(text);
      }
    } catch (e) {
      // try next URL
    }
  }
  return null;
}

/** Get book IDs from Gutendex (plain-text books only), paginated. */
async function fetchBookIdsFromGutendex(maxBooks = 100) {
  const ids = [];
  let page = 1;
  const perPage = 32;
  while (ids.length < maxBooks) {
    const url = `${GUTENDEX_URL}/?mime_type=text%2Fplain&page=${page}`;
    let data;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) break;
      data = await res.json();
    } catch (e) {
      console.warn('Gutendex fetch failed:', e.message);
      break;
    }
    const results = data.results || [];
    if (results.length === 0) break;
    for (const b of results) {
      if (b.id && ids.length < maxBooks) ids.push(b.id);
    }
    if (results.length < perPage) break;
    page++;
    await sleep(REQUEST_DELAY_MS);
  }
  return ids;
}

/** Ingest one book: insert document (no content) + chunks. Skip if already present by source_id. */
async function ingestOne(client, bookId, text, docName) {
  const name = docName || `gutenberg-${bookId}`;
  const chunks = chunkText(text, { chunkSize: 800, chunkOverlap: 100 });
  if (chunks.length === 0) return { skipped: false, chunks: 0, reason: 'no chunks' };

  const existing = await client.query(
    `SELECT id FROM documents WHERE source_type = 'gutenberg' AND source_id = $1`,
    [String(bookId)]
  );
  if (existing.rows.length > 0) {
    return { skipped: true, chunks: 0, documentId: existing.rows[0].id };
  }

  const docRes = await client.query(
    `INSERT INTO documents (name, content, source_type, source_id)
     VALUES ($1, NULL, 'gutenberg', $2) RETURNING id`,
    [name, String(bookId)]
  );
  const documentId = docRes.rows[0].id;
  for (const { content, position } of chunks) {
    await client.query(
      'INSERT INTO chunks (document_id, content, position) VALUES ($1, $2, $3)',
      [documentId, content, position]
    );
  }
  return { skipped: false, chunks: chunks.length, documentId };
}

async function main() {
  const argv = process.argv.slice(2);
  let bookIds = [];

  if (argv.length === 0) {
    console.error(`Usage:
  node scripts/ingest-gutenberg.js <id> [id ...]     ingest by Gutenberg ID(s)
  node scripts/ingest-gutenberg.js --list [N]         ingest first N books from Gutendex (default 20)
  node scripts/ingest-gutenberg.js --ids-file <path> one ID per line`);
    process.exit(1);
  }

  if (argv[0] === '--list') {
    const max = Math.min(parseInt(argv[1] || '20', 10) || 20, 500);
    console.log('Fetching up to', max, 'book IDs from Gutendex (plain-text only)...');
    bookIds = await fetchBookIdsFromGutendex(max);
    console.log('Got', bookIds.length, 'IDs');
  } else if (argv[0] === '--ids-file') {
    const filePath = argv[1] || process.env.GUTENBERG_IDS_FILE;
    if (!filePath || !fs.existsSync(filePath)) {
      console.error('Missing or invalid --ids-file path');
      process.exit(1);
    }
    const content = fs.readFileSync(filePath, 'utf8');
    bookIds = content
      .split(/\n/)
      .map((l) => l.replace(/#.*/, '').trim())
      .filter((id) => /^\d+$/.test(id));
    console.log('Loaded', bookIds.length, 'IDs from', filePath);
  } else {
    bookIds = argv.filter((a) => /^\d+$/.test(a));
    if (bookIds.length === 0) {
      console.error('Provide at least one numeric Gutenberg book ID');
      process.exit(1);
    }
  }

  const client = await pool.connect();
  let ingested = 0;
  let skipped = 0;
  let failed = 0;
  try {
    for (let i = 0; i < bookIds.length; i++) {
      const id = bookIds[i];
      process.stdout.write(`[${i + 1}/${bookIds.length}] ${id} ... `);
      const text = await fetchBookText(id);
      await sleep(REQUEST_DELAY_MS);
      if (!text) {
        console.log('no text');
        failed++;
        continue;
      }
      const title = text.slice(0, 80).replace(/\n/g, ' ').trim();
      const docName = title.length > 60 ? `gutenberg-${id}` : `${title} (${id})`;
      const result = await ingestOne(client, id, text, docName);
      if (result.skipped) {
        console.log('skipped (already in DB)');
        skipped++;
      } else {
        console.log(result.chunks, 'chunks');
        ingested++;
      }
    }
  } finally {
    client.release();
    await pool.end();
  }

  console.log('\nDone. Ingested:', ingested, 'Skipped:', skipped, 'Failed:', failed);
  console.log('Run embedding for new chunks: POST /embed-chunks (backend + embedding service must be running).');
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
