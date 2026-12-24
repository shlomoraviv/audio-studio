#!/usr/bin/env python3
"""הורדה קבוצתית של שירי שמע מיוטיוב (זמני — לשימוש חד-פעמי).

קלט (משתנה סביבה ITEMS): שורות בפורמט  <אמן>|<מזהה-סרטון>
פלט: תיקיית pack/<אמן>/<כותרת>.m4a + Release עם כל הקבצים ותמונת מצב.
"""
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import time

PROXY = os.environ.get("GH_FETCH_PROXY", "socks5://127.0.0.1:40000")
POT = "youtubepot-bgutilhttp:base_url=http://127.0.0.1:4416"
ROUNDS = int(os.environ.get("BATCH_ROUNDS", "3"))

WORK = pathlib.Path("/tmp/bwork")
PACK = pathlib.Path("pack")
RELDIR = pathlib.Path("rel")

ITEMS = [
    line.split("|", 1)
    for line in os.environ.get("ITEMS", "").splitlines()
    if "|" in line
]


def sanitize(name: str) -> str:
    name = re.sub(r"[/\\:*?\"<>|\x00-\x1f]", " ", name)
    name = re.sub(r"\s+", " ", name).strip(" .")
    return name[:90].strip() or "song"


def rotate() -> None:
    cmds = [
        ["warp-cli", "--accept-tos", "disconnect"],
        ["warp-cli", "--accept-tos", "registration", "delete"],
        ["warp-cli", "--accept-tos", "registration", "new"],
        ["warp-cli", "--accept-tos", "mode", "proxy"],
        ["warp-cli", "--accept-tos", "proxy", "port", "40000"],
        ["warp-cli", "--accept-tos", "connect"],
    ]
    for cmd in cmds:
        subprocess.run(cmd, capture_output=True)
    time.sleep(6)


def try_download(vid: str) -> tuple[pathlib.Path | None, str]:
    shutil.rmtree(WORK, ignore_errors=True)
    WORK.mkdir(parents=True, exist_ok=True)
    args = [
        "yt-dlp",
        "--proxy", PROXY,
        "--extractor-args", POT,
        "--js-runtimes", "node",
        "--no-warnings",
        "--no-playlist",
        "--retries", "2",
        "--fragment-retries", "5",
        "--socket-timeout", "25",
        "--write-info-json",
        "--embed-metadata",
        "--extract-audio",
        "--audio-format", "m4a",
        "--audio-quality", "0",
        "-f", "ba[ext=m4a]/ba/b",
        "-o", str(WORK / "%(id)s.%(ext)s"),
        f"https://www.youtube.com/watch?v={vid}",
    ]
    log = pathlib.Path("/tmp/bwork.log")
    with log.open("w", encoding="utf-8") as fh:
        rc = subprocess.run(args, stdout=fh, stderr=subprocess.STDOUT).returncode
    media = WORK / f"{vid}.m4a"
    if not media.exists():
        hits = [p for p in WORK.glob(f"{vid}.*") if p.suffix not in (".json", ".part", ".ytdl")]
        media = hits[0] if hits else None
    if rc == 0 and media and media.stat().st_size > 10000:
        return media, ""
    tail = "\n".join(log.read_text(encoding="utf-8", errors="ignore").splitlines()[-4:])
    return None, (tail[-300:] or f"yt-dlp rc={rc}")


def main() -> None:
    PACK.mkdir(exist_ok=True)
    RELDIR.mkdir(exist_ok=True)
    ok = 0
    failed: list[str] = []

    for idx, (artist, vid) in enumerate(ITEMS, start=1):
        artist = artist.strip()
        vid = vid.strip()
        print(f"\n=== [{idx}/{len(ITEMS)}] {artist} · {vid}", flush=True)
        media = None
        last_err = ""
        for rnd in range(1, ROUNDS + 1):
            if rnd > 1:
                print(f"  ↻ מחליף זהות WARP (סבב {rnd}/{ROUNDS})", flush=True)
                rotate()
            media, last_err = try_download(vid)
            if media:
                break
            print(f"  ✗ נכשל: {last_err.splitlines()[-1] if last_err else ''}", flush=True)

        if not media:
            failed.append(f"{artist}|{vid}|{last_err.splitlines()[-1] if last_err else ''}")
            print("  ❌ ויתרתי על השיר", flush=True)
            continue

        title = vid
        info_file = WORK / f"{vid}.info.json"
        if info_file.exists():
            try:
                info = json.loads(info_file.read_text(encoding="utf-8"))
                title = info.get("title") or vid
            except Exception:
                pass
        clean = sanitize(title)
        dest_dir = PACK / artist
        dest_dir.mkdir(parents=True, exist_ok=True)
        dest = dest_dir / f"{clean}.m4a"
        n = 2
        while dest.exists():
            dest = dest_dir / f"{clean} ({n}).m4a"
            n += 1
        shutil.copy2(media, dest)
        shutil.copy2(dest, RELDIR / f"{artist} - {dest.name}")
        ok += 1
        print(f"  ✅ {dest.name} ({dest.stat().st_size} בייט)", flush=True)

    print(f"\nSUMMARY|ok={ok}|total={len(ITEMS)}", flush=True)
    for f in failed:
        print(f"FAILED|{f}", flush=True)
    for p in sorted(RELDIR.glob("*.m4a")):
        print(f"MANIFEST|{p.name}|{p.stat().st_size}", flush=True)


if __name__ == "__main__":
    main()
