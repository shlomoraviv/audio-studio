/**
 * שער הכניסה המאובטח.
 *
 *   - הסיסמה עצמה לא נשמרת באף מקום: ב-Cloudflare מוחזק רק hash מסוג PBKDF2-SHA256
 *     (מלח אקראי, 100,000 סבבים) בתור secret, והבדיקה נעשית רק כאן בשרת.
 *   - אחרי סיסמה נכונה נוצרת עוגיית סשן חתומה (HMAC-SHA256, HttpOnly, Secure)
 *     שנושאת את מועד התפוגה — בלי מצב בשרתי ובלי שום דבר שהדפדפן יכול לזייף.
 *   - כל ניסיון שגוי נספר; אחרי 6 ניסיונות ב-10 דקות הכתובת נחסמת ל-15 דקות,
 *     וכל ניסיון מקבל השהיה נוספת. אין דרך לקרוא את הסיסמה מהעמוד או מהקוד.
 *   - קובצי האפליקציה עצמה יושבים ב-KV פרטי (STUDIO_ASSETS) ומוגשים רק למי שיש
 *     לו עוגיית סשן תקפה. שום קובץ של האפליקציה אינו נמצא באתר הציבורי.
 */
export const GATE_PAGE_URL = 'https://shlomoraviv.github.io/audio-studio/';

const COOKIE_NAME = 'studio_session';
const SESSION_TTL_S = 30 * 24 * 60 * 60; // 30 יום
const TICKET_TTL_S = 120; // כרטיס כניסה חד-פעמי קצר-חיים
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX_FAILS = 6;
const RATE_BLOCK_MS = 15 * 60 * 1000;
const MAX_BODY_BYTES = 4096;

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'content-type',
  'access-control-allow-methods': 'GET, POST, OPTIONS, HEAD',
};

const MIME = {
  html: 'text/html; charset=utf-8',
  js: 'application/javascript; charset=utf-8',
  mjs: 'application/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json; charset=utf-8',
  woff2: 'font/woff2',
  woff: 'font/woff',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  txt: 'text/plain; charset=utf-8',
  webmanifest: 'application/manifest+json',
  mp3: 'audio/mpeg',
  mp4: 'video/mp4',
};

const enc = new TextEncoder();

/* ---------------------------------------------------------------- עזר */

/** השהיה קצרה שאפשר לבטל אותה (await). */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function json(value, status = 200, extra = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...CORS,
      ...extra,
    },
  });
}

function bytesToB64Url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function b64ToBytes(b64) {
  const clean = String(b64 ?? '').replace(/-/g, '+').replace(/_/g, '/');
  const padded = clean + '='.repeat((4 - (clean.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** השוואה בזמן קבוע. */
function safeEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/**
 * ניקוי קלט הסיסמה: NFKC, הסרת רווחים וסימני כיווניות/אפס-רוחב,
 * כך שהקלדה עם רווחים כפולים, חסרים או מיותרים תתקבל תמיד.
 */
export function normalizePassword(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/[\s\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '');
}

/* ------------------------------------------------------ אימות הסיסמה */

async function passwordMatches(env, password) {
  const stored = String(env.GATE_HASH ?? '').trim();
  const parts = stored.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2-sha256') return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 10000 || iterations > 600000) return false;
  let salt;
  let expected;
  try {
    salt = b64ToBytes(parts[2]);
    expected = b64ToBytes(parts[3]);
  } catch {
    return false;
  }
  if (!expected.length) return false;

  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(normalizePassword(password)),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    key,
    expected.length * 8,
  );
  return safeEqual(new Uint8Array(bits), expected);
}

/* --------------------------------------------------- חתימה וטוקנים */

async function hmacKey(env) {
  const raw = String(env.GATE_KEY ?? '').trim();
  if (!raw) throw new Error('GATE_KEY missing');
  let bytes;
  try {
    bytes = b64ToBytes(raw);
  } catch {
    bytes = enc.encode(raw);
  }
  if (bytes.length < 16) throw new Error('GATE_KEY too short');
  return crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}

async function sign(env, data) {
  const key = await hmacKey(env);
  const mac = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  return bytesToB64Url(new Uint8Array(mac));
}

async function makeToken(env, kind, ttlSeconds) {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const nonce = bytesToB64Url(crypto.getRandomValues(new Uint8Array(12)));
  const body = `${kind}.${exp}.${nonce}`;
  return `${body}.${await sign(env, body)}`;
}

async function checkToken(env, kind, token) {
  const parts = String(token ?? '').split('.');
  if (parts.length !== 4) return false;
  const [gotKind, expRaw, nonce, sig] = parts;
  if (gotKind !== kind || !nonce || !sig) return false;
  const exp = Number(expRaw);
  if (!Number.isFinite(exp) || exp <= Math.floor(Date.now() / 1000)) return false;
  if (exp > Math.floor(Date.now() / 1000) + 31 * 24 * 60 * 60) return false;
  let expected;
  try {
    expected = await sign(env, `${gotKind}.${expRaw}.${nonce}`);
  } catch {
    return false;
  }
  if (expected.length !== sig.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0;
}

/* --------------------------------------------------------- עוגיות */

function readCookie(request, name) {
  const header = request.headers.get('cookie') ?? '';
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i === -1) continue;
    if (part.slice(0, i).trim() === name) {
      return decodeURIComponent(part.slice(i + 1).trim());
    }
  }
  return '';
}

function sessionCookie(token) {
  return `${COOKIE_NAME}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_TTL_S}`;
}

function clearCookie() {
  return `${COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

/** האם לבקשה יש סשן תקף. */
export async function isAuthed(request, env) {
  const token = readCookie(request, COOKIE_NAME);
  if (!token) return false;
  try {
    return await checkToken(env, 'ses', token);
  } catch {
    return false;
  }
}

/* --------------------------------------------------- הגבלת ניסיונות */

const failures = new Map(); // ip -> { stamps:[], blockedUntil:number }

function clientIp(request) {
  return request.headers.get('cf-connecting-ip') ?? 'unknown';
}

function blockLeftSeconds(ip, now) {
  const rec = failures.get(ip);
  if (!rec || !rec.blockedUntil || rec.blockedUntil <= now) return 0;
  return Math.ceil((rec.blockedUntil - now) / 1000);
}

function recordFailure(ip, now) {
  if (failures.size > 5000) {
    for (const [key, rec] of failures) {
      if (rec.blockedUntil < now && (!rec.stamps.length || now - rec.stamps[rec.stamps.length - 1] > RATE_WINDOW_MS)) {
        failures.delete(key);
      }
    }
  }
  let rec = failures.get(ip);
  if (!rec) rec = { stamps: [], blockedUntil: 0 };
  rec.stamps = rec.stamps.filter((t) => now - t < RATE_WINDOW_MS);
  rec.stamps.push(now);
  if (rec.stamps.length >= RATE_MAX_FAILS) {
    rec.blockedUntil = now + RATE_BLOCK_MS;
    rec.stamps = [];
  }
  failures.set(ip, rec);
}

/* ----------------------------------------------------------- נתיבים */

async function login(request, env) {
  const ip = clientIp(request);
  const now = Date.now();
  const wait = blockLeftSeconds(ip, now);
  if (wait > 0) {
    const mins = Math.max(1, Math.ceil(wait / 60));
    return json(
      { ok: false, error: `יותר מדי ניסיונות שגויים. נסה שוב בעוד ${mins} דקות.`, retry_after: wait },
      429,
      { 'retry-after': String(wait) },
    );
  }

  const len = Number(request.headers.get('content-length') ?? 0);
  if (len > MAX_BODY_BYTES) return json({ ok: false, error: 'בקשה גדולה מדי' }, 413);

  let raw = '';
  try {
    raw = await request.text();
  } catch {
    return json({ ok: false, error: 'בקשה לא תקינה' }, 400);
  }
  if (raw.length > MAX_BODY_BYTES) return json({ ok: false, error: 'בקשה גדולה מדי' }, 413);

  let body = null;
  try {
    body = JSON.parse(raw);
  } catch {
    body = null;
  }
  const password = typeof body?.password === 'string' ? body.password : '';
  if (!password.trim() || password.length > 400) {
    return json({ ok: false, error: 'יש להזין סיסמה' }, 400);
  }

  let ok = false;
  try {
    if (env.GATE_HASH && env.GATE_KEY) ok = await passwordMatches(env, password);
  } catch {
    ok = false;
  }

  if (!ok) {
    await sleep(220);
    recordFailure(ip, Date.now());
    return json({ ok: false, error: 'הסיסמה שגויה' }, 401);
  }

  failures.delete(ip);
  const ticket = await makeToken(env, 'ent', TICKET_TTL_S);
  const enter = new URL('/gate/enter', request.url);
  enter.searchParams.set('t', ticket);
  return json({ ok: true, ticket, enter: enter.toString() }, 200);
}

async function enter(request, env, url) {
  const ticket = url.searchParams.get('t') ?? '';
  let ok = false;
  try {
    ok = await checkToken(env, 'ent', ticket);
  } catch {
    ok = false;
  }
  if (!ok) {
    return new Response(null, {
      status: 302,
      headers: { location: GATE_PAGE_URL, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
    });
  }
  const session = await makeToken(env, 'ses', SESSION_TTL_S);
  return new Response(null, {
    status: 302,
    headers: {
      location: '/gate/app/',
      'set-cookie': sessionCookie(session),
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    },
  });
}

function logout() {
  return new Response(null, {
    status: 302,
    headers: { location: GATE_PAGE_URL, 'set-cookie': clearCookie(), 'cache-control': 'no-store' },
  });
}

async function serveApp(request, env, url) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', { status: 405, headers: { allow: 'GET, HEAD' } });
  }
  let authed = false;
  try {
    authed = await isAuthed(request, env);
  } catch {
    authed = false;
  }
  if (!authed) {
    return new Response(null, {
      status: 302,
      headers: { location: GATE_PAGE_URL, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
    });
  }

  let path = url.pathname.slice('/gate/app'.length);
  if (path === '') {
    return new Response(null, { status: 302, headers: { location: '/gate/app/', 'cache-control': 'no-store' } });
  }
  if (path === '/') path = '/index.html';

  let key;
  try {
    key = decodeURIComponent(path.slice(1));
  } catch {
    return new Response('Not Found', { status: 404 });
  }
  if (!key || key.includes('..') || key.includes('\\') || key.includes('\0') || key.startsWith('/')) {
    return new Response('Not Found', { status: 404 });
  }
  if (!env.STUDIO_ASSETS) {
    return new Response('Server misconfigured', { status: 500 });
  }

  let body;
  try {
    body = await env.STUDIO_ASSETS.get(key, { type: 'arrayBuffer' });
  } catch {
    body = null;
  }
  if (!body) {
    return new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  }

  const ext = key.includes('.') ? key.slice(key.lastIndexOf('.') + 1).toLowerCase() : '';
  const isHtml = ext === 'html';
  return new Response(request.method === 'HEAD' ? null : body, {
    status: 200,
    headers: {
      'content-type': MIME[ext] || 'application/octet-stream',
      'content-length': String(body.byteLength ?? body.length ?? 0),
      'cache-control': isHtml ? 'no-store' : 'private, max-age=3600',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'same-origin',
    },
  });
}

export async function handleGate(request, env, url) {
  try {
    if (url.pathname === '/gate/login') {
      if (request.method !== 'POST') return json({ ok: false, error: 'Method Not Allowed' }, 405);
      return await login(request, env);
    }
    if (url.pathname === '/gate/enter') {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return json({ ok: false, error: 'Method Not Allowed' }, 405);
      }
      return await enter(request, env, url);
    }
    if (url.pathname === '/gate/logout') return logout();
    if (url.pathname === '/gate/status') {
      let authed = false;
      try {
        authed = await isAuthed(request, env);
      } catch {
        authed = false;
      }
      return json({ ok: true, authed }, 200);
    }
    if (url.pathname === '/gate/app' || url.pathname.startsWith('/gate/app/')) {
      return await serveApp(request, env, url);
    }
    return json({ ok: false, error: 'not found' }, 404);
  } catch (err) {
    return json({ ok: false, error: 'שגיאה בשרת השער', detail: String(err?.message ?? err).slice(0, 200) }, 500);
  }
}
