#!/usr/bin/env bash
# אולפן השמע — מפעיל את האתר מקומית
set -euo pipefail
cd "$(dirname "$0")"

PY="${PYTHON:-python3}"
command -v "$PY" >/dev/null 2>&1 || { echo "לא נמצא Python3. התקן אותו ונסה שוב."; exit 1; }

if [ ! -x ".venv/bin/python" ]; then
  echo "[1/3] יוצר סביבת עבודה נפרדת…"
  "$PY" -m venv .venv
else
  echo "[1/3] סביבת העבודה כבר קיימת."
fi

echo "[2/3] בודק תלויות…"
if ! .venv/bin/python -c "import yt_dlp, flask, imageio_ffmpeg" >/dev/null 2>&1; then
  .venv/bin/python -m pip install --upgrade pip >/dev/null
  .venv/bin/python -m pip install -r requirements.txt
else
  echo "       כל התלויות מותנות."
fi

echo "[3/3] מפעיל את האתר על http://127.0.0.1:8899"
export PYTHONIOENCODING=utf-8
exec .venv/bin/python app.py
