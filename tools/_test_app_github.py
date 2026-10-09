"""בדיקת קצה-לקצה: הורדה במצב סוכן GitHub דרך ה-API של האתר.

בודק את כל השרשרת: יצירת משימה -> שליחה ל-GitHub -> מעקב התקדמות ->
קבלת התוצאה (קובץ מדיה או הודעת שגיאה אמיתית מהסוכן).
"""
from __future__ import annotations

import json
import sys
import time
import urllib.error
import urllib.request

BASE = "http://127.0.0.1:8899"
VIDEO = "https://www.youtube.com/watch?v=OLlWZWN5Egc"
SHOW = ("state", "phase", "mode", "percent", "title", "uploader",
        "duration", "filename", "filesize", "error", "remote_job_id")


def call(path: str, method: str = "GET", payload: dict | None = None) -> dict:
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(
        BASE + path, data=data, method=method,
        headers={"Content-Type": "application/json"} if data else {})
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            body = resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", "replace")
        try:
            return {**json.loads(body), "__status": exc.code}
        except json.JSONDecodeError:
            return {"error": f"HTTP {exc.code}", "raw": body[:200],
                    "__status": exc.code}
    try:
        return json.loads(body)
    except json.JSONDecodeError:
        return {"error": "תשובה שאינה JSON", "raw": body[:200]}


def show(job: dict, prefix: str = "") -> None:
    parts = [f"{k}={job[k]}" for k in SHOW
             if job.get(k) not in (None, "")]
    print(f"{prefix}{' | '.join(parts)}")


def main() -> int:
    print("=== 1. בדיקת מצב הסוכן ===")
    status = call("/api/gh/status")
    print("  " + json.dumps(
        {k: status.get(k) for k in ("ok", "repo", "workflow", "error")},
        ensure_ascii=False))

    print("\n=== 2. יצירת משימה במצב github ===")
    res = call("/api/jobs", "POST", {"url": VIDEO, "format": "mp3",
                                     "quality": "192", "mode": "github"})
    if not res.get("job"):
        print("  שגיאה:", res.get("error"))
        return 1
    job_id = res["job"]["id"]
    print(f"  מזהה משימה: {job_id} | מצב: {res['job'].get('mode')}")

    print("\n=== 3. מעקב התקדמות ===")
    final: dict = {}
    seen: set[str] = set()
    for _ in range(45):
        time.sleep(8)
        final = call(f"/api/jobs/{job_id}")
        state = final.get("state", "?")
        key = f"{state}/{final.get('phase')}"
        if key not in seen:
            seen.add(key)
            show(final, "  ")
        if state in ("done", "error", "cancelled"):
            break

    print("\n=== 4. התוצאה ===")
    show(final, "  ")
    state = final.get("state")
    print(f"\n  מצב סופי: {state}")

    # אימות נוסף: האם הקובץ באמת נשמר
    if state == "done" and final.get("filename"):
        lib = call("/api/library")
        names = [i["name"] for i in lib.get("items", [])]
        found = final["filename"] in names
        print(f"  הקובץ מופיע בספרייה: {'כן' if found else 'לא'} "
              f"({final['filename']})")
        return 0 if found else 1

    if state == "error":
        err = final.get("error") or ""
        # שגיאת החסימה של יוטיוב מול כתובות IP של שרתים
        expected = "bot" in err.lower() or "אימות" in err or "קוקיז" in err
        print(f"  הודעת השגיאה הועברה מהסוכן: {'כן' if expected else 'לא'}")
        print(f"  נוסח: {err[:200]}")
        return 0 if expected else 1

    return 1


if __name__ == "__main__":
    sys.exit(main())
