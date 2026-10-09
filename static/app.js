/* ==========================================================================
   אולפן השמע — לוגיקת הממשק
   ========================================================================== */
"use strict";

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const state = {
  config: null,
  info: null,
  formats: "mp3",
  quality: "192",
  jobs: new Map(),
  streams: new Map(),
  analyzedUrl: "",
  diagnostics: null,
};

/* ---------------------------------------------------------------- עזר */

function humanSize(bytes) {
  if (!bytes) return "—";
  const units = ["B", "KB", "MB", "GB"];
  let n = bytes, i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return (i === 0 ? n.toFixed(0) : n.toFixed(1)) + " " + units[i];
}

function humanSpeed(bps) {
  return bps ? humanSize(bps) + "/s" : "";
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
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { error: text }; }
  if (!res.ok && !data.error) data.error = `שגיאה ${res.status}`;
  return data;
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

/* --------------------------------------------------------- הגדרות */

function initSettings() {
  const modal = $("#settingsModal");
  const open = () => { fillSettings(); modal.classList.add("is-open"); };
  const close = () => modal.classList.remove("is-open");

  $("#settingsBtn").addEventListener("click", open);
  $("#closeSettings").addEventListener("click", close);
  $("#cancelSettings").addEventListener("click", close);
  modal.addEventListener("click", (e) => { if (e.target === modal) close(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); });

  $("#saveSettings").addEventListener("click", async () => {
    const payload = {
      remote_enabled: $("#setRemoteEnabled").checked,
      remote_url: $("#setRemoteUrl").value.trim(),
      auto_switch_remote: $("#setAutoRemote").checked,
      gh_enabled: $("#setGhEnabled").checked,
      gh_repo: $("#setGhRepo").value.trim(),
      cookie_file: $("#setCookieFile").value.trim(),
      proxy: $("#setProxy").value.trim(),
    };
    const token = $("#setRemoteToken").value.trim();
    if (token) payload.remote_token = token;
    const ghToken = $("#setGhToken").value.trim();
    if (ghToken) payload.gh_token = ghToken;

    const res = await api("/api/settings", { method: "POST", body: JSON.stringify(payload) });
    if (res.ok) {
      toast("ההגדרות נשמרו");
      close();
      await loadConfig();
      await loadDiagnostics();
    } else {
      toast(res.error || "שמירה נכשלה", "err");
    }
  });

  // קריאת פרטי החשבון מ-gh CLI המקומי — רק בלחיצה מפורשת
  $("#ghDiscover").addEventListener("click", async () => {
    setGhStatus("קורא את פרטי החשבון מ-gh CLI…", "");
    const res = await api("/api/gh/discover", { method: "POST" });
    if (res.ok) {
      $("#setGhEnabled").checked = true;
      if (res.repo) $("#setGhRepo").value = res.repo;
      $("#setGhToken").value = "";
      setGhStatus(
        `נמצא חשבון: ${res.login || "?"}\nמאגר: ${res.repo || "לא נבחר"}\n` +
        `הטוקן נשמר מקומית ולא נשלח לדפדפן.`, "ok");
      await loadConfig();
    } else {
      setGhStatus(res.error || "לא הצלחתי לקרוא את החשבון", "err");
    }
  });

  $("#ghTest").addEventListener("click", async () => {
    setGhStatus("בודק את החיבור ל-GitHub…", "");
    const repo = $("#setGhRepo").value.trim();
    const token = $("#setGhToken").value.trim();
    // שומרים קודם, כדי שהבדיקה תרוץ על מה שמופיע בשדות
    await api("/api/settings", {
      method: "POST",
      body: JSON.stringify({
        gh_repo: repo,
        gh_enabled: $("#setGhEnabled").checked,
        ...(token ? { gh_token: token } : {}),
      }),
    });
    const res = await api("/api/gh/status");
    if (res.ok) {
      setGhStatus(
        `החיבור תקין ✅\nמאגר: ${res.repo}${res.private ? " (פרטי)" : ""}\n` +
        `workflow: ${res.workflow} — ${res.workflow_state || "?"}` +
        (state.config?.has_gh_token ? "\nטוקן: שמור" : ""),
        "ok");
    } else {
      setGhStatus(res.error || "החיבור נכשל", "err");
    }
  });
}

function setGhStatus(text, kind) {
  const el = $("#ghStatus");
  el.className = "gh-status" + (kind ? " " + kind : "");
  el.textContent = text;
}

function fillSettings() {
  const s = state.config?.settings || {};
  const gh = state.config?.gh || {};
  $("#setRemoteEnabled").checked = !!s.remote_enabled;
  $("#setRemoteUrl").value = s.remote_url || "";
  $("#setAutoRemote").checked = s.auto_switch_remote !== false;
  $("#setCookieFile").value = s.cookie_file || "";
  $("#setProxy").value = s.proxy || "";
  $("#setRemoteToken").value = "";
  $("#setGhEnabled").checked = !!gh.enabled;
  $("#setGhRepo").value = gh.repo || "";
  $("#setGhToken").value = "";
  setGhStatus(
    state.config?.has_gh_token
      ? "טוקן GitHub שמור במחשב הזה. אם תשאיר את השדה ריק הוא יישמר כפי שהוא."
      : "",
    state.config?.has_gh_token ? "ok" : "");
}

/* --------------------------------------------------------- הגדרות כלליות */

async function loadConfig() {
  state.config = await api("/api/config");
  state.formats = state.config.settings?.default_format || "mp3";
  state.quality = state.config.settings?.default_quality || "192";
  renderSegments();
  renderBanner();
}

function renderSegments() {
  const fmtBox = $("#formatSeg");
  fmtBox.innerHTML = "";
  (state.config.formats || []).forEach((f) => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = f.label;
    b.className = f.id === state.formats ? "is-active" : "";
    b.addEventListener("click", () => { state.formats = f.id; renderSegments(); });
    fmtBox.appendChild(b);
  });

  const qBox = $("#qualitySeg");
  qBox.innerHTML = "";
  (state.config.qualities || []).forEach((q) => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = q.label;
    b.className = q.id === state.quality ? "is-active" : "";
    b.addEventListener("click", () => { state.quality = q.id; renderSegments(); });
    qBox.appendChild(b);
  });
}

function renderBanner() {
  const banner = $("#banner");
  const cfg = state.config;
  if (!cfg) return;

  if (!cfg.ffmpeg) {
    banner.className = "banner warn";
    banner.innerHTML = `
      <span class="banner-ic">🎛️</span>
      <div>
        <h4>המרת פורמט לא זמינה</h4>
        <p>לא נמצא ffmpeg, ולכן אי אפשר להמיר ל-MP3. אפשר להוריד M4A ישירות,
           או להתקין ffmpeg כדי לפתוח את כל הפורמטים.</p>
      </div>`;
    banner.classList.remove("hidden");
    return;
  }

  if (cfg.filter_detected) {
    const remoteReady = cfg.settings?.remote_enabled && cfg.settings?.remote_url;
    const ghReady = !!cfg.gh?.ready;
    let advice;
    if (ghReady) {
      advice = "סוכן ה-GitHub מוגדר — ההורדות יעברו אליו אוטומטית.";
    } else if (remoteReady) {
      advice = "הסוכן המרוחק מוגדר — ההורדות יעברו אליו אוטומטית.";
    } else if (cfg.has_gh_token && cfg.gh?.repo) {
      advice = "כמעט מוכן: הפעל את סוכן ה-GitHub בהגדרות.";
    } else {
      advice = "כדי לעקוף את זה, הפעל בהגדרות את סוכן ה-GitHub — " +
               "הוא לא ״נרדם״ כמו שרת חינמי. (לחלופין: חבר את המחשב לרשת אחרת.)";
    }
    banner.className = "banner warn";
    banner.innerHTML = `
      <span class="banner-ic">🛡️</span>
      <div>
        <h4>זוהה מסנן תוכן ברשת שלך</h4>
        <p>הרשת מחליפה את המדיה של יוטיוב, ולכן הורדה ישירה תחזיר קובץ ריק.
           ${advice}</p>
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

  const res = await api("/api/analyze", { method: "POST", body: JSON.stringify({ url }) });

  btn.disabled = false;
  btn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg> בדוק קישור`;

  if (res.error || !res.ok) {
    toast("לא הצלחתי לקרוא את הסרטון", "err");
    const pv = $("#preview");
    pv.classList.remove("hidden");
    pv.innerHTML = `<div style="grid-column:1/-1">
      <h3 style="color:var(--danger)">שגיאה בשליפת הפרטים</h3>
      <pre class="job-error">${escapeHtml(res.error || "שגיאה לא ידועה")}</pre>
      <p class="hint">נסה שוב, או עבור ללשונית "אבחון רשת" כדי לראות מה חסום.</p>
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
  pv.className = "preview";
  pv.innerHTML = `
    <div class="preview-thumb">
      <img id="pvThumb" alt="" src="/api/thumb?v=${encodeURIComponent(info.video_id)}">
      <span class="preview-dur">${escapeHtml(info.duration_text)}</span>
    </div>
    <div class="preview-body">
      <h3>${escapeHtml(info.title)}</h3>
      <p class="preview-meta">
        ${info.uploader ? `<span>${escapeHtml(info.uploader)}</span><span class="sep">•</span>` : ""}
        ${info.view_count ? `<span>${Number(info.view_count).toLocaleString("he-IL")} צפיות</span><span class="sep">•</span>` : ""}
        ${info.is_playlist ? `<span class="badge-soft">רשימה · ${info.entries} שירים</span>` : ""}
        <span class="badge-soft">חולץ עם ${escapeHtml(info.client_used || "—")}</span>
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
        <button class="ghost-btn" id="formatsBtn">הצג פורמטים זמינים</button>
      </div>
      <div id="formatsBox" class="formats hidden"></div>
    </div>`;

  renderSegments();
  $("#downloadBtn").addEventListener("click", startDownload);
  $("#formatsBtn").addEventListener("click", loadFormats);
}

async function loadFormats() {
  const box = $("#formatsBox");
  if (!box.classList.contains("hidden")) { box.classList.add("hidden"); return; }
  box.classList.remove("hidden");
  box.innerHTML = `<div style="padding:16px;color:var(--text-faint);font-size:.83rem">טוען…</div>`;
  const res = await api("/api/analyze", {
    method: "POST",
    body: JSON.stringify({ url: state.analyzedUrl, formats_only: true }),
  });
  const rows = res.formats || [];
  if (!rows.length) {
    box.innerHTML = `<div style="padding:16px;color:var(--text-faint);font-size:.83rem">
      לא הצלחתי לשלוף פורמטים. זה קורה כשרשת מסננת את יוטיוב.</div>`;
    return;
  }
  box.innerHTML = `<table><thead><tr>
      <th>מזהה</th><th>סוג</th><th>קודק</th><th>קצב</th><th>גודל</th>
    </tr></thead><tbody>${rows.map((r) => `<tr>
      <td>${escapeHtml(r.format_id)}</td>
      <td>${r.audio_only ? "שמע בלבד" : "וידאו+שמע"}</td>
      <td>${escapeHtml(r.acodec || "—")}</td>
      <td>${r.abr ? Math.round(r.abr) + " kbps" : "—"}</td>
      <td>${humanSize(r.filesize)}</td>
    </tr>`).join("")}</tbody></table>`;
}

/* ----------------------------------------------------------- הורדה */

async function startDownload() {
  if (!state.analyzedUrl) return;
  const btn = $("#downloadBtn");
  btn.disabled = true;

  const res = await api("/api/jobs", {
    method: "POST",
    body: JSON.stringify({
      url: state.analyzedUrl,
      format: state.formats,
      quality: state.quality,
    }),
  });

  btn.disabled = false;

  if (res.error || !res.ok) {
    toast(res.error || "לא הצלחתי להתחיל הורדה", "err", 8000);
    showErrorBanner(res.error);
    return;
  }

  addJob(res.job);
  const MODE_LABEL = { github: "סוכן GitHub", remote: "סוכן מרוחק", local: "מקומי" };
  toast(`ההורדה נוספה לתור (${MODE_LABEL[res.job.mode] || res.job.mode})`);
}

function showErrorBanner(message) {
  const banner = $("#banner");
  banner.className = "banner err";
  banner.innerHTML = `<span class="banner-ic">⚠️</span><div>
    <h4>ההורדה לא התחילה</h4><pre class="job-error" style="margin-top:8px">${escapeHtml(message)}</pre>
  </div>`;
  banner.classList.remove("hidden");
}

/* ------------------------------------------------------- רינדור תור */

function addJob(job) {
  state.jobs.set(job.id, job);
  renderQueue();
  attachStream(job.id);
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
  const badgeMode = job.mode === "github"
    ? `<span class="badge remote">סוכן GitHub</span>`
    : job.mode === "remote"
      ? `<span class="badge remote">סוכן מרוחק</span>`
      : `<span class="badge local">מקומי</span>`;

  const stateBadge = {
    done: `<span class="badge done">הושלם</span>`,
    error: `<span class="badge err">נכשל</span>`,
    cancelled: `<span class="badge err">בוטל</span>`,
  }[job.state] || "";

  const speed = humanSpeed(job.speed);
  const eta = job.eta ? `· נותר ${humanTime(job.eta)}` : "";

  return `
  <div class="job state-${job.state}" id="job-${job.id}">
    <div class="job-top">
      ${job.video_id
        ? `<img class="job-thumb" alt="" src="/api/thumb?v=${encodeURIComponent(job.video_id)}">`
        : `<div class="job-thumb"></div>`}
      <div class="job-main">
        <p class="job-title">${escapeHtml(job.title || job.message || "מכין את ההורדה…")}</p>
        <p class="job-sub">
          ${badgeMode}${stateBadge}
          ${job.uploader ? `<span>${escapeHtml(job.uploader)}</span>` : ""}
          <span>${escapeHtml((job.audio_format || "").toUpperCase())} · ${escapeHtml(job.audio_quality || "")} kbps</span>
          ${job.size_text && job.size_text !== "—" ? `<span>${escapeHtml(job.size_text)}</span>` : ""}
        </p>
      </div>
    </div>

    ${active ? `<div class="progress ${indeterminate ? "indeterminate" : ""}">
        <div class="progress-fill" style="width:${indeterminate ? 38 : (job.percent || 0)}%"></div>
      </div>` : ""}

    ${active || job.message ? `<p class="job-msg">
        <span>${escapeHtml(job.message || "")}</span>
        <span>${active && job.percent ? Math.round(job.percent) + "%" : ""} ${speed} ${eta}</span>
      </p>` : ""}

    ${job.error ? `<pre class="job-error">${escapeHtml(job.error)}</pre>` : ""}

    <div class="job-actions">
      ${job.state === "done"
        ? `<a class="primary-btn" style="text-decoration:none" href="/api/jobs/${job.id}/file">⬇ הורד את הקובץ</a>
           <audio controls preload="none" src="/api/jobs/${job.id}/stream"></audio>`
        : ""}
      ${active ? `<button class="ghost-btn" data-act="cancel">בטל</button>` : ""}
      ${!active ? `<button class="ghost-btn" data-act="delete">הסר</button>` : ""}
    </div>
  </div>`;
}

/* ---------------------------------------------------- זרם התקדמות */

function attachStream(jobId) {
  if (state.streams.has(jobId)) return;
  const es = new EventSource(`/api/jobs/${jobId}/events`);

  es.onmessage = (event) => {
    try {
      const job = JSON.parse(event.data);
      state.jobs.set(job.id, job);
      renderQueue();
      if (["done", "error", "cancelled"].includes(job.state)) {
        closeStream(jobId);
        if (job.state === "done") toast(`הסתיים: ${job.title || job.filename}`, "ok", 6000);
        if (job.state === "error") toast("ההורדה נכשלה — לחץ על הפרטים בתור", "err", 7000);
      }
    } catch (err) { console.warn("bad event", err); }
  };

  es.onerror = () => {
    closeStream(jobId);
    const job = state.jobs.get(jobId);
    if (job && !["done", "error", "cancelled"].includes(job.state)) {
      setTimeout(() => refreshJob(jobId), 2000);
    }
  };

  state.streams.set(jobId, es);
}

function closeStream(jobId) {
  const es = state.streams.get(jobId);
  if (es) { es.close(); state.streams.delete(jobId); }
}

async function refreshJob(jobId) {
  const res = await api("/api/jobs");
  (res.jobs || []).forEach((j) => {
    if (j.id === jobId) {
      state.jobs.set(j.id, j);
      renderQueue();
    }
  });
}

async function cancelJob(id) {
  await api(`/api/jobs/${id}/cancel`, { method: "POST" });
  toast("ההורדה בוטלה", "warn");
}

async function deleteJob(id) {
  closeStream(id);
  state.jobs.delete(id);
  await api(`/api/jobs/${id}`, { method: "DELETE" });
  renderQueue();
}

/* --------------------------------------------------------- ספרייה */

async function loadLibrary() {
  const res = await api("/api/library");
  $("#folderHint").textContent = res.folder || "";
  const box = $("#library");
  const items = res.items || [];
  if (!items.length) {
    box.innerHTML = `<div class="empty" style="grid-column:1/-1"><p>עדיין אין קבצים בתיקיית ההורדות.</p></div>`;
    return;
  }
  box.innerHTML = items.map((it) => `
    <div class="lib-card">
      <p class="lib-name" title="${escapeHtml(it.name)}">${escapeHtml(it.name)}</p>
      <p class="lib-meta">
        <span>${humanSize(it.size)}</span>
        <span>·</span>
        <span>${new Date(it.modified * 1000).toLocaleDateString("he-IL")}</span>
      </p>
      <button class="ghost-btn small" data-file="${escapeHtml(it.name)}">נגן</button>
    </div>`).join("");

  $$("[data-file]", box).forEach((btn) => {
    btn.addEventListener("click", () => {
      window.open(`/api/library/${encodeURIComponent(btn.dataset.file)}`, "_blank");
    });
  });
}

/* --------------------------------------------------------- אבחון */

async function loadDiagnostics(force = false) {
  const res = await api("/api/diagnostics" + (force ? "?force=1" : ""));
  state.diagnostics = res;

  const cls = res.filter_detected ? "warn" : "ok";
  $("#diagSummary").className = "diag-summary banner " + cls;
  $("#diagSummary").innerHTML = `
    <h4>${res.filter_detected ? "⚠️ הרשת מסוננת" : "✅ הרשת פנויה"}</h4>
    <p>${escapeHtml(res.summary_he || "")}</p>
    ${(res.advice_he || []).length
      ? `<ul>${res.advice_he.map((a) => `<li>${escapeHtml(a)}</li>`).join("")}</ul>` : ""}
    ${res.remote
      ? `<p style="margin-top:12px">
           <strong>סוכן מרוחק:</strong>
           ${res.remote.enabled
             ? (res.remote.online ? "מחובר ✓" : `לא זמין — ${escapeHtml(res.remote.detail || "")}`)
             : "לא מוגדר"}
         </p>` : ""}`;

  $("#diagHosts").innerHTML = (res.hosts || []).map((h) => {
    const st = h.status;
    const label = st === "ok" ? "זמין" : st === "intercepted" ? "מיורט" : "חסום";
    return `<div class="host-card ${st}">
      <div class="host-head">
        <span class="host-name">${escapeHtml(h.host)}</span>
        <span style="display:flex;align-items:center;gap:7px;font-size:.76rem;color:var(--text-dim)">
          ${label}<span class="dot-status ${st}"></span>
        </span>
      </div>
      <p class="host-purpose">${escapeHtml(h.purpose)}</p>
      <p class="host-detail">
        ${h.resolved_ip ? `IP: <code>${escapeHtml(h.resolved_ip)}</code><br>` : ""}
        ${h.issuer ? `מנפיק התעודה: <code>${escapeHtml(h.issuer)}</code><br>` : ""}
        ${h.intercepted_by ? `<strong>מיורט על ידי: ${escapeHtml(h.intercepted_by)}</strong><br>` : ""}
        ${h.error ? escapeHtml(h.error) : ""}
      </p>
    </div>`;
  }).join("");

  const tls = state.config?.tls || {};
  $("#diagSystem").innerHTML = `
    <div class="sys-card"><span>ffmpeg</span><strong>${res.ffmpeg ? "זמין ✓" : "לא זמין"}</strong></div>
    <div class="sys-card"><span>תיקון TLS (Python 3.13+)</span><strong>${tls.applied ? "פעיל ✓" : "כבוי"}</strong></div>
    <div class="sys-card"><span>OpenSSL</span><strong>${escapeHtml(tls.openssl || "—")}</strong></div>
    <div class="sys-card"><span>מצב שרת</span><strong>${state.config?.server_mode ? "סוכן מרוחק" : "מקומי"}</strong></div>`;
}

/* ---------------------------------------------------------- הפעלה */

function init() {
  initTheme();
  initTabs();
  initSettings();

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

  $("#clearFinished").addEventListener("click", async () => {
    const res = await api("/api/jobs/clear", { method: "POST" });
    Array.from(state.jobs.keys()).forEach(closeStream);
    state.jobs.clear();
    await refreshAllJobs();
    toast(`נוקו ${res.removed || 0} משימות`);
  });

  $("#openFolder").addEventListener("click", async () => {
    const res = await api("/api/open-folder", { method: "POST" });
    toast(res.ok ? "תיקיית ההורדות נפתחה" : "לא הצלחתי לפתוח", res.ok ? "ok" : "err");
  });

  $("#refreshLib").addEventListener("click", loadLibrary);
  $("#rerunDiag").addEventListener("click", () => loadDiagnostics(true));

  (async () => {
    await loadConfig();
    await refreshAllJobs();
    applyFormatDefaults();
    if (state.config.filter_detected) loadDiagnostics();
  })();
}

function applyFormatDefaults() {
  if (!state.config.ffmpeg) state.formats = "m4a";
  renderSegments();
}

async function refreshAllJobs() {
  const res = await api("/api/jobs");
  state.jobs.clear();
  (res.jobs || []).forEach((j) => {
    state.jobs.set(j.id, j);
    if (!["done", "error", "cancelled"].includes(j.state)) attachStream(j.id);
  });
  renderQueue();
}

document.addEventListener("DOMContentLoaded", init);
