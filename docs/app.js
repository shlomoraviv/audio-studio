/* ==========================================================================
   מרכז המדיה — לוגיקת הממשק (גרסת האתר החי)
   האתר סטטי; כל בקשה הולכת אל Worker הממסר, שבתורו מפעיל את סוכן ההורדה
   ב-GitHub Actions ומגיש חזרה את הקובץ.
   ========================================================================== */
"use strict";

/* Worker הממסר: הדומיין היחיד שהאתר פונה אליו. */
const WORKER = "https://audio-studio.master-bot.workers.dev";

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const JOBS_KEY = "audio-studio-jobs-v1";
const PREFS_KEY = "audio-studio-prefs-v1";
const LAST_URL_KEY = "audio-studio-last-url-v1";

const state = {
  config: null,
  info: null,
  formats: "mp3",
  quality: "192",
  mode: "audio",
  videoHeight: "720",
  jobs: new Map(),
  timers: new Map(),
  analyzedUrl: "",
  diagnostics: null,
  library: [],
  libQuery: "",
};

/* ---------------------------------------------------------------- עזר */

function humanSize(bytes) {
  if (!bytes) return "—";
  const units = ["B", "KB", "MB", "GB"];
  let n = Number(bytes), i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return (i === 0 ? n.toFixed(0) : n.toFixed(1)) + " " + units[i];
}

function humanTime(sec) {
  if (!sec && sec !== 0) return "";
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
           : `${m}:${String(s).padStart(2, "0")}`;
}

function escapeHtml(str) {
  return String(str ?? "").replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** מהירות (בייט/שנייה) וזמן משוער שנותר — לפי מה שכבר ירד מהקובץ. */
function progressStats(got, total, startedAt) {
  const sec = (Date.now() - startedAt) / 1000;
  const speed = sec > 0.2 && got ? got / sec : 0;
  const eta = speed > 0 && total && total > got ? (total - got) / speed : 0;
  return { speed, eta };
}

// לכל שלב של הסוכן בענן (לפי האחוז שמדווח): כמה שניות נשארות מתחילת השלב.
// משמש להערכת "זמן משוער שנותר" למשימות שעוד רצות בתור.
const PHASE_ETA = [
  { at: 18, seconds: 40 }, // הכנה: yt-dlp, ffmpeg
  { at: 34, seconds: 34 }, // PO Token + WARP
  { at: 62, seconds: 16 }, // הורדת המדיה מיוטיוב (+ תוספת לפי אורך)
  { at: 88, seconds: 8 },  // העלאה
  { at: 95, seconds: 5 },  // פרסום
];

function agentEta(job) {
  const created = Number(job.created_at) || 0;
  if (!created) return null;
  const elapsed = Math.max(0, Date.now() / 1000 - created);
  if (job.state !== "running") return { elapsed, remaining: 0, speed: 0 };
  const pct = Math.round(Number(job.percent) || 0);
  if (pct <= 0) return { elapsed, remaining: 0, speed: 0 };
  let phase = PHASE_ETA[0];
  for (const candidate of PHASE_ETA) {
    if (pct >= candidate.at) phase = candidate;
  }
  // בשלב ההורדה — תוספת זמן לפי אורך המדיה (וידאו ארוך יורד זמן רב יותר)
  let total = phase.seconds;
  if (phase.at === 62) {
    const minutes = (Number(job.duration) || 0) / 60;
    total += Math.min(150, minutes * (isVideoJob(job) ? 2.5 : 0.6));
  }
  const inPhase = Math.max(0, Date.now() / 1000 - (Number(job._phaseAt) ? job._phaseAt / 1000 : created));
  const remaining = Math.max(1.5, total - inPhase);
  // קצב ההתקדמות הממוצע מתחילת המשימה, באחוזים לשנייה
  const speed = elapsed > 2 ? pct / elapsed : 0;
  return { elapsed, remaining, speed };
}

function etaLine(job) {
  const info = agentEta(job);
  if (!info) return "";
  const parts = [`עבר ${humanTime(Math.round(info.elapsed))}`];
  if (info.remaining > 0.5) parts.push(`נותרו ~${humanTime(Math.round(info.remaining))}`);
  if (info.speed > 0.05) parts.push(`מהירות ${info.speed.toFixed(1)}%/שנייה`);
  return parts.join(" · ");
}

function toast(message, kind = "ok", ms = 4200) {
  const box = $("#toasts");
  if (!box) return;
  // לא משאירים ערימה אינסופית של התראות
  while (box.children.length >= 4) box.firstElementChild.remove();
  const el = document.createElement("div");
  el.className = "toast " + kind;
  el.setAttribute("role", kind === "err" ? "alert" : "status");
  el.innerHTML = `<span>${kind === "ok" ? "✅" : kind === "err" ? "⚠️" : "ℹ️"}</span><span>${escapeHtml(message)}</span>`;
  const hide = () => {
    el.style.opacity = "0";
    el.style.transform = "translateX(-24px)";
    setTimeout(() => el.remove(), 300);
  };
  el.addEventListener("click", hide);
  box.appendChild(el);
  setTimeout(hide, ms);
}

async function api(path, options = {}) {
  // Content-Type רק כשיש גוף: כך בקשות GET לא גוררות Preflight מיותר.
  const init = { ...options };
  if (options.body && !init.headers) init.headers = { "Content-Type": "application/json" };
  const res = await fetch(WORKER + path, init);
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { error: text }; }
  if (!res.ok && !data.error) data.error = `שגיאה ${res.status}`;
  return data;
}

/** מוציא מזהה סרטון (11 תווים) מקישור יוטיוב או ממזהה בודד. */
function extractVideoId(input) {
  const raw = String(input ?? "").trim();
  if (!raw) return "";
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
  return "";
}

/* ------------------------------------- הורדת קובץ בחתיכות (עקיפות הסינון) */

// הסינון (נתפרי/אתרוג) מחליף תשובת מדיה מעל ~125KB בקליפ דמה
// ("אנחנו מגנים עליך!") באורך 5 שניות. בקשת טווח קטנה (120KB) עוברת
// ללא התערבות, ולכן מורידים את הקובץ בחתיכות קטנות במקביל ומחברים אותן
// ל-Blob מקומי — ממנו גם הנגן וגם ההורדה עובדים תמיד.
const MEDIA_CHUNK = 120000;
const MEDIA_PARALLEL = 8;
const CHUNK_TRIES = 3;

async function fetchChunk(url, start, end) {
  let lastError = null;
  for (let attempt = 1; attempt <= CHUNK_TRIES; attempt++) {
    try {
      const res = await fetch(url, { headers: { Range: `bytes=${start}-${end}` } });
      if (res.status !== 206) {
        lastError = new Error("הסינון החליף חלק מהקובץ — נסה שוב");
        try { if (res.body) await res.body.cancel(); } catch { /* ignore */ }
      } else {
        const buf = await res.arrayBuffer();
        if (buf.byteLength === end - start + 1) return buf;
        lastError = new Error("הקובץ התקבל חלקי — נסה שוב");
      }
    } catch (err) {
      lastError = new Error("אין חיבור לשרת — נסה שוב");
    }
    if (attempt < CHUNK_TRIES) await sleep(300 * attempt);
  }
  throw lastError || new Error("לא הצלחתי להוריד את הקובץ");
}

async function fetchMediaBlob(url, onProgress) {
  let total = 0;
  let type = "";
  try {
    const probe = await fetch(url, { headers: { Range: "bytes=0-0" } });
    const cr = probe.headers.get("content-range") || "";
    const m = /\/(\d+)\s*$/.exec(cr);
    if (probe.status === 206 && m) total = Number(m[1]);
    type = probe.headers.get("content-type") || "";
    try { if (probe.body) await probe.body.cancel(); } catch { /* ignore */ }
  } catch { /* נופלים לניסיון ישיר */ }

  if (!total) {
    const res = await fetch(url);
    if (!res.ok) throw new Error("שגיאה " + res.status);
    return new Blob([await res.arrayBuffer()], { type: type || "application/octet-stream" });
  }

  const count = Math.ceil(total / MEDIA_CHUNK);
  const parts = new Array(count);
  let next = 0;
  let received = 0;
  let failure = null;

  async function worker() {
    while (!failure && next < count) {
      const i = next++;
      const start = i * MEDIA_CHUNK;
      const end = Math.min(start + MEDIA_CHUNK, total) - 1;
      try {
        const buf = await fetchChunk(url, start, end);
        parts[i] = new Blob([buf]);
        received += buf.byteLength;
        if (onProgress) onProgress(received, total);
      } catch (err) {
        failure = err;
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(MEDIA_PARALLEL, count) }, worker));
  if (failure) throw failure;
  return new Blob(parts, { type: type || "application/octet-stream" });
}

/* ------------------------------------------------------- העדפות מקומיות */

function applyStoredPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem(PREFS_KEY) || "{}");
    if (p && typeof p === "object") {
      if (p.format) state.formats = String(p.format);
      if (p.quality) state.quality = String(p.quality);
      if (p.mode) state.mode = String(p.mode);
      if (p.videoHeight) state.videoHeight = String(p.videoHeight);
    }
  } catch { /* localStorage לא זמין — נשארים בברירת מחדל */ }
}

function saveStoredPrefs() {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({
      format: state.formats,
      quality: state.quality,
      mode: state.mode,
      videoHeight: state.videoHeight,
    }));
  } catch { /* ignore */ }
}

/* ---------------------------------------------------------- מצב תצוגה */

function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", theme === "dark" ? "#08080f" : "#f5f5fb");
}

function initTheme() {
  const root = document.documentElement;
  applyTheme(root.getAttribute("data-theme") === "light" ? "light" : "dark");
  const btn = $("#themeBtn");
  if (btn) {
    btn.addEventListener("click", () => {
      const next = root.getAttribute("data-theme") === "dark" ? "light" : "dark";
      applyTheme(next);
      try { localStorage.setItem("theme", next); } catch { /* ignore */ }
    });
  }
  try {
    if (!localStorage.getItem("theme") && window.matchMedia) {
      const mq = window.matchMedia("(prefers-color-scheme: light)");
      const onChange = (e) => {
        if (!localStorage.getItem("theme")) applyTheme(e.matches ? "light" : "dark");
      };
      if (mq.addEventListener) mq.addEventListener("change", onChange);
    }
  } catch { /* ignore */ }
}

function activateTab(name) {
  $$(".tab").forEach((t) => {
    const on = t.dataset.tab === name;
    t.classList.toggle("is-active", on);
    if (t.getAttribute("role") === "tab") t.setAttribute("aria-selected", on ? "true" : "false");
  });
  $$(".tab-panel").forEach((p) => p.classList.toggle("is-active", p.id === "tab-" + name));
  if (name === "library") loadLibrary();
  if (name === "diagnostics") loadDiagnostics();
}

function initTabs() {
  const tabs = $$(".tab");
  tabs.forEach((tab, index) => {
    tab.addEventListener("click", () => activateTab(tab.dataset.tab));
    tab.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      const dir = e.key === "ArrowRight" ? 1 : -1;
      const next = tabs[(index + dir + tabs.length) % tabs.length];
      if (next) { next.focus(); activateTab(next.dataset.tab); }
    });
  });
}

/* --------------------------------------------------- חלון "איך זה עובד" */

let openSettingsModal = () => {};

function initSettings() {
  const modal = $("#settingsModal");
  const dialog = modal.querySelector(".modal");
  let lastFocus = null;
  const focusables = () =>
    $$('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])', modal)
      .filter((el) => !el.disabled && el.offsetParent !== null);

  const open = () => {
    lastFocus = document.activeElement;
    fillSettings();
    modal.classList.add("is-open");
    modal.setAttribute("aria-hidden", "false");
    document.body.classList.add("modal-open");
    setTimeout(() => { const first = focusables()[0]; if (first) first.focus(); }, 30);
  };
  const close = () => {
    modal.classList.remove("is-open");
    modal.setAttribute("aria-hidden", "true");
    document.body.classList.remove("modal-open");
    if (lastFocus && typeof lastFocus.focus === "function") lastFocus.focus();
  };
  openSettingsModal = open;

  $("#settingsBtn").addEventListener("click", open);
  $("#closeSettings").addEventListener("click", close);
  $("#cancelSettings").addEventListener("click", close);
  modal.addEventListener("click", (e) => { if (e.target === modal) close(); });
  document.addEventListener("keydown", (e) => {
    if (!modal.classList.contains("is-open")) return;
    if (e.key === "Escape") { close(); return; }
    if (e.key === "Tab") {
      const list = focusables();
      if (!list.length) return;
      const first = list[0], last = list[list.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  });

  $("#saveSettings").addEventListener("click", () => {
    const mode = $("#setDefaultMode")?.value;
    const fmt = $("#setDefaultFormat").value;
    const q = $("#setDefaultQuality").value;
    const vh = $("#setDefaultVideoHeight")?.value;
    if (mode) state.mode = mode;
    if (fmt) state.formats = fmt;
    if (q) state.quality = q;
    if (vh) state.videoHeight = vh;
    saveStoredPrefs();
    toast("ההעדפות נשמרו");
    close();
    renderSegments();
  });
}

function fillSettings() {
  const modeSel = $("#setDefaultMode");
  const fmtSel = $("#setDefaultFormat");
  const qSel = $("#setDefaultQuality");
  const vhSel = $("#setDefaultVideoHeight");
  const modes = state.config?.modes || FALLBACK_CONFIG.modes;
  const formats = state.config?.formats || FALLBACK_CONFIG.formats;
  const qualities = state.config?.qualities || FALLBACK_CONFIG.qualities;
  const videoQualities = state.config?.video_qualities || FALLBACK_CONFIG.video_qualities;
  if (modeSel && !modeSel.options.length) {
    modeSel.innerHTML = modes.map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.label)}</option>`).join("");
  }
  if (fmtSel && !fmtSel.options.length) {
    fmtSel.innerHTML = formats.map((f) => `<option value="${escapeHtml(f.id)}">${escapeHtml(f.label)}</option>`).join("");
  }
  if (qSel && !qSel.options.length) {
    qSel.innerHTML = qualities.map((q) => `<option value="${escapeHtml(q.id)}">${escapeHtml(q.label)}</option>`).join("");
  }
  if (vhSel && !vhSel.options.length) {
    vhSel.innerHTML = videoQualities.map((v) => `<option value="${escapeHtml(v.id)}">${escapeHtml(v.label)}</option>`).join("");
  }
  if (modeSel) modeSel.value = state.mode;
  if (fmtSel) fmtSel.value = state.formats;
  if (qSel) qSel.value = state.quality;
  if (vhSel) vhSel.value = state.videoHeight;
}

/* --------------------------------------------------------- טעינת הגדרות */

const FALLBACK_CONFIG = {
  formats: [
    { id: "mp3", label: "MP3" },
    { id: "m4a", label: "M4A (ללא המרה)" },
    { id: "opus", label: "Opus" },
    { id: "wav", label: "WAV" },
    { id: "flac", label: "FLAC" },
  ],
  qualities: [
    { id: "320", label: "320 kbps - הגבוה ביותר" },
    { id: "256", label: "256 kbps" },
    { id: "192", label: "192 kbps - מומלץ" },
    { id: "128", label: "128 kbps - חסכוני" },
    { id: "96", label: "96 kbps" },
  ],
  modes: [
    { id: "audio", label: "שמע בלבד" },
    { id: "video", label: "וידאו עם קול (MP4)" },
  ],
  video_qualities: [
    { id: "1080", label: "1080p - הכי חד" },
    { id: "720", label: "720p - מומלץ" },
    { id: "480", label: "480p - חסכוני" },
    { id: "360", label: "360p - הכי קטן" },
  ],
  settings: { default_format: "mp3", default_quality: "192" },
  gh: { enabled: true, repo: "shlomoraviv/audio-studio", workflow: "download.yml", ready: false },
  filter_detected: false,
  ffmpeg: true,
};

async function loadConfig() {
  let loaded = null;
  try { loaded = await api("/audio/config"); } catch { loaded = null; }
  state.config = (loaded && loaded.ok) ? loaded : { ...FALLBACK_CONFIG, unreachable: true };
  renderSegments();
  renderBanner();
}

function renderSegments() {
  const formats = state.config?.formats || FALLBACK_CONFIG.formats;
  const qualities = state.config?.qualities || FALLBACK_CONFIG.qualities;
  const modes = state.config?.modes || FALLBACK_CONFIG.modes;
  const videoQualities = state.config?.video_qualities || FALLBACK_CONFIG.video_qualities;

  const makeSeg = (boxId, items, current, onPick) => {
    const box = $("#" + boxId);
    if (!box) return;
    box.innerHTML = "";
    items.forEach((item) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = item.label;
      b.className = item.id === current ? "is-active" : "";
      b.setAttribute("aria-pressed", item.id === current ? "true" : "false");
      b.addEventListener("click", () => { onPick(item.id); renderSegments(); });
      box.appendChild(b);
    });
  };

  makeSeg("modeSeg", modes, state.mode, (id) => { state.mode = id; saveStoredPrefs(); });
  makeSeg("formatSeg", formats, state.formats, (id) => { state.formats = id; saveStoredPrefs(); });
  makeSeg("qualitySeg", qualities, state.quality, (id) => { state.quality = id; saveStoredPrefs(); });
  makeSeg("videoQualitySeg", videoQualities, state.videoHeight, (id) => {
    state.videoHeight = id; saveStoredPrefs();
  });

  const isVideo = state.mode === "video";
  $$("[data-group=audio]").forEach((el) => { el.hidden = isVideo; });
  $$("[data-group=video]").forEach((el) => { el.hidden = !isVideo; });

  const hintEl = $("#modeHint");
  if (hintEl) {
    hintEl.textContent = isVideo
      ? "הסרטון יורד כקובץ MP4 עם קול, באיכות שתבחר. אחרי שהוא מוכן אפשר לצפות בו ישר בדף או להוריד למחשב."
      : "השמע יורד בפורמט ובאיכות שתבחר. אחרי שהוא מוכן אפשר להאזין לו ישר בדף או להוריד למחשב.";
  }
}

function renderBanner() {
  const banner = $("#banner");
  const cfg = state.config;
  if (!banner || !cfg) return;

  if (cfg.unreachable) {
    banner.className = "banner err";
    banner.innerHTML = `
      <span class="banner-ic">📡</span>
      <div>
        <h4>לא הצלחתי להתחבר לשרת הממסר</h4>
        <p>בדוק את החיבור לרשת ונסה שוב. האתר עצמו נטען (הוא סטטי), אבל ההורדות
           דורשות את <code>audio-studio.master-bot.workers.dev</code>.</p>
        <button class="ghost-btn small" id="retryConfig" type="button">נסה שוב</button>
      </div>`;
    banner.classList.remove("hidden");
    const retry = $("#retryConfig");
    if (retry) {
      retry.addEventListener("click", async () => {
        retry.disabled = true;
        retry.textContent = "בודק…";
        await loadConfig();
      });
    }
    return;
  }

  if (cfg.gh && cfg.gh.ready === false) {
    banner.className = "banner warn";
    banner.innerHTML = `
      <span class="banner-ic">🛠️</span>
      <div>
        <h4>הסוכן בענן עדיין לא מחובר</h4>
        <p>השרת לא הצליח לאמת מול GitHub. נסה שוב בעוד רגע או בדוק בלשונית
           "אבחון רשת" — ייתכן שחסר טוקן לשרת.</p>
      </div>`;
    banner.classList.remove("hidden");
    return;
  }

  banner.classList.add("hidden");
}

/* ------------------------------------------------------------ בדיקה */

function setUrlError(message) {
  const el = $("#urlError");
  const field = $(".urlbar-field");
  const input = $("#urlInput");
  if (el) {
    el.hidden = !message;
    el.textContent = message || "";
  }
  if (field) field.classList.toggle("has-error", Boolean(message));
  if (input) input.setAttribute("aria-invalid", message ? "true" : "false");
}

function setBusy(btn, busy, busyHtml, idleHtml) {
  if (!btn) return;
  btn.disabled = busy;
  btn.classList.toggle("is-busy", busy);
  btn.innerHTML = busy ? busyHtml : idleHtml;
}

function showPreviewSkeleton() {
  const pv = $("#preview");
  if (!pv) return;
  pv.className = "preview is-loading";
  pv.innerHTML = `
    <div class="preview-thumb"><div class="skeleton-box"></div></div>
    <div class="preview-body">
      <div class="sk-line w70"></div>
      <div class="sk-line w45"></div>
      <div class="sk-line w90 hightall"></div>
      <div class="sk-line w30"></div>
    </div>`;
}

function showPreviewError(message) {
  const pv = $("#preview");
  if (!pv) return;
  pv.className = "preview is-error";
  pv.innerHTML = `
    <div class="preview-error">
      <h3>שגיאה בשליפת הפרטים</h3>
      <pre class="job-error">${escapeHtml(message || "שגיאה לא ידועה")}</pre>
      <p class="hint">נסה שוב, או עבור ללשונית "אבחון רשת" כדי לראות מה קורה.</p>
      <div class="preview-actions">
        <button class="ghost-btn" type="button" id="retryAnalyze">נסה שוב</button>
        <button class="ghost-btn" type="button" id="openDiag">לאבחון רשת</button>
      </div>
    </div>`;
  const retry = $("#retryAnalyze");
  if (retry) retry.addEventListener("click", () => analyze(state.analyzedUrl || $("#urlInput").value));
  const diag = $("#openDiag");
  if (diag) diag.addEventListener("click", () => activateTab("diagnostics"));
}

async function analyze(url) {
  const raw = String(url ?? "").trim();
  if (!raw) { setUrlError("הדבק קישור של יוטיוב"); toast("הדבק קישור של יוטיוב", "warn"); return; }
  if (!extractVideoId(raw)) {
    setUrlError("זה לא נראה כמו קישור או מזהה של יוטיוב");
    toast("זה לא נראה כמו קישור של יוטיוב", "warn");
    return;
  }
  setUrlError("");

  const btn = $("#analyzeBtn");
  const idleHtml = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg> בדוק קישור`;
  setBusy(btn, true, `<span class="spinner"></span> בודק…`, idleHtml);
  showPreviewSkeleton();

  let res;
  try {
    res = await api("/audio/info?v=" + encodeURIComponent(raw));
  } catch (err) {
    res = { error: "לא ניתן להגיע לשרת. בדוק את החיבור ונסה שוב." };
  }

  setBusy(btn, false, "", idleHtml);

  if (res.error || !res.ok) {
    toast("לא הצלחתי לקרוא את הסרטון", "err");
    showPreviewError(res.error);
    return;
  }

  state.info = res.info;
  state.analyzedUrl = raw;
  try { localStorage.setItem(LAST_URL_KEY, raw); } catch { /* ignore */ }
  renderPreview();
  toast("הפרטים נשלפו בהצלחה");
}

function renderPreview() {
  const info = state.info;
  if (!info) return;
  const pv = $("#preview");
  const thumb = info.thumbnail || `${WORKER}/audio/thumb?v=${encodeURIComponent(info.video_id)}`;
  const dur = info.duration ? `<span class="preview-dur">${escapeHtml(info.duration_text || humanTime(info.duration))}</span>` : "";
  pv.className = "preview";
  pv.innerHTML = `
    <div class="preview-thumb">
      <img id="pvThumb" alt="" src="${escapeHtml(thumb)}">
      ${dur}
    </div>
    <div class="preview-body">
      <h3 id="pvTitle">${escapeHtml(info.title || "סרטון מיוטיוב")}</h3>
      <p class="preview-meta">
        ${info.uploader ? `<span id="pvChannel">${escapeHtml(info.uploader)}</span><span class="sep">•</span>` : ""}
        ${info.view_count ? `<span>${Number(info.view_count).toLocaleString("he-IL")} צפיות</span><span class="sep">•</span>` : ""}
        ${info.duration ? `<span>${escapeHtml(info.duration_text || humanTime(info.duration))}</span><span class="sep">•</span>` : ""}
        <span class="badge-soft" id="pvClient">${info.client_used === "oembed" ? "oEmbed" : "YouTube"}</span>
      </p>

      <div class="controls">
        <div class="control-group">
          <label>מה מורידים</label>
          <div class="segmented" id="modeSeg" role="group" aria-label="מה מורידים"></div>
        </div>
        <div class="control-group" data-group="audio">
          <label>פורמט</label>
          <div class="segmented" id="formatSeg" role="group" aria-label="פורמט"></div>
        </div>
        <div class="control-group" data-group="audio">
          <label>איכות</label>
          <div class="segmented" id="qualitySeg" role="group" aria-label="איכות"></div>
        </div>
        <div class="control-group" data-group="video" hidden>
          <label>איכות הווידאו</label>
          <div class="segmented" id="videoQualitySeg" role="group" aria-label="איכות הווידאו"></div>
        </div>
      </div>

      <p class="hint mode-hint" id="modeHint"></p>

      <div class="preview-actions">
        <button class="primary-btn big" id="downloadBtn" type="button">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M7 10l5 5 5-5"/><path d="M12 15V3"/></svg>
          הורד עכשיו
        </button>
      </div>
    </div>`;

  const img = $("#pvThumb");
  if (img) img.addEventListener("error", () => { img.style.visibility = "hidden"; });

  renderSegments();
  $("#downloadBtn").addEventListener("click", startDownload);
}

/* ----------------------------------------------------------- הורדה */

function isVideoJob(job) {
  return job.kind === "video" || String(job.format || "").toLowerCase() === "mp4";
}

function normalizeJob(job) {
  const j = { ...job };
  j.id = String(j.id || j.tag || "");
  j.tag = j.id;
  j.state = j.state || "queued";
  j.percent = Number(j.percent) || 0;
  j.mode = "github";
  j.format = j.format || j.audio_format || "mp3";
  j.quality = j.quality || j.audio_quality || "192";
  j.kind = j.kind === "video" || String(j.format || "").toLowerCase() === "mp4" ? "video" : "audio";
  j.height = Number(j.height) || 0;
  j.created_at = Number(j.created_at) || Date.now() / 1000;
  if (j.filesize && !j.size_text) j.size_text = humanSize(j.filesize);
  return j;
}

async function startDownload() {
  if (!state.analyzedUrl) return;
  const btn = $("#downloadBtn");
  const idle = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M7 10l5 5 5-5"/><path d="M12 15V3"/></svg> הורד עכשיו`;
  setBusy(btn, true, `<span class="spinner"></span> שולח…`, idle);

  let res;
  try {
    res = await api("/audio/jobs", {
      method: "POST",
      body: JSON.stringify({
        url: state.analyzedUrl,
        format: state.formats,
        quality: state.quality,
        mode: state.mode,
        height: state.videoHeight,
      }),
    });
  } catch (err) {
    res = { error: "לא ניתן להגיע לשרת. בדוק את החיבור ונסה שוב." };
  }

  setBusy(btn, false, "", idle);

  if (res.error || !res.ok) {
    toast(res.error || "לא הצלחתי להתחיל הורדה", "err", 8000);
    showErrorBanner(res.error || (res.detail ? `${res.error} (${res.detail})` : ""));
    return;
  }

  const job = normalizeJob({
    ...res.job,
    url: res.job.url || state.analyzedUrl,
    title: state.info?.title || "",
    uploader: state.info?.uploader || "",
    duration: state.info?.duration || 0,
    video_id: res.job.video_id || state.info?.video_id || "",
    kind: res.job.kind || state.mode,
    height: res.job.height || (state.mode === "video" ? Number(state.videoHeight) : 0),
  });
  addJob(job);
  toast("ההורדה נשלחה לסוכן ה-GitHub — זה לוקח בערך דקה");
  schedulePoll(job.id, 1200);

  const queue = $("#queue");
  if (queue && queue.scrollIntoView) queue.scrollIntoView({ behavior: "smooth", block: "start" });
}

function showErrorBanner(message) {
  const banner = $("#banner");
  if (!banner) return;
  banner.className = "banner err";
  banner.innerHTML = `<span class="banner-ic">⚠️</span><div>
    <h4>ההורדה לא התחילה</h4><pre class="job-error" style="margin-top:8px">${escapeHtml(message)}</pre>
  </div>`;
  banner.classList.remove("hidden");
}

/* ------------------------------------------------------- הורדה מרובה */

/** מפרק טקסט שהודבק לכמה קישורי יוטיוב — שורה או רווח אחד לכל קישור. */
function parseBatchLinks(text) {
  const tokens = String(text || "").split(/[\s,;]+/).map((t) => t.trim()).filter(Boolean);
  const entries = [];
  const dropped = [];
  const seen = new Set();
  tokens.forEach((token) => {
    const id = extractVideoId(token);
    if (!id) { dropped.push(token); return; }
    if (seen.has(id)) return;
    seen.add(id);
    entries.push({ id, link: token });
  });
  return { entries, dropped };
}

function setBatchError(message) {
  const el = $("#batchError");
  if (!el) return;
  el.hidden = !message;
  el.textContent = message || "";
}

/**
 * שולח כמה קישורים בבת אחת: כל קישור הוא ריצה נפרדת של הסוכן בענן,
 * וכולן רצות במקביל. אם התור מלא (השרת מחזיר 429) — ממתינים ל־
 * מקום פנוי ומנסים שוב, במקום להכשיל את שאר ההורדות.
 */
async function startBatch() {
  const input = $("#batchInput");
  const btn = $("#batchStart");
  if (!input || !btn) return;

  const { entries, dropped } = parseBatchLinks(input.value);
  if (!entries.length) {
    setBatchError(dropped.length
      ? "לא זיהיתי קישור יוטיוב תקין. הדבק קישורים מלאים, קישור בכל שורה."
      : "הדבק לפחות קישור אחד ליוטיוב");
    return;
  }
  setBatchError(dropped.length ? `דולגו ${dropped.length} פריטים שלא נראו כמו קישור יוטיוב.` : "");

  const total = entries.length;
  const idle = "הורד את כולם";
  let sent = 0;
  let failed = 0;
  const paint = () => setBusy(btn, true, `<span class="spinner"></span> שולח ${sent} מתוך ${total}…`, idle);
  paint();

  const launch = async (entry) => {
    let title = "";
    let uploader = "";
    let duration = 0;
    try {
      const info = await api("/audio/info?v=" + encodeURIComponent(entry.link));
      if (info && info.ok && info.info) {
        title = info.info.title || "";
        uploader = info.info.uploader || "";
        duration = Number(info.info.duration) || 0;
      }
    } catch { /* שולחים גם בלי תצוגה מקדימה */ }

    let res = null;
    for (let attempt = 0; attempt < 90; attempt++) {
      try {
        res = await api("/audio/jobs", {
          method: "POST",
          body: JSON.stringify({
            url: entry.link,
            format: state.formats,
            quality: state.quality,
            mode: state.mode,
            height: state.videoHeight,
          }),
        });
      } catch {
        res = { error: "לא ניתן להגיע לשרת. בדוק את החיבור." };
      }
      if (res && res.ok && res.job) break;
      // התור מלא — ממתינים שריצה תסתיים ואז שולחים שוב
      if (res && res.busy !== undefined) {
        await sleep(4000);
        res = null;
        continue;
      }
      break;
    }

    if (!res || !res.ok || !res.job) {
      failed += 1;
      toast((res && res.error) || "לא הצלחתי לשלוח הורדה", "err", 7000);
      return;
    }

    const job = normalizeJob({
      ...res.job,
      url: res.job.url || `https://www.youtube.com/watch?v=${entry.id}`,
      title: title || res.job.title || "",
      uploader,
      duration,
      video_id: res.job.video_id || entry.id,
      kind: res.job.kind || state.mode,
      height: res.job.height || (state.mode === "video" ? Number(state.videoHeight) : 0),
    });
    addJob(job);
    schedulePoll(job.id, 1200);
    sent += 1;
    paint();
  };

  let cursor = 0;
  const next = () => (cursor < entries.length ? entries[cursor++] : null);
  const runner = async () => {
    for (let entry = next(); entry; entry = next()) await launch(entry);
  };
  await Promise.all(Array.from({ length: Math.min(3, total) }, runner));

  setBusy(btn, false, "", idle);
  if (sent) toast(`נשלחו ${sent} הורדות במקביל — כולן רצות עכשיו בענן`, "ok", 6000);
  if (failed) toast(`${failed} קישורים לא נשלחו`, "err", 6000);
  if (!failed) input.value = "";

  const queue = $("#queue");
  if (queue && queue.scrollIntoView) queue.scrollIntoView({ behavior: "smooth", block: "start" });
}

/** מוריד למחשב את כל הקבצים שבתור שמצבּם "הושלם". */
async function downloadAllReady() {
  const btn = $("#downloadAllReady");
  const idle = "⬇ הורד את כל המוכנים";
  const ready = Array.from(state.jobs.values()).filter((j) => j.state === "done");
  if (!ready.length) {
    toast("אין עדיין קבצים מוכנים — חכה שההורדות יסתיימו", "warn");
    return;
  }
  if (btn) setBusy(btn, true, `<span class="spinner"></span> מוריד ${ready.length} קבצים…`, idle);
  let ok = 0;
  for (const job of ready) {
    try {
      const name = saveFileName(job);
      if (job.blobUrl) {
        const a = document.createElement("a");
        a.href = job.blobUrl;
        a.download = name;
        document.body.appendChild(a);
        a.click();
        a.remove();
      } else {
        const blob = await fetchMediaBlob(`${WORKER}/audio/file?id=${encodeURIComponent(job.id)}`);
        triggerSave(blob, name);
      }
      ok += 1;
      await sleep(500);
    } catch {
      toast(`לא הצלחתי להוריד: ${job.title || job.filename || "קובץ"}`, "err", 6000);
    }
  }
  if (btn) setBusy(btn, false, "", idle);
  toast(`ירדו ${ok} מתוך ${ready.length} קבצים למחשב`, ok ? "ok" : "err", 6000);
}

/* ------------------------------------------------------- שמירה וטעינה */

function saveJobs() {
  try {
    // לא שומרים blobUrl (כתובת blob מקומית שמתה עם סגירת הדף) ולא שדות עבודה
    const list = Array.from(state.jobs.values()).slice(-40).map((j) => {
      const copy = { ...j };
      delete copy.blobUrl;
      delete copy._mediaPromise;
      delete copy._mediaPct;
      delete copy._mediaError;
      return copy;
    });
    localStorage.setItem(JOBS_KEY, JSON.stringify(list));
  } catch { /* ignore */ }
}

function loadJobs() {
  try {
    const list = JSON.parse(localStorage.getItem(JOBS_KEY) || "[]");
    (Array.isArray(list) ? list : []).forEach((j) => {
      if (j && (j.id || j.tag)) {
        const job = normalizeJob(j);
        if (job.id) state.jobs.set(job.id, job);
      }
    });
  } catch { /* ignore */ }
}

/* ----------------------------------------------------- עדכון משימה */

function updateJob(jobId, st) {
  const job = state.jobs.get(jobId);
  if (!job || !st) return;

  if (st.ok === false && !st.state) {
    // תקלת רשת רגעית — לא הורגים את המשימה, ממשיכים להמתין
    job.message = st.error || "ממתין לתשובה מ-GitHub…";
    renderQueue();
    return;
  }

  const prev = job.state;
  if (st.state) {
    const prevPct = Math.round(Number(job.percent) || 0);
    const nextPct = Math.round(Number(st.percent) || 0);
    if (nextPct !== prevPct) job._phaseAt = Date.now();
    job.state = st.state;
    job.phase = st.phase || job.phase;
    job.percent = nextPct;
    if (st.message) job.message = st.message;
    if (st.title) job.title = st.title;
    if (st.uploader) job.uploader = st.uploader;
    if (st.duration) job.duration = st.duration;
    if (st.filename) job.filename = st.filename;
    if (st.filesize) { job.filesize = st.filesize; job.size_text = humanSize(st.filesize); }
    if (st.format) job.format = st.format;
    if (st.quality) job.quality = st.quality;
    if (st.kind) job.kind = st.kind;
    if (st.height) job.height = Number(st.height) || 0;
    if (st.video_id) job.video_id = st.video_id;
    if (st.error) job.error = st.error;
    if (st.detail) job.detail = st.detail;
    if (st.state === "done") {
      job.error = null;
      job.percent = 100;
      job.size_text = job.filesize ? humanSize(job.filesize) : job.size_text;
      if (prev !== "done") toast(`הסתיים: ${job.title || job.filename || "הקובץ שלך"}`, "ok", 6000);
    }
    if (st.state === "error" && prev !== "error") toast("ההורדה נכשלה — לחץ על הפרטים בתור", "err", 7000);
  }

  saveJobs();
  renderQueue();
}

function stopPolling(jobId) {
  const t = state.timers.get(jobId);
  if (t) {
    clearTimeout(t);
    state.timers.delete(jobId);
  }
}

function schedulePoll(jobId, delay = 2500) {
  if (state.timers.has(jobId)) return;
  const timer = setTimeout(async () => {
    state.timers.delete(jobId);
    const job = state.jobs.get(jobId);
    if (!job || ["done", "error", "cancelled"].includes(job.state)) return;

    let st;
    try {
      st = await api("/audio/job?id=" + encodeURIComponent(jobId));
    } catch (err) {
      st = { ok: false, error: "אין חיבור לשרת" };
    }
    updateJob(jobId, st);

    const cur = state.jobs.get(jobId);
    if (cur && !["done", "error", "cancelled"].includes(cur.state)) {
      // כשרצות הרבה הורדות במקביל בודקים קצת פחות תכופות — פחות עומס על GitHub
      const active = Array.from(state.jobs.values())
        .filter((j) => j.state === "queued" || j.state === "running").length;
      schedulePoll(jobId, active > 4 ? 2500 + active * 350 : 2500);
    }
  }, delay);
  state.timers.set(jobId, timer);
}

/* ------------------------------------------------------- רינדור תור */

function addJob(job) {
  state.jobs.set(job.id, job);
  saveJobs();
  renderQueue();
}

function cardFor(job) {
  return document.querySelector('.job[data-job-id="' + job.id + '"]');
}

function emptyQueueHtml() {
  return `<div class="empty">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M9 18V5l10-2v13"/><circle cx="6.5" cy="18" r="3"/><circle cx="16.5" cy="16" r="3"/></svg>
      <p>אין הורדות עדיין. הדבק קישור כדי להתחיל.</p></div>`;
}

function jobCardSignature(job) {
  return JSON.stringify([
    job.state, job.kind, job.format, job.quality, job.height || 0,
    job.title || "", job.uploader || "", job.video_id || "",
    job.error || "", job.detail || "", job.size_text || "", job.filename || "",
    job.message || "",
  ]);
}

function patchJobCard(job, card) {
  const fill = card.querySelector("[data-progress-fill]");
  const track = card.querySelector("[data-progress]");
  const pctText = card.querySelector("[data-progress-pct]");
  const msgText = card.querySelector("[data-progress-msg]");
  const pct = Math.round(Number(job.percent) || 0);
  if (track) track.classList.toggle("indeterminate", !(pct > 0));
  if (fill) fill.style.width = (pct > 0 ? pct : 38) + "%";
  if (pctText) pctText.textContent = pct > 0 ? pct + "%" : "";
  if (msgText && job.message) msgText.textContent = job.message;
  const eta = card.querySelector("[data-eta]");
  if (eta) eta.textContent = etaLine(job);
}

/* ------------------------------------------- טעינת הקובץ לנגן ולהורדה */

function playerNoteHtml(job) {
  if (job._mediaError) {
    return `<span>⚠️ ${escapeHtml(job._mediaError)}</span><button class="ghost-btn small" data-act="load" type="button">נסה שוב</button>`;
  }
  if (job._mediaPromise) {
    return `<span class="spinner"></span><span>טוען את הקובץ…</span><b data-pct>${job._mediaPct || 0}%</b><small data-meta></small>`;
  }
  return `<button class="ghost-btn small" data-act="load" type="button">▶ טען לנגן</button>
          <span>הקובץ נטען בחתיכות קטנות כדי לעקוף את הסינון</span>`;
}

function paintPlayer(job) {
  const root = cardFor(job);
  if (!root) return;
  const media = root.querySelector(".job-player video, .job-player audio");
  const note = root.querySelector("[data-note]");
  if (!media || !note) return;
  if (job.blobUrl) {
    if (media.getAttribute("src") !== job.blobUrl) media.src = job.blobUrl;
    note.hidden = true;
    note.innerHTML = "";
    return;
  }
  const sig = job._mediaError ? "err:" + job._mediaError : job._mediaPromise ? "load" : "idle";
  if (note.dataset.sig !== sig) {
    note.dataset.sig = sig;
    note.hidden = false;
    note.innerHTML = playerNoteHtml(job);
    const load = note.querySelector("[data-act=load]");
    if (load) load.addEventListener("click", () => ensureJobMedia(job).catch(() => {}));
  }
}

/** מוריד את הקובץ בחתיכות ל-Blob מקומי ומחזיר כתובת blob לשימוש הנגן/ההורדה. */
function ensureJobMedia(job) {
  if (job.blobUrl) return Promise.resolve(job.blobUrl);
  if (job._mediaPromise) return job._mediaPromise;
  job._mediaError = null;
  job._mediaPct = 0;
  const startedAt = Date.now();
  job._mediaPromise = fetchMediaBlob(
    `${WORKER}/audio/stream?id=${encodeURIComponent(job.id)}`,
    (got, total) => {
      job._mediaPct = total ? Math.round((got / total) * 100) : 0;
      const root = cardFor(job);
      if (!root) return;
      const pct = root.querySelector("[data-pct]");
      if (pct) pct.textContent = job._mediaPct + "%";
      const meta = root.querySelector("[data-meta]");
      if (meta) {
        const { speed, eta } = progressStats(got, total, startedAt);
        meta.textContent = (speed ? `${humanSize(speed)}/שנייה` : "") +
          (eta ? ` · נותרו ~${humanTime(Math.round(eta))}` : "");
      }
    },
  ).then((blob) => {
    job._mediaPromise = null;
    if (!state.jobs.has(job.id)) return URL.createObjectURL(blob);
    job.blobUrl = URL.createObjectURL(blob);
    paintPlayer(job);
    return job.blobUrl;
  }).catch((err) => {
    job._mediaPromise = null;
    job._mediaError = (err && err.message) || "לא הצלחתי לטעון את הקובץ";
    paintPlayer(job);
    throw err;
  });
  paintPlayer(job);
  return job._mediaPromise;
}

function saveFileName(job) {
  const raw = String(job.filename || job.title || "media-center").trim() || "media-center";
  if (/\.[A-Za-z0-9]+$/.test(raw)) return raw;
  const isVideo = isVideoJob(job);
  const ext = isVideo ? "mp4" : (String(job.format || "mp3").toLowerCase() || "mp3");
  return `${raw}.${ext}`;
}

function triggerSave(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

async function downloadJobMedia(job, btn, root) {
  if (btn.dataset.busy === "1") return;
  btn.dataset.busy = "1";
  const label = btn.textContent;
  const track = root && root.querySelector("[data-dltrack]");
  const fill = root && root.querySelector("[data-dlbar]");
  const status = root && root.querySelector("[data-dlstatus]");
  const startedAt = Date.now();
  const show = (got, total) => {
    const pct = total ? Math.round((got / total) * 100) : 0;
    if (track) track.hidden = false;
    if (fill) fill.style.width = pct + "%";
    const { speed, eta } = progressStats(got, total, startedAt);
    if (status) {
      status.hidden = false;
      status.textContent = `מוריד… ${pct}%${total ? ` (${humanSize(got)} מתוך ${humanSize(total)})` : ""}` +
        `${speed ? ` · ${humanSize(speed)}/שנייה` : ""}` +
        `${eta ? ` · נותרו ~${humanTime(Math.round(eta))}` : ""}`;
    }
    btn.textContent = `מוריד… ${pct}%`;
  };
  try {
    const name = saveFileName(job);
    if (job.blobUrl) {
      const a = document.createElement("a");
      a.href = job.blobUrl;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
    } else {
      show(0, 0);
      const blob = await fetchMediaBlob(
        `${WORKER}/audio/file?id=${encodeURIComponent(job.id)}`,
        (got, total) => show(got, total),
      );
      triggerSave(blob, name);
    }
    if (track) track.hidden = true;
    if (status) {
      status.hidden = false;
      status.textContent = `✅ הקובץ ירד למחשב${job.size_text ? " (" + job.size_text + ")" : ""} — בדוק את תיקיית ההורדות`;
    }
    toast("הקובץ ירד למחשב: " + name, "ok", 6000);
  } catch (err) {
    if (track) track.hidden = true;
    if (status) {
      status.hidden = false;
      status.textContent = "⚠️ " + ((err && err.message) || "ההורדה נכשלה — נסה שוב");
    }
    toast((err && err.message) || "ההורדה נכשלה", "err", 7000);
  } finally {
    btn.dataset.busy = "";
    btn.textContent = label;
  }
}

async function openJobMedia(job) {
  const win = window.open("", "_blank");
  try {
    if (win) {
      win.document.write(
        "<p style='font-family:sans-serif;direction:rtl;padding:24px'>טוען את הקובץ…</p>",
      );
      win.document.close();
    }
    const url = await ensureJobMedia(job);
    if (win) win.location.href = url;
    else window.open(url, "_blank");
  } catch (err) {
    if (win) win.close();
    toast((err && err.message) || "לא הצלחתי לפתוח את הקובץ", "err", 7000);
  }
}

function jobCard(job) {
  const active = job.state === "running" || job.state === "queued";
  const indeterminate = active && (!job.percent || job.percent <= 0);
  const isVideo = isVideoJob(job);
  const badgeMode = `<span class="badge remote">סוכן GitHub</span>`;

  const stateBadge = {
    done: `<span class="badge done">הושלם</span>`,
    error: `<span class="badge err">נכשל</span>`,
    cancelled: `<span class="badge err">בוטל</span>`,
  }[job.state] || "";

  const qualityText = isVideo
    ? `MP4${job.height ? " · " + job.height + "p" : ""}`
    : `${escapeHtml((job.format || "").toUpperCase())}${job.quality ? " · " + escapeHtml(job.quality) + " kbps" : ""}`;

  const player = isVideo
    ? `<div class="job-player">
         <video class="job-video" controls playsinline preload="metadata"></video>
         <div class="player-note" data-note hidden></div>
       </div>`
    : `<div class="job-player">
         <audio controls preload="metadata"></audio>
         <div class="player-note" data-note hidden></div>
       </div>`;
  return `
  <div class="job state-${escapeHtml(job.state)}" data-job-id="${escapeHtml(job.id)}" id="job-${escapeHtml(job.id)}">
    <div class="job-top">
      ${job.video_id
        ? `<img class="job-thumb" alt="" loading="lazy" src="${WORKER}/audio/thumb?v=${encodeURIComponent(job.video_id)}">`
        : `<div class="job-thumb"></div>`}
      <div class="job-main">
        <p class="job-title" title="${escapeHtml(job.title || "")}">${escapeHtml(job.title || job.message || "מכין את ההורדה…")}</p>
        <p class="job-sub">
          ${badgeMode}${stateBadge}
          ${isVideo ? `<span class="badge video">וידאו</span>` : ""}
          ${job.uploader ? `<span>${escapeHtml(job.uploader)}</span>` : ""}
          <span>${qualityText}</span>
          ${job.size_text && job.size_text !== "—" ? `<span>${escapeHtml(job.size_text)}</span>` : ""}
        </p>
      </div>
    </div>

    ${active ? `<div class="progress ${indeterminate ? "indeterminate" : ""}" data-progress role="progressbar" aria-label="התקדמות ההורדה">
        <div class="progress-fill" data-progress-fill style="width:${indeterminate ? 38 : Math.round(job.percent || 0)}%"></div>
      </div>` : ""}

    ${job.message && (active || job.state === "done") ? `<p class="job-msg">
        <span data-progress-msg>${escapeHtml(job.message || "")}</span>
        <span data-progress-pct>${active && job.percent ? Math.round(job.percent) + "%" : ""}</span>
      </p>` : ""}

    ${active ? `<p class="job-eta" data-eta>${escapeHtml(etaLine(job))}</p>` : ""}

    ${job.error ? `<pre class="job-error">${escapeHtml(job.error)}${job.detail ? "\n" + escapeHtml(job.detail) : ""}</pre>` : ""}

    ${job.state === "done" ? player : ""}

    ${job.state === "done" ? `<div class="dl-track" data-dltrack hidden><span data-dlbar></span></div>
      <p class="dl-status" data-dlstatus hidden></p>` : ""}

    <div class="job-actions">
      ${job.state === "done"
        ? `<button class="primary-btn" data-act="download" type="button">⬇ הורד למחשב</button>
           <button class="ghost-btn" data-act="open" type="button">${isVideo ? "פתיחה בנגן מלא" : "האזנה בכרטיסייה"}</button>`
        : ""}
      ${job.state === "error" ? `<button class="ghost-btn" data-act="retry" type="button">נסה שוב</button>` : ""}
      ${active ? `<button class="ghost-btn" data-act="cancel" type="button">בטל</button>` : ""}
      ${!active ? `<button class="ghost-btn" data-act="delete" type="button">הסר</button>` : ""}
    </div>
  </div>`;
}

function buildJobCard(job) {
  const holder = document.createElement("div");
  holder.innerHTML = jobCard(job).trim();
  const card = holder.firstElementChild;
  card.dataset.sig = jobCardSignature(job);
  const on = (sel, fn) => { const el = card.querySelector(sel); if (el) el.addEventListener("click", fn); };
  on("[data-act=cancel]", () => cancelJob(job.id));
  on("[data-act=delete]", () => deleteJob(job.id));
  on("[data-act=retry]", () => retryJob(job.id));
  on("[data-act=download]", () => downloadJobMedia(job, card.querySelector("[data-act=download]"), card));
  on("[data-act=open]", () => openJobMedia(job));
  return card;
}

function renderQueue() {
  const queue = $("#queue");
  if (!queue) return;
  const jobs = Array.from(state.jobs.values())
    .sort((a, b) => (b.created_at || 0) - (a.created_at || 0));

  const counter = $("#queueCounter");
  if (counter) counter.textContent = String(jobs.length);

  if (!jobs.length) {
    if (!queue.querySelector(".empty")) queue.innerHTML = emptyQueueHtml();
    return;
  }

  const placeholder = queue.querySelector(".empty");
  if (placeholder) placeholder.remove();

  const alive = new Set(jobs.map((j) => j.id));
  $$(".job", queue).forEach((el) => {
    if (!alive.has(el.dataset.jobId)) el.remove();
  });

  jobs.forEach((job, index) => {
    let card = cardFor(job);
    const sig = jobCardSignature(job);
    if (!card) {
      card = buildJobCard(job);
      const ref = queue.children[index] || null;
      queue.insertBefore(card, ref);
    } else if (card.dataset.sig !== sig) {
      const fresh = buildJobCard(job);
      card.replaceWith(fresh);
      card = fresh;
    } else {
      patchJobCard(job, card);
    }
    if (job.state === "done") paintPlayer(job);
  });

  // החדשה ביותר שנמצאת — טוענים לה את הנגן מיד; הישנות יותר נטענות בלחיצה
  const newest = jobs[0];
  if (newest && newest.state === "done" && !newest.blobUrl && !newest._mediaPromise && !newest._mediaError) {
    ensureJobMedia(newest).catch(() => {});
  }
}

/* ------------------------------------------------------ ביטול / מחיקה */

async function cancelJob(id) {
  const job = state.jobs.get(id);
  if (job) { job.message = "מבטל את ההורדה…"; renderQueue(); }
  try { await api("/audio/cancel?id=" + encodeURIComponent(id)); } catch { /* ignore */ }
  schedulePoll(id, 1500);
  toast("ביטול ההורדה נשלח", "warn");
}

function deleteJob(id) {
  stopPolling(id);
  const job = state.jobs.get(id);
  if (job && job.blobUrl) {
    try { URL.revokeObjectURL(job.blobUrl); } catch { /* ignore */ }
  }
  state.jobs.delete(id);
  saveJobs();
  renderQueue();
}

/** שולח מחדש הורדה שנכשלה — באותם פורמט, איכות ובחירות. */
async function retryJob(id) {
  const job = state.jobs.get(id);
  if (!job) return;
  const url = job.url || (job.video_id ? `https://www.youtube.com/watch?v=${job.video_id}` : "");
  if (!url) {
    toast("אין קישור לניסיון חוזר", "err");
    return;
  }
  job.message = "שולח ניסיון חוזר לסוכן…";
  renderQueue();

  let res;
  try {
    res = await api("/audio/jobs", {
      method: "POST",
      body: JSON.stringify({
        url,
        format: job.format || "mp3",
        quality: job.quality || "192",
        mode: job.kind === "video" ? "video" : "audio",
        height: job.kind === "video" && job.height ? String(job.height) : "720",
      }),
    });
  } catch {
    res = { error: "לא ניתן להגיע לשרת. בדוק את החיבור ונסה שוב." };
  }

  if (res.error || !res.ok) {
    toast(res.error || "לא הצלחתי לשלוח ניסיון חוזר", "err", 8000);
    return;
  }

  const next = normalizeJob({
    ...res.job,
    url,
    title: job.title,
    uploader: job.uploader,
    duration: job.duration,
    kind: job.kind,
    height: job.height,
  });
  stopPolling(id);
  state.jobs.delete(id);
  addJob(next);
  toast("ניסיון חוזר נשלח לסוכן ה-GitHub — זה לוקח בערך דקה");
  schedulePoll(next.id, 1200);
}

/* --------------------------------------------------------- ספרייה */

function libCardHtml(it) {
  const video = it.kind === "video" || String(it.format || "").toLowerCase() === "mp4";
  const qualityText = video
    ? `MP4${it.height ? " · " + it.height + "p" : ""}`
    : `${escapeHtml(String(it.format || "").toUpperCase())}${it.quality ? " · " + escapeHtml(it.quality) + " kbps" : ""}`;
  const dur = it.duration ? `<span>${humanTime(Number(it.duration))}</span><span>·</span>` : "";
  const uploader = it.uploader ? `<span>${escapeHtml(it.uploader)}</span><span>·</span>` : "";
  const thumb = it.video_id
    ? `<img class="lib-thumb" alt="" loading="lazy" src="${WORKER}/audio/thumb?v=${encodeURIComponent(it.video_id)}">`
    : "";
  return `
    <article class="lib-card">
      <div class="lib-head">
        ${thumb}
        <div class="lib-headtext">
          <p class="lib-name" title="${escapeHtml(it.title)}">${escapeHtml(it.title)}</p>
          <p class="lib-meta">
            ${uploader}${dur}<span>${qualityText}</span>
            <span>·</span>
            <span>${humanSize(it.size)}</span>
            ${it.modified ? `<span>·</span><span>${new Date(it.modified * 1000).toLocaleDateString("he-IL")}</span>` : ""}
          </p>
        </div>
      </div>
      <div class="lib-actions">
        <button class="ghost-btn small" data-play="${escapeHtml(it.stream || "")}" data-kind="${video ? "video" : "audio"}" type="button">${video ? "צפה" : "נגן"}</button>
        <button class="ghost-btn small" data-dlib="${escapeHtml(it.url || "")}" data-file="${escapeHtml(it.file || (it.title || "media-center") + (video ? ".mp4" : ".mp3"))}" type="button">⬇ הורד</button>
      </div>
      <p class="lib-note" hidden></p>
      <div class="lib-player" hidden></div>
    </article>`;
}

function renderLibrary() {
  const box = $("#library");
  if (!box) return;
  const items = state.library || [];
  const count = $("#libCount");
  if (count) count.textContent = String(items.length);

  if (!items.length) {
    box.innerHTML = `<div class="empty" style="grid-column:1/-1"><p>עדיין אין קבצים. הורד שיר ראשון והספרייה תתמלא.</p></div>`;
    return;
  }

  const q = state.libQuery.trim().toLowerCase();
  const filtered = q
    ? items.filter((it) => `${it.title || ""} ${it.uploader || ""}`.toLowerCase().includes(q))
    : items;
  if (!filtered.length) {
    box.innerHTML = `<div class="empty" style="grid-column:1/-1"><p>לא נמצאו קבצים שמתאימים ל־"${escapeHtml(state.libQuery.trim())}".</p></div>`;
    return;
  }

  box.innerHTML = filtered.map(libCardHtml).join("");

  $$(".lib-thumb", box).forEach((img) => {
    img.addEventListener("error", () => { img.style.display = "none"; });
  });

  $$("[data-play]", box).forEach((btn) => {
    btn.addEventListener("click", async () => {
      const card = btn.closest(".lib-card");
      const holder = card.querySelector(".lib-player");
      const note = card.querySelector(".lib-note");
      if (!holder.hidden) {
        holder.hidden = true;
        if (holder._blobUrl) { try { URL.revokeObjectURL(holder._blobUrl); } catch { /* ignore */ } }
        holder._blobUrl = null;
        holder.innerHTML = "";
        return;
      }
      if (btn.dataset.busy === "1") return;
      btn.dataset.busy = "1";
      const label = btn.textContent;
      $$(".lib-player", box).forEach((p) => {
        p.hidden = true;
        if (p._blobUrl) { try { URL.revokeObjectURL(p._blobUrl); } catch { /* ignore */ } }
        p._blobUrl = null;
        p.innerHTML = "";
      });
      if (note) note.hidden = true;
      holder.hidden = false;
      holder.innerHTML = `<p class="player-note"><span class="spinner"></span><span>טוען את הקובץ…</span><b data-pct>0%</b><small data-meta></small></p>`;
      const playStarted = Date.now();
      try {
        const blob = await fetchMediaBlob(WORKER + btn.dataset.play, (got, total) => {
          const pct = holder.querySelector("[data-pct]");
          if (pct) pct.textContent = (total ? Math.round((got / total) * 100) : 0) + "%";
          const meta = holder.querySelector("[data-meta]");
          if (meta) {
            const { speed, eta } = progressStats(got, total, playStarted);
            meta.textContent = (speed ? `${humanSize(speed)}/שנייה` : "") +
              (eta ? ` · נותרו ~${humanTime(Math.round(eta))}` : "");
          }
        });
        const url = URL.createObjectURL(blob);
        holder._blobUrl = url;
        holder.innerHTML = btn.dataset.kind === "video"
          ? `<video controls autoplay playsinline src="${url}"></video>`
          : `<audio controls autoplay src="${url}"></audio>`;
      } catch (err) {
        holder.hidden = true;
        holder.innerHTML = "";
        if (note) { note.hidden = false; note.textContent = "⚠️ " + ((err && err.message) || "הטעינה נכשלה"); }
      } finally {
        btn.dataset.busy = "";
        btn.textContent = label;
      }
    });
  });

  $$("[data-dlib]", box).forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (btn.dataset.busy === "1") return;
      btn.dataset.busy = "1";
      const label = btn.textContent;
      const card = btn.closest(".lib-card");
      const note = card && card.querySelector(".lib-note");
      const startedAt = Date.now();
      btn.textContent = "מוריד… 0%";
      try {
        const blob = await fetchMediaBlob(WORKER + btn.dataset.dlib, (got, total) => {
          const pct = total ? Math.round((got / total) * 100) : 0;
          const { speed, eta } = progressStats(got, total, startedAt);
          btn.textContent = "מוריד… " + pct + "%" + (speed ? ` · ${humanSize(speed)}/שנייה` : "");
          if (note) {
            note.hidden = false;
            note.textContent = `מוריד ${humanSize(got)} מתוך ${humanSize(total)}` +
              (eta ? ` · נותרו ~${humanTime(Math.round(eta))}` : "");
          }
        });
        triggerSave(blob, btn.dataset.file || "media-center");
        if (note) { note.hidden = false; note.textContent = "✅ הקובץ ירד למחשב"; }
      } catch (err) {
        if (note) { note.hidden = false; note.textContent = "⚠️ " + ((err && err.message) || "ההורדה נכשלה"); }
        toast((err && err.message) || "ההורדה נכשלה", "err", 7000);
      } finally {
        btn.dataset.busy = "";
        btn.textContent = label;
      }
    });
  });
}

async function loadLibrary() {
  const box = $("#library");
  const hint = $("#folderHint");
  if (!box) return;
  if (hint) hint.textContent = "הקבצים האחרונים שהורדת (נשמרים כ-Release במאגר GitHub) — נגן או הורד מכאן";
  if (!state.library.length) {
    box.innerHTML = `<div class="empty" style="grid-column:1/-1"><p><span class="spinner"></span> טוען את הספרייה…</p></div>`;
  }

  let res;
  try {
    res = await api("/audio/library");
  } catch (err) {
    res = { ok: false, error: "לא ניתן להגיע לשרת. בדוק את החיבור." };
  }
  if (!res.ok) {
    box.innerHTML = `<div class="empty" style="grid-column:1/-1"><p>${escapeHtml(res.error || "לא הצלחתי לטעון את הספרייה")}</p></div>`;
    return;
  }
  state.library = res.items || [];
  renderLibrary();
}

/* --------------------------------------------------------- אבחון */

async function loadDiagnostics() {
  const summary = $("#diagSummary");
  if (!summary) return;
  summary.className = "diag-summary";
  summary.innerHTML = `<h4><span class="spinner"></span> בודק את המערכת…</h4>`;

  let res;
  try {
    res = await api("/audio/diagnostics");
  } catch (err) {
    res = { ok: false, error: "לא ניתן להגיע לשרת. בדוק את החיבור." };
  }
  state.diagnostics = res;

  if (!res.ok) {
    summary.className = "diag-summary banner err";
    summary.innerHTML = `<h4>⚠️ הבדיקה נכשלה</h4><p>${escapeHtml(res.error || "")}</p>`;
    return;
  }

  const cls = res.filter_detected ? "warn" : "ok";
  summary.className = "diag-summary banner " + cls;
  summary.innerHTML = `
    <h4>${res.filter_detected ? "⚠️ זוהתה בעיה" : "✅ המערכת תקינה"}</h4>
    <p>${escapeHtml(res.summary_he || "")}</p>
    ${(res.advice_he || []).length
      ? `<ul>${res.advice_he.map((a) => `<li>${escapeHtml(a)}</li>`).join("")}</ul>` : ""}
    ${res.remote
      ? `<p style="margin-top:12px">
           <strong>סוכן ההורדה:</strong>
           ${res.remote.online ? "מחובר ✓" : `לא זמין — ${escapeHtml(res.remote.detail || "")}`}
           <span style="direction:ltr;display:inline-block;font-size:.8rem;color:var(--text-faint)">(${escapeHtml(res.remote.url || "")})</span>
         </p>` : ""}`;

  $("#diagHosts").innerHTML = (res.hosts || []).map((h) => {
    const st = h.status === "ok" ? "ok" : "blocked";
    const label = st === "ok" ? "זמין" : "חסום";
    return `<div class="host-card ${st}">
      <div class="host-head">
        <span class="host-name">${escapeHtml(h.host)}</span>
        <span style="display:flex;align-items:center;gap:7px;font-size:.76rem;color:var(--text-dim)">
          ${label}<span class="dot-status ${st}"></span>
        </span>
      </div>
      <p class="host-purpose">${escapeHtml(h.purpose)}</p>
      <p class="host-detail">
        ${h.http ? `HTTP: <code>${escapeHtml(String(h.http))}</code>${h.ms ? ` · ${escapeHtml(String(h.ms))}ms` : ""}<br>` : ""}
        ${h.error ? escapeHtml(h.error) : ""}
      </p>
    </div>`;
  }).join("");

  const agent = res.agent || {};
  $("#diagSystem").innerHTML = `
    <div class="sys-card"><span>מנוע ההמרה</span><strong>ffmpeg ✓</strong></div>
    <div class="sys-card"><span>סוכן ההורדה</span><strong>${agent.ready ? "GitHub Actions ✓" : "לא מחובר"}</strong></div>
    <div class="sys-card"><span>מאגר הסוכן</span><strong>${escapeHtml(agent.repo || "—")}</strong></div>
    <div class="sys-card"><span>מצב האתר</span><strong>סטטי (GitHub Pages)</strong></div>`;
}

/* ---------------------------------------------------------- הפעלה */

function init() {
  applyStoredPrefs();
  initTheme();
  initTabs();
  initSettings();
  loadJobs();

  const input = $("#urlInput");
  const clearBtn = $("#urlClear");
  const syncClear = () => { if (clearBtn) clearBtn.hidden = !input.value.trim(); };
  try {
    const last = localStorage.getItem(LAST_URL_KEY);
    if (last && !input.value) input.value = last;
  } catch { /* ignore */ }
  syncClear();
  input.addEventListener("input", () => { setUrlError(""); syncClear(); });
  if (clearBtn) {
    clearBtn.addEventListener("click", () => {
      input.value = "";
      try { localStorage.removeItem(LAST_URL_KEY); } catch { /* ignore */ }
      setUrlError("");
      syncClear();
      input.focus();
    });
  }

  $("#urlForm").addEventListener("submit", (e) => {
    e.preventDefault();
    analyze(input.value.trim());
  });

  $("#pasteBtn").addEventListener("click", async () => {
    try {
      const text = await navigator.clipboard.readText();
      input.value = (text || "").trim();
      syncClear();
      analyze(text.trim());
    } catch {
      toast("הדפדפן לא אפשר קריאה מהלוח — הדבק ידנית", "warn");
    }
  });

  $$("[data-sample]").forEach((el) => {
    el.addEventListener("click", () => {
      input.value = el.dataset.sample;
      syncClear();
      analyze(el.dataset.sample);
    });
  });

  const batchToggle = $("#batchToggle");
  if (batchToggle) {
    batchToggle.addEventListener("click", () => {
      const panel = $("#batchPanel");
      if (!panel) return;
      const open = panel.hidden;
      panel.hidden = !open;
      batchToggle.setAttribute("aria-expanded", open ? "true" : "false");
      if (open) { const ta = $("#batchInput"); if (ta) ta.focus(); }
    });
  }
  const batchStart = $("#batchStart");
  if (batchStart) batchStart.addEventListener("click", startBatch);
  const downloadAllBtn = $("#downloadAllReady");
  if (downloadAllBtn) downloadAllBtn.addEventListener("click", downloadAllReady);

  $("#clearFinished").addEventListener("click", () => {
    let removed = 0;
    Array.from(state.jobs.values()).forEach((job) => {
      if (["done", "error", "cancelled"].includes(job.state)) {
        stopPolling(job.id);
        if (job.blobUrl) { try { URL.revokeObjectURL(job.blobUrl); } catch { /* ignore */ } }
        state.jobs.delete(job.id);
        removed += 1;
      }
    });
    saveJobs();
    renderQueue();
    toast(`נוקו ${removed} משימות`);
  });

  $("#howBtn").addEventListener("click", () => openSettingsModal());
  $("#refreshLib").addEventListener("click", loadLibrary);
  $("#rerunDiag").addEventListener("click", () => loadDiagnostics());

  const search = $("#libSearch");
  if (search) {
    search.addEventListener("input", () => {
      state.libQuery = search.value || "";
      renderLibrary();
    });
  }

  // שעון חי עדכון לזמן המשוער שנותר ולמהירות של המשימות הפעילות בתור
  setInterval(() => {
    state.jobs.forEach((job) => {
      if (job.state !== "running" && job.state !== "queued") return;
      const card = cardFor(job);
      const el = card && card.querySelector("[data-eta]");
      if (el) el.textContent = etaLine(job);
    });
  }, 1000);

  (async () => {
    await loadConfig();
    renderQueue();
    state.jobs.forEach((job) => {
      if (!["done", "error", "cancelled"].includes(job.state)) schedulePoll(job.id, 500);
    });
  })();
}

document.addEventListener("DOMContentLoaded", init);
