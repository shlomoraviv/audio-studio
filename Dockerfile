# ==========================================================================
# מרכז המדיה — תמונת דוקר לסוכן ההורדה המרוחק
# משתמשים בזה כשמריצים את האתר ב-Render כדי לעקוף סינון רשת מקומי.
# ==========================================================================
FROM python:3.12-slim

# ffmpeg נדרש להמרת השמע ל-MP3 ולבדיקת שלמות הקובץ
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    SERVER_MODE=1 \
    HOST=0.0.0.0 \
    PORT=10000 \
    OUTPUT_DIR=/tmp/downloads

WORKDIR /app

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY app.py ./
COPY core ./core
COPY static ./static

RUN mkdir -p /tmp/downloads

EXPOSE 10000

# worker אחד עם הרבה תהליכונים: מצב המשימות נשמר בזיכרון התהליך,
# ולכן אסור לפצל לכמה workers. timeout ארוך כדי לאפשר הורדות גדולות.
CMD ["gunicorn", "--bind", "0.0.0.0:10000", \
     "--workers", "1", "--threads", "16", \
     "--timeout", "900", "--graceful-timeout", "60", \
     "--access-logfile", "-", "app:app"]
