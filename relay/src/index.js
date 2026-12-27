/**
 * מחשבון רביב דיגיטלי — Worker מאחורי האתר.
 *
 *   - /gate/*  שער הכניסה: בדיקת סיסמה בצד השרת (PBKDF2 מול secret), עוגיית סשן
 *              חתומה (HMAC, HttpOnly), והגשת קובצי האפליקציה מתוך KV פרטי.
 *   - /audio/* ו-/ai/*  נגישים רק עם עוגיית סשן תקפה. אין דרך לעקוף את השער
 *              או לגשת לנתיבים האלה בלי לעבור קודם דרך סיסמה נכונה.
 *   - /health  מחזיר רק ok (בלי מידע על המערכת).
 */
import { handleAudio } from './audio.js';
import { handleAi } from './ai.js';
import { handleGate, isAuthed, GATE_PAGE_URL } from './gate.js';

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'content-type, range, x-ai-key',
  'access-control-allow-methods': 'GET, POST, OPTIONS, HEAD',
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }
    if (url.pathname === '/health') {
      return Response.json({ ok: true });
    }
    if (url.pathname === '/gate' || url.pathname.startsWith('/gate/')) {
      return handleGate(request, env, url);
    }
    if (url.pathname === '/') {
      let authed = false;
      try {
        authed = await isAuthed(request, env);
      } catch {
        authed = false;
      }
      return Response.redirect(authed ? `${url.origin}/gate/app/` : GATE_PAGE_URL, 302);
    }
    if (
      url.pathname === '/audio' ||
      url.pathname.startsWith('/audio/') ||
      url.pathname === '/ai' ||
      url.pathname.startsWith('/ai/')
    ) {
      let authed = false;
      try {
        authed = await isAuthed(request, env);
      } catch {
        authed = false;
      }
      if (!authed) {
        return Response.json(
          { ok: false, error: 'נדרשת סיסמה — התחבר דרך עמוד הכניסה.' },
          { status: 401, headers: { 'cache-control': 'no-store' } },
        );
      }
      if (url.pathname === '/audio' || url.pathname.startsWith('/audio/')) {
        return handleAudio(request, env, url);
      }
      return handleAi(request, env, url);
    }
    return Response.json({ ok: false, error: 'not found' }, { status: 404 });
  },
};
