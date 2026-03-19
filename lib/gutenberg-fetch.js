/**
 * Shared helpers for fetching Project Gutenberg book text (used by ingest and excerpt enrichment).
 */
const GUTENBERG_CACHE = 'https://www.gutenberg.org/cache/epub';
const GUTENBERG_FILES = 'https://www.gutenberg.org/files';

function stripGutenbergBoilerplate(text) {
  if (!text || typeof text !== 'string') return '';
  let out = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const startMarkers = ['\n*** START OF', '\n*** START OF THIS PROJECT GUTENBERG', '\n*END THE SMALL PRINT'];
  const endMarkers = ['\n*** END OF THIS PROJECT GUTENBERG', '\n*** END OF THE PROJECT GUTENBERG', '\n*** END OF'];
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

/** Fetch plain text for a Gutenberg book ID; returns null on failure. */
async function fetchBookText(id, options = {}) {
  const idStr = String(id).trim();
  const maxLength = options.maxLength ?? null;
  const urls = [
    `${GUTENBERG_CACHE}/${idStr}/pg${idStr}.txt`,
    `${GUTENBERG_FILES}/${idStr}/${idStr}-0.txt`,
    `${GUTENBERG_FILES}/${idStr}/${idStr}.txt`,
  ];
  for (const url of urls) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': options.userAgent || 'RAG-gutenberg/1.0' },
        signal: AbortSignal.timeout(options.timeoutMs ?? 60000),
      });
      if (res.ok) {
        let text = await res.text();
        if (text && text.length > 100) {
          text = stripGutenbergBoilerplate(text);
          if (maxLength && text.length > maxLength) text = text.slice(0, maxLength).trim();
          return text;
        }
      }
    } catch (_) {}
  }
  return null;
}

/** Fetch first N characters as a key excerpt (opening of the book). */
async function fetchBookExcerpt(id, maxChars = 1500, options = {}) {
  const full = await fetchBookText(id, { ...options, maxLength: maxChars });
  return full ? full.slice(0, maxChars).trim() : null;
}

module.exports = { fetchBookText, fetchBookExcerpt, stripGutenbergBoilerplate };
