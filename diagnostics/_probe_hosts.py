"""בדיקה: האם אפשר להוריד את המדיה דרך מארח googlevideo שאינו חסום?

הסינון חוסם שמות מארח ספציפיים של googlevideo, ולא את כל הדומיין.
אם כך אפשר לקחת את כתובת המדיה שיוטיוב החזיר, להחליף את שם המארח
בשם שאינו חסום, ולקבל את אותו קובץ — בלי שום שרת חיצוני.
"""
from __future__ import annotations

import json
import socket
import ssl
import sys
import urllib.request
from urllib.parse import urlparse

VIDEO = "https://www.youtube.com/watch?v=OLlWZWN5Egc"
# כתובת של קצה גוגל (anycast) שמשרת את כל שמות googlevideo
GFE_IPS = ["142.251.152.119", "142.250.75.150", "172.217.117.4"]


def doh_resolve(host: str) -> list[str]:
    req = urllib.request.Request(
        f"https://1.1.1.1/dns-query?name={host}&type=A",
        headers={"accept": "application/dns-json"},
    )
    with urllib.request.urlopen(req, timeout=15) as r:
        return [a["data"] for a in json.load(r).get("Answer", [])
                if a.get("type") == 1]


def tls_issuer(host: str, ip: str) -> str:
    """מחזיר מי הנפיק את התעודה שהתקבלה בפועל עבור שם מארח."""
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    try:
        with socket.create_connection((ip, 443), timeout=12) as raw:
            with ctx.wrap_socket(raw, server_hostname=host) as tls:
                der = tls.getpeercert(binary_form=True)
        # חיפוש גס של מחרוזות מזוהות בתוך התעודה
        blob = der or b""
        if b"netspark" in blob.lower():
            return "Netspark (חסום)"
        if b"google trust" in blob.lower():
            return "Google Trust Services (פתוח)"
        return "לא מזוהה"
    except Exception as exc:
        return f"{type(exc).__name__}: {exc}"


def try_fetch(ip: str, sni: str, host_header: str, path: str,
              nbytes: int = 65536) -> str:
    """מנסה למשוך בייטים אמיתיים מהנתיב, עם SNI נפרד מכותרת Host."""
    ctx = ssl.create_default_context()
    try:
        with socket.create_connection((ip, 443), timeout=25) as raw:
            with ctx.wrap_socket(raw, server_hostname=sni) as tls:
                req = (
                    f"GET {path} HTTP/1.1\r\n"
                    f"Host: {host_header}\r\n"
                    "User-Agent: com.google.android.youtube/19.29.37 "
                    "(Linux; U; Android 14) gzip\r\n"
                    "Accept: */*\r\n"
                    f"Range: bytes=0-{nbytes - 1}\r\n"
                    "Connection: close\r\n\r\n"
                )
                tls.sendall(req.encode())
                buf = b""
                while len(buf) < nbytes + 8192:
                    chunk = tls.recv(16384)
                    if not chunk:
                        break
                    buf += chunk
        head, _, body = buf.partition(b"\r\n\r\n")
        first = head.split(b"\r\n")[0].decode("latin-1")
        ctype = ""
        for line in head.split(b"\r\n"):
            if line.lower().startswith(b"content-type"):
                ctype = line.decode("latin-1")
        magic = body[:12].hex()
        kind = "?"
        if body[:4] == b"\x1a\x45\xdf\xa3":
            kind = "קובץ WebM אמיתי"
        elif body[4:8] == b"ftyp":
            kind = "קובץ MP4 אמיתי"
        elif body[:3] == b"ID3":
            kind = "קובץ MP3 אמיתי"
        elif body[:4] == b"OggS":
            kind = "קובץ Ogg אמיתי"
        return (f"{first}\n      {ctype}\n"
                f"      בייטים: {len(body)} | magic: {magic} | {kind}")
    except Exception as exc:
        return f"{type(exc).__name__}: {exc}"


def main() -> None:
    import yt_dlp

    opts = {"quiet": True, "no_warnings": True, "skip_download": True,
            "extractor_args": {"youtube": {"player_client": ["android"]}}}
    print("מחלץ את כל כתובות המדיה שהלקוח android מחזיר…")
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(VIDEO, download=False)

    hosts: dict[str, str] = {}
    chosen_path = ""
    for f in info.get("formats", []):
        url = f.get("url")
        if not url:
            continue
        p = urlparse(url)
        hosts.setdefault(p.netloc, p.path + "?" + p.query)
        if not chosen_path and f.get("acodec") not in (None, "none") \
                and f.get("vcodec") in (None, "none"):
            chosen_path = p.path + "?" + p.query

    if not chosen_path:
        chosen_path = next(iter(hosts.values()))

    print(f"\nנמצאו {len(hosts)} שמות מארח שונים.\n")
    print("=== איזה שמות מארח חסומים? ===")
    for h in hosts:
        print(f"  {h:<50} {tls_issuer(h, GFE_IPS[0])}")

    print("\n=== ניסיון משיכה אמיתית ===")
    first_host = next(iter(hosts))
    for h in list(hosts) + [first_host]:
        label = tls_issuer(h, GFE_IPS[0])
        if "חסום" in label:
            print(f"\n  {h}\n      מדלג — חסום")
            continue
        print(f"\n  מארח: {h}")
        for ip in GFE_IPS[:2]:
            print(f"    דרך {ip}:")
            print("      " + try_fetch(ip, h, h, chosen_path))


if __name__ == "__main__":
    sys.exit(main())
