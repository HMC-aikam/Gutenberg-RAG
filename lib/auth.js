/**
 * Auth helpers: password hashing (bcrypt), signed session cookie.
 * Session payload: { userId, email, isAdmin, exp }.
 */
const crypto = require('crypto');

const SESSION_COOKIE_NAME = 'session';
const SESSION_MAX_AGE_SEC = 24 * 60 * 60; // 24 hours

function getSecret() {
  const secret = process.env.SESSION_SECRET || 'dev-secret-change-in-production';
  if (secret === 'dev-secret-change-in-production') {
    console.warn('Auth: using default SESSION_SECRET; set SESSION_SECRET in production.');
  }
  return secret;
}

function base64UrlEncode(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

function base64UrlDecode(str) {
  const base64 = str.replace(/-/g, '+').replace(/_/g, '/') + '=='.slice(0, (3 - (str.length % 4)) % 4);
  return Buffer.from(base64, 'base64');
}

/**
 * Create a signed session cookie value: base64url(payload) + '.' + base64url(hmac).
 * @param {{ userId: number, email: string, isAdmin: boolean }} payload
 * @returns {string}
 */
function createSessionCookie(payload) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_MAX_AGE_SEC;
  const data = { ...payload, exp };
  const payloadStr = JSON.stringify(data);
  const payloadB64 = base64UrlEncode(Buffer.from(payloadStr, 'utf8'));
  const hmac = crypto.createHmac('sha256', getSecret()).update(payloadB64).digest();
  const sigB64 = base64UrlEncode(hmac);
  return payloadB64 + '.' + sigB64;
}

/**
 * Verify and decode session cookie; returns payload or null.
 * @param {string} cookieValue
 * @returns {{ userId: number, email: string, isAdmin: boolean } | null}
 */
function verifySessionCookie(cookieValue) {
  if (!cookieValue || typeof cookieValue !== 'string') return null;
  const parts = cookieValue.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  const expectedSig = crypto.createHmac('sha256', getSecret()).update(payloadB64).digest();
  const expectedB64 = base64UrlEncode(expectedSig);
  if (sigB64 !== expectedB64) return null;
  let payload;
  try {
    const buf = base64UrlDecode(payloadB64);
    payload = JSON.parse(buf.toString('utf8'));
  } catch (_) {
    return null;
  }
  if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) return null;
  return payload;
}

/**
 * Hash a password with bcrypt. Use with bcrypt.compare for login.
 * @param {string} password
 * @returns {Promise<string>}
 */
async function hashPassword(password) {
  const bcrypt = require('bcrypt');
  const saltRounds = 10;
  return bcrypt.hash(password, saltRounds);
}

/**
 * Verify password against stored hash.
 * @param {string} password
 * @param {string} hash
 * @returns {Promise<boolean>}
 */
async function verifyPassword(password, hash) {
  const bcrypt = require('bcrypt');
  return bcrypt.compare(password, hash);
}

module.exports = {
  SESSION_COOKIE_NAME,
  SESSION_MAX_AGE_SEC,
  createSessionCookie,
  verifySessionCookie,
  hashPassword,
  verifyPassword,
};
