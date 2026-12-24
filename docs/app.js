/* ==========================================================================
   אולפן השמע — לוגיקת הממשק (גרסת האתר החי)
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

function toast(message, kind = "ok", ms = 4200) {
  const el = document.createElement("div");
  el.className = "toast " + kind;
  el.innerHTML = `<span>${kind === "ok" ? "✅" : kind === "err" ? "⚠️" : "ℹ️"}</span><span>${escapeHtml(message)}</span>`;
  $("#toasts").appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transform = "translateX(-24px)";
    setTimeout(() => el.remove(), 300);
  }, ms);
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

function initTheme() {
  const saved = localStorage.getItem("theme");
  const theme = saved || "dark";
  document.documentElement.setAttribute("data-theme", theme);
  $("#themeBtn").addEventListener("click", () => {
    const next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", next);
    localStorage.setItem("theme", next);
  });
}

function initTabs() {
  $$(".tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      const name = tab.dataset.tab;
      $$(".tab").forEach((t) => t.classList.toggle("is-active", t === tab));
      $$(".tab-panel").forEach((p) => p.classList.toggle("is-active", p.id === "tab-" + name));
      if (name === "library") loadLibrary();
      if (name === "diagnostics") loadDiagnostics();
    });
  });
}

/* --------------------------------------------------- חלון "איך זה עובד" */

let openSettingsModal = () => {};

function initSettings() {
  const modal = $("#settingsModal");
  const open = () => { fillSettings(); modal.classList.add("is-open"); };
  const close = () => modal.classList.remove("is-open");
  openSettingsModal = open;

  $("#settingsBtn").addEventListener("click", open);
  $("#closeSettings").addEventListener("click", close);
  $("#cancelSettings").addEventListener("click", close);
  modal.addEventListener("click", (e) => { if (e.target === modal) close(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); });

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
  const formats = state.config?.formats || [];
  const qualities = state.config?.qualities || [];
  const videoQualities = state.config?.video_qualities || FALLBACK_CONFIG.video_qualities;
  if (modeSel && !modeSel.options.length) {
    modeSel.innerHTML = modes.map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.label)}</option>`).join("");
  }
  if (!fmtSel.options.length) {
    fmtSel.innerHTML = formats.map((f) => `<option value="${escapeHtml(f.id)}">${escapeHtml(f.label)}</option>`).join("");
  }
  if (!qSel.options.length) {
    qSel.innerHTML = qualities.map((q) => `<option value="${escapeHtml(q.id)}">${escapeHtml(q.label)}</option>`).join("");
  }
  if (vhSel && !vhSel.options.length) {
    vhSel.innerHTML = videoQualities.map((v) => `<option value="${escapeHtml(v.id)}">${escapeHtml(v.label)}</option>`).join("");
  }
  if (modeSel) modeSel.value = state.mode;
  fmtSel.value = state.formats;
  qSel.value = state.quality;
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
  const formats = state.config?.formats || [];
  const qualities = state.config?.qualities || [];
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
}

function renderBanner() {
  const banner = $("#banner");
  const cfg = state.config;
  if (!cfg) return;

  if (cfg.unreachable) {
    banner.className = "banner err";
    banner.innerHTML = `
      <span class="banner-ic">📡</span>
      <div>
        <h4>לא הצלחתי להתחבר לשרת הממסר</h4>
        <p>בדוק את החיבור לרשת ונסה שוב. האתר עצמו נטען (הוא סטטי), אבל ההורדות
           דורשות את <code>audio-studio.master-bot.workers.dev</code>.</p>
      </div>`;
    banner.classList.remove("hidden");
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

async function analyze(url) {
  if (!url) { toast("הדבק קישור של יוטיוב", "warn"); return; }
  if (!/youtube\.com|youtu\.be/.test(url)) { toast("זה לא נראה כמו קישור של יוטיוב", "warn"); return; }

  const btn = $("#analyzeBtn");
  btn.disabled = true;
  btn.textContent = "בודק…";

  let res;
  try {
    res = await api("/audio/info?v=" + encodeURIComponent(url));
  } catch (err) {
    res = { error: "לא ניתן להגיע לשרת. בדוק את החיבור ונסה שוב." };
  }

  btn.disabled = false;
  btn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg> בדוק קישור`;

  if (res.error || !res.ok) {
    toast("לא הצלחתי לקרוא את הסרטון", "err");
    const pv = $("#preview");
    pv.className = "preview";
    pv.innerHTML = `<div style="grid-column:1/-1">
      <h3 style="color:var(--danger)">שגיאה בשליפת הפרטים</h3>
      <pre class="job-error">${escapeHtml(res.error || "שגיאה לא ידועה")}</pre>
      <p class="hint">נסה שוב, או עבור ללשונית "אבחון רשת" כדי לראות מה קורה.</p>
    </div>`;
    return;
  }

  state.info = res.info;
  state.analyzedUrl = url;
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
      <h3>${escapeHtml(info.title)}</h3>
      <p class="preview-meta">
        ${info.uploader ? `<span>${escapeHtml(info.uploader)}</span><span class="sep">•</span>` : ""}
        ${info.view_count ? `<span>${Number(info.view_count).toLocaleString("he-IL")} צפיות</span><span class="sep">•</span>` : ""}
        ${info.duration ? `<span>${escapeHtml(info.duration_text || humanTime(info.duration))}</span><span class="sep">•</span>` : ""}
        <span class="badge-soft">${info.client_used === "oembed" ? "oEmbed" : "YouTube"}</span>
      </p>

      <div class="controls">
        <div class="control-group">
          <label>מה מורידים</label>
          <div class="segmented" id="modeSeg"></div>
        </div>
        <div class="control-group" data-group="audio">
          <label>פורמט</label>
          <div class="segmented" id="formatSeg"></div>
        </div>
        <div class="control-group" data-group="audio">
          <label>איכות</label>
          <div class="segmented" id="qualitySeg"></div>
        </div>
        <div class="control-group" data-group="video" hidden>
          <label>איכות הווידאו</label>
          <div class="segmented" id="videoQualitySeg"></div>
        </div>
      </div>

      <p class="hint mode-hint" id="modeHint"></p>

      <div class="preview-actions">
        <button class="primary-btn big" id="downloadBtn">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M7 10l5 5 5-5"/><path d="M12 15V3"/></svg>
          הכן את הקובץ
        </button>
      </div>
    </div>`;

  renderSegments();
  const hintEl = $("#modeHint");
  if (hintEl) {
    hintEl.textContent = state.mode === "video"
      ? "הסרטון יורד כקובץ MP4 עם קול, באיכות שתבחר. אחרי שהוא מוכן אפשר לצפות בו ישר בדף או להוריד למחשב."
      : "השמע יורד בפורמט ובאיכות שתבחר. אחרי שהוא מוכן אפשר להאזין לו ישר בדף או להוריד למחשב.";
  }
  $("#downloadBtn").addEventListener("click", startDownload);
}

/* ----------------------------------------------------------- הורדה */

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
  btn.disabled = true;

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

  btn.disabled = false;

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
  toast("ההורדה נשלחה לסוכן ה-GitHub — זה לוקח דקה או שתיים");
  schedulePoll(job.id, 1200);

  const queue = $("#queue");
  if (queue && queue.scrollIntoView) queue.scrollIntoView({ behavior: "smooth", block: "start" });
}

function showErrorBanner(message) {
  const banner = $("#banner");
  banner.className = "banner err";
  banner.innerHTML = `<span class="banner-ic">⚠️</span><div>
    <h4>ההורדה לא התחילה</h4><pre class="job-error" style="margin-top:8px">${escapeHtml(message)}</pre>
  </div>`;
  banner.classList.remove("hidden");
}

/* ------------------------------------------------------- שמירה וטעינה */

function saveJobs() {
  try {
    const list = Array.from(state.jobs.values()).slice(-40);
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
    job.state = st.state;
    job.phase = st.phase || job.phase;
    job.percent = Number(st.percent) || 0;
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
      // האתר בודק כל 2.5 שניות — הריצה מתחילה תוך שניות והתשובה קלה
      schedulePoll(jobId, 2500);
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

function renderQueue() {
  const queue = $("#queue");
  const jobs = Array.from(state.jobs.values())
    .sort((a, b) => (b.created_at || 0) - (a.created_at || 0));

  $("#queueCounter").textContent = String(jobs.length);

  if (!jobs.length) {
    queue.innerHTML = `<div class="empty">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M9 18V5l10-2v13"/><circle cx="6.5" cy="18" r="3"/><circle cx="16.5" cy="16" r="3"/></svg>
      <p>אין הורדות עדיין. הדבק קישור כדי להתחיל.</p></div>`;
    return;
  }

  queue.innerHTML = jobs.map(jobCard).join("");

  jobs.forEach((job) => {
    const root = document.getElementById("job-" + job.id);
    if (!root) return;
    const cancel = root.querySelector("[data-act=cancel]");
    const del = root.querySelector("[data-act=delete]");
    const retry = root.querySelector("[data-act=retry]");
    if (cancel) cancel.addEventListener("click", () => cancelJob(job.id));
    if (del) del.addEventListener("click", () => deleteJob(job.id));
    if (retry) retry.addEventListener("click", () => retryJob(job.id));
  });
}

function jobCard(job) {
  const active = job.state === "running" || job.state === "queued";
  const indeterminate = active && (!job.percent || job.percent <= 0);
  const isVideo = job.kind === "video" || String(job.format || "").toLowerCase() === "mp4";
  const badgeMode = `<span class="badge remote">סוכן GitHub</span>`;

  const stateBadge = {
    done: `<span class="badge done">הושלם</span>`,
    error: `<span class="badge err">נכשל</span>`,
    cancelled: `<span class="badge err">בוטל</span>`,
  }[job.state] || "";

  const fileUrl = `${WORKER}/audio/file?id=${encodeURIComponent(job.id)}`;
  const streamUrl = `${WORKER}/audio/stream?id=${encodeURIComponent(job.id)}`;

  const qualityText = isVideo
    ? `MP4${job.height ? " · " + job.height + "p" : ""}`
    : `${escapeHtml((job.format || "").toUpperCase())}${job.quality ? " · " + escapeHtml(job.quality) + " kbps" : ""}`;

  const player = isVideo
    ? `<video class="job-video" controls preload="metadata" playsinline src="${streamUrl}"></video>`
    : `<audio controls preload="metadata" src="${streamUrl}"></audio>`;

  return `
  <div class="job state-${job.state}" id="job-${escapeHtml(job.id)}">
    <div class="job-top">
      ${job.video_id
        ? `<img class="job-thumb" alt="" src="${WORKER}/audio/thumb?v=${encodeURIComponent(job.video_id)}">`
        : `<div class="job-thumb"></div>`}
      <div class="job-main">
        <p class="job-title">${escapeHtml(job.title || job.message || "מכין את ההורדה…")}</p>
        <p class="job-sub">
          ${badgeMode}${stateBadge}
          ${isVideo ? `<span class="badge video">וידאו</span>` : ""}
          ${job.uploader ? `<span>${escapeHtml(job.uploader)}</span>` : ""}
          <span>${qualityText}</span>
          ${job.size_text && job.size_text !== "—" ? `<span>${escapeHtml(job.size_text)}</span>` : ""}
        </p>
      </div>
    </div>

    ${active ? `<div class="progress ${indeterminate ? "indeterminate" : ""}">
        <div class="progress-fill" style="width:${indeterminate ? 38 : (job.percent || 0)}%"></div>
      </div>` : ""}

    ${active || job.message ? `<p class="job-msg">
        <span>${escapeHtml(job.message || "")}</span>
        <span>${active && job.percent ? Math.round(job.percent) + "%" : ""}</span>
      </p>` : ""}

    ${job.error ? `<pre class="job-error">${escapeHtml(job.error)}${job.detail ? "\n" + escapeHtml(job.detail) : ""}</pre>` : ""}

    ${job.state === "done" ? player : ""}

    <div class="job-actions">
      ${job.state === "done"
        ? `<a class="primary-btn" style="text-decoration:none" href="${fileUrl}">⬇ הורד למחשב</a>
           <a class="ghost-btn" style="text-decoration:none" href="${streamUrl}" target="_blank" rel="noopener">${isVideo ? "פתיחה בנגן מלא" : "האזנה בכרטיסייה"}</a>`
        : ""}
      ${job.state === "error" ? `<button class="ghost-btn" data-act="retry">נסה שוב</button>` : ""}
      ${active ? `<button class="ghost-btn" data-act="cancel">בטל</button>` : ""}
      ${!active ? `<button class="ghost-btn" data-act="delete">הסר</button>` : ""}
    </div>
  </div>`;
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
  toast("ניסיון חוזר נשלח לסוכן ה-GitHub — זה לוקח דקה או שתיים");
  schedulePoll(next.id, 1200);
}

/* --------------------------------------------------------- ספרייה */

async function loadLibrary() {
  const box = $("#library");
  const hint = $("#folderHint");
  if (hint) hint.textContent = "הקבצים האחרונים שהורדת (נשמרים כ-Release במאגר GitHub) — נגן או הורד מכאן";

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

  const items = res.items || [];
  if (!items.length) {
    box.innerHTML = `<div class="empty" style="grid-column:1/-1"><p>עדיין אין קבצים. הורד שיר ראשון והספרייה תתמלא.</p></div>`;
    return;
  }

  box.innerHTML = items.map((it) => {
    const video = it.kind === "video" || String(it.format || "").toLowerCase() === "mp4";
    const qualityText = video
      ? `MP4${it.height ? " · " + it.height + "p" : ""}`
      : `${escapeHtml(String(it.format || "").toUpperCase())}${it.quality ? " · " + escapeHtml(it.quality) + " kbps" : ""}`;
    return `
    <div class="lib-card">
      <p class="lib-name" title="${escapeHtml(it.title)}">${escapeHtml(it.title)}</p>
      <p class="lib-meta">
        <span>${qualityText}</span>
        <span>·</span>
        <span>${humanSize(it.size)}</span>
        <span>·</span>
        <span>${it.modified ? new Date(it.modified * 1000).toLocaleDateString("he-IL") : ""}</span>
      </p>
      <div class="lib-actions">
        <button class="ghost-btn small" data-play="${escapeHtml(it.stream || "")}" data-kind="${video ? "video" : "audio"}">${video ? "צפה" : "נגן"}</button>
        <a class="ghost-btn small" style="text-decoration:none" href="${WORKER}${escapeHtml(it.url || "")}">⬇ הורד</a>
      </div>
      <div class="lib-player" hidden></div>
    </div>`;
  }).join("");

  $$("[data-play]", box).forEach((btn) => {
    btn.addEventListener("click", () => {
      const card = btn.closest(".lib-card");
      const holder = card.querySelector(".lib-player");
      if (!holder.hidden) {
        holder.hidden = true;
        holder.innerHTML = "";
        return;
      }
      $$(".lib-player", box).forEach((p) => { p.hidden = true; p.innerHTML = ""; });
      const src = WORKER + btn.dataset.play;
      holder.innerHTML = btn.dataset.kind === "video"
        ? `<video controls autoplay playsinline src="${src}"></video>`
        : `<audio controls autoplay src="${src}"></audio>`;
      holder.hidden = false;
    });
  });
}

/* --------------------------------------------------------- אבחון */

async function loadDiagnostics(force = false) {
  let res;
  try {
    res = await api("/audio/diagnostics");
  } catch (err) {
    res = { ok: false, error: "לא ניתן להגיע לשרת. בדוק את החיבור." };
  }
  state.diagnostics = res;

  if (!res.ok) {
    $("#diagSummary").className = "diag-summary banner err";
    $("#diagSummary").innerHTML = `<h4>⚠️ הבדיקה נכשלה</h4><p>${escapeHtml(res.error || "")}</p>`;
    return;
  }

  const cls = res.filter_detected ? "warn" : "ok";
  $("#diagSummary").className = "diag-summary banner " + cls;
  $("#diagSummary").innerHTML = `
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

  $("#urlForm").addEventListener("submit", (e) => {
    e.preventDefault();
    analyze($("#urlInput").value.trim());
  });

  $("#pasteBtn").addEventListener("click", async () => {
    try {
      const text = await navigator.clipboard.readText();
      $("#urlInput").value = text.trim();
      analyze(text.trim());
    } catch {
      toast("הדפדפן לא אפשר קריאה מהלוח — הדבק ידנית", "warn");
    }
  });

  $$("[data-sample]").forEach((el) => {
    el.addEventListener("click", () => {
      $("#urlInput").value = el.dataset.sample;
      analyze(el.dataset.sample);
    });
  });

  $("#clearFinished").addEventListener("click", () => {
    let removed = 0;
    Array.from(state.jobs.values()).forEach((job) => {
      if (["done", "error", "cancelled"].includes(job.state)) {
        stopPolling(job.id);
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
  $("#rerunDiag").addEventListener("click", () => loadDiagnostics(true));

  (async () => {
    await loadConfig();
    renderQueue();
    state.jobs.forEach((job) => {
      if (!["done", "error", "cancelled"].includes(job.state)) schedulePoll(job.id, 500);
    });
  })();
}

document.addEventListener("DOMContentLoaded", init);
