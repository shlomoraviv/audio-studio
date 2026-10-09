"""בדיקה: איך משיגים כתובת מדיה שהמארח שלה אינו חסום.

11 מתוך 12 שמות מארח של googlevideo פתוחים ברשת הזו, אבל יוטיוב מחזיר
שם חסום. כאן בודקים שלוש דרכים:
  1. האם ניסיון חוזר מחזיר שם מארח אחר.
  2. האם לקוחות חילוץ אחרים מחזירים שמות אחרים.
  3. האם אפשר לשכתב את הפרמטר mn יחד עם שם המארח.
"""
from __future__ import annotations

import json
import socket
import ssl
import sys
from urllib.parse import parse_qsl, urlencode, urlparse, urlunparse

VIDEO = "https://www.youtube.com/watch?v=OLlWZWN5Egc"
GFE_IPS = ["142.251.152.119", "142.250.75.150", "172.217.117.4"]

KNOWN_BLOCKED = {"rr1---sn-gphvo-ua8l.googlevideo.com"}

_cache: dict[str, str] = {}


def issuer(host: str, ip: str = GFE_IPS[0]) -> str:
    if host in _cache:
        return _cache[host]
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    try:
        with socket.create_connection((ip, 443), timeout=10) as raw:
            with ctx.wrap_socket(raw, server_hostname=host) as tls:
                blob = (tls.getpeercert(binary_form=True) or b"").lower()
        verdict = ("חסום" if b"netspark" in blob
                   else "פתוח" if b"google trust" in blob else "לא מזוהה")
    except Exception as exc:
        verdict = f"שגיאה:{type(exc).__name__}"
    _cache[host] = verdict
    return verdict


def fetch(ip: str, url: str, want: int = 262144) -> tuple[bool, str]:
    p = urlparse(url)
    ctx = ssl.create_default_context()
    try:
        with socket.create_connection((ip, 443), timeout=25) as raw:
            with ctx.wrap_socket(raw, server_hostname=p.netloc) as tls:
                path = p.path + ("?" + p.query if p.query else "")
                tls.sendall((
                    f"GET {path} HTTP/1.1\r\n"
                    f"Host: {p.netloc}\r\n"
                    "User-Agent: com.google.android.youtube/19.29.37 "
                    "(Linux; U; Android 14) gzip\r\n"
                    "Accept: */*\r\n"
                    f"Range: bytes=0-{want - 1}\r\n"
                    "Connection: close\r\n\r\n"
                ).encode())
                buf = b""
                while len(buf) < want + 8192:
                    chunk = tls.recv(32768)
                    if not chunk:
                        break
                    buf += chunk
        head, _, body = buf.partition(b"\r\n\r\n")
        first = head.split(b"\r\n")[0].decode("latin-1")
        good = (body[:4] == b"\x1a\x45\xdf\xa3" or body[4:8] == b"ftyp"
                or body[:4] == b"OggS" or body[:3] == b"ID3")
        return good, f"{first} | {len(body)} בייטים | magic={body[:8].hex()}"
    except Exception as exc:
        return False, f"{type(exc).__name__}: {exc}"


def extract(client: str) -> tuple[str, str]:
    """מחזיר (כתובת מדיה, שגיאה) עבור לקוח חילוץ מסוים."""
    import yt_dlp

    opts = {"quiet": True, "no_warnings": True, "skip_download": True,
            "extractor_args": {"youtube": {"player_client": [client]}}}
    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(VIDEO, download=False)
    except Exception as exc:
        return "", f"{type(exc).__name__}: {str(exc)[:110]}"
    for f in info.get("formats", []):
        u = f.get("url") or ""
        if "googlevideo.com" in u and f.get("acodec") not in (None, "none"):
            return u, ""
    for f in info.get("formats", []):
        u = f.get("url") or ""
        if "googlevideo.com" in u:
            return u, ""
    return "", "לא הוחזרה כתובת מדיה"


def main() -> None:
    print("=== 1. האם ניסיון חוזר מחזיר שם מארח אחר? (לקוח android) ===")
    seen = []
    for i in range(4):
        url, err = extract("android")
        if err:
            print(f"  ניסיון {i + 1}: נכשל — {err}")
            continue
        host = urlparse(url).netloc
        seen.append(host)
        print(f"  ניסיון {i + 1}: {host:<45} {issuer(host)}")

    print("\n=== 2. אילו לקוחות עובדים ואיזה מארח הם מחזירים? ===")
    clients = ["android", "ios", "tv", "web_safari", "mweb", "android_vr",
               "web_embedded", "tv_embedded"]
    best_url = ""
    for c in clients:
        url, err = extract(c)
        if err:
            print(f"  {c:<14} נכשל — {err}")
            continue
        host = urlparse(url).netloc
        verdict = issuer(host)
        print(f"  {c:<14} {host:<45} {verdict}")
        if verdict == "פתוח" and not best_url:
            best_url = url

    if not best_url:
        candidate = next((u for h, u in zip(seen, seen) if False), "")
        print("\n  לא נמצא לקוח שמחזיר מארח פתוח.")

    print("\n=== 3. שכתוב שם המארח + הפרמטר mn ===")
    base, err = extract("android")
    if err:
        print(f"  אין כתובת בסיס: {err}")
        return
    p = urlparse(base)
    print(f"  מארח מקורי: {p.netloc} ({issuer(p.netloc)})")
    params = dict(parse_qsl(p.query))
    interesting = [k for k in params if k in ("mn", "ms", "mt", "mv", "mvi",
                                              "host", "sn", "ip", "ipbits",
                                              "expire", "sig", "lsig", "sparams")]
    print(f"  פרמטרים הקשורים לניתוב: {interesting}")

    target = "rr5---sn-p5qlsn76.googlevideo.com"
    variants: list[tuple[str, str]] = []

    v1 = p._replace(netloc=target)
    variants.append(("החלפת מארח בלבד", urlunparse(v1)))

    if "mn" in params:
        q = dict(params)
        q["mn"] = target
        v2 = p._replace(netloc=target, query=urlencode(q, safe="/="))
        variants.append(("החלפת מארח + mn", urlunparse(v2)))

    for label, u in variants:
        for ip in GFE_IPS[:2]:
            ok, detail = fetch(ip, u)
            print(f"  {'✅' if ok else '❌'} {label} דרך {ip}\n      {detail}")


if __name__ == "__main__":
    sys.exit(main())
