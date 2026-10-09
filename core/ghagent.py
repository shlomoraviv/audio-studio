"""
סוכן הורדה מרוחק שמבוסס על GitHub Actions.

למה דווקא GitHub ולא שרת רגיל:
    אין כיום שירות חינמי שמריץ קונטיינר בלי "להירדם" (Render ו-Koyeb
    נרדמים אחרי חוסר פעילות, ו-Cloud Run מתאפס). GitHub Actions מריץ את
    העבודה בשרת נקי בכל בקשה — בלי זמן עלייה, ובלי הגבלת שעות שינה.

איך זה עובד:
    ההורדה מתבצעת ב-runner של GitHub, שהרשת שלו אינה מסוננת, והקובץ
    חוזר אל המחשב כקבצ "artifact" שהאתר מוריד ומחלץ.

הפרוטוקול (GitHub REST API):
    POST /repos/{repo}/actions/workflows/{wf}/dispatches   -> הפעלת הריצה
    GET  /repos/{repo}/actions/workflows/{wf}/runs         -> איתור הריצה
    GET  /repos/{repo}/actions/runs/{id}                   -> מצב ההתקדמות
    GET  /repos/{repo}/actions/runs/{id}/artifacts         -> רשימת הקבצים
    GET  /repos/{repo}/actions/artifacts/{id}/zip          -> הקובץ עצמו
"""

from __future__ import annotations

import io
import json
import re
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path

from .agent import RemoteStatus

API = "https://api.github.com"
MEDIA_SUFFIXES = (".mp3", ".m4a", ".opus", ".wav", ".flac", ".ogg", ".webm",
                  ".mp4")

# GitHub מחזיר 302 להעברה מאוחסנת. אסור לשלוח לשם את הטוקן.
_REDIRECT_CODES = (301, 302, 303, 307, 308)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """
    מונע מ-urllib לעקוב אחרי הפניות מעצמו.

    בלי זה, ההורדה של תוצר הריצה נשלחת לאחסון של GitHub *יחד עם* הטוקן,
    והאחסון דוחה אותה (401). לכן קוראים את כתובת ההפניה ומבקשים בלעדיו.
    """

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: D102
        return None


def _no_redirect_opener() -> urllib.request.OpenerDirector:
    return urllib.request.build_opener(_NoRedirect)


class GitHubError(RuntimeError):
    """שגיאה מוסברת מול GitHub."""


def _href_he(status: int) -> str:
    return {
        401: "הטוקן של GitHub שגוי או שפג תוקפו.",
        403: "אין הרשאה לפעולה הזו. לטוקן צריך הרשאות repo ו-workflow",
        404: "המאגר או קובץ ה-workflow לא נמצאו.",
        422: "הבקשה נדחתה. ודא שה-workflow מוגדר עם workflow_dispatch.",
    }.get(status, "")


class GitHubAgent:
    """מתקשר עם GitHub כדי להריץ הורדה ולמשוך את התוצאה."""

    def __init__(self, token: str, repo: str, workflow: str = "download.yml",
                 ref: str = "main", timeout: int = 30):
        self.token = (token or "").strip()
        self.repo = (repo or "").strip().strip("/")
        self.workflow = (workflow or "download.yml").strip()
        self.ref = ref or "main"
        self.timeout = timeout
        self._run_id: int | None = None

    # -- שכבת HTTP ---------------------------------------------------------
    def _headers(self, accept: str = "application/vnd.github+json") -> dict:
        return {
            "Authorization": f"Bearer {self.token}",
            "Accept": accept,
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "AudioStudio-GitHub-Agent/1.0",
        }

    def _open(self, url: str, method: str = "GET", payload: dict | None = None,
              accept: str = "application/vnd.github+json", auth: bool = True,
              timeout: int | None = None):
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        headers = self._headers(accept) if auth else {"User-Agent": "AudioStudio/1.0"}
        if data:
            headers["Content-Type"] = "application/json"
        return urllib.request.Request(url, data=data, headers=headers,
                                      method=method)

    def _json(self, path: str, method: str = "GET",
              payload: dict | None = None) -> dict:
        url = path if path.startswith("http") else API + path
        req = self._open(url, method, payload)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                body = resp.read()
                return json.loads(body) if body else {}
        except urllib.error.HTTPError as exc:
            detail = ""
            try:
                detail = exc.read().decode("utf-8", "replace")[:300]
            except Exception:  # noqa: BLE001
                pass
            hint = _href_he(exc.code)
            raise GitHubError(
                f"GitHub החזיר {exc.code}. {hint} {detail}".strip()
            ) from exc
        except urllib.error.URLError as exc:
            raise GitHubError(
                f"לא ניתן להגיע ל-GitHub: {exc.reason}. "
                "בדוק את החיבור לרשת."
            ) from exc

    # -- בדיקות ------------------------------------------------------------
    def health(self) -> dict:
        """בודק טוקן, גישה למאגר, וקיום ה-workflow."""
        if not self.token:
            return {"ok": False, "error": "לא הוגדר טוקן של GitHub."}
        if not re.fullmatch(r"[\w.-]+/[\w.-]+", self.repo):
            return {"ok": False,
                    "error": "שם המאגר חייב להיות בצורה owner/name."}
        try:
            info = self._json(f"/repos/{self.repo}")
        except GitHubError as exc:
            return {"ok": False, "error": str(exc)}

        workflows: list[dict] = []
        try:
            data = self._json(
                f"/repos/{self.repo}/actions/workflows?per_page=100")
            workflows = data.get("workflows", [])
        except GitHubError:
            workflows = []

        found = next((w for w in workflows
                      if w.get("path", "").endswith("/" + self.workflow)
                      or w.get("name") == self.workflow
                      or w.get("path", "").endswith(self.workflow)), None)

        if not found:
            return {
                "ok": False,
                "repo": info.get("full_name"),
                "private": info.get("private"),
                "error": f"לא נמצא workflow בשם {self.workflow} במאגר. "
                         f"קיימים: {', '.join(w.get('path', '?') for w in workflows) or 'אין'}",
            }

        return {
            "ok": True,
            "repo": info.get("full_name"),
            "private": bool(info.get("private")),
            "default_branch": info.get("default_branch"),
            "workflow": found.get("path"),
            "workflow_state": found.get("state"),
            "workflow_name": found.get("name"),
        }

    # -- הפעלה -------------------------------------------------------------
    def dispatch(self, url: str, audio_format: str, audio_quality: str,
                 tag: str) -> None:
        """מפעיל ריצה חדשה. שם הריצה יכיל את התגית כדי לאתר אותה אחר כך."""
        self._run_id = None
        self._json(
            f"/repos/{self.repo}/actions/workflows/{self.workflow}/dispatches",
            method="POST",
            payload={
                "ref": self.ref,
                "inputs": {
                    "tag": tag,
                    "url": url,
                    "audio_format": audio_format,
                    "audio_quality": str(audio_quality),
                },
            },
        )

    # -- איתור ומצב --------------------------------------------------------
    def run_name(self, tag: str) -> str:
        return f"audio:{tag}"

    def cancel_run(self) -> bool:
        """מבטל את הריצה הפעילה (למשל כשהמשתמש מבטל בדפדפן)."""
        if self._run_id is None:
            return False
        try:
            self._json(f"/repos/{self.repo}/actions/runs/{self._run_id}/cancel",
                       method="POST")
            return True
        except GitHubError:
            return False

    def find_run(self, tag: str, timeout: float = 90.0) -> dict | None:
        """מאתר את הריצה של הבקשה שלנו לפי שם הריצה הייחודי."""
        target = self.run_name(tag)
        deadline = time.time() + timeout
        while time.time() < deadline:
            try:
                data = self._json(
                    f"/repos/{self.repo}/actions/workflows/{self.workflow}"
                    f"/runs?event=workflow_dispatch&per_page=50")
            except GitHubError:
                time.sleep(2.0)
                continue
            for run in data.get("workflow_runs", []):
                if run.get("name") == target or run.get("display_title") == target:
                    self._run_id = run.get("id")
                    return run
            time.sleep(2.0)
        return None

    def status(self, tag: str) -> RemoteStatus:
        """ממיר את מצב הריצה ב-GitHub למצב שהאתר מכיר."""
        if self._run_id is None:
            run = self.find_run(tag)
            if not run:
                return RemoteStatus(ok=False, error="לא נמצאה הריצה ב-GitHub")
        else:
            try:
                run = self._json(f"/repos/{self.repo}/actions/runs/{self._run_id}")
            except GitHubError as exc:
                return RemoteStatus(ok=False, error=str(exc))

        status = run.get("status") or ""
        conclusion = run.get("conclusion")
        rid = run.get("id")

        # אין ל-GitHub דיווח התקדמות בבתים, ולכן מציגים התקדמות בלתי
        # קצובה (percent=0) במקום להמציא אחוזים.
        if status in ("queued", "requested", "waiting", "pending"):
            return RemoteStatus(ok=True, state="queued", phase="queued",
                                percent=0.0,
                                message="הסוכן ממתין למכונה פנויה ב-GitHub…")
        if status == "in_progress":
            return RemoteStatus(
                ok=True, state="running", phase="downloading", percent=0.0,
                message="הסוכן מוריד את השמע ברשת נקייה…")
        if status != "completed":
            return RemoteStatus(ok=True, state="running", phase="downloading",
                                percent=0.0, message="הסוכן עובד…")

        if conclusion not in ("success", "neutral"):
            detail = {
                "failure": "הריצה נכשלה בסוכן.",
                "cancelled": "הריצה בוטלה.",
                "timed_out": "הריצה עברה את מגבלת הזמן.",
                "startup_failure": "הסוכן לא הצליח לעלות.",
            }.get(conclusion, f"הריצה הסתיימה בסטטוס {conclusion}.")
            return RemoteStatus(ok=True, state="error", error=detail,
                                message="ההורדה נכשלה",
                                phase="error")

        # הריצה הסתיימה בהצלחה — אבל ייתכן שהסקריפט עצמו דיווח על כשל
        # (הוא כותב error.json כדי שהאתר יקבל הודעה אמיתית).
        try:
            err = self._read_result_file(rid, "error.json")
        except GitHubError as exc:
            return RemoteStatus(ok=True, state="error",
                                error=f"לא ניתן לקרוא את התוצאה: {exc}",
                                message="ההורדה נכשלה", phase="error")
        if err:
            return RemoteStatus(ok=True, state="error",
                                error=err.get("error") or "ההורדה נכשלה בסוכן",
                                message="ההורדה נכשלה", phase="error")

        meta = self._read_result_file(rid, "meta.json") or {}
        return RemoteStatus(
            ok=True, state="done", phase="transferring", percent=100.0,
            title=meta.get("title") or "",
            uploader=meta.get("uploader") or "",
            duration=int(meta.get("duration") or 0),
            filename=meta.get("file") or "",
            filesize=int(meta.get("filesize") or 0),
            message="הסוכן סיים — מוריד את הקובץ אליך",
        )

    # -- הורדת התוצאה ------------------------------------------------------
    def _artifact_id(self, run_id: int) -> int:
        data = self._json(f"/repos/{self.repo}/actions/runs/{run_id}/artifacts")
        arts = data.get("artifacts", [])
        if not arts:
            raise GitHubError("הסוכן לא העלה קובץ תוצאה. "
                              "ייתכן שהריצה נכשלה לפני ההורדה.")
        for a in arts:
            if a.get("name") == "audio":
                return int(a["id"])
        return int(arts[0]["id"])

    def _download_zip(self, artifact_id: int) -> bytes:
        """מוריד את קובץ ה-artifact. GitHub מחזיר הפניה לאחסון בלי הרשאה."""
        url = f"{API}/repos/{self.repo}/actions/artifacts/{artifact_id}/zip"
        req = self._open(url, accept="application/vnd.github+json")
        try:
            # עוקבים אחרי ההפניה ידנית — ולא שולחים לשם את הטוקן
            with _no_redirect_opener().open(req, timeout=self.timeout) as resp:
                return resp.read()
        except urllib.error.HTTPError as exc:
            if exc.code in _REDIRECT_CODES:
                location = exc.headers.get("Location")
                if not location:
                    raise GitHubError("GitHub לא סיפק כתובת להורדת התוצאה.") from exc
                # הכתובת חתומה לזמן קצר — בלי כותרת הרשאה
                plain = urllib.request.Request(
                    location, headers={"User-Agent": "AudioStudio/1.0"})
                try:
                    with urllib.request.urlopen(plain, timeout=300) as resp:
                        return resp.read()
                except urllib.error.HTTPError as inner:
                    raise GitHubError(
                        f"הורדת התוצר מהאחסון נכשלה ({inner.code}).") from inner
                except urllib.error.URLError as inner:
                    raise GitHubError(
                        f"הורדת התוצר נכשלה: {inner.reason}") from inner
            if exc.code == 404:
                raise GitHubError("התוצר של הריצה עוד לא מוכן ב-GitHub.") from exc
            raise GitHubError(f"הורדת התוצאה נכשלה ({exc.code}).") from exc
        except urllib.error.URLError as exc:
            raise GitHubError(f"הורדת התוצאה נכשלה: {exc.reason}") from exc

    def _read_result_file(self, run_id: int, name: str) -> dict | None:
        """קורא קובץ JSON מתוך קבצ התוצאה, בלי לחלץ אותו לדיסק."""
        aid = self._artifact_id(run_id)
        blob = self._download_zip(aid)
        try:
            with zipfile.ZipFile(io.BytesIO(blob)) as zf:
                match = next(
                    (n for n in zf.namelist()
                     if Path(n).name == name), None)
                if not match:
                    return None
                return json.loads(zf.read(match).decode("utf-8"))
        except (zipfile.BadZipFile, json.JSONDecodeError) as exc:
            raise GitHubError(f"קובץ התוצאה פגום: {exc}") from exc

    def fetch_result(self, tag: str, outdir: Path) -> tuple[Path, dict]:
        """מושך את קובץ המדיה מהריצה אל תיקיית ההורדות."""
        if self._run_id is None:
            run = self.find_run(tag)
            if not run:
                raise GitHubError("לא נמצאה הריצה ב-GitHub")
        run_id = int(self._run_id)

        aid = self._artifact_id(run_id)
        blob = self._download_zip(aid)

        with zipfile.ZipFile(io.BytesIO(blob)) as zf:
            names = zf.namelist()

            err = next((n for n in names if Path(n).name == "error.json"), None)
            if err:
                info = json.loads(zf.read(err).decode("utf-8"))
                raise GitHubError(info.get("error") or "ההורדה נכשלה בסוכן")

            meta: dict = {}
            meta_name = next((n for n in names
                              if Path(n).name == "meta.json"), None)
            if meta_name:
                meta = json.loads(zf.read(meta_name).decode("utf-8"))

            media_name = meta.get("file")
            if not media_name:
                media_name = next(
                    (n for n in names
                     if n.lower().endswith(MEDIA_SUFFIXES)), None)
            if not media_name or media_name not in names:
                raise GitHubError("לא נמצא קובץ מדיה בתוצאת הסוכן.")

            data = zf.read(media_name)

        if not data:
            raise GitHubError("קובץ המדיה שהתקבל ריק.")

        outdir.mkdir(parents=True, exist_ok=True)
        suffix = Path(media_name).suffix or ".mp3"
        from . import extractor

        base = meta.get("title") or Path(media_name).stem
        fname = extractor.sanitize_filename(f"{base}{suffix}")
        dest = outdir / fname
        stem, i = dest.stem, 2
        while dest.exists():
            dest = dest.with_name(f"{stem} ({i}){suffix}")
            i += 1
        dest.write_bytes(data)
        return dest, meta


def slugify_tag(video_id: str) -> str:
    """תגית בטוחה להעברה כקלט של workflow."""
    safe = re.sub(r"[^A-Za-z0-9_-]", "", video_id or "")[:20] or "job"
    return f"{safe}-{int(time.time() * 1000) % 100000000:08d}"


def parse_repo(value: str) -> str:
    """מקבל כתובת מאגר מלאה או owner/name ומחזיר owner/name."""
    value = (value or "").strip()
    m = re.search(r"github\.com[:/]+([\w.-]+/[\w.-]+?)(?:\.git)?/?$", value)
    if m:
        return m.group(1)
    return value.strip("/")


def quote(value: str) -> str:
    return urllib.parse.quote(value, safe="")
