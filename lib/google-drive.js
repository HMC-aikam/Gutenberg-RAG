/**
 * Google Drive OAuth (read-only) and file download for RAG ingestion.
 * Requires: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and redirect URI registered in Google Cloud Console.
 * Scope: https://www.googleapis.com/auth/drive.readonly
 */
const { google } = require('googleapis');

const SCOPES = ['https://www.googleapis.com/auth/drive.readonly'];
const REDIRECT_PATH = '/auth/google/callback';

function getOAuth2Client(redirectUri) {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) throw new Error('GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set');
  return new google.auth.OAuth2(clientId, clientSecret, redirectUri);
}

/**
 * Generate the Google consent URL for the given base URL (e.g. http://localhost:3000).
 */
function getAuthUrl(baseUrl) {
  const redirectUri = baseUrl.replace(/\/$/, '') + REDIRECT_PATH;
  const oauth2 = getOAuth2Client(redirectUri);
  return oauth2.generateAuthUrl({
    access_type: 'offline',
    scope: SCOPES,
    prompt: 'consent',
  });
}

/**
 * Exchange authorization code for tokens. Save to DB and return.
 */
async function getTokensFromCode(code, baseUrl, saveTokens) {
  const redirectUri = baseUrl.replace(/\/$/, '') + REDIRECT_PATH;
  const oauth2 = getOAuth2Client(redirectUri);
  const { tokens } = await oauth2.getToken(code);
  if (saveTokens) await saveTokens(tokens);
  return tokens;
}

/**
 * Load stored tokens and return an authorized OAuth2 client (with refresh if needed).
 */
async function getAuthorizedClient(loadTokens) {
  const stored = await loadTokens();
  if (!stored || !stored.refresh_token) return null;
  const baseUrl = process.env.BASE_URL || 'http://localhost:3000';
  const redirectUri = baseUrl.replace(/\/$/, '') + REDIRECT_PATH;
  const oauth2 = getOAuth2Client(redirectUri);
  oauth2.setCredentials({
    access_token: stored.access_token,
    refresh_token: stored.refresh_token,
    expiry_date: stored.expires_at ? new Date(stored.expires_at).getTime() : null,
  });
  if (stored.expires_at && new Date(stored.expires_at) <= new Date()) {
    const { credentials } = await oauth2.refreshAccessToken();
    if (loadTokens.update) await loadTokens.update(credentials);
  }
  return oauth2;
}

/** Allow only safe Drive ID chars to avoid query injection. */
function safeDriveId(id) {
  if (typeof id !== 'string' || !id.length) return null;
  if (id === 'root') return 'root';
  return /^[\w.-]+$/.test(id) ? id : null;
}

/**
 * Get single file metadata. Returns { id, name, mimeType, size } or null.
 * Read-only: uses drive.files.get with fields only (no write operations).
 */
async function getFile(auth, fileId) {
  if (safeDriveId(fileId) === null) return null;
  const drive = google.drive({ version: 'v3', auth });
  try {
    const res = await drive.files.get({ fileId, fields: 'id, name, mimeType, size' });
    return res.data;
  } catch (_) {
    return null;
  }
}

/**
 * List files in a folder (or root). Returns list of { id, name, mimeType, size }.
 */
async function listFiles(auth, folderId = 'root', pageSize = 50) {
  const safe = safeDriveId(folderId);
  if (safe === null) throw new Error('Invalid folder ID');
  const drive = google.drive({ version: 'v3', auth });
  const q = safe === 'root' ? "'root' in parents and trashed = false" : `'${safe}' in parents and trashed = false`;
  const res = await drive.files.list({
    q,
    pageSize,
    fields: 'files(id, name, mimeType, size)',
    orderBy: 'name',
  });
  return res.data.files || [];
}

/**
 * Download file content as Buffer or string. Supports: text/plain, text/html, application/pdf, and Google Docs (export as text).
 */
async function downloadFile(auth, fileId, mimeType) {
  const drive = google.drive({ version: 'v3', auth });
  const exportTypes = {
    'application/vnd.google-apps.document': 'text/plain',
    'application/vnd.google-apps.spreadsheet': 'text/csv',
  };
  if (exportTypes[mimeType]) {
    const res = await drive.files.export({ fileId, mimeType: exportTypes[mimeType] }, { responseType: 'arraybuffer' });
    return Buffer.from(res.data).toString('utf8');
  }
  const res = await drive.files.get({ fileId, alt: 'media' }, { responseType: 'arraybuffer' });
  return Buffer.from(res.data);
}

module.exports = {
  getAuthUrl,
  getTokensFromCode,
  getAuthorizedClient,
  getFile,
  listFiles,
  downloadFile,
  safeDriveId,
  REDIRECT_PATH,
};
