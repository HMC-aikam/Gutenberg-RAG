#!/usr/bin/env node
/**
 * Ingest a PDF: extract text, store in documents.content, and chunk into chunks table.
 * No embeddings, no OpenAI. Raw text + chunks only.
 * Usage: node scripts/ingest-pdf.js <path-to.pdf>
 * Requires: Postgres (e.g. docker compose up -d)
 */
require('dotenv').config();

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const pdf = require('pdf-parse');
const { chunkText } = require('../lib/chunk-text');

const pool = new Pool({
  host: process.env.PGHOST || 'localhost',
  port: parseInt(process.env.PGPORT || '5432', 10),
  user: process.env.PGUSER || 'rag',
  password: process.env.PGPASSWORD || 'rag_secret',
  database: process.env.PGDATABASE || 'rag',
});

async function main() {
  const pdfPath = process.argv[2] || process.env.PDF_PATH;
  if (!pdfPath) {
    console.error('Usage: node scripts/ingest-pdf.js <path-to.pdf>');
    process.exit(1);
  }
  const resolved = path.resolve(pdfPath);
  if (!fs.existsSync(resolved)) {
    console.error('File not found:', resolved);
    process.exit(1);
  }

  console.log('Reading PDF:', resolved);
  const buffer = fs.readFileSync(resolved);
  const { text, numpages } = await pdf(buffer);
  if (!text || !text.trim()) {
    console.error('No text extracted from PDF.');
    process.exit(1);
  }
  console.log('Extracted text from', numpages, 'pages, length:', text.length);

  const docName = path.basename(resolved, path.extname(resolved));
  const chunks = chunkText(text.trim());
  console.log('Created', chunks.length, 'chunks');

  const client = await pool.connect();
  try {
    const docRes = await client.query(
      'INSERT INTO documents (name, content) VALUES ($1, $2) RETURNING id',
      [docName, text.trim()]
    );
    const documentId = docRes.rows[0].id;
    console.log('Inserted document id:', documentId);

    for (const { content, position } of chunks) {
      await client.query(
        'INSERT INTO chunks (document_id, content, position) VALUES ($1, $2, $3)',
        [documentId, content, position]
      );
    }
    console.log('Inserted', chunks.length, 'chunks. Document "' + docName + '" is in DB with chunks.');
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
