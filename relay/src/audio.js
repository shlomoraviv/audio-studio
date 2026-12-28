/**
 * נקודות הקצה של אתר "מרכז המדיה" — הגרסה החיה.
 *
 * הסוכן שמוריד את השמע יושב ב-GitHub Actions (המאגר shlomoraviv/audio-studio),
 * והתוצאה שלו מתפרסמת כ-Release: קובץ השמע + meta.json בגוף ה-Release.
 * כאן רק מתזמרים: שולחים, עוקבים, ומגישים הלאה.
 */

const REPO = 'shlomoraviv/audio-studio';
const WORKFLOW = 'download.yml';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const INNERTUBE_KEY = 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8';
const SITE_HOST = 'shlomoraviv.github.io';

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'content-type, range, x-ai-key',
  'access-control-allow-methods': 'GET, POST, OPTIONS, HEAD',
  'access-control-expose-headers':
    'content-length, content-range, content-disposition, accept-ranges',
};

const FORMATS = [
  { id: 'mp3', label: 'MP3' },
  { id: 'm4a', label: 'M4A (ללא המרה)' },
  { id: 'opus', label: 'Opus' },
  { id: 'wav', label: 'WAV' },
  { id: 'flac', label: 'FLAC' },
];
const QUALITIES = [
  { id: '320', label: '320 kbps - הגבוה ביותר' },
  { id: '256', label: '256 kbps' },
  { id: '192', label: '192 kbps - מומלץ' },
  { id: '128', label: '128 kbps - חסכוני' },
  { id: '96', label: '96 kbps' },
];
const MODES = [
  { id: 'audio', label: 'שמע בלבד' },
  { id: 'video', label: 'וידאו עם קול (MP4)' },
];
const VIDEO_QUALITIES = [
  { id: '1080', label: '1080p - הכי חד' },
  { id: '720', label: '720p - מומלץ' },
  { id: '480', label: '480p - חסכוני' },
  { id: '360', label: '360p - הכי קטן' },
];
const FORMAT_IDS = new Set(FORMATS.map((f) => f.id));
const QUALITY_IDS = new Set(QUALITIES.map((q) => q.id));
const MODE_IDS = new Set(MODES.map((m) => m.id));
const VIDEO_QUALITY_IDS = new Set(VIDEO_QUALITIES.map((q) => q.id));
const MEDIA_RE = /\.(mp3|m4a|opus|wav|flac|mp4)$/i;
const MIME_BY_EXT = {
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  opus: 'audio/ogg',
  wav: 'audio/wav',
  flac: 'audio/flac',
  mp4: 'video/mp4',
};
const TAG_RE = /^[A-Za-z0-9_-]{6,48}$/;
const ACTIVE_STATUSES = ['queued', 'requested', 'waiting', 'pending', 'in_progress'];
// כמה הורדות מותר שירוצו במקביל בסוכן ה-GitHub. כל אחת היא ריצה נפרדת,
// כך שכמה קישורים שנשלחים יחד יורדים במקביל — ולא אחד אחרי השני.
const MAX_PARALLEL_JOBS = 8;

/* --------------------------------------------------- מטמון קצר בזיכרון */

// הסינון מחליף תשובת מדיה "רגילה" בקליפ דמה, ולכן הדפדפן מוריד את הקובץ
// בחתיכות של כ~120KB. בלי מטמון כל חתיכה עשתה שני סבבי GitHub API לפני
// שהיא מגיעה לקובץ עצמו — כשל שנייה לחתיכה. הכתובת החתומה של GitHub תקפה
// כשעה, ולכן זוכרים אותה (ואת ה-Release) ושולפים אותם מיד.
const memo = new Map();
const MISS = { miss: true };

function memoGet(key) {
  const hit = memo.get(key);
  if (!hit) return null;
  if (hit.expires < Date.now()) {
    memo.delete(key);
    return null;
  }
  return hit.value;
}

function memoSet(key, value, ttlMs) {
  if (memo.size > 200) {
    for (const [k, v] of memo) if (v.expires < Date.now()) memo.delete(k);
    if (memo.size > 400) memo.clear();
  }
  memo.set(key, { value, expires: Date.now() + ttlMs });
}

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

/** האם הבקשה הגיעה מהאתר שלנו (או מפיתוח מקומי). */
export function fromSite(request) {
  const origin = request.headers.get('origin') ?? '';
  const referer = request.headers.get('referer') ?? '';
  let selfOrigin = '';
  try {
    selfOrigin = new URL(request.url).origin;
  } catch {
    selfOrigin = '';
  }
  return (
    (selfOrigin !== '' && (origin === selfOrigin || referer.startsWith(`${selfOrigin}/`))) ||
    origin === `https://${SITE_HOST}` ||
    origin.startsWith('http://localhost:') ||
    origin.startsWith('http://127.0.0.1:') ||
    referer.startsWith(`https://${SITE_HOST}/`)
  );
}

/** מוציא מזהה סרטון (11 תווים) מקישור יוטיוב או ממזהה בודד. */
function videoId(input) {
  const raw = String(input ?? '').trim();
  if (/^[\w-]{11}$/.test(raw)) return raw;
  const patterns = [
    /[?&]v=([\w-]{11})/,
    /youtu\.be\/([\w-]{11})/,
    /\/shorts\/([\w-]{11})/,
    /\/embed\/([\w-]{11})/,
    /\/live\/([\w-]{11})/,
  ];
  for (const pattern of patterns) {
    const found = raw.match(pattern);
    if (found) return found[1];
  }
  return '';
}

function durationText(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
}

/** קריאה ל-GitHub API עם הטוקן השמור ב-Worker. */
function github(env, path, init = {}) {
  return fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      accept: 'application/vnd.github+json',
      'user-agent': 'audio-studio-site',
      authorization: `Bearer ${env.GITHUB_TOKEN ?? ''}`,
      'x-github-api-version': '2022-11-28',
      ...(init.headers ?? {}),
    },
  });
}

function releaseTag(tag) {
  return `aud-${tag}`;
}

/** קריאת ה-Release של הורדה לפי תגית. מחזיר null אם אין כזה. */
async function releaseOf(env, tag) {
  const res = await github(env, `/repos/${REPO}/releases/tags/${encodeURIComponent(releaseTag(tag))}`);
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  if (!data) return null;
  return decorateRelease(data);
}

/** כמו releaseOf, אבל שומר את התוצאה לזמן קצר — לגיש תוכן בלבד. */
async function releaseCached(env, tag) {
  const key = `rel:${tag}`;
  const hit = memoGet(key);
  if (hit) return hit === MISS ? null : hit;
  const rel = await releaseOf(env, tag);
  // גם "אין עדיין Release" נשמר לכמה שניות — ככה כל סבב בדיקה לא עושה
  // קריאת API מיותרת ל-GitHub בזמן שהסוכן עוד עובד.
  memoSet(key, rel || MISS, rel ? 10 * 60 * 1000 : 2500);
  return rel;
}

function decorateRelease(data) {
  let body = {};
  try {
    body = JSON.parse(data.body || '{}');
  } catch {
    body = {};
  }
  if (!body || typeof body !== 'object') body = {};
  return {
    tag: String(data.tag_name || ''),
    name: String(data.name || ''),
    created_at: String(data.created_at || ''),
    body,
    assets: (data.assets || []).map((a) => ({
      id: a.id,
      name: a.name,
      size: Number(a.size) || 0,
    })),
  };
}

/** רשימת הריצות האחרונות של סוכן ההורדה. */
async function runsOf(env) {
  const res = await github(
    env,
    `/repos/${REPO}/actions/workflows/${WORKFLOW}/runs?event=workflow_dispatch&per_page=100`,
  );
  if (!res.ok) return [];
  const data = await res.json().catch(() => null);
  return data?.workflow_runs ?? [];
}

/** הריצה האחרונה של התגית. כשניסיון אוטומטי פותח ריצה חדשה — לוקחים את החדשה. */
function findRun(runs, tag) {
  const wanted = `audio:${tag}`;
  const matches = runs.filter((run) => run.display_title === wanted || run.name === wanted);
  if (!matches.length) return null;
  matches.sort((a, b) => {
    const ta = Date.parse(a.created_at || 0) || 0;
    const tb = Date.parse(b.created_at || 0) || 0;
    if (tb !== ta) return tb - ta;
    return (Number(b.id) || 0) - (Number(a.id) || 0);
  });
  return matches[0];
}

/** רשימת הריצות — עם מטמון קצר מאוד (בדיקות מצב מגיעות כל 2.5 שניות). */
async function runsCached(env) {
  const key = 'runs';
  const hit = memoGet(key);
  if (hit) return hit;
  const runs = await runsOf(env);
  memoSet(key, runs, 1500);
  return runs;
}

/**
 * באיזה שלב הסוכן נמצא כרגע? קורא את שלבי העבודה של הריצה וממפה אותם
 * לאחוז והתקדמות — כדי שהמשתמש יראה מה קורה ולא מסך קפוא.
 */
async function runPhase(env, runId) {
  const key = `phase:${runId}`;
  const hit = memoGet(key);
  if (hit) return hit === MISS ? null : hit;

  const res = await github(env, `/repos/${REPO}/actions/runs/${runId}/jobs?per_page=1`);
  if (!res.ok) {
    memoSet(key, MISS, 1500);
    return null;
  }
  const data = await res.json().catch(() => null);
  const steps = data?.jobs?.[0]?.steps ?? [];
  let current = '';
  for (const step of steps) {
    if (step.status === 'in_progress' || step.status === 'queued') {
      current = String(step.name || '');
      break;
    }
  }
  if (!current) {
    memoSet(key, MISS, 1000);
    return null;
  }

  let phase;
  if (current.includes('פרסום')) {
    phase = { percent: 90, phase: 'publishing', message: 'מעלה את הקובץ ומפרסם אותו — עוד רגע…' };
  } else if (current.includes('העלאת')) {
    phase = { percent: 88, phase: 'uploading', message: 'הסוכן מעלה את הקובץ…' };
  } else if (current.includes('הורדת המדיה')) {
    phase = { percent: 48, phase: 'downloading', message: 'הסוכן מוריד את הקובץ מיוטיוב במהירות גבוהה…' };
  } else if (current.includes('PO Token') || current.includes('WARP') || current.includes('הכנת הסוכן') || current.includes('yt-dlp')) {
    phase = { percent: 22, phase: 'connecting', message: 'הסוכן מתחבר ליוטיוב — מכין חיבור נקי ובטוח…' };
  } else if (current.includes('התקנת כלים') || current.includes('שחזור כלים') || current.includes('משיכת הקוד')) {
    phase = { percent: 10, phase: 'preparing', message: 'הסוכן מתכונן — מכין את כלי ההורדה…' };
  } else {
    phase = { percent: 6, phase: 'preparing', message: 'הסוכן מתחיל לעבוד…' };
  }
  memoSet(key, phase, 1500);
  return phase;
}

/* -------------------------------------------------------- מצב משימה */

async function stateOf(env, tag) {
  if (!TAG_RE.test(tag)) {
    return { ok: false, error: 'מזהה המשימה אינו תקין.' };
  }

  // קודם כל בודקים אם התוצאה כבר פורסמה (Release) — זה המצב הסופי.
  const rel = await releaseCached(env, tag);
  if (rel) {
    if (rel.body.ok === false) {
      return {
        ok: true,
        state: 'error',
        tag,
        error: rel.body.error || 'ההורדה נכשלה בסוכן.',
        detail: rel.body.detail || '',
        message: 'ההורדה נכשלה',
        phase: 'error',
      };
    }
    const media = rel.assets.find((a) => MEDIA_RE.test(a.name));
    const meta = rel.body;
    const name = meta.file || media?.name || '';
    const kind = meta.kind === 'video' || /\.mp4$/i.test(name) ? 'video' : 'audio';
    return {
      ok: true,
      state: 'done',
      tag,
      percent: 100,
      phase: 'done',
      kind,
      title: meta.title || rel.name || '',
      uploader: meta.uploader || '',
      duration: Number(meta.duration) || 0,
      format: meta.format || '',
      quality: meta.quality || '',
      height: Number(meta.height) || 0,
      width: Number(meta.width) || 0,
      filename: name,
      filesize: Number(meta.filesize) || media?.size || 0,
      size_text: humanSize(Number(meta.filesize) || media?.size || 0),
      video_id: meta.video_id || '',
      file: `/audio/file?id=${encodeURIComponent(tag)}`,
      stream: `/audio/stream?id=${encodeURIComponent(tag)}`,
      message: kind === 'video' ? 'הסרטון מוכן — אפשר לצפות בו או להוריד' : 'הקובץ מוכן — אפשר לצפות בו או להוריד',
    };
  }

  // אין Release עדיין — בודקים את הריצה ב-GitHub.
  const runs = await runsCached(env);
  const run = findRun(runs, tag);
  if (!run) {
    return {
      ok: true,
      state: 'queued',
      tag,
      percent: 0,
      phase: 'queued',
      message: 'ההורדה נשלחה לסוכן ה-GitHub…',
    };
  }
  if (run.status !== 'in_progress' && run.status !== 'completed') {
    return {
      ok: true,
      state: 'queued',
      tag,
      run_id: run.id,
      percent: 0,
      phase: 'queued',
      message: 'הסוכן ממתין למכונה פנויה ב-GitHub…',
    };
  }
  if (run.status === 'in_progress') {
    const prog = await runPhase(env, run.id);
    return {
      ok: true,
      state: 'running',
      tag,
      run_id: run.id,
      percent: prog?.percent ?? 0,
      phase: prog?.phase ?? 'downloading',
      message: prog?.message ?? 'הסוכן מוריד את השמע ברשת נקייה…',
    };
  }

  // הריצה הסתיימה
  if (run.conclusion === 'cancelled') {
    return {
      ok: true,
      state: 'cancelled',
      tag,
      run_id: run.id,
      error: 'ההורדה בוטלה.',
      message: 'ההורדה בוטלה',
      phase: 'cancelled',
    };
  }
  if (run.conclusion !== 'success' && run.conclusion !== 'neutral') {
    const detail =
      {
        failure: 'הריצה נכשלה בסוכן.',
        cancelled: 'הריצה בוטלה.',
        timed_out: 'הריצה עברה את מגבלת הזמן.',
        startup_failure: 'הסוכן לא הצליח לעלות.',
      }[run.conclusion] || `הריצה הסתיימה בסטטוס ${run.conclusion}.`;
    return {
      ok: true,
      state: 'error',
      tag,
      run_id: run.id,
      error: detail,
      message: 'ההורדה נכשלה',
      phase: 'error',
    };
  }

  // הריצה הצליחה אבל הפרסום עוד רגע בדרך (מרוץ קצר בין הסיום ל-Release,
  // או מעבר לניסיון אוטומטי חדש שטרם נראה ברשימה).
  const age = Date.now() - Date.parse(run.updated_at || run.created_at || 0);
  if (age < 60000) {
    return {
      ok: true,
      state: 'running',
      tag,
      run_id: run.id,
      percent: 0,
      phase: 'publishing',
      message: 'הסוכן סיים — מפרסם את הקובץ…',
    };
  }
  return {
    ok: true,
    state: 'error',
    tag,
    run_id: run.id,
    error: 'הסוכן סיים אבל הקובץ לא פורסם. נסה שוב.',
    message: 'ההורדה נכשלה',
    phase: 'error',
  };
}

function humanSize(bytes) {
  if (!bytes) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let n = Number(bytes);
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  return `${i === 0 ? n.toFixed(0) : n.toFixed(1)} ${units[i]}`;
}

/* -------------------------------------------------------- יצירת הורדה */

async function createJob(env, request, url) {
  let payload = {};
  const type = request.headers.get('content-type') ?? '';
  if (type.includes('application/json')) {
    payload = await request.json().catch(() => ({}));
  } else {
    payload = Object.fromEntries(url.searchParams);
  }

  const id = videoId(payload.url ?? payload.v ?? '');
  if (!id) return json({ ok: false, error: 'אפשר להזין קישור של יוטיוב בלבד.' }, 400);

  const format = FORMAT_IDS.has(String(payload.format)) ? String(payload.format) : 'mp3';
  const quality = QUALITY_IDS.has(String(payload.quality)) ? String(payload.quality) : '192';
  const mode = MODE_IDS.has(String(payload.mode)) ? String(payload.mode) : 'audio';
  const videoHeight = VIDEO_QUALITY_IDS.has(String(payload.height ?? payload.video_height))
    ? String(payload.height ?? payload.video_height)
    : '720';

  if (!env.GITHUB_TOKEN) {
    return json({ ok: false, error: 'הסוכן בענן לא מוגדר כרגע — חסר טוקן GitHub בשרת.' }, 503);
  }

  // לא להציף את התור: עד MAX_PARALLEL_JOBS הורדות במקביל.
  const runs = await runsOf(env);
  const busy = runs.filter((run) => ACTIVE_STATUSES.includes(run.status)).length;
  if (busy >= MAX_PARALLEL_JOBS) {
    return json(
      {
        ok: false,
        error: 'יש כרגע 8 הורדות שרצות במקביל — נסה שוב בעוד דקה.',
        busy,
        limit: MAX_PARALLEL_JOBS,
      },
      429,
    );
  }

  const tag = `${id}-${Math.random().toString(36).slice(2, 8)}`;
  const dispatched = await github(
    env,
    `/repos/${REPO}/actions/workflows/${WORKFLOW}/dispatches`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ref: 'main',
        inputs: {
          tag,
          url: `https://www.youtube.com/watch?v=${id}`,
          audio_format: format,
          audio_quality: quality,
          mode,
          video_height: videoHeight,
        },
      }),
    },
  );
  if (!dispatched.ok) {
    const text = await dispatched.text().catch(() => '');
    return json(
      {
        ok: false,
        error: 'לא הצלחתי לשלוח את ההורדה לסוכן ה-GitHub.',
        detail: `GitHub ${dispatched.status} ${text.slice(0, 160)}`,
      },
      502,
    );
  }

  return json({
    ok: true,
    job: {
      id: tag,
      tag,
      url: `https://www.youtube.com/watch?v=${id}`,
      video_id: id,
      format,
      quality,
      kind: mode,
      height: mode === 'video' ? Number(videoHeight) : 0,
      state: 'queued',
      percent: 0,
      mode: 'github',
      created_at: Date.now() / 1000,
      message: 'ההורדה נשלחה לסוכן ה-GitHub…',
    },
  });
}

/* ------------------------------------------------------------ ביטול */

async function cancelJob(env, tag) {
  if (!TAG_RE.test(tag)) return json({ ok: false, error: 'מזהה לא תקין' }, 400);
  // הריצה נוצרת שנייה או שתיים אחרי השליחה — מנסים כמה פעמים למצוא אותה.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const runs = await runsOf(env);
    const run = findRun(runs, tag);
    if (run && ACTIVE_STATUSES.includes(run.status)) {
      await github(env, `/repos/${REPO}/actions/runs/${run.id}/cancel`, { method: 'POST' }).catch(
        () => null,
      );
      return json({ ok: true });
    }
    if (run) break;
    await new Promise((resolve) => setTimeout(resolve, 900));
  }
  return json({ ok: true });
}

/* -------------------------------------------------------- פרטי הסרטון */

async function infoFor(id, origin) {
  let title = '';
  let uploader = '';
  let duration = 0;
  let views = 0;
  let reason = '';
  let client = 'youtubei';

  // InnerTube (אותו מסלול שהאתר המקומי השתמש בו): מחזיר גם אורך וצפיות,
  // גם כשהפורמטים עצמם חסומים על ידי יוטיוב.
  try {
    const res = await fetch(
      `https://www.youtube.com/youtubei/v1/player?key=${INNERTUBE_KEY}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': UA,
          'accept-language': 'he-IL,he;q=0.9',
        },
        body: JSON.stringify({
          context: {
            client: { clientName: 'WEB', clientVersion: '2.20251201.00.00', hl: 'he', gl: 'IL' },
          },
          videoId: id,
        }),
        signal: AbortSignal.timeout(7000),
      },
    );
    if (res.ok) {
      const data = await res.json().catch(() => null);
      const details = data?.videoDetails;
      if (details) {
        title = String(details.title ?? '');
        uploader = String(details.author ?? '');
        duration = Number(details.lengthSeconds) || 0;
        views = Number(details.viewCount) || 0;
      } else if (data?.playabilityStatus?.reason) {
        reason = String(data.playabilityStatus.reason);
      }
    }
  } catch {
    // ננסה את oEmbed
  }

  if (!title) {
    try {
      const res = await fetch(
        `https://www.youtube.com/oembed?url=${encodeURIComponent(
          `https://www.youtube.com/watch?v=${id}`,
        )}&format=json`,
        { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(6000) },
      );
      if (res.ok) {
        const data = await res.json();
        title = String(data.title ?? '');
        uploader = String(data.author_name ?? '');
        client = 'oembed';
      }
    } catch {
      // ריק — נחזיר שגיאה מסודרת למטה
    }
  }

  if (!title) {
    return {
      ok: false,
      error: reason ? `יוטיוב לא מסרה את פרטי הסרטון: ${reason}` : 'לא הצלחתי לקרוא את פרטי הסרטון.',
    };
  }

  return {
    ok: true,
    info: {
      video_id: id,
      title,
      uploader,
      duration,
      duration_text: durationText(duration),
      view_count: views,
      thumbnail: `${origin}/audio/thumb?v=${id}`,
      webpage_url: `https://www.youtube.com/watch?v=${id}`,
      is_playlist: false,
      entries: 0,
      client_used: client,
    },
  };
}

/* ---------------------------------------------------------- תמונה ממוזערת */

const THUMBS = [
  { name: 'maxresdefault', floor: 5000 },
  { name: 'sddefault', floor: 5000 },
  { name: 'hqdefault', floor: 1500 },
  { name: 'mqdefault', floor: 800 },
];

async function thumbnail(id) {
  for (const size of THUMBS) {
    try {
      const answer = await fetch(`https://i.ytimg.com/vi/${id}/${size.name}.jpg`, {
        cf: { cacheEverything: true, cacheTtl: 21600 },
      });
      if (!answer.ok) continue;
      const bytes = await answer.arrayBuffer();
      if (bytes.byteLength < size.floor) continue;
      return new Response(bytes, {
        headers: {
          'content-type': 'image/jpeg',
          'content-length': String(bytes.byteLength),
          'cache-control': 'public, max-age=21600',
          ...CORS,
        },
      });
    } catch {
      // מידה חסרה או חסומה — מנסים את הקטנה הבאה
    }
  }
  return null;
}

/* ------------------------------------------------------ הגשת הקובץ */

async function mediaResponse(env, request, url, inline) {
  const tag = String(url.searchParams.get('id') ?? '');
  if (!TAG_RE.test(tag)) return json({ ok: false, error: 'מזהה לא תקין' }, 400);

  const rel = await releaseCached(env, tag);
  if (!rel) return json({ ok: false, error: 'הקובץ עוד לא מוכן' }, 404);
  const asset = rel.assets.find((a) => MEDIA_RE.test(a.name));
  if (!asset) return json({ ok: false, error: 'אין קובץ בהורדה הזו' }, 404);

  const range = request.headers.get('range');
  const method = request.method === 'HEAD' ? 'HEAD' : 'GET';
  const locKey = `loc:${asset.id}`;

  // GitHub מחזיר Redirect חתום להורדת הנכס. הכתובת תקפה כשעה, ולכן שומרים
  // אותה ופונים ישר אליה — בקשה אחת במקום שלוש לכל חתיכה.
  let upstream = null;
  const known = memoGet(locKey);
  if (known) {
    try {
      upstream = await fetch(known, {
        method,
        headers: range ? { range } : {},
        redirect: 'follow',
      });
    } catch {
      upstream = null;
    }
    if (!upstream || (upstream.status !== 200 && upstream.status !== 206 && upstream.status !== 416)) {
      memo.delete(locKey);
      upstream = null;
    }
  }

  if (!upstream) {
    const first = await fetch(`https://api.github.com/repos/${REPO}/releases/assets/${asset.id}`, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        authorization: `Bearer ${env.GITHUB_TOKEN ?? ''}`,
        accept: 'application/octet-stream',
        'user-agent': 'audio-studio-site',
        ...(range ? { range } : {}),
      },
    });

    if (first.status >= 300 && first.status < 400) {
      const location = first.headers.get('location');
      if (location) {
        memoSet(locKey, location, 10 * 60 * 1000);
        upstream = await fetch(location, {
          method,
          headers: range ? { range } : {},
          redirect: 'follow',
        });
      }
    }
    if (!upstream && first.ok) upstream = first;
  }

  if (!upstream || (upstream.status !== 200 && upstream.status !== 206)) {
    return json(
      {
        ok: false,
        error: 'הקובץ לא זמין כרגע',
        detail: `GitHub ${upstream?.status ?? first.status}`,
      },
      502,
    );
  }

  const meta = rel.body ?? {};
  const suffix = (/\.([A-Za-z0-9]+)$/.exec(asset.name) ?? ['', 'mp3'])[1].toLowerCase();
  let name = String(url.searchParams.get('name') || meta.file || asset.name)
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!name) name = asset.name;
  if (!name.toLowerCase().endsWith(`.${suffix}`)) name = `${name}.${suffix}`;

  const type = inline ? MIME_BY_EXT[suffix] || 'application/octet-stream' : 'application/octet-stream';
  const headers = new Headers({
    'content-type': type,
    'accept-ranges': 'bytes',
    'content-disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(name)}`,
    'cache-control': 'no-store',
    ...CORS,
  });
  const length = upstream.headers.get('content-length');
  if (length) headers.set('content-length', length);
  const contentRange = upstream.headers.get('content-range');
  if (contentRange) headers.set('content-range', contentRange);

  return new Response(method === 'HEAD' ? null : upstream.body, {
    status: upstream.status,
    headers,
  });
}

/* ----------------------------------------------------------- ספרייה */

async function library(env) {
  const res = await github(env, `/repos/${REPO}/releases?per_page=60`);
  if (!res.ok) return json({ ok: false, error: 'לא הצלחתי לקרוא את הספרייה' }, 502);
  const list = await res.json().catch(() => []);
  const items = [];
  for (const raw of Array.isArray(list) ? list : []) {
    if (!String(raw.tag_name ?? '').startsWith('aud-')) continue;
    const rel = decorateRelease(raw);
    if (!rel.body || rel.body.ok !== true) continue;
    const media = rel.assets.find((a) => MEDIA_RE.test(a.name));
    if (!media) continue;
    const tag = rel.tag.replace(/^aud-/, '');
    const kind = rel.body.kind === 'video' || /\.mp4$/i.test(media.name) ? 'video' : 'audio';
    items.push({
      tag,
      kind,
      height: Number(rel.body.height) || 0,
      title: rel.body.title || rel.name || media.name,
      uploader: rel.body.uploader || '',
      duration: Number(rel.body.duration) || 0,
      format: rel.body.format || '',
      quality: rel.body.quality || '',
      file: media.name,
      size: media.size,
      modified: Math.floor(Date.parse(rel.created_at || '') / 1000) || 0,
      video_id: rel.body.video_id || '',
      url: `/audio/file?id=${encodeURIComponent(tag)}`,
      stream: `/audio/stream?id=${encodeURIComponent(tag)}`,
    });
  }
  return json({ ok: true, items });
}

/* ----------------------------------------------------------- אבחון */

const PROBE_HOSTS = [
  { host: 'www.youtube.com', purpose: 'אתר יוטיוב — שליפת פרטי הסרטון (oEmbed / InnerTube)' },
  { host: 'youtubei.googleapis.com', purpose: 'מודעה פנימית של יוטיוב (InnerTube)' },
  { host: 'i.ytimg.com', purpose: 'שרת התמונות — משמש לתצוגה המקדימה' },
  { host: 'api.github.com', purpose: 'GitHub API — שליחת ההורדה וקריאת המצב' },
  { host: 'github.com', purpose: 'אחסון התוצאות של GitHub Actions (Releases)' },
  { host: 'cloudflare.com', purpose: 'בדיקת חיבור כללית' },
];

async function timed(fn, ms = 6000) {
  const started = Date.now();
  try {
    const res = await fn();
    return { ok: Boolean(res && (res.ok || res.status < 500)), status: res?.status ?? 0, ms: Date.now() - started };
  } catch (err) {
    return { ok: false, status: 0, ms: Date.now() - started, error: String(err?.message ?? err).slice(0, 120) };
  }
}

async function diagnostics(env) {
  const checks = await Promise.all([
    timed(() =>
      fetch('https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=jNQXAC9IVRw&format=json', {
        headers: { 'user-agent': UA },
        signal: AbortSignal.timeout(6000),
      }),
    ),
    timed(() =>
      fetch(`https://youtubei.googleapis.com/youtubei/v1/player?key=${INNERTUBE_KEY}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': UA },
        body: JSON.stringify({
          context: { client: { clientName: 'WEB', clientVersion: '2.20251201.00.00' } },
          videoId: 'jNQXAC9IVRw',
        }),
        signal: AbortSignal.timeout(6000),
      }),
    ),
    timed(() => fetch('https://i.ytimg.com/vi/jNQXAC9IVRw/hqdefault.jpg', { signal: AbortSignal.timeout(6000) })),
    timed(() => github(env, `/repos/${REPO}`)),
    timed(() => fetch('https://github.com', { method: 'HEAD', signal: AbortSignal.timeout(6000) })),
    timed(() => fetch('https://www.cloudflare.com/cdn-cgi/trace', { signal: AbortSignal.timeout(6000) })),
  ]);

  const hosts = PROBE_HOSTS.map((item, i) => ({
    host: item.host,
    purpose: item.purpose,
    status: checks[i].ok ? 'ok' : 'blocked',
    http: checks[i].status,
    ms: checks[i].ms,
    error: checks[i].error || '',
  }));
  const blocked = hosts.filter((h) => h.status !== 'ok');

  return json({
    ok: true,
    hosts,
    filter_detected: false,
    filter_name: null,
    can_download_locally: true,
    summary_he: blocked.length
      ? `מהשרת בענן יש בעיה ב-${blocked.length} מארחים: ${blocked.map((b) => b.host).join(', ')}`
      : 'כל המארחים הנדרשים זמינים מהשרת בענן. ההורדות עצמן מתבצעות במכונה של GitHub.',
    advice_he: blocked.length
      ? ['אם רק מארח אחד חסום — ייתכן שההורדה עדיין תעבוד. נסה הורדה קצרה כדי לבדוק.']
      : ['האתר עצמו פונה רק לדומיין של השרת הזה, ולכן גם ברשת מסוננת הוא נטען כראוי.'],
    ffmpeg: true,
    remote: {
      enabled: true,
      url: REPO,
      online: Boolean(env.GITHUB_TOKEN),
      detail: env.GITHUB_TOKEN ? 'הסוכן מחובר' : 'חסר טוקן GitHub בשרת',
    },
    agent: {
      repo: REPO,
      workflow: WORKFLOW,
      ready: Boolean(env.GITHUB_TOKEN),
    },
  });
}

/* -------------------------------------------------------- חיפוש ביוטיוב */

const VIDEO_ID_RE = /^[\w-]{11}$/;

function cleanText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

/** טקסט מתוך אובייקט InnerTube: simpleText / runs / content. */
function textOf(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (typeof node.simpleText === 'string') return node.simpleText;
  if (Array.isArray(node.runs)) return node.runs.map((r) => String(r?.text ?? '')).join('');
  if (typeof node.content === 'string') return node.content;
  return '';
}

function parseViewCount(text) {
  const raw = cleanText(text).replace(/,/g, '');
  const m = raw.match(/(\d+(?:\.\d+)?)\s*(אלף|אלפים|מיליון|מיליארד|K|M|B)?/i);
  if (!m) return 0;
  let n = Number(m[1]);
  const suffix = String(m[2] ?? '').toUpperCase();
  if (suffix === 'K' || suffix === 'אלף' || suffix === 'אלפים') n *= 1e3;
  else if (suffix === 'M' || suffix === 'מיליון') n *= 1e6;
  else if (suffix === 'B' || suffix === 'מיליארד') n *= 1e9;
  return Math.round(n);
}

function parseDuration(text) {
  const raw = cleanText(text);
  if (!/^\d+(?::\d+){1,2}$/.test(raw)) return 0;
  return raw.split(':').reduce((acc, part) => acc * 60 + Number(part), 0);
}

/** תוצאת חיפוש קלאסית (videoRenderer). */
function videoFromRenderer(vr) {
  const id = String(vr?.videoId ?? '');
  if (!VIDEO_ID_RE.test(id)) return null;
  const ownerText = textOf(vr?.ownerText) || textOf(vr?.longBylineText) || textOf(vr?.shortBylineText);
  const ownerRuns = vr?.ownerText?.runs || vr?.longBylineText?.runs || [];
  const channelId = ownerRuns?.[0]?.navigationEndpoint?.browseEndpoint?.browseId || '';
  const badges = [];
  for (const badge of vr?.ownerBadges || []) {
    const meta = badge?.metadataBadgeRenderer || {};
    const label = cleanText(meta.tooltip || meta.label || meta.style || '');
    if (label) badges.push(label);
  }
  const viewsText = cleanText(textOf(vr?.viewCountText) || textOf(vr?.shortViewCountText));
  // האורך יכול להיות ב-lengthText או בתווית שעל התמונה (thumbnailOverlayTimeStatusRenderer)
  const overlayTime = (vr?.thumbnailOverlays || [])
    .map((o) => textOf(o?.thumbnailOverlayTimeStatusRenderer?.text))
    .map(cleanText)
    .find((t) => /^\d+(?::\d+){1,2}$/.test(t) && !/^0?:?0?$/.test(t));
  const lengthText = cleanText(textOf(vr?.lengthText)) || overlayTime || '';
  const live = /LIVE|בשידור|שידור חי/i.test(JSON.stringify(vr?.badges || vr?.thumbnailOverlays || []));
  return {
    video_id: id,
    title: cleanText(textOf(vr?.title)),
    channel: cleanText(ownerText),
    channel_id: channelId,
    views: parseViewCount(viewsText),
    views_text: viewsText,
    duration: parseDuration(lengthText),
    duration_text: lengthText,
    published: cleanText(textOf(vr?.publishedTimeText)),
    live,
    badges: badges.slice(0, 3).join(', '),
    verified: /VERIFIED|CHECK/i.test(JSON.stringify(vr?.ownerBadges || [])),
  };
}

/** איסוף כל מחרוזות הטקסט בעץ (לתבנית lockupViewModel החדשה של יוטיוב). */
function allTexts(node, out = [], depth = 0) {
  if (!node || typeof node !== 'object' || depth > 14 || out.length > 90) return out;
  if (typeof node.content === 'string' && node.content.trim()) out.push(node.content);
  else if (typeof node.simpleText === 'string' && node.simpleText.trim()) out.push(node.simpleText);
  else if (Array.isArray(node.runs)) {
    const joined = node.runs.map((r) => String(r?.text ?? '')).join('').trim();
    if (joined) out.push(joined);
  }
  if (Array.isArray(node)) {
    for (const item of node) allTexts(item, out, depth + 1);
  } else {
    for (const key of Object.keys(node)) {
      const value = node[key];
      if (value && typeof value === 'object') allTexts(value, out, depth + 1);
    }
  }
  return out;
}

/** תוצאת חיפוש מתבנית lockupViewModel (הממשק החדש של יוטיוב). */
function videoFromLockup(lv) {
  const id = String(lv?.contentId ?? '');
  if (!VIDEO_ID_RE.test(id)) return null;
  if (/PLAYLIST/i.test(String(lv?.contentType ?? ''))) return null;
  const meta = lv?.metadata?.lockupMetadataViewModel?.metadata ?? lv?.metadata ?? {};
  const titleNode = lv?.metadata?.lockupMetadataViewModel?.title ?? lv?.metadata?.title;
  const texts = allTexts(meta).map(cleanText).filter(Boolean);
  const pictureTexts = allTexts(lv?.contentImage?.thumbnailViewModel?.overlays ?? lv?.contentImage ?? {})
    .map(cleanText)
    .filter(Boolean);
  const title = cleanText(textOf(titleNode));
  const viewsText = texts.find((t) => /צפיות|צפייה|views|watched/i.test(t)) || '';
  const published = texts.find((t) => /לפני|ago|Premiered|Uploade|שידור/i.test(t)) || '';
  const durationText = pictureTexts.find((t) => /^\d+(?::\d+){1,2}$/.test(t)) || '';
  const channel =
    texts.find(
      (t) =>
        t !== viewsText &&
        t !== published &&
        t !== title &&
        !/^\d+(?::\d+){1,2}$/.test(t) &&
        t.length < 80,
    ) || '';
  const allBadgeText = [...pictureTexts, ...texts].join(' ');
  const badges = [...pictureTexts, ...texts]
    .filter((t) => /מאומת|verified|official|אמנותי|art track/i.test(t))
    .slice(0, 3)
    .join(', ');
  return {
    video_id: id,
    title,
    channel,
    channel_id: '',
    views: parseViewCount(viewsText),
    views_text: viewsText,
    duration: parseDuration(durationText),
    duration_text: durationText,
    published,
    live: pictureTexts.some((t) => /LIVE|בשידור/i.test(t)),
    badges,
    verified: /מאומת|verified/i.test(allBadgeText),
  };
}

/** סורק את עץ התשובה ואוסף תוצאות וידאו לפי הסדר שבו הן מופיעות. */
function extractVideos(data, limit) {
  const items = [];
  const seen = new Set();
  const add = (video) => {
    if (!video || !video.title || !VIDEO_ID_RE.test(video.video_id)) return;
    if (seen.has(video.video_id)) return;
    seen.add(video.video_id);
    items.push({ ...video, url: `https://www.youtube.com/watch?v=${video.video_id}` });
  };
  const visit = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 40 || items.length >= limit) return;
    if (Array.isArray(node)) {
      for (const entry of node) {
        visit(entry, depth + 1);
        if (items.length >= limit) return;
      }
      return;
    }
    if (node.videoRenderer) {
      add(videoFromRenderer(node.videoRenderer));
      return;
    }
    if (node.lockupViewModel) {
      add(videoFromLockup(node.lockupViewModel));
      return;
    }
    for (const key of Object.keys(node)) {
      const value = node[key];
      if (value && typeof value === 'object') visit(value, depth + 1);
      if (items.length >= limit) return;
    }
  };
  visit(data, 0);
  return items;
}

async function innertubeSearch(query, sort) {
  const body = {
    context: {
      client: { clientName: 'WEB', clientVersion: '2.20251201.00.00', hl: 'he', gl: 'IL' },
    },
    query,
  };
  // מסנן של יוטיוב: מיון לפי מספר צפיות (וידאו)
  if (sort === 'views') body.params = 'CAMSAhAB';
  const res = await fetch(`https://www.youtube.com/youtubei/v1/search?key=${INNERTUBE_KEY}&prettyPrint=false`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'user-agent': UA,
      'accept-language': 'he-IL,he;q=0.9',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(9000),
  });
  if (!res.ok) return [];
  if (!(res.headers.get('content-type') ?? '').includes('json')) return [];
  const data = await res.json().catch(() => null);
  return data ? extractVideos(data, 30) : [];
}

/** חילוץ JSON מתוך דף התוצאות של יוטיוב (גיבוי אם InnerTube לא מחזיר כלום). */
function jsonAfter(html, marker) {
  const start = html.indexOf(marker);
  if (start < 0) return null;
  const from = html.indexOf('{', start);
  if (from < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = from; i < html.length; i += 1) {
    const ch = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(from, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

async function htmlSearch(query, sort) {
  // sp=CAMSAhAB הוא המסנן של יוטיוב "מיין לפי מספר צפיות" (אותו פרמטר של InnerTube)
  const sp = sort === 'views' ? '&sp=CAMSAhAB' : '';
  const res = await fetch(
    `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}${sp}&hl=he&gl=IL`,
    {
      headers: { 'user-agent': UA, 'accept-language': 'he-IL,he;q=0.9' },
      signal: AbortSignal.timeout(9000),
    },
  );
  if (!res.ok) return [];
  const html = await res.text();
  const data = jsonAfter(html, 'ytInitialData');
  return data ? extractVideos(data, 30) : [];
}

/** הראשון מבין החיפושים המקבילים שמחזיר תוצאות — לא ממתינים לשרת האיטי. */
function firstResults(promises) {
  return new Promise((resolve) => {
    let pending = promises.length;
    let done = false;
    if (!pending) {
      resolve([]);
      return;
    }
    for (const promise of promises) {
      Promise.resolve(promise)
        .then((items) => {
          if (done) return;
          if (Array.isArray(items) && items.length) {
            done = true;
            resolve(items);
            return;
          }
          pending -= 1;
          if (pending === 0) resolve([]);
        })
        .catch(() => {
          if (done) return;
          pending -= 1;
          if (pending === 0) resolve([]);
        });
    }
  });
}

async function searchYouTube(query, limit, sort) {
  const clean = cleanText(query).slice(0, 200);
  const cacheKey = `search:${sort}:${clean}`;
  const cached = memoGet(cacheKey);
  if (cached && Array.isArray(cached.items)) {
    return { ...cached, count: Math.min(limit, cached.items.length), items: cached.items.slice(0, limit) };
  }
  // שני המסלולים במקביל: דף התוצאות הרגיל עונה בשנייה, ו-InnerTube משמש גיבוי
  // (הוא לבדו היה ממתין עד 9 שניות ואז נכשל). הראשון שמחזיר תוצאות מנצח.
  let items = await firstResults([
    htmlSearch(clean, sort).catch(() => []),
    innertubeSearch(clean, sort).catch(() => []),
  ]);
  if (sort === 'views') items.sort((a, b) => (b.views || 0) - (a.views || 0));
  if (!items.length) {
    return { ok: false, error: 'לא נמצאו תוצאות ביוטיוב לחיפוש הזה.', query: clean, count: 0, items: [] };
  }
  memoSet(cacheKey, { ok: true, query: clean, items }, 5 * 60 * 1000);
  items = items.slice(0, limit);
  return { ok: true, query: clean, count: items.length, items };
}

/* -------------------------------------------------------- ניתוב ראשי */

export async function handleAudio(request, env, url) {
  try {
    if (url.pathname === '/audio/config') {
      return json({
        ok: true,
        formats: FORMATS,
        qualities: QUALITIES,
        modes: MODES,
        video_qualities: VIDEO_QUALITIES,
        ffmpeg: true,
        server_mode: true,
        settings: { default_format: 'mp3', default_quality: '192', default_mode: 'audio', default_video_height: '720' },
        gh: { enabled: true, repo: REPO, workflow: WORKFLOW, ready: Boolean(env.GITHUB_TOKEN) },
        can_download_locally: true,
        filter_detected: false,
      });
    }

    if (url.pathname === '/audio/thumb') {
      const id = videoId(url.searchParams.get('v') ?? url.searchParams.get('url') ?? '');
      if (!id) return json({ ok: false, error: 'לא זוהה קישור ליוטיוב' }, 400);
      const picture = await thumbnail(id);
      if (!picture) return json({ ok: false, error: 'לא נמצאה תמונה לסרטון' }, 404);
      return picture;
    }

    if (url.pathname === '/audio/info') {
      const id = videoId(url.searchParams.get('v') ?? url.searchParams.get('url') ?? '');
      if (!id) return json({ ok: false, error: 'לא זוהה קישור ליוטיוב' }, 400);
      return json(await infoFor(id, url.origin));
    }

    if (url.pathname === '/audio/file') return mediaResponse(env, request, url, false);
    if (url.pathname === '/audio/stream') return mediaResponse(env, request, url, true);

    if (url.pathname === '/audio/library') {
      if (!fromSite(request)) return json({ ok: false, error: 'גישה נדחתה' }, 403);
      return library(env);
    }

    if (!fromSite(request)) return json({ ok: false, error: 'גישה נדחתה' }, 403);

    if (url.pathname === '/audio/search') {
      const query = String(url.searchParams.get('q') ?? url.searchParams.get('query') ?? '').trim();
      if (!query) return json({ ok: false, error: 'חסרה שאילתת חיפוש' }, 400);
      const limit = Math.min(30, Math.max(1, Number(url.searchParams.get('limit')) || 20));
      const sort = url.searchParams.get('sort') === 'views' ? 'views' : 'relevance';
      const result = await searchYouTube(query, limit, sort);
      return json(result, result.ok ? 200 : 400);
    }

    if (url.pathname === '/audio/jobs' && request.method === 'POST') {
      return createJob(env, request, url);
    }

    if (url.pathname === '/audio/job') {
      const tag = String(url.searchParams.get('id') ?? url.searchParams.get('tag') ?? '');
      return json(await stateOf(env, tag));
    }

    if (url.pathname === '/audio/jobs' && request.method === 'GET') {
      const tag = String(url.searchParams.get('id') ?? url.searchParams.get('tag') ?? '');
      if (tag) return json(await stateOf(env, tag));
      return json({ ok: false, error: 'חסר מזהה משימה' }, 400);
    }

    if (url.pathname === '/audio/cancel') {
      const tag = String(url.searchParams.get('id') ?? url.searchParams.get('tag') ?? '');
      return cancelJob(env, tag);
    }

    if (url.pathname === '/audio/diagnostics') {
      return diagnostics(env);
    }

    return json({ ok: false, error: 'not found' }, 404);
  } catch (err) {
    return json(
      { ok: false, error: 'שגיאה בשרת הממסר', detail: String(err?.message ?? err).slice(0, 200) },
      500,
    );
  }
}
