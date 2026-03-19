#!/usr/bin/env node
/**
 * Ingest a PDF (upload + chunks) then generate and store embeddings via the backend.
 * Usage: node scripts/ingest-and-embed.js <path-to.pdf>
 * Requires: Postgres, backend (port 3000), embedding service (backend calls it).
 */
require('dotenv').config();

const { spawnSync } = require('child_process');
const path = require('path');

const BACKEND_URL = (process.env.BACKEND_URL || 'http://localhost:3000').replace(/\/$/, '');

async function main() {
  const pdfPath = process.argv[2] || process.env.PDF_PATH;
  if (!pdfPath) {
    console.error('Usage: node scripts/ingest-and-embed.js <path-to.pdf>');
    process.exit(1);
  }

  const ingestScript = path.join(__dirname, 'ingest-pdf.js');
  console.log('Step 1: Ingest PDF (upload + chunks)...');
  const ingest = spawnSync(process.execPath, [ingestScript, pdfPath], {
    stdio: 'inherit',
    cwd: path.resolve(__dirname, '..'),
  });
  if (ingest.status !== 0) {
    process.exit(ingest.status || 1);
  }

  console.log('\nStep 2: Generate and store embeddings...');
  const res = await fetch(`${BACKEND_URL}/embed-chunks`, { method: 'POST' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error('Embed-chunks failed:', res.status, data.error || data);
    process.exit(1);
  }
  console.log('Result:', data);
  if (data.embedded !== undefined) {
    console.log(`Done. Embedded ${data.embedded} chunks, stored in DB.`);
  }
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
