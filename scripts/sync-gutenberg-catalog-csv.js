#!/usr/bin/env node
/**
 * Fast sync of the full Gutenberg catalog from Project Gutenberg's official CSV (~5MB gz).
 * One download + stream parse + bulk insert. No rate limits, finishes in minutes.
 *
 * Usage:
 *   node scripts/sync-gutenberg-catalog-csv.js
 *   node scripts/sync-gutenberg-catalog-csv.js --url https://...  # custom CSV URL
 *
 * CSV has: Text#, Type, Issued, Title, Language, Authors, Subjects, LoCC, Bookshelves
 * Summary and excerpts are not in the CSV (use Gutendex sync for those if needed).
 */
require('dotenv').config();

const { Pool } = require('pg');
const { gunzipSync } = require('zlib');
const { parse } = require('csv-parse/sync');

const pool = new Pool({
  host: process.env.PGHOST || 'localhost',
  port: parseInt(process.env.PGPORT || '5432', 10),
  user: process.env.PGUSER || 'rag',
  password: process.env.PGPASSWORD || 'rag_secret',
  database: process.env.PGDATABASE || 'rag',
});

const PG_CATALOG_CSV_URL = process.env.PG_CATALOG_CSV_URL || 'https://www.gutenberg.org/cache/epub/feeds/pg_catalog.csv.gz';
const BATCH_SIZE = 1000;

function toArray(val) {
  if (val == null || String(val).trim() === '') return [];
  return String(val)
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseCsvChunk(buffer) {
  return parse(buffer, {
    columns: true,
    skip_empty_lines: true,
    relax_column_count: true,
    trim: true,
    bom: true,
  });
}

async function downloadAndStream(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'RAG-gutenberg-catalog/1.0' },
    signal: AbortSignal.timeout(300000),
  });
  if (!res.ok) throw new Error(`Download failed ${res.status}: ${url}`);
  return res.body;
}

async function main() {
  const customUrl = process.argv.includes('--url') && process.argv[process.argv.indexOf('--url') + 1];
  const url = customUrl || PG_CATALOG_CSV_URL;
  console.log('Downloading', url, '...');
  const body = await downloadAndStream(url);
  const reader = body.getReader();
  let buffer = Buffer.alloc(0);
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer = Buffer.concat([buffer, value]);
  }
  console.log('Downloaded', Math.round(buffer.length / 1024 / 1024 * 10) / 10, 'MB');
  let data = buffer;
  if (url.endsWith('.gz')) {
    data = gunzipSync(buffer);
    console.log('Decompressed to', Math.round(data.length / 1024 / 1024 * 10) / 10, 'MB');
  }
  const text = (typeof data === 'string' ? data : data.toString('utf-8')).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const rows = parseCsvChunk(text);
  console.log('Parsed', rows.length, 'rows');

  const client = await pool.connect();
  let inserted = 0;
  const placeholdersPerRow = 9;
  try {
    for (let i = 0; i < rows.length; i += BATCH_SIZE) {
      const batch = rows.slice(i, i + BATCH_SIZE);
      const values = [];
      for (const row of batch) {
        const id = parseInt(row['Text#'] || row['Text'] || '0', 10);
        if (!id || isNaN(id)) continue;
        const title = (row.Title || '').trim() || `Book ${id}`;
        const authors = toArray(row.Authors);
        const subjects = toArray(row.Subjects);
        const bookshelves = toArray(row.Bookshelves);
        const lang = (row.Language || '').trim() || null;
        const languages = lang ? [lang] : [];
        values.push([id, title, authors, subjects, bookshelves, languages, null, null, null]);
      }
      if (values.length === 0) continue;
      const placeholders = values.map((_, vi) => {
        const o = vi * placeholdersPerRow;
        return `($${o + 1}, $${o + 2}, $${o + 3}, $${o + 4}, $${o + 5}, $${o + 6}, $${o + 7}, $${o + 8}, $${o + 9}, NOW())`;
      }).join(', ');
      const flat = values.flat();
      await client.query(
        `INSERT INTO gutenberg_catalog (gutenberg_id, title, authors, subjects, bookshelves, languages, download_count, summary, excerpts, updated_at)
         VALUES ${placeholders}
         ON CONFLICT (gutenberg_id) DO UPDATE SET
           title = EXCLUDED.title,
           authors = EXCLUDED.authors,
           subjects = EXCLUDED.subjects,
           bookshelves = EXCLUDED.bookshelves,
           languages = EXCLUDED.languages,
           updated_at = NOW()`,
        flat
      );
      inserted += values.length;
      process.stdout.write(`\rInserted ${inserted} / ${rows.length}`);
    }
    console.log('\nDone.', inserted, 'books in catalog.');
    console.log('Run: npm run embed:gutenberg-catalog (with embedding service) to build embeddings for semantic search.');
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
