# RAG Application

A full-stack **Retrieval-Augmented Generation (RAG)** application: ingest documents and data, retrieve relevant context, and generate answers using an LLM (Ollama) with your own data.

---

## Features

- **RAG Q&A** — Ask questions; answers use retrieved document chunks and (optionally) Project Gutenberg catalog.
- **Chat with sessions** — Multi-turn chat with saved session history per user.
- **Document ingestion** — PDF upload, static URL crawl (single URL only, HTML → text), and Google Drive (read-only) for one file or up to 20 files in a folder.
- **User auth** — Email/password signup and login. Sessions are cookie-based.
- **Admin-only tools** — Ingest (PDF, URL, Google Drive), status view, and Google OAuth. Non-admin users cannot access `/admin` or admin APIs and see clear error messages when they try.

---

## Tech Stack

- **Backend:** Node.js, Fastify, PostgreSQL (with pgvector), Ollama (LLM).
- **Embedding service:** Separate small service (Docker or local) that exposes `/embed` for text → vector.
- **Auth:** Session cookies; admin is determined by a fixed admin email (see RUN.md).

---

## Project Structure

```
├── server.js              # Main Fastify API and HTML pages (/, /ask, /chat, /admin)
├── lib/
│   ├── auth.js            # Password hashing, session cookie creation/verification
│   ├── chunk-text.js      # Text chunking for RAG
│   ├── html-to-text.js    # Fetch URL, strip HTML to plain text, normalize
│   ├── google-drive.js    # Google OAuth (read-only Drive), list/download files
│   ├── llm.js             # Ollama client for generation
│   ├── rag-query.js       # RAG search + catalog query
│   └── ...
├── scripts/
│   ├── test-crawl-and-ingest.js  # npm run test:crawl — crawl, normalize, Drive checks
│   ├── ingest-url.js      # CLI: ingest one URL (no embeddings; run embed-chunks after)
│   ├── ingest-pdf.js      # CLI: ingest one PDF (chunks only)
│   ├── ingest-and-embed.js # CLI: ingest PDF + embed chunks
│   └── ...
├── postgres/init/         # SQL migrations (documents, chunks, embeddings, users, oauth_connections, …)
├── embedding-service/     # Small service that runs the embedding model
├── react-app/             # Optional React frontend (Vite)
├── RUN.md                 # Step-by-step run instructions (minimal, full RAG, Gutenberg, Google)
└── package.json
```

---

## Getting Started

### Prerequisites

- Node.js (v18+)
- npm  
- For full RAG: Docker (Postgres + embedding service), Ollama installed and running

### Install and run (minimal)

```bash
npm install
npm start
```

Server listens at `http://localhost:3000`. You will be redirected to **/login**; there is no public home until you sign up and log in.

### First-time setup (database + auth)

1. Start Postgres and embedding service (see **RUN.md** for Docker commands).
2. Run migrations (see **RUN.md** for `postgres/init/*.sql` order, including `09-users-auth.sql` and `12-oauth.sql` for Google).
3. On first start, the server creates a default **admin user** (see RUN.md for email/password). All other users must **sign up** at `/signup`.
4. **Log in** at `/login`. After login, you can use:
   - **/** — Home with links to Ask, Chat, Gutenberg; **Admin** link only if you are admin.
   - **/ask** — Single-question RAG or catalog search.
   - **/chat** — Chat UI with sessions.
   - **/admin** — Only for admins; PDF ingest, URL ingest, Google Drive connect + ingest.

---

## Authentication and Admin

- **Users** sign up with email and password (min 6 characters). Passwords are hashed and stored.
- **Admin** is determined by a single configured email (e.g. `aikamsingh1000@gmail.com`). Only that user can:
  - Open **/admin** (ingest, status, Google Drive).
  - Call **POST /admin/ingest**, **POST /admin/ingest-url**, **GET /admin/google/list**, **POST /admin/google/ingest**, **GET /auth/google**, **GET /auth/google/status**.
- **Non-admin users** who try to access admin routes get:
  - **HTML:** Redirect to home with message: *"You do not have permission to access the admin area."*
  - **JSON (e.g. API):** `403 Forbidden` with `error: "Forbidden"`, `message: "This action is only available to administrators."`
- **Unauthenticated** requests to protected routes get `401 Unauthorized` (JSON) or redirect to **/login** (HTML).

---

## Document Ingestion

| Method        | Who     | How |
|---------------|--------|-----|
| **PDF**       | Admin  | Admin page: upload PDF → ingest + embed. Or CLI: `node scripts/ingest-pdf.js <file.pdf>` then `POST /embed-chunks`. |
| **URL**       | Admin  | Admin page: enter URL → crawl HTML, normalize text, chunk, embed. Or CLI: `node scripts/ingest-url.js <url>` then embed. |
| **Google Drive** | Admin | Admin: Connect Google Drive (OAuth, read-only scope), then ingest by **file ID** (one file) or **folder ID** (up to 20 supported files in that folder). Supported: PDF, text/plain, text/html, Google Docs, Google Sheets. |

Google Drive requires `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and redirect URI `http://localhost:3000/auth/google/callback` (or your `BASE_URL` + path). See **RUN.md**.

---

## Error Messages

The app returns explicit error messages so failures are not silent:

- **Auth:** "Unauthorized", "You must be logged in.", "Invalid email or password.", "That page is for administrators only."
- **Admin:** "Forbidden", "This action is only available to administrators."
- **Ingest:** "Invalid URL", "Too little text", "No file uploaded", "Unsupported file type", "Not connected to Google Drive", "Invalid file ID / folder ID", etc.
- **Google OAuth:** Admin page shows messages for `?error=google_config`, `google_denied`, `google_token` (e.g. misconfiguration, consent denied, token save failed).
- **Server errors:** 500 responses include a `message` and often a `hint` (e.g. "Check server logs.", "Start Ollama.").

---

## API Overview

| Endpoint | Auth | Description |
|----------|------|-------------|
| GET / | Yes | Home (links to Ask, Chat, Admin if admin). |
| GET /login, POST /auth/login | No | Login page and submit. |
| GET /signup, POST /auth/signup | No | Signup page and submit. |
| GET /auth/me | Yes | Current user (id, email, isAdmin). |
| GET /ask, POST /ask | Yes | RAG question or catalog search. |
| GET /chat | Yes | Chat UI. |
| POST /chat/sessions, GET /chat/sessions, … | Yes | Chat sessions API. |
| GET /admin | Admin | Admin page (ingest PDF, URL, Google Drive). |
| POST /admin/ingest | Admin | Upload PDF; ingest + embed. |
| POST /admin/ingest-url | Admin | Body `{ url }`; crawl URL, chunk, embed. |
| GET /admin/google/list | Admin | Query `folderId`; list Drive files. |
| POST /admin/google/ingest | Admin | Body `{ fileId }` or `{ folderId }`; ingest one source. |
| GET /auth/google | Admin | Redirect to Google OAuth. |
| GET /auth/google/callback | Admin | OAuth callback; save tokens, redirect to /admin. |
| GET /auth/google/status | Admin | `{ connected: true/false }`. |
| GET /status | No | Server, DB, embedding service, Ollama status. |
| GET /health | No | Uptime check. |
| POST /embed-chunks | No | Embed chunks that have no embedding yet (optional `?document=name` or `?document_id=id`). |

---

## Verification and scripts

- **`npm run test:crawl`** — Run before pushing: checks static HTML crawl (single URL only), text normalization, script/style filtering, chunking, and Google Drive read-only/safe IDs. Live URL fetch is skipped by default.
- **`npm run test:crawl:live`** — Same as above plus a live fetch to a URL (default https://example.com); requires network.
- **`npm run ingest:url`** — CLI: `node scripts/ingest-url.js <url>` to ingest one URL (crawl + chunk + DB); then run `POST /embed-chunks` or use Admin “Ingest URL” to embed.

## More detail

- **RUN.md** — Step-by-step: minimal run, full RAG, Gutenberg catalog sync/embed, URL ingest, Google Drive setup, verification commands, and quick reference table.
- **Health:** `GET /health` for uptime; `GET /status` for component status (database, embedding service, Ollama).

---

## License

See repository.
