/**
 * מרכז המדיה — Worker ממסר להורדות בענן.
 *
 * האתר הסטטי (GitHub Pages) לא יכול להריץ שרת, ולכן הוא מדבר רק עם
 * ה-Worker הזה (דומיין שמותר גם מאחורי סינון). ה-Worker:
 *
 *   - שולח את ההורדה ל-GitHub Actions במאגר shlomoraviv/audio-studio
 *     (שם יורד השמע ברשת נקייה דרך WARP + PO Token),
 *   - עוקב אחרי הריצה וקורא את מצב התוצאה מ-Release,
 *   - מגיש את הקובץ עצמו, כולל טווחים (Range) וניגון ישיר,
 *   - מחזיר תמונות ממוזערות (כדי שהדפדפן לא צריך לפנות ליוטיוב),
 *   - מספק מידע על הסרטון לפני ההורדה (oEmbed / InnerTube).
 *
 * כל בקשה שמפעילה משהו (יצירת הורדה, ביטול, אבחון) מוגנת בבדיקת Origin
 * של האתר. הקובץ עצמו מוגש לפי מזהה אקראי (tag) ולכן אינו ניתן לניחוש.
 */
import { handleAudio } from './audio.js';
import { handleAi } from './ai.js';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'access-control-allow-origin': '*',
          'access-control-allow-headers': 'content-type, range, x-ai-key',
          'access-control-allow-methods': 'GET, POST, OPTIONS, HEAD',
        },
      });
    }
    if (url.pathname === '/' || url.pathname === '/health') {
      return Response.json({
        ok: true,
        what: 'מרכז המדיה — ממסר הורדות בענן',
        routes: [
          '/audio/config',
          '/audio/search?q=...',
          '/audio/info?v=ID',
          '/audio/thumb?v=ID',
          '/audio/jobs',
          '/audio/job?id=TAG',
          '/audio/file?id=TAG',
          '/audio/stream?id=TAG',
          '/audio/cancel?id=TAG',
          '/audio/library',
          '/audio/diagnostics',
          '/ai/chat',
          '/ai/models',
        ],
        agent: Boolean(env.GITHUB_TOKEN),
      });
    }
    if (url.pathname.startsWith('/audio/') || url.pathname === '/audio') {
      return handleAudio(request, env, url);
    }
    if (url.pathname.startsWith('/ai/') || url.pathname === '/ai') {
      return handleAi(request, env, url);
    }
    return Response.json({ ok: false, error: 'not found' }, { status: 404 });
  },
};
