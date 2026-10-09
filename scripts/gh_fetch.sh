#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# הורדת שמע מיוטיוב בתוך runner של GitHub Actions.
#
# הרשת של המשתמש מסוננת, ולכן ההורדה מתבצעת כאן ומחזירה קובץ אמיתי.
# הסקריפט:
#   1. מנסה כמה "לקוחות חילוץ" של יוטיוב עד שאחד עובד.
#   2. מאמת עם ffprobe שיש באמת ערוץ שמע (כדי לפסול קליפ דמה).
#   3. כותב meta.json (הצלחה) או error.json (כשל) — האתר קורא אותם.
#
# שימוש:
#   gh_fetch.sh <url> <format> <quality> <outdir> <tag>
# ---------------------------------------------------------------------------
set -uo pipefail

URL="${1:?חסר קישור}"
FMT="${2:-mp3}"
QUALITY="${3:-192}"
OUTDIR="${4:-out}"
TAG="${5:-}"

mkdir -p "$OUTDIR"

# כותב קובץ שגיאה ומסיים את הריצה בהצלחה (כדי שהארטיפקט יועלה).
fail() {
  python3 - "$OUTDIR" "$1" "$2" <<'PY'
import json, sys, pathlib
out, msg, detail = sys.argv[1], sys.argv[2], sys.argv[3]
pathlib.Path(out, "error.json").write_text(
    json.dumps({"ok": False, "error": msg, "detail": detail},
               ensure_ascii=False, indent=2),
    encoding="utf-8",
)
PY
  echo "❌ $1"
  exit 0
}

VID="$(python3 -c '
import re, sys
m = re.search(r"(?:v=|youtu\.be/|shorts/|embed/|live/)([A-Za-z0-9_-]{11})", sys.argv[1])
print(m.group(1) if m else "")
' "$URL")"

if [ -z "$VID" ]; then
  fail "לא זוהה מזהה סרטון בקישור שסופק." "$URL"
fi

echo "🎬 מזהה הסרטון: $VID"
echo "🎚  פורמט: $FMT @ ${QUALITY}k"

# סדר הניסיונות: קודם הלקוחות שעובדים הכי טוב מרשת של שרת,
# ואחריהם ברירת המחדל. אפשר לדרוס מבחוץ דרך YTDLP_CLIENTS (נוח לניסויים).
if [ -n "${YTDLP_CLIENTS:-}" ]; then
  IFS=',' read -r -a STRATEGIES <<< "$YTDLP_CLIENTS"
else
  # עם קוקיז הלקוחות האלה הם המובילים; בלעדיהן מנסים בכל מקרה את כולם,
  # כי הסינון שונה מרשת לרשת ומשתנה גם עם הזמן.
  STRATEGIES=(
    "mweb,tv,web_safari"
    "tv,web_safari"
    "web_safari"
    "mweb"
    "android_vr"
    "tv_embedded"
    "web_embedded"
    "android"
    "ios"
    "web"
    "default"
  )
fi

# קוקיז: הפתרון התקני של yt-dlp כשהבקשה מגיעה מכתובת IP של שרת
COOKIE_ARGS=()
COOKIE_FILE="${COOKIES_FILE:-cookies.txt}"
if [ -n "$COOKIE_FILE" ] && [ -s "$COOKIE_FILE" ]; then
  echo "🍪 משתמש בקובץ קוקיז: $COOKIE_FILE"
  COOKIE_ARGS=(--cookies "$COOKIE_FILE")
else
  echo "ℹ️  אין קובץ קוקיז — הדרך היחידה שנותרת היא חילוץ ללא אימות"
fi

LAST_ERR=""
FOUND=""

for S in "${STRATEGIES[@]}"; do
  echo ""
  echo "──── ניסיון עם לקוח החילוץ: $S"
  rm -f "$OUTDIR"/"$VID".* "$OUTDIR"/*.part "$OUTDIR"/*.ytdl 2>/dev/null

  ARGS=(
    --no-playlist
    --retries 5
    --fragment-retries 5
    --socket-timeout 30
    --no-progress
    --write-info-json
    --extract-audio
    --audio-format "$FMT"
    --audio-quality "${QUALITY}K"
    -f "bestaudio/best"
    -o "$OUTDIR/%(id)s.%(ext)s"
  )
  if [ "$S" != "default" ]; then
    ARGS+=(--extractor-args "youtube:player_client=$S")
  fi
  # --js-runtimes: ל-yt-dlp דרוש מנוע JavaScript לחילוץ מלא מיוטיוב
  if command -v node >/dev/null 2>&1; then
    ARGS+=(--js-runtimes node)
  fi
  if [ ${#COOKIE_ARGS[@]} -gt 0 ]; then
    ARGS+=("${COOKIE_ARGS[@]}")
  fi

  LOG="$(mktemp)"
  if yt-dlp "${ARGS[@]}" "$URL" >"$LOG" 2>&1; then
    MEDIA="$(find "$OUTDIR" -maxdepth 1 -type f -name "$VID.*" \
             ! -name '*.json' ! -name '*.part' ! -name '*.ytdl' | head -1)"
    if [ -n "$MEDIA" ]; then
      echo "✅ ההורדה הסתיימה: $(basename "$MEDIA")"
      FOUND="$MEDIA"
      echo "$S" > "$OUTDIR/.client"
      break
    fi
    LAST_ERR="ההורדה דיווחה על הצלחה אבל לא נוצר קובץ מדיה."
  else
    LAST_ERR="$(tail -n 6 "$LOG")"
    echo "⚠️  הלקוח $S נכשל:"
    echo "$LAST_ERR" | sed 's/^/     /'
  fi
  rm -f "$LOG"
done

# אם הסיבה היא דרישת האימות של יוטיוב מול כתובות IP של שרתים,
# מחזירים הודעה שאפשר לפעול לפיה במקום סתם "נכשל".
if [ -z "$FOUND" ]; then
  if printf '%s' "$LAST_ERR" | grep -qiE \
      "not a bot|LOGIN_REQUIRED|Sign in to confirm|cookies"; then
    fail "יוטיוב דורשת אימות אנושי מכתובות IP של שרתים. כדי שהסוכן יעבוד יש להוסיף למאגר סוד בשם YT_COOKIES עם קובץ קוקיז של דפדפן מחובר ליוטיוב, ואז להריץ שוב." "$LAST_ERR"
  fi
  fail "כל שיטות החילוץ נכשלו מול יוטיוב." "$LAST_ERR"
fi

if [ ! -s "$FOUND" ]; then
  fail "הקובץ שהתקבל ריק." "$FOUND"
fi

# ---------------------------------------------------------------------------
# אימות: האם יש באמת ערוץ שמע? זה החלק שמפסל קליפי דמה.
# ---------------------------------------------------------------------------
AUDIO_CODEC="$(ffprobe -v error -select_streams a:0 \
  -show_entries stream=codec_name -of csv=p=0 "$FOUND" 2>/dev/null | head -1)"

if [ -z "$AUDIO_CODEC" ]; then
  fail "לקובץ שהתקבל אין ערוץ שמע — כנראה קליפ דמה ולא הסרטון האמיתי." "$FOUND"
fi

MEDIA_DUR="$(ffprobe -v error -show_entries format=duration \
  -of csv=p=0 "$FOUND" 2>/dev/null | head -1)"
EXPECTED="$(python3 -c '
import json, sys, glob
files = glob.glob(sys.argv[1] + "/*.info.json")
if files:
    d = json.load(open(files[0], encoding="utf-8"))
    print(int(d.get("duration") or 0))
else:
    print(0)
' "$OUTDIR")"

python3 - "$FOUND" "$MEDIA_DUR" "$EXPECTED" <<'PY'
import sys
found, media, expected = sys.argv[1], float(sys.argv[2] or 0), int(sys.argv[3] or 0)
if media <= 1:
    print(f"❌ אורך הקובץ חשוד: {media:.1f} שניות")
    sys.exit(3)
if expected and media < expected * 0.75:
    print(f"❌ הקובץ נחתך: {media:.0f} שניות מתוך {expected} שניות")
    sys.exit(4)
print(f"✅ אימות עבר: ערוץ שמע תקין, {media:.0f} שניות (צפוי {expected})")
PY
if [ $? -ne 0 ]; then
  fail "הקובץ שהתקבל אינו שלם או שאינו מכיל את השמע המקורי." "$FOUND"
fi

# ---------------------------------------------------------------------------
# מטא-דאטה שהאתר קורא כדי לשמור את הקובץ בשם הנכון
# ---------------------------------------------------------------------------
python3 - "$OUTDIR" "$FOUND" "$VID" "$AUDIO_CODEC" "$(cat "$OUTDIR/.client" 2>/dev/null || echo '?')" <<'PY'
import glob, json, pathlib, sys

outdir, found, vid, codec, client = sys.argv[1:6]
info = {}
files = glob.glob(f"{outdir}/*.info.json")
if files:
    try:
        info = json.load(open(files[0], encoding="utf-8"))
    except Exception:
        info = {}

media = pathlib.Path(found)
meta = {
    "ok": True,
    "video_id": vid,
    "title": info.get("title") or vid,
    "uploader": info.get("uploader") or info.get("channel") or "",
    "duration": int(info.get("duration") or 0),
    "file": media.name,
    "filesize": media.stat().st_size,
    "audio_codec": codec,
    "client": client,
}
pathlib.Path(outdir, "meta.json").write_text(
    json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8"
)
print("📦 meta.json נכתב:", meta["title"], f"({meta['filesize']} בייט)")
PY

# מנקים קבצי עזר כדי שהארטיפקט יהיה קטן
rm -f "$OUTDIR"/.client "$OUTDIR"/*.info.json

echo ""
echo "🎉 הסתיים בהצלחה."
