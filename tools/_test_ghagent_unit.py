"""בדיקות לרכיב הקריאה של תוצאת הסוכן (core/ghagent.py).

אי אפשר להריץ הורדה מוצלחת מיוטיוב מהרשת הזו (מסוננת), ולכן המסלול של
"הריצה הצליחה -> הורדת התוצר -> חילוץ קובץ המדיה" נבדק מול תוצר זהה
לזה שהסוכן מייצר באמת: קובץ zip עם meta.json וקובץ שמע.
"""
from __future__ import annotations

import io
import json
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from core.ghagent import GitHubAgent, GitHubError  # noqa: E402

PASS, FAIL = [], []


def check(name: str, ok: bool, detail: str = "") -> None:
    (PASS if ok else FAIL).append(name)
    print(f"  {'✅' if ok else '❌'} {name}" + (f" — {detail}" if detail and not ok else ""))


def make_mp3(path: Path) -> bool:
    """יוצר קובץ MP3 אמיתי קצר עם ffmpeg של האתר."""
    from core import extractor

    ffmpeg = extractor.ffmpeg_path() if hasattr(extractor, "ffmpeg_path") else None
    cmd = [str(ffmpeg)] if ffmpeg else ["ffmpeg"]
    try:
        proc = subprocess.run(
            [*cmd, "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
             "-codec:a", "libmp3lame", "-b:a", "128k", str(path)],
            capture_output=True, timeout=90)
        return proc.returncode == 0 and path.exists() and path.stat().st_size > 0
    except Exception as exc:  # noqa: BLE001
        print("   (יצירת MP3 נכשלה:", exc, ")")
        return False


def build_artifact(tmp: Path, *, mode: str) -> bytes:
    """בונה תוצר בפורמט *זהה* לזה שהריצה ב-GitHub מעלה."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        if mode == "ok":
            media = tmp / "OLlWZWN5Egc.mp3"
            make_mp3(media)
            meta = {
                "ok": True,
                "video_id": "OLlWZWN5Egc",
                "title": "שיר בדיקה עם עברית",
                "uploader": "ערוץ בדיקה",
                "duration": 201,
                "file": media.name,
                "filesize": media.stat().st_size,
                "audio_codec": "mp3",
                "client": "mweb",
            }
            zf.writestr(media.name, media.read_bytes())
            zf.writestr("meta.json", json.dumps(meta, ensure_ascii=False))
        else:
            zf.writestr("error.json", json.dumps({
                "ok": False,
                "error": "יוטיוב דורשת אימות אנושי מכתובות IP של שרתים.",
                "detail": "ERROR: Sign in to confirm you're not a bot.",
            }, ensure_ascii=False))
    return buf.getvalue()


def agent_with_artifact(blob: bytes) -> GitHubAgent:
    agent = GitHubAgent("token-לדוגמה", "owner/repo")
    agent._run_id = 1
    agent._artifact_id = lambda run_id: 7          # type: ignore[method-assign]
    agent._download_zip = lambda aid: blob         # type: ignore[method-assign]
    return agent


def main() -> int:
    tmp = Path(tempfile.mkdtemp(prefix="ghagent-test-"))
    out = tmp / "downloads"
    try:
        print("=== 1. מסלול הצלחה: חילוץ קובץ המדיה מהתוצר ===")
        blob = build_artifact(tmp, mode="ok")
        agent = agent_with_artifact(blob)
        path, meta = agent.fetch_result("test-tag", out)
        check("הקובץ נשמר", path.exists())
        check("השם נלקח מהכותרת שבעברית",
              path.name.startswith("שיר בדיקה עם עברית"), path.name)
        check("הסיומת נכונה", path.suffix == ".mp3", path.suffix)
        check("התוכן אינו ריק", path.stat().st_size > 0,
              str(path.stat().st_size))
        check("המטא-דאטה נקראה", meta.get("uploader") == "ערוץ בדיקה")
        check("הכותרת הוחזרה", meta.get("title") == "שיר בדיקה עם עברית")

        print("\n=== 2. שם כפול לא דורס קובץ קיים ===")
        path2, _ = agent_with_artifact(blob).fetch_result("test-tag-2", out)
        check("נוצר שם חדש", path2 != path, f"{path2.name}")
        check("הקובץ הראשון לא נמחק", path.exists())

        print("\n=== 3. מסלול כשל: הסוכן דיווח שגיאה ===")
        agent = agent_with_artifact(build_artifact(tmp, mode="error"))
        try:
            agent.fetch_result("test-tag-3", out)
            check("נזרקת שגיאה", False, "לא נזרקה שגיאה")
        except GitHubError as exc:
            check("נזרקת שגיאה מוסברת", True)
            check("ההודעה הועברה כמו שהיא",
                  "אימות אנושי" in str(exc), str(exc)[:80])
            check("לא נוצר קובץ מדיה מהתוצר השגוי",
                  not list(out.glob("*אימות*")))

        print("\n=== 4. מיפוי מצב הריצה ===")
        cases = [
            ({"status": "queued", "conclusion": None}, "queued"),
            ({"status": "in_progress", "conclusion": None}, "running"),
            ({"status": "completed", "conclusion": "failure"}, "error"),
        ]
        for run, expected in cases:
            a = GitHubAgent("t", "o/r")
            a._run_id = 5
            a._json = lambda path, method="GET", payload=None, _r=run: dict(_r)  # type: ignore[method-assign]
            st = a.status("tag")
            check(f"מצב {run['status']}/{run['conclusion']} -> {expected}",
                  st.state == expected, st.state)

        print("\n=== 5. slugify_tag מייצר תגית בטוחה ===")
        from core.ghagent import slugify_tag

        t1, t2 = slugify_tag("OLlWZWN5Egc"), slugify_tag("")
        check("אותיות וספרות נשמרות", t1.startswith("OLlWZWN5Egc"), t1)
        check("בלי מזהה עדיין נוצרת תגית", t1 != t2 and len(t2) > 4, t2)
        check("אין תווים בעייתיים",
              all(c.isalnum() or c in "-_" for c in t1 + t2), t1 + " " + t2)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

    print(f"\nעברו {len(PASS)} בדיקות, נכשלו {len(FAIL)}")
    if FAIL:
        print("נכשלו:", *FAIL, sep="\n  ")
    return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())
