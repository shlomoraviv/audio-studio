/* ==========================================================================
   מרכז המדיה — עוזר AI (Gemini + כלי האתר)
   העוזר מדבר עם Gemini דרך ה-Worker הממסר (כך שהאתר פונה רק לדומיין אחד),
   מחפש ביוטיוב דרך ה-Worker, ומציג כרטיס אישור להורדות. ההורדות עצמן
   נשלחות לתור רק אחרי שהמשתמש לוחץ "אשר והורד".
   ========================================================================== */
"use strict";

const AI_KEY_STORAGE = "audio-studio-ai-key-v1";
const AI_MODEL_STORAGE = "audio-studio-ai-model-v1";
const AI_CHAT_STORAGE = "audio-studio-ai-chat-v1";

const AI_FALLBACK_MODELS = [
  { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash" },
  { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" },
  { id: "gemini-2.0-flash", label: "Gemini 2.0 Flash" },
];

const AI_SUGGESTIONS = [
  "תוריד את כל השירים הכי מושמעים של ישי ריבו באודיו",
  "מצא לי את ההופעה הכי נצפית של אברהם פריד והורד אותה",
  "מה 5 הסרטונים הכי נצפים של ברוס לי?",
  "מה המצב של ההורדות בתור?",
  "מה כבר יש לי בספרייה?",
];

const AI_MAX_PROPOSAL = 20;
const AI_FORMATS = ["mp3", "m4a", "opus", "wav", "flac"];
const AI_QUALITIES = ["320", "256", "192", "128", "96"];
const AI_HEIGHTS = ["1080", "720", "480", "360"];

const ai = {
  key: "",
  model: "",
  models: [],
  contents: [],
  display: [],
  busy: false,
  keyError: "",
  counter: 0,
};

/* ------------------------------------------------------------- עזר */

function aiId(prefix) {
  ai.counter += 1;
  return `${prefix || "m"}-${Date.now().toString(36)}-${ai.counter}`;
}

function aiReadStorage(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw == null ? fallback : raw;
  } catch {
    return fallback;
  }
}

function aiWriteStorage(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* localStorage חסום או מלא */
  }
}

function aiLoadJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function persistChat() {
  aiWriteStorage(
    AI_CHAT_STORAGE,
    JSON.stringify({ contents: ai.contents.slice(-60), display: ai.display.slice(-80) }),
  );
}

function trimContents() {
  const MAX = 50;
  if (ai.contents.length <= MAX) return;
  let start = ai.contents.length - MAX;
  while (start < ai.contents.length - 1) {
    const entry = ai.contents[start];
    const isToolResponse =
      entry &&
      entry.role === "user" &&
      Array.isArray(entry.parts) &&
      entry.parts.some((p) => p && p.functionResponse);
    if (!isToolResponse) break;
    start += 1;
  }
  ai.contents = ai.contents.slice(start);
}

/* --------------------------------------------------- מרקדאון בטוח */

/** ממיר טקסט של העוזר ל-HTML בטוח (הכול עובר escape, בלי HTML גולמי). */
function mdToHtml(src) {
  const escaped = escapeHtml(String(src || ""));
  const blocks = [];
  let text = escaped.replace(/```(?:[a-zA-Z0-9_-]+)?\n?([\s\S]*?)```/g, (match, code) => {
    blocks.push(code.replace(/\n$/, ""));
    return `\u0000${blocks.length - 1}\u0000`;
  });

  text = text.replace(/`([^`\n]+)`/g, "<code>$1</code>");
  text = text.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  text = text.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
  text = text.replace(
    /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g,
    '<a href="$2" target="_blank" rel="noopener">$1</a>',
  );
  text = text.replace(/(^|[\s(])((?:https?:\/\/)[^\s<)]+)/g, (m, pre, url) => {
    const clean = url.replace(/[.,;:]+$/, "");
    const tail = url.slice(clean.length);
    return `${pre}<a href="${clean}" target="_blank" rel="noopener">${clean}</a>${tail}`;
  });

  const lines = text.split("\n");
  let out = "";
  let mode = null;
  const closeList = () => {
    if (!mode) return;
    out += mode === "ul" ? "</ul>" : "</ol>";
    mode = null;
  };

  for (const rawLine of lines) {
    const line = rawLine.replace(/\s+$/, "");
    if (!line.trim()) {
      closeList();
      continue;
    }
    const bullet = /^\s*[-*•]\s+(.*)$/.exec(line);
    const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    const codeLine = /^\s*\u0000(\d+)\u0000\s*$/.exec(line);
    if (bullet) {
      if (mode !== "ul") {
        closeList();
        out += "<ul>";
        mode = "ul";
      }
      out += `<li>${bullet[1]}</li>`;
      continue;
    }
    if (numbered) {
      if (mode !== "ol") {
        closeList();
        out += "<ol>";
        mode = "ol";
      }
      out += `<li>${numbered[1]}</li>`;
      continue;
    }
    closeList();
    if (codeLine) {
      out += `<pre><code>${blocks[Number(codeLine[1])] || ""}</code></pre>`;
      continue;
    }
    const heading = /^\s*#{1,4}\s+(.*)$/.exec(line);
    if (heading) {
      out += `<strong class="md-h">${heading[1]}</strong><br>`;
      continue;
    }
    out += line.replace(/^\s*>\s?/, "") + "<br>";
  }
  closeList();
  return out.replace(/(<br>)+$/, "");
}

/* --------------------------------------------------------- מודלים */

function modelScore(id) {
  const s = String(id || "").toLowerCase();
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

function sortModels(list) {
  return list.slice().sort((a, b) => modelScore(b.id) - modelScore(a.id));
}

function pickDefaultModel(list) {
  const stableFlash = list.find((m) => /flash/i.test(m.id) && !/lite|preview|exp/i.test(m.id));
  return (stableFlash || list[0] || { id: "" }).id;
}

function paintModelSelect() {
  const sel = $("#aiModelSelect");
  const row = $("#aiModelRow");
  if (sel) {
    sel.innerHTML = ai.models
      .map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.label || m.id)}</option>`)
      .join("");
    if (ai.model) sel.value = ai.model;
  }
  if (row) row.hidden = !ai.key || !ai.models.length;
}

function paintAiStatus() {
  const el = $("#aiStatus");
  if (!el) return;
  if (!ai.key) {
    el.textContent = "לא מחובר — נדרש מפתח API";
    el.className = "ai-status";
  } else if (ai.keyError) {
    el.textContent = "⚠️ " + ai.keyError;
    el.className = "ai-status err";
  } else {
    const model = ai.models.find((m) => m.id === ai.model);
    el.textContent = "🔑 מחובר" + (model ? " · " + (model.label || model.id) : "");
    el.className = "ai-status ok";
  }
}

async function refreshModels() {
  let res = null;
  try {
    const r = await fetch(WORKER + "/ai/models", { headers: { "x-ai-key": ai.key } });
    res = await r.json();
  } catch {
    res = null;
  }
  if (res && res.ok && Array.isArray(res.models) && res.models.length) {
    ai.models = sortModels(res.models);
    ai.keyError = "";
  } else {
    if (!ai.models.length) ai.models = AI_FALLBACK_MODELS.slice();
    if (res && res.ok === false && res.error) ai.keyError = res.error;
  }
  if (!ai.model || !ai.models.some((m) => m.id === ai.model)) {
    ai.model = pickDefaultModel(ai.models);
    aiWriteStorage(AI_MODEL_STORAGE, ai.model);
  }
  paintModelSelect();
  paintAiStatus();
}

/* --------------------------------------------------- מפתח API */

function setKeyTest(message, cls) {
  const el = $("#aiKeyTest");
  if (!el) return;
  el.textContent = message || "";
  el.className = "ai-test-result" + (cls ? " " + cls : "");
}

function openKeySetup(editing) {
  const box = $("#aiSetup");
  if (!box) return;
  box.hidden = false;
  const input = $("#aiKeyInput");
  if (input) {
    input.value = editing && ai.key ? ai.key : "";
    if (editing) input.focus();
  }
  const cancel = $("#aiCancelKey");
  if (cancel) cancel.hidden = !ai.key;
  setKeyTest("", "");
}

function closeKeySetup() {
  const box = $("#aiSetup");
  if (box) box.hidden = true;
  const input = $("#aiKeyInput");
  if (input) input.value = "";
}

async function saveAiKey() {
  const input = $("#aiKeyInput");
  const key = String(input?.value || "").trim();
  if (!key) {
    setKeyTest("הדבק את המפתח שקיבלת מ-Google AI Studio", "err");
    if (input) input.focus();
    return;
  }
  if (!/^[A-Za-z0-9_\-]{16,300}$/.test(key)) {
    setKeyTest("זה לא נראה כמו מפתח API תקין — בדוק שהעתקת אותו במלואו.", "err");
    return;
  }

  ai.key = key;
  ai.keyError = "";
  aiWriteStorage(AI_KEY_STORAGE, key);
  setKeyTest("בודק את המפתח מול Google…", "");
  const btn = $("#aiSaveKey");
  if (btn) btn.disabled = true;

  let res = null;
  try {
    const r = await fetch(WORKER + "/ai/models", { headers: { "x-ai-key": key } });
    res = await r.json();
  } catch {
    res = { ok: false, error: "אין חיבור לשרת הממסר — בדוק את הרשת ונסה שוב." };
  }
  if (btn) btn.disabled = false;

  if (!res || !res.ok) {
    const msg = (res && res.error) || "המפתח לא אומת — נסה שוב.";
    ai.keyError = msg;
    setKeyTest(msg, "err");
    paintAiStatus();
    return;
  }

  let models = Array.isArray(res.models) ? res.models : [];
  // בגרסאות ישנות של /ai/models לא תומך? נופלים לרשימת ברירת מחדל
  if (!models.length) models = AI_FALLBACK_MODELS.slice();
  ai.models = sortModels(models);
  if (!ai.model || !ai.models.some((m) => m.id === ai.model)) {
    ai.model = pickDefaultModel(ai.models);
    aiWriteStorage(AI_MODEL_STORAGE, ai.model);
  }
  ai.keyError = "";
  paintModelSelect();
  paintAiStatus();
  setKeyTest("✅ המפתח תקין — אפשר להתחיל!", "ok");
  toast("מפתח ה-AI נשמר — העוזר מוכן");
  setTimeout(() => {
    closeKeySetup();
    const chatInput = $("#chatInput");
    if (chatInput) chatInput.focus();
  }, 650);
}

/* --------------------------------------------------- הצגת הצ'אט */

function welcomeHtml() {
  const chips = AI_SUGGESTIONS.map(
    (s) => `<button class="chip" type="button" data-suggest="${escapeHtml(s)}">${escapeHtml(s)}</button>`,
  ).join("");
  return `<div class="chat-welcome">
    <div class="big" aria-hidden="true">🤖</div>
    <h4>שלום! אני העוזר החכם של מרכז המדיה</h4>
    <p>כתוב לי מה להוריד בשפה חופשית. אני מחפש ביוטיוב, בוחר את התוצאות המתאימות, ומציג לך כרטיס לאישור — ההורדות מתחילות רק אחרי שאתה מאשר.</p>
    <div class="chat-suggest">${chips}</div>
  </div>`;
}

function toolHtml(tool) {
  return `<span class="chat-tool"><span class="${tool.ok === false ? "err" : "ok"}">${tool.ok === false ? "⚠️" : "✓"}</span><span>${escapeHtml(tool.label)}</span></span>`;
}

function displayItemHtml(item) {
  if (item.role === "user") {
    return `<div class="chat-msg user"><div class="md">${mdToHtml(item.text)}</div></div>`;
  }
  if (item.role === "notice") {
    return `<div class="chat-notice">${escapeHtml(item.text)}</div>`;
  }
  if (item.role === "proposal") return proposalHtml(item);
  const tools = (item.tools || []).map(toolHtml).join("");
  return `<div class="chat-msg assistant">
    ${tools ? `<div class="chat-tools">${tools}</div>` : ""}
    ${item.text ? `<div class="md">${mdToHtml(item.text)}</div>` : ""}
    ${item.error ? `<p class="chat-error">⚠️ ${escapeHtml(item.error)}</p>` : ""}
  </div>`;
}

function proposalHtml(item) {
  const p = item.proposal || {};
  const items = Array.isArray(p.items) ? p.items : [];
  const video = p.mode === "video";
  const optionText = video
    ? `וידאו MP4 · ${escapeHtml(String(p.height || "720"))}p`
    : `שמע · ${escapeHtml(String(p.format || "mp3").toUpperCase())} · ${escapeHtml(String(p.quality || "192"))} kbps`;
  const pending = item.status === "pending";
  const rows = items
    .map(
      (it, idx) => `<label class="proposal-item">
        <input type="checkbox" data-prop-check="${idx}" ${pending ? "checked" : "disabled"}>
        <img alt="" loading="lazy" src="${WORKER}/audio/thumb?v=${encodeURIComponent(it.video_id)}" onerror="this.style.visibility='hidden'">
        <span class="pi">
          <b title="${escapeHtml(it.title || it.video_id)}">${escapeHtml(it.title || it.video_id)}</b>
          <small>${escapeHtml([it.channel, it.duration_text, it.views_text].filter(Boolean).join(" · "))}</small>
        </span>
      </label>`,
    )
    .join("");

  let footer = "";
  if (pending) {
    footer = `<div class="proposal-foot">
        <span class="count" data-prop-count>${items.length} סרטונים נבחרו</span>
        <button class="primary-btn" data-prop-approve="${escapeHtml(item.id)}" type="button">✓ אשר והורד</button>
        <button class="ghost-btn" data-prop-cancel="${escapeHtml(item.id)}" type="button">ביטול</button>
      </div>`;
  } else if (item.status === "submitting") {
    footer = `<p class="proposal-status"><span class="spinner"></span> ${escapeHtml(item.progress || "שולח לתור ההורדות…")}</p>`;
  } else if (item.status === "done") {
    const failed = item.result && item.result.failed;
    footer = `<p class="proposal-status ${failed ? "err" : "ok"}">${escapeHtml(item.resultText || "")}</p>
      <div class="proposal-foot"><span class="count"></span>
        <button class="ghost-btn" data-prop-queue="1" type="button">לתור ההורדות ←</button>
      </div>`;
  } else if (item.status === "cancelled") {
    footer = `<p class="proposal-status">${escapeHtml(item.note || "ההצעה בוטלה.")}</p>`;
  }

  return `<div class="proposal-card" data-proposal-id="${escapeHtml(item.id)}">
    <div class="proposal-head">
      <span class="ic" aria-hidden="true">🤖</span>
      <div>
        <h4>${escapeHtml(p.summary || "הצעה להורדה")}</h4>
        ${p.note ? `<p>${escapeHtml(p.note)}</p>` : ""}
        <div class="proposal-opts">
          <span class="badge-soft">${optionText}</span>
          <span class="badge-soft">${items.length} פריטים</span>
        </div>
      </div>
    </div>
    <ul class="proposal-list">${rows}</ul>
    ${footer}
  </div>`;
}

function paintChat() {
  const box = $("#chatMessages");
  if (!box) return;
  if (!ai.display.length) {
    box.innerHTML = welcomeHtml();
    return;
  }
  box.innerHTML = ai.display.map(displayItemHtml).join("");
  scrollChatToBottom(false);
}

function paintProposal(item) {
  const card = document.querySelector(`.proposal-card[data-proposal-id="${item.id}"]`);
  persistChat();
  if (!card) {
    paintChat();
    return;
  }
  const holder = document.createElement("div");
  holder.innerHTML = proposalHtml(item).trim();
  card.replaceWith(holder.firstElementChild);
  scrollChatToBottom(false);
}

function scrollChatToBottom(smooth) {
  const box = $("#chatMessages");
  if (!box) return;
  requestAnimationFrame(() => {
    try {
      box.scrollTo({ top: box.scrollHeight, behavior: smooth ? "smooth" : "auto" });
    } catch {
      box.scrollTop = box.scrollHeight;
    }
  });
}

/* אינדיקטור "חושב" חי עם שלבי הכלים */
function showTyping(message) {
  const box = $("#chatMessages");
  if (!box) return;
  removeTyping();
  const el = document.createElement("div");
  el.className = "chat-msg assistant";
  el.id = "chatTyping";
  el.innerHTML = `<div class="chat-tools" id="chatActivityTools"></div>
    <div class="chat-activity">
      <span class="chat-typing" aria-hidden="true"><span></span><span></span><span></span></span>
      <span id="chatActivityText">${escapeHtml(message || "העוזר חושב…")}</span>
    </div>`;
  box.appendChild(el);
  scrollChatToBottom(true);
}

function setActivity(message) {
  const el = $("#chatActivityText");
  if (el) el.textContent = message;
}

function addActivityTool(label) {
  const box = $("#chatActivityTools");
  if (!box) return null;
  const chip = document.createElement("span");
  chip.className = "chat-tool";
  chip.innerHTML = `<span class="spinner"></span><span>${escapeHtml(label)}</span>`;
  box.appendChild(chip);
  scrollChatToBottom(true);
  return chip;
}

function removeTyping() {
  const el = $("#chatTyping");
  if (el) el.remove();
}

/* ------------------------------------------------------- הכלים */

function toolLabelFor(name, args, done) {
  const a = args || {};
  if (name === "search_youtube") return `חיפוש ביוטיוב: ${String(a.query || "").slice(0, 60)}`;
  if (name === "get_video_info") return `בדיקת סרטון: ${String(a.video_id || a.url || "").slice(0, 40)}`;
  if (name === "propose_downloads") {
    const n = Array.isArray(a.items) ? a.items.length : 0;
    return `הצעת ${n} סרטונים לאישור`;
  }
  if (name === "get_queue") return "בדיקת תור ההורדות";
  if (name === "list_library") return "בדיקת הספרייה";
  return done ? "פעולה הושלמה" : "מבצע פעולה…";
}

function toolFailure(message) {
  return { __uiError: true, ok: false, error: String(message || "הפעולה נכשלה").slice(0, 240) };
}

async function toolSearch(args) {
  const query = String(args.query || "").trim();
  if (!query) return toolFailure("חסרה שאילתת חיפוש");
  const max = Math.min(25, Math.max(1, Number(args.max_results) || 15));
  const sortViews = Boolean(args.sort_by_views);
  let res;
  try {
    const r = await fetch(
      `${WORKER}/audio/search?q=${encodeURIComponent(query)}&limit=${max}${sortViews ? "&sort=views" : ""}`,
    );
    res = await r.json();
  } catch {
    return toolFailure("החיפוש ביוטיוב נכשל — בעיית רשת.");
  }
  if (!res || !res.ok) return toolFailure((res && res.error) || "לא נמצאו תוצאות");
  return {
    ok: true,
    query,
    count: (res.items || []).length,
    sorted_by: sortViews ? "views" : "relevance",
    results: (res.items || []).map((it) => {
      const row = {
        video_id: it.video_id,
        title: it.title,
        channel: it.channel,
        views: it.views,
        views_text: it.views_text,
        duration_text: it.duration_text,
        published: it.published,
      };
      if (it.verified) row.verified = true;
      if (it.live) row.live = true;
      return row;
    }),
  };
}

async function toolVideoInfo(args) {
  const raw = String(args.video_id || args.url || "").trim();
  if (!raw) return toolFailure("חסר מזהה סרטון");
  let res;
  try {
    const r = await fetch(`${WORKER}/audio/info?v=${encodeURIComponent(raw)}`);
    res = await r.json();
  } catch {
    return toolFailure("אין חיבור לשרת");
  }
  if (!res || !res.ok) return toolFailure((res && res.error) || "לא נמצא הסרטון");
  const info = res.info || {};
  return {
    ok: true,
    video_id: info.video_id,
    title: info.title,
    channel: info.uploader,
    duration_text: info.duration_text,
    views: Number(info.view_count) || 0,
    url: info.webpage_url,
  };
}

function toolPropose(args) {
  const rawItems = Array.isArray(args.items) ? args.items : [];
  const items = [];
  const seen = new Set();
  for (const raw of rawItems) {
    const id = extractVideoId(String(raw?.video_id || raw?.url || raw?.id || ""));
    if (!id || seen.has(id)) continue;
    seen.add(id);
    items.push({
      video_id: id,
      title: String(raw?.title || "").trim().slice(0, 200) || id,
      channel: String(raw?.channel || "").trim().slice(0, 120),
      duration_text: String(raw?.duration_text || "").trim().slice(0, 20),
      views_text: String(raw?.views_text || "").trim().slice(0, 40),
    });
    if (items.length >= AI_MAX_PROPOSAL) break;
  }
  if (!items.length) {
    return toolFailure("לא סופקו סרטונים תקינים להצעה. השתמש ב-search_youtube כדי למצוא מזהים אמיתיים.");
  }

  const mode = args.mode === "video" ? "video" : "audio";
  const wantFormat = String(args.format || "").toLowerCase();
  const wantQuality = String(args.quality == null ? "" : args.quality);
  const wantHeight = String(args.height == null ? "" : args.height);
  const format = AI_FORMATS.includes(wantFormat) ? wantFormat : (state.formats || "mp3");
  const quality = AI_QUALITIES.includes(wantQuality) ? wantQuality : (state.quality || "192");
  const height = AI_HEIGHTS.includes(wantHeight) ? wantHeight : (state.videoHeight || "720");
  const summary = String(args.summary || "הצעה להורדה").trim().slice(0, 160);
  const note = String(args.note || "").trim().slice(0, 400);

  ai.display.push({
    id: aiId("prop"),
    role: "proposal",
    ts: Date.now(),
    status: "pending",
    proposal: { summary, note, mode, format, quality, height, items },
  });
  persistChat();
  return {
    ok: true,
    status: "shown_to_user_pending_approval",
    count: items.length,
    summary,
    notice:
      "ההצעה הוצגה למשתמש בכרטיס אישור. ההורדות יתחילו רק אם המשתמש ילחץ 'אשר והורד'. אל תאמר שההורדות כבר התחילו.",
  };
}

function toolQueue() {
  const jobs = Array.from(state.jobs.values())
    .sort((a, b) => (b.created_at || 0) - (a.created_at || 0))
    .slice(0, 30);
  const out = {
    ok: true,
    count: jobs.length,
    jobs: jobs.map((j) => ({
      title: j.title || j.filename || "",
      state: j.state,
      percent: Math.round(Number(j.percent) || 0),
      kind: j.kind,
      format: j.format,
      quality: j.quality,
      ...(j.error ? { error: j.error } : {}),
    })),
  };
  if (!jobs.length) out.hint = "התור ריק כרגע.";
  return out;
}

async function toolLibrary(args) {
  let res;
  try {
    const r = await fetch(WORKER + "/audio/library");
    res = await r.json();
  } catch {
    return toolFailure("לא הצלחתי לטעון את הספרייה");
  }
  if (!res || !res.ok) return toolFailure((res && res.error) || "לא הצלחתי לטעון את הספרייה");
  const q = String(args.query || "").trim().toLowerCase();
  const items = (res.items || [])
    .filter((it) => !q || `${it.title || ""} ${it.uploader || ""}`.toLowerCase().includes(q))
    .slice(0, 40);
  return {
    ok: true,
    count: items.length,
    total_in_library: (res.items || []).length,
    items: items.map((it) => ({
      title: it.title,
      uploader: it.uploader,
      kind: it.kind,
      format: it.format,
      quality: it.quality,
      duration_seconds: Number(it.duration) || 0,
      size_mb: it.size ? Math.round((it.size / 1048576) * 10) / 10 : 0,
      date: it.modified ? new Date(it.modified * 1000).toISOString().slice(0, 10) : "",
    })),
  };
}

async function executeTool(name, args) {
  try {
    switch (name) {
      case "search_youtube":
        return await toolSearch(args || {});
      case "get_video_info":
        return await toolVideoInfo(args || {});
      case "propose_downloads":
        return toolPropose(args || {});
      case "get_queue":
        return toolQueue();
      case "list_library":
        return await toolLibrary(args || {});
      default:
        return toolFailure(`כלי לא מוכר: ${name}`);
    }
  } catch (err) {
    return toolFailure(err && err.message ? err.message : err);
  }
}

const AI_TOOLS = [
  {
    functionDeclarations: [
      {
        name: "search_youtube",
        description:
          "מחפש סרטונים ביוטיוב ומחזיר תוצאות אמיתיות: video_id, כותרת, ערוץ, מספר צפיות, אורך, תאריך פרסום ואימות. חובה להשתמש בכלי הזה כדי למצוא מזהי סרטונים — אסור להמציא video_id או קישור.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "מילות החיפוש ביוטיוב (עברית או אנגלית)" },
            max_results: {
              type: "integer",
              description: "מספר תוצאות מקסימלי (1 עד 25, ברירת מחדל 15)",
            },
            sort_by_views: {
              type: "boolean",
              description: "true = מיון של יוטיוב לפי מספר צפיות מהגבוה לנמוך (לשאלות 'הכי מושמעים')",
            },
          },
          required: ["query"],
        },
      },
      {
        name: "get_video_info",
        description: "מביא פרטים מלאים על סרטון יוטיוב בודד: כותרת, ערוץ, אורך, צפיות.",
        parameters: {
          type: "object",
          properties: {
            video_id: {
              type: "string",
              description: "מזהה סרטון (11 תווים) או קישור מלא ליוטיוב",
            },
          },
          required: ["video_id"],
        },
      },
      {
        name: "propose_downloads",
        description:
          "מציג למשתמש כרטיס אישור עם רשימת הסרטונים להורדה. זה הצעד היחיד שיכול להוביל להורדה — ההורדות נשלחות לתור רק אחרי שהמשתמש לוחץ 'אשר והורד'. קרא לכלי הזה רק אחרי שאספת את הסרטונים המדויקים.",
        parameters: {
          type: "object",
          properties: {
            summary: {
              type: "string",
              description: "כותרת קצרה בעברית להצעה, למשל '10 השירים הכי מושמעים של ישי ריבו'",
            },
            note: {
              type: "string",
              description: "הערה קצרה למשתמש (אופציונלי) — למשל למה נבחרו דווקא אלה",
            },
            mode: { type: "string", description: "audio או video" },
            format: { type: "string", description: "mp3 / m4a / opus / wav / flac (למצב שמע)" },
            quality: {
              type: "string",
              description: "איכות שמע ב-kbps: 320 / 256 / 192 / 128 / 96",
            },
            height: { type: "string", description: "איכות וידאו: 1080 / 720 / 480 / 360" },
            items: {
              type: "array",
              description: "רשימת הסרטונים להורדה (עד 20)",
              items: {
                type: "object",
                properties: {
                  video_id: { type: "string", description: "מזהה סרטון אמיתי מיוטיוב" },
                  title: { type: "string" },
                  channel: { type: "string" },
                  duration_text: { type: "string" },
                  views_text: { type: "string" },
                },
                required: ["video_id"],
              },
            },
          },
          required: ["summary", "items"],
        },
      },
      {
        name: "get_queue",
        description:
          "מחזיר את רשימת ההורדות הנוכחיות (בתור, פעילות, הושלמו, נכשלו) עם מצב התקדמות ואחוזים — לשימוש כשהמשתמש שואל מה המצב.",
      },
      {
        name: "list_library",
        description: "מחזיר את הקבצים שכבר הורדו ונשמרו בספרייה של האתר — אפשר לסנן לפי מילה.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "סינון לפי שם או ערוץ (אופציונלי)" },
          },
        },
      },
    ],
  },
];

/* ------------------------------------------------------ פרומפט */

function buildSystemPrompt() {
  const mode = state.mode === "video" ? "וידאו (video)" : "שמע (audio)";
  const date = new Date().toLocaleDateString("he-IL", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  });
  return `אתה "העוזר החכם" של אתר "מרכז המדיה" — אתר עברי (RTL) שמוריד שמע או וידאו מיוטיוב בענן של GitHub. המשתמש כותב לך בשפה חופשית מה הוא רוצה, ואתה מבצע בשבילו חיפוש, בחירה והצעת הורדות. היום: ${date}.

העדפות ברירת המחדל של המשתמש כרגע באתר:
- מצב: ${mode}
- פורמט שמע: ${state.formats}
- איכות שמע: ${state.quality} kbps
- איכות וידאו: ${state.videoHeight}p

הכלים שלך (השתמש בהם — אל תנחש ואל תמציא מזהים):
- search_youtube — חיפוש אמיתי ביוטיוב. מחזיר video_id, כותרת, ערוץ, מספר צפיות, אורך, תאריך ואימות. חובה להשתמש בו כדי למצוא סרטונים; אסור להמציא video_id או קישור.
- get_video_info — פרטים על סרטון בודד (למשל כשהמשתמש נותן קישור).
- propose_downloads — מציג למשתמש כרטיס אישור עם הסרטונים שבחרת. רק אחרי שהמשתמש לוחץ "אשר והורד" ההורדות נשלחות לתור. קרא לכלי הזה עם הרשימה הסופית, ואז אמור למשתמש שההצעה מוכנה לאישור. לעולם אל תגיד שההורדות כבר התחילו.
- get_queue — מה קורה כרגע בתור ההורדות (מצב, אחוזים, שגיאות).
- list_library — מה כבר הורד בעבר ונשמר בספרייה.

איך לבחור סרטונים (חשוב מאוד):
1. "הכי מושמעים / הפופולריים / הלהיטים" — חפש עם sort_by_views=true (למשל query "<אמן>" או "<אמן> שירים"), ואם צריך חפש גם בכמה ניסוחים ("<אמן> להיטים", "<אמן> official"). אסוף את כל המועמדים, הסר כפילויות, והעדף סרטונים מהערוץ הרשמי של האמן או כאלה שמסומנים verified. מיין לפי מספר הצפיות מהגבוה לנמוך והחזר את המובילים. אם המשתמש לא ציין כמות — הצע עד 10 (ולפחות 5 אם יש).
2. כשמבקשים "שיר"/"באודיו"/"שמע" — mode="audio". ברירת מחדל לפורמט: mp3. איכות: אם המשתמש ביקש "הכי גבוהה/הטוב ביותר/באיכות מקסימלית" — quality="320"; אחרת השתמש בברירת המחדל של המשתמש.
3. כשמבקשים "וידאו"/"סרטון"/"MP4" — mode="video", ובחר height לפי הבקשה (ברירת מחדל ${state.videoHeight}); "הכי חד/הכי איכותי" — 1080.
4. העדף תוצאות רשמיות: ערוץ האמן, "Official Video", אודיו רשמי. הימנע מקאברים, שיעורי גיטרה, גרסאות לייב, קומפילציות ארוכות ושידורים חיים — אלא אם המשתמש ביקש זאת במפורש. הימנע מסרטוני Shorts (מתחת לדקה) כשמבקשים שירים.
5. אם המשתמש נותן קישור ליוטיוב — אפשר להשתמש בו ישירות (בדוק עם get_video_info אם צריך) ואז propose_downloads.
6. אם הבקשה לא ברורה או חסר מידע מהותי (למשל "תוריד שיר" בלי לומר איזה) — שאל שאלה קצרה אחת במקום לנחש.
7. אם לא מצאת תוצאות טובות — אמור זאת בכנות והצע ניסוח אחר; אל תמציא סרטונים.
8. הצעה מקסימלית: 20 סרטונים בכרטיס אחד. אם המשתמש רוצה יותר — הצע את המובילים והסבר שאפשר להמשיך בפעימה נוספת.

סגנון: עברית, קצרה, ברורה וידידותית. מותר **הדגשה** ורשימות קצרות. אל תציג מזהי video_id בטקסט — הם מופיעים בכרטיס. אם המשתמש שואל שאלה כללית שלא קשורה להורדות — ענה בעצמך בקצרה. אם מבקשים משהו שאינו קשור לאתר או שאינו חוקי — סרב בנימוס.

תזכורת: בלי search_youtube אין לך מזהי סרטונים אמיתיים. קודם מחפשים, אחר כך מציעים, ורק המשתמש מאשר.`;
}

/* ------------------------------------------------------ שיחה */

async function geminiCall() {
  let res;
  try {
    const r = await fetch(WORKER + "/ai/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-ai-key": ai.key },
      body: JSON.stringify({
        model: ai.model || pickDefaultModel(ai.models),
        contents: ai.contents,
        systemInstruction: { parts: [{ text: buildSystemPrompt() }] },
        tools: AI_TOOLS,
        toolConfig: { functionCallingConfig: { mode: "AUTO" } },
        generationConfig: { temperature: 0.5, maxOutputTokens: 4096 },
      }),
    });
    res = await r.json();
  } catch {
    return { ok: false, error: "אין חיבור לשרת הממסר — בדוק את הרשת ונסה שוב." };
  }
  return res;
}

async function runAssistantTurn() {
  const MAX_STEPS = 8;
  let finalText = "";
  let failure = "";
  const usedTools = [];

  for (let step = 0; step < MAX_STEPS; step += 1) {
    showTyping(step === 0 ? "העוזר חושב…" : "ממשיך לחשוב על התוצאות…");
    const res = await geminiCall();
    if (!res || !res.ok) {
      failure = (res && res.error) || "שגיאה מ-Gemini";
      if (/מפתח|מכסה|לא מורשה|אינו תקין|אינו זמין/i.test(failure)) ai.keyError = failure;
      break;
    }

    const candidate = res.data && res.data.candidates && res.data.candidates[0];
    const content = candidate && candidate.content;
    const parts = content && Array.isArray(content.parts) ? content.parts : [];
    if (!content || !parts.length) {
      const reason = candidate && candidate.finishReason;
      failure =
        reason && reason !== "STOP"
          ? `Gemini סיים בלי תשובה (${reason}) — נסה שוב.`
          : "העוזר לא החזיר תשובה — נסה שוב.";
      break;
    }

    // שומרים את תוכן המודל כמו שהתקבל (כולל חתימות "חשיבה" שנדרשות להמשך השיחה)
    ai.contents.push({ role: content.role || "model", parts });
    trimContents();

    const calls = parts.filter((p) => p && p.functionCall);
    const textBits = parts
      .filter((p) => p && typeof p.text === "string" && !p.thought)
      .map((p) => p.text);
    if (textBits.length) {
      const chunk = textBits.join("").trim();
      if (chunk) finalText = finalText ? `${finalText}\n\n${chunk}` : chunk;
    }

    if (!calls.length) break;

    const responseParts = [];
    for (const part of calls) {
      const call = part.functionCall;
      const args = call.args || {};
      const label = toolLabelFor(call.name, args);
      const chip = addActivityTool(label);
      setActivity(label + "…");
      const result = await executeTool(call.name, args);
      const failed = Boolean(result && result.__uiError);
      usedTools.push({ label: toolLabelFor(call.name, args, true), ok: !failed });
      if (chip) {
        chip.innerHTML = `<span class="${failed ? "err" : "ok"}">${failed ? "⚠️" : "✓"}</span><span>${escapeHtml(
          toolLabelFor(call.name, args, true),
        )}</span>`;
      }
      const clean = { ...(result || {}) };
      delete clean.__uiError;
      const functionResponse = { name: call.name, response: clean };
      if (call.id) functionResponse.id = call.id;
      responseParts.push({ functionResponse });
    }
    ai.contents.push({ role: "user", parts: responseParts });
    trimContents();
    persistChat();
  }

  removeTyping();
  const assistantItem = {
    id: aiId("a"),
    role: "assistant",
    text: finalText,
    tools: usedTools,
    error: failure,
    ts: Date.now(),
  };
  if (finalText || failure || usedTools.length) {
    ai.display.push(assistantItem);
  }
  ai.busy = false;
  setChatBusy(false);
  persistChat();
  paintChat();
  paintAiStatus();
  scrollChatToBottom(true);
}

async function sendChatMessage(textOverride) {
  if (ai.busy) return;
  const input = $("#chatInput");
  const text = String(textOverride != null ? textOverride : (input && input.value) || "").trim();
  if (!text) return;

  if (!ai.key) {
    openKeySetup(false);
    toast("קודם צריך מפתח API של Google AI Studio", "warn");
    return;
  }
  if (!ai.model) {
    if (!ai.models.length) ai.models = AI_FALLBACK_MODELS.slice();
    ai.model = pickDefaultModel(ai.models);
    aiWriteStorage(AI_MODEL_STORAGE, ai.model);
  }

  if (input) {
    input.value = "";
    autoGrowChat(input);
  }
  ai.keyError = "";
  paintAiStatus();
  ai.busy = true;
  setChatBusy(true);

  ai.contents.push({ role: "user", parts: [{ text }] });
  ai.display.push({ id: aiId("u"), role: "user", text, ts: Date.now() });
  trimContents();
  persistChat();
  paintChat();

  await runAssistantTurn();
}

function setChatBusy(busy) {
  const btn = $("#chatSend");
  if (btn) {
    btn.disabled = busy;
    btn.classList.toggle("is-busy", busy);
  }
}

function autoGrowChat(el) {
  if (!el) return;
  el.style.height = "auto";
  el.style.height = Math.min(el.scrollHeight || 44, 140) + "px";
}

function resetChat() {
  if (ai.busy) {
    toast("המתן לסיום התשובה הנוכחית", "warn");
    return;
  }
  ai.contents = [];
  ai.display = [];
  persistChat();
  paintChat();
  const input = $("#chatInput");
  if (input) input.focus();
}

/* ----------------------------------------------------- אישור הורדות */

function cancelProposal(id) {
  const item = ai.display.find((d) => d.id === id && d.role === "proposal");
  if (!item || item.status !== "pending") return;
  item.status = "cancelled";
  item.note = "ההצעה בוטלה.";
  ai.contents.push({
    role: "user",
    parts: [{ text: "[עדכון מערכת] המשתמש ביטל את ההצעה הקודמת." }],
  });
  trimContents();
  paintProposal(item);
  toast("ההצעה בוטלה", "warn");
}

async function approveProposal(id) {
  const item = ai.display.find((d) => d.id === id && d.role === "proposal");
  if (!item || item.status !== "pending") return;
  const card = document.querySelector(`.proposal-card[data-proposal-id="${item.id}"]`);
  if (!card) return;

  const boxes = Array.from(card.querySelectorAll("[data-prop-check]"));
  const chosen = [];
  boxes.forEach((box, idx) => {
    if (box.checked) chosen.push(item.proposal.items[idx]);
  });
  if (!chosen.length) {
    toast("בחר לפחות סרטון אחד", "warn");
    return;
  }

  const p = item.proposal;
  const mode = p.mode === "video" ? "video" : "audio";
  item.status = "submitting";
  item.progress = `שולח 0 מתוך ${chosen.length}…`;
  paintProposal(item);

  let sent = 0;
  let failed = 0;
  const progress = () => {
    item.progress = `שולח ${sent + failed} מתוך ${chosen.length}…`;
    const cardNow = document.querySelector(`.proposal-card[data-proposal-id="${item.id}"]`);
    const el = cardNow && cardNow.querySelector(".proposal-status");
    if (el && el.firstChild && el.firstChild.nodeType === Node.TEXT_NODE) {
      el.firstChild.textContent = " " + item.progress;
    } else if (el) {
      el.innerHTML = `<span class="spinner"></span> ${escapeHtml(item.progress)}`;
    }
  };

  const launch = async (entry) => {
    const url = `https://www.youtube.com/watch?v=${entry.video_id}`;
    let res = null;
    for (let attempt = 0; attempt < 90; attempt += 1) {
      try {
        res = await api("/audio/jobs", {
          method: "POST",
          body: JSON.stringify({
            url,
            format: p.format || "mp3",
            quality: p.quality || "192",
            mode,
            height: p.height || "720",
          }),
        });
      } catch {
        res = { error: "לא ניתן להגיע לשרת. בדוק את החיבור." };
      }
      if (res && res.ok && res.job) break;
      // התור מלא — ממתינים שריצה תסתיים ואז מנסים שוב
      if (res && res.busy !== undefined) {
        await sleep(4000);
        res = null;
        continue;
      }
      break;
    }
    if (!res || !res.ok || !res.job) {
      failed += 1;
      progress();
      return;
    }
    const job = normalizeJob({
      ...res.job,
      url,
      title: entry.title || res.job.title || "",
      uploader: entry.channel || "",
      duration: 0,
      video_id: res.job.video_id || entry.video_id,
      kind: res.job.kind || mode,
      height: res.job.height || (mode === "video" ? Number(p.height || 720) : 0),
    });
    addJob(job);
    schedulePoll(job.id, 1200);
    sent += 1;
    progress();
  };

  let cursor = 0;
  const next = () => (cursor < chosen.length ? chosen[cursor++] : null);
  const runner = async () => {
    for (let entry = next(); entry; entry = next()) await launch(entry);
  };
  await Promise.all(Array.from({ length: Math.min(3, chosen.length) }, runner));

  item.status = "done";
  item.result = { sent, failed, total: chosen.length };
  item.resultText = failed
    ? `נשלחו ${sent} הורדות לתור · ${failed} נכשלו`
    : `✅ נשלחו ${sent} הורדות לתור — אפשר לעקוב בלשונית ההורדה`;
  ai.contents.push({
    role: "user",
    parts: [
      {
        text: `[עדכון מערכת] המשתמש אישר את ההצעה "${p.summary || ""}"; נשלחו ${sent} הורדות לתור ההורדות${
          failed ? ` ו-${failed} נכשלו` : ""
        }.`,
      },
    ],
  });
  trimContents();
  paintProposal(item);
  toast(sent ? `נשלחו ${sent} הורדות לתור` : "לא הצלחתי לשלוח הורדות", sent ? "ok" : "err", 6000);
}

/* ------------------------------------------------------- הפעלה */

/** מתאים את גובה הצ'אט למקום שנשאר במסך (בעיקר במובייל) — כך ששורת הכתיבה תמיד נראית. */
function fitChatHeight() {
  const shell = document.querySelector(".chat-shell");
  if (!shell) return;
  const narrow = window.matchMedia
    ? window.matchMedia("(max-width: 700px)").matches
    : window.innerWidth <= 700;
  if (!narrow) {
    shell.style.height = "";
    return;
  }
  const rect = shell.getBoundingClientRect();
  const height = Math.max(300, Math.floor(window.innerHeight - rect.top - 10));
  shell.style.height = height + "px";
}

function initAssistant() {
  const form = $("#chatForm");
  if (!form) return;

  ai.key = aiReadStorage(AI_KEY_STORAGE, "") || "";
  ai.model = aiReadStorage(AI_MODEL_STORAGE, "") || "";

  const assistantPanel = $("#tab-assistant");
  if (assistantPanel && assistantPanel.classList.contains("is-active")) {
    setTimeout(fitChatHeight, 60);
  }

  const saved = aiLoadJSON(AI_CHAT_STORAGE, null);
  if (saved && typeof saved === "object") {
    if (Array.isArray(saved.contents)) ai.contents = saved.contents.slice(-60);
    if (Array.isArray(saved.display)) ai.display = saved.display.slice(-80);
  }
  // הצעה שנותרה במצב "שולח" באמצע רענון — לא משאירים אותה תקועה
  ai.display.forEach((item) => {
    if (item && item.role === "proposal" && item.status === "submitting") {
      item.status = "cancelled";
      item.note = "השליחה נקטעה (רענון הדף) — אפשר לבקש שוב.";
    }
  });

  const saveBtn = $("#aiSaveKey");
  if (saveBtn) saveBtn.addEventListener("click", saveAiKey);
  const keyBtn = $("#aiKeyBtn");
  if (keyBtn) keyBtn.addEventListener("click", () => openKeySetup(true));
  const cancelKey = $("#aiCancelKey");
  if (cancelKey) {
    cancelKey.addEventListener("click", () => {
      if (ai.key) closeKeySetup();
    });
  }
  const newChat = $("#aiNewChat");
  if (newChat) newChat.addEventListener("click", resetChat);
  const keyInput = $("#aiKeyInput");
  if (keyInput) {
    keyInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        saveAiKey();
      }
    });
  }
  const modelSel = $("#aiModelSelect");
  if (modelSel) {
    modelSel.addEventListener("change", () => {
      ai.model = modelSel.value;
      aiWriteStorage(AI_MODEL_STORAGE, ai.model);
      paintAiStatus();
    });
  }

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    sendChatMessage();
  });
  const input = $("#chatInput");
  if (input) {
    input.addEventListener("input", () => autoGrowChat(input));
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        sendChatMessage();
      }
    });
  }

  const box = $("#chatMessages");
  if (box) {
    box.addEventListener("click", (e) => {
      const approve = e.target.closest("[data-prop-approve]");
      if (approve) {
        approveProposal(approve.dataset.propApprove);
        return;
      }
      const cancel = e.target.closest("[data-prop-cancel]");
      if (cancel) {
        cancelProposal(cancel.dataset.propCancel);
        return;
      }
      const queue = e.target.closest("[data-prop-queue]");
      if (queue) {
        activateTab("download");
        return;
      }
      const suggest = e.target.closest("[data-suggest]");
      if (suggest) {
        const chatInput = $("#chatInput");
        if (chatInput) {
          chatInput.value = suggest.dataset.suggest || "";
          autoGrowChat(chatInput);
          chatInput.focus();
        }
      }
    });
    box.addEventListener("change", (e) => {
      const check = e.target.closest("[data-prop-check]");
      if (!check) return;
      const card = check.closest(".proposal-card");
      if (!card) return;
      const count = card.querySelectorAll("[data-prop-check]:checked").length;
      const countEl = card.querySelector("[data-prop-count]");
      if (countEl) countEl.textContent = `${count} סרטונים נבחרו`;
      const approve = card.querySelector("[data-prop-approve]");
      if (approve) approve.disabled = count === 0;
    });
  }

  const tabBtn = $("#tabBtn-assistant");
  if (tabBtn) {
    tabBtn.addEventListener("click", () => {
      try { window.scrollTo({ top: 0, behavior: "auto" }); } catch { /* ignore */ }
      setTimeout(() => {
        fitChatHeight();
        scrollChatToBottom(false);
      }, 60);
    });
  }
  window.addEventListener("resize", () => {
    const panel = $("#tab-assistant");
    if (panel && panel.classList.contains("is-active")) fitChatHeight();
  });

  paintModelSelect();
  paintAiStatus();
  paintChat();
  if (ai.key) {
    closeKeySetup();
    refreshModels();
  } else {
    openKeySetup(false);
  }
}

document.addEventListener("DOMContentLoaded", initAssistant);
