/* ==========================================================================
   מחשבון רביב דיגיטלי — שער הכניסה
   הסיסמה נשלחת אך ורק אל ה-Worker לבדיקה בשרת; אין כאן ואין בקוד העמוד
   שום hash, רמז או דרך לדעת מהי הסיסמה.
   ========================================================================== */
"use strict";

(function () {
  var WORKER = "https://audio-studio.master-bot.workers.dev";

  var gate = document.getElementById("gate");
  var form = document.getElementById("gateForm");
  var input = document.getElementById("pw");
  var toggle = document.getElementById("pwToggle");
  var wrap = input ? input.closest(".pw-wrap") : null;
  var submit = document.getElementById("gateSubmit");
  var errBox = document.getElementById("gateErr");
  var openBtn = document.getElementById("openGate");

  if (!gate || !form || !input || !submit) return;

  document.body.classList.add("gated");

  function setError(msg) {
    if (errBox) errBox.textContent = msg || "";
    input.classList.toggle("invalid", Boolean(msg));
    input.setAttribute("aria-invalid", msg ? "true" : "false");
  }

  function setLoading(on) {
    submit.disabled = Boolean(on);
    submit.classList.toggle("loading", Boolean(on));
    var label = submit.querySelector(".btn-label");
    if (label) label.textContent = on ? "בודק…" : "כניסה";
    input.readOnly = Boolean(on);
  }

  function focusInput() {
    try {
      input.focus({ preventScroll: true });
      var len = input.value.length;
      input.setSelectionRange(len, len);
    } catch (e) { /* ignore */ }
  }

  if (toggle && wrap) {
    toggle.addEventListener("click", function () {
      var show = !wrap.classList.contains("show");
      wrap.classList.toggle("show", show);
      input.type = show ? "text" : "password";
      toggle.setAttribute("aria-label", show ? "הסתר סיסמה" : "הצג סיסמה");
      toggle.setAttribute("aria-pressed", show ? "true" : "false");
      focusInput();
    });
  }

  if (openBtn) {
    openBtn.addEventListener("click", function () {
      gate.hidden = false;
      document.body.classList.add("gated");
      focusInput();
    });
  }

  input.addEventListener("input", function () {
    if (input.classList.contains("invalid")) setError("");
  });

  // שמירת הפוקוס בתוך הדיאלוג (טאב לא בורח לתוכן שמאחור)
  gate.addEventListener("keydown", function (e) {
    if (e.key !== "Tab") return;
    var focusables = [input, toggle, submit].filter(function (el) { return el && !el.disabled; });
    if (!focusables.length) return;
    var first = focusables[0];
    var last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  });

  form.addEventListener("submit", function (e) {
    e.preventDefault();
    if (submit.disabled) return;

    var password = input.value || "";
    if (!password.trim()) {
      setError("יש להזין סיסמה");
      input.classList.add("invalid");
      focusInput();
      return;
    }

    setError("");
    setLoading(true);

    fetch(WORKER + "/gate/login", {
      method: "POST",
      cache: "no-store",
      credentials: "omit",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: password }),
    })
      .then(function (res) {
        return res.json().catch(function () { return null; }).then(function (data) {
          return { status: res.status, data: data };
        });
      })
      .then(function (out) {
        var data = out.data || {};
        if (out.status === 200 && data.ok && data.enter) {
          // מעבר חד-פעמי אל ה-Worker: שם נקבעת עוגיית הסשן המוצפנת (HttpOnly)
          window.location.replace(data.enter);
          return;
        }
        setLoading(false);
        setError(data.error || "הסיסמה שגויה");
        focusInput();
      })
      .catch(function () {
        setLoading(false);
        setError("לא הצלחתי להתחבר לשרת. בדוק את החיבור ונסה שוב.");
        focusInput();
      });
  });

  window.addEventListener("pageshow", function (e) {
    if (e.persisted) {
      setLoading(false);
      setError("");
      focusInput();
    }
  });

  focusInput();
})();
