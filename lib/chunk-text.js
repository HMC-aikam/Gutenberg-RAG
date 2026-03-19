/**
 * Shared text chunking for RAG. Used by PDF and Gutenberg ingestion.
 * Splits on word boundaries with overlap to keep context.
 */
const DEFAULT_CHUNK_SIZE = 800;
const DEFAULT_CHUNK_OVERLAP = 100;

function chunkText(text, options = {}) {
  const chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
  const chunkOverlap = options.chunkOverlap ?? DEFAULT_CHUNK_OVERLAP;
  const chunks = [];
  let start = 0;
  let position = 0;
  const cleaned = text.replace(/\s+/g, ' ').trim();
  while (start < cleaned.length) {
    let end = Math.min(start + chunkSize, cleaned.length);
    if (end < cleaned.length) {
      const lastSpace = cleaned.lastIndexOf(' ', end);
      if (lastSpace > start) end = lastSpace;
    }
    const slice = cleaned.slice(start, end).trim();
    if (slice.length) chunks.push({ content: slice, position: position++ });
    start = end - (end < cleaned.length ? chunkOverlap : 0);
  }
  return chunks;
}

module.exports = { chunkText, DEFAULT_CHUNK_SIZE, DEFAULT_CHUNK_OVERLAP };
