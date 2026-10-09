"""
מנהל המשימות: תור הורדות עם התקדמות חיה וביטול.

כל הורדה רצה ב-thread נפרד כדי שממשק המשתמש יישאר מגיב, וההתקדמות
נשמרת בזיכרון ומוזרמת לדפדפן דרך Server-Sent Events.
"""

from __future__ import annotations

import threading
import time
import uuid
from dataclasses import dataclass, field, asdict
from pathlib import Path
from typing import Any, Callable

from . import extractor


@dataclass
class Job:
    id: str
    url: str
    audio_format: str = "mp3"
    audio_quality: str = "192"
    mode: str = "local"              # local | remote
    state: str = "queued"            # queued | running | done | error | cancelled
    phase: str = "queued"
    percent: float = 0.0
    title: str = ""
    uploader: str = ""
    duration: int = 0
    thumbnail: str | None = None
    video_id: str = ""
    client_used: str = ""
    filename: str | None = None
    filepath: str | None = None
    filesize: int = 0
    speed: float | None = None
    eta: int | None = None
    message: str = ""
    error: str | None = None
    remote_job_id: str | None = None
    created_at: float = field(default_factory=time.time)
    finished_at: float | None = None

    def to_dict(self) -> dict:
        d = asdict(self)
        d.pop("filepath", None)  # לא חושפים נתיב מקומי ללקוח
        d["duration_text"] = extractor.format_duration(self.duration)
        d["size_text"] = human_size(self.filesize)
        d["speed_text"] = human_speed(self.speed)
        return d


def human_size(num: int | None) -> str:
    if not num:
        return "—"
    for unit in ("B", "KB", "MB", "GB"):
        if num < 1024:
            return f"{num:.0f} {unit}" if unit == "B" else f"{num:.1f} {unit}"
        num /= 1024
    return f"{num:.1f} TB"


def human_speed(num: float | None) -> str:
    if not num:
        return ""
    return human_size(int(num)) + "/s"


class JobManager:
    """ניהול כל המשימות של התהליך הזה."""

    def __init__(self, outdir: Path):
        self.outdir = outdir
        self._jobs: dict[str, Job] = {}
        self._lock = threading.RLock()
        self._listeners: dict[str, list[Callable[[Job], None]]] = {}
        self._cancels: dict[str, threading.Event] = {}

    # -- API בסיסי ---------------------------------------------------------
    def create(self, url: str, audio_format: str, audio_quality: str,
               mode: str = "local") -> Job:
        job = Job(
            id=uuid.uuid4().hex[:12],
            url=url,
            audio_format=audio_format,
            audio_quality=audio_quality,
            mode=mode,
        )
        with self._lock:
            self._jobs[job.id] = job
            self._cancels[job.id] = threading.Event()
        return job

    def get(self, job_id: str) -> Job | None:
        return self._jobs.get(job_id)

    def all(self) -> list[Job]:
        return sorted(self._jobs.values(), key=lambda j: j.created_at, reverse=True)

    def cancel(self, job_id: str) -> bool:
        ev = self._cancels.get(job_id)
        job = self._jobs.get(job_id)
        if not ev or not job:
            return False
        ev.set()
        if job.state in ("queued", "running"):
            self._update(job, state="cancelled", phase="cancelled",
                         message="ההורדה בוטלה על ידך")
        return True

    def delete(self, job_id: str) -> bool:
        with self._lock:
            job = self._jobs.pop(job_id, None)
            self._cancels.pop(job_id, None)
        if not job:
            return False
        if job.filepath:
            try:
                Path(job.filepath).unlink(missing_ok=True)
            except OSError:
                pass
        return True

    def clear_finished(self) -> int:
        removed = 0
        for job in list(self._jobs.values()):
            if job.state in ("done", "error", "cancelled"):
                self.delete(job.id)
                removed += 1
        return removed

    # -- עדכון ומאזינים -----------------------------------------------------
    def subscribe(self, job_id: str, fn: Callable[[Job], None]) -> None:
        self._listeners.setdefault(job_id, []).append(fn)

    def unsubscribe(self, job_id: str, fn: Callable[[Job], None]) -> None:
        lst = self._listeners.get(job_id)
        if lst and fn in lst:
            lst.remove(fn)

    def _update(self, job: Job, **changes: Any) -> None:
        for key, value in changes.items():
            setattr(job, key, value)
        for fn in list(self._listeners.get(job.id, [])):
            try:
                fn(job)
            except Exception:  # noqa: BLE001
                pass

    # -- הפעלה -------------------------------------------------------------
    def start(
        self,
        job: Job,
        cookiefile: str | None = None,
        proxy: str | None = None,
        remote_runner: Callable[[Job, threading.Event], None] | None = None,
    ) -> None:
        """מפעיל את המשימה ברקע."""
        cancel_event = self._cancels[job.id]

        def worker() -> None:
            try:
                self._update(job, state="running", phase="analyzing",
                             message="מחלץ את פרטי הסרטון…")

                # כל מצב שאינו מקומי עובר לסוכן. הבדיקה היא על המצב ולא
                # על סוג הסוכן, כדי שמצב חדש לא יפול בטעות למסלול המקומי.
                if remote_runner is not None and job.mode in ("remote", "github"):
                    remote_runner(job, cancel_event)
                    return

                info = extractor.extract_info(
                    job.url, self.outdir, cookiefile, proxy,
                    progress=lambda msg: self._update(job, message=msg),
                )
                self._update(
                    job,
                    title=info.title,
                    uploader=info.uploader,
                    duration=info.duration,
                    thumbnail=info.thumbnail,
                    video_id=info.video_id,
                    client_used=info.client_used,
                    phase="downloading",
                    message="מוריד את השמע…",
                )

                def on_progress(data: dict) -> None:
                    self._update(
                        job,
                        phase=data.get("phase", job.phase),
                        percent=float(data.get("percent") or 0.0),
                        speed=data.get("speed"),
                        eta=data.get("eta"),
                    )

                path = extractor.download_audio(
                    url=job.url,
                    outdir=self.outdir,
                    audio_format=job.audio_format,
                    audio_quality=job.audio_quality,
                    cookiefile=cookiefile,
                    proxy=proxy,
                    expected_duration=info.duration,
                    on_progress=on_progress,
                    on_log=lambda msg: self._update(job, message=msg),
                    cancel_event=cancel_event,
                )

                self._update(
                    job,
                    state="done",
                    phase="done",
                    percent=100.0,
                    filename=path.name,
                    filepath=str(path),
                    filesize=path.stat().st_size,
                    finished_at=time.time(),
                    message="ההורדה הושלמה בהצלחה",
                    error=None,
                )
            except extractor.DownloadBlocked as exc:
                self._update(job, state="error", phase="error", error=str(exc),
                             finished_at=time.time(), message="ההורדה נכשלה")
            except Exception as exc:  # noqa: BLE001
                import yt_dlp

                if isinstance(exc, yt_dlp.utils.DownloadCancelled):
                    self._update(job, state="cancelled", phase="cancelled",
                                 message="ההורדה בוטלה", finished_at=time.time())
                else:
                    self._update(job, state="error", phase="error",
                                 error=f"{type(exc).__name__}: {exc}",
                                 finished_at=time.time(), message="שגיאה לא צפויה")

        threading.Thread(target=worker, name=f"job-{job.id}", daemon=True).start()
