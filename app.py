"""
🎵 אולפן השמע – אתר אישי להורדת שמע מיוטיוב.

* רץ מקומית על המחשב:  python app.py
* ויכול לרוץ גם בענן (Render) כדי לעקוף סינון רשת מקומי.

האתר יודע לעבוד בשני מצבים:
    מקומי  – ההורדה מתבצעת במחשב הזה.
    מרוחק  – ההורדה מתבצעת בשרת חיצוני, והקובץ חוזר לכאן.
"""

from __future__ import annotations

# חייב לרוץ לפני כל חיבור רשת של yt-dlp
from core import tlsfix

tlsfix.apply()

import json  # noqa: E402
import os  # noqa: E402
import queue  # noqa: E402
import re  # noqa: E402
import sys  # noqa: E402
import threading  # noqa: E402
import time  # noqa: E402
from pathlib import Path  # noqa: E402
from urllib.parse import urlparse  # noqa: E402

from flask import (  # noqa: E402
    Flask, Response, jsonify, request, send_file, send_from_directory,
)

from core import extractor, netcheck  # noqa: E402
from core.agent import RemoteAgent  # noqa: E402
from core.ghagent import (  # noqa: E402
    GitHubAgent, GitHubError, parse_repo, slugify_tag,
)
from core.jobs import Job, JobManager  # noqa: E402

# ---------------------------------------------------------------------------
# הגדרות
# ---------------------------------------------------------------------------

BASE_DIR = Path(__file__).resolve().parent
OUTPUT_DIR = Path(os.environ.get("OUTPUT_DIR", BASE_DIR / "downloads"))
STATIC_DIR = BASE_DIR / "static"
SETTINGS_FILE = Path(os.environ.get("SETTINGS_FILE", BASE_DIR / "settings.json"))
OUTPUT_DIR.mkdir(parents=True, exist_ok=True)

# טוקן להגנת נקודות הקצה של הסוכן המרוחק.
# בפריסה ציבורית חובה להגדיר אותו כמשתנה סביבה.
AGENT_TOKEN = os.environ.get("AGENT_TOKEN", "")

# האם להתנהג כסוכן מרוחק (בשרת) או כאתר מקומי
IS_SERVER = os.environ.get("SERVER_MODE", "0") == "1"

ALLOWED_URL_RE = re.compile(
    r"^https?://(www\.|m\.|music\.)?(youtube\.com|youtu\.be|youtube-nocookie\.com)/",
    re.IGNORECASE,
)

DEFAULT_SETTINGS = {
    "remote_enabled": False,
    "remote_url": "",
    "remote_token": "",
    "auto_switch_remote": True,
    "gh_enabled": False,
    "gh_repo": "",
    "gh_workflow": "download.yml",
    "gh_token": "",
    "cookie_file": "",
    "proxy": "",
    "default_format": "mp3",
    "default_quality": "192",
}

# שדות סודיים שאסור לשלוח לדפדפן
SECRET_KEYS = ("remote_token", "gh_token")


def load_settings() -> dict:
    data = dict(DEFAULT_SETTINGS)
    if SETTINGS_FILE.exists():
        try:
            stored = json.loads(SETTINGS_FILE.read_text(encoding="utf-8"))
            if isinstance(stored, dict):
                data.update({k: v for k, v in stored.items() if k in DEFAULT_SETTINGS})
        except Exception:  # noqa: BLE001
            pass
    # משתני סביבה גוברים על הקובץ (נוח לפריסה)
    if os.environ.get("REMOTE_AGENT_URL"):
        data["remote_url"] = os.environ["REMOTE_AGENT_URL"]
        data["remote_enabled"] = True
    if os.environ.get("REMOTE_AGENT_TOKEN"):
        data["remote_token"] = os.environ["REMOTE_AGENT_TOKEN"]
    return data


def save_settings(data: dict) -> dict:
    current = load_settings()
    for key in DEFAULT_SETTINGS:
        if key in data:
            current[key] = data[key]
    SETTINGS_FILE.write_text(
        json.dumps(current, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    return current


app = Flask(__name__, static_folder=None)
app.config["JSON_AS_ASCII"] = False

jobs = JobManager(OUTPUT_DIR)

# ביטויי רשת שנשמרים כדי לא להריץ בדיקה כבדה בכל בקשה
_diag_cache: dict = {"at": 0.0, "report": None}
_DIAG_TTL = 120.0


def current_report() -> dict:
    """מריץ אבחון רשת, עם מטמון קצר כדי לא להאט את הממשק."""
    now = time.time()
    if _diag_cache["report"] is None or now - _diag_cache["at"] > _DIAG_TTL:
        _diag_cache["report"] = netcheck.run_diagnostics().to_dict()
        _diag_cache["at"] = now
    return _diag_cache["report"]


# ---------------------------------------------------------------------------
# קבצים סטטיים
# ---------------------------------------------------------------------------

@app.get("/")
def index():
    return send_from_directory(STATIC_DIR, "index.html")


@app.get("/static/<path:filename>")
def static_files(filename: str):
    return send_from_directory(STATIC_DIR, filename)


@app.get("/favicon.ico")
def favicon():
    return Response(status=204)


# ---------------------------------------------------------------------------
# API כללי
# ---------------------------------------------------------------------------

@app.get("/api/config")
def api_config():
    settings = load_settings()
    report = current_report()
    return jsonify({
        "formats": [
            {"id": k, "label": v["label"]} for k, v in extractor.AUDIO_FORMATS.items()
        ],
        "qualities": [
            {"id": "320", "label": "320 kbps - הגבוה ביותר"},
            {"id": "256", "label": "256 kbps"},
            {"id": "192", "label": "192 kbps - מומלץ"},
            {"id": "128", "label": "128 kbps - חסכוני"},
            {"id": "96", "label": "96 kbps"},
        ],
        "ffmpeg": extractor.ffmpeg_available(),
        "server_mode": IS_SERVER,
        "settings": {k: v for k, v in settings.items() if k not in SECRET_KEYS},
        "has_remote_token": bool(settings.get("remote_token")),
        "has_gh_token": bool(settings.get("gh_token")),
        "gh": {
            "enabled": bool(settings.get("gh_enabled")),
            "repo": settings.get("gh_repo") or "",
            "workflow": settings.get("gh_workflow") or "download.yml",
            "ready": bool(settings.get("gh_enabled") and settings.get("gh_token")
                          and settings.get("gh_repo")),
        },
        "can_download_locally": report.get("can_download_locally", True),
        "filter_detected": report.get("filter_detected", False),
        "tls": tlsfix.describe(),
    })


@app.post("/api/settings")
def api_settings():
    payload = request.get_json(silent=True) or {}
    # שדה סודי ריק פירושו "אל תשנה" — כדי ששמירה מהממשק לא תמחק טוקן קיים
    for key in SECRET_KEYS:
        if key in payload and not str(payload.get(key) or "").strip():
            payload.pop(key)
    settings = save_settings(payload)
    _diag_cache["report"] = None  # אילוץ בדיקה מחדש בפעם הבאה
    return jsonify({"ok": True,
                    "settings": {k: v for k, v in settings.items()
                                 if k not in SECRET_KEYS}})


@app.get("/api/diagnostics")
def api_diagnostics():
    force = request.args.get("force") == "1"
    if force:
        _diag_cache["report"] = None
        _diag_cache["at"] = 0.0
    settings = load_settings()
    report = current_report()

    remote = {"enabled": bool(settings.get("remote_enabled")),
              "url": settings.get("remote_url") or "",
              "online": False, "detail": ""}
    if settings.get("remote_enabled") and settings.get("remote_url"):
        agent = RemoteAgent(settings["remote_url"], settings.get("remote_token", ""))
        health = agent.health()
        remote["online"] = bool(health.get("ok"))
        remote["detail"] = health.get("error") or health.get("version", "")

    return jsonify({**report, "remote": remote, "ffmpeg": extractor.ffmpeg_available()})


@app.post("/api/analyze")
def api_analyze():
    payload = request.get_json(silent=True) or {}
    url = (payload.get("url") or "").strip()
    if not ALLOWED_URL_RE.match(url):
        return jsonify({"error": "אפשר להזין קישור של יוטיוב בלבד."}), 400

    settings = load_settings()
    cookiefile = settings.get("cookie_file") or None
    proxy = settings.get("proxy") or None

    # בקשה לרשימת הפורמטים בלבד
    if payload.get("formats_only"):
        rows = extractor.list_formats(url, OUTPUT_DIR, cookiefile, proxy)
        return jsonify({"ok": True, "formats": rows})

    try:
        info = extractor.extract_info(url, OUTPUT_DIR,
                                      cookiefile=cookiefile, proxy=proxy)
    except Exception as exc:  # noqa: BLE001
        return jsonify({"error": str(exc)}), 200

    return jsonify({"ok": True, "info": info.to_dict(),
                    "thumb_proxy": f"/api/thumb?v={info.video_id}"})


@app.get("/api/thumb")
def api_thumb():
    """
    משמש כתצוגה מקדימה. אם המסנן חוסם את i.ytimg.com, מוחזרת תמונה חלופית
    כדי שהממשק לא יראה שבור.
    """
    import urllib.request

    vid = request.args.get("v", "")
    if not re.fullmatch(r"[A-Za-z0-9_-]{6,20}", vid):
        return Response(status=400)
    urls = [
        f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg",
        f"https://i.ytimg.com/vi/{vid}/mqdefault.jpg",
    ]
    for u in urls:
        try:
            ctx = tlsfix.relaxed_ssl_context()
            opener = urllib.request.build_opener(
                urllib.request.HTTPSHandler(context=ctx))
            req = urllib.request.Request(
                u, headers={"User-Agent": extractor.BROWSER_UA})
            with opener.open(req, timeout=15) as resp:
                body = resp.read()
            if body[:3] == b"\xff\xd8\xff":  # JPEG תקין
                return Response(body, mimetype="image/jpeg",
                                headers={"Cache-Control": "public, max-age=86400"})
        except Exception:  # noqa: BLE001
            continue
    return Response(status=404)


# ---------------------------------------------------------------------------
# משימות הורדה
# ---------------------------------------------------------------------------

def _gh_ready(settings: dict) -> bool:
    return bool(settings.get("gh_enabled") and settings.get("gh_token")
                and settings.get("gh_repo"))


def _resolve_mode(settings: dict) -> str:
    """
    מחליט איפה ההורדה תרוץ.

    הסדר: אם הרשת לא מסוננת — מקומית (הכי מהיר). אם היא מסוננת —
    מעדיפים את סוכן ה-GitHub, ואם אין כזה, את הסוכן המרוחק הרגיל.
    """
    filtered = not current_report().get("can_download_locally", True)
    # אם המשתמש כיבה את המעבר האוטומטי — מכבדים את הבחירה שלו
    if not filtered or not settings.get("auto_switch_remote", True):
        return "local"
    if _gh_ready(settings):
        return "github"
    if settings.get("remote_enabled") and settings.get("remote_url"):
        return "remote"
    return "local"


@app.post("/api/jobs")
def api_create_job():
    payload = request.get_json(silent=True) or {}
    url = (payload.get("url") or "").strip()
    if not ALLOWED_URL_RE.match(url):
        return jsonify({"error": "אפשר להזין קישור של יוטיוב בלבד."}), 400

    settings = load_settings()
    audio_format = payload.get("format") or settings.get("default_format", "mp3")
    quality = str(payload.get("quality") or settings.get("default_quality", "192"))
    mode = payload.get("mode") or _resolve_mode(settings)

    if mode == "remote" and not (settings.get("remote_enabled")
                                 and settings.get("remote_url")):
        return jsonify({
            "error": "מצב מרוחק התבקש אבל לא הוגדר סוכן. "
                     "עבור להגדרות והזן את כתובת הסוכן."
        }), 400

    if mode == "github" and not _gh_ready(settings):
        return jsonify({
            "error": "מצב GitHub התבקש אבל הסוכן לא מוכן. "
                     "עבור להגדרות, הפעל את סוכן ה-GitHub ומלא מאגר וטוקן."
        }), 400

    job = jobs.create(url, audio_format, quality, mode=mode)
    jobs.start(
        job,
        cookiefile=settings.get("cookie_file") or None,
        proxy=settings.get("proxy") or None,
        remote_runner=(
            (lambda j, ev: run_github_job(j, ev, settings)) if mode == "github"
            else (lambda j, ev: run_remote_job(j, ev, settings))
        ),
    )
    return jsonify({"ok": True, "job": job.to_dict()})


def run_remote_job(job: Job, cancel_event: threading.Event, settings: dict) -> None:
    """
    מריץ את ההורדה בסוכן המרוחק ועוקב אחרי ההתקדמות.
    זה המסלול שמאפשר להוריד גם כשהרשת המקומית מסוננת.
    """
    from core.jobs import human_size

    agent = RemoteAgent(settings["remote_url"], settings.get("remote_token", ""))

    def set_job(**kw):
        for k, v in kw.items():
            setattr(job, k, v)

    try:
        set_job(message="מתחבר לסוכן המרוחק…", phase="connecting")
        health = agent.health()
        if not health.get("ok"):
            raise RuntimeError(
                "הסוכן המרוחק אינו זמין: "
                + str(health.get("error") or "אין תשובה")
            )

        remote_id = agent.create_job(job.url, job.audio_format, job.audio_quality)
        set_job(remote_job_id=remote_id, phase="analyzing",
                message="הסוכן המרוחק מחלץ את פרטי הסרטון…")

        deadline = time.time() + 3600
        last_state = ""
        while time.time() < deadline:
            if cancel_event.is_set():
                set_job(state="cancelled", phase="cancelled",
                        message="ההורדה בוטלה", finished_at=time.time())
                return

            st = agent.status(remote_id)
            if not st.ok:
                time.sleep(1.0)
                continue

            set_job(
                state="running" if st.state in ("queued", "running") else st.state,
                phase=st.phase or job.phase,
                percent=st.percent,
                title=st.title or job.title,
                uploader=st.uploader or job.uploader,
                duration=st.duration or job.duration,
                thumbnail=st.thumbnail or job.thumbnail,
                speed=st.speed,
                eta=st.eta,
                message=st.message or job.message,
            )

            if st.state == "error":
                set_job(state="error", phase="error", error=st.error or "שגיאה בסוכן",
                        finished_at=time.time())
                return

            if st.state == "done":
                set_job(phase="transferring", percent=100.0,
                        message="מוריד את הקובץ מהסוכן המרוחק…")
                name = extractor.sanitize_filename(st.filename or f"{st.title}.mp3")
                dest = OUTPUT_DIR / name
                dest = _unique_path(dest)
                agent.fetch_file(remote_id, dest)
                set_job(state="done", phase="done", percent=100.0,
                        filename=dest.name, filepath=str(dest),
                        filesize=dest.stat().st_size, finished_at=time.time(),
                        message=f"הקובץ נשמר אצלך במחשב ({human_size(dest.stat().st_size)})")
                return

            if last_state != st.state:
                last_state = st.state
            time.sleep(1.2)

        set_job(state="error", phase="error", error="פסק זמן בהמתנה לסוכן המרוחק",
                finished_at=time.time())
    except Exception as exc:  # noqa: BLE001
        set_job(state="error", phase="error",
                error=f"כשל במצב מרוחק: {type(exc).__name__}: {exc}",
                finished_at=time.time(), message="ההורדה נכשלה")


def _unique_path(path: Path) -> Path:
    if not path.exists():
        return path
    stem, suffix, i = path.stem, path.suffix, 2
    while True:
        candidate = path.with_name(f"{stem} ({i}){suffix}")
        if not candidate.exists():
            return candidate
        i += 1


# ---------------------------------------------------------------------------
# סוכן הורדה מבוסס GitHub Actions
# ---------------------------------------------------------------------------

def run_github_job(job: Job, cancel_event: threading.Event, settings: dict) -> None:
    """
    מריץ את ההורדה במכונה של GitHub.

    זה המסלול שעוקף סינון רשת: הריצה מתבצעת ברשת נקייה, והקובץ המוכן
    חוזר אליך כתוצר של הריצה — בלי שרת שיכול להירדם.
    """
    from core.jobs import human_size

    def set_job(**kw):
        for key, value in kw.items():
            setattr(job, key, value)

    agent = GitHubAgent(
        settings.get("gh_token", ""),
        parse_repo(settings.get("gh_repo", "")),
        settings.get("gh_workflow") or "download.yml",
    )

    try:
        set_job(phase="connecting", message="מתחבר לסוכן ה-GitHub…")
        health = agent.health()
        if not health.get("ok"):
            raise RuntimeError("סוכן ה-GitHub אינו זמין: "
                               + str(health.get("error") or "אין תשובה"))

        # חילוץ מקומי של פרטי הסרטון. זה עובד גם כשהרשת מסוננת, כי הנתונים
        # מגיעים מ-youtubei שמסנן התוכן לא חוסם — וכך המשתמש רואה מיד את
        # הכותרת והתמונה, וזוכה גם לזיהוי מהיר אם הקישור שגוי.
        info = None
        try:
            info = extractor.extract_info(
                job.url, OUTPUT_DIR,
                cookiefile=settings.get("cookie_file") or None,
                proxy=settings.get("proxy") or None,
            )
            set_job(title=info.title, uploader=info.uploader,
                    duration=info.duration, thumbnail=info.thumbnail,
                    video_id=info.video_id, client_used=info.client_used)
        except Exception as exc:  # noqa: BLE001
            set_job(message=f"לא הצלחתי לקרוא את פרטי הסרטון ({exc}). ממשיך בכל זאת.")

        tag = slugify_tag(info.video_id if info else "")
        set_job(remote_job_id=tag, phase="dispatching",
                message="מעביר את ההורדה לסוכן ברשת נקייה…")
        agent.dispatch(job.url, job.audio_format, job.audio_quality, tag)

        deadline = time.time() + 3600
        while time.time() < deadline:
            if cancel_event.is_set():
                agent.cancel_run()
                set_job(state="cancelled", phase="cancelled",
                        message="ההורדה בוטלה", finished_at=time.time())
                return

            st = agent.status(tag)
            if not st.ok:
                time.sleep(1.5)
                continue

            set_job(
                state="running" if st.state in ("queued", "running") else st.state,
                phase=st.phase or job.phase,
                percent=st.percent,
                message=st.message or job.message,
                filesize=st.filesize or job.filesize,
            )

            if st.state == "error":
                set_job(state="error", phase="error",
                        error=st.error or "שגיאה בסוכן ה-GitHub",
                        finished_at=time.time(), message="ההורדה נכשלה")
                return

            if st.state == "done":
                set_job(phase="transferring", percent=100.0,
                        message="מוריד את הקובץ המוכן מהסוכן…")
                path, meta = agent.fetch_result(tag, OUTPUT_DIR)
                set_job(
                    state="done", phase="done", percent=100.0,
                    filename=path.name, filepath=str(path),
                    filesize=path.stat().st_size,
                    title=meta.get("title") or st.title or job.title,
                    uploader=meta.get("uploader") or st.uploader or job.uploader,
                    duration=int(meta.get("duration") or st.duration or job.duration),
                    finished_at=time.time(), error=None,
                    message=f"הקובץ נשמר אצלך במחשב ({human_size(path.stat().st_size)})",
                )
                return

            time.sleep(2.0)

        set_job(state="error", phase="error",
                error="פסק זמן בהמתנה לסוכן ה-GitHub",
                finished_at=time.time(), message="ההורדה נכשלה")
    except GitHubError as exc:
        set_job(state="error", phase="error", error=str(exc),
                finished_at=time.time(), message="ההורדה נכשלה")
    except Exception as exc:  # noqa: BLE001
        set_job(state="error", phase="error",
                error=f"כשל במצב GitHub: {type(exc).__name__}: {exc}",
                finished_at=time.time(), message="ההורדה נכשלה")


def _run_gh(args: list[str], timeout: int = 25):
    """מריץ פקודת gh מקומית. משמש רק לקריאת פרטי החשבון המחובר."""
    import shutil
    import subprocess

    exe = shutil.which("gh") or "gh"
    try:
        proc = subprocess.run([exe, *args], capture_output=True, text=True,
                              timeout=timeout)
    except Exception as exc:  # noqa: BLE001
        return None, f"{type(exc).__name__}: {exc}"
    if proc.returncode != 0:
        return None, (proc.stderr or proc.stdout or "").strip()[:300]
    return proc.stdout.strip(), ""


@app.get("/api/gh/status")
def api_gh_status():
    """בודק שהמאגר, הטוקן וקובץ ה-workflow תקינים."""
    settings = load_settings()
    if not settings.get("gh_repo"):
        return jsonify({"ok": False, "error": "לא הוגדר מאגר GitHub."})
    if not settings.get("gh_token"):
        return jsonify({"ok": False, "error": "לא הוגדר טוקן של GitHub."})
    agent = GitHubAgent(settings["gh_token"], parse_repo(settings["gh_repo"]),
                        settings.get("gh_workflow") or "download.yml")
    return jsonify(agent.health())


@app.post("/api/gh/discover")
def api_gh_discover():
    """
    קורא את פרטי החשבון מ-gh CLI שכבר מחובר במחשב.

    זה קורה רק בלחיצה מפורשת של המשתמש בממשק. הטוקן נשמר בקובץ ההגדרות
    המקומי (שמוחרג מ-Git) ולעולם לא נשלח בחזרה לדפדפן.
    """
    token, err = _run_gh(["auth", "token"])
    if not token:
        return jsonify({
            "ok": False,
            "error": "לא הצלחתי לקרוא טוקן מ-gh CLI. "
                     "הרץ במסוף: gh auth login " + (err or ""),
        }), 200

    login = (_run_gh(["api", "user", "--jq", ".login"])[0] or "")
    repos_raw = _run_gh(["repo", "list", "--limit", "100",
                         "--json", "nameWithOwner"])[0] or "[]"
    try:
        repos = [r["nameWithOwner"] for r in json.loads(repos_raw)]
    except Exception:  # noqa: BLE001
        repos = []

    payload: dict = {"gh_enabled": True, "gh_token": token}
    if not load_settings().get("gh_repo") and repos:
        preferred = next(
            (c for c in repos if c.split("/")[-1].rstrip(".") == "audio-studio"),
            "",
        )
        payload["gh_repo"] = preferred or repos[0]

    settings = save_settings(payload)
    return jsonify({
        "ok": True,
        "login": login,
        "repo": settings.get("gh_repo") or "",
        "repos": repos[:30],
        "token_saved": True,
    })


@app.get("/api/jobs")
def api_list_jobs():
    return jsonify({"jobs": [j.to_dict() for j in jobs.all()]})


@app.get("/api/jobs/<job_id>")
def api_get_job(job_id: str):
    job = jobs.get(job_id)
    if not job:
        return jsonify({"error": "משימה לא נמצאה"}), 404
    return jsonify(job.to_dict())


@app.get("/api/jobs/<job_id>/events")
def api_job_events(job_id: str):
    """זרם התקדמות חי (Server-Sent Events)."""
    job = jobs.get(job_id)
    if not job:
        return jsonify({"error": "משימה לא נמצאה"}), 404

    def stream():
        q: queue.Queue = queue.Queue()

        def listener(j: Job) -> None:
            q.put(j)

        jobs.subscribe(job_id, listener)
        try:
            yield _sse(job.to_dict())
            last_ping = time.time()
            while True:
                try:
                    updated = q.get(timeout=1.0)
                    yield _sse(updated.to_dict())
                    if updated.state in ("done", "error", "cancelled"):
                        break
                except queue.Empty:
                    if time.time() - last_ping > 15:
                        last_ping = time.time()
                        yield ": ping\n\n"
                    current = jobs.get(job_id)
                    if not current:
                        break
                    if current.state in ("done", "error", "cancelled"):
                        yield _sse(current.to_dict())
                        break
        finally:
            jobs.unsubscribe(job_id, listener)

    return Response(stream(), mimetype="text/event-stream", headers={
        "Cache-Control": "no-cache, no-store",
        "X-Accel-Buffering": "no",
        "Connection": "keep-alive",
    })


def _sse(data: dict) -> str:
    return "data: " + json.dumps(data, ensure_ascii=False) + "\n\n"


@app.post("/api/jobs/<job_id>/cancel")
def api_cancel_job(job_id: str):
    ok = jobs.cancel(job_id)
    return jsonify({"ok": ok})


@app.delete("/api/jobs/<job_id>")
def api_delete_job(job_id: str):
    return jsonify({"ok": jobs.delete(job_id)})


@app.post("/api/jobs/clear")
def api_clear_jobs():
    return jsonify({"ok": True, "removed": jobs.clear_finished()})


@app.get("/api/jobs/<job_id>/file")
def api_job_file(job_id: str):
    job = jobs.get(job_id)
    if not job or job.state != "done" or not job.filepath:
        return jsonify({"error": "הקובץ אינו זמין"}), 404
    path = Path(job.filepath)
    if not path.exists():
        return jsonify({"error": "הקובץ נמחק מהדיסק"}), 404
    return send_file(path, as_attachment=True, download_name=path.name,
                     conditional=True)


@app.get("/api/jobs/<job_id>/stream")
def api_job_stream(job_id: str):
    """ניגון ישיר בדפדפן (inline) בלי להוריד."""
    job = jobs.get(job_id)
    if not job or job.state != "done" or not job.filepath:
        return jsonify({"error": "הקובץ אינו זמין"}), 404
    path = Path(job.filepath)
    if not path.exists():
        return jsonify({"error": "הקובץ נמחק מהדיסק"}), 404
    return send_file(path, conditional=True)


@app.get("/api/library")
def api_library():
    """כל הקבצים שהורדו אי-פעם, כולל כאלה שאינם במשימות הפעילות."""
    items = []
    for path in sorted(OUTPUT_DIR.glob("*"), key=lambda p: p.stat().st_mtime,
                       reverse=True):
        if path.suffix.lower() not in (".mp3", ".m4a", ".opus", ".wav", ".flac"):
            continue
        items.append({
            "name": path.name,
            "size": path.stat().st_size,
            "modified": path.stat().st_mtime,
        })
    return jsonify({"items": items[:200], "folder": str(OUTPUT_DIR)})


@app.get("/api/library/<path:filename>")
def api_library_file(filename: str):
    """ניגון/הורדה של קובץ מהספרייה, עם הגנה מפני יציאה מהתיקייה."""
    safe = Path(filename).name
    path = OUTPUT_DIR / safe
    if not path.exists() or path.suffix.lower() not in (
            ".mp3", ".m4a", ".opus", ".wav", ".flac"):
        return jsonify({"error": "הקובץ לא נמצא"}), 404
    return send_file(path, conditional=True, download_name=safe)


@app.post("/api/open-folder")
def api_open_folder():
    """פותח את תיקיית ההורדות בסייר הקבצים."""
    import subprocess
    import sys

    if sys.platform.startswith("win"):
        os.startfile(OUTPUT_DIR)  # type: ignore[attr-defined]
    elif sys.platform == "darwin":
        subprocess.Popen(["open", str(OUTPUT_DIR)])
    else:
        subprocess.Popen(["xdg-open", str(OUTPUT_DIR)])
    return jsonify({"ok": True, "folder": str(OUTPUT_DIR)})


# ---------------------------------------------------------------------------
# נקודות קצה של הסוכן המרוחק (לשימוש כשהאתר פרוס בענן)
# ---------------------------------------------------------------------------

def _agent_authorized() -> bool:
    if not AGENT_TOKEN:
        return True  # אין טוקן מוגדר – כנראה הרצה מקומית
    return request.headers.get("X-Agent-Token", "") == AGENT_TOKEN


@app.get("/api/agent/health")
def agent_health():
    from core import tlsfix as _t

    report = current_report()
    return jsonify({
        "ok": True,
        "version": "1.0",
        "ffmpeg": extractor.ffmpeg_available(),
        "server_mode": IS_SERVER,
        "can_download_locally": report.get("can_download_locally", True),
        "tls": _t.describe(),
    })


@app.post("/api/agent/jobs")
def agent_create_job():
    if not _agent_authorized():
        return jsonify({"error": "טוקן שגוי"}), 401
    payload = request.get_json(silent=True) or {}
    url = (payload.get("url") or "").strip()
    if not ALLOWED_URL_RE.match(url):
        return jsonify({"error": "כתובת לא מורשית"}), 400

    job = jobs.create(url, payload.get("audio_format", "mp3"),
                      str(payload.get("audio_quality", "192")), mode="local")
    jobs.start(job)
    return jsonify({"ok": True, "job_id": job.id})


@app.get("/api/agent/jobs/<job_id>")
def agent_job_status(job_id: str):
    if not _agent_authorized():
        return jsonify({"error": "טוקן שגוי"}), 401
    job = jobs.get(job_id)
    if not job:
        return jsonify({"error": "משימה לא נמצאה"}), 404
    return jsonify(job.to_dict())


@app.get("/api/agent/jobs/<job_id>/file")
def agent_job_file(job_id: str):
    if not _agent_authorized():
        return jsonify({"error": "טוקן שגוי"}), 401
    job = jobs.get(job_id)
    if not job or job.state != "done" or not job.filepath:
        return jsonify({"error": "הקובץ אינו זמין"}), 404
    path = Path(job.filepath)
    if not path.exists():
        return jsonify({"error": "הקובץ אינו זמין"}), 404
    return send_file(path, as_attachment=True, download_name=path.name,
                     conditional=True)


@app.get("/api/agent/network")
def agent_network():
    """מאפשר לאבחן מרחוק מה הרשת של הסוכן רואה."""
    report = netcheck.run_diagnostics().to_dict()
    return jsonify(report)


# ---------------------------------------------------------------------------
# הרצה
# ---------------------------------------------------------------------------

def main() -> None:
    # כשמפנים את הפלט לקובץ, Windows בוחר קידוד לפי שפת המערכת (למשל
    # cp1255) וההדפסה של תווי העיצוב קורסת. לכן קובעים UTF-8 מפורשות.
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:  # noqa: BLE001
            pass

    # PORT=0 (שקורה בסביבות מסוימות) גורם לבחירת פורט אקראי — ואז אי אפשר
    # לדעת לאן להתחבר. במקרה כזה חוזרים לברירת המחדל.
    try:
        port = int(os.environ.get("PORT") or 8899)
    except ValueError:
        port = 8899
    if port <= 0:
        port = 8899
    host = os.environ.get("HOST", "127.0.0.1")
    banner = f"""
╔══════════════════════════════════════════════════════════════╗
║   🎵  אולפן השמע – הורדת שמע מיוטיוב                        ║
╠══════════════════════════════════════════════════════════════╣
║   כתובת האתר:  http://{host}:{port}
║   תיקיית הורדות: {OUTPUT_DIR}
║   ffmpeg:  {"זמין ✓" if extractor.ffmpeg_available() else "לא זמין ✗"}
╚══════════════════════════════════════════════════════════════╝
"""
    print(banner)
    if os.environ.get("WERKZEUG_RUN_MAIN") != "true":
        try:
            report = current_report()
            print("  אבחון רשת:", report.get("summary_he"))
            for tip in report.get("advice_he", []):
                print("   •", tip)
            print()
        except Exception as exc:  # noqa: BLE001
            print("  אבחון רשת לא זמין:", exc)

    app.run(host=host, port=port, threaded=True, debug=False, use_reloader=False)


if __name__ == "__main__":
    main()
