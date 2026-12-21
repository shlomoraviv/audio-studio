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
    }
  } catch { /* localStorage לא זמין — נשארים בברירת מחדל */ }
}

function saveStoredPrefs() {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ format: state.formats, quality: state.quality }));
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
    const fmt = $("#setDefaultFormat").value;
    const q = $("#setDefaultQuality").value;
    if (fmt) state.formats = fmt;
    if (q) state.quality = q;
    saveStoredPrefs();
    toast("ההעדפות נשמרו");
    close();
    renderSegments();
  });
}

function fillSettings() {
  const fmtSel = $("#setDefaultFormat");
  const qSel = $("#setDefaultQuality");
  const formats = state.config?.formats || [];
  const qualities = state.config?.qualities || [];
  if (!fmtSel.options.length) {
    fmtSel.innerHTML = formats.map((f) => `<option value="${escapeHtml(f.id)}">${escapeHtml(f.label)}</option>`).join("");
  }
  if (!qSel.options.length) {
    qSel.innerHTML = qualities.map((q) => `<option value="${escapeHtml(q.id)}">${escapeHtml(q.label)}</option>`).join("");
  }
  fmtSel.value = state.formats;
  qSel.value = state.quality;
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

  const fmtBox = $("#formatSeg");
  if (fmtBox) {
    fmtBox.innerHTML = "";
    formats.forEach((f) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = f.label;
      b.className = f.id === state.formats ? "is-active" : "";
      b.addEventListener("click", () => { state.formats = f.id; renderSegments(); });
      fmtBox.appendChild(b);
    });
  }

  const qBox = $("#qualitySeg");
  if (qBox) {
    qBox.innerHTML = "";
    qualities.forEach((q) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = q.label;
      b.className = q.id === state.quality ? "is-active" : "";
      b.addEventListener("click", () => { state.quality = q.id; renderSegments(); });
      qBox.appendChild(b);
    });
  }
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
        <div class="control-group"><label>פורמט</label><div class="segmented" id="formatSeg"></div></div>
        <div class="control-group"><label>איכות</label><div class="segmented" id="qualitySeg"></div></div>
      </div>

      <div class="preview-actions">
        <button class="primary-btn big" id="downloadBtn">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M7 10l5 5 5-5"/><path d="M12 15V3"/></svg>
          הורד עכשיו
        </button>
      </div>
    </div>`;

  renderSegments();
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
    title: state.info?.title || "",
    uploader: state.info?.uploader || "",
    duration: state.info?.duration || 0,
    video_id: res.job.video_id || state.info?.video_id || "",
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
    if (cancel) cancel.addEventListener("click", () => cancelJob(job.id));
    if (del) del.addEventListener("click", () => deleteJob(job.id));
  });
}

function jobCard(job) {
  const active = job.state === "running" || job.state === "queued";
  const indeterminate = active && (!job.percent || job.percent <= 0);
  const badgeMode = `<span class="badge remote">סוכן GitHub</span>`;

  const stateBadge = {
    done: `<span class="badge done">הושלם</span>`,
    error: `<span class="badge err">נכשל</span>`,
    cancelled: `<span class="badge err">בוטל</span>`,
  }[job.state] || "";

  const fileUrl = `${WORKER}/audio/file?id=${encodeURIComponent(job.id)}`;
  const streamUrl = `${WORKER}/audio/stream?id=${encodeURIComponent(job.id)}`;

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
          ${job.uploader ? `<span>${escapeHtml(job.uploader)}</span>` : ""}
          <span>${escapeHtml((job.format || "").toUpperCase())}${job.quality ? " · " + escapeHtml(job.quality) + " kbps" : ""}</span>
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

    <div class="job-actions">
      ${job.state === "done"
        ? `<a class="primary-btn" style="text-decoration:none" href="${fileUrl}">⬇ הורד את הקובץ</a>
           <audio controls preload="none" src="${streamUrl}"></audio>`
        : ""}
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

  box.innerHTML = items.map((it) => `
    <div class="lib-card">
      <p class="lib-name" title="${escapeHtml(it.title)}">${escapeHtml(it.title)}</p>
      <p class="lib-meta">
        <span>${escapeHtml(String(it.format || "").toUpperCase())}${it.quality ? " · " + escapeHtml(it.quality) + " kbps" : ""}</span>
        <span>·</span>
        <span>${humanSize(it.size)}</span>
        <span>·</span>
        <span>${it.modified ? new Date(it.modified * 1000).toLocaleDateString("he-IL") : ""}</span>
      </p>
      <div class="lib-actions">
        <button class="ghost-btn small" data-play="${escapeHtml(it.stream || "")}">נגן</button>
        <a class="ghost-btn small" style="text-decoration:none" href="${WORKER}${escapeHtml(it.url || "")}">⬇ הורד</a>
      </div>
      <div class="lib-player" hidden></div>
    </div>`).join("");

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
      holder.innerHTML = `<audio controls autoplay src="${WORKER}${btn.dataset.play}"></audio>`;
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
