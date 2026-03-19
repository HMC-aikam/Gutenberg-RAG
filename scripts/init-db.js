#!/usr/bin/env node
/**
 * Create tables in the rag database. No psql needed.
 * Run: node scripts/init-db.js
 * Requires: Postgres running, and a database named "rag" (create it in Postgres.app or your Postgres tool if needed).
 */
require('dotenv').config();
const { Pool } = require('pg');
const fs = require('fs');
const path = require('path');

const pool = new Pool({
  host: process.env.PGHOST || 'localhost',
  port: parseInt(process.env.PGPORT || '5432', 10),
  user: process.env.PGUSER || 'rag',
  password: process.env.PGPASSWORD || 'rag_secret',
  database: process.env.PGDATABASE || 'rag',
});

const sqlPath = path.join(__dirname, 'init-db.sql');
const sql = fs.readFileSync(sqlPath, 'utf8');

async function main() {
  const client = await pool.connect();
  try {
    await client.query(sql);
    console.log('Tables created (or already existed).');
  } catch (err) {
    if (err.message.includes('extension "vector" does not exist')) {
      console.error('pgvector extension is not installed. Use Postgres with pgvector (e.g. Docker image pgvector/pgvector:pg16) or install pgvector for your Postgres.');
    } else if (err.code === 'ECONNREFUSED') {
      console.error('Cannot connect to Postgres. Is it running?');
    } else if (err.message.includes('database "rag" does not exist')) {
      console.error('Database "rag" does not exist. Create it first (e.g. in Postgres.app: create database rag).');
    } else {
      console.error(err.message);
    }
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

main();
