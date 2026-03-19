/**
 * RAG API server: Fastify app with Postgres, embedding service, and Ollama.
 * Routes: / (home), /status, /health, /ask (single question + book search), /chat (UI + sessions API),
 * /rag/search, /gutenberg/*, /embed-chunks, /prompt.
 */
const fastify = require('fastify')({ logger: true });
const { Pool } = require('pg');

const pool = new Pool({
  host: process.env.PGHOST || 'localhost',
  port: parseInt(process.env.PGPORT || '5432', 10),
  user: process.env.PGUSER || 'rag',
  password: process.env.PGPASSWORD || 'rag_secret',
  database: process.env.PGDATABASE || 'rag',
});

const EMBEDDING_SERVICE_URL = (process.env.EMBEDDING_SERVICE_URL || 'http://localhost:3001').replace(/\/$/, '');
const llm = require('./lib/llm');
const ragQuery = require('./lib/rag-query');

/** Batch size for embedding service (single request can send multiple texts). */
const EMBED_BATCH_SIZE = 32;

async function getEmbedding(text) {
  let res;
  try {
    res = await fetch(`${EMBEDDING_SERVICE_URL}/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: text.trim().slice(0, 8000) }),
    });
  } catch (e) {
    throw new Error(
      'Embedding service unreachable at ' + EMBEDDING_SERVICE_URL + '. ' +
      (e.cause?.code === 'ECONNREFUSED' ? 'Is it running? Start it: cd embedding-service && node server.js' : e.message)
    );
  }
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Embedding service error: ${res.status} ${err}`);
  }
  const data = await res.json();
  return data.embedding;
}

async function getEmbeddings(texts) {
  if (!texts.length) return [];
  const trimmed = texts.map((t) => String(t).trim().slice(0, 8000));
  let res;
  try {
    res = await fetch(`${EMBEDDING_SERVICE_URL}/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ texts: trimmed }),
    });
  } catch (e) {
    throw new Error(
      'Embedding service unreachable at ' + EMBEDDING_SERVICE_URL + '. ' +
      (e.cause?.code === 'ECONNREFUSED' ? 'Is it running?' : e.message)
    );
  }
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Embedding service error: ${res.status} ${err}`);
  }
  const data = await res.json();
  return data.embeddings || [];
}

/** Dependencies passed to RAG pipeline (pool, getEmbedding, llm, log). */
const ragDeps = () => ({ pool, getEmbedding, llm, log: fastify.log });

// ---------------------------------------------------------------------------
// Auth: session cookie, admin email. Run migrations 09 (users, chat_sessions.user_id) and seed admin.
// ---------------------------------------------------------------------------
const auth = require('./lib/auth');
const ADMIN_EMAIL = 'aikamsingh1000@gmail.com';
const ADMIN_PASSWORD = 'Waheguru13';

async function ensureAdminUser() {
  const client = await pool.connect();
  try {
    const existing = await client.query('SELECT id, password_hash FROM users WHERE email = $1', [ADMIN_EMAIL]);
    const passwordHash = await auth.hashPassword(ADMIN_PASSWORD);
    if (existing.rows.length > 0) {
      const row = existing.rows[0];
      if (row.password_hash) return;
      await client.query('UPDATE users SET password_hash = $1 WHERE id = $2', [passwordHash, row.id]);
      fastify.log.info('Auth: admin user password_hash set');
      return;
    }
    await client.query('INSERT INTO users (email, password_hash) VALUES ($1, $2)', [ADMIN_EMAIL, passwordHash]);
    fastify.log.info('Auth: admin user created');
  } finally {
    client.release();
  }
}

async function registerPluginsAndAuth() {
  await fastify.register(require('@fastify/cookie'), { secret: process.env.SESSION_SECRET || 'dev-secret' });
  await fastify.register(require('@fastify/formbody'));
  await fastify.register(require('@fastify/multipart'));

  fastify.addHook('onRequest', async (request, reply) => {
    request.user = null;
    const cookieVal = request.cookies?.session ?? (request.headers.cookie && /session=([^;]+)/.exec(request.headers.cookie)?.[1]);
    if (cookieVal) {
      const session = auth.verifySessionCookie(cookieVal);
      if (session) request.user = session;
    }
  });
}

function escapeHtml(s) {
  if (s == null) return '';
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Require authenticated user: redirect HTML to /login, 401 for JSON. */
function requireAuth(request, reply) {
  if (request.user) return;
  const wantsJson = request.headers.accept && String(request.headers.accept).includes('application/json');
  if (wantsJson) {
    reply.code(401).send({ error: 'Unauthorized', message: 'You must be logged in to access this.', hint: 'Log in at /login' });
    return;
  }
  reply.redirect('/login?redirect=' + encodeURIComponent(request.url), 302);
}

/** Require admin (must be called after requireAuth). */
function requireAdmin(request, reply) {
  if (request.user && request.user.isAdmin) return;
  const wantsJson = request.headers.accept && String(request.headers.accept).includes('application/json');
  if (wantsJson) {
    reply.code(403).send({ error: 'Forbidden', message: 'This action is only available to administrators.', hint: 'Log in with an admin account.' });
    return;
  }
  reply.redirect('/?error=admin_only', 302);
}

fastify.get('/', async (request, reply) => {
  if (!request.user) {
    reply.redirect('/login', 302);
    return;
  }
  reply.type('text/html');
  const adminOnlyMsg = request.query.error === 'admin_only'
    ? '<p style="color:#c00; font-weight:bold;">You do not have permission to access the admin area. Only administrators can use ingest and Google Drive.</p>'
    : '';
  const adminLink = request.user.isAdmin ? '<li><a href="/admin">/admin</a> – Admin (ingest, status)</li>' : '';
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>RAG API</title></head><body>
<h1>RAG API</h1>
${adminOnlyMsg}
<p>Logged in as ${escapeHtml(request.user.email)}. <a href="/auth/logout">Log out</a></p>
<ul>
  <li><a href="/status">/status</a> – see what is working</li>
  <li><a href="/prompt">/prompt</a> – static LLM prompt (needs Ollama)</li>
  <li><a href="/ask">/ask</a> – Ask or search (single question)</li>
  <li><a href="/chat">/chat</a> – <strong>Chat with sessions</strong> (saved history)</li>
  ${adminLink}
  <li><a href="/gutenberg/categories">/gutenberg/categories</a> – list Gutenberg categories</li>
  <li><a href="/gutenberg/books">/gutenberg/books</a> – list books</li>
  <li><a href="/gutenberg/search?q=romantic+novel">/gutenberg/search</a> – book search API</li>
</ul>
<p><strong>Ask anything:</strong> <a href="/ask">Open /ask</a> to ask questions or search the Project Gutenberg catalog.</p>
</body></html>`;
});

// --- Login / signup pages (public) ---
function getLoginPageHtml(redirect, error) {
  const redirectInput = redirect ? `<input type="hidden" name="redirect" value="${escapeHtml(redirect)}"/>` : '';
  const errorMessages = {
    missing: 'Email and password required.',
    invalid: 'Invalid email or password.',
    admin_required: 'That page is for administrators only. Log in with an admin account to continue.',
  };
  const errorMsg = error && errorMessages[error] ? `<p style="color:red">${escapeHtml(errorMessages[error])}</p>` : '';
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Log in</title></head><body>
<h1>Log in</h1>
${errorMsg}
<form method="post" action="/auth/login">
  ${redirectInput}
  <p><label>Email: <input type="email" name="email" required /></label></p>
  <p><label>Password: <input type="password" name="password" required /></label></p>
  <p><button type="submit">Log in</button></p>
</form>
<p><a href="/signup">Create account</a> | <a href="/">Back</a></p>
</body></html>`;
}

fastify.get('/login', async (request, reply) => {
  if (request.user) {
    reply.redirect(request.query.redirect || '/', 302);
    return;
  }
  reply.type('text/html').send(getLoginPageHtml(request.query.redirect, request.query.error));
});

// --- Auth API: login (works for both admin and regular users), logout, me ---
fastify.post('/auth/login', async (request, reply) => {
  const body = request.body || {};
  const email = (body.email || '').trim().toLowerCase();
  const password = body.password || '';
  const redirectParam = (body.redirect && body.redirect.startsWith('/')) ? '&redirect=' + encodeURIComponent(body.redirect) : '';
  if (!email || !password) {
    reply.redirect('/login?error=missing' + redirectParam, 302);
    return;
  }
  const client = await pool.connect();
  try {
    const { rows } = await client.query('SELECT id, email, password_hash FROM users WHERE email = $1', [email]);
    if (rows.length === 0) {
      reply.redirect('/login?error=invalid' + redirectParam, 302);
      return;
    }
    const user = rows[0];
    const ok = await auth.verifyPassword(password, user.password_hash);
    if (!ok) {
      reply.redirect('/login?error=invalid' + redirectParam, 302);
      return;
    }
    // Admin is determined by configured admin email; all other users are regular (isAdmin: false).
    const isAdmin = Boolean(user.email && user.email.toLowerCase() === ADMIN_EMAIL.toLowerCase());
    const cookieVal = auth.createSessionCookie({ userId: user.id, email: user.email, isAdmin });
    reply.setCookie(auth.SESSION_COOKIE_NAME, cookieVal, {
      path: '/',
      maxAge: auth.SESSION_MAX_AGE_SEC,
      httpOnly: true,
      sameSite: 'lax',
    });
    const redirectTo = (body.redirect && body.redirect.startsWith('/')) ? body.redirect : '/';
    reply.redirect(redirectTo, 302);
  } catch (err) {
    fastify.log.error(err, 'Login failed');
    reply.redirect('/login?error=invalid' + redirectParam, 302);
  } finally {
    client.release();
  }
});

function handleLogout(reply) {
  reply.clearCookie(auth.SESSION_COOKIE_NAME, { path: '/' });
  return reply.redirect('/login', 302);
}

fastify.get('/auth/logout', async (request, reply) => handleLogout(reply));
fastify.post('/auth/logout', async (request, reply) => handleLogout(reply));

fastify.get('/auth/me', async (request, reply) => {
  if (!request.user) {
    return reply.code(401).send({ error: 'Unauthorized', message: 'You must be logged in. Go to /login.' });
  }
  return { user: { id: request.user.userId, email: request.user.email, isAdmin: request.user.isAdmin } };
});

function getSignupPageHtml(error) {
  const errMsg = error === 'invalid' ? '<p style="color:red">Email and password required (min 6 characters).</p>' : (error === 'exists' ? '<p style="color:red">An account with this email already exists.</p>' : (error === 'server' ? '<p style="color:red">Something went wrong. Try again.</p>' : ''));
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Create account</title></head><body>
<h1>Create account</h1>
${errMsg}
<form method="post" action="/auth/signup">
  <p><label>Email: <input type="email" name="email" required /></label></p>
  <p><label>Password: <input type="password" name="password" required minlength="6" /></label></p>
  <p><button type="submit">Sign up</button></p>
</form>
<p><a href="/login">Log in</a> | <a href="/">Back</a></p>
</body></html>`;
}

fastify.get('/signup', async (request, reply) => {
  if (request.user) {
    reply.redirect('/', 302);
    return;
  }
  reply.type('text/html').send(getSignupPageHtml(request.query.error));
});

fastify.post('/auth/signup', async (request, reply) => {
  const body = request.body || {};
  const email = (body.email || '').trim().toLowerCase();
  const password = body.password || '';
  if (!email || !password || password.length < 6) {
    reply.redirect('/signup?error=invalid', 302);
    return;
  }
  const client = await pool.connect();
  try {
    const existing = await client.query('SELECT id FROM users WHERE email = $1', [email]);
    if (existing.rows.length > 0) {
      reply.redirect('/signup?error=exists', 302);
      return;
    }
    const passwordHash = await auth.hashPassword(password);
    const { rows } = await client.query('INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id', [email, passwordHash]);
    const userId = rows[0].id;
    const isAdmin = email === ADMIN_EMAIL;
    const cookieVal = auth.createSessionCookie({ userId, email, isAdmin });
    reply.setCookie(auth.SESSION_COOKIE_NAME, cookieVal, { path: '/', maxAge: auth.SESSION_MAX_AGE_SEC, httpOnly: true, sameSite: 'lax' });
    reply.redirect('/', 302);
  } catch (err) {
    fastify.log.error(err);
    reply.redirect('/signup?error=server', 302);
  } finally {
    client.release();
  }
});

// ---------------------------------------------------------------------------
// Chat UI: session list sidebar, message list, send form. Script: load sessions,
// select session, create new session (recreate #noSession if DOM was replaced), send message.
// ---------------------------------------------------------------------------
const CHAT_PAGE_HTML = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Chat</title>
<style>
  * { box-sizing: border-box; }
  body { font-family: system-ui, sans-serif; margin: 0; display: flex; flex-direction: column; height: 100vh; }
  .chat-layout { display: flex; flex: 1; min-height: 0; }
  .sidebar { width: 220px; border-right: 1px solid #ddd; padding: 0.75rem; overflow-y: auto; }
  .sidebar h3 { margin: 0 0 0.5rem 0; font-size: 0.95rem; }
  .sidebar button { width: 100%; padding: 0.5rem; margin-bottom: 0.5rem; cursor: pointer; }
  .session-item { display: block; width: 100%; text-align: left; padding: 0.5rem; margin-bottom: 0.25rem; border: 1px solid #eee; border-radius: 4px; cursor: pointer; background: #fafafa; font-size: 0.85rem; }
  .session-item:hover { background: #f0f0f0; }
  .session-item.active { background: #e0e8ff; border-color: #06c; }
  .session-row { display: flex; align-items: center; gap: 0.25rem; margin-bottom: 0.25rem; }
  .session-row .session-item { flex: 1; margin-bottom: 0; }
  .session-row .delete-chat { flex-shrink: 0; width: 22px; height: 22px; padding: 0; font-size: 0.65rem; line-height: 1; cursor: pointer; background: #f0f0f0; border: 1px solid #ddd; border-radius: 3px; color: #888; display: flex; align-items: center; justify-content: center; }
  .session-row .delete-chat:hover { background: #fee; color: #c00; border-color: #fcc; }
  .main { flex: 1; display: flex; flex-direction: column; min-width: 0; }
  .messages { flex: 1; overflow-y: auto; padding: 1rem; }
  .msg { margin-bottom: 1rem; max-width: 85%; }
  .msg.user { margin-left: 0; }
  .msg.assistant { margin-left: 0; border-left: 3px solid #06c; padding-left: 0.5rem; }
  .msg .role { font-size: 0.75rem; color: #666; margin-bottom: 0.2rem; }
  .msg .content { white-space: pre-wrap; word-break: break-word; }
  .msg .time { font-size: 0.7rem; color: #999; margin-top: 0.2rem; }
  .input-area { padding: 1rem; border-top: 1px solid #ddd; }
  .input-area form { display: flex; gap: 0.5rem; }
  .input-area input[type="text"] { flex: 1; padding: 0.5rem; font-size: 1rem; }
  .input-area button { padding: 0.5rem 1rem; cursor: pointer; }
  .no-session { padding: 2rem; color: #666; text-align: center; }
  .loading { color: #666; }
  .err { color: #c00; }
</style></head><body>
<h2 style="margin:0;padding:0.5rem 1rem;border-bottom:1px solid #ddd">Chat (sessions + history)</h2>
<div class="chat-layout">
  <aside class="sidebar">
    <h3>Sessions</h3>
    <button type="button" id="newChat">+ New chat</button>
    <div id="sessionList"></div>
  </aside>
  <main class="main">
    <div class="messages" id="messages">
      <p class="no-session" id="noSession">Start a new chat or select a session.</p>
    </div>
    <div class="input-area" id="inputArea" style="display:none">
      <form id="sendForm">
        <input type="text" id="messageInput" placeholder="Ask or search (e.g. books by Jane Austen)" />
        <button type="submit">Send</button>
      </form>
    </div>
  </main>
</div>
<p style="margin:0;padding:0.25rem 1rem;font-size:0.85rem;color:#666"><a href="/">Back to RAG API</a></p>
<script>
  var currentSessionId = null;

  function escapeHtml(text) {
    if (text == null) return '';
    return String(text).replace(/</g, '&lt;').replace(/\\n/g, '<br/>');
  }

  function runChatApp() {
    function showMessages(messages) {
      var messagesEl = document.getElementById('messages');
      var noSessionEl = document.getElementById('noSession');
      if (noSessionEl) noSessionEl.style.display = 'none';
      messagesEl.innerHTML = (messages || []).map(function(msg) {
        var time = msg.created_at ? new Date(msg.created_at).toLocaleString() : '';
        var roleLabel = msg.role === 'user' ? 'You' : 'Assistant';
        return '<div class="msg ' + msg.role + '"><div class="role">' + roleLabel + '</div><div class="content">' + escapeHtml(msg.content) + '</div><div class="time">' + time + '</div></div>';
      }).join('');
      messagesEl.scrollTop = messagesEl.scrollHeight;
    }

    function loadSessions() {
      fetch('/chat/sessions')
        .then(function(response) { return response.json(); })
        .then(function(data) {
          var list = document.getElementById('sessionList');
          if (data.sessions && data.sessions.length) {
            var total = data.sessions.length;
            list.innerHTML = data.sessions.map(function(session, index) {
              var chatNum = total - index;
              var label = 'Chat ' + chatNum + ' (' + (session.message_count || 0) + ' msgs)';
              var activeClass = currentSessionId === session.id ? ' active' : '';
              return '<div class="session-row"><button type="button" class="session-item' + activeClass + '" data-id="' + session.id + '">' + label + '</button><button type="button" class="delete-chat" data-id="' + session.id + '" title="Delete chat">\u2715</button></div>';
            }).join('');
            list.querySelectorAll('.session-item').forEach(function(btn) {
              btn.onclick = function() { selectSession(parseInt(btn.getAttribute('data-id'), 10)); };
            });
            list.querySelectorAll('.delete-chat').forEach(function(btn) {
              btn.onclick = function(e) {
                e.stopPropagation();
                var sessionId = parseInt(btn.getAttribute('data-id'), 10);
                if (!confirm('Delete this chat? Messages cannot be recovered.')) return;
                fetch('/chat/sessions/' + sessionId, { method: 'DELETE' })
                  .then(function(r) { return r.json().then(function(d) { return { ok: r.ok, data: d }; }); })
                  .then(function(result) {
                    if (result.ok && result.data && result.data.ok) {
                      if (currentSessionId === sessionId) {
                        currentSessionId = null;
                        document.getElementById('inputArea').style.display = 'none';
                        var noEl = document.getElementById('noSession');
                        if (noEl) { noEl.style.display = 'block'; noEl.textContent = 'Start a new chat or select a session.'; }
                        document.getElementById('messages').innerHTML = '';
                      }
                      loadSessions();
                    }
                  })
                  .catch(function() {});
              };
            });
          } else {
            list.innerHTML = '';
          }
        })
        .catch(function() {});
    }

    function selectSession(sessionId) {
      currentSessionId = sessionId;
      document.getElementById('inputArea').style.display = 'block';
      var noSessionEl = document.getElementById('noSession');
      if (noSessionEl) noSessionEl.style.display = 'none';
      fetch('/chat/sessions/' + sessionId)
        .then(function(response) { return response.json(); })
        .then(function(data) {
          showMessages(data.messages || []);
          loadSessions();
        })
        .catch(function(err) {
          document.getElementById('messages').innerHTML = '<p class="err">' + escapeHtml(err.message || 'Failed to load') + '</p>';
        });
    }

    function createSession() {
      var messagesEl = document.getElementById('messages');
      if (!messagesEl) { console.error('Chat: #messages missing'); return; }
      var noSessionEl = document.getElementById('noSession');
      if (!noSessionEl) {
        noSessionEl = document.createElement('p');
        noSessionEl.id = 'noSession';
        noSessionEl.className = 'no-session';
        messagesEl.innerHTML = '';
        messagesEl.appendChild(noSessionEl);
      }
      noSessionEl.style.display = 'block';
      noSessionEl.textContent = 'Creating new chat…';
      fetch('/chat/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
        .then(function(response) { return response.json().then(function(data) { return { ok: response.ok, status: response.status, data: data }; }); })
        .then(function(result) {
          if (result.ok && result.data.session && (result.data.session.id != null)) {
            selectSession(Number(result.data.session.id));
          } else {
            noSessionEl.style.display = 'none';
            var errMsg = (result.data && result.data.error) ? result.data.error : (result.status === 400 ? 'Bad request' : 'Failed to create session');
            messagesEl.innerHTML = '<p class="err">' + escapeHtml(errMsg) + '</p>';
          }
        })
        .catch(function(err) {
          noSessionEl.style.display = 'none';
          messagesEl.innerHTML = '<p class="err">' + escapeHtml(err.message || 'Network error. Is the server running?') + '</p>';
        });
    }

    var newChatBtn = document.getElementById('newChat');
    if (newChatBtn) newChatBtn.addEventListener('click', createSession);
    else console.error('Chat: button #newChat not found');

    document.getElementById('sendForm').onsubmit = function(ev) {
      ev.preventDefault();
      var input = document.getElementById('messageInput');
      var messageText = (input.value || '').trim();
      if (!messageText || !currentSessionId) return;
      input.disabled = true;
      var messagesEl = document.getElementById('messages');
      messagesEl.innerHTML += '<div class="msg user"><div class="role">You</div><div class="content">' + escapeHtml(messageText) + '</div><div class="time">Sending…</div></div>';
      messagesEl.innerHTML += '<div class="msg assistant loading"><div class="role">Assistant</div><div class="content">Thinking…</div></div>';
      messagesEl.scrollTop = messagesEl.scrollHeight;
      fetch('/chat/sessions/' + currentSessionId + '/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: messageText })
      })
        .then(function(response) { return response.json(); })
        .then(function(data) {
          if (data.error) {
            messagesEl.querySelector('.msg.assistant.loading').outerHTML = '<div class="msg assistant"><div class="role">Assistant</div><div class="content err">' + escapeHtml(data.error + (data.hint ? ' ' + data.hint : '')) + '</div></div>';
          } else {
            var lastUserMsg = messagesEl.querySelectorAll('.msg.user');
            if (lastUserMsg.length) {
              var last = lastUserMsg[lastUserMsg.length - 1];
              var timeEl = last.querySelector('.time');
              if (timeEl && data.user_message && data.user_message.created_at) timeEl.textContent = new Date(data.user_message.created_at).toLocaleString();
            }
            var content = (data.assistant_message && data.assistant_message.content) ? data.assistant_message.content : '';
            var timeStr = (data.assistant_message && data.assistant_message.created_at) ? new Date(data.assistant_message.created_at).toLocaleString() : '';
            messagesEl.querySelector('.msg.assistant.loading').outerHTML = '<div class="msg assistant"><div class="role">Assistant</div><div class="content">' + escapeHtml(content) + '</div><div class="time">' + timeStr + '</div></div>';
          }
          messagesEl.scrollTop = messagesEl.scrollHeight;
          input.value = '';
          input.disabled = false;
          loadSessions();
        })
        .catch(function(err) {
          messagesEl.querySelector('.msg.assistant.loading').outerHTML = '<div class="msg assistant"><div class="content err">' + escapeHtml(err.message || 'Request failed') + '</div></div>';
          input.disabled = false;
        });
    };

    loadSessions();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', runChatApp);
  } else {
    runChatApp();
  }
</script>
</body></html>`;

fastify.get('/chat', { preHandler: async (request, reply) => { requireAuth(request, reply); } }, async (request, reply) => {
  reply.type('text/html');
  return CHAT_PAGE_HTML;
});

// Status: always works, shows what is reachable (no DB required)
fastify.get('/status', async (request, reply) => {
  const out = { server: 'ok', database: null, embedding_service: null, ollama: null, rag: null, gutenberg_catalog: null };
  try {
    const client = await pool.connect();
    await client.query('SELECT 1');
    const docs = (await client.query('SELECT COUNT(*) AS n FROM documents')).rows[0].n;
    const chunks = (await client.query('SELECT COUNT(*) AS n FROM chunks')).rows[0].n;
    const embs = (await client.query('SELECT COUNT(*) AS n FROM embeddings')).rows[0].n;
    let catalogTotal = 0;
    let catalogEmbedded = 0;
    try {
      catalogTotal = (await client.query('SELECT COUNT(*) AS n FROM gutenberg_catalog')).rows[0].n;
      catalogEmbedded = (await client.query('SELECT COUNT(*) AS n FROM gutenberg_catalog WHERE embedding IS NOT NULL')).rows[0].n;
    } catch (e) {
      fastify.log.debug(e, 'Status: gutenberg_catalog table may not exist (run migration 05)');
    }
    client.release();
    out.database = 'ok';
    out.rag = { documents: parseInt(docs, 10), chunks: parseInt(chunks, 10), embeddings: parseInt(embs, 10) };
    out.gutenberg_catalog = { total_books: parseInt(catalogTotal, 10), embedded: parseInt(catalogEmbedded, 10), pending: parseInt(catalogTotal, 10) - parseInt(catalogEmbedded, 10) };
    if (parseInt(embs, 10) === 0) {
      out.rag_hint = 'No embeddings in DB → RAG will return no context. Run: node scripts/ingest-and-embed.js <path-to.pdf> for each PDF (backend + embedding service must be running).';
    }
  } catch (e) {
    out.database = 'error';
    out.database_hint = 'Postgres not running? Start it (e.g. docker compose up -d postgres) or ignore if you only use /prompt.';
  }
  try {
    const res = await fetch(`${EMBEDDING_SERVICE_URL}/health`, { method: 'GET' });
    out.embedding_service = res.ok ? 'ok' : 'error';
  } catch (e) {
    out.embedding_service = 'error';
    out.embedding_service_hint = 'Embedding service not running? Start it (e.g. cd embedding-service && node server.js) or docker compose up -d embedding-service.';
  }
  try {
    const res = await fetch(`${process.env.OLLAMA_URL || 'http://localhost:11434'}/api/tags`, { method: 'GET' });
    out.ollama = res.ok ? 'ok' : 'error';
  } catch (e) {
    out.ollama = 'error';
    out.ollama_hint = 'Ollama not running? Open the Ollama app from Applications.';
  }
  return out;
});

fastify.get('/health', async (request, reply) => {
  try {
    const client = await pool.connect();
    await client.query('SELECT 1');
    client.release();
    return { status: 'ok', database: 'connected' };
  } catch (err) {
    fastify.log.error(err);
    reply.status(503);
    return {
      status: 'error',
      database: 'disconnected',
      message: err.message,
      hint: 'Postgres is not running. Start it (e.g. docker compose up -d postgres) or run without DB for /prompt only.',
    };
  }
});

// Embed all chunks that don't have embeddings yet. Optional: ?document=name or ?document_id=1
// Uses batch requests to the embedding service to reduce round-trips (e.g. 32 at a time).
fastify.post('/embed-chunks', async (request, reply) => {
  const document = (request.query?.document || request.query?.doc || '').trim() || null;
  const documentId = request.query?.document_id != null ? parseInt(request.query.document_id, 10) : null;
  const client = await pool.connect();
  try {
    let sql = `
      SELECT c.id, c.content FROM chunks c
      LEFT JOIN embeddings e ON e.chunk_id = c.id
      JOIN documents d ON d.id = c.document_id
      WHERE e.id IS NULL
    `;
    const params = [];
    if (document) {
      params.push(document);
      sql += ` AND d.name = $${params.length}`;
    }
    if (documentId != null && !isNaN(documentId)) {
      params.push(documentId);
      sql += ` AND d.id = $${params.length}`;
    }
    const { rows: chunks } = await client.query(sql, params);
    if (chunks.length === 0) {
      return { ok: true, message: 'No chunks need embeddings', embedded: 0 };
    }
    let embedded = 0;
    for (let i = 0; i < chunks.length; i += EMBED_BATCH_SIZE) {
      const batch = chunks.slice(i, i + EMBED_BATCH_SIZE);
      const texts = batch.map((c) => c.content);
      const embeddings = await getEmbeddings(texts);
      for (let j = 0; j < batch.length && j < embeddings.length; j++) {
        const vectorStr = '[' + embeddings[j].join(',') + ']';
        await client.query(
          'INSERT INTO embeddings (chunk_id, embedding) VALUES ($1, $2::vector)',
          [batch[j].id, vectorStr]
        );
        embedded++;
      }
    }
    return { ok: true, embedded, total: chunks.length };
  } catch (err) {
    fastify.log.error(err);
    reply.status(500);
    return { ok: false, error: err.message };
  } finally {
    client.release();
  }
});

// RAG chunk search: embed query, search by cosine distance, return relevant chunks (API)
// Optional: document=name, min_similarity=0.3 (filter out weak matches)
fastify.get('/rag/search', async (request, reply) => {
  const q = request.query.q || request.query.query;
  const k = Math.min(Math.max(parseInt(request.query.k || '5', 10) || 5, 1), 100);
  const document = (request.query.document || request.query.doc || '').trim() || null;
  const minSim = request.query.min_similarity != null ? parseFloat(request.query.min_similarity) : null;
  if (!q || typeof q !== 'string' || !q.trim()) {
    return reply.code(400).send({ error: 'Missing query. Use ?q=... or ?query=... and optional &k=5 &document=name &min_similarity=0.3' });
  }
  const client = await pool.connect();
  try {
    const queryEmbedding = await getEmbedding(q.trim());
    const rows = await ragQuery.getChunksForQuery(client, queryEmbedding, k, { document, minSimilarity: minSim });
    return { query: q.trim(), k, document: document || null, min_similarity: minSim ?? null, chunks: rows };
  } catch (err) {
    fastify.log.error(err);
    reply.status(500);
    return { error: err.message };
  } finally {
    client.release();
  }
});

// Gutenberg catalog: list categories and books (metadata only; content search is via /ask?document=...)
fastify.get('/gutenberg/categories', async (request, reply) => {
  const client = await pool.connect();
  try {
    const [subjects, bookshelves] = await Promise.all([
      client.query(`SELECT DISTINCT unnest(subjects) AS name FROM gutenberg_catalog ORDER BY name`),
      client.query(`SELECT DISTINCT unnest(bookshelves) AS name FROM gutenberg_catalog ORDER BY name`),
    ]);
    return {
      subjects: subjects.rows.map((r) => r.name).filter(Boolean),
      bookshelves: bookshelves.rows.map((r) => r.name).filter(Boolean),
    };
  } catch (err) {
    if (err.code === '42P01') {
      return reply.code(503).send({
        error: 'Gutenberg catalog not loaded',
        hint: 'Run: node scripts/sync-gutenberg-catalog.js',
      });
    }
    fastify.log.error(err);
    reply.status(500);
    return { error: err.message };
  } finally {
    client.release();
  }
});

fastify.get('/gutenberg/books', async (request, reply) => {
  const subject = (request.query.subject || '').trim() || null;
  const bookshelf = (request.query.bookshelf || '').trim() || null;
  const q = (request.query.q || request.query.search || '').trim() || null;
  const limit = Math.min(parseInt(request.query.limit || '50', 10) || 50, 200);
  const offset = Math.max(0, parseInt(request.query.offset || '0', 10));
  const client = await pool.connect();
  try {
    const params = [];
    let where = 'WHERE 1=1';
    if (subject) {
      params.push(subject);
      where += ` AND $${params.length} = ANY(subjects)`;
    }
    if (bookshelf) {
      params.push(bookshelf);
      where += ` AND $${params.length} = ANY(bookshelves)`;
    }
    if (q) {
      params.push(`%${q.replace(/%/g, '\\%')}%`);
      where += ` AND (title ILIKE $${params.length} OR EXISTS (SELECT 1 FROM unnest(authors) a WHERE a ILIKE $${params.length}))`;
    }
    const listParams = [...params, limit, offset];
    const listSql = `
      SELECT gutenberg_id, title, authors, subjects, bookshelves, download_count
      FROM gutenberg_catalog ${where}
      ORDER BY download_count DESC NULLS LAST, title
      LIMIT $${listParams.length - 1} OFFSET $${listParams.length}
    `;
    const { rows } = await client.query(listSql, listParams);
    const countResult = await client.query(
      `SELECT COUNT(*) AS n FROM gutenberg_catalog ${where}`,
      params
    );
    const total = parseInt(countResult.rows[0]?.n || '0', 10);
    return { books: rows, total, limit, offset };
  } catch (err) {
    if (err.code === '42P01') {
      return reply.code(503).send({
        error: 'Gutenberg catalog not loaded',
        hint: 'Run: node scripts/sync-gutenberg-catalog.js',
      });
    }
    fastify.log.error(err);
    reply.status(500);
    return { error: err.message };
  } finally {
    client.release();
  }
});

// Semantic search over catalog: embed query, return books by similarity (for discovery & recommendations).
// Optional: ?k=10 (default 10, max 50).
fastify.get('/gutenberg/search', async (request, reply) => {
  const q = (request.query.q || request.query.query || '').trim();
  const k = Math.min(Math.max(parseInt(request.query.k || '10', 10) || 10, 1), 50);
  if (!q) {
    return reply.code(400).send({ error: 'Missing query. Use ?q=... for semantic book search / recommendations.' });
  }
  const client = await pool.connect();
  try {
    const queryEmbedding = await getEmbedding(q);
    const vectorStr = '[' + queryEmbedding.join(',') + ']';
    const { rows } = await client.query(
      `SELECT gutenberg_id, title, authors, subjects, bookshelves, summary,
              1 - (embedding <=> $1::vector) AS similarity
       FROM gutenberg_catalog
       WHERE embedding IS NOT NULL
       ORDER BY embedding <=> $1::vector
       LIMIT $2`,
      [vectorStr, k]
    );
    return { query: q, k, books: rows };
  } catch (err) {
    if (err.code === '42P01') {
      return reply.code(503).send({ error: 'Gutenberg catalog not loaded.', hint: 'Run sync-gutenberg-catalog.js then embed-gutenberg-catalog.js' });
    }
    fastify.log.error(err);
    reply.status(500);
    return { error: err.message };
  } finally {
    client.release();
  }
});

// Ask page: one place for questions and book search (RAG + Gutenberg catalog)
const ASK_PAGE_HTML = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Ask</title></head><body>
<h1>Ask or search</h1>
<p>Ask a question or search the Project Gutenberg catalog here. Examples: “books by Jane Austen”, “romantic novels”, “do you have any books by Albert Camus?”, or any other question. <strong>Book/author searches use a fast path (~5 s); other questions may take longer.</strong></p>
<form id="askForm">
  <p><label>Ask or search: <input type="text" name="q" id="q" size="60" placeholder="e.g. books by Jane Austen or what books do you have about the sea?" /></label></p>
  <p><label>Chunks to use: <input type="number" name="k" id="k" min="1" max="30" value="5" /> (for non-book questions; more = slower)</label></p>
  <button type="submit">Ask</button>
</form>
<div id="out" style="margin-top:1em; min-height:2em;"></div>
<p><a href="/">Back to RAG API</a></p>
<script>
  document.getElementById('askForm').onsubmit = function(e) {
    e.preventDefault();
    var q = document.getElementById('q').value.trim();
    if (!q) { document.getElementById('out').innerHTML = '<p style="color:red">Enter a question or search.</p>'; return; }
    var k = document.getElementById('k').value;
    var out = document.getElementById('out');
    out.innerHTML = '<p>Loading… (book/author questions ~5 s; other questions use the LLM and may take 1–2 min)</p>';
    var controller = new AbortController();
    var timeout = setTimeout(function() { controller.abort(); }, 300000);
    var url = '/ask?q=' + encodeURIComponent(q) + (k ? '&k=' + encodeURIComponent(k) : '');
    fetch(url, { headers: { 'Accept': 'application/json' }, signal: controller.signal })
      .then(function(r) {
        clearTimeout(timeout);
        if (!r.ok) return r.text().then(function(t) { throw new Error(r.status + ' ' + (t || r.statusText)); });
        return r.json();
      })
      .then(function(d) {
        if (d.error) out.innerHTML = '<p style="color:red">' + (d.error + (d.hint ? ' ' + d.hint : '')).replace(/</g, '&lt;') + '</p>';
        else out.innerHTML = '<p><strong>Answer:</strong>' + (d.catalog_only ? ' <em>(catalog search)</em>' : '') + '</p><pre style="white-space:pre-wrap">' + (d.answer || '').replace(/</g, '&lt;') + '</pre><p>(Chunks used: ' + (d.chunks_used || 0) + (d.catalog_only ? ', catalog only — no LLM' : '') + ')</p>';
      })
      .catch(function(e) {
        clearTimeout(timeout);
        var msg = e.name === 'AbortError' ? 'Request took too long (5 min).' : (e.message || String(e));
        if (msg === 'Failed to fetch' || msg.indexOf('NetworkError') !== -1) msg += ' Is the server running? Open <a href="/">localhost:3000</a> in a new tab to check.';
        out.innerHTML = '<p style="color:red">' + msg.replace(new RegExp('<', 'g'), '&lt;') + '</p>';
      });
  };
</script>
</body></html>`;

/**
 * Heuristic: treat as book/author search when the question mentions books, author, or Gutenberg.
 * When true, we use the catalog-only fast path (no LLM, ~5 s) instead of full RAG (~1–2 min).
 */
function isBookSearchQuery(question) {
  if (!question || question.length > 150) return false;
  const lower = question.toLowerCase();
  const bookSearchTerms = /\b(book|books|author|by\s+\w|do you have|recommend|gutenberg|any books|search for|find (me )?a book|list.*book)/i;
  const looksLikeQuestion = /\?$|\b(what|which|who|do you|can you|have you)\b/i;
  return bookSearchTerms.test(lower) || (looksLikeQuestion.test(lower) && (lower.includes('book') || lower.includes('author')));
}

// --- Ask: single question + book search (GET returns HTML form when no query; with ?q= returns JSON) ---
fastify.get('/ask', { preHandler: async (request, reply) => { requireAuth(request, reply); } }, async (request, reply) => {
  const question = (request.query.q || request.query.question || '').trim();

  if (!question) {
    reply.type('text/html');
    return ASK_PAGE_HTML;
  }

  try {
    const deps = ragDeps();
    const result = isBookSearchQuery(question)
      ? await ragQuery.runCatalogOnlyQuery(question, deps)
      : await ragQuery.runRagQuery(question, {
          k: request.query.k || 5,
          document: (request.query.document || request.query.doc || '').trim() || null,
          min_similarity: request.query.min_similarity != null ? parseFloat(request.query.min_similarity) : null,
        }, deps);
    reply.type('application/json');
    const catalogOnly = result.chunks_used === 0 && result.catalog_books_used != null;
    return { question: result.question, answer: result.answer, chunks_used: result.chunks_used, catalog_only: catalogOnly, prompt_in_logs: !catalogOnly };
  } catch (err) {
    fastify.log.error(err);
    const hint = err.code === 'ECONNREFUSED'
      ? (err.message.includes('11434') ? ' Start the Ollama app.' : ' Start embedding service and/or Ollama.')
      : '';
    reply.type('application/json');
    reply.status(500);
    return { error: err.message || String(err), hint: hint || undefined };
  }
});

fastify.post('/ask', { preHandler: async (request, reply) => { requireAuth(request, reply); } }, async (request, reply) => {
  reply.type('application/json');
  const body = request.body || {};
  const question = body.q || body.question;
  if (!question || typeof question !== 'string' || !question.trim()) {
    return reply.code(400).send({ error: 'Missing question in body: { question }' });
  }
  try {
    const deps = ragDeps();
    const result = isBookSearchQuery(question)
      ? await ragQuery.runCatalogOnlyQuery(question.trim(), deps)
      : await ragQuery.runRagQuery(question.trim(), {
          k: body.k || 5,
          document: (body.document || body.doc || '').trim() || null,
          min_similarity: body.min_similarity != null ? parseFloat(body.min_similarity) : null,
        }, deps);
    const catalogOnly = result.chunks_used === 0 && result.catalog_books_used != null;
    return { question: result.question, answer: result.answer, chunks_used: result.chunks_used, catalog_only: catalogOnly, prompt_in_logs: !catalogOnly };
  } catch (err) {
    fastify.log.error(err);
    reply.status(500);
    const hint = err.code === 'ECONNREFUSED' ? 'Start Ollama and/or embedding service.' : null;
    return { error: err.message || String(err), hint };
  }
});

// --- Google OAuth (read-only Drive): connect, callback, status; token storage in oauth_connections ---
const googleDrive = require('./lib/google-drive');
const PROVIDER_GOOGLE = 'google';

async function loadGoogleTokens() {
  const client = await pool.connect();
  try {
    const res = await client.query(
      'SELECT access_token, refresh_token, expires_at FROM oauth_connections WHERE provider = $1',
      [PROVIDER_GOOGLE]
    );
    if (res.rows.length === 0) return null;
    const r = res.rows[0];
    return {
      access_token: r.access_token,
      refresh_token: r.refresh_token,
      expires_at: r.expires_at,
    };
  } finally {
    client.release();
  }
}

async function saveGoogleTokens(tokens) {
  const client = await pool.connect();
  try {
    const expiresAt = tokens.expiry_date ? new Date(tokens.expiry_date).toISOString() : null;
    await client.query(
      `INSERT INTO oauth_connections (provider, access_token, refresh_token, expires_at, updated_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (provider) DO UPDATE SET access_token = EXCLUDED.access_token, refresh_token = EXCLUDED.refresh_token, expires_at = EXCLUDED.expires_at, updated_at = NOW()`,
      [PROVIDER_GOOGLE, tokens.access_token || null, tokens.refresh_token || null, expiresAt]
    );
  } finally {
    client.release();
  }
}

fastify.get('/auth/google', async (request, reply) => {
  if (!request.user) {
    return reply.redirect('/login?redirect=' + encodeURIComponent('/admin') + '&error=missing', 302);
  }
  if (!request.user.isAdmin) {
    return reply.redirect('/login?redirect=' + encodeURIComponent('/admin') + '&error=admin_required', 302);
  }
  try {
    const baseUrl = (request.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http') + '://' + (request.headers['x-forwarded-host'] || request.headers.host || 'localhost:3000');
    const url = googleDrive.getAuthUrl(baseUrl);
    return reply.redirect(url, 302);
  } catch (err) {
    fastify.log.error(err, 'Google OAuth: getAuthUrl failed');
    return reply.redirect('/admin?error=google_config', 302);
  }
});

fastify.get('/auth/google/callback', { preHandler: [async (req, reply) => { requireAuth(req, reply); }, async (req, reply) => { requireAdmin(req, reply); }] }, async (request, reply) => {
  const code = request.query.code;
  if (!code) {
    fastify.log.warn('Google callback: missing code (user may have denied consent)');
    return reply.redirect('/admin?error=google_denied', 302);
  }
  try {
    const baseUrl = (request.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http') + '://' + (request.headers['x-forwarded-host'] || request.headers.host || 'localhost:3000');
    await googleDrive.getTokensFromCode(code, baseUrl, saveGoogleTokens);
    return reply.redirect('/admin', 302);
  } catch (err) {
    fastify.log.error(err, 'Google OAuth: token exchange failed');
    return reply.redirect('/admin?error=google_token', 302);
  }
});

fastify.get('/auth/google/status', { preHandler: [async (req, reply) => { requireAuth(req, reply); }, async (req, reply) => { requireAdmin(req, reply); }] }, async (request, reply) => {
  reply.type('application/json');
  try {
    const tokens = await loadGoogleTokens();
    return reply.send({ connected: !!(tokens && tokens.refresh_token) });
  } catch (err) {
    fastify.log.error(err, 'Google OAuth: load tokens failed');
    return reply.send({ connected: false, error: err.message || String(err) });
  }
});

/** Authorized Google client (with refresh and persist). Use for Drive list/ingest. */
async function getGoogleAuth() {
  const loadTokens = async () => loadGoogleTokens();
  loadTokens.update = saveGoogleTokens;
  return googleDrive.getAuthorizedClient(loadTokens);
}

/** Extract plain text from Drive file content. Returns { text, docName } or null if unsupported. */
async function extractTextFromDriveFile(mimeType, name, data) {
  const docName = (name || 'file').replace(/\.[^.]+$/, '') || 'file';
  if (mimeType === 'application/pdf') {
    try {
      const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
      const { text } = await pdf(buffer);
      return text && text.trim() ? { text: text.trim(), docName } : null;
    } catch (_) {
      return null;
    }
  }
  const str = typeof data === 'string' ? data : (Buffer.isBuffer(data) ? data.toString('utf8') : Buffer.from(data).toString('utf8'));
  if (!str || !str.trim()) return null;
  const text = (mimeType === 'text/html' || (mimeType && mimeType.includes('html'))) ? htmlToText(str) : str;
  return { text: text.trim(), docName };
}

const SUPPORTED_DRIVE_MIMES = [
  'application/pdf',
  'text/plain',
  'text/html',
  'application/vnd.google-apps.document',
  'application/vnd.google-apps.spreadsheet',
];

fastify.get('/admin/google/list', { preHandler: [async (req, reply) => { requireAuth(req, reply); }, async (req, reply) => { requireAdmin(req, reply); }] }, async (request, reply) => {
  reply.type('application/json');
  try {
    const auth = await getGoogleAuth();
    if (!auth) return reply.code(401).send({ error: 'Not connected to Google Drive', message: 'Connect Google Drive from Admin first (Connect Google Drive).', files: [] });
    const folderId = (request.query.folderId || 'root').trim();
    if (googleDrive.safeDriveId(folderId) === null) return reply.code(400).send({ error: 'Invalid folder ID', message: 'Folder ID must be "root" or alphanumeric with dots, hyphens, underscores only.', files: [] });
    const files = await googleDrive.listFiles(auth, folderId);
    return reply.send({ files });
  } catch (err) {
    fastify.log.error(err, 'Admin Google list failed');
    return reply.code(500).send({ error: err.message || String(err), message: 'Failed to list Drive files. Check server logs.', files: [] });
  }
});

fastify.post('/admin/google/ingest', { preHandler: [async (req, reply) => { requireAuth(req, reply); }, async (req, reply) => { requireAdmin(req, reply); }] }, async (request, reply) => {
  reply.type('application/json');
  const body = request.body || {};
  const fileId = (body.fileId || body.file_id || '').trim();
  const folderId = (body.folderId || body.folder_id || '').trim();
  if (!fileId && !folderId) {
    return reply.code(400).send({ error: 'Provide fileId or folderId in body.', message: 'Send one of: { fileId: "..." } or { folderId: "..." } (use "root" for root folder).' });
  }
  if (fileId && googleDrive.safeDriveId(fileId) === null) return reply.code(400).send({ error: 'Invalid file ID.', message: 'File ID must contain only letters, numbers, dots, hyphens, underscores.' });
  if (folderId && googleDrive.safeDriveId(folderId) === null) return reply.code(400).send({ error: 'Invalid folder ID.', message: 'Folder ID must be "root" or alphanumeric with dots, hyphens, underscores only.' });
  try {
    const auth = await getGoogleAuth();
    if (!auth) return reply.code(401).send({ error: 'Not connected to Google Drive', message: 'Connect Google Drive from Admin page first, then try again.' });
    let toProcess = [];
    if (fileId) {
      const meta = await googleDrive.getFile(auth, fileId);
      if (!meta) return reply.code(404).send({ error: 'File not found', message: 'No file with that ID in your Drive, or you do not have access.', fileId });
      if (!SUPPORTED_DRIVE_MIMES.includes(meta.mimeType)) {
        return reply.code(400).send({ error: 'Unsupported file type', message: 'Supported: PDF, text/plain, text/html, Google Docs, Google Sheets.', mimeType: meta.mimeType, supported: SUPPORTED_DRIVE_MIMES });
      }
      toProcess.push(meta);
    } else {
      const files = await googleDrive.listFiles(auth, folderId);
      toProcess = files.filter((f) => SUPPORTED_DRIVE_MIMES.includes(f.mimeType));
      const MAX_FILES_PER_FOLDER_INGEST = 20;
      if (toProcess.length > MAX_FILES_PER_FOLDER_INGEST) {
        toProcess = toProcess.slice(0, MAX_FILES_PER_FOLDER_INGEST);
        fastify.log.info({ folderId, total: files.length }, 'Google Drive folder ingest capped to max files');
      }
      if (toProcess.length === 0) return reply.send({ ok: true, message: 'No supported files in folder.', files_ingested: 0, chunks: 0, embedded: 0 });
    }
    let totalChunks = 0;
    let totalEmbedded = 0;
    for (const file of toProcess) {
      const raw = await googleDrive.downloadFile(auth, file.id, file.mimeType);
      const extracted = await extractTextFromDriveFile(file.mimeType, file.name, raw);
      if (!extracted || extracted.text.length < 20) continue;
      const docName = extracted.docName;
      const sourceId = `google_drive:${file.id}`;
      const chunks = chunkText(extracted.text);
      const client = await pool.connect();
      let documentId;
      try {
        const existing = await client.query('SELECT id FROM documents WHERE source_type = $1 AND source_id = $2', ['google_drive', sourceId]);
        if (existing.rows.length > 0) {
          documentId = existing.rows[0].id;
          await client.query('DELETE FROM chunks WHERE document_id = $1', [documentId]);
          await client.query('UPDATE documents SET name = $1, content = $2 WHERE id = $3', [docName, extracted.text, documentId]);
        } else {
          const docRes = await client.query(
            'INSERT INTO documents (name, content, source_type, source_id) VALUES ($1, $2, $3, $4) RETURNING id',
            [docName, extracted.text, 'google_drive', sourceId]
          );
          documentId = docRes.rows[0].id;
        }
        for (const { content, position } of chunks) {
          await client.query('INSERT INTO chunks (document_id, content, position) VALUES ($1, $2, $3)', [documentId, content, position]);
        }
        totalChunks += chunks.length;
      } finally {
        client.release();
      }
      const client2 = await pool.connect();
      try {
        const { rows: toEmbed } = await client2.query(
          `SELECT c.id, c.content FROM chunks c LEFT JOIN embeddings e ON e.chunk_id = c.id WHERE c.document_id = $1 AND e.id IS NULL`,
          [documentId]
        );
        for (let i = 0; i < toEmbed.length; i += EMBED_BATCH_SIZE) {
          const batch = toEmbed.slice(i, i + EMBED_BATCH_SIZE);
          const texts = batch.map((c) => c.content);
          const embeddings = await getEmbeddings(texts);
          for (let j = 0; j < batch.length && j < embeddings.length; j++) {
            await client2.query('INSERT INTO embeddings (chunk_id, embedding) VALUES ($1, $2::vector)', [batch[j].id, '[' + embeddings[j].join(',') + ']']);
            totalEmbedded++;
          }
        }
      } finally {
        client2.release();
      }
    }
    return reply.send({
      ok: true,
      message: 'Drive source ingested and embedded.',
      files_ingested: toProcess.length,
      chunks: totalChunks,
      embedded: totalEmbedded,
    });
  } catch (err) {
    fastify.log.error(err, 'Admin Google ingest failed');
    return reply.code(500).send({ error: err.message || String(err), message: 'Drive ingest failed. Check server logs.' });
  }
});

// --- Chat sessions API: create session, list sessions, get session messages, send message (runs ask pipeline, stores reply). All scoped by request.user.userId. ---
fastify.post('/chat/sessions', { preHandler: async (request, reply) => { requireAuth(request, reply); } }, async (request, reply) => {
  if (!request.user) return;
  const userId = request.user.userId;
  const client = await pool.connect();
  try {
    const { rows } = await client.query(
      'INSERT INTO chat_sessions (user_id, created_at, updated_at) VALUES ($1, NOW(), NOW()) RETURNING id, created_at, updated_at',
      [userId]
    );
    return { session: rows[0] };
  } catch (err) {
    fastify.log.error(err);
    reply.status(500);
    return { error: err.message };
  } finally {
    client.release();
  }
});

// GET /chat/sessions - list sessions for current user (newest first)
fastify.get('/chat/sessions', { preHandler: async (request, reply) => { requireAuth(request, reply); } }, async (request, reply) => {
  if (!request.user) return;
  const userId = request.user.userId;
  const limit = Math.min(parseInt(request.query.limit || '50', 10) || 50, 100);
  const client = await pool.connect();
  try {
    const { rows } = await client.query(
      `SELECT s.id, s.created_at, s.updated_at,
              (SELECT COUNT(*) FROM chat_messages m WHERE m.session_id = s.id) AS message_count
       FROM chat_sessions s
       WHERE s.user_id = $1
       ORDER BY s.updated_at DESC
       LIMIT $2`,
      [userId, limit]
    );
    return { sessions: rows };
  } catch (err) {
    fastify.log.error(err);
    reply.status(500);
    return { error: err.message };
  } finally {
    client.release();
  }
});

// GET /chat/sessions/:id - get session with messages (only if session belongs to current user)
fastify.get('/chat/sessions/:id', { preHandler: async (request, reply) => { requireAuth(request, reply); } }, async (request, reply) => {
  if (!request.user) return;
  const id = parseInt(request.params.id, 10);
  const userId = request.user.userId;
  if (!id || isNaN(id)) return reply.code(400).send({ error: 'Invalid session id' });
  const client = await pool.connect();
  try {
    const sessionRes = await client.query('SELECT id, created_at, updated_at FROM chat_sessions WHERE id = $1 AND user_id = $2', [id, userId]);
    if (sessionRes.rows.length === 0) return reply.code(404).send({ error: 'Session not found' });
    const { rows: messages } = await client.query(
      'SELECT id, session_id, role, content, created_at FROM chat_messages WHERE session_id = $1 ORDER BY created_at ASC',
      [id]
    );
    return { session: sessionRes.rows[0], messages };
  } catch (err) {
    fastify.log.error(err);
    reply.status(500);
    return { error: err.message };
  } finally {
    client.release();
  }
});

// DELETE /chat/sessions/:id - delete session and its messages (only if session belongs to current user)
fastify.delete('/chat/sessions/:id', { preHandler: async (request, reply) => { requireAuth(request, reply); } }, async (request, reply) => {
  if (!request.user) return;
  const id = parseInt(request.params.id, 10);
  const userId = request.user.userId;
  if (!id || isNaN(id)) return reply.code(400).send({ error: 'Invalid session id' });
  const client = await pool.connect();
  try {
    const res = await client.query('DELETE FROM chat_sessions WHERE id = $1 AND user_id = $2 RETURNING id', [id, userId]);
    if (res.rowCount === 0) return reply.code(404).send({ error: 'Session not found' });
    return { ok: true, deleted: id };
  } catch (err) {
    fastify.log.error(err);
    reply.status(500);
    return { error: err.message };
  } finally {
    client.release();
  }
});

// POST /chat/sessions/:id/send - add user message, run ask, add assistant message, return both (only if session belongs to current user)
fastify.post('/chat/sessions/:id/send', { preHandler: async (request, reply) => { requireAuth(request, reply); } }, async (request, reply) => {
  if (!request.user) return;
  const id = parseInt(request.params.id, 10);
  const userId = request.user.userId;
  const body = request.body || {};
  const message = (body.message || body.content || body.q || body.question || '').trim();
  if (!id || isNaN(id)) return reply.code(400).send({ error: 'Invalid session id' });
  if (!message) return reply.code(400).send({ error: 'Missing message in body: { message }' });

  const client = await pool.connect();
  try {
    const sessionRes = await client.query('SELECT id FROM chat_sessions WHERE id = $1 AND user_id = $2', [id, userId]);
    if (sessionRes.rows.length === 0) {
      client.release();
      return reply.code(404).send({ error: 'Session not found' });
    }

    await client.query(
      'INSERT INTO chat_messages (session_id, role, content) VALUES ($1, $2, $3)',
      [id, 'user', message]
    );
    const userMsgRes = await client.query(
      'SELECT id, session_id, role, content, created_at FROM chat_messages WHERE session_id = $1 ORDER BY id DESC LIMIT 1',
      [id]
    );
    const userMessage = userMsgRes.rows[0];
    client.release();

    const deps = ragDeps();
    const result = isBookSearchQuery(message)
      ? await ragQuery.runCatalogOnlyQuery(message, deps)
      : await ragQuery.runRagQuery(message, {
          k: body.k || 5,
          document: (body.document || body.doc || '').trim() || null,
          min_similarity: body.min_similarity != null ? parseFloat(body.min_similarity) : null,
        }, deps);

    const client2 = await pool.connect();
    try {
      await client2.query('UPDATE chat_sessions SET updated_at = NOW() WHERE id = $1', [id]);
      await client2.query(
        'INSERT INTO chat_messages (session_id, role, content) VALUES ($1, $2, $3)',
        [id, 'assistant', result.answer]
      );
      const assistantMsgRes = await client2.query(
        'SELECT id, session_id, role, content, created_at FROM chat_messages WHERE session_id = $1 ORDER BY id DESC LIMIT 1',
        [id]
      );
      const assistantMessage = assistantMsgRes.rows[0];
      return { session_id: id, user_message: userMessage, assistant_message: assistantMessage };
    } finally {
      client2.release();
    }
  } catch (err) {
    fastify.log.error(err);
    reply.status(500);
    return { error: err.message || String(err), hint: err.code === 'ECONNREFUSED' ? 'Start embedding service and/or Ollama.' : undefined };
  }
});

// ---------------------------------------------------------------------------
// Admin UI: status view + document ingestion (admin only: aikamsingh1000@gmail.com)
// ---------------------------------------------------------------------------
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { crawlUrl, htmlToText } = require('./lib/html-to-text');
const { chunkText } = require('./lib/chunk-text');
const pdf = require('pdf-parse');

function slugFromUrl(url) {
  try {
    const u = new URL(url);
    let name = u.hostname.replace(/^www\./, '') + (u.pathname === '/' ? '' : u.pathname.replace(/\//g, '_'));
    if (name.length > 200) name = name.slice(0, 200);
    return name.replace(/[^a-zA-Z0-9_.-]/g, '_') || 'url';
  } catch (e) {
    fastify.log.debug(e, 'slugFromUrl: invalid URL, using fallback name');
    return 'url_' + Date.now();
  }
}

const ADMIN_PAGE_HTML = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Admin</title></head><body>
<h1>Admin</h1>
<p><a href="/">Back to RAG API</a> | <a href="/auth/logout">Log out</a></p>
<div id="adminError" style="display:none; margin:1em 0; padding:0.75em; background:#fdd; border:1px solid #c00; color:#c00;"></div>
<h2>Status</h2>
<pre id="status">Loading…</pre>
<h2>Ingest document (PDF)</h2>
<p>Upload a PDF to ingest and embed (chunks + embeddings in DB).</p>
<form id="ingestForm" enctype="multipart/form-data" method="post" action="/admin/ingest">
  <p><input type="file" name="file" accept=".pdf" required /></p>
  <p><button type="submit">Ingest PDF</button></p>
</form>
<p id="ingestResult" style="margin-top:1em;"></p>
<h2>Ingest URL (static HTML)</h2>
<p>Enter a URL to crawl: fetch HTML, normalize text, chunk and embed. Content becomes searchable.</p>
<form id="ingestUrlForm">
  <p><input type="url" name="url" id="ingestUrlInput" placeholder="https://example.com/page" size="50" required /></p>
  <p><button type="submit">Ingest URL</button></p>
</form>
<p id="ingestUrlResult" style="margin-top:1em;"></p>
<h2>Google Drive (read-only)</h2>
<p id="googleStatus">Loading…</p>
<p><a href="/auth/google" id="googleConnect">Connect Google Drive</a> <span id="googleConnected" style="display:none;">Connected. </span></p>
<div id="googleIngestBlock" style="display:none;">
  <p>Ingest one file or one folder (all supported files inside). Use file ID or folder ID from Drive (or list root below).</p>
  <form id="googleIngestForm">
    <p><label>File ID: <input type="text" name="fileId" id="googleFileId" placeholder="e.g. 1abc..." size="30" /></label></p>
    <p><label>Folder ID: <input type="text" name="folderId" id="googleFolderId" placeholder="e.g. root or folder ID" size="30" /></label></p>
    <p><button type="button" id="googleListRoot">List root folder</button> <button type="submit">Ingest</button></p>
  </form>
  <pre id="googleListOut" style="display:none; font-size:0.9em; max-height:200px; overflow:auto;"></pre>
  <p id="googleIngestResult" style="margin-top:0.5em;"></p>
</div>
<script>
  (function() {
    var err = (new URLSearchParams(window.location.search)).get('error');
    var msg = { google_config: 'Google Drive is not configured (set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET) or the redirect URI is wrong.', google_denied: 'Google consent was denied or the authorization code was missing.', google_token: 'Failed to save Google tokens. Check server logs.' }[err];
    if (msg) { var el = document.getElementById('adminError'); el.textContent = msg; el.style.display = 'block'; }
  })();
  fetch('/status').then(function(r) { return r.json(); }).then(function(d) {
    document.getElementById('status').textContent = JSON.stringify(d, null, 2);
  }).catch(function(e) { document.getElementById('status').textContent = 'Error: ' + (e.message || e); });
  document.getElementById('ingestForm').onsubmit = function(e) {
    e.preventDefault();
    var resultEl = document.getElementById('ingestResult');
    resultEl.textContent = 'Uploading and ingesting…';
    fetch('/admin/ingest', { method: 'POST', body: new FormData(this) }).then(function(r) { return r.json().then(function(d) { return { ok: r.ok, data: d }; }); })
      .then(function(o) {
        if (o.ok) resultEl.textContent = 'Done. ' + (o.data.message || '') + (o.data.embedded !== undefined ? ' Embedded ' + o.data.embedded + ' chunks.' : '');
        else resultEl.innerHTML = 'Error: ' + (o.data.error || o.data.message || 'Unknown');
      }).catch(function(e) { resultEl.textContent = 'Error: ' + (e.message || e); });
  };
  document.getElementById('ingestUrlForm').onsubmit = function(e) {
    e.preventDefault();
    var url = document.getElementById('ingestUrlInput').value.trim();
    var resultEl = document.getElementById('ingestUrlResult');
    resultEl.textContent = 'Fetching and ingesting…';
    fetch('/admin/ingest-url', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: url }) })
      .then(function(r) { return r.json().then(function(d) { return { ok: r.ok, data: d }; }); })
      .then(function(o) {
        if (o.ok) resultEl.textContent = 'Done. ' + (o.data.message || '') + (o.data.chunks !== undefined ? ' Chunks: ' + o.data.chunks + '.' : '') + (o.data.embedded !== undefined ? ' Embedded: ' + o.data.embedded + '.' : '');
        else resultEl.innerHTML = 'Error: ' + (o.data.error || o.data.message || 'Unknown');
      }).catch(function(e) { resultEl.textContent = 'Error: ' + (e.message || e); });
  };
  fetch('/auth/google/status').then(function(r) { return r.json().then(function(d) { return { ok: r.ok, data: d }; }); }).then(function(o) {
    var statusEl = document.getElementById('googleStatus');
    var linkEl = document.getElementById('googleConnect');
    var connectedEl = document.getElementById('googleConnected');
    var block = document.getElementById('googleIngestBlock');
    if (!o.ok) { statusEl.textContent = 'Error: ' + (o.data.error || o.data.message || 'Forbidden. Admin only.'); return; }
    var d = o.data;
    if (d.connected) { statusEl.textContent = 'Connected (read-only).'; linkEl.textContent = 'Reconnect Google'; connectedEl.style.display = 'inline'; block.style.display = 'block'; }
    else { statusEl.textContent = 'Not connected. Connect to ingest one Drive file or folder.' + (d.error ? ' ' + d.error : ''); }
  }).catch(function(e) { document.getElementById('googleStatus').textContent = 'Error: ' + (e.message || e); });
  document.getElementById('googleListRoot').onclick = function() {
    var out = document.getElementById('googleListOut');
    out.style.display = 'block';
    out.textContent = 'Loading…';
    fetch('/admin/google/list?folderId=root').then(function(r) { return r.json(); }).then(function(d) {
      if (d.error) { out.textContent = 'Error: ' + d.error; return; }
      out.textContent = (d.files || []).map(function(f) { return f.id + '  ' + (f.name || '') + '  (' + (f.mimeType || '') + ')'; }).join('\n') || 'No files.';
    }).catch(function(e) { out.textContent = 'Error: ' + (e.message || e); });
  };
  document.getElementById('googleIngestForm').onsubmit = function(e) {
    e.preventDefault();
    var fileId = document.getElementById('googleFileId').value.trim();
    var folderId = document.getElementById('googleFolderId').value.trim();
    if (!fileId && !folderId) { folderId = 'root'; }
    var resultEl = document.getElementById('googleIngestResult');
    resultEl.textContent = 'Ingesting…';
    fetch('/admin/google/ingest', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fileId: fileId || undefined, folderId: folderId || undefined }) })
      .then(function(r) { return r.json().then(function(d) { return { ok: r.ok, data: d }; }); })
      .then(function(o) {
        if (o.ok) resultEl.textContent = 'Done. ' + (o.data.message || '') + ' Files: ' + (o.data.files_ingested || 0) + ', chunks: ' + (o.data.chunks || 0) + ', embedded: ' + (o.data.embedded || 0) + '.';
        else resultEl.innerHTML = 'Error: ' + (o.data.error || o.data.message || 'Unknown');
      }).catch(function(e) { resultEl.textContent = 'Error: ' + (e.message || e); });
  };
</script>
</body></html>`;

fastify.get('/admin', { preHandler: [async (req, reply) => { requireAuth(req, reply); }, async (req, reply) => { requireAdmin(req, reply); }] }, async (request, reply) => {
  reply.type('text/html').send(ADMIN_PAGE_HTML);
});

fastify.post('/admin/ingest', { preHandler: [async (req, reply) => { requireAuth(req, reply); }, async (req, reply) => { requireAdmin(req, reply); }] }, async (request, reply) => {
  reply.type('application/json');
  const data = await request.file();
  if (!data) {
    return reply.code(400).send({ error: 'No file uploaded', message: 'Select a PDF file.' });
  }
  const ext = path.extname(data.filename || '').toLowerCase();
  if (ext !== '.pdf') {
    return reply.code(400).send({ error: 'Invalid file type', message: 'Only PDF is allowed.' });
  }
  const uploadsDir = path.join(process.cwd(), 'data', 'uploads');
  if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
  const safeName = `ingest_${Date.now()}_${Math.random().toString(36).slice(2, 10)}.pdf`;
  const savePath = path.join(uploadsDir, safeName);
  const buffer = await data.toBuffer();
  fs.writeFileSync(savePath, buffer);

  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(process.cwd(), 'scripts', 'ingest-and-embed.js'), savePath], {
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const timeout = setTimeout(() => {
      child.kill('SIGTERM');
      resolve(reply.code(500).send({ error: 'Ingestion timed out', message: 'Try again or run ingest manually.' }));
    }, 300000);
    child.on('close', (code) => {
      clearTimeout(timeout);
        if (code === 0) {
        try {
          const lastLine = stdout.trim().split('\n').pop() || '';
          const embeddedMatch = lastLine.match(/Embedded (\d+) chunks/);
          const embedded = embeddedMatch ? parseInt(embeddedMatch[1], 10) : undefined;
          resolve(reply.send({ ok: true, message: 'Document ingested and embedded.', embedded }));
        } catch (e) {
          fastify.log.warn(e, 'Admin ingest: could not parse embedded count from script output');
          resolve(reply.send({ ok: true, message: 'Document ingested and embedded.' }));
        }
      } else {
        resolve(reply.code(500).send({ error: 'Ingestion failed', message: stderr.slice(-500) || stdout.slice(-500) || 'See server logs.' }));
      }
    });
  });
});

fastify.post('/admin/ingest-url', { preHandler: [async (req, reply) => { requireAuth(req, reply); }, async (req, reply) => { requireAdmin(req, reply); }] }, async (request, reply) => {
  reply.type('application/json');
  const url = (request.body && request.body.url) ? String(request.body.url).trim() : '';
  if (!url || !url.startsWith('http')) {
    return reply.code(400).send({ error: 'Invalid URL', message: 'Provide a valid http(s) URL in body: { url: "..." }' });
  }
  try {
    const { text } = await crawlUrl(url, { timeout: 30000 });
    if (!text || text.length < 30) {
      return reply.code(400).send({ error: 'Too little text', message: 'Could not extract enough text from the page.' });
    }
    const docName = slugFromUrl(url);
    const chunks = chunkText(text);
    const client = await pool.connect();
    let documentId;
    try {
      const existing = await client.query('SELECT id FROM documents WHERE source_type = $1 AND source_id = $2', ['url', url]);
      if (existing.rows.length > 0) {
        documentId = existing.rows[0].id;
        await client.query('DELETE FROM chunks WHERE document_id = $1', [documentId]);
        await client.query('UPDATE documents SET name = $1, content = $2 WHERE id = $3', [docName, text, documentId]);
      } else {
        const docRes = await client.query(
          'INSERT INTO documents (name, content, source_type, source_id) VALUES ($1, $2, $3, $4) RETURNING id',
          [docName, text, 'url', url]
        );
        documentId = docRes.rows[0].id;
      }
      for (const { content, position } of chunks) {
        await client.query('INSERT INTO chunks (document_id, content, position) VALUES ($1, $2, $3)', [documentId, content, position]);
      }
    } finally {
      client.release();
    }
    const client2 = await pool.connect();
    let embedded = 0;
    try {
      const { rows: toEmbed } = await client2.query(
        `SELECT c.id, c.content FROM chunks c LEFT JOIN embeddings e ON e.chunk_id = c.id WHERE c.document_id = $1 AND e.id IS NULL`,
        [documentId]
      );
      for (let i = 0; i < toEmbed.length; i += EMBED_BATCH_SIZE) {
        const batch = toEmbed.slice(i, i + EMBED_BATCH_SIZE);
        const texts = batch.map((c) => c.content);
        const embeddings = await getEmbeddings(texts);
        for (let j = 0; j < batch.length && j < embeddings.length; j++) {
          await client2.query('INSERT INTO embeddings (chunk_id, embedding) VALUES ($1, $2::vector)', [batch[j].id, '[' + embeddings[j].join(',') + ']']);
          embedded++;
        }
      }
    } finally {
      client2.release();
    }
    return reply.send({ ok: true, message: 'URL ingested and embedded.', document_id: documentId, document_name: docName, chunks: chunks.length, embedded });
  } catch (err) {
    fastify.log.error(err, 'Admin ingest-url failed');
    return reply.code(500).send({ error: err.message || String(err), message: 'Crawl or embed failed. Check server logs.' });
  }
});

// Static prompt: LLM responds to the fixed prompt defined in lib/llm.js (no RAG)
fastify.get('/prompt', async (request, reply) => {
  reply.type('application/json');
  try {
    const result = await llm.respondToStaticPrompt();
    return result;
  } catch (err) {
    fastify.log.error(err);
    reply.status(500);
    const msg = err.code === 'ECONNREFUSED'
      ? 'Cannot reach Ollama. Is it running? Start the Ollama app or run: ollama serve'
      : (err.message || String(err));
    return { error: msg, code: err.code || undefined };
  }
});

const start = async () => {
  try {
    await registerPluginsAndAuth();
    try {
      await ensureAdminUser();
    } catch (e) {
      fastify.log.warn('Auth: could not ensure admin user (run migration 09-users-auth.sql?): ' + (e.message || e));
    }
    await fastify.listen({ port: 3000, host: '0.0.0.0' });
  } catch (err) {
    fastify.log.error(err);
    process.exit(1);
  }
};

start();
