/**
 * Fetch a single static HTML URL and convert to plain text for RAG ingestion.
 * - Single URL only: no link following, no multi-page crawl (avoids permission/scale issues).
 * - Strips script, style, and other non-content tags to filter irrelevant content.
 * - Replaces block elements with newlines, then collapses whitespace.
 * - Decodes common HTML entities and normalizes Unicode (NFKC).
 */

/**
 * Decode common HTML entities.
 * @param {string} s
 * @returns {string}
 */
function decodeEntities(s) {
  if (!s || typeof s !== 'string') return '';
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(parseInt(n, 10)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

/**
 * Extract plain text from HTML string.
 * Removes script/style, turns block tags into newlines, strips remaining tags, normalizes space.
 * @param {string} html
 * @returns {string}
 */
function htmlToText(html) {
  if (!html || typeof html !== 'string') return '';
  let s = html;

  // Remove script and style and their content
  s = s.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ');
  s = s.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ');

  // Block elements: add newline before/after so we get line breaks
  const blockTags = 'br,p,div,h1,h2,h3,h4,h5,h6,li,tr,td,th,blockquote,hr,section,article,header,footer,nav,main';
  const blockRe = new RegExp(`</?(?:${blockTags.split(',').join('|')})(?:\\s[^>]*)?>`, 'gi');
  s = s.replace(blockRe, '\n');

  // Remove all remaining tags
  s = s.replace(/<[^>]+>/g, ' ');

  // Decode entities
  s = decodeEntities(s);

  // Normalize: collapse whitespace, trim each line and overall
  s = s
    .replace(/\s+/g, ' ')
    .replace(/\n\s+/g, '\n')
    .replace(/\s+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return s;
}

/**
 * Normalize text for RAG: single spaces, no leading/trailing space per line, NFKC if available.
 * @param {string} text
 * @returns {string}
 */
function normalizeText(text) {
  if (!text || typeof text !== 'string') return '';
  let s = text
    .replace(/\s+/g, ' ')
    .replace(/\n\s+/g, '\n')
    .replace(/\s+\n/g, '\n')
    .trim();
  if (typeof s.normalize === 'function') s = s.normalize('NFKC');
  return s;
}

/**
 * Fetch URL and return HTML as string. Follows redirects. 30s timeout.
 * @param {string} url
 * @param {{ timeout?: number, userAgent?: string }} options
 * @returns {Promise<string>}
 */
async function fetchHtml(url, options = {}) {
  const timeout = options.timeout ?? 30000;
  const userAgent = options.userAgent ?? 'RAG-Crawler/1.0 (static HTML)';
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': userAgent, Accept: 'text/html,application/xhtml+xml' },
      redirect: 'follow',
    });
    clearTimeout(t);
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`);
    return await res.text();
  } catch (e) {
    clearTimeout(t);
    if (e.name === 'AbortError') throw new Error('Request timed out');
    throw e;
  }
}

/**
 * Crawl a single URL only (no link following). Fetch HTML, strip scripts/styles, convert to text, normalize.
 * @param {string} url - One URL only; links in the page are not followed.
 * @param {{ timeout?: number, maxTextLength?: number }} options - maxTextLength caps extracted text (default 500000) to avoid huge ingest.
 * @returns {Promise<{ text: string, url: string }>}
 */
async function crawlUrl(url, options = {}) {
  const maxTextLength = options.maxTextLength ?? 500000;
  const html = await fetchHtml(url, options);
  const rawText = htmlToText(html);
  let text = normalizeText(rawText);
  if (text.length > maxTextLength) text = text.slice(0, maxTextLength);
  return { text, url };
}

module.exports = {
  decodeEntities,
  htmlToText,
  normalizeText,
  fetchHtml,
  crawlUrl,
};
