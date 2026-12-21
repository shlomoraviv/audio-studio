#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# הורדת שמע מיוטיוב בתוך runner של GitHub Actions.
#
# הרשת של המשתמש מסוננת, ולכן ההורדה מתבצעת כאן ומחזירה קובץ אמיתי.
# הסקריפט:
#   1. יורד דרך כתובת יציאה של Cloudflare WARP (מכונות GitHub נחסמות
#      על ידי יוטיוב "Sign in to confirm you're not a bot").
#   2. מוסיף PO Token משרת ה-bgutil שרץ לצדו — בלעדיו יוטיוב לא מוסרת מדיה.
#   3. אם סבב נכשל — מחליף זהות WARP (כתובת יציאה חדשה) ומנסה שוב.
#   4. מאמת עם ffprobe שיש באמת ערוץ שמע (כדי לפסול קליפ דמה).
#   5. כותב meta.json (הצלחה) או error.json (כשל) — האתר קורא אותם.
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

PROXY="${GH_FETCH_PROXY:-socks5://127.0.0.1:40000}"
POT="--extractor-args youtubepot-bgutilhttp:base_url=http://127.0.0.1:4416"
ROUNDS="${GH_FETCH_ROUNDS:-4}"
WORKDIR="$(mktemp -d)"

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

# ---------------------------------------------------------------- WARP
# כל סבב אחרי הראשון מקבל זהות WARP חדשה וכתובת יציאה חדשה: יוטיוב מסרבת
# לחלק מכתובות היציאה של WARP, והחלפת הזהות היא מה שמוציא מסבב תקוע.
rotate() {
  if ! command -v warp-cli >/dev/null 2>&1; then
    return 0
  fi
  warp-cli --accept-tos disconnect >/dev/null 2>&1
  warp-cli --accept-tos registration delete >/dev/null 2>&1
  sleep 1
  warp-cli --accept-tos registration new >/dev/null 2>&1
  warp-cli --accept-tos mode proxy >/dev/null 2>&1
  warp-cli --accept-tos proxy port 40000 >/dev/null 2>&1
  warp-cli --accept-tos connect >/dev/null 2>&1
  sleep 7
  curl -s -m 12 -x "$PROXY" https://www.cloudflare.com/cdn-cgi/trace 2>/dev/null | grep -E "^ip=" || true
}

# קוקיז: הפתרון התקני של יט-דל כשהבקשה מגיעה מכתובת IP של שרת
COOKIE_ARGS=()
COOKIE_FILE="${COOKIES_FILE:-cookies.txt}"
if [ -n "$COOKIE_FILE" ] && [ -s "$COOKIE_FILE" ]; then
  echo "🍪 משתמש בקובץ קוקיז: $COOKIE_FILE"
  COOKIE_ARGS=(--cookies "$COOKIE_FILE")
else
  echo "ℹ️  אין קובץ קוקיז — נשען על WARP ו-PO Token"
fi

LAST_ERR=""
FOUND=""

for ROUND in $(seq 1 "$ROUNDS"); do
  [ "$ROUND" -gt 1 ] && rotate
  echo ""
  echo "──── סבב $ROUND מתוך $ROUNDS"

  rm -rf "$WORKDIR"; mkdir -p "$WORKDIR"
  rm -f "$OUTDIR"/"$VID".* "$OUTDIR"/*.part "$OUTDIR"/*.ytdl "$OUTDIR"/*.json 2>/dev/null

  ARGS=(
    --newline
    --no-warnings
    --no-playlist
    --retries 2
    --fragment-retries 5
    --socket-timeout 25
    --concurrent-fragments 4
    --write-info-json
    --extract-audio
    --audio-format "$FMT"
    --audio-quality "${QUALITY}K"
    -f "ba[ext=m4a]/ba/b"
    -o "$WORKDIR/%(id)s.%(ext)s"
  )
  # הורדה דרך היציאה של WARP — רק אם warp-cli מותקן ורץ
  if command -v warp-cli >/dev/null 2>&1; then
    ARGS=(--proxy "$PROXY" "${ARGS[@]}")
  fi
  # PO Token משרת ה-bgutil המקומי — מה שמוציא את זרמי המדיה מיוטיוב
  if curl -s -m 3 http://127.0.0.1:4416/ping >/dev/null 2>&1; then
    ARGS+=($POT)
  fi
  # --js-runtimes: ל-yt-dlp דרוש מנוע JavaScript לחילוץ מלא מיוטיוב
  if command -v node >/dev/null 2>&1; then
    ARGS+=(--js-runtimes node)
  fi
  if [ ${#COOKIE_ARGS[@]} -gt 0 ]; then
    ARGS+=("${COOKIE_ARGS[@]}")
  fi

  LOG="$(mktemp)"
  timeout 420 yt-dlp "${ARGS[@]}" "$URL" >"$LOG" 2>&1
  RC=$?
  echo "סטטוס yt-dlp: $RC"

  # הקובץ המומר לפי הפורמט המבוקש עדיף; אם ההמרה נכשלה עדיין אפשר לקחת
  # את הזרם שהורד.
  MEDIA=""
  if [ -s "$WORKDIR/$VID.$FMT" ]; then
    MEDIA="$WORKDIR/$VID.$FMT"
  else
    MEDIA="$(find "$WORKDIR" -maxdepth 1 -type f -name "$VID.*" \
             ! -name '*.json' ! -name '*.part' ! -name '*.ytdl' | head -1)"
  fi

  if [ -n "$MEDIA" ] && [ -s "$MEDIA" ]; then
    cp "$MEDIA" "$OUTDIR/"
    cp "$WORKDIR/$VID.info.json" "$OUTDIR/" 2>/dev/null || true
    echo "$ROUND" > "$OUTDIR/.client"
    FOUND="$OUTDIR/$(basename "$MEDIA")"
    echo "✅ ההורדה הסתיימה: $(basename "$MEDIA") ($(stat -c%s "$FOUND") בייט)"
    break
  fi

  LAST_ERR="$(tail -n 8 "$LOG")"
  echo "⚠️  הסבב $ROUND נכשל:"
  echo "$LAST_ERR" | sed 's/^/     /'
  rm -f "$LOG"
done

# אם הסיבה היא דרישת האימות של יוטיוב מול כתובות IP של שרתים,
# מחזירים הודעה שאפשר לפעול לפיה במקום סתם "נכשל".
if [ -z "$FOUND" ]; then
  if printf '%s' "$LAST_ERR" | grep -qiE \
      "not a bot|LOGIN_REQUIRED|Sign in to confirm|cookies"; then
    fail "יוטיוב דרשה אימות אנושי מכתובת של שרת. הוסיפו קובץ קוקיז של דפדפן מחובר (הסוד YT_COOKIES) ונסו שוב." "$LAST_ERR"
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
python3 - "$OUTDIR" "$FOUND" "$VID" "$AUDIO_CODEC" "$(cat "$OUTDIR/.client" 2>/dev/null || echo '?')" "$FMT" "$QUALITY" "$TAG" <<'PY'
import glob, json, pathlib, sys

outdir, found, vid, codec, client, fmt, quality, tag = sys.argv[1:9]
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
    "tag": tag,
    "video_id": vid,
    "title": info.get("title") or vid,
    "uploader": info.get("uploader") or info.get("channel") or "",
    "duration": int(info.get("duration") or 0),
    "file": media.name,
    "filesize": media.stat().st_size,
    "audio_codec": codec,
    "format": fmt,
    "quality": str(quality),
    "client": client,
}
pathlib.Path(outdir, "meta.json").write_text(
    json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8"
)
print("📦 meta.json נכתב:", meta["title"], f"({meta['filesize']} בייט)")
PY

# מנקים קבצי עזר כדי שהארטיפקט יהיה קטן
rm -f "$OUTDIR"/.client "$OUTDIR"/*.info.json
rm -rf "$WORKDIR"

echo ""
echo "🎉 הסתיים בהצלחה."
