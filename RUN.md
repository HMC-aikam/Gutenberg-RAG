# Step-by-step: run from the command line

## Option A – Minimal (LLM only, no database)

Good for testing the server and Ollama. Only `/prompt` and `/status` work.

**1. Open Terminal** (Applications → Utilities → Terminal, or Cmd+Space → “Terminal”).

**2. Go to the project folder:**
```bash
cd /Users/aikum/Downloads/New-folder-master
```

**3. Install dependencies (once):**
```bash
npm install
```

**4. Start Ollama**  
Open the **Ollama** app from Applications (so it’s running in the background).

**5. Start the backend:**
```bash
node server.js
```
Leave this terminal open. You should see something like: `Server listening at http://0.0.0.0:3000`.

**6. In a new Terminal tab/window, check status:**
```bash
curl http://localhost:3000/status
```

**7. Try the static prompt:**
```bash
curl http://localhost:3000/prompt
```

**8. In the browser:**  
Open **http://localhost:3000** and use the links there.

To stop the server: in the terminal where `node server.js` is running, press **Ctrl+C**.

---

## Option B – Full RAG (with database and embeddings)

You need **Docker** installed. If you don’t have it, use Option A only.

**1. Open Terminal.**

**2. Go to the project folder:**
```bash
cd /Users/aikum/Downloads/New-folder-master
```

**3. Start Postgres and the embedding service:**
```bash
docker compose up -d postgres embedding-service
```
Wait ~30–60 seconds for the embedding service to load the model (first time).

**4. Start Ollama**  
Open the **Ollama** app from Applications.

**5. Start the backend:**
```bash
npm install
node server.js
```
Leave this terminal open.

**6. Check status:**
```bash
curl http://localhost:3000/status
```
You want `database: "ok"` and `ollama: "ok"`. `ollama` is required for `/prompt` and `/ask`.

**7. Try the static prompt:**
```bash
curl http://localhost:3000/prompt
```

**8. Try RAG (ask a question):**
```bash
curl "http://localhost:3000/ask?q=How+many+primes+are+there"
```

**9. Open in browser:**  
**http://localhost:3000**

To stop: **Ctrl+C** in the terminal running `node server.js`. Then:
```bash
docker compose down
```

---

## Option C – Project Gutenberg: catalog + semantic search + optional full-text

**Stored per book:** Structured metadata (title, author, category, Gutenberg ID) plus **summary** and optional **key excerpts**. A single **embedding** per book is built from: title + author + categories + summary + excerpts, so users can do **semantic search** for book discovery and recommendations (e.g. “sad Victorian novels” or “books like Pride and Prejudice”) as well as find specific books.

**1. Apply migrations** (once per DB). If the DB already existed before these were added, run manually (Docker only runs `postgres/init/*.sql` on first create):
```bash
PGPASSWORD=rag_secret psql -h localhost -U rag -d rag -f postgres/init/04-documents-source.sql
PGPASSWORD=rag_secret psql -h localhost -U rag -d rag -f postgres/init/05-gutenberg-catalog.sql
PGPASSWORD=rag_secret psql -h localhost -U rag -d rag -f postgres/init/06-gutenberg-catalog-embedding.sql
PGPASSWORD=rag_secret psql -h localhost -U rag -d rag -f postgres/init/08-chat-sessions.sql
PGPASSWORD=rag_secret psql -h localhost -U rag -d rag -f postgres/init/09-users-auth.sql
PGPASSWORD=rag_secret psql -h localhost -U rag -d rag -f postgres/init/12-oauth.sql
```
If using Docker and no local psql: `docker exec -i rag-postgres psql -U rag -d rag < postgres/init/05-gutenberg-catalog.sql` (and same for 06, 12).

**Auth (users + chat per user):** Migration `09-users-auth.sql` adds a `users` table and `user_id` on `chat_sessions`. On first start the server creates an **admin user** (email: `aikamsingh1000@gmail.com`, password: `Waheguru13`). Other users can **sign up** at `/signup`. Everyone must **log in** at `/login` to use `/`, `/ask`, and `/chat`; chat sessions are scoped per user. **Admin only:** log in with the admin email to see the **Admin** link; open `/admin` to view **status**, **ingest PDF**, **ingest URL** (static HTML crawl), and **Google Drive** (read-only: connect with OAuth, then ingest one file or one folder).

**Google Drive (read-only):** Optional. Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` (from Google Cloud Console), enable the Drive API, and add redirect URI `http://localhost:3000/auth/google/callback` (or your `BASE_URL` + `/auth/google/callback`). Then in Admin click **Connect Google Drive**, authorize, and use **Ingest** with a file ID or folder ID (use **List root folder** to see IDs). Supported: PDF, plain text, HTML, Google Docs (exported as text), Google Sheets (CSV).

**Testing non-admin access:** Sign up a second user at `/signup` and log in. Open `/admin` — you should be redirected to home with the message *"You do not have permission to access the admin area."* Call `GET /auth/me` to see `isAdmin: false`. Admin API calls (e.g. `POST /admin/ingest-url` without an admin session) return `403 Forbidden` with a clear message. All errors are explicit (no silent failures); see README for error message details.

**2. Sync the full Gutenberg catalog**

**Fast (recommended for 70k+ books):** One download of Project Gutenberg’s official CSV (~5 MB gz), then bulk insert. No rate limits; finishes in a few minutes. No summaries (use Gutendex sync later for a subset if needed).
```bash
npm run sync:gutenberg-catalog:csv
```

**Alternative (Gutendex API):** Metadata + summaries; slower and rate-limited (use if you need summaries without fetching book text).
```bash
npm run sync:gutenberg-catalog
```
With key excerpts (first ~1500 chars per book; much slower):
```bash
npm run sync:gutenberg-catalog -- --with-excerpts
```

**3. Embed the catalog** (embedding service must be running). Builds `search_text` and one vector per book:
```bash
npm run embed:gutenberg-catalog
```

**4. Semantic search / book recommendations** (backend running):
```bash
curl "http://localhost:3000/gutenberg/search?q=romantic+novel+with+strong+heroine&k=10"
```
Returns books ranked by similarity to the query. Also use the catalog API:
- `GET /gutenberg/categories` — list subjects and bookshelves
- `GET /gutenberg/books?subject=...` — list by category
- `GET /gutenberg/search?q=...` — semantic search for discovery

**5. (Optional) Ingest full book contents** (only for books you want to full-text search; Postgres must be running):

By book ID(s):
```bash
npm run ingest:gutenberg -- 1342 11 84
```
*(1342 = Pride and Prejudice, 11 = Alice in Wonderland, 84 = Frankenstein.)*

First N books from Gutendex (plain-text catalog):
```bash
npm run ingest:gutenberg -- --list 50
```

From a file (one Gutenberg ID per line):
```bash
npm run ingest:gutenberg -- --ids-file data/gutenberg-ids.txt
```

**6. Generate embeddings (for full-text RAG)** (backend + embedding service must be running):
```bash
curl -X POST "http://localhost:3000/embed-chunks"
```
Embeddings are done in **batches of 32** to reduce round-trips. To embed only chunks from a specific document:
```bash
curl -X POST "http://localhost:3000/embed-chunks?document=Pride%20and%20Prejudice%20(1342)"
```

**6. Ask questions** (same as Option B):
```bash
curl "http://localhost:3000/ask?q=What+does+Elizabeth+Bennet+think+of+Mr+Darcy"
```
Use `?document=Book Name` to restrict the search to one book.

**Summary:** Sync catalog (metadata + summary ± excerpts) → embed catalog (one vector per book) → semantic search with `/gutenberg/search?q=...` for recommendations. Optionally ingest full text of chosen books and use `/ask?document=...` for in-book Q&A.

---

## Verification (crawl, normalize, OAuth, Drive)

**1. Crawl and normalization (no network required)**  
Run the test script to verify static HTML handling, text normalization, chunking, and Drive read-only/safe IDs:
```bash
npm run test:crawl
```
This checks: entity decoding, script/style stripping, normalizeText, chunkText, HTML→text pipeline with a local fixture, and Google Drive safeDriveId + redirect path. Live URL crawl is skipped by default. To test a real URL (requires network):
```bash
npm run test:crawl:live
# or: SKIP_NETWORK_TESTS=0 node scripts/test-crawl-and-ingest.js https://example.com
```

**2. Website content searchable**  
With server, Postgres, and embedding service running: ingest one URL (Admin → Ingest URL, or CLI below), then embed, then ask a question that should match the page.
```bash
node scripts/ingest-url.js https://example.com
curl -X POST http://localhost:3000/embed-chunks
# Then in browser (logged in): /ask and ask e.g. "What is example.com for?"
```
Admin “Ingest URL” does crawl + chunk + embed in one step; the CLI only does crawl + chunk (you must run embed-chunks after).

**3. Google Drive: one file ingest**  
Only one URL is ever crawled per request; no multi-page crawl. For Drive: connect in Admin (OAuth with read-only scope), click “List root folder” to get file IDs, then submit a **file ID** to ingest a single file, or a **folder ID** to ingest up to 20 supported files in that folder (PDF, text, HTML, Google Docs, Sheets). Permissions: we use only `drive.readonly`; no create/update/delete.

---

## Quick reference

| What you want        | Command / URL |
|----------------------|----------------|
| Start server         | `node server.js` |
| Check what’s running | `curl http://localhost:3000/status` |
| Static LLM reply     | `curl http://localhost:3000/prompt` |
| Ask a question (RAG)  | `curl "http://localhost:3000/ask?q=your+question"` |
| Chat with sessions (saved history) | **http://localhost:3000/chat** |
| Sync Gutenberg catalog **fast** (CSV, 70k+ books)     | `npm run sync:gutenberg-catalog:csv` |
| Sync Gutenberg catalog (Gutendex: metadata + summary) | `npm run sync:gutenberg-catalog` or `--with-excerpts` |
| Embed catalog for semantic search     | `npm run embed:gutenberg-catalog` |
| Semantic book search / recommendations | `curl "http://localhost:3000/gutenberg/search?q=..."` |
| List categories                      | `curl http://localhost:3000/gutenberg/categories` |
| List books in category                | `curl "http://localhost:3000/gutenberg/books?subject=Science%20Fiction"` |
| Ingest Gutenberg book content (by ID)  | `npm run ingest:gutenberg -- 1342 11` |
| Embed new chunks (full-text RAG)     | `curl -X POST http://localhost:3000/embed-chunks` |
| Ingest URL (static HTML)              | Admin → Ingest URL, or `curl -X POST -H "Cookie:..." http://localhost:3000/admin/ingest-url -d '{"url":"https://..."}'` |
| Google Drive (OAuth + ingest one source) | Admin → Connect Google Drive → Ingest (file ID or folder ID) |
| Open in browser      | **http://localhost:3000** |
| Stop server          | Ctrl+C in the server terminal |
