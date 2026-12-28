#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# הורדת שמע או וידאו מיוטיוב בתוך runner של GitHub Actions.
#
# הרשת של המשתמש מסוננת, ולכן ההורדה מתבצעת כאן ומחזירה קובץ אמיתי.
# הסקריפט:
#   1. יורד דרך כתובת יציאה של Cloudflare WARP (מכונות GitHub נחסמות
#      על ידי יוטיוב "Sign in to confirm you're not a bot").
#   2. מוסיף PO Token משרת ה-bgutil שרץ לצדו — בלעדיו יוטיוב לא מוסרת מדיה.
#   3. עובד בסבבים: בכל סבב מנסה כמה לקוחות של יוטיוב (player client)
#      שונים, ואם כולם נכשלים מחליף זהות WARP (כתובת יציאה חדשה).
#      יוטיוב דוחה חלק מכתובות היציאה — החלפת הכתובת היא שמוציאה מסבב תקוע.
#   4. מאמת עם ffprobe שיש באמת ערוץ שמע (ולסרטון — גם ערוץ וידאו),
#      כדי לפסול קליפ דמה או קובץ שנחתך.
#   5. כותב meta.json (הצלחה) או error.json (כשל) — האתר קורא אותם.
#
# שימוש:
#   gh_fetch.sh <url> <format> <quality> <outdir> <tag> [mode] [height]
#     mode    = audio (ברירת מחדל) או video
#     height  = גובה מרבי לוידאו (360/480/720/1080)
# ---------------------------------------------------------------------------
set -uo pipefail

URL="${1:?חסר קישור}"
FMT="${2:-mp3}"
QUALITY="${3:-192}"
OUTDIR="${4:-out}"
TAG="${5:-}"
MODE="${6:-audio}"
HEIGHT="${7:-720}"

MODE="$(printf '%s' "${MODE:-audio}" | tr '[:upper:]' '[:lower:]')"
[ "$MODE" = "video" ] || MODE="audio"
case "$HEIGHT" in
  144|240|360|480|720|1080|1440|2160) ;;
  *) HEIGHT="720" ;;
esac

PROXY="${GH_FETCH_PROXY:-socks5://127.0.0.1:40000}"
POT="--extractor-args youtubepot-bgutilhttp:base_url=http://127.0.0.1:4416"
ROUNDS="${GH_FETCH_ROUNDS:-3}"
WORKDIR="$(mktemp -d)"

# לקוחות יוטיוב: ברירת המחדל עובדת כמעט תמיד מכתובת WARP נקייה. שאר
# הלקוחות הם גיבוי זול (כשנייה) אם ברירת המחדל לא מחזירה פורמט. כשהחסימה
# היא לפי IP ("Sign in to confirm you're not a bot") מפסיקים מיד ועוברים
# לכתובת WARP חדשה במקום לבזבז ניסיונות על לקוחות נוספים מאותו IP.
CLIENTS=("" "web" "android_vr" "ios")

# כתובות IP שבהן יוטיוב דחתה אותנו. rotation מנסה להשיג כתובת שלא ברשימה.
SEEN_IPS="|"
ip_seen() {
  [ -n "$1" ] && case "$SEEN_IPS" in *"|$1|"*) return 0 ;; esac
  return 1
}
mark_blocked() {
  if [ -n "$1" ]; then
    case "$SEEN_IPS" in *"|$1|"*) ;; *) SEEN_IPS="${SEEN_IPS}$1|" ;; esac
  fi
}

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

if [ "$MODE" = "video" ]; then
  echo "🎬 מזהה הסרטון: $VID · וידאו MP4 עד ${HEIGHT}p"
else
  echo "🎬 מזהה הסרטון: $VID · שמע $FMT @ ${QUALITY}k"
fi

# ---------------------------------------------------------------- WARP
# כל סבב אחרי הראשון מקבל זהות WARP חדשה וכתובת יציאה חדשה: יוטיוב מסרבת
# לחלק מכתובות היציאה של WARP, והחלפת הזהות היא מה שמוציא מסבב תקוע.
proxy_ip() {
  curl -s -m 5 -x "$PROXY" https://www.cloudflare.com/cdn-cgi/trace 2>/dev/null \
    | sed -n 's/^ip=//p' | head -1 || true
}

wait_proxy_ip() {
  local tries="${1:-10}" delay="${2:-0.5}" i ip=""
  for i in $(seq 1 "$tries"); do
    sleep "$delay"
    ip="$(proxy_ip)"
    if [ -n "$ip" ]; then
      printf '%s' "$ip"
      return 0
    fi
  done
  return 1
}

# מחליף זהות WARP ומעדיף כתובת יציאה חדשה שלא נחסמה עדיין.
# מחזיר 0 אם יש פרוקסי חי (עדיף על IP חדש), 1 אם WARP לא זמין בכלל.
rotate() {
  if ! command -v warp-cli >/dev/null 2>&1; then
    return 0
  fi
  local before after attempt i
  before="$(proxy_ip)"

  # מסלול מהיר: rotate-keys מחליף את מפתח ה-WireGuard תוך שניות. מנסים
  # פעמיים בלבד ואם אותה כתובת חוזרת — עוברים לרישום חדש במקום לבזבז זמן.
  for attempt in 1 2; do
    warp-cli --accept-tos tunnel rotate-keys >/dev/null 2>&1 || true
    warp-cli --accept-tos connect >/dev/null 2>&1 || true
    after=""
    for i in $(seq 1 6); do
      sleep 0.4
      after="$(proxy_ip)"
      if [ -n "$after" ] && [ "$after" != "$before" ] && ! ip_seen "$after"; then
        echo "🔁 WARP: ${before:-?} → $after"
        return 0
      fi
    done
  done

  # רישום חדש לגמרי — זה מה שמשיג כתובת מכתובת אחרת כשה-rotate-keys תקוע.
  sleep 0.6
  warp-cli --accept-tos disconnect >/dev/null 2>&1 || true
  warp-cli --accept-tos registration delete >/dev/null 2>&1 || true
  sleep 0.6
  warp-cli --accept-tos registration new >/dev/null 2>&1 || true
  warp-cli --accept-tos mode proxy >/dev/null 2>&1 || true
  warp-cli --accept-tos proxy port 40000 >/dev/null 2>&1 || true
  warp-cli --accept-tos connect >/dev/null 2>&1 || true
  after="$(wait_proxy_ip 16 0.4 || true)"
  if [ -n "$after" ] && ! ip_seen "$after"; then
    echo "🔁 WARP: ${before:-?} → $after"
    return 0
  fi
  if [ -z "$after" ]; then
    warp-cli --accept-tos connect >/dev/null 2>&1 || true
    after="$(wait_proxy_ip 10 0.4 || true)"
    if [ -n "$after" ] && ! ip_seen "$after"; then
      echo "🔁 WARP: ${before:-?} → $after"
      return 0
    fi
  fi
  echo "⚠️  WARP עדיין על ${after:-?}"

  after="$(proxy_ip)"
  if [ -n "$after" ] && ! ip_seen "$after"; then
    echo "🔁 WARP: ${before:-?} → $after"
    return 0
  fi
  if [ -n "$after" ]; then
    # יש פרוקסי חי — המשך לנסות אתו; אולי יוטיוב תשתחרר בזמן הקרוב.
    echo "🔁 WARP: ${before:-?} → $after"
    return 0
  fi
  echo "❌ WARP: לא הצלחתי לקבל כתובת יציאה חדשה"
  return 1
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

# האם הקובץ שהתקבל תקין? מחזיר 0 אם כן, ומדפיס הודעה قصרה אחרת.
verify_media() {
  local file="$1"
  python3 - "$file" <<'PY'
import json, subprocess, sys

path = sys.argv[1]
probe = subprocess.run(
    ["ffprobe", "-v", "error", "-show_entries",
     "stream=codec_type,codec_name,width,height",
     "-show_entries", "format=duration", "-of", "json", path],
    capture_output=True, text=True)
try:
    data = json.loads(probe.stdout or "{}")
except Exception:
    data = {}
streams = data.get("streams") or []
has_audio = any(s.get("codec_type") == "audio" for s in streams)
has_video = any(s.get("codec_type") == "video" for s in streams)
duration = float((data.get("format") or {}).get("duration") or 0)
print(f"audio={has_audio} video={has_video} duration={duration:.0f}")
sys.exit(0 if (has_audio and duration > 1) else 3)
PY
}

LAST_ERR=""
FOUND=""
SUCCESS=0
ATTEMPT_N=0
WARP_DOWN=0

for ROUND in $(seq 1 "$ROUNDS"); do
  if [ "$ROUND" -gt 1 ]; then
    if ! rotate; then WARP_DOWN=1; break; fi
  fi
  if ! command -v warp-cli >/dev/null 2>&1 || ! proxy_ip >/dev/null 2>&1 || [ -z "$(proxy_ip)" ]; then
    # לפעמים החיבור נופל אחרי רישום חדש — מנסים reconnect קצר.
    if command -v warp-cli >/dev/null 2>&1; then
      warp-cli --accept-tos connect >/dev/null 2>&1 || true
      wait_proxy_ip 10 0.5 >/dev/null || true
    fi
    if command -v warp-cli >/dev/null 2>&1 && [ -z "$(proxy_ip)" ]; then
      echo "❌ WARP לא זמין — עוצר ומדווח כדי לנסות שוב במכונה חדשה"
      WARP_DOWN=1
      break
    fi
  fi
  echo ""
  echo "──── סבב $ROUND מתוך $ROUNDS"

  for CLIENT in "${CLIENTS[@]}"; do
    ATTEMPT_N=$((ATTEMPT_N + 1))
    echo "  ▸ ניסיון $ATTEMPT_N (לקוח: ${CLIENT:-ברירת מחדל})"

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
      -o "$WORKDIR/%(id)s.%(ext)s"
    )

    if [ "$MODE" = "video" ]; then
      SELECTOR="bv*[height<=${HEIGHT}][ext=mp4]+ba[ext=m4a]/bv*[height<=${HEIGHT}]+ba/b[height<=${HEIGHT}]/b"
    else
      SELECTOR="ba[ext=m4a]/ba/b"
    fi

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
    # לקוח יוטיוב מתחלף — נותן זווית אחרת לאותה כתובת יציאה
    if [ -n "$CLIENT" ]; then
      ARGS+=(--extractor-args "youtube:player_client=$CLIENT")
    fi
    if [ ${#COOKIE_ARGS[@]} -gt 0 ]; then
      ARGS+=("${COOKIE_ARGS[@]}")
    fi

    LOG="$(mktemp)"
    INFO="$WORKDIR/$VID.info.json"

    # שלב 1: חילוץ מטא-דאטה בלבד (ללא הורדה) — מקבלים את הכתובות החתומות.
    timeout 120 yt-dlp "${ARGS[@]}" --skip-download -J -f "$SELECTOR" "$URL" >"$INFO" 2>"$LOG"
    RC=$?
    echo "  שלב 1 (מטא-דאטה): $RC"
    if [ "$RC" -ne 0 ] || [ ! -s "$INFO" ]; then
      LAST_ERR="$(tail -n 8 "$LOG")"
      echo "  ⚠️  הניסיון $ATTEMPT_N נכשל:"
      echo "$LAST_ERR" | sed 's/^/       /'
      rm -f "$LOG"
      if printf '%s' "$LAST_ERR" | grep -qiE 'not a bot|LOGIN_REQUIRED|Sign in to confirm'; then
        mark_blocked "$(proxy_ip)"
        echo "  🔁 יוטיוב חסמה את ה-IP — מחליף כתובת WARP מיד"
        break
      fi
      if printf '%s' "$LAST_ERR" | grep -qiE 'Connection refused|Unable to connect to proxy|proxy error|Tunnel connection failed|nodename nor servname|Network is unreachable'; then
        echo "  ⚠️  פרוקסי WARP נופל — מנסה להתחבר מחדש"
        warp-cli --accept-tos connect >/dev/null 2>&1 || true
        wait_proxy_ip 10 0.5 >/dev/null || { WARP_DOWN=1; break 2; }
        continue
      fi
      continue
    fi

    # שלב 2: הורדה מקבילה במקטעי Range (עוקף את האטת יוטיוב לכל חיבור).
    timeout 420 python3 scripts/fast_fetch.py "$INFO" "$WORKDIR" "$MODE" "$FMT" "$QUALITY" "$PROXY" >>"$LOG" 2>&1
    RC=$?
    echo "  סטטוס הורדה מהירה: $RC"

    # 78 = פורמט לא נתמך במסלול המהיר; 75 = כתובת WARP חסומה (מחליפים בסבב הבא).
    if [ "$RC" -eq 78 ]; then
      echo "  ↪ עובר להורדה הרגילה של yt-dlp"
      FALLBACK_ARGS=("${ARGS[@]}")
      if [ "$MODE" = "video" ]; then
        FALLBACK_ARGS+=(--merge-output-format mp4 -f "$SELECTOR")
      else
        FALLBACK_ARGS+=(--extract-audio --audio-format "$FMT" --audio-quality "${QUALITY}K" -f "$SELECTOR")
      fi
      timeout 420 yt-dlp "${FALLBACK_ARGS[@]}" "$URL" >>"$LOG" 2>&1
      RC=$?
      echo "  סטטוס yt-dlp (מסלול רגיל): $RC"
    fi
    if [ "$RC" -ne 0 ]; then
      LAST_ERR="$(tail -n 8 "$LOG")"
      echo "  ⚠️  הניסיון $ATTEMPT_N נכשל:"
      echo "$LAST_ERR" | sed 's/^/       /'
      rm -f "$LOG"
      if [ "$RC" -eq 75 ]; then
        mark_blocked "$(proxy_ip)"
        echo "  🔁 כתובת היציאה חסומה — עובר לסבב הבא עם WARP חדש"
        break
      fi
      # 403 בזרם המדיה (למשל אחרי שמורידים מקטעים ואז נדחית בקשת המשך) הוא
      # גם חסימת IP — אין טעם לבזבז ניסויים על לקוחות אחרים מאותה כתובת.
      if printf '%s' "$LAST_ERR" | grep -qiE 'HTTP Error 403|403: Forbidden|⛔ HTTP 403|not a bot|LOGIN_REQUIRED|Sign in to confirm'; then
        mark_blocked "$(proxy_ip)"
        echo "  🔁 יוטיוב חסמה את כתובת היציאה (403) — מחליף WARP מיד"
        break
      fi
      continue
    fi

    # הקובץ המומר לפי הפורמט המבוקש עדיף; אם ההמרה נכשלה עדיין אפשר לקחת
    # את הזרם שהורד.
    MEDIA=""
    if [ "$MODE" = "video" ]; then
      if [ -s "$WORKDIR/$VID.mp4" ]; then
        MEDIA="$WORKDIR/$VID.mp4"
      else
        MEDIA="$(find "$WORKDIR" -maxdepth 1 -type f \( -name "$VID.mp4" -o -name "$VID.webm" -o -name "$VID.mkv" \) | head -1)"
      fi
    else
      if [ -s "$WORKDIR/$VID.$FMT" ]; then
        MEDIA="$WORKDIR/$VID.$FMT"
      else
        MEDIA="$(find "$WORKDIR" -maxdepth 1 -type f -name "$VID.*" \
                 ! -name '*.json' ! -name '*.part' ! -name '*.ytdl' | head -1)"
      fi
    fi

    if [ -n "$MEDIA" ] && [ -s "$MEDIA" ]; then
      CHECK="$(verify_media "$MEDIA")"
      VRC=$?
      echo "  בדיקת קובץ: $CHECK"
      if [ "$VRC" -eq 0 ]; then
        if [ "$MODE" = "video" ] && ! printf '%s' "$CHECK" | grep -q "video=True"; then
          echo "  ⚠️  הסרטון שהתקבל בלי ערוץ וידאו — ממשיכים לניסיון הבא"
        else
          cp "$MEDIA" "$OUTDIR/"
          cp "$WORKDIR/$VID.info.json" "$OUTDIR/" 2>/dev/null || true
          echo "$ATTEMPT_N" > "$OUTDIR/.client"
          FOUND="$OUTDIR/$(basename "$MEDIA")"
          SUCCESS=1
          echo "  ✅ ההורדה הסתיימה: $(basename "$MEDIA") ($(stat -c%s "$FOUND") בייט)"
          break
        fi
      fi
      LAST_ERR="$(tail -n 8 "$LOG")"
    else
      LAST_ERR="$(tail -n 8 "$LOG")"
    fi

    echo "  ⚠️  הניסיון $ATTEMPT_N נכשל:"
    echo "$LAST_ERR" | sed 's/^/       /'
    rm -f "$LOG"
  done

  [ "$SUCCESS" -eq 1 ] && break
done

# אם הסיבה היא דרישת האימות של יוטיוב מול כתובות IP של שרתים,
# מחזירים הודעה שאפשר לפעול לפיה במקום סתם "נכשל".
if [ -z "$FOUND" ] || [ "$SUCCESS" -ne 1 ]; then
  if [ "$WARP_DOWN" -eq 1 ]; then
    fail "החיבור ליוטיוב נפל באמצע (WARP לא היה זמין). מנסים שוב אוטומטית במכונה חדשה." "${LAST_ERR:-WARP down}"
  fi
  if printf '%s' "$LAST_ERR" | grep -qiE \
      "not a bot|LOGIN_REQUIRED|Sign in to confirm|cookies"; then
    fail "יוטיוב דחתה את כל הניסיונות האוטומטיים (בדיקת אנוש). מנסים שוב אוטומטית במכונה חדשה." "$LAST_ERR"
  fi
  fail "כל שיטות החילוץ נכשלו מול יוטיוב. מנסים שוב אוטומטית במכונה חדשה." "$LAST_ERR"
fi

if [ ! -s "$FOUND" ]; then
  fail "הקובץ שהתקבל ריק." "$FOUND"
fi

# ---------------------------------------------------------------------------
# אימות סופי: אורך, וערוץ שמע אמיתי (זה החלק שמפסל קליפי דמה).
# ---------------------------------------------------------------------------
AUDIO_CODEC="$(ffprobe -v error -select_streams a:0 \
  -show_entries stream=codec_name -of csv=p=0 "$FOUND" 2>/dev/null | head -1)"

if [ -z "$AUDIO_CODEC" ]; then
  fail "לקובץ שהתקבל אין ערוץ שמע — כנראה קליפ דמה ולא הסרטון האמיתי." "$FOUND"
fi

if [ "$MODE" = "video" ]; then
  VIDEO_INFO="$(ffprobe -v error -select_streams v:0 \
    -show_entries stream=codec_name,width,height -of csv=p=0 "$FOUND" 2>/dev/null | head -1)"
  VIDEO_CODEC="$(printf '%s' "$VIDEO_INFO" | cut -d, -f1)"
  VIDEO_W="$(printf '%s' "$VIDEO_INFO" | cut -d, -f2)"
  VIDEO_H="$(printf '%s' "$VIDEO_INFO" | cut -d, -f3)"
  if [ -z "$VIDEO_CODEC" ]; then
    fail "הסרטון שהתקבל אינו מכיל ערוץ וידאו." "$FOUND"
  fi
  echo "🎞  וידאו: $VIDEO_CODEC ${VIDEO_W}x${VIDEO_H} · שמע: $AUDIO_CODEC"
else
  VIDEO_CODEC=""
  VIDEO_W=""
  VIDEO_H=""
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
python3 - "$OUTDIR" "$FOUND" "$VID" "$AUDIO_CODEC" "$(cat "$OUTDIR/.client" 2>/dev/null || echo '?')" "$FMT" "$QUALITY" "$TAG" "$MODE" "$VIDEO_CODEC" "$VIDEO_W" "$VIDEO_H" <<'PY'
import glob, json, pathlib, sys

(outdir, found, vid, acodec, client, fmt, quality, tag, mode,
 vcodec, vw, vh) = sys.argv[1:13]

info = {}
files = glob.glob(f"{outdir}/*.info.json")
if files:
    try:
        info = json.load(open(files[0], encoding="utf-8"))
    except Exception:
        info = {}

media = pathlib.Path(found)
kind = "video" if mode == "video" else "audio"
meta = {
    "ok": True,
    "tag": tag,
    "video_id": vid,
    "title": info.get("title") or vid,
    "uploader": info.get("uploader") or info.get("channel") or "",
    "duration": int(info.get("duration") or 0),
    "file": media.name,
    "filesize": media.stat().st_size,
    "kind": kind,
    "audio_codec": acodec,
    "format": "mp4" if kind == "video" else fmt,
    "quality": str(quality),
    "client": client,
}
if kind == "video":
    meta["video_codec"] = vcodec
    meta["width"] = int(vw or 0)
    meta["height"] = int(vh or 0)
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
