/**
 * RAG (Retrieval-Augmented Generation) query pipeline.
 *
 * Flow:
 *   1. User question → embed via embedding service
 *   2. Retrieve: document chunks (by vector similarity) + Gutenberg catalog books (by vector similarity)
 *   3. Build prompt: context (chunks + catalog list) + question
 *   4. LLM generates answer from prompt
 *   5. Prepend explicit "Yes/No, Project Gutenberg has/does not have books by [author]." when applicable
 *
 * Two entry points:
 *   - runCatalogOnlyQuery: fast path for book/author searches (no LLM; catalog search only)
 *   - runRagQuery: full path (chunks + catalog → prompt → LLM → answer)
 */

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_CHUNKS_K = 5;
const MAX_CHUNKS_K = 30;
const CATALOG_BOOKS_IN_PROMPT = 10;
const CATALOG_FAST_PATH_LIMIT = 12;
const MAX_CATALOG_SEARCH_LIMIT = 20;

// ---------------------------------------------------------------------------
// Prompt template (Context + Question → LLM generates Answer)
// ---------------------------------------------------------------------------

const PROMPT_TEMPLATE = `You are a helpful assistant. Use ONLY the context below to answer the question. The context may include (1) numbered excerpts from ingested documents (PDFs/documents the user has uploaded) and (2) a list of books from the Project Gutenberg catalog.

CRITICAL rules:
- FACTUAL / GENERAL questions (e.g. "is pi transcendental?", "what is X?", "explain Y"): Answer from the **document excerpts** (the numbered [1], [2], ... chunks) only. Those excerpts are from the user's ingested documents. Do NOT use the "Books in Project Gutenberg catalog" for such questions—the catalog is only titles/authors, not book content. If the context has no numbered excerpts (only "No context retrieved" or only the catalog), say you don't have that information in the ingested documents. If the excerpts don't contain the answer, say so; do not fall back to the catalog.
- BOOK / AUTHOR discovery questions (e.g. "vampire novels", "books by Jane Austen", "do you have Camus?"): Use the "Books in Project Gutenberg catalog" section to list or recommend books. For a NAMED author: state first whether that author is in the catalog, then list books or recommendations as appropriate. Do not invent an author and say "we don't have books by X" unless the user asked for that author by name.
- Never say "the context does not state"; for missing authors say "Project Gutenberg does not have [X]." Give a direct, concise answer.

Context:
{{CONTEXT}}

Question: {{QUESTION}}

Answer:`;

// ---------------------------------------------------------------------------
// Author/topic extraction and catalog check (for prepending explicit Yes/No)
// ---------------------------------------------------------------------------

/**
 * Try to extract an author or topic name from the question (e.g. "books by Jane Austen" → "Jane Austen").
 * Used to decide whether we prepend "Yes, Project Gutenberg has books by X" or "No, Project Gutenberg does not have books by X."
 * Preserves original casing from the question.
 * @param {string} question
 * @returns {string|null}
 */
function extractAuthorOrTopicFromQuestion(question) {
  const raw = (question || '').trim();
  if (!raw) return null;

  // "books by X", "any books by X", "by X"
  let match = raw.match(/\b(?:any\s+)?books?\s+by\s+([^.?!]+?)(?:\?|\.|$)/i) || raw.match(/\bby\s+([^.?!]+?)(?:\?|\.|$)/i);
  if (match) return match[1].trim();

  // "author X", "writer X", "have books by X"
  match = raw.match(/\b(?:author|writer)\s+([^.?!]+?)(?:\?|\.|$)/i) || raw.match(/\b(?:have|has)\s+books?\s+by\s+([^.?!]+?)(?:\?|\.|$)/i);
  if (match) return match[1].trim();

  // "does gutenberg have X", "do you have X"
  match = raw.match(/\b(?:does\s+gutenberg\s+have|do\s+you\s+have)\s+(?:books?\s+by\s+)?([^.?!]+?)(?:\?|\.|$)/i);
  if (match) return match[1].trim();

  // "X books" at end of question
  match = raw.match(/\b([A-Za-z][A-Za-z\s\-\.]+?)\s+books?\s*[?.!]?\s*$/);
  if (match) return match[1].trim();

  return null;
}

/**
 * Normalize author string for comparison (e.g. "Austen, Jane" → "jane austen").
 * @param {string} s
 * @returns {string}
 */
function normalizeAuthorForMatch(s) {
  return (s || '')
    .toLowerCase()
    .replace(/,/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Return true if any book in the list has an author matching the given name (normalized).
 * Handles "Jane Austen" vs "Austen, Jane" and partial matches.
 * @param {Array<{ authors?: string[] }>} catalogBooks
 * @param {string} authorOrTopic
 * @returns {boolean}
 */
function catalogContainsAuthor(catalogBooks, authorOrTopic) {
  if (!authorOrTopic || !catalogBooks || !catalogBooks.length) return false;
  const needle = normalizeAuthorForMatch(authorOrTopic);
  if (!needle || needle.length < 2) return false;

  for (const book of catalogBooks) {
    const authors = book.authors;
    if (!authors || !Array.isArray(authors)) continue;
    for (const authorName of authors) {
      const normalizedName = normalizeAuthorForMatch(String(authorName || ''));
      if (!normalizedName) continue;
      if (normalizedName.includes(needle) || needle.includes(normalizedName)) return true;
      if (normalizedName.replace(/\s/g, '') === needle.replace(/\s/g, '')) return true;
      const needleWords = needle.split(/\s+/).filter(Boolean);
      if (needleWords.length >= 1 && needleWords.every((word) => normalizedName.includes(word))) return true;
    }
  }
  return false;
}

/**
 * Prepend an explicit "Yes/No, Project Gutenberg has/does not have books by [author]." to the answer.
 * Done in code so the statement is always correct regardless of LLM output.
 * @param {string} question
 * @param {Array} catalogBooks
 * @param {string} answer
 * @returns {string}
 */
function prependCatalogAvailabilityStatement(question, catalogBooks, answer) {
  const authorOrTopic = extractAuthorOrTopicFromQuestion(question);
  if (!authorOrTopic || !catalogBooks || !catalogBooks.length) return answer;

  const authorIsInCatalog = catalogContainsAuthor(catalogBooks, authorOrTopic);
  const statement = authorIsInCatalog
    ? `Yes, Project Gutenberg has books by ${authorOrTopic}.\n\n`
    : `No, Project Gutenberg does not have books by ${authorOrTopic}.\n\n`;

  const trimmedAnswer = (answer || '').trim();
  if (!trimmedAnswer) return statement.trim();
  return statement + trimmedAnswer;
}

// ---------------------------------------------------------------------------
// Prompt building (context = chunks + catalog list)
// ---------------------------------------------------------------------------

/**
 * Build the full prompt: context (document chunks + catalog book list) + question.
 * Chunks and catalogBooks should already be ordered by relevance (e.g. similarity).
 * @param {Array<{ content?: string }>} chunks
 * @param {string} question
 * @param {Array<{ title?: string, authors?: string[], gutenberg_id?: number }>|null} catalogBooks
 * @returns {string}
 */
function buildPrompt(chunks, question, catalogBooks = null) {
  const chunkTexts = chunks
    .map((chunk, index) => `[${index + 1}] ${(chunk.content || '').trim()}`)
    .filter(Boolean)
    .join('\n\n');

  let context = chunkTexts;

  if (catalogBooks && catalogBooks.length > 0) {
    const catalogLines = catalogBooks.map((book, index) => {
      const title = (book.title || '').trim();
      const authors = (book.authors && book.authors.length) ? book.authors.join(', ') : '';
      const idPart = book.gutenberg_id ? ` (Gutenberg ID: ${book.gutenberg_id})` : '';
      return `${index + 1}. "${title}"${authors ? ' by ' + authors : ''}${idPart}`;
    }).join('\n');
    context = (context ? context + '\n\n' : '') + 'Books in Project Gutenberg catalog:\n' + catalogLines;
  }

  return PROMPT_TEMPLATE
    .replace('{{CONTEXT}}', context || '(No context retrieved)')
    .replace('{{QUESTION}}', (question || '').trim());
}

// ---------------------------------------------------------------------------
// Retrieval: document chunks and catalog books by vector similarity
// ---------------------------------------------------------------------------

/**
 * Fetch top-k document chunks by embedding similarity (cosine).
 * @param {object} client - pg client
 * @param {number[]} queryEmbedding
 * @param {number} k
 * @param {{ document?: string, minSimilarity?: number }} options
 * @returns {Promise<Array>}
 */
async function getChunksForQuery(client, queryEmbedding, k, options = {}) {
  const { document = null, minSimilarity = null } = options;
  const vectorStr = '[' + queryEmbedding.join(',') + ']';
  const limit = minSimilarity != null && minSimilarity > 0 ? Math.min(50, k * 3) : k;

  const sql = document
    ? `SELECT c.id AS chunk_id, c.document_id, c.position, c.content, d.name AS document_name,
             1 - (e.embedding <=> $1::vector) AS similarity
       FROM chunks c
       JOIN embeddings e ON e.chunk_id = c.id
       JOIN documents d ON d.id = c.document_id
       WHERE d.name = $3
       ORDER BY e.embedding <=> $1::vector
       LIMIT $2`
    : `SELECT c.id AS chunk_id, c.document_id, c.position, c.content, d.name AS document_name,
             1 - (e.embedding <=> $1::vector) AS similarity
       FROM chunks c
       JOIN embeddings e ON e.chunk_id = c.id
       JOIN documents d ON d.id = c.document_id
       ORDER BY e.embedding <=> $1::vector
       LIMIT $2`;
  const params = document ? [vectorStr, limit, document] : [vectorStr, limit];

  let rows = (await client.query(sql, params)).rows;
  if (minSimilarity != null && minSimilarity > 0 && minSimilarity <= 1) {
    rows = rows.filter((row) => row.similarity >= minSimilarity).slice(0, k);
  }
  return rows;
}

/**
 * Fetch top-k books from gutenberg_catalog by embedding similarity (for use in prompt context).
 * @param {object} client - pg client
 * @param {number[]} queryEmbedding
 * @param {number} k
 * @returns {Promise<Array>}
 */
async function getCatalogBooksForQuery(client, queryEmbedding, k = CATALOG_BOOKS_IN_PROMPT) {
  try {
    const vectorStr = '[' + queryEmbedding.join(',') + ']';
    const limit = Math.min(k, MAX_CATALOG_SEARCH_LIMIT);
    const { rows } = await client.query(
      `SELECT gutenberg_id, title, authors, subjects, bookshelves,
              1 - (embedding <=> $1::vector) AS similarity
       FROM gutenberg_catalog
       WHERE embedding IS NOT NULL
       ORDER BY embedding <=> $1::vector
       LIMIT $2`,
      [vectorStr, limit]
    );
    return rows;
  } catch (_) {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Answer formatting (catalog-only fast path, no LLM)
// ---------------------------------------------------------------------------

const CATALOG_EMPTY_MESSAGE = 'Project Gutenberg does not have books matching that search in the catalog, or the author may still be under copyright (e.g. many 20th-century authors). Try another author or topic.';

/**
 * Format catalog book list as a plain-text answer (no LLM). Used by the fast path.
 * @param {Array<{ title?: string, authors?: string[], gutenberg_id?: number }>} books
 * @returns {string}
 */
function formatCatalogAnswer(books) {
  if (!books || books.length === 0) return CATALOG_EMPTY_MESSAGE;

  const lines = books.map((book, index) => {
    const title = (book.title || '').trim();
    const authors = (book.authors && book.authors.length) ? book.authors.join(', ') : '';
    const idPart = book.gutenberg_id != null ? book.gutenberg_id : '?';
    return `${index + 1}. "${title}"${authors ? ' by ' + authors : ''} (ID: ${idPart})`;
  });
  return 'Here are books from the Project Gutenberg catalog that match your search:\n\n' + lines.join('\n');
}

// ---------------------------------------------------------------------------
// Entry point: catalog-only fast path (no LLM)
// ---------------------------------------------------------------------------

/**
 * Fast path for book/author-style questions: embed query, search catalog by similarity, return formatted list.
 * Skips the LLM for speed (~5 s instead of 1–2 min). Caller decides when to use this (e.g. isBookSearchQuery).
 * @param {string} question
 * @param {{ pool: object, getEmbedding: function, log?: object }} deps
 * @returns {Promise<{ question: string, answer: string, chunks_used: number, catalog_books_used: number }>}
 */
async function runCatalogOnlyQuery(question, deps) {
  const { pool, getEmbedding, log } = deps;
  const trimmedQuestion = question.trim();
  const queryEmbedding = await getEmbedding(trimmedQuestion);

  const client = await pool.connect();
  let catalogBooks = [];
  try {
    catalogBooks = await getCatalogBooksForQuery(client, queryEmbedding, CATALOG_FAST_PATH_LIMIT);
  } finally {
    client.release();
  }

  let answer = formatCatalogAnswer(catalogBooks);
  answer = prependCatalogAvailabilityStatement(trimmedQuestion, catalogBooks, answer);

  if (log) log.info({ msg: 'Catalog-only (fast path)', questionLength: trimmedQuestion.length, catalogBooks: catalogBooks.length });
  return {
    question: trimmedQuestion,
    answer,
    chunks_used: 0,
    catalog_books_used: catalogBooks.length,
  };
}

// ---------------------------------------------------------------------------
// Entry point: full RAG pipeline (chunks + catalog → prompt → LLM → answer)
// ---------------------------------------------------------------------------

/**
 * Run the full RAG pipeline: embed question, fetch chunks + catalog books, build prompt, call LLM, prepend catalog statement.
 * @param {string} question
 * @param {{ k?: number, document?: string, min_similarity?: number }} options
 * @param {{ pool: object, getEmbedding: function, llm: { generate: function }, log?: object }} deps
 * @returns {Promise<{ question: string, answer: string, chunks_used: number, catalog_books_used: number, prompt?: string }>}
 */
async function runRagQuery(question, options, deps) {
  const { pool, getEmbedding, llm, log } = deps;
  const trimmedQuestion = question.trim();

  const k = Math.min(
    Math.max(parseInt(options.k || String(DEFAULT_CHUNKS_K), 10) || DEFAULT_CHUNKS_K, 1),
    MAX_CHUNKS_K
  );
  const document = (options.document || options.doc || '').trim() || null;
  const minSimilarity = options.min_similarity != null ? parseFloat(options.min_similarity) : null;

  const queryEmbedding = await getEmbedding(trimmedQuestion);

  const [chunks, catalogBooks] = await Promise.all([
    (async () => {
      const client = await pool.connect();
      try {
        return getChunksForQuery(client, queryEmbedding, k, { document, minSimilarity });
      } finally {
        client.release();
      }
    })(),
    (async () => {
      const client = await pool.connect();
      try {
        return getCatalogBooksForQuery(client, queryEmbedding, CATALOG_BOOKS_IN_PROMPT);
      } finally {
        client.release();
      }
    })(),
  ]);

  const prompt = buildPrompt(chunks, trimmedQuestion, catalogBooks);
  if (log) log.info({ msg: 'RAG request', questionLength: trimmedQuestion.length, chunksUsed: chunks.length, catalogBooks: catalogBooks.length });

  let answer = await llm.generate(prompt);
  answer = prependCatalogAvailabilityStatement(trimmedQuestion, catalogBooks, answer);

  return {
    question: trimmedQuestion,
    answer,
    chunks_used: chunks.length,
    catalog_books_used: catalogBooks.length,
    prompt,
  };
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

module.exports = {
  buildPrompt,
  getChunksForQuery,
  getCatalogBooksForQuery,
  runCatalogOnlyQuery,
  runRagQuery,
  PROMPT_TEMPLATE,
};
