/**
 * עוזר AI — פרוקסי ל-Gemini API דרך ה-Worker.
 *
 * האתר הסטטי לא יכול לקרוא ישירות ל-generativelanguage.googleapis.com:
 * הדומיין הזה עלול להיחסם מאחורי סינון, וגם אין CORS מהדומיין של האתר. לכן
 * הבקשה עוברת כאן. המפתח של המשתמש מגיע בכותרת x-ai-key, נשלח הלאה ל-Google
 * ואינו נשמר או נרשם בשום מקום.
 *
 * עמידות בעומסים: גוגל מחזירה לעיתים 503 ("high demand") למודל ספציפי. Worker
 * מנסה קודם את המודל שנבחר (עם ניסיון חוזר קצר), ואם הוא לא עונה — מריץ במקביל
 * חבורה של מודלים חלופיים אמיתיים מתוך רשימת המודלים של המפתח עצמו, ובוחר את
 * הראשון שעונה. מודלים שכשלו לאחרונה מקבלים קדימות נמוכה לזמן קצר, ורשימת
 * המודלים נשמרת במטמון קצר כדי לא לפנות ל-Google שוב בכל הודעה.
 */
import { fromSite } from './audio.js';

const GEMINI = 'https://generativelanguage.googleapis.com/v1beta';
const MODEL_RE = /^gemini-[a-z0-9][a-z0-9.\-]{0,48}$/i;
const KEY_RE = /^[A-Za-z0-9_\-]{16,300}$/;
const MAX_BODY = 420 * 1024;
const TOTAL_BUDGET_MS = 20000;
const MODEL_TIMEOUT_MS = 15000;
const PRIMARY_ATTEMPTS = 1;
const RETRY_DELAYS = [150];
const HEDGE_SIZE = 4;
const MAX_FALLBACK_MODELS = 8;
const MODELS_CACHE_TTL_MS = 10 * 60 * 1000;
const HEALTH_TTL_MS = 30000;

/**
 * סדר העדפה: קודם דגמי Flash יציבים ומהירים (3.6, Flash-Lite), אחר כך
 * Helium, ורק בסוף 3.8 Flash — getId שלעיתים מקבל 503 מתמשך בחינם.
 */
const PREFERRED_MODELS = [
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-helium',
  'gemini-3.8-flash',
  'gemini-3.5-flash',
  'gemini-2.5-flash',
];

const CURATED_LABELS = {
  'gemini-helium': 'Gemini Helium',
  'gemini-3.6-flash': 'Gemini 3.6 Flash',
  'gemini-3.5-flash-lite': 'Gemini 3.5 Flash-Lite',
  'gemini-3.1-flash-lite': 'Gemini 3.1 Flash-Lite',
  'gemini-3.8-flash': 'Gemini 3.8 Flash',
  'gemini-3.5-flash': 'Gemini 3.5 Flash',
  'gemini-3.7-flash': 'Gemini 3.7 Flash',
  'gemini-2.5-flash': 'Gemini 2.5 Flash',
  'gemini-4-hydrogen': 'Gemini 4 Hydrogen',
  'gemini-4-neon': 'Gemini 4 Neon',
  'gemini-4-carbon': 'Gemini 4 Carbon',
};

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'content-type, x-ai-key',
  'access-control-allow-methods': 'GET, POST, OPTIONS, HEAD',
};

/* ------------------------------------------------------------------ עזר */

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

function apiKeyOf(request) {
  const key = String(request.headers.get('x-ai-key') ?? '').trim();
  return KEY_RE.test(key) ? key : '';
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isOverloaded(status, payload) {
  if (status === 503) return true;
  const all = `${payload?.error?.status ?? ''} ${payload?.error?.message ?? ''}`;
  return /UNAVAILABLE|overloaded|high demand|currently experiencing|try again later/i.test(all);
}

/** מפתח שגוי/לא מורשה — אין טעם לנסות מודלים אחרים. */
function isAuthFailure(result) {
  if (!result) return false;
  if (result.status === 401 || result.status === 403) return true;
  const err = result.data?.error ?? {};
  const all = `${err.status ?? ''} ${err.message ?? ''} ${JSON.stringify(err.details ?? '')}`;
  return /API_KEY_INVALID|API key not valid|API key expired|API_KEY_SERVICE_BLOCKED|PERMISSION_DENIED/i.test(all);
}

/** הודעה ידידותית בעברית לפי שגיאת Gemini. */
function friendlyError(status, payload, tried = []) {
  const err = payload?.error ?? {};
  const message = String(err.message ?? '');
  const detail = JSON.stringify(err.details ?? '').slice(0, 400);
  const all = `${message} ${detail}`;
  if (/API_KEY_INVALID|API key not valid|API key expired|API_KEY_SERVICE_BLOCKED/i.test(all) || status === 401) {
    return 'מפתח ה-API אינו תקין או שפג תוקפו. בדוק שהעתקת אותו במלואו מ-Google AI Studio.';
  }
  if (status === 429 || /RESOURCE_EXHAUSTED|quota|rate limit/i.test(all)) {
    return 'המכסה של המפתח שלך מוצתה כרגע או שיש יותר מדי בקשות בדקה. ניסיתי אוטומטית כמה מודלים — נסה שוב בעוד דקה או בחר מודל אחר.';
  }
  if (isOverloaded(status, payload)) {
    const models = tried.length > 1 ? `ניסיתי ${tried.length} מודלים שונים — ` : '';
    return `כל המודלים של Gemini עמוסים כרגע בשרתי גוגל (עומס זמני, לא בעיה במפתח שלך). ${models}העוזר ינסה שוב אוטומטית בעוד רגע; אפשר גם ללחוץ "נסה שוב".`;
  }
  if (status === 404 || /NOT_FOUND|is not found/i.test(all)) {
    return 'המודל שנבחר אינו זמין למפתח הזה. בחר מודל אחר מהרשימה.';
  }
  if (status === 403 || /PERMISSION_DENIED|denied/i.test(all)) {
    return 'המפתח לא מורשה להשתמש במודל הזה.';
  }
  const short = message.replace(/\s+/g, ' ').trim().slice(0, 180);
  return short ? `שגיאה מ-Gemini: ${short}` : `שגיאה מ-Gemini (קוד ${status}).`;
}

/* --------------------------------------------------- קריאה ל-Gemini */

function fetchSignal(timeoutMs, outer) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error('timeout')), Math.max(3000, Math.min(timeoutMs, 100000)));
  let onAbort = null;
  if (outer) {
    if (outer.aborted) ctrl.abort();
    else {
      onAbort = () => ctrl.abort();
      outer.addEventListener('abort', onAbort, { once: true });
    }
  }
  return {
    signal: ctrl.signal,
    done() {
      clearTimeout(timer);
      if (outer && onAbort) outer.removeEventListener('abort', onAbort);
    },
  };
}

async function geminiFetch(key, path, init = {}, timeoutMs = 60000, outer = null) {
  const ctl = fetchSignal(timeoutMs, outer);
  try {
    return await fetch(`${GEMINI}${path}`, {
      ...init,
      headers: {
        'x-goog-api-key': key,
        ...(init.headers ?? {}),
      },
      signal: ctl.signal,
    });
  } finally {
    ctl.done();
  }
}

/** קריאה בודדת ל-generateContent (בלי ניסיונות חוזרים). */
async function callOnce(key, model, payload, timeoutMs, outer = null) {
  let res;
  try {
    res = await geminiFetch(
      key,
      `/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      },
      timeoutMs,
      outer,
    );
  } catch (err) {
    return { ok: false, status: 0, data: null, network: err, model };
  }
  const data = await res.json().catch(() => null);
  if (res.ok && data) return { ok: true, status: res.status, data, network: null, model };
  return { ok: false, status: res.status, data, network: null, model };
}

function isTransientStatus(status) {
  return status === 0 || status === 500 || status === 502 || status === 503 || status === 504;
}

/** בריאות מודלים בתוך ה-isolate — מונע לחזור שוב ושוב על מודל שכרגע לא עונה. */
const modelHealth = new Map(); // model -> { failedAt, bad }

function keyTag(key) {
  let h = 2166136261;
  for (let i = 0; i < key.length; i += 1) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

function markModelFailed(model, result) {
  if (!model) return;
  const status = result?.status ?? 0;
  if (status === 0 || isTransientStatus(status) || status === 429 || status === 404) {
    modelHealth.set(model, { failedAt: Date.now(), bad: status === 404 });
  }
}

function markModelOk(model) {
  if (model) modelHealth.delete(model);
}

function modelCooling(model, now = Date.now()) {
  const rec = modelHealth.get(model);
  if (!rec) return false;
  const ttl = rec.bad ? 5 * 60 * 1000 : HEALTH_TTL_MS;
  return now - rec.failedAt < ttl;
}

/** קריאה ל-generateContent עם ניסיונות חוזרים קצרים על עומס/תקלה זמנית. */
async function callGenerate(key, model, payload, { deadline, attempts = PRIMARY_ATTEMPTS } = {}) {
  const tries = modelCooling(model) ? 1 : Math.max(1, attempts);
  let last = null;
  for (let attempt = 0; attempt < tries; attempt += 1) {
    if (deadline - Date.now() <= 2500) break;
    if (attempt > 0) {
      const base = RETRY_DELAYS[Math.min(attempt - 1, RETRY_DELAYS.length - 1)];
      const wait = Math.min(base + Math.floor(Math.random() * 150), Math.max(0, deadline - Date.now() - 3500));
      if (wait > 0) await sleep(wait);
      if (deadline - Date.now() <= 2500) break;
    }
    last = await callOnce(key, model, payload, Math.min(MODEL_TIMEOUT_MS, deadline - Date.now()));
    if (last.ok) {
      markModelOk(model);
      return last;
    }
    if (isAuthFailure(last)) return last;
    if (last.status === 404 || last.status === 429) break; // אין טעם לחזור על אותו מודל
    if (!isTransientStatus(last.status)) break;
  }
  markModelFailed(model, last);
  return last || { ok: false, status: 0, data: null, network: new Error('deadline'), model };
}

function failureRank(result) {
  if (!result) return -1;
  if (isOverloaded(result.status, result.data)) return 9;
  if (result.status === 429) return 7;
  if (result.status >= 500 || result.status === 0) return 5;
  if (result.status === 404) return 3;
  return 1;
}

/** מרוץ מבוקש בין כמה מודלים: הראשון שעונה בהצלחה מנצח, והשאר מבוטלים. */
function callHedge(key, models, payload, deadline) {
  if (!models.length) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    let pending = models.length;
    const failures = [];
    const controllers = models.map(() => new AbortController());
    const finish = (result) => {
      if (settled) return;
      settled = true;
      controllers.forEach((c) => {
        try {
          c.abort();
        } catch {
          /* ignore */
        }
      });
      resolve(result || null);
    };
    models.forEach((model, i) => {
      const remaining = deadline - Date.now();
      if (remaining <= 2000) {
        pending -= 1;
        if (pending === 0) finish(failures.sort((a, b) => failureRank(b) - failureRank(a))[0] || null);
        return;
      }
      callOnce(key, model, payload, Math.min(MODEL_TIMEOUT_MS, remaining), controllers[i].signal)
        .then((result) => {
          if (settled) return;
          if (result.ok) {
            markModelOk(model);
            finish(result);
            return;
          }
          markModelFailed(model, result);
          failures.push(result);
          if (isAuthFailure(result)) {
            finish(result);
            return;
          }
          pending -= 1;
          if (pending === 0) {
            finish(failures.sort((a, b) => failureRank(b) - failureRank(a))[0] || result);
          }
        })
        .catch((err) => {
          if (settled) return;
          failures.push({ ok: false, status: 0, data: null, network: err, model });
          pending -= 1;
          if (pending === 0) {
            finish(failures.sort((a, b) => failureRank(b) - failureRank(a))[0] || null);
          }
        });
    });
  });
}

/* ------------------------------------------------ בחירת מודלים */

function modelLabel(id, fallback) {
  if (CURATED_LABELS[id]) return CURATED_LABELS[id];
  if (fallback) return String(fallback).replace(/^models\//, '');
  const pretty = String(id || '')
    .replace(/^gemini-/i, 'Gemini ')
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
  return pretty || id;
}

function isUsableModel(id) {
  const s = String(id || '').toLowerCase();
  return (
    MODEL_RE.test(id) &&
    /^gemini/i.test(s) &&
    !/embedding|tts|image|imagen|audio|live|native|computer-use|robotics|aqa|nano-banana|veo|learnlm/i.test(s)
  );
}

function rankModel(id) {
  const s = String(id || '').toLowerCase();
  const priority = PREFERRED_MODELS.indexOf(s);
  if (priority >= 0) return 300 - priority * 10;
  let score = 0;
  const ver = /gemini-(\d+)(?:\.(\d+))?/.exec(s);
  if (ver) score += (Number(ver[1]) + Number(ver[2] || 0) / 10) * 3;
  if (/flash/.test(s)) score += 12;
  if (/pro/.test(s)) score += 7;
  if (/lite/.test(s)) score -= 6;
  if (/preview|experimental|\bexp\b/.test(s)) score -= 4;
  if (/thinking/.test(s)) score += 2;
  if (/helium/.test(s)) score += 20;
  return score;
}

/** רשימת מודלים אמיתית של המפתח (עם מטמון קצר ב-isolate). */
const modelsCache = new Map(); // keyTag -> { at, ids }

async function fetchAvailableModels(key, deadline) {
  const tag = keyTag(key);
  const now = Date.now();
  const cached = modelsCache.get(tag);
  if (cached && now - cached.at < MODELS_CACHE_TTL_MS) return cached.ids;
  if (deadline - Date.now() < 2500) return null;
  let res;
  try {
    res = await geminiFetch(key, '/models?pageSize=200', { method: 'GET' }, Math.min(12000, deadline - Date.now()));
  } catch {
    return null;
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || !Array.isArray(data.models)) return null;
  const ids = Array.from(
    new Set(
      data.models
        .filter(
          (m) =>
            Array.isArray(m?.supportedGenerationMethods) &&
            m.supportedGenerationMethods.includes('generateContent'),
        )
        .map((m) => String(m.name ?? '').replace(/^models\//, ''))
        .filter((id) => isUsableModel(id)),
    ),
  );
  modelsCache.set(tag, { at: Date.now(), ids });
  return ids;
}

/** מודלים חלופיים: מהרשימה האמיתית של המפתח, עם עדיפות למודלים בריאים ומוכרים. */
async function pickFallbackModels(key, primary, deadline) {
  const available = await fetchAvailableModels(key, deadline);
  let pool;
  if (available && available.length) {
    pool = available.filter((id) => id !== primary && isUsableModel(id));
  } else {
    pool = PREFERRED_MODELS.filter((id) => id !== primary);
  }
  if (!pool.length) pool = PREFERRED_MODELS.filter((id) => id !== primary);
  const now = Date.now();
  return Array.from(new Set(pool))
    .sort((a, b) => {
      const ca = modelCooling(a, now) ? 1 : 0;
      const cb = modelCooling(b, now) ? 1 : 0;
      if (ca !== cb) return ca - cb;
      return rankModel(b) - rankModel(a);
    })
    .slice(0, MAX_FALLBACK_MODELS);
}

function errorPayload(status, result, retryable, tried = []) {
  return {
    ok: false,
    status,
    error: friendlyError(status, result?.data, tried),
    detail: String(result?.data?.error?.message ?? result?.network?.message ?? '').slice(0, 240),
    retryable: Boolean(retryable),
    tried: tried.slice(0, 10),
  };
}

/* ---------------------------------------------------------- נתיבים */

async function chat(request) {
  const key = apiKeyOf(request);
  if (!key) {
    return json({ ok: false, error: 'חסר מפתח API של Google AI Studio — הדבק אותו בהגדרות העוזר.' }, 400);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: 'בקשה לא תקינה' }, 400);
  }
  if (!body || typeof body !== 'object') return json({ ok: false, error: 'בקשה לא תקינה' }, 400);

  const model = String(body.model ?? '').trim();
  if (!MODEL_RE.test(model)) return json({ ok: false, error: 'המודל שנבחר אינו נתמך.' }, 400);

  // מעבירים הלאה רק את השדות שצריך — לא פרוקסי פתוח לכל מה שיבקשו
  const payload = {};
  if (Array.isArray(body.contents)) payload.contents = body.contents.slice(-60);
  if (body.systemInstruction && typeof body.systemInstruction === 'object') {
    payload.systemInstruction = body.systemInstruction;
  }
  if (Array.isArray(body.tools)) payload.tools = body.tools;
  if (body.toolConfig && typeof body.toolConfig === 'object') payload.toolConfig = body.toolConfig;
  if (body.generationConfig && typeof body.generationConfig === 'object') {
    payload.generationConfig = body.generationConfig;
  }
  if (body.safetySettings && Array.isArray(body.safetySettings)) payload.safetySettings = body.safetySettings;

  if (!Array.isArray(payload.contents) || !payload.contents.length) {
    return json({ ok: false, error: 'חסרה שיחה לשליחה.' }, 400);
  }
  if (JSON.stringify(payload).length > MAX_BODY) {
    return json({ ok: false, error: 'השיחה גדלה מדי — פתח שיחה חדשה.' }, 413);
  }

  const deadline = Date.now() + TOTAL_BUDGET_MS;
  const tried = [model];
  let result = await callGenerate(key, model, payload, { deadline, attempts: PRIMARY_ATTEMPTS });
  let usedModel = model;

  if (!result.ok && !isAuthFailure(result)) {
    markModelFailed(model, result);
    // לא ממתינים לשליפת רשימת המודלים מגוגל (עד 12 שניות) — משתמשים מיד
    // במודלים המהירים המוכרים, ובמקביל מנסים לקבל את הרשימה האמיתית לכמה
    // מאות מילישניות כדי לעדכן את הסדר אם היא כבר במטמון.
    const modelsPromise = fetchAvailableModels(key, Math.min(deadline, Date.now() + 2500)).catch(() => null);
    const available = await Promise.race([modelsPromise, sleep(250).then(() => null)]);
    const seen = new Set([model]);
    const pool = [];
    for (const list of [available || [], PREFERRED_MODELS]) {
      for (const id of list) {
        if (!seen.has(id) && isUsableModel(id)) {
          seen.add(id);
          pool.push(id);
        }
      }
    }
    const now = Date.now();
    const sorted = pool.slice().sort((a, b) => rankModel(b) - rankModel(a));
    const fallbacks = [
      ...sorted.filter((id) => !modelCooling(id, now)),
      ...sorted.filter((id) => modelCooling(id, now)),
    ].slice(0, MAX_FALLBACK_MODELS);
    for (let i = 0; i < fallbacks.length && deadline - Date.now() > 1500; i += HEDGE_SIZE) {
      const batch = fallbacks.slice(i, i + HEDGE_SIZE).filter((id) => !tried.includes(id));
      if (!batch.length) continue;
      batch.forEach((id) => tried.push(id));
      const alt = await callHedge(key, batch, payload, deadline);
      if (alt && alt.ok) {
        result = alt;
        usedModel = alt.model;
        break;
      }
      if (alt) result = alt;
      if (isAuthFailure(alt)) break;
    }
  }

  if (!result || !result.ok) {
    if (!result || result.status === 0) {
      return json(
        {
          ok: false,
          error: 'לא הצלחתי להגיע ל-Gemini. בדוק את החיבור ונסה שוב.',
          detail: String(result?.network?.message ?? '').slice(0, 160),
          retryable: true,
          tried: tried.slice(0, 10),
        },
        504,
      );
    }
    const status = result.status;
    const retryable = isOverloaded(status, result.data) || status === 429 || status >= 500;
    return json(errorPayload(status, result, retryable, tried), status >= 500 ? 502 : status);
  }

  const data = result.data;
  if (data.promptFeedback && data.promptFeedback.blockReason) {
    return json(
      {
        ok: false,
        error: 'הבקשה נחסמה על ידי מסנני התוכן של Gemini. נסח מחדש.',
        detail: String(data.promptFeedback.blockReason).slice(0, 120),
      },
      400,
    );
  }
  if (!Array.isArray(data.candidates) || !data.candidates.length) {
    return json({ ok: false, error: 'Gemini לא החזיר תשובה — נסה שוב.', retryable: true }, 502);
  }
  return json({
    ok: true,
    data,
    model: usedModel,
    ...(usedModel !== model ? { fallback: true } : {}),
    tried: tried.slice(0, 10),
  });
}

async function listModels(request) {
  const key = apiKeyOf(request);
  if (!key) return json({ ok: false, error: 'חסר מפתח API של Google AI Studio.' }, 400);

  let res;
  try {
    res = await geminiFetch(key, '/models?pageSize=200', { method: 'GET' }, 30000);
  } catch (err) {
    return json(
      {
        ok: false,
        error: 'לא הצלחתי להגיע ל-Gemini. בדוק את החיבור ונסה שוב.',
        detail: String(err?.message ?? err).slice(0, 160),
      },
      504,
    );
  }

  const data = await res.json().catch(() => null);
  if (!res.ok || !data) {
    return json(
      { ok: false, status: res.status, error: friendlyError(res.status, data) },
      res.status >= 500 ? 502 : res.status,
    );
  }

  const rows = (Array.isArray(data.models) ? data.models : [])
    .filter(
      (m) =>
        Array.isArray(m?.supportedGenerationMethods) &&
        m.supportedGenerationMethods.includes('generateContent'),
    )
    .map((m) => {
      const id = String(m.name ?? '').replace(/^models\//, '');
      return {
        id,
        label: modelLabel(id, m.displayName),
      };
    })
    .filter((m) => isUsableModel(m.id));

  const seen = new Set();
  const models = rows.filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)));
  models.sort((a, b) => rankModel(b.id) - rankModel(a.id));

  const tag = keyTag(key);
  if (models.length) {
    modelsCache.set(tag, { at: Date.now(), ids: models.map((m) => m.id) });
  }
  const out = models.map((m, idx) => ({ ...m, recommended: idx === 0 }));
  return json({ ok: true, models: out });
}

export async function handleAi(request, env, url) {
  try {
    if (!fromSite(request)) return json({ ok: false, error: 'גישה נדחתה' }, 403);
    if (url.pathname === '/ai/chat' && request.method === 'POST') return await chat(request);
    if (url.pathname === '/ai/models' && (request.method === 'GET' || request.method === 'POST')) {
      return await listModels(request);
    }
    return json({ ok: false, error: 'not found' }, 404);
  } catch (err) {
    return json(
      { ok: false, error: 'שגיאה בשרת העוזר', detail: String(err?.message ?? err).slice(0, 200) },
      500,
    );
  }
}
