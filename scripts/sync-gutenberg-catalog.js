#!/usr/bin/env node
/**
 * Sync the full Project Gutenberg catalog from Gutendex: title, authors, subjects, bookshelves, summary.
 * Optionally fetch key excerpts (first ~1500 chars) per book for richer semantic search.
 *
 * Usage:
 *   node scripts/sync-gutenberg-catalog.js              # sync metadata + summaries (no excerpts)
 *   node scripts/sync-gutenberg-catalog.js --with-excerpts  # also fetch key excerpts (slower)
 *   node scripts/sync-gutenberg-catalog.js --from-page 90   # resume from page 90 (after timeout)
 *   node scripts/sync-gutenberg-catalog.js --dry-run     # print count only, no DB writes
 *
 * After sync, run: node scripts/embed-gutenberg-catalog.js (and start embedding service) to build search_text and embeddings.
 */
require('dotenv').config();

const { Pool } = require('pg');
const { fetchBookExcerpt } = require('../lib/gutenberg-fetch');

const pool = new Pool({
  host: process.env.PGHOST || 'localhost',
  port: parseInt(process.env.PGPORT || '5432', 10),
  user: process.env.PGUSER || 'rag',
  password: process.env.PGPASSWORD || 'rag_secret',
  database: process.env.PGDATABASE || 'rag',
});

const GUTENDEX_BASE = 'https://gutendex.com';
const REQUEST_DELAY_MS = parseInt(process.env.GUTENDEX_DELAY_MS || '1200', 10) || 1200; // 1.2s default; increase if 429
const GUTENBERG_FETCH_DELAY_MS = 1100;
const GUTENDEX_FETCH_TIMEOUT_MS = parseInt(process.env.GUTENDEX_FETCH_TIMEOUT_MS || '120000', 10) || 120000; // 2 min per request
const RATE_LIMIT_RETRY_WAIT_MS = 90000; // wait 90s on 429 then retry
const RATE_LIMIT_MAX_RETRIES = 5;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function extractAuthors(authors) {
  if (!Array.isArray(authors)) return [];
  return authors.map((a) => (a && a.name ? String(a.name).trim() : '')).filter(Boolean);
}

function extractStrings(arr) {
  if (!Array.isArray(arr)) return [];
  return arr.map((s) => String(s).trim()).filter(Boolean);
}

function extractSummary(summaries) {
  if (!Array.isArray(summaries) || summaries.length === 0) return null;
  const one = String(summaries[0] || '').trim();
  return one.length > 0 ? one : null;
}

const FETCH_MAX_RETRIES = 4; // retry same page on timeout or 429 (total attempts = 1 + this)

async function fetchPage(url) {
  const fullUrl = url.startsWith('http') ? url : `${GUTENDEX_BASE}${url}`;
  for (let attempt = 1; attempt <= FETCH_MAX_RETRIES; attempt++) {
    try {
      const res = await fetch(fullUrl, {
        headers: { 'User-Agent': 'RAG-gutenberg-catalog/1.0' },
        signal: AbortSignal.timeout(GUTENDEX_FETCH_TIMEOUT_MS),
      });
      if (res.status === 429) {
        const retryAfter = res.headers.get('Retry-After');
        const waitMs = retryAfter ? Math.min(parseInt(retryAfter, 10) * 1000, 300000) : RATE_LIMIT_RETRY_WAIT_MS;
        if (attempt < FETCH_MAX_RETRIES) {
          console.log(`\nRate limited (429). Waiting ${Math.round(waitMs / 1000)}s before retry ${attempt}/${FETCH_MAX_RETRIES}...`);
          await sleep(waitMs);
          continue;
        }
      }
      if (!res.ok) throw new Error(`Gutendex ${res.status}: ${fullUrl}`);
      return res.json();
    } catch (err) {
      const isTimeout = err.name === 'AbortError' || /timeout|aborted/i.test(err.message || '');
      if (isTimeout && attempt < FETCH_MAX_RETRIES) {
        console.log(`\nRequest timeout. Retrying in 15s (${attempt}/${FETCH_MAX_RETRIES})...`);
        await sleep(15000);
        continue;
      }
      throw err;
    }
  }
  throw new Error(`Gutendex failed: ${fullUrl} (gave up after ${FETCH_MAX_RETRIES} attempts)`);
}

function parseFromPage(argv) {
  const i = argv.indexOf('--from-page');
  if (i === -1 || !argv[i + 1]) return null;
  const n = parseInt(argv[i + 1], 10);
  return Number.isFinite(n) && n >= 1 ? n : null;
}

async function syncCatalog(dryRun = false, withExcerpts = false, startPage = null) {
  const client = await pool.connect();
  let nextUrl = startPage != null ? `/books/?page=${startPage}` : '/books/';
  let total = 0;
  let pageCount = startPage != null ? startPage - 1 : 0;

  try {
    while (nextUrl) {
      pageCount++;
      process.stdout.write(`Page ${pageCount} ... `);
      const data = await fetchPage(nextUrl);
      await sleep(REQUEST_DELAY_MS);

      const results = data.results || [];
      nextUrl = data.next || null;
      if (nextUrl && nextUrl.startsWith('http')) {
        try {
          const u = new URL(nextUrl);
          nextUrl = u.pathname + u.search;
        } catch (_) {}
      }

      const rows = [];
      for (const book of results) {
        const gutenbergId = book.id;
        if (!gutenbergId) continue;
        const title = (book.title || '').trim() || `Book ${gutenbergId}`;
        const authors = extractAuthors(book.authors);
        const subjects = extractStrings(book.subjects || []);
        const bookshelves = extractStrings(book.bookshelves || []);
        const languages = extractStrings(book.languages || []);
        const downloadCount = typeof book.download_count === 'number' ? book.download_count : null;
        const summary = extractSummary(book.summaries);

        let excerpts = null;
        if (withExcerpts && !dryRun) {
          excerpts = await fetchBookExcerpt(gutenbergId, 1500);
          await sleep(GUTENBERG_FETCH_DELAY_MS);
        }

        if (dryRun) {
          total++;
          continue;
        }
        rows.push([gutenbergId, title, authors, subjects, bookshelves, languages, downloadCount, summary, excerpts]);
      }

      if (rows.length > 0 && !dryRun) {
        const placeholders = rows.map((_, i) => {
          const o = i * 9;
          return `($${o + 1}, $${o + 2}, $${o + 3}, $${o + 4}, $${o + 5}, $${o + 6}, $${o + 7}, $${o + 8}, $${o + 9}, NOW())`;
        }).join(', ');
        const flat = rows.flatMap((r) => r);
        await client.query(
          `INSERT INTO gutenberg_catalog (gutenberg_id, title, authors, subjects, bookshelves, languages, download_count, summary, excerpts, updated_at)
           VALUES ${placeholders}
           ON CONFLICT (gutenberg_id) DO UPDATE SET
             title = EXCLUDED.title,
             authors = EXCLUDED.authors,
             subjects = EXCLUDED.subjects,
             bookshelves = EXCLUDED.bookshelves,
             languages = EXCLUDED.languages,
             download_count = EXCLUDED.download_count,
             summary = COALESCE(EXCLUDED.summary, gutenberg_catalog.summary),
             excerpts = COALESCE(EXCLUDED.excerpts, gutenberg_catalog.excerpts),
             updated_at = NOW()`,
          flat
        );
        total += rows.length;
      } else if (dryRun) {
        total += rows.length;
      }

      console.log(`${results.length} books (total: ${total})`);
      if (results.length === 0) break;
    }

    return { total, pages: pageCount };
  } finally {
    client.release();
    await pool.end();
  }
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const withExcerpts = process.argv.includes('--with-excerpts');
  const fromPage = parseFromPage(process.argv);
  if (dryRun) console.log('Dry run: no DB writes.\n');
  if (withExcerpts) console.log('With excerpts: fetching first ~1500 chars per book (slower).\n');
  if (fromPage) console.log(`Resuming from page ${fromPage}.\n`);

  console.log('Syncing Gutenberg catalog from Gutendex...\n');
  const { total, pages } = await syncCatalog(dryRun, withExcerpts, fromPage || undefined);
  console.log(`\nDone. ${total} books over ${pages} pages.${dryRun ? ' (no data written)' : ''}`);
  if (!dryRun) console.log('Next: run node scripts/embed-gutenberg-catalog.js (with embedding service) to build search_text and embeddings for semantic search.');
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
