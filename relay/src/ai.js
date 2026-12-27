/**
 * עוזר AI — פרוקסי ל-Gemini API דרך ה-Worker.
 *
 * האתר הסטטי (GitHub Pages) לא יכול לקרוא ישירות ל-generativelanguage.googleapis.com:
 * הדומיין הזה עלול להיחסם מאחורי סינון, וגם אין CORS מהדומיין של האתר. לכן
 * הבקשה עוברת כאן. המפתח של המשתמש מגיע בכותרת x-ai-key, נשלח הלאה ל-Google
 * ואינו נשמר או נרשם בשום מקום.
 *
 * עמידות בעומסים: כשגוגל מחזירה 503 ("high demand") או 429, Worker מנסה שוב
 * אוטומטית עם השהיה קצרה, ואם המודל הנבחר עדיין עמוס — עובר אוטומטית למודל
 * זמין אחר (למשל Flash אחר מהרשימה של המפתח עצמו) ומחזיר ללקוח איזה מודל ענה.
 */
import { fromSite } from './audio.js';

const GEMINI = 'https://generativelanguage.googleapis.com/v1beta';
const MODEL_RE = /^gemini-[a-z0-9][a-z0-9.\-]{0,48}$/i;
const KEY_RE = /^[A-Za-z0-9_\-]{16,300}$/;
const MAX_BODY = 400 * 1024;
const TOTAL_BUDGET_MS = 95000;
const RETRY_DELAYS = [350, 900, 1700];

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'content-type, x-ai-key',
  'access-control-allow-methods': 'GET, POST, OPTIONS, HEAD',
};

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

/** הודעה ידידותית בעברית לפי שגיאת Gemini. */
function friendlyError(status, payload) {
  const err = payload?.error ?? {};
  const message = String(err.message ?? '');
  const detail = JSON.stringify(err.details ?? '').slice(0, 400);
  const all = `${message} ${detail}`;
  if (/API_KEY_INVALID|API key not valid|API key expired|API_KEY_SERVICE_BLOCKED/i.test(all) || status === 401) {
    return 'מפתח ה-API אינו תקין או שפג תוקפו. בדוק שהעתקת אותו במלואו מ-Google AI Studio.';
  }
  if (status === 429 || /RESOURCE_EXHAUSTED|quota|rate limit/i.test(all)) {
    return 'המכסה של המפתח שלך מוצתה כרגע או שיש יותר מדי בקשות בדקה. ניסיתי שוב אוטומטית — נסה שוב בעוד דקה או החלף מודל.';
  }
  if (isOverloaded(status, payload)) {
    return 'המודל של Gemini עמוס כרגע (עומס זמני בשרתי גוגל). ניסיתי שוב אוטומטית כמה פעמים וגם מודל חלופי — נסה שוב בעוד רגע או בחר מודל אחר.';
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

async function geminiFetch(key, path, init = {}, timeoutMs = 60000) {
  return fetch(`${GEMINI}${path}`, {
    ...init,
    headers: {
      'x-goog-api-key': key,
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(Math.max(3000, Math.min(timeoutMs, 100000))),
  });
}

/** קורא ל-generateContent עם ניסיונות חוזרים על עומס/תקלה זמנית. */
async function callGenerate(key, model, payload, { deadline, attempts = 3 } = {}) {
  let last = { ok: false, status: 0, data: null, network: null, model };
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (deadline - Date.now() <= 2500) break;
    if (attempt > 0) {
      const wait = Math.min(
        RETRY_DELAYS[Math.min(attempt - 1, RETRY_DELAYS.length - 1)],
        Math.max(0, deadline - Date.now() - 4000),
      );
      if (wait > 0) await sleep(wait);
      if (deadline - Date.now() <= 2500) break;
    }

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
        Math.min(60000, deadline - Date.now()),
      );
    } catch (err) {
      last = { ok: false, status: 0, data: null, network: err, model };
      continue; // בעיית רשת — מנסים שוב
    }

    const data = await res.json().catch(() => null);
    if (res.ok && data) return { ok: true, status: res.status, data, network: null, model };
    last = { ok: false, status: res.status, data, network: null, model };

    const transient = res.status === 500 || res.status === 502 || res.status === 503 || res.status === 504;
    if (res.status === 429) {
      // מגבלת קצב: ניסיון חוזר אחד קצר בלבד (מכסה מלאה לא תיפתר בהמתנה)
      if (attempt >= 1) return last;
      continue;
    }
    if (!transient) return last;
  }
  return last;
}

function rankModel(id) {
  const s = String(id || '').toLowerCase();
  let score = 0;
  const ver = /gemini-(\d+)(?:\.(\d+))?/.exec(s);
  if (ver) score += (Number(ver[1]) + Number(ver[2] || 0) / 10) * 3;
  if (/flash/.test(s)) score += 12;
  if (/pro/.test(s)) score += 7;
  if (/lite/.test(s)) score -= 6;
  if (/preview|experimental|\bexp\b/.test(s)) score -= 4;
  if (/thinking/.test(s)) score += 2;
  return score;
}

/** שולף מהמפתח עצמו מודלים חלופיים זמינים (עד 2) כשהמודל הנבחר עמוס. */
async function pickFallbackModels(key, primary, deadline) {
  if (deadline - Date.now() < 8000) return [];
  let res;
  try {
    res = await geminiFetch(key, '/models?pageSize=200', { method: 'GET' }, Math.min(20000, deadline - Date.now()));
  } catch {
    return [];
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) return [];

  const ids = (Array.isArray(data.models) ? data.models : [])
    .filter(
      (m) =>
        Array.isArray(m?.supportedGenerationMethods) &&
        m.supportedGenerationMethods.includes('generateContent'),
    )
    .map((m) => String(m.name ?? '').replace(/^models\//, ''))
    .filter(
      (id) =>
        MODEL_RE.test(id) &&
        /^gemini/i.test(id) &&
        id !== primary &&
        !/embedding|tts|image|imagen|audio|live|native|computer-use|robotics|aqa/i.test(id),
    );
  const unique = Array.from(new Set(ids));
  unique.sort((a, b) => rankModel(b) - rankModel(a));
  const stableFlash = unique.filter(
    (id) => /flash/i.test(id) && !/lite|preview|experimental|\bexp\b/i.test(id),
  );
  return (stableFlash.length ? stableFlash : unique).slice(0, 2);
}

function errorPayload(status, result, retryable) {
  return {
    ok: false,
    status,
    error: friendlyError(status, result?.data),
    detail: String(result?.data?.error?.message ?? '').slice(0, 240),
    retryable: Boolean(retryable),
  };
}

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
  let result = await callGenerate(key, model, payload, { deadline, attempts: 3 });
  let usedModel = model;
  let usedFallback = false;

  const canFallback =
    !result.ok &&
    result.status !== 0 &&
    (result.status === 429 || result.status === 500 || result.status === 502 || result.status === 503 || result.status === 504);
  if (canFallback) {
    const fallbacks = await pickFallbackModels(key, model, deadline);
    for (const candidate of fallbacks) {
      if (deadline - Date.now() <= 5000) break;
      const alt = await callGenerate(key, candidate, payload, { deadline, attempts: 2 });
      if (alt.ok) {
        result = alt;
        usedModel = candidate;
        usedFallback = true;
        break;
      }
      result = alt; // שומרים את השגיאה האחרונה כדי להציג הודעה מדויקת
      if (alt.status === 400 || alt.status === 401 || alt.status === 403) break;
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
        },
        504,
      );
    }
    const status = result.status;
    const retryable = isOverloaded(status, result.data) || status === 429 || status >= 500;
    return json(errorPayload(status, result, retryable), status >= 500 ? 502 : status);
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
    ...(usedFallback ? { fallback: true } : {}),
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

  const models = (Array.isArray(data.models) ? data.models : [])
    .filter(
      (m) =>
        Array.isArray(m?.supportedGenerationMethods) &&
        m.supportedGenerationMethods.includes('generateContent'),
    )
    .map((m) => ({
      id: String(m.name ?? '').replace(/^models\//, ''),
      label: String(m.displayName ?? '').replace(/^models\//, ''),
    }))
    .filter(
      (m) =>
        /^gemini/i.test(m.id) &&
        !/embedding|tts|image|imagen|audio|live|native|computer-use|robotics|aqa/i.test(m.id),
    );
  return json({ ok: true, models });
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
