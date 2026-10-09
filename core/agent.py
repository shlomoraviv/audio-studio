"""
לקוח לסוכן ההורדה המרוחק.

זה הרכיב שמאפשר לאתר לעבוד גם כשהרשת של המשתמש מסוננת:
ההורדה עצמה מתבצעת בשרת חיצוני (למשל Render), והקובץ המוכן
נמשך חזרה אל המחשב המקומי.

הפרוטוקול:
    GET  /api/agent/health              -> האם הסוכן חי ומה הוא יודע לעשות
    POST /api/agent/jobs                -> יצירת הורדה חדשה, מחזיר job_id
    GET  /api/agent/jobs/<id>           -> מצב ההתקדמות
    GET  /api/agent/jobs/<id>/file      -> הקובץ המוכן
"""

from __future__ import annotations

import json
import ssl
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path

# מותר גם localhost (לבדיקות) וגם דומיין רגיל
DEFAULT_TIMEOUT = 30


@dataclass
class RemoteStatus:
    ok: bool
    state: str = ""
    phase: str = ""
    percent: float = 0.0
    title: str = ""
    uploader: str = ""
    duration: int = 0
    thumbnail: str | None = None
    filename: str | None = None
    filesize: int = 0
    speed: float | None = None
    eta: int | None = None
    message: str = ""
    error: str | None = None


class RemoteAgent:
    """מתקשר עם סוכן ההורדה המרוחק."""

    def __init__(self, base_url: str, token: str = "", timeout: int = DEFAULT_TIMEOUT):
        self.base_url = (base_url or "").rstrip("/")
        self.token = token or ""
        self.timeout = timeout

    # -- עזר ---------------------------------------------------------------
    def _opener(self) -> urllib.request.OpenerDirector:
        from . import tlsfix

        ctx = tlsfix.relaxed_ssl_context()
        return urllib.request.build_opener(urllib.request.HTTPSHandler(context=ctx))

    def _headers(self) -> dict:
        h = {"User-Agent": "AudioStudio-Local/1.0", "Accept": "application/json"}
        if self.token:
            h["X-Agent-Token"] = self.token
        return h

    def _request(self, path: str, method: str = "GET", payload: dict | None = None,
                 stream: bool = False, timeout: int | None = None):
        url = f"{self.base_url}{path}"
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        headers = self._headers()
        if data:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        return self._opener().open(req, timeout=timeout or self.timeout)

    # -- פעולות ------------------------------------------------------------
    def health(self) -> dict:
        try:
            with self._request("/api/agent/health", timeout=15) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except Exception as exc:  # noqa: BLE001
            return {"ok": False, "error": f"{type(exc).__name__}: {exc}"}

    def create_job(self, url: str, audio_format: str, audio_quality: str) -> str:
        with self._request(
            "/api/agent/jobs",
            method="POST",
            payload={"url": url, "audio_format": audio_format,
                     "audio_quality": audio_quality},
        ) as resp:
            body = json.loads(resp.read().decode("utf-8"))
        if not body.get("job_id"):
            raise RuntimeError(body.get("error") or "הסוכן המרוחק לא החזיר מזהה משימה")
        return body["job_id"]

    def status(self, job_id: str) -> RemoteStatus:
        try:
            with self._request(f"/api/agent/jobs/{job_id}", timeout=20) as resp:
                body = json.loads(resp.read().decode("utf-8"))
        except Exception as exc:  # noqa: BLE001
            return RemoteStatus(ok=False, error=f"{type(exc).__name__}: {exc}")
        return RemoteStatus(
            ok=True,
            state=body.get("state", ""),
            phase=body.get("phase", ""),
            percent=float(body.get("percent") or 0.0),
            title=body.get("title") or "",
            uploader=body.get("uploader") or "",
            duration=int(body.get("duration") or 0),
            thumbnail=body.get("thumbnail"),
            filename=body.get("filename"),
            filesize=int(body.get("filesize") or 0),
            speed=body.get("speed"),
            eta=body.get("eta"),
            message=body.get("message") or "",
            error=body.get("error"),
        )

    def fetch_file(self, job_id: str, dest: Path) -> Path:
        """מוריד את הקובץ המוכן מהסוכן המרוחק אל הדיסק המקומי."""
        dest.parent.mkdir(parents=True, exist_ok=True)
        with self._request(f"/api/agent/jobs/{job_id}/file", stream=True,
                           timeout=600) as resp:
            with open(dest, "wb") as fh:
                while True:
                    chunk = resp.read(64 * 1024)
                    if not chunk:
                        break
                    fh.write(chunk)
        return dest
