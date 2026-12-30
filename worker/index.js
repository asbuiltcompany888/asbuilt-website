// As-Built Company client file portal: API Worker.
// Serves /api/* and hands every other request to the static site (env.ASSETS).
//
// Bindings (see wrangler.portal.json and portal-setup.md):
//   ASSETS  static site        DB     D1 database        FILES  private R2 bucket
// Secrets (set in the Cloudflare dashboard, never in this repo):
//   OWNER_EMAILS            comma-separated emails that may use /portal/admin/
//   RESEND_API_KEY          sends the sign-in codes and notices
//   STRIPE_SECRET_KEY       creates Checkout payments        (optional until Stripe is ready)
//   STRIPE_WEBHOOK_SECRET   verifies Stripe's "paid" message (optional until Stripe is ready)
// Plain variable: MAIL_FROM, e.g. "As-Built Company <hello@asbuiltcompany.com>"

const COOKIE = 'abp_session';
const SESSION_DAYS = 30;
const CODE_MINUTES = 10;
const CODE_TRIES = 5;
const CODES_PER_HOUR = 5;
const LINK_SECONDS = 300;
// Owner password: wrong tries allowed per visitor in 15 minutes, and per owner email in an hour. The emailed code always works.
const PASS_TRIES_VISITOR = 8;
const PASS_TRIES_EMAIL = 30;
const FRESH_MINUTES = 15; // a sign-in by emailed code this recent may set a new password without the old one
const MAX_UPLOAD = 100 * 1024 * 1024;
const MAX_PREVIEW = 8 * 1024 * 1024;
const MAX_PAGES = 300;
// Payment QR codes the owner uploads (kept in the private bucket, shown only to signed-in clients).
const PAY_QR = { zelle: 'Zelle', paypal: 'PayPal', venmo: 'Venmo' };
const MAX_QR = 2 * 1024 * 1024;
const MAX_QUOTE_PDF = 20 * 1024 * 1024;
// Who a check is written to.
const CHECK_PAYEE = 'Jonathan Chen';
// Versions of the Terms and Conditions a client can accept with a quote. Each has a dated copy at
// /terms/<version>.txt that must never change. Add the new version here before the quote page uses it.
const TERMS_VERSIONS = ['2026-12-15', '2026-12-22'];
const STRIPE_VERSION = '2026-11-18.endive';
// Card payments add this percent on top of the balance (the client covers the card cost).
// Paying the owner directly (Zelle, Venmo, PayPal, check, bank transfer) has no fee.
const CARD_FEE_PERCENT = 3;
function cardFee(cents) { return Math.ceil(cents * CARD_FEE_PERCENT / 100); }

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS jobs (
     id TEXT PRIMARY KEY, client_name TEXT NOT NULL, client_email TEXT NOT NULL, address TEXT NOT NULL,
     amount_cents INTEGER NOT NULL DEFAULT 0, paid INTEGER NOT NULL DEFAULT 0, pending INTEGER NOT NULL DEFAULT 0,
     paid_at INTEGER, paid_method TEXT, stripe_session TEXT, stripe_ref TEXT, notified_at INTEGER,
     created_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS jobs_email ON jobs (client_email)`,
  `CREATE TABLE IF NOT EXISTS files (
     id TEXT PRIMARY KEY, job_id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL,
     ctype TEXT, pages INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, unlocked INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS files_job ON files (job_id)`,
  `CREATE TABLE IF NOT EXISTS otp (
     email TEXT PRIMARY KEY, code_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
     sent INTEGER NOT NULL DEFAULT 0, window_start INTEGER NOT NULL)`,
  // Named portal_sessions because the shared database already has another system's "sessions" table.
  `CREATE TABLE IF NOT EXISTS portal_sessions (token_hash TEXT PRIMARY KEY, email TEXT NOT NULL, expires_at INTEGER NOT NULL)`,
  // Download record: who asked for which file (link_*) and when the file was actually sent (at, ip).
  // Kept even if the job is deleted later, as evidence for a card dispute.
  `CREATE TABLE IF NOT EXISTS downloads (
     id TEXT PRIMARY KEY, job_id TEXT NOT NULL, address TEXT, file_id TEXT NOT NULL, file_name TEXT NOT NULL, file_size INTEGER,
     email TEXT NOT NULL, role TEXT NOT NULL, link_at INTEGER NOT NULL, link_ip TEXT, at INTEGER, ip TEXT, ua TEXT,
     hits INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS downloads_job ON downloads (job_id)`,
  // Ledger: every payment received for a job. final = 1 is the payment that cleared the balance and
  // released the files. jobs.amount_cents is what is still owed; job total = payments + what is owed.
  `CREATE TABLE IF NOT EXISTS payments (
     id TEXT PRIMARY KEY, job_id TEXT NOT NULL, cents INTEGER NOT NULL, method TEXT NOT NULL, note TEXT,
     ref TEXT, final INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS payments_job ON payments (job_id)`,
  // Quotes accepted on the website quote page. code = the packed quote (the part after #q= in a quote link).
  // terms = the version of the Terms and Conditions the client agreed to. Older rows have no terms: those were
  // signed on screen, and the signature is a PNG in the private bucket at signed/<id>.png.
  `CREATE TABLE IF NOT EXISTS signed_quotes (
     id TEXT PRIMARY KEY, code TEXT NOT NULL, number TEXT, name TEXT NOT NULL, email TEXT NOT NULL, address TEXT NOT NULL,
     total_cents INTEGER NOT NULL DEFAULT 0, deposit_cents INTEGER NOT NULL DEFAULT 0, signed_at INTEGER NOT NULL,
     ip TEXT, ua TEXT, job_id TEXT, terms TEXT)`,
  // Paperwork kept with a job. info = what the invoice and receipts print (line items, sq ft, number, dates) for jobs
  // that did not come from a website quote. quote_name = a quote PDF the owner attached, at jobs/<id>/quote.pdf.
  // Wrong owner-password tries. who = a hash of the visitor's address, or of the owner email.
  `CREATE TABLE IF NOT EXISTS portal_pass_tries (who TEXT PRIMARY KEY, tries INTEGER NOT NULL, until INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS portal_papers (
     job_id TEXT PRIMARY KEY, info TEXT, quote_name TEXT, quote_at INTEGER)`,
];

const state = { ready: false, key: null };

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const __worker = {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    try {
      return await api(request, env, url);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error('portal error', e && e.stack || e);
      return json({ error: 'Something went wrong. Please try again.' }, 500);
    }
  },
};
export default __worker;

// ---------------------------------------------------------------- routing

async function api(request, env, url) {
  const m = request.method;
  let p;
  try { p = url.pathname.slice(5).split('/').filter(Boolean).map(decodeURIComponent); }
  catch (e) { throw new HttpError(400, 'Bad address.'); }
  if (!env.DB || !env.FILES) throw new HttpError(503, 'The portal is not set up yet.');
  await ready(env);

  if (m === 'POST' && p[0] === 'stripe' && p[1] === 'webhook' && p.length === 2) return stripeWebhook(request, env);
  if (m === 'GET' && p[0] === 'dl' && p.length === 2) return download(request, env, p[1]);

  // Every other change must come from our own pages (blocks cross-site form posts).
  if (m !== 'GET' && request.headers.get('Origin') !== url.origin) throw new HttpError(403, 'Request not allowed.');

  if (p[0] === 'auth' && m === 'POST' && p.length === 2) {
    if (p[1] === 'request') return authRequest(request, env);
    if (p[1] === 'verify') return authVerify(request, env);
    if (p[1] === 'password') return authPassword(request, env);
    if (p[1] === 'logout') return authLogout(request, env);
  }

  // The quote page (no sign-in) hands in an accepted quote.
  if (p[0] === 'quotes' && p[1] === 'signed' && p.length === 2 && m === 'POST') return saveSignedQuote(request, env, url);
  // Short link used in emails: opens the signed quote sheet. The long quote code stays out of the email.
  if (p[0] === 'quotes' && p[1] === 'signed' && p.length === 4 && p[3] === 'open' && m === 'GET') {
    const k = url.searchParams.get('k') || '';
    const row = k && safeEqual(k, await signedKey(p[2])) &&
      await env.DB.prepare(`SELECT id, code FROM signed_quotes WHERE id = ?`).bind(p[2]).first();
    if (!row) throw new HttpError(404, 'Signed quote not found.');
    return new Response(null, { status: 302, headers: { Location: url.origin + '/quote/#q=' + row.code + '&signed=' + row.id + '&k=' + k, 'Cache-Control': 'no-store' } });
  }
  // The acceptance (or the signature picture on older quotes): for whoever holds the key from the signed-quote email, or a signed-in owner.
  if (p[0] === 'quotes' && p[1] === 'signed' && p.length === 4 && p[3] === 'signature' && m === 'GET') {
    const k = url.searchParams.get('k') || '';
    if (!(k && safeEqual(k, await signedKey(p[2])))) {
      const who = await getSession(request, env);
      if (!who) throw new HttpError(401, 'Please sign in.');
      owner(who);
    }
    return signedSignature(env, p[2]);
  }

  const me = await getSession(request, env);
  if (!me) throw new HttpError(401, 'Please sign in.');

  if (p[0] === 'quotes' && p[1] === 'signed' && p.length === 3 && m === 'DELETE') return deleteSignedQuote(env, owner(me), p[2]);

  if (p[0] === 'jobs') {
    if (p.length === 1 && m === 'GET') return listJobs(env, me);
    if (p.length === 1 && m === 'POST') return createJob(request, env, owner(me));
    if (p.length === 2 && m === 'PATCH') return updateJob(request, env, owner(me), p[1]);
    if (p.length === 2 && m === 'DELETE') return deleteJob(env, owner(me), p[1]);
    if (p.length === 3 && p[2] === 'papers' && m === 'GET') return getPapers(env, me, p[1]);
    if (p.length === 3 && p[2] === 'papers' && m === 'PUT') return savePapers(request, env, owner(me), p[1]);
    if (p.length === 4 && p[2] === 'papers' && p[3] === 'quote') {
      if (m === 'GET') return getQuotePdf(env, me, p[1]);
      if (m === 'PUT') return putQuotePdf(request, env, owner(me), p[1], url);
      if (m === 'DELETE') return deleteQuotePdf(env, owner(me), p[1]);
    }
    if (p.length === 3 && m === 'POST') {
      if (p[2] === 'paid') return markPaid(request, env, owner(me), p[1]);
      if (p[2] === 'payments') return addPayment(request, env, owner(me), p[1]);
      if (p[2] === 'notify') return notifyClient(env, owner(me), p[1], url);
      if (p[2] === 'files') return uploadFile(request, env, owner(me), p[1], url);
      if (p[2] === 'checkout') return checkout(env, me, p[1], url);
    }
  }
  if (p[0] === 'files') {
    if (p.length === 2 && m === 'DELETE') return deleteFile(env, owner(me), p[1]);
    if (p.length === 3 && p[2] === 'unlock' && m === 'POST') return unlockFile(request, env, owner(me), p[1]);
    if (p.length === 3 && p[2] === 'link' && m === 'POST') return fileLink(request, env, me, p[1]);
    if (p.length === 4 && p[2] === 'preview' && m === 'PUT') return putPreview(request, env, owner(me), p[1], p[3]);
    if (p.length === 4 && p[2] === 'preview' && m === 'GET') return getPreview(env, me, p[1], p[3]);
  }
  if (p[0] === 'payments' && p.length === 2 && m === 'DELETE') return deletePayment(env, owner(me), p[1]);
  if (p[0] === 'settings' && p[1] === 'password' && p.length === 2 && m === 'PUT') return setPassword(request, env, owner(me));
  if (p[0] === 'settings' && p.length === 1 && m === 'PUT') return saveSettings(request, env, owner(me));
  if (p[0] === 'settings' && p[1] === 'qr' && p.length === 3 && m === 'PUT') return putPayQr(request, env, owner(me), p[2]);
  if (p[0] === 'settings' && p[1] === 'qr' && p.length === 3 && m === 'DELETE') return deletePayQr(env, owner(me), p[2]);
  if (p[0] === 'pay' && p[1] === 'qr' && p.length === 3 && m === 'GET') return getPayQr(env, p[2]);
  if (p[0] === 'import' && p[1] === 'ledger' && p.length === 2 && m === 'POST') return importLedger(request, env, owner(me));

  throw new HttpError(404, 'Not found.');
}

function owner(me) {
  if (!me.owner) throw new HttpError(403, 'Owner sign-in needed.');
  return me;
}

// ---------------------------------------------------------------- setup + helpers

async function ready(env) {
  if (state.ready) return;
  await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
  // The live table was made before the terms column existed: add it once.
  try { await env.DB.prepare(`SELECT terms FROM signed_quotes LIMIT 1`).first(); }
  catch (e) {
    try { await env.DB.prepare(`ALTER TABLE signed_quotes ADD COLUMN terms TEXT`).run(); }
    catch (e2) { await env.DB.prepare(`SELECT terms FROM signed_quotes LIMIT 1`).first(); } // another copy added it first
  }
  // files.unlocked = the owner released this one file before the job was paid. Same one-time addition.
  try { await env.DB.prepare(`SELECT unlocked FROM files LIMIT 1`).first(); }
  catch (e) {
    try { await env.DB.prepare(`ALTER TABLE files ADD COLUMN unlocked INTEGER NOT NULL DEFAULT 0`).run(); }
    catch (e2) { await env.DB.prepare(`SELECT unlocked FROM files LIMIT 1`).first(); }
  }
  // portal_sessions.via = how this sign-in was made ('code' or 'password'). Same one-time addition.
  try { await env.DB.prepare(`SELECT via FROM portal_sessions LIMIT 1`).first(); }
  catch (e) {
    try { await env.DB.prepare(`ALTER TABLE portal_sessions ADD COLUMN via TEXT`).run(); }
    catch (e2) { await env.DB.prepare(`SELECT via FROM portal_sessions LIMIT 1`).first(); }
  }
  // The key that signs download links and hashes sign-in codes lives only in the private database.
  await env.DB.prepare(`INSERT OR IGNORE INTO settings (key, value) VALUES ('signing_key', ?)`).bind(randomId(32)).run();
  state.key = await env.DB.prepare(`SELECT value FROM settings WHERE key = 'signing_key'`).first('value');
  state.ready = true;
}

function json(data, status, extra) {
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
  if (extra) for (const k in extra) headers[k] = extra[k];
  return new Response(JSON.stringify(data), { status: status || 200, headers });
}

async function body(request) {
  try {
    const b = await request.json();
    if (b && typeof b === 'object') return b;
  } catch (e) { /* fall through */ }
  throw new HttpError(400, 'Bad request.');
}

function randomId(bytes) {
  const a = new Uint8Array(bytes || 16);
  crypto.getRandomValues(a);
  let s = '';
  for (const b of a) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function hex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256(text) {
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

async function hmacHex(secret, text) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text)));
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

function cleanEmail(v) {
  const e = String(v || '').trim().toLowerCase();
  return e.length <= 200 && /^[^\s@<>,;"']+@[^\s@<>,;"']+\.[a-z0-9-]{2,}$/.test(e) ? e : '';
}

function cleanText(v, max) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

function owners(env) {
  return String(env.OWNER_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function money(cents) {
  return '$' + (cents / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

// linkWords: optional { address: words }. In the HTML version those links show as the words instead of the full address.
async function sendEmail(env, to, subject, text, linkWords) {
  if (!env.RESEND_API_KEY) throw new HttpError(503, 'Email is not set up yet.');
  const html = '<div style="font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;color:#0A1F3D">' +
    esc(text).replace(/(https?:\/\/[^\s<]+)/g, (u) => {
      const words = linkWords && Object.prototype.hasOwnProperty.call(linkWords, u.replace(/&amp;/g, '&')) ? linkWords[u.replace(/&amp;/g, '&')] : '';
      return '<a href="' + u + '">' + (words ? '<b>' + esc(words) + '</b>' : u) + '</a>';
    }).replace(/\n/g, '<br>') + '</div>';
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: env.MAIL_FROM || 'As-Built Company <hello@asbuiltcompany.com>', to: [to], subject, text, html }),
  });
  if (!r.ok) {
    console.error('email failed', r.status, await r.text());
    return false;
  }
  return true;
}

// ---------------------------------------------------------------- sign-in (one-time email code)

async function authRequest(request, env) {
  const email = cleanEmail((await body(request)).email);
  if (!email) throw new HttpError(400, 'Please enter a valid email address.');
  if (!env.RESEND_API_KEY) throw new HttpError(503, 'Email sign-in is not set up yet.');
  const now = Date.now();
  // Same answer whether or not the email is known, so nobody can test who is a client.
  const done = json({ ok: true });
  const known = owners(env).includes(email) ||
    !!(await env.DB.prepare(`SELECT 1 AS x FROM jobs WHERE client_email = ? LIMIT 1`).bind(email).first()) ||
    // A client who signed a quote has an account from that moment, before any job is added.
    !!(await env.DB.prepare(`SELECT 1 AS x FROM signed_quotes WHERE email = ? LIMIT 1`).bind(email).first());
  if (!known) return done;

  const row = await env.DB.prepare(`SELECT sent, window_start FROM otp WHERE email = ?`).bind(email).first();
  const inWindow = row && now - row.window_start < 3600e3;
  if (inWindow && row.sent >= CODES_PER_HOUR) return done;

  const n = new Uint32Array(1);
  crypto.getRandomValues(n);
  const code = String(n[0] % 1000000).padStart(6, '0');
  await env.DB.prepare(
    `INSERT OR REPLACE INTO otp (email, code_hash, expires_at, attempts, sent, window_start) VALUES (?, ?, ?, 0, ?, ?)`
  ).bind(email, await sha256(state.key + ':' + email + ':' + code), now + CODE_MINUTES * 60e3,
    inWindow ? row.sent + 1 : 1, inWindow ? row.window_start : now).run();
  await sendEmail(env, email, 'Your As-Built Company sign-in code: ' + code,
    'Your sign-in code is ' + code + '\n\nIt works for ' + CODE_MINUTES + ' minutes. If you did not ask for it, you can ignore this email.\n\nAs-Built Company');
  return done;
}

async function authVerify(request, env) {
  const b = await body(request);
  const email = cleanEmail(b.email);
  const code = String(b.code || '').replace(/\D/g, '');
  const bad = new HttpError(400, 'That code is wrong or has expired. Please ask for a new one.');
  if (!email || code.length !== 6) throw bad;
  const now = Date.now();
  await env.DB.prepare(`UPDATE otp SET attempts = attempts + 1 WHERE email = ?`).bind(email).run();
  const row = await env.DB.prepare(`SELECT code_hash, expires_at, attempts FROM otp WHERE email = ?`).bind(email).first();
  if (!row || row.expires_at < now || row.attempts > CODE_TRIES) throw bad;
  if (!safeEqual(row.code_hash, await sha256(state.key + ':' + email + ':' + code))) throw bad;

  await env.DB.prepare(`DELETE FROM otp WHERE email = ?`).bind(email).run();
  return startSession(env, email, 'code');
}

async function startSession(env, email, via) {
  const now = Date.now(), token = randomId(32);
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM portal_sessions WHERE expires_at < ?`).bind(now),
    env.DB.prepare(`INSERT INTO portal_sessions (token_hash, email, expires_at, via) VALUES (?, ?, ?, ?)`)
      .bind(await sha256(token), email, now + SESSION_DAYS * 86400e3, via),
  ]);
  return json({ ok: true, email, owner: owners(env).includes(email) }, 200, {
    'Set-Cookie': `${COOKIE}=${token}; Path=/api; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}`,
  });
}

// ---- owner password. Only owners can have one; clients always use the emailed code.
// The browser never sends the password itself: it sends a 64-character key made from it (PBKDF2, 600,000 rounds, see
// passKey() in admin.js). We keep only a keyed, salted hash of that key, in settings under 'owner_pass:<email>'.

function passHash(salt, key) { return hmacHex(state.key, 'owner-pass:' + salt + ':' + key); }

async function passRow(env, email) {
  const v = await env.DB.prepare(`SELECT value FROM settings WHERE key = ?`).bind('owner_pass:' + email).first('value');
  return v ? JSON.parse(v) : null;
}

// Counts the try before checking it, so many tries at once cannot slip past the limit.
async function passTry(env, who, minutes, max) {
  const now = Date.now();
  await env.DB.prepare(`INSERT INTO portal_pass_tries (who, tries, until) VALUES (?, 1, ?)
    ON CONFLICT(who) DO UPDATE SET tries = CASE WHEN until < ? THEN 1 ELSE tries + 1 END, until = CASE WHEN until < ? THEN excluded.until ELSE until END`)
    .bind(who, now + minutes * 60e3, now, now).run();
  if ((await env.DB.prepare(`SELECT tries FROM portal_pass_tries WHERE who = ?`).bind(who).first('tries')) > max) {
    throw new HttpError(429, 'Too many tries. Wait a while, or sign in with an emailed code.');
  }
}

async function checkPassword(request, env, email, key) {
  const visitor = await sha256(state.key + ':pass-ip:' + (request.headers.get('CF-Connecting-IP') || ''));
  const account = await sha256(state.key + ':pass-email:' + email);
  await passTry(env, visitor, 15, PASS_TRIES_VISITOR);
  const isOwner = owners(env).includes(email);
  if (isOwner) await passTry(env, account, 60, PASS_TRIES_EMAIL);
  const row = isOwner ? await passRow(env, email) : null;
  const good = /^[0-9a-f]{64}$/.test(key) && safeEqual(row ? row.hash : 'x'.repeat(64), await passHash(row ? row.salt : 'none', key));
  if (good) await env.DB.prepare(`DELETE FROM portal_pass_tries WHERE who IN (?, ?) OR until < ?`).bind(visitor, account, Date.now()).run();
  return good;
}

async function authPassword(request, env) {
  const b = await body(request);
  const email = cleanEmail(b.email);
  // One answer for every failure, so nobody can test which email is the owner's.
  if (!email || !(await checkPassword(request, env, email, String(b.key || '')))) {
    throw new HttpError(400, 'Wrong email or password. If you have not chosen a password yet, use an emailed code.');
  }
  return startSession(env, email, 'password');
}

async function setPassword(request, env, me) {
  const b = await body(request);
  const key = String(b.key || '');
  if (!/^[0-9a-f]{64}$/.test(key)) throw new HttpError(400, 'Bad request.');
  if ((await passRow(env, me.email)) && !me.fresh && !(await checkPassword(request, env, me.email, String(b.current || '')))) {
    throw new HttpError(400, 'Your current password is wrong. If you forgot it, sign out and sign in with an emailed code.');
  }
  const salt = randomId(16);
  await env.DB.batch([
    env.DB.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)`)
      .bind('owner_pass:' + me.email, JSON.stringify({ salt, hash: await passHash(salt, key), at: Date.now() })),
    // Every other device has to sign in again.
    env.DB.prepare(`DELETE FROM portal_sessions WHERE email = ? AND token_hash <> ?`).bind(me.email, await sha256(cookieToken(request))),
  ]);
  try {
    await sendEmail(env, me.email, 'Your owner page password was changed',
      'The password for the As-Built Company owner page was just set or changed. Other devices were signed out.\n\n' +
      'If this was not you, sign in with an emailed code right away and choose a new password.\n\nAs-Built Company');
  } catch (e) { console.error('password notice failed', e); }
  return json({ ok: true });
}

function cookieToken(request) {
  const m = (request.headers.get('Cookie') || '').match(new RegExp('(?:^|;\\s*)' + COOKIE + '=([A-Za-z0-9_-]{20,})'));
  return m ? m[1] : '';
}

async function authLogout(request, env) {
  const token = cookieToken(request);
  if (token) await env.DB.prepare(`DELETE FROM portal_sessions WHERE token_hash = ?`).bind(await sha256(token)).run();
  return json({ ok: true }, 200, { 'Set-Cookie': `${COOKIE}=; Path=/api; HttpOnly; Secure; SameSite=Lax; Max-Age=0` });
}

async function getSession(request, env) {
  const token = cookieToken(request);
  if (!token) return null;
  const row = await env.DB.prepare(`SELECT email, expires_at, via FROM portal_sessions WHERE token_hash = ?`).bind(await sha256(token)).first();
  if (!row || row.expires_at < Date.now()) return null;
  const age = Date.now() - (row.expires_at - SESSION_DAYS * 86400e3);
  return { email: row.email, owner: owners(env).includes(row.email), fresh: row.via === 'code' && age < FRESH_MINUTES * 60e3 };
}

// ---------------------------------------------------------------- jobs

async function listJobs(env, me) {
  const jobs = me.owner
    ? (await env.DB.prepare(`SELECT * FROM jobs ORDER BY created_at DESC`).all()).results
    : (await env.DB.prepare(`SELECT * FROM jobs WHERE client_email = ? ORDER BY created_at DESC`).bind(me.email).all()).results;
  const files = me.owner
    ? (await env.DB.prepare(`SELECT * FROM files ORDER BY name`).all()).results
    : (await env.DB.prepare(
        `SELECT f.* FROM files f JOIN jobs j ON j.id = f.job_id WHERE j.client_email = ? ORDER BY f.name`).bind(me.email).all()).results;
  const payNote = await env.DB.prepare(`SELECT value FROM settings WHERE key = 'pay_note'`).first('value');
  const downloads = me.owner
    ? (await env.DB.prepare(`SELECT * FROM downloads WHERE role = 'client' AND at IS NOT NULL ORDER BY at DESC`).all()).results
    : [];
  // A client gets only the payments of their own jobs (for "Deposit paid" and the receipts).
  const payments = me.owner ? (await env.DB.prepare(`SELECT * FROM payments ORDER BY at, final`).all()).results
    : (await env.DB.prepare(
        `SELECT p.* FROM payments p JOIN jobs j ON j.id = p.job_id WHERE j.client_email = ? ORDER BY p.at, p.final`).bind(me.email).all()).results;
  // For a client: the accepted quotes their jobs came from.
  const clientQuotes = me.owner ? [] : (await env.DB.prepare(
    `SELECT s.id, s.job_id, s.deposit_cents FROM signed_quotes s JOIN jobs j ON j.id = s.job_id WHERE j.client_email = ?`).bind(me.email).all()).results;
  const quotePdfs = (await env.DB.prepare(`SELECT job_id, quote_at FROM portal_papers WHERE quote_name IS NOT NULL`).all()).results;
  const signed = me.owner
    ? (await env.DB.prepare(`SELECT * FROM signed_quotes ORDER BY signed_at DESC`).all()).results
    : (await env.DB.prepare(`SELECT * FROM signed_quotes WHERE email = ? AND job_id IS NULL ORDER BY signed_at DESC`).bind(me.email).all()).results;
  const keys = {};
  for (const s of signed.concat(clientQuotes)) keys[s.id] = await signedKey(s.id);
  return json({
    email: me.email,
    owner: me.owner,
    cardPayments: !!(env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET),
    cardFeePercent: CARD_FEE_PERCENT,
    payNote: payNote || '',
    payQr: await payQrList(env),
    checkPayee: CHECK_PAYEE,
    // Owner only: 'none' = no password yet, 'ask' = changing it needs the current one, 'fresh' = just signed in by code.
    password: me.owner ? (!(await passRow(env, me.email)) ? 'none' : me.fresh ? 'fresh' : 'ask') : undefined,
    signedQuotes: me.owner ? signed.map((s) => ({
      id: s.id, number: s.number || '', name: s.name, email: s.email, address: s.address, totalCents: s.total_cents,
      depositCents: s.deposit_cents, signedAt: s.signed_at, ip: s.ip || '', device: s.ua || '', jobId: s.job_id || '', terms: s.terms || '',
      sheet: '/quote/#q=' + s.code + '&signed=' + s.id + '&k=' + keys[s.id],
    })) : undefined,
    // For a client: quotes they signed that we have not turned into a job yet, so their account is never empty.
    myQuotes: me.owner ? undefined : signed.map((s) => ({
      number: s.number || '', address: s.address, totalCents: s.total_cents, depositCents: s.deposit_cents, signedAt: s.signed_at,
      sheet: '/api/quotes/signed/' + s.id + '/open?k=' + keys[s.id],
    })),
    jobs: jobs.map((j) => {
      const out = {
        id: j.id, address: j.address, clientName: j.client_name, amountCents: j.amount_cents,
        paid: !!j.paid, pending: !!j.pending && !j.paid, paidAt: j.paid_at, createdAt: j.created_at,
        files: files.filter((f) => f.job_id === j.id).map((f) => ({
          id: f.id, name: f.name, kind: f.kind, size: f.size, pages: f.pages, locked: !j.paid && !f.unlocked,
        })),
      };
      // The buttons for this job's paperwork: the quote (a website quote, or a PDF the owner attached), the invoice, one receipt per payment.
      const own = (me.owner ? signed : clientQuotes).find((s) => s.job_id === j.id);
      const pdf = quotePdfs.find((x) => x.job_id === j.id);
      out.papers = {
        quote: own ? '/api/quotes/signed/' + own.id + '/open?k=' + keys[own.id] : pdf ? '/portal/paper/?job=' + encodeURIComponent(j.id) + '&doc=quote' : '',
        attached: !!pdf && !own,
        receipts: payments.filter((x) => x.job_id === j.id).map((x) => ({ cents: x.cents, at: x.at })),
      };
      if (!me.owner) {
        out.depositPaid = !!j.paid || out.papers.receipts.length > 0;
        const dq = own;
        out.depositCents = dq ? dq.deposit_cents : 0;
      }
      if (me.owner) {
        out.clientEmail = j.client_email; out.paidMethod = j.paid_method; out.notifiedAt = j.notified_at; out.stripeRef = j.stripe_ref;
        const sq = signed.find((s) => s.job_id === j.id);
        out.signedSheet = sq ? '/quote/#q=' + sq.code + '&signed=' + sq.id + '&k=' + keys[sq.id] : '';
        out.payments = payments.filter((x) => x.job_id === j.id).map((x) => ({
          id: x.id, cents: x.cents, method: x.method, note: x.note || '', at: x.at, final: !!x.final, ref: x.ref || '',
        }));
        out.paidCents = out.payments.reduce((n, x) => n + x.cents, 0);
        out.owedCents = j.paid ? 0 : j.amount_cents;
        out.totalCents = out.paidCents + out.owedCents;
        out.downloads = downloads.filter((d) => d.job_id === j.id).map((d) => ({
          fileName: d.file_name, fileSize: d.file_size, email: d.email, at: d.at, ip: d.ip, device: d.ua, times: d.hits,
        }));
      }
      return out;
    }),
  });
}

function jobFields(b) {
  const f = {
    client_name: cleanText(b.clientName, 120),
    client_email: cleanEmail(b.clientEmail),
    address: cleanText(b.address, 200),
    amount_cents: Math.round(Number(b.amount) * 100),
  };
  if (!f.client_name || !f.address) throw new HttpError(400, 'Client name and job address are needed.');
  if (!f.client_email) throw new HttpError(400, 'Please enter a valid client email.');
  if (!Number.isFinite(f.amount_cents) || f.amount_cents < 0 || f.amount_cents > 100000000) throw new HttpError(400, 'Please enter a valid amount.');
  return f;
}

async function createJob(request, env) {
  const b = await body(request);
  const f = jobFields(b);
  const id = randomId(16);
  const list = [env.DB.prepare(
    `INSERT INTO jobs (id, client_name, client_email, address, amount_cents, created_at) VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(id, f.client_name, f.client_email, f.address, f.amount_cents, Date.now())];
  // Optional: a deposit already received, so the ledger shows the full job total.
  if (b.deposit !== undefined && b.deposit !== null && b.deposit !== '') {
    const dep = payCents(b.deposit);
    list.push(env.DB.prepare(`INSERT INTO payments (id, job_id, cents, method, note, final, at) VALUES (?, ?, ?, ?, 'Deposit', 0, ?)`)
      .bind(randomId(16), id, dep, cleanText(b.depositMethod, 30) || 'other', Date.now()));
  }
  // Made from a signed website quote: tie the two together.
  if (b.signedQuote) list.push(env.DB.prepare(`UPDATE signed_quotes SET job_id = ? WHERE id = ?`).bind(id, String(b.signedQuote)));
  await env.DB.batch(list);
  return json({ ok: true, id });
}

// Copy of jobs from the old claude.ai ledger into this one. No email is sent to anyone.
// A job that was already copied (same ref) is left exactly as it is, so running it twice changes nothing.
async function importLedger(request, env) {
  const b = await body(request);
  const rows = Array.isArray(b.jobs) ? b.jobs.slice(0, 500) : [];
  const have = new Set((await env.DB.prepare(`SELECT id FROM jobs WHERE id LIKE 'led-%'`).all()).results.map((x) => x.id));
  const list = [], added = [], skipped = [];
  for (const r of rows) {
    const ref = String(r.ref || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 80);
    if (!ref) throw new HttpError(400, 'Each job needs a ref.');
    const id = 'led-' + ref;
    if (have.has(id)) { skipped.push(ref); continue; }
    have.add(id);
    const name = cleanText(r.clientName, 120), email = cleanEmail(r.clientEmail), address = cleanText(r.address, 200);
    const total = Number(r.totalCents), made = Number(r.createdAt);
    if (!name || !email || !address || !Number.isInteger(total) || total < 0 || total > 100000000 || !Number.isFinite(made)) {
      throw new HttpError(400, 'Job ' + ref + ' needs a name, email, address, total and date.');
    }
    const pays = (Array.isArray(r.payments) ? r.payments : []).map((p) => ({
      cents: Number(p.cents), at: Number(p.at), method: (cleanText(p.method, 30) || 'other').toLowerCase(), note: cleanText(p.note, 120) || '',
    })).sort((x, y) => x.at - y.at);
    if (pays.some((p) => !Number.isInteger(p.cents) || p.cents <= 0 || !Number.isFinite(p.at))) throw new HttpError(400, 'Job ' + ref + ' has a bad payment.');
    const got = pays.reduce((n, p) => n + p.cents, 0);
    if (got > total) throw new HttpError(400, 'Job ' + ref + ' has more paid than its total.');
    const paid = total > 0 && got === total;
    const last = pays[pays.length - 1];
    list.push(env.DB.prepare(
      `INSERT INTO jobs (id, client_name, client_email, address, amount_cents, paid, paid_at, paid_method, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(id, name, email, address, paid ? last.cents : total - got, paid ? 1 : 0, paid ? last.at : null, paid ? last.method : null, made));
    pays.forEach((p, i) => list.push(env.DB.prepare(
      `INSERT INTO payments (id, job_id, cents, method, note, final, at) VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind(id + '-p' + (i + 1), id, p.cents, p.method, p.note, paid && i === pays.length - 1 ? 1 : 0, p.at)));
    added.push(ref);
  }
  if (list.length) await env.DB.batch(list);
  return json({ ok: true, added, skipped });
}

async function getJob(env, id) {
  const job = await env.DB.prepare(`SELECT * FROM jobs WHERE id = ?`).bind(id).first();
  if (!job) throw new HttpError(404, 'Job not found.');
  return job;
}

async function updateJob(request, env, me, id) {
  await getJob(env, id);
  const f = jobFields(await body(request));
  // A changed amount cancels any card payment page opened for the old amount.
  await env.DB.prepare(
    `UPDATE jobs SET client_name = ?, client_email = ?, address = ?,
       stripe_session = CASE WHEN amount_cents = ? THEN stripe_session ELSE NULL END, amount_cents = ? WHERE id = ?`
  ).bind(f.client_name, f.client_email, f.address, f.amount_cents, f.amount_cents, id).run();
  return json({ ok: true });
}

async function wipe(env, prefix) {
  let cursor;
  do {
    const page = await env.FILES.list({ prefix, cursor });
    if (page.objects.length) await env.FILES.delete(page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

async function deleteJob(env, me, id) {
  await getJob(env, id);
  await wipe(env, `jobs/${id}/`);
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM files WHERE job_id = ?`).bind(id),
    env.DB.prepare(`DELETE FROM payments WHERE job_id = ?`).bind(id),
    env.DB.prepare(`DELETE FROM portal_papers WHERE job_id = ?`).bind(id),
    env.DB.prepare(`UPDATE signed_quotes SET job_id = NULL WHERE job_id = ?`).bind(id),
    env.DB.prepare(`DELETE FROM jobs WHERE id = ?`).bind(id),
  ]);
  return json({ ok: true });
}

async function markPaid(request, env, me, id) {
  const job = await getJob(env, id);
  const b = await body(request);
  if (b.paid === false) {
    // Lock again: the payment that released the files is taken back out of the ledger too.
    await env.DB.batch([
      env.DB.prepare(`UPDATE jobs SET paid = 0, pending = 0, paid_at = NULL, paid_method = NULL WHERE id = ?`).bind(id),
      env.DB.prepare(`DELETE FROM payments WHERE job_id = ? AND final = 1`).bind(id),
      env.DB.prepare(`UPDATE files SET unlocked = 0 WHERE job_id = ?`).bind(id),
    ]);
  } else if (!job.paid) {
    const how = cleanText(b.method, 30) || 'manual';
    await env.DB.batch(release(env, job, how, null, Date.now()));
    return json({ ok: true, emailed: await tellClientUnlocked(env, job, new URL(request.url).origin) });
  }
  return json({ ok: true });
}

// The client hears right away that the payment was confirmed and the files are open. Best effort.
async function tellClientUnlocked(env, job, origin) {
  if (!env.RESEND_API_KEY) return false;
  // A job with no files posted (an older job kept only for the ledger) has nothing to unlock: no email.
  const posted = await env.DB.prepare(`SELECT COUNT(*) AS n FROM files WHERE job_id = ?`).bind(job.id).first('n');
  if (!posted) return false;
  const link = origin + '/portal/';
  try {
    return await sendEmail(env, job.client_email, 'Your files are unlocked: ' + job.address,
      'Hi ' + job.client_name + ',\n\nThank you. Your payment for ' + job.address + ' is confirmed, and your final PDF and DWG files are unlocked.\n\n' +
      'To download them:\n1. Open ' + link + '\n2. Sign in with this email address (' + job.client_email + '). We email you a 6-digit code; there is no password.\n' +
      '3. Tap Download next to each file.\n\nPlease save the files to your own computer. Questions? Reply to this email or call (626) 625-9247.\n\nThank you,\nAs-Built Company',
      { [link]: 'Open your client account' });
  } catch (e) { console.error('unlock email failed', e && e.message); return false; }
}

// Statements that mark a job paid in full: the remaining balance goes into the ledger and the files unlock.
function release(env, job, method, ref, now) {
  const list = [env.DB.prepare(
    `UPDATE jobs SET paid = 1, pending = 0, paid_at = ?, paid_method = ?, stripe_ref = COALESCE(?, stripe_ref) WHERE id = ? AND paid = 0`
  ).bind(now, method, ref, job.id)];
  if (job.amount_cents > 0) {
    list.push(env.DB.prepare(
      `INSERT INTO payments (id, job_id, cents, method, note, ref, final, at)
       SELECT ?, ?, ?, ?, 'Balance', ?, 1, ? WHERE NOT EXISTS (SELECT 1 FROM payments WHERE job_id = ? AND final = 1)`
    ).bind(randomId(16), job.id, job.amount_cents, method, ref, now, job.id));
  }
  return list;
}

function payCents(v) {
  const c = Math.round(Number(v) * 100);
  if (!Number.isFinite(c) || c <= 0 || c > 100000000) throw new HttpError(400, 'Please enter a valid payment amount.');
  return c;
}

// A payment received directly (deposit, part payment). When it covers the whole balance the files unlock.
async function addPayment(request, env, me, id) {
  const job = await getJob(env, id);
  const b = await body(request);
  if (job.paid) throw new HttpError(400, 'This job is already paid in full.');
  const cents = payCents(b.amount);
  const how = cleanText(b.method, 30) || 'other';
  if (cents > job.amount_cents) throw new HttpError(400, 'That is more than the balance of ' + money(job.amount_cents) + '.');
  if (cents === job.amount_cents) {
    await env.DB.batch(release(env, job, how, null, Date.now()));
    return json({ ok: true, released: true, emailed: await tellClientUnlocked(env, job, new URL(request.url).origin) });
  }
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO payments (id, job_id, cents, method, note, final, at) VALUES (?, ?, ?, ?, ?, 0, ?)`)
      .bind(randomId(16), id, cents, how, cleanText(b.note, 120) || '', Date.now()),
    // A changed balance cancels any card payment page opened for the old amount.
    env.DB.prepare(`UPDATE jobs SET amount_cents = amount_cents - ?, stripe_session = NULL WHERE id = ?`).bind(cents, id),
  ]);
  return json({ ok: true, released: false });
}

// Remove a payment entered by mistake. The balance goes back up. The releasing payment is removed with "Lock again".
async function deletePayment(env, me, payId) {
  const pay = await env.DB.prepare(`SELECT * FROM payments WHERE id = ?`).bind(payId).first();
  if (!pay) throw new HttpError(404, 'Payment not found.');
  if (pay.final) throw new HttpError(400, 'This payment released the files. Use "Lock again" on the job to undo it.');
  const job = await getJob(env, pay.job_id);
  const list = [env.DB.prepare(`DELETE FROM payments WHERE id = ?`).bind(payId)];
  if (!job.paid) list.push(env.DB.prepare(`UPDATE jobs SET amount_cents = amount_cents + ?, stripe_session = NULL WHERE id = ?`).bind(pay.cents, job.id));
  await env.DB.batch(list);
  return json({ ok: true });
}

async function notifyClient(env, me, id, url) {
  const job = await getJob(env, id);
  const link = url.origin + '/portal/';
  const text = 'Hi ' + job.client_name + ',\n\nYour drawings for ' + job.address + ' are ready to view.\n\n' +
    '1. Open ' + link + '\n2. Sign in with this email address (' + job.client_email + '). We email you a 6-digit code; there is no password.\n' +
    (job.paid
      ? '3. Tap Download next to each file.'
      : '3. Look through the preview drawings. They are watermarked pictures of the finished sheets.\n' +
        '4. Pay the balance of ' + money(job.amount_cents) + '. The ways to pay are listed on that page.\n' +
        '5. As soon as we confirm your payment, the final PDF and DWG files unlock and we email you.') +
    '\n\nQuestions or changes? Reply to this email or call (626) 625-9247.\n\nThank you,\nAs-Built Company';
  if (!(await sendEmail(env, job.client_email, 'Your drawings are ready: ' + job.address, text, { [link]: 'Open your client account' }))) {
    throw new HttpError(502, 'The email could not be sent.');
  }
  await env.DB.prepare(`UPDATE jobs SET notified_at = ? WHERE id = ?`).bind(Date.now(), id).run();
  return json({ ok: true });
}

// ---------------------------------------------------------------- paperwork: quote, invoice, receipts

const PAPER_TEXT = { number: 40, type: 40, company: 120, phone: 40, billing: 300, invoiceDate: 10, dueDate: 10 };

// Only the fields an invoice prints. Anything else handed in (such as private notes) is dropped.
function paperInfo(b) {
  const out = {};
  for (const k in PAPER_TEXT) out[k] = String(b[k] == null ? '' : b[k]).trim().slice(0, PAPER_TEXT[k]);
  for (const k of ['lot', 'building', 'garage']) {
    const n = Number(b[k]);
    out[k] = b[k] === '' || b[k] == null || !Number.isFinite(n) || n < 0 ? '' : n;
  }
  for (const k of ['invoiceDate', 'dueDate']) if (!/^\d{4}-\d\d-\d\d$/.test(out[k])) out[k] = '';
  out.rows = (Array.isArray(b.rows) ? b.rows : []).slice(0, 60).map((r) => {
    const row = {};
    for (const k of ['desc', 'base', 'rate', 'qty', 'extra']) row[k] = String(r[k] == null ? '' : r[k]).trim().slice(0, 120);
    const n = Number(r.amount);
    row.amount = r.amount === '' || r.amount == null || !Number.isFinite(n) ? null : Math.round(n * 100) / 100;
    return row;
  }).filter((r) => r.desc || r.amount);
  return out;
}

// The same details, taken from an accepted website quote. Discounts are negative rows; the page prints them in the totals box.
function quoteInfo(s) {
  const o = unpackQuoteCode(s.code);
  if (!o) return null;
  const rows = o.q.rows.slice();
  if (o.q.discount) rows.push({ desc: 'Discount', amount: -o.q.discount });
  if (o.q.loyal) rows.push({ desc: 'Returning customer discount', amount: -o.q.loyal });
  if (o.q.minAdd) rows.push({ desc: 'Job minimum', amount: o.q.minAdd });
  return paperInfo({
    number: s.number, type: { res: 'Residential', com: 'Commercial', ind: 'Industrial' }[o.d.type] || '', company: o.d.company, phone: o.d.phone,
    lot: o.d.lot, building: o.d.building, garage: o.d.garage, rows,
  });
}

async function paperJob(env, me, id) {
  const job = await getJob(env, id);
  // Same answer as for a job that does not exist.
  if (!me.owner && job.client_email !== me.email) throw new HttpError(404, 'Job not found.');
  return job;
}

// Everything the invoice and receipt pages need for one job.
async function getPapers(env, me, id) {
  const job = await paperJob(env, me, id);
  const pays = (await env.DB.prepare(`SELECT * FROM payments WHERE job_id = ? ORDER BY at, final`).bind(id).all()).results;
  const saved = await env.DB.prepare(`SELECT * FROM portal_papers WHERE job_id = ?`).bind(id).first();
  const quote = await env.DB.prepare(`SELECT code, number FROM signed_quotes WHERE job_id = ?`).bind(id).first();
  const paid = pays.reduce((n, x) => n + x.cents, 0);
  const owed = job.paid ? 0 : job.amount_cents;
  return json({
    owner: me.owner, address: job.address, clientName: job.client_name, clientEmail: job.client_email, createdAt: job.created_at,
    totalCents: paid + owed, paidCents: paid, owedCents: owed,
    payments: pays.map((x) => ({ cents: x.cents, method: x.method, at: x.at })),
    info: (saved && saved.info ? JSON.parse(saved.info) : null) || (quote && quoteInfo(quote)) || null,
    quoteName: saved && saved.quote_name || '',
    payNote: (await env.DB.prepare(`SELECT value FROM settings WHERE key = 'pay_note'`).first('value')) || '',
    checkPayee: CHECK_PAYEE,
  });
}

async function savePapers(request, env, me, id) {
  await getJob(env, id);
  const info = JSON.stringify(paperInfo(await body(request)));
  await env.DB.prepare(`INSERT INTO portal_papers (job_id, info) VALUES (?, ?) ON CONFLICT(job_id) DO UPDATE SET info = excluded.info`).bind(id, info).run();
  return json({ ok: true });
}

async function putQuotePdf(request, env, me, id, url) {
  await getJob(env, id);
  uploadSize(request, MAX_QUOTE_PDF);
  const name = cleanText(String(url.searchParams.get('name') || '').split(/[\\/]/).pop(), 180);
  if (!/\.pdf$/i.test(name)) throw new HttpError(400, 'Please choose a PDF.');
  await env.FILES.put(`jobs/${id}/quote.pdf`, request.body, { httpMetadata: { contentType: 'application/pdf' } });
  await env.DB.prepare(
    `INSERT INTO portal_papers (job_id, quote_name, quote_at) VALUES (?, ?, ?)
     ON CONFLICT(job_id) DO UPDATE SET quote_name = excluded.quote_name, quote_at = excluded.quote_at`).bind(id, name, Date.now()).run();
  return json({ ok: true });
}

async function getQuotePdf(env, me, id) {
  await paperJob(env, me, id);
  const name = await env.DB.prepare(`SELECT quote_name FROM portal_papers WHERE job_id = ?`).bind(id).first('quote_name');
  const obj = name && await env.FILES.get(`jobs/${id}/quote.pdf`);
  if (!obj) throw new HttpError(404, 'There is no quote for this job here.');
  return new Response(obj.body, { headers: { 'Content-Type': 'application/pdf', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
}

async function deleteQuotePdf(env, me, id) {
  await getJob(env, id);
  await env.FILES.delete(`jobs/${id}/quote.pdf`);
  await env.DB.prepare(`UPDATE portal_papers SET quote_name = NULL, quote_at = NULL WHERE job_id = ?`).bind(id).run();
  return json({ ok: true });
}

// ---------------------------------------------------------------- signed quotes from the website quote page

const MAX_QUOTE_CODE = 24000;


// The key in a signed-quote link. Only the Worker can make it, so the signature opens only from our emails.
async function signedKey(id) {
  return (await hmacHex(state.key, 'signed-quote:' + id)).slice(0, 32);
}

function unpackQuoteCode(code) {
  try {
    let b = code.replace(/-/g, '+').replace(/_/g, '/');
    while (b.length % 4) b += '=';
    const bin = atob(b);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const o = JSON.parse(new TextDecoder().decode(bytes));
    return o && o.v === 1 && o.d && o.d.name && o.q && Array.isArray(o.q.rows) && o.q.rows.length ? o : null;
  } catch (e) { return null; }
}

async function saveSignedQuote(request, env, url) {
  const b = await body(request);
  const code = String(b.code || '');
  if (!/^[A-Za-z0-9_-]{20,}$/.test(code) || code.length > MAX_QUOTE_CODE) throw new HttpError(400, 'Bad quote.');
  const o = unpackQuoteCode(code);
  if (!o) throw new HttpError(400, 'Bad quote.');
  // The only way to accept: the checkbox, for a known version of the terms.
  if (b.agreed !== true) throw new HttpError(400, 'Please reload the page and agree to the terms to accept this quote.');
  const terms = String(b.terms || '');
  if (!TERMS_VERSIONS.includes(terms)) throw new HttpError(400, 'The terms have changed. Please reload the page.');

  const email = cleanEmail(o.d.email);
  const name = cleanText(o.d.name, 120);
  if (!email || !name) throw new HttpError(400, 'Bad quote.');
  const address = cleanText([o.d.street, o.d.city, [o.d.state, o.d.zip].filter(Boolean).join(' ')].filter(Boolean).join(', '), 200) || 'No address';
  const cents = (v) => { const n = Math.round(Number(v) * 100); return Number.isFinite(n) && n >= 0 && n <= 100000000 ? n : 0; };

  // Anyone can reach this, so keep it small: a few per visitor per hour, a cap per day.
  const now = Date.now();
  const ip = clientIp(request);
  const hour = await env.DB.prepare(`SELECT COUNT(*) AS n FROM signed_quotes WHERE ip = ? AND signed_at > ?`).bind(ip, now - 3600e3).first('n');
  const day = await env.DB.prepare(`SELECT COUNT(*) AS n FROM signed_quotes WHERE signed_at > ?`).bind(now - 86400e3).first('n');
  if (hour >= 6 || day >= 150) throw new HttpError(429, 'Too many signed quotes. Please email us instead.');

  const id = randomId(12);
  await env.DB.prepare(
    `INSERT INTO signed_quotes (id, code, number, name, email, address, total_cents, deposit_cents, signed_at, ip, ua, terms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, code, cleanText(b.number, 40), name, email, address, cents(o.q.total), cents(o.q.deposit), now, ip,
    cleanText(request.headers.get('User-Agent'), 300), terms).run();
  const view = url.origin + '/api/quotes/signed/' + id + '/open?k=' + (await signedKey(id));
  const account = url.origin + '/portal/';
  const termsUrl = terms ? url.origin + '/terms/' + terms + '.txt' : '';
  // The full terms go in the email too, so the client has their own copy. Without them, the link still works.
  let termsText = '';
  if (terms) {
    try {
      const t = await env.ASSETS.fetch(new Request(termsUrl));
      const body = t.ok ? (await t.text()).replace(/^\uFEFF/, '').trim() : '';
      if (body.includes(terms) && !/<html/i.test(body)) termsText = body;
    } catch (e) { console.error('terms copy failed', e && e.message); }
  }
  // The client's own copy. Best effort: the quote is saved even if this email fails.
  let emailed = false, payInfo = false;
  try {
    const dollars = (v) => money(cents(v));
    const payNote = await env.DB.prepare(`SELECT value FROM settings WHERE key = 'pay_note'`).first('value');
    const qr = await payQrList(env);
    payInfo = true;
    const qrNames = qr.map((x) => x.label).join(qr.length === 2 ? ' or ' : ', ');
    const lines = o.q.rows.slice(0, 40).map((r) => cleanText(r && r.desc, 120) + ': ' + dollars(r && r.amount));
    emailed = await sendEmail(env, email, 'Your ' + (terms ? 'accepted' : 'signed') + ' As-Built Company quote for ' + address,
      'Hi ' + name + ',\n\nThank you. We received your ' + (terms ? 'accepted' : 'signed') + ' quote for ' + address + '.\n\n' + lines.join('\n') +
      '\n\nTotal: ' + dollars(o.q.total) + '\nDeposit (20%): ' + dollars(o.q.deposit) +
      '\n\nNEXT STEP: your deposit of ' + dollars(o.q.deposit) + ' is due now, before the project starts.\n' +
      'How to pay the deposit:\n' +
      (qr.length ? '- ' + qrNames + ': scan our QR code in your client account (link below).\n' : '') +
      (payNote ? payNote + '\n' : '') +
      '- Check: made out to ' + CHECK_PAYEE + ' for ' + dollars(o.q.deposit) + '. Reply to this email for the mailing address.\n' +
      (payNote || qr.length ? '' : 'For other ways to pay, reply to this email and we will send the details.\n') +
      (terms ? '\n\nYour accepted quote:\n' + view + '\n\nThe Terms and Conditions you agreed to (version ' + terms + '):\n' + termsUrl
        : '\n\nYour signed copy, with your signature:\n' + view) +
      '\n\nYour client account is ready. Sign in here with this email address (no password, we email you a code):\n' +
      account + '\nYour drawings will be posted there when they are finished.' +
      '\n\nWhat happens next:\n1. You pay the deposit.\n2. We contact you to schedule the site visit.\n3. We measure the building.\n' +
      '4. We email you when your drawings are posted in your client account.\n5. You preview them, pay the balance, and download the PDF and DWG files.' +
      '\n\nHOW TO GET READY FOR OUR VISIT\nA few simple things help us measure everything in one trip:\n- Open all blinds and curtains.\n- Turn on the lights. Every room should be well lit.\n- Unlock every room, closet, garage and gate, and keep the doors unblocked.\n- Clear an easy path through each room and around the outside of the building.\n- Make sure we can get in: have someone there to let us in, or tell us how to get access.\n- If the building has tenants, please let them know about the visit ahead of time, so we can get into every unit.\n- The building should not be under construction on the day we measure. If work is going on, tell us and we will pick a better day.\nThank you, it makes a big difference!' +
      '\n\nQuestions? Reply to this email or call (626) 625-9247.\n\nAs-Built Company' +
      (termsText ? '\n\n----------------------------------------\nYOUR COPY OF THE TERMS\n\n' + termsText : ''),
      { [view]: terms ? 'View your accepted quote' : 'View your signed quote', [account]: 'Open your client account', [termsUrl]: 'Read the Terms and Conditions' });
  } catch (e) { console.error('signed quote email failed', e && e.message); }
  return json({ ok: true, id, url: url.origin + '/portal/admin/#signed=' + id, view, emailed, payInfo: emailed && payInfo });
}

async function signedSignature(env, id) {
  const row = await env.DB.prepare(`SELECT id, name, signed_at, terms FROM signed_quotes WHERE id = ?`).bind(id).first();
  if (row && row.terms) return json({ accepted: true, name: row.name, at: row.signed_at, terms: row.terms });
  const obj = row && await env.FILES.get(`signed/${row.id}.png`);
  if (!obj) throw new HttpError(404, 'Signed quote not found.');
  return new Response(obj.body, { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store', 'X-Signed-At': String(row.signed_at) } });
}

async function deleteSignedQuote(env, me, id) {
  const row = await env.DB.prepare(`SELECT id FROM signed_quotes WHERE id = ?`).bind(id).first();
  if (!row) throw new HttpError(404, 'Signed quote not found.');
  await env.FILES.delete([`signed/${row.id}.png`]);
  await env.DB.prepare(`DELETE FROM signed_quotes WHERE id = ?`).bind(row.id).run();
  return json({ ok: true });
}

// Which payment QR codes are uploaded: [{ kind, label, v }]. v changes with each upload so browsers fetch the new picture.
async function payQrList(env) {
  const rows = (await env.DB.prepare(`SELECT key, value FROM settings WHERE key LIKE 'pay_qr_%'`).all()).results;
  return Object.keys(PAY_QR).map((kind) => {
    const row = rows.find((r) => r.key === 'pay_qr_' + kind);
    return row ? { kind, label: PAY_QR[kind], v: String(row.value).split('|')[1] || '' } : null;
  }).filter(Boolean);
}

async function putPayQr(request, env, me, kind) {
  if (!PAY_QR[kind]) throw new HttpError(404, 'Not found.');
  const ctype = String(request.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
  if (ctype !== 'image/png' && ctype !== 'image/jpeg') throw new HttpError(400, 'Please choose a PNG or JPG picture.');
  uploadSize(request, MAX_QR);
  await env.FILES.put('pay/' + kind, request.body, { httpMetadata: { contentType: ctype } });
  await env.DB.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)`).bind('pay_qr_' + kind, ctype + '|' + Date.now()).run();
  return json({ ok: true });
}

async function deletePayQr(env, me, kind) {
  if (!PAY_QR[kind]) throw new HttpError(404, 'Not found.');
  await env.FILES.delete(['pay/' + kind]);
  await env.DB.prepare(`DELETE FROM settings WHERE key = ?`).bind('pay_qr_' + kind).run();
  return json({ ok: true });
}

async function getPayQr(env, kind) {
  if (!PAY_QR[kind]) throw new HttpError(404, 'Not found.');
  const row = await env.DB.prepare(`SELECT value FROM settings WHERE key = ?`).bind('pay_qr_' + kind).first('value');
  const obj = row && await env.FILES.get('pay/' + kind);
  if (!obj) throw new HttpError(404, 'Not found.');
  return new Response(obj.body, { headers: { 'Content-Type': String(row).split('|')[0], 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff' } });
}

async function saveSettings(request, env) {
  const b = await body(request);
  await env.DB.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('pay_note', ?)`)
    .bind(String(b.payNote || '').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim().slice(0, 1500)).run();
  return json({ ok: true });
}

// ---------------------------------------------------------------- files (all kept in the private bucket)

function uploadSize(request, max) {
  const n = Number(request.headers.get('Content-Length'));
  if (!Number.isFinite(n) || n <= 0) throw new HttpError(411, 'The file is empty or its size is unknown.');
  if (n > max) throw new HttpError(413, 'That file is too large.');
  return n;
}

async function uploadFile(request, env, me, jobId, url) {
  await getJob(env, jobId);
  const size = uploadSize(request, MAX_UPLOAD);
  const name = cleanText(String(url.searchParams.get('name') || '').split(/[\\/]/).pop(), 180);
  if (!name) throw new HttpError(400, 'The file needs a name.');
  const kind = /\.pdf$/i.test(name) ? 'pdf' : 'file';
  const id = randomId(16);
  const ctype = kind === 'pdf' ? 'application/pdf' : 'application/octet-stream';
  await env.FILES.put(`jobs/${jobId}/${id}/original`, request.body, { httpMetadata: { contentType: ctype } });
  await env.DB.prepare(`INSERT INTO files (id, job_id, kind, name, size, ctype, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .bind(id, jobId, kind, name, size, ctype, Date.now()).run();
  return json({ ok: true, id, kind });
}

async function getFile(env, id) {
  const f = await env.DB.prepare(
    `SELECT f.*, j.client_email AS client_email, j.paid AS paid, j.address AS address FROM files f JOIN jobs j ON j.id = f.job_id WHERE f.id = ?`).bind(id).first();
  if (!f) throw new HttpError(404, 'File not found.');
  return f;
}

function mayView(me, f) {
  // A client who asks for someone else's file gets the same answer as for a file that does not exist.
  if (!me.owner && f.client_email !== me.email) throw new HttpError(404, 'File not found.');
}

function pageNumber(v) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > MAX_PAGES) throw new HttpError(400, 'Bad page number.');
  return n;
}

async function putPreview(request, env, me, id, page) {
  const f = await getFile(env, id);
  const n = pageNumber(page);
  uploadSize(request, MAX_PREVIEW);
  await env.FILES.put(`jobs/${f.job_id}/${id}/p${n}.jpg`, request.body, { httpMetadata: { contentType: 'image/jpeg' } });
  await env.DB.prepare(`UPDATE files SET pages = MAX(pages, ?) WHERE id = ?`).bind(n, id).run();
  return json({ ok: true });
}

async function getPreview(env, me, id, page) {
  const f = await getFile(env, id);
  mayView(me, f);
  const obj = await env.FILES.get(`jobs/${f.job_id}/${id}/p${pageNumber(page)}.jpg`);
  if (!obj) throw new HttpError(404, 'Preview not found.');
  return new Response(obj.body, { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=600' } });
}

async function deleteFile(env, me, id) {
  const f = await getFile(env, id);
  await wipe(env, `jobs/${f.job_id}/${id}/`);
  await env.DB.prepare(`DELETE FROM files WHERE id = ?`).bind(id).run();
  return json({ ok: true });
}

// The owner releases (or locks again) one file of a job that is not paid yet. No email goes out.
async function unlockFile(request, env, me, id) {
  await getFile(env, id);
  const b = await body(request);
  if (typeof b.unlocked !== 'boolean') throw new HttpError(400, 'Say whether to unlock or lock the file.');
  await env.DB.prepare(`UPDATE files SET unlocked = ? WHERE id = ?`).bind(b.unlocked ? 1 : 0, id).run();
  return json({ ok: true, unlocked: b.unlocked });
}

// Step 1 of a download: signed in + allowed + paid (or this file unlocked) -> a link that works for 5 minutes.
async function fileLink(request, env, me, id) {
  const f = await getFile(env, id);
  mayView(me, f);
  if (!me.owner && !f.paid && !f.unlocked) throw new HttpError(402, 'This file unlocks after payment.');
  const now = Date.now();
  const logId = randomId(9);
  await env.DB.prepare(
    `INSERT INTO downloads (id, job_id, address, file_id, file_name, file_size, email, role, link_at, link_ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(logId, f.job_id, f.address, id, f.name, f.size, me.email, me.owner ? 'owner' : 'client', now, clientIp(request)).run();
  const payload = id + '.' + (Math.floor(now / 1000) + LINK_SECONDS) + '.' + (me.owner ? 'o' : 'c') + '.' + logId;
  return json({ url: '/api/dl/' + payload + '.' + (await hmacHex(state.key, payload)) });
}

function clientIp(request) {
  return cleanText(request.headers.get('CF-Connecting-IP'), 64) || null;
}

// Step 2: the link itself. Checked again here, so a link made before a job is re-locked stops working.
async function download(request, env, token) {
  const gone = new HttpError(403, 'This download link has expired. Please go back and press Download again.');
  const parts = token.split('.');
  if (parts.length !== 5) throw gone;
  const payload = parts.slice(0, 4).join('.');
  if (!safeEqual(parts[4], await hmacHex(state.key, payload))) throw gone;
  if (!/^\d+$/.test(parts[1]) || Number(parts[1]) * 1000 < Date.now()) throw gone;
  const f = await getFile(env, parts[0]);
  if (parts[2] !== 'o' && !f.paid && !f.unlocked) throw gone;
  const obj = await env.FILES.get(`jobs/${f.job_id}/${f.id}/original`);
  if (!obj) throw new HttpError(404, 'File not found.');
  // Record that the file was really sent: first time and address are kept, later uses only count up.
  await env.DB.prepare(`UPDATE downloads SET at = COALESCE(at, ?), ip = COALESCE(ip, ?), ua = COALESCE(ua, ?), hits = hits + 1 WHERE id = ?`)
    .bind(Date.now(), clientIp(request), cleanText(request.headers.get('User-Agent'), 300) || null, parts[3]).run();
  const ascii =f.name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return new Response(obj.body, {
    headers: {
      'Content-Type': f.ctype || 'application/octet-stream',
      'Content-Length': String(obj.size),
      'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(f.name)}`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

// ---------------------------------------------------------------- Stripe

async function checkout(env, me, id, url) {
  const job = await getJob(env, id);
  if (!me.owner && job.client_email !== me.email) throw new HttpError(404, 'Job not found.');
  if (job.paid) throw new HttpError(400, 'This job is already paid.');
  if (!env.STRIPE_SECRET_KEY || !env.STRIPE_WEBHOOK_SECRET) throw new HttpError(503, 'Online payment is not set up yet.');
  if (job.amount_cents < 50) throw new HttpError(400, 'There is no balance to pay online.');

  const q = new URLSearchParams();
  q.set('mode', 'payment');
  q.set('success_url', url.origin + '/portal/?paid=1');
  q.set('cancel_url', url.origin + '/portal/');
  q.set('customer_email', job.client_email);
  q.set('client_reference_id', job.id);
  q.set('metadata[job_id]', job.id);
  q.set('payment_intent_data[metadata][job_id]', job.id);
  q.set('line_items[0][quantity]', '1');
  q.set('line_items[0][price_data][currency]', 'usd');
  q.set('line_items[0][price_data][unit_amount]', String(job.amount_cents));
  q.set('line_items[0][price_data][product_data][name]', 'As-built drawings: ' + job.address);
  q.set('line_items[1][quantity]', '1');
  q.set('line_items[1][price_data][currency]', 'usd');
  q.set('line_items[1][price_data][unit_amount]', String(cardFee(job.amount_cents)));
  q.set('line_items[1][price_data][product_data][name]', 'Card processing fee (' + CARD_FEE_PERCENT + '%)');
  // Cards only (credit and debit). Bank transfer, Zelle, PayPal and Venmo are paid to the owner directly
  // and released with "Mark paid". On Stripe API versions from 2026-09-30 the card-only filter is
  // allowed_payment_method_types (payment_method_types is no longer accepted), so the version is pinned.
  q.set('allowed_payment_method_types[0]', 'card');
  const r = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: { Authorization: 'Basic ' + btoa(env.STRIPE_SECRET_KEY + ':'), 'Content-Type': 'application/x-www-form-urlencoded',
      'Stripe-Version': STRIPE_VERSION },
    body: q.toString(),
  });
  const s = await r.json().catch(() => null);
  if (!r.ok || !s || !s.url) {
    console.error('stripe checkout failed', r.status, s && s.error && s.error.message);
    throw new HttpError(502, 'The payment page could not be opened. Please try again or use another way to pay.');
  }
  await env.DB.prepare(`UPDATE jobs SET stripe_session = ? WHERE id = ?`).bind(s.id, job.id).run();
  return json({ url: s.url });
}

async function stripeSigned(payload, header, secret) {
  let t = '';
  const sigs = [];
  for (const part of String(header || '').split(',')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (k === 't') t = part.slice(i + 1).trim();
    else if (k === 'v1') sigs.push(part.slice(i + 1).trim());
  }
  if (!/^\d+$/.test(t) || !sigs.length) return false;
  if (Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const want = await hmacHex(secret, t + '.' + payload);
  return sigs.some((s) => safeEqual(s, want));
}

async function stripeWebhook(request, env) {
  if (!env.STRIPE_WEBHOOK_SECRET) throw new HttpError(503, 'Online payment is not set up yet.');
  const payload = await request.text();
  if (!(await stripeSigned(payload, request.headers.get('Stripe-Signature'), env.STRIPE_WEBHOOK_SECRET))) {
    throw new HttpError(400, 'Bad signature.');
  }
  let ev;
  try { ev = JSON.parse(payload); } catch (e) { throw new HttpError(400, 'Bad payload.'); }
  const s = ev && ev.data && ev.data.object;
  const type = ev && ev.type;
  if (!s || (type !== 'checkout.session.completed' && type !== 'checkout.session.async_payment_succeeded' &&
             type !== 'checkout.session.async_payment_failed')) return json({ received: true });

  const jobId = (s.metadata && s.metadata.job_id) || s.client_reference_id || '';
  const job = jobId && await env.DB.prepare(`SELECT * FROM jobs WHERE id = ?`).bind(jobId).first();
  if (!job) return json({ received: true });

  if (type === 'checkout.session.async_payment_failed') {
    await env.DB.prepare(`UPDATE jobs SET pending = 0 WHERE id = ?`).bind(job.id).run();
    await tellOwner(env, 'Bank payment FAILED: ' + job.address,
      'The bank transfer from ' + job.client_name + ' for ' + job.address + ' did not go through. The files are still locked.');
  } else if (s.payment_status === 'unpaid') {
    // Bank transfer started but not received yet: keep locked, show "processing".
    await env.DB.prepare(`UPDATE jobs SET pending = 1 WHERE id = ? AND paid = 0`).bind(job.id).run();
  } else if (s.currency !== 'usd' || !(s.amount_total >= job.amount_cents + cardFee(job.amount_cents))) {
    console.error('stripe amount mismatch', job.id, s.amount_total, job.amount_cents);
    await tellOwner(env, 'Payment needs a look: ' + job.address,
      'Stripe reported a payment of ' + money(s.amount_total || 0) + ' for ' + job.address + ', but the balance is ' +
      money(job.amount_cents) + ' plus the ' + CARD_FEE_PERCENT + '% card fee (' +
      money(job.amount_cents + cardFee(job.amount_cents)) + '). The files were NOT unlocked. Check Stripe, then use Mark paid if it is right.');
  } else {
    const wasPaid = !!job.paid;
    if (!wasPaid) await env.DB.batch(release(env, job, 'stripe', typeof s.payment_intent === 'string' ? s.payment_intent : null, Date.now()));
    if (!wasPaid) {
      await tellClientUnlocked(env, job, new URL(request.url).origin);
      await tellOwner(env, 'Paid online: ' + job.address,
        job.client_name + ' paid ' + money(s.amount_total) + ' for ' + job.address + ' through Stripe (balance ' +
        money(job.amount_cents) + ' plus the ' + CARD_FEE_PERCENT + '% card fee). The files are unlocked.');
    }
  }
  return json({ received: true });
}

async function tellOwner(env, subject, text) {
  const to = owners(env)[0];
  if (!to || !env.RESEND_API_KEY) return;
  try { await sendEmail(env, to, subject, text); } catch (e) { console.error('owner email failed', e); }
}
