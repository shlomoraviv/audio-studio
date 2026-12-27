/**
 * עוזר AI — פרוקסי ל-Gemini API דרך ה-Worker.
 *
 * האתר הסטטי (GitHub Pages) לא יכול לקרוא ישירות ל-generativelanguage.googleapis.com:
 * הדומיין הזה עלול להיחסם מאחורי סינון, וגם אין CORS מהדומיין של האתר. לכן
 * הבקשה עוברת כאן. המפתח של המשתמש מגיע בכותרת x-ai-key, נשלח הלאה ל-Google
 * ואינו נשמר או נרשם בשום מקום.
 */
import { fromSite } from './audio.js';

const GEMINI = 'https://generativelanguage.googleapis.com/v1beta';
const MODEL_RE = /^gemini-[a-z0-9][a-z0-9.\-]{0,48}$/i;
const KEY_RE = /^[A-Za-z0-9_\-]{16,300}$/;
const MAX_BODY = 400 * 1024;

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
    return 'המכסה של המפתח שלך מוצתה כרגע או שיש יותר מדי בקשות בדקה. נסה שוב בעוד דקה או החלף מודל.';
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

async function geminiFetch(key, path, init = {}) {
  return fetch(`${GEMINI}${path}`, {
    ...init,
    headers: {
      'x-goog-api-key': key,
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(100000),
  });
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

  let res;
  try {
    res = await geminiFetch(key, `/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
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
      {
        ok: false,
        status: res.status,
        error: friendlyError(res.status, data),
        detail: String(data?.error?.message ?? '').slice(0, 240),
      },
      res.status >= 500 ? 502 : res.status,
    );
  }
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
    return json({ ok: false, error: 'Gemini לא החזיר תשובה — נסה שוב.' }, 502);
  }
  return json({ ok: true, data });
}

async function listModels(request) {
  const key = apiKeyOf(request);
  if (!key) return json({ ok: false, error: 'חסר מפתח API של Google AI Studio.' }, 400);

  let res;
  try {
    res = await geminiFetch(key, '/models?pageSize=200', { method: 'GET' });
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
