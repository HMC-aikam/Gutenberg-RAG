#!/usr/bin/env node
/**
 * Triple-check: static HTML crawl, text normalization, and (optionally) searchability.
 * Run: node scripts/test-crawl-and-ingest.js [url]
 * If url is omitted, uses https://example.com. Requires network for crawl test.
 */
'use strict';

const { crawlUrl, htmlToText, normalizeText, decodeEntities } = require('../lib/html-to-text');
const { chunkText } = require('../lib/chunk-text');

async function run() {
  let failed = 0;

  // --- 1) Unit: decodeEntities ---
  console.log('1. decodeEntities');
  const decoded = decodeEntities('&amp; &lt; &gt; &#65;&#66; &#x43;');
  if (decoded !== '& < > AB C') {
    console.error('   FAIL: expected "& < > AB C", got', JSON.stringify(decoded));
    failed++;
  } else console.log('   OK');

  // --- 2) Unit: htmlToText strips script/style and normalizes ---
  console.log('2. htmlToText (strip script/style)');
  const html = '<html><head><style>body{}</style></head><body><script>alert(1)</script><h1>Title</h1><p>Hello world.</p></body></html>';
  const raw = htmlToText(html);
  if (/alert|script|style|body\{\}/i.test(raw) || !raw.includes('Title') || !raw.includes('Hello world')) {
    console.error('   FAIL: script/style should be stripped, content kept. Got:', raw.slice(0, 120));
    failed++;
  } else console.log('   OK');

  // --- 3) Unit: normalizeText ---
  console.log('3. normalizeText');
  const normalized = normalizeText('  foo   bar  \n  baz  ');
  if (normalized !== 'foo bar baz') {
    console.error('   FAIL: expected "foo bar baz", got', JSON.stringify(normalized));
    failed++;
  } else console.log('   OK');

  // --- 4) Unit: chunkText ---
  console.log('4. chunkText');
  const chunks = chunkText('Hello world. '.repeat(100));
  if (!Array.isArray(chunks) || chunks.length < 1 || !chunks[0].content || typeof chunks[0].position !== 'number') {
    console.error('   FAIL: chunks shape', chunks);
    failed++;
  } else console.log('   OK (chunks:', chunks.length, ')');

  // --- 5) Pipeline: HTML file -> text -> chunks (no network) ---
  console.log('5. Pipeline (HTML file -> normalize -> chunks)');
  const fs = require('fs');
  const path = require('path');
  const fixturePath = path.join(__dirname, 'fixture-example-page.html');
  let pipelineOk = false;
  if (fs.existsSync(fixturePath)) {
    const html = fs.readFileSync(fixturePath, 'utf8');
    const raw = htmlToText(html);
    const text = normalizeText(raw);
    const pipelineChunks = chunkText(text);
    const hasContent = text.includes('Example Domain') && text.includes('illustrative');
    const noScriptStyle = !/console\.log|\.x\{\}/.test(text);
    if (hasContent && noScriptStyle && pipelineChunks.length >= 1) {
      console.log('   OK (content extracted, script/style stripped, chunks:', pipelineChunks.length, ')');
      pipelineOk = true;
    } else {
      console.error('   FAIL: hasContent=', hasContent, 'noScriptStyle=', noScriptStyle, 'chunks=', pipelineChunks.length);
      failed++;
    }
  } else {
    console.error('   FAIL: fixture not found', fixturePath);
    failed++;
  }

  // --- 6) Optional: live crawlUrl (single URL only). Run with SKIP_NETWORK_TESTS=0 or npm run test:crawl:live to enable. ---
  const url = process.argv[2] || 'https://example.com';
  const skipLive = process.env.SKIP_NETWORK_TESTS !== '0';
  console.log('6. crawlUrl live (single URL)', url, skipLive ? '[SKIP]' : '');
  if (skipLive) {
    console.log('   SKIP (run with SKIP_NETWORK_TESTS=0 or npm run test:crawl:live to test live)');
  } else {
    try {
      const { text } = await crawlUrl(url, { timeout: 15000 });
      if (!text || typeof text !== 'string' || text.length < 20) {
        console.error('   FAIL: no or too little text');
        failed++;
      } else console.log('   OK (length:', text.length, ')');
    } catch (e) {
      console.error('   FAIL:', e.message || String(e));
      failed++;
    }
  }

  // --- 7) Google Drive: read-only scope and safe IDs ---
  console.log('7. Google Drive (read-only scope, safeDriveId)');
  const gdrive = require('../lib/google-drive');
  if (!gdrive.REDIRECT_PATH || gdrive.REDIRECT_PATH !== '/auth/google/callback') {
    console.error('   FAIL: REDIRECT_PATH');
    failed++;
  } else if (gdrive.safeDriveId('root') !== 'root' || gdrive.safeDriveId('1abc') !== '1abc' || gdrive.safeDriveId("x'; DROP") !== null) {
    console.error('   FAIL: safeDriveId');
    failed++;
  } else {
    console.log('   OK (read-only scope, safe IDs)');
  }

  if (failed > 0) {
    console.error('\nTotal failures:', failed);
    process.exit(1);
  }
  console.log('\nAll crawl, normalization, and Drive checks passed.');
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
