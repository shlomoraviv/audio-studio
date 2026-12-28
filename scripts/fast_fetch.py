#!/usr/bin/env python3
# ---------------------------------------------------------------------------
# הורדה מהירה של מדיה מיוטיוב לפי info.json של yt-dlp.
#
# יוטיוב מגבילה כל חיבור בודד ל-~250KB/s אחרי ~10MB (batching/throttling),
# אבל כל בקשת Range קצרה (8MB) חוזרת במהירות מלאה. לכן מורידים את הקובץ
# ב-16 בקשות Range במקביל — 233MB יורדים בכמה שניות במקום כמה דקות.
#
# שימוש:
#   fast_fetch.py <info.json> <workdir> <mode> <format> <quality> [proxy]
#
# פלט: הקובץ הסופי ב-workdir/VID.mp4 (וידאו) או workdir/VID.<format> (שמע).
# קודי יציאה: 0 הצלחה, 75 חסימת WARP/רשת (כדאי להחליף זהות WARP ולנסות שוב),
#             78 פורמט לא נתמך (נסו את המסלול הרגיל של yt-dlp), 1 שגיאה.
# ---------------------------------------------------------------------------
import concurrent.futures
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import time

CHUNK_SIZE = 8 * 1024 * 1024
WORKERS = 16


class Forbidden(Exception):
    pass


class Unsupported(Exception):
    pass


def proxy_arg(proxy):
    if not proxy:
        return []
    if proxy.startswith('socks5://'):
        proxy = 'socks5h://' + proxy[len('socks5://'):]
    return ['--proxy', proxy]


def run(cmd, timeout=120):
    return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)


def size_from_url(url, proxy):
    """משיג את גודל הקובץ המדויק באמצעות בקשת Range בת בייט אחד."""
    cmd = ['curl', '-sS', '-L', '-D', '-', '-o', os.devnull,
           '-r', '0-0', '--connect-timeout', '15', '--max-time', '25',
           *proxy_arg(proxy), url]
    p = run(cmd, timeout=35)
    headers = p.stdout
    code_match = re.findall(r'^HTTP/\S+\s+(\d{3})', headers, re.M)
    code = code_match[-1] if code_match else '000'
    if code in ('401', '403', '429'):
        raise Forbidden(f'HTTP {code}')
    m = re.findall(r'^content-range:\s*bytes\s+\d+-\d+/(\d+)', headers, re.M | re.I)
    if m:
        return int(m[-1])
    h = re.findall(r'^content-length:\s*(\d+)', headers, re.M | re.I)
    if h:
        return int(h[-1])
    raise Unsupported(f'לא ניתן לקבוע גודל קובץ (HTTP {code})')


def download_parts(url, total, dest, proxy, label):
    if total <= 0:
        raise Unsupported('גודל קובץ לא ידוע')
    parts = []
    start = 0
    while start < total:
        end = min(total - 1, start + CHUNK_SIZE - 1)
        parts.append((start, end))
        start = end + 1

    parts_dir = pathlib.Path(str(dest) + '.parts')
    shutil.rmtree(parts_dir, ignore_errors=True)
    parts_dir.mkdir(parents=True, exist_ok=True)

    def fetch_one(index):
        start, end = parts[index]
        want = end - start + 1
        part_path = parts_dir / f'{index:05d}'
        last_error = ''
        for attempt in range(4):
            if part_path.exists():
                part_path.unlink()
            cmd = ['curl', '-sS', '-L', '-o', str(part_path),
                   '-r', f'{start}-{end}',
                   '--connect-timeout', '15', '--max-time', '120',
                   '-w', '%{http_code} %{size_download}',
                   *proxy_arg(proxy), url]
            try:
                p = run(cmd, timeout=140)
                out = p.stdout.strip().split()
                code = out[0] if out else '000'
                size = int(out[1]) if len(out) > 1 and out[1].isdigit() else 0
                actual = part_path.stat().st_size if part_path.exists() else 0
                last_error = f'HTTP {code}, {actual}/{want} בייט'
                # 206 הוא המסלול הרגיל. קובץ קטן בבקשה אחת יכול לחזור 200.
                ok_code = code == '206' or (code == '200' and len(parts) == 1)
                if p.returncode == 0 and ok_code and size == want and actual == want:
                    return index, want, ''
                # 401/403/429 = הכתובת או ה-IP חסומים ליוטיוב. בלי לולאת המתנה:
                # מחזירים מיד למסלול שמחליף כתובת WARP, חוסך שניות בכל סבב.
                if code in ('401', '403', '429'):
                    return index, 0, last_error
            except Exception as exc:  # noqa: BLE001
                last_error = str(exc)[:160]
            time.sleep(0.35 * (attempt + 1))
        return index, 0, last_error

    started = time.time()
    failures = []
    workers = min(WORKERS, len(parts))
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
        futures = [ex.submit(fetch_one, i) for i in range(len(parts))]
        for fut in concurrent.futures.as_completed(futures):
            idx, got, err = fut.result()
            if got == 0:
                failures.append((idx, err))

    if failures:
        shutil.rmtree(parts_dir, ignore_errors=True)
        sample = '; '.join(f'#{i}: {e}' for i, e in failures[:3])
        raise Forbidden(f'הורדה נכשלה ב-{len(failures)}/{len(parts)} מקטעים ({sample})')

    dest.parent.mkdir(parents=True, exist_ok=True)
    with open(dest, 'wb') as out:
        for i in range(len(parts)):
            part_path = parts_dir / f'{i:05d}'
            with open(part_path, 'rb') as src:
                shutil.copyfileobj(src, out, 2 * 1024 * 1024)
    shutil.rmtree(parts_dir, ignore_errors=True)

    elapsed = max(0.01, time.time() - started)
    mb = total / 1048576
    print(f'⚡ {label}: {mb:.1f}MB ב-{elapsed:.1f} שניות ({mb / elapsed:.1f}MB/s, '
          f'{len(parts)} מקטעים × {workers} במקביל)', flush=True)


def ffmpeg(args, timeout=300):
    cmd = ['ffmpeg', '-y', '-hide_banner', '-loglevel', 'error', *args]
    p = run(cmd, timeout=timeout)
    if p.returncode != 0:
        raise RuntimeError('ffmpeg נכשל: ' + (p.stderr or p.stdout).strip()[-400:])


def convert_audio(raw, out_path, fmt, quality):
    raw_ext = raw.suffix.lower().lstrip('.')
    fmt = fmt.lower()
    if raw_ext == fmt or (fmt == 'm4a' and raw_ext in ('m4a', 'aac')):
        shutil.copyfile(raw, out_path)
        return
    q = re.sub(r'[^0-9]', '', str(quality)) or '192'
    base = ['-i', str(raw), '-vn', '-map_metadata', '-1']
    if fmt == 'mp3':
        args = base + ['-c:a', 'libmp3lame', '-b:a', f'{q}k', '-f', 'mp3', str(out_path)]
    elif fmt == 'm4a':
        args = base + ['-c:a', 'aac', '-b:a', f'{q}k', '-movflags', '+faststart', str(out_path)]
    elif fmt == 'opus':
        args = base + ['-c:a', 'libopus', '-b:a', f'{q}k', '-f', 'opus', str(out_path)]
    elif fmt == 'wav':
        args = base + ['-c:a', 'pcm_s16le', str(out_path)]
    elif fmt == 'flac':
        args = base + ['-c:a', 'flac', str(out_path)]
    else:
        raise Unsupported(f'פורמט שמע לא נתמך: {fmt}')
    ffmpeg(args)


def merge_video(video_path, audio_path, out_path):
    args = []
    if video_path:
        args += ['-i', str(video_path)]
    if audio_path and audio_path != video_path:
        args += ['-i', str(audio_path), '-map', '0:v:0', '-map', '1:a:0']
    else:
        args += ['-map', '0:v:0', '-map', '0:a:0?']
    args += ['-c', 'copy', '-movflags', '+faststart', str(out_path)]
    ffmpeg(args)


def main():
    if len(sys.argv) < 6:
        print('usage: fast_fetch.py <info.json> <workdir> <mode> <fmt> <quality> [proxy]', file=sys.stderr)
        return 1
    info_path, workdir, mode, fmt, quality = sys.argv[1:6]
    proxy = sys.argv[6] if len(sys.argv) > 6 else ''

    info = json.loads(pathlib.Path(info_path).read_text(encoding='utf-8'))
    vid = info.get('id') or 'media'
    workdir = pathlib.Path(workdir)
    entries = info.get('requested_formats') or ([info] if info.get('url') else [])
    if not entries:
        raise Unsupported('אין כתובות מדיה ב-info.json')

    for entry in entries:
        if entry.get('fragments') and not entry.get('url'):
            raise Unsupported('פורמט מפוצל-JSON לא נתמך במסלול המהיר')
        # HLS (m3u8) הוא רשימת מקטעים שהנגן/yt-dlp יודע לקרוא, לא קובץ מדיה.
        # מחזירים 78 ומיד עוברים למסלול yt-dlp הרגיל במקום לנסות לפענח עם ffmpeg.
        proto = str(entry.get('protocol') or '').lower()
        url_path = str(entry.get('url') or '').lower().split('?', 1)[0]
        if 'm3u8' in proto or url_path.endswith('.m3u8') or 'hls' in proto:
            raise Unsupported('פורמט HLS — מטפל במסלול yt-dlp הרגיל')

    def get_size(entry):
        size = entry.get('filesize')
        if isinstance(size, int) and size > 0:
            return size
        return size_from_url(entry['url'], proxy)

    # מורידים כל זרם לקובץ גלם נפרד (וידאו ואז שמע — לא להציף את המגבלה).
    raws = []
    for idx, entry in enumerate(entries):
        url = entry.get('url')
        if not url:
            raise Unsupported('חסרה כתובת הורדה')
        ext = (entry.get('ext') or 'mp4').lower()
        total = get_size(entry)
        raw = workdir / f'.fast-{vid}-{idx}.{ext}'
        label = 'וידאו' if (entry.get('vcodec') not in (None, 'none') and entry.get('acodec') in (None, 'none')) else (
            'שמע' if entry.get('acodec') not in (None, 'none') and entry.get('vcodec') in (None, 'none') else 'מדיה')
        download_parts(url, total, raw, proxy, label)
        raws.append((entry, raw))

    if mode == 'video':
        video_entry = None
        audio_entry = None
        for entry, raw in raws:
            is_video = entry.get('vcodec') not in (None, 'none')
            is_audio = entry.get('acodec') not in (None, 'none')
            if is_video and video_entry is None:
                video_entry = (entry, raw)
            if is_audio and not is_video and audio_entry is None:
                audio_entry = (entry, raw)
            elif is_video and is_audio and audio_entry is None:
                audio_entry = (entry, raw)

        out_path = workdir / f'{vid}.mp4'
        if video_entry and audio_entry and video_entry[1] != audio_entry[1]:
            merge_video(video_entry[1], audio_entry[1], out_path)
        elif video_entry:
            vpath = video_entry[1]
            if vpath.suffix.lower() == '.mp4':
                shutil.copyfile(vpath, out_path)
            else:
                merge_video(vpath, None, out_path)
        else:
            raise RuntimeError('לא נמצא זרם וידאו בהורדה')
        # ניקוי קבצי הגלם
        for _, raw in raws:
            raw.unlink(missing_ok=True)
        print(f'✅ קובץ וידאו מוכן: {out_path.name} ({out_path.stat().st_size} בייט)', flush=True)
        return 0

    # שמע: מעדיפים את הזרם השמעי (אם יש כמה, הראשון).
    if not raws:
        raise Unsupported('אין זרם להורדה')
    raw = raws[0][1]
    for entry, cand in raws:
        if entry.get('vcodec') in (None, 'none') and entry.get('acodec') not in (None, 'none'):
            raw = cand
            break
    out_path = workdir / f'{vid}.{fmt.lower()}'
    convert_audio(raw, out_path, fmt, quality)
    for _, r in raws:
        r.unlink(missing_ok=True)
    print(f'✅ קובץ שמע מוכן: {out_path.name} ({out_path.stat().st_size} בייט)', flush=True)
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Forbidden as exc:
        print(f'⛔ {exc}', file=sys.stderr)
        sys.exit(75)
    except Unsupported as exc:
        print(f'⚠️  {exc}', file=sys.stderr)
        sys.exit(78)
    except Exception as exc:  # noqa: BLE001
        print(f'❌ {exc}', file=sys.stderr)
        sys.exit(1)
