"""
עטיפה סביב yt-dlp: חילוץ מידע והורדת שמע.

שני חידושים חשובים כאן:

1. שרשרת לקוחות (player_client) עם נפילה מדורגת.
   לקוח ה"ווב" הרגיל מייצר שגיאה "Sign in to confirm you're not a bot"
   בחשבונות ורשתות רבות. לקוחות הנייד (android/ios) מדברים ישירות עם
   youtubei.googleapis.com, שזה בדיוק המסלול שעובד גם מאחורי מסננים.

2. אימות תוצאת ההורדה.
   אם ההורדה "הצליחה" אבל הקובץ שהתקבל ריק, בלי ערוץ שמע, או קצר
   באופן חשוד – סימן שמסנן תוכן החליף את המדיה. אנחנו מזהים את זה
   ומחזירים שגיאה מוסברת במקום קובץ שבור.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Sequence

import yt_dlp

# סדר נסיוני להורדה. הראשון שהצליח – מנצח.
# זו הליבה של ההתמודדות עם שגיאת "אני לא רובוט".
CLIENT_LADDER: Sequence[Sequence[str]] = (
    ["android"],
    ["ios"],
    ["android", "web_safari"],
    ["tv_simply"],
    ["web_safari"],
    ["default"],
)

BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)

# מספר החרטומים לשמירה על שם קובץ חוקי בווינדוס
_ILLEGAL = re.compile(r'[<>:"/\\|?*\x00-\x1f]')


class DownloadBlocked(RuntimeError):
    """נזרק כשמסנן תוכן החליף את המדיה או חסם את הגישה."""


class ExtractionFailed(RuntimeError):
    """כל שיטות החילוץ נכשלו."""


@dataclass
class MediaInfo:
    video_id: str
    title: str
    uploader: str
    duration: int
    thumbnail: str | None
    webpage_url: str
    view_count: int | None
    upload_date: str | None
    is_playlist: bool = False
    entries: int = 0
    client_used: str = ""

    def to_dict(self) -> dict:
        return {
            "video_id": self.video_id,
            "title": self.title,
            "uploader": self.uploader,
            "duration": self.duration,
            "duration_text": format_duration(self.duration),
            "thumbnail": self.thumbnail,
            "webpage_url": self.webpage_url,
            "view_count": self.view_count,
            "upload_date": self.upload_date,
            "is_playlist": self.is_playlist,
            "entries": self.entries,
            "client_used": self.client_used,
        }


def format_duration(seconds: int | float | None) -> str:
    if not seconds:
        return "0:00"
    seconds = int(seconds)
    h, rem = divmod(seconds, 3600)
    m, s = divmod(rem, 60)
    return f"{h}:{m:02d}:{s:02d}" if h else f"{m}:{s:02d}"


def sanitize_filename(name: str, max_len: int = 120) -> str:
    name = _ILLEGAL.sub("_", name)
    name = re.sub(r"\s+", " ", name).strip(" .")
    if len(name) > max_len:
        name = name[:max_len].rstrip()
    return name or "audio"


def ffmpeg_path() -> str | None:
    """
    מחזיר נתיב ל-ffmpeg.

    עדיפות: ffmpeg מותקן במערכת -> החבילה imageio-ffmpeg שמגיעה עם בינארי מובנה.
    כך המשתמש לא צריך להתקין שום דבר בעצמו.
    """
    from shutil import which

    found = which("ffmpeg")
    if found:
        return found
    try:
        import imageio_ffmpeg

        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:  # noqa: BLE001
        return None


def ffmpeg_available() -> bool:
    return ffmpeg_path() is not None


def _base_opts(
    outdir: Path,
    client: Sequence[str],
    cookiefile: str | None = None,
    proxy: str | None = None,
) -> dict:
    opts: dict = {
        "quiet": True,
        "no_warnings": True,
        "noprogress": True,
        "noplaylist": True,
        "socket_timeout": 30,
        "retries": 5,
        "fragment_retries": 5,
        "extractor_retries": 3,
        "windowsfilenames": True,
        "trim_file_name": 120,
        "http_headers": {"User-Agent": BROWSER_UA, "Accept-Language": "he,en;q=0.9"},
        "extractor_args": {"youtube": {"player_client": list(client)}},
        "outtmpl": str(outdir / "%(title)s [%(id)s].%(ext)s"),
    }
    if cookiefile and os.path.exists(cookiefile):
        opts["cookiefile"] = cookiefile
    if proxy:
        opts["proxy"] = proxy
    return opts


# ---------------------------------------------------------------------------
# שלב 1: חילוץ מידע
# ---------------------------------------------------------------------------

def extract_info(
    url: str,
    outdir: Path,
    cookiefile: str | None = None,
    proxy: str | None = None,
    progress: Callable[[str], None] | None = None,
) -> MediaInfo:
    """מחלץ מטא-נתונים, תוך נסיון של כמה לקוחות לפי הסדר."""
    errors: list[str] = []

    for client in CLIENT_LADDER:
        label = "+".join(client)
        if progress:
            progress(f"מנסה לקוח חילוץ: {label}")
        opts = _base_opts(outdir, client, cookiefile, proxy)
        opts["skip_download"] = True
        opts["format"] = None  # לא בוחרים פורמט בשלב הזה
        try:
            with yt_dlp.YoutubeDL(opts) as ydl:
                raw = ydl.extract_info(url, download=False)
        except Exception as exc:  # noqa: BLE001
            msg = str(exc).split("\n")[0]
            errors.append(f"{label}: {msg}")
            continue

        if not raw:
            errors.append(f"{label}: לא הוחזרו נתונים")
            continue

        if raw.get("_type") == "playlist":
            entries = raw.get("entries") or []
            first = next((e for e in entries if e), None)
            if not first:
                errors.append(f"{label}: רשימה ריקה")
                continue
            return MediaInfo(
                video_id=first.get("id") or "",
                title=raw.get("title") or first.get("title") or "רשימת השמעה",
                uploader=raw.get("uploader") or first.get("uploader") or "",
                duration=sum((e.get("duration") or 0) for e in entries if e),
                thumbnail=first.get("thumbnail"),
                webpage_url=url,
                view_count=None,
                upload_date=None,
                is_playlist=True,
                entries=len([e for e in entries if e]),
                client_used=label,
            )

        return MediaInfo(
            video_id=raw.get("id") or "",
            title=raw.get("title") or "ללא שם",
            uploader=raw.get("uploader") or raw.get("channel") or "",
            duration=int(raw.get("duration") or 0),
            thumbnail=raw.get("thumbnail"),
            webpage_url=raw.get("webpage_url") or url,
            view_count=raw.get("view_count"),
            upload_date=raw.get("upload_date"),
            client_used=label,
        )

    raise ExtractionFailed(
        "לא הצלחתי לחלץ את פרטי הסרטון. נסיונות:\n" + "\n".join(f"  • {e}" for e in errors)
    )


# ---------------------------------------------------------------------------
# שלב 2: אימות הקובץ שהתקבל
# ---------------------------------------------------------------------------

@dataclass
class FileProbe:
    has_audio: bool
    duration: float
    size: int
    video_streams: int
    audio_streams: int


def probe_media_file(path: Path) -> FileProbe | None:
    """בודק את הקובץ עם ffmpeg ומחזיר האם יש בו ערוץ שמע ובאיזה אורך."""
    exe = ffmpeg_path()
    if not exe or not path.exists():
        return None
    try:
        proc = subprocess.run(
            [exe, "-hide_banner", "-i", str(path)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=60,
        )
    except Exception:  # noqa: BLE001
        return None

    out = (proc.stderr or "") + (proc.stdout or "")
    dur_match = re.search(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", out)
    duration = 0.0
    if dur_match:
        h, m, s = dur_match.groups()
        duration = int(h) * 3600 + int(m) * 60 + float(s)

    audio_streams = len(re.findall(r"Stream #\d+:\d+.*?: Audio:", out))
    video_streams = len(re.findall(r"Stream #\d+:\d+.*?: Video:", out))

    return FileProbe(
        has_audio=audio_streams > 0,
        duration=duration,
        size=path.stat().st_size,
        video_streams=video_streams,
        audio_streams=audio_streams,
    )


def verify_download(path: Path, expected_duration: int | None) -> None:
    """
    זורק DownloadBlocked אם הקובץ שנוצר אינו שמע אמיתי.

    זה בדיוק המקרה שבו מסנן תוכן מחזיר קליפ דמה של כמה שניות בלי שמע,
    בעוד yt-dlp מדווח "הצלחה".
    """
    if not path.exists():
        raise DownloadBlocked("הקובץ לא נוצר כלל.")

    size = path.stat().st_size
    if size < 12_000:
        raise DownloadBlocked(
            f"הקובץ שהתקבל קטן באופן חשוד ({size} בתים). "
            "כנראה שהתוכן הוחלף על ידי מסנן רשת."
        )

    probe = probe_media_file(path)
    if probe is None:
        return  # אין ffmpeg – לא можем לבדוק לעומק

    if not probe.has_audio:
        raise DownloadBlocked(
            "לקובץ שירד אין שום ערוץ שמע. "
            "מסנן תוכן החליף את המדיה בקליפ דמה – ההורדה לא באמת עבדה."
        )

    if expected_duration and probe.duration and probe.duration < expected_duration * 0.6:
        raise DownloadBlocked(
            f"אורך הקובץ ({probe.duration:.0f} שניות) קצר בהרבה מהסרטון המקורי "
            f"({expected_duration} שניות). התוכן נחתך על ידי המסנן."
        )


# ---------------------------------------------------------------------------
# שלב 3: ההורדה עצמה
# ---------------------------------------------------------------------------

AUDIO_FORMATS = {
    "mp3": {"codec": "mp3", "quality": "192", "ext": "mp3", "label": "MP3"},
    "m4a": {"codec": "m4a", "quality": "0", "ext": "m4a", "label": "M4A (ללא המרה)"},
    "opus": {"codec": "opus", "quality": "0", "ext": "opus", "label": "Opus"},
    "wav": {"codec": "wav", "quality": "0", "ext": "wav", "label": "WAV"},
    "flac": {"codec": "flac", "quality": "0", "ext": "flac", "label": "FLAC"},
}


def download_audio(
    url: str,
    outdir: Path,
    audio_format: str = "mp3",
    audio_quality: str = "192",
    cookiefile: str | None = None,
    proxy: str | None = None,
    expected_duration: int | None = None,
    on_progress: Callable[[dict], None] | None = None,
    on_log: Callable[[str], None] | None = None,
    cancel_event: threading.Event | None = None,
) -> Path:
    """
    מוריד שמע וממיר לפורמט המבוקש. מחזיר את נתיב הקובץ הסופי.

    אם כל הלקוחות נכשלים בגלל "אני לא רובוט", או אם הקובץ שמתקבל
    הוא דמה – נזרקת שגיאה מוסברת בעברית.
    """
    audio_format = (audio_format or "mp3").lower()
    fmt = AUDIO_FORMATS.get(audio_format, AUDIO_FORMATS["mp3"])
    outdir.mkdir(parents=True, exist_ok=True)

    errors: list[str] = []
    exe = ffmpeg_path()

    for client in CLIENT_LADDER:
        label = "+".join(client)
        if on_log:
            on_log(f"מנסה להוריד עם לקוח: {label}")

        def hook(d: dict) -> None:
            if cancel_event is not None and cancel_event.is_set():
                raise yt_dlp.utils.DownloadCancelled()
            if on_progress:
                status = d.get("status")
                if status == "downloading":
                    total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
                    done = d.get("downloaded_bytes") or 0
                    on_progress({
                        "phase": "downloading",
                        "percent": round(done / total * 100, 2) if total else 0.0,
                        "downloaded": done,
                        "total": total,
                        "speed": d.get("speed"),
                        "eta": d.get("eta"),
                    })
                elif status == "finished":
                    on_progress({"phase": "processing", "percent": 100.0})

        def pp_hook(d: dict) -> None:
            if on_progress and d.get("status") == "started":
                on_progress({"phase": "converting", "percent": 100.0,
                             "postprocessor": d.get("postprocessor")})

        opts = _base_opts(outdir, client, cookiefile, proxy)
        opts.update({
            "format": "bestaudio/best",
            "progress_hooks": [hook],
            "postprocessor_hooks": [pp_hook],
        })
        if exe:
            opts["ffmpeg_location"] = exe
            opts["postprocessors"] = [
                {"key": "FFmpegExtractAudio",
                 "preferredcodec": fmt["codec"],
                 "preferredquality": audio_quality or fmt["quality"]},
                {"key": "FFmpegMetadata", "add_metadata": True},
            ]

        before = set(outdir.glob("*"))
        try:
            with yt_dlp.YoutubeDL(opts) as ydl:
                ydl.download([url])
        except yt_dlp.utils.DownloadCancelled:
            raise
        except Exception as exc:  # noqa: BLE001
            msg = str(exc).split("\n")[0]
            # אם הכשל אירע בשלב ההמרה, סימן שהקובץ ירד אבל ffmpeg לא מצא בו
            # שמע – זה בדיוק הסימן למדיה שהוחלפה על ידי מסנן רשת.
            block_reason = _inspect_failed_download(outdir, before, expected_duration)
            if block_reason is not None:
                errors.append(f"{label}: {block_reason}")
                continue
            errors.append(f"{label}: {msg}")
            continue

        after = set(outdir.glob("*"))
        new_files = [p for p in (after - before) if p.is_file()]
        # גם קבצי .part שנשארו
        new_files += [p for p in after if p.suffix in (".mp3", ".m4a", ".opus", ".wav", ".flac")
                      and p not in before]

        candidates = [p for p in new_files if p.suffix.lower() in
                      (".mp3", ".m4a", ".opus", ".wav", ".flac")]
        if not candidates:
            all_media = sorted(outdir.glob("*"), key=lambda p: p.stat().st_mtime)
            candidates = [p for p in all_media if p.suffix.lower() in
                          (".mp3", ".m4a", ".opus", ".wav", ".flac")][-1:]
        if not candidates:
            errors.append(f"{label}: לא נוצר קובץ פלט")
            continue

        result = max(candidates, key=lambda p: p.stat().st_mtime)
        try:
            verify_download(result, expected_duration)
        except DownloadBlocked as exc:
            errors.append(f"{label}: {exc}")
            try:
                result.unlink()
            except OSError:
                pass
            continue

        if on_log:
            on_log(f"ההורדה הושלמה עם לקוח: {label}")
        return result

    friendly = _friendly_error(errors)
    raise DownloadBlocked(friendly)


# סימנים שהמדיה הוחלפה על ידי מסנן רשת
_FILTER_MARKERS = ("מסנן", "דמה", "ערוץ שמע", "נחתך", "בתים")

# מילות מפתח שמעידות שהכשל התרחש בעיבוד/המרה ולא בחיבור
_PP_FAILURE_MARKERS = (
    "postprocessing",
    "ffprobe",
    "audio codec",
    "does not contain any stream",
    "conversion failed",
    "output file",
)


def debug_log(message: str) -> None:
    """רישום אבחון – פעיל רק כשמגדירים DEBUG_EXTRACT=1."""
    if os.environ.get("DEBUG_EXTRACT") != "1":
        return
    try:
        stamp = time.strftime("%H:%M:%S")
        with open(Path(os.environ.get("DEBUG_EXTRACT_FILE", "extract-debug.log")),
                  "a", encoding="utf-8") as fh:
            fh.write(f"[{stamp}] {message}\n")
    except Exception:  # noqa: BLE001
        pass


def _inspect_failed_download(outdir: Path, before: set[Path],
                            expected_duration: int | None) -> str | None:
    """
    כשההורדה נכשלה, בודק את הקובץ הגולמי כדי להבין מה באמת קרה.

    מחזיר הסבר אם זוהתה החלפת מדיה, אחרת None.
    """
    new_files = [p for p in set(outdir.glob("*")) - before if p.is_file()]
    media = [p for p in new_files if p.suffix.lower() in
             (".mp4", ".webm", ".m4a", ".mp3", ".opus", ".wav", ".flac",
              ".mkv", ".aac", ".ogg")]
    debug_log(f"inspect: outdir={outdir} new={[p.name for p in new_files]} "
              f"media={[p.name for p in media]} ffmpeg={bool(ffmpeg_path())}")
    for path in media:
        try:
            verify_download(path, expected_duration)
            debug_log(f"inspect: {path.name} עבר אימות – נשאר על הדיסק")
        except DownloadBlocked as exc:
            debug_log(f"inspect: {path.name} נפסל -> {exc}")
            _cleanup(path, outdir)
            return str(exc)
        except Exception as exc:  # noqa: BLE001
            debug_log(f"inspect: {path.name} שגיאה בבדיקה {type(exc).__name__}: {exc}")
    # לא נמחק קבצים תקינים – ייתכן שהכשל היה זמני ורק ננסה לקוח אחר.
    return None


def _cleanup(path: Path, outdir: Path) -> None:
    """מוחק שאריות של הורדה שנפסלה, כולל קבצים זמניים."""
    try:
        path.unlink(missing_ok=True)
    except OSError:
        pass
    for leftover in outdir.glob("*.part"):
        try:
            leftover.unlink(missing_ok=True)
        except OSError:
            pass
    for leftover in outdir.glob("*.ytdl"):
        try:
            leftover.unlink(missing_ok=True)
        except OSError:
            pass


def _friendly_error(errors: list[str]) -> str:
    """מתרגם את שגיאות yt-dlp הגולמיות להסבר בעברית עם פתרון אמיתי."""
    joined = " ".join(errors)
    lowered = joined.lower()

    # סדר העדיפות חשוב: קודם הבעיה האמיתית (מסנן רשת), אחריה בעיות אימות.
    if any(marker in joined for marker in _FILTER_MARKERS):
        return (
            "הרשת שלך מסננת את תוכן יוטיוב.\n"
            "ההעברה עצמה מתבצעת, אבל במקום הסרטון מתקבל גוף זר "
            "(קליפ דמה קצר בלי ערוץ שמע), ולכן הקובץ נפסל ולא נשמר אצלך.\n\n"
            "הפתרון: הפעל את מצב הסוכן המרוחק בהגדרות – ההורדה תתבצע בשרת "
            "חיצוני שהרשת שלו נקייה, והקובץ המוכן יחזור אליך."
        )

    if "not a bot" in lowered or "sign in" in lowered:
        return (
            "יוטיוב דרש אימות אנושי (\"Sign in to confirm you're not a bot\") "
            "וכל שיטות החילוץ נכשלו.\n\n"
            "פתרונות אפשריים:\n"
            "  • הפעל את מצב הסוכן המרוחק בהגדרות\n"
            "  • חבר קובץ cookies מהדפדפן (הגדרות › מתקדם)\n"
            "  • הגדר פרוקסי בהגדרות"
        )

    if "format" in lowered and "not available" in lowered:
        return (
            "לא נמצא פורמט שמע זמין לסרטון הזה בכל הלקוחות.\n"
            "לפעמים זה קורה בסרטונים מוגבלים – נסה פורמט אחר, או הפעל את הסוכן המרוחק."
        )

    return "כל נסיונות ההורדה נכשלו:\n" + "\n".join(f"  • {e}" for e in errors)


def list_formats(url: str, outdir: Path, cookiefile: str | None = None,
                  proxy: str | None = None) -> list[dict]:
    """מחזיר את כל הפורמטים הזמינים – משמש לתצוגה מקדימה ולשקיפות."""
    for client in CLIENT_LADDER:
        opts = _base_opts(outdir, client, cookiefile, proxy)
        opts["skip_download"] = True
        opts["format"] = "all"
        try:
            with yt_dlp.YoutubeDL(opts) as ydl:
                raw = ydl.extract_info(url, download=False)
        except Exception:  # noqa: BLE001
            continue
        formats = raw.get("formats") or []
        if not formats:
            continue
        rows = []
        for f in formats:
            if f.get("format_note") == "storyboard":
                continue
            rows.append({
                "format_id": f.get("format_id"),
                "ext": f.get("ext"),
                "acodec": f.get("acodec"),
                "vcodec": f.get("vcodec"),
                "abr": f.get("abr"),
                "tbr": f.get("tbr"),
                "filesize": f.get("filesize") or f.get("filesize_approx"),
                "audio_only": f.get("vcodec") == "none" and f.get("acodec") != "none",
                "client": "+".join(client),
            })
        return rows
    return []


def dumps(obj) -> str:
    return json.dumps(obj, ensure_ascii=False, indent=2)
