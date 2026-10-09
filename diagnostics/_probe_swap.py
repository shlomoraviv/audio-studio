"""הבדיקה המכרעת: הורדת אותה מדיה דרך שם מארח שאינו חסום.

הרעיון: כתובת המדיה שיוטיוב מחזיר מכילה שם מארח של googlevideo. הסינון
חוסם שמות מסוימים בלבד. לכן מחליפים את שם המארח בשם פתוח, ומבקשים את
אותו נתיב בדיוק — אם הקצה של גוגל משרת אותו, ההורדה עובדת מקומית.
"""
from __future__ import annotations

import socket
import ssl
import sys
from urllib.parse import urlparse

VIDEO = "https://www.youtube.com/watch?v=OLlWZWN5Egc"
GFE_IPS = ["142.251.152.119", "142.250.75.150", "172.217.117.4"]

# שמות מארח של googlevideo — בודקים אילו מהם פתוחים ברשת הזו
CANDIDATE_HOSTS = [
    "rr1---sn-gphvo-ua8l.googlevideo.com",
    "rr5---sn-p5qlsn76.googlevideo.com",
    "rr2---sn-n4v7sney.googlevideo.com",
    "rr3---sn-2gb7sn7r.googlevideo.com",
    "rr4---sn-q4flrnee.googlevideo.com",
    "rr5---sn-gvhuznp5.googlevideo.com",
    "rr1---sn-25ge7nsl.googlevideo.com",
    "rr2---sn-8qj-i5oz.googlevideo.com",
    "rr3---sn-cx5o9vox.googlevideo.com",
    "rr4---sn-vgqsknlz.googlevideo.com",
    "rr6---sn-ab5l6nrz.googlevideo.com",
    "rr7---sn-hp57yn7r.googlevideo.com",
]


def tls_issuer(host: str, ip: str) -> str:
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    try:
        with socket.create_connection((ip, 443), timeout=10) as raw:
            with ctx.wrap_socket(raw, server_hostname=host) as tls:
                blob = (tls.getpeercert(binary_form=True) or b"").lower()
        if b"netspark" in blob:
            return "חסום"
        if b"google trust" in blob:
            return "פתוח"
        return "לא מזוהה"
    except Exception as exc:
        return f"שגיאה: {type(exc).__name__}"


def fetch(ip: str, host: str, path: str, want: int = 262144) -> tuple[bool, str]:
    ctx = ssl.create_default_context()
    try:
        with socket.create_connection((ip, 443), timeout=25) as raw:
            with ctx.wrap_socket(raw, server_hostname=host) as tls:
                tls.sendall((
                    f"GET {path} HTTP/1.1\r\n"
                    f"Host: {host}\r\n"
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
        ctype = ""
        for line in head.split(b"\r\n"):
            if line.lower().startswith(b"content-type"):
                ctype = line.decode("latin-1").split(": ", 1)[-1]
        ok = body[:4] in (b"\x1a\x45\xdf\xa3",) or body[4:8] == b"ftyp" \
            or body[:4] == b"OggS" or body[:3] == b"ID3"
        kind = "מדיה אמיתית" if ok else "לא מדיה"
        return ok, (f"{first} | {ctype} | {len(body)} בייטים | "
                    f"magic={body[:8].hex()} | {kind}")
    except Exception as exc:
        return False, f"{type(exc).__name__}: {exc}"


def media_url() -> str:
    import yt_dlp

    opts = {"quiet": True, "no_warnings": True, "skip_download": True,
            "extractor_args": {"youtube": {"player_client": ["android"]}}}
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(VIDEO, download=False)
    best = None
    for f in info.get("formats", []):
        u = f.get("url") or ""
        if "googlevideo.com" not in u:
            continue
        if f.get("acodec") not in (None, "none") and \
                f.get("vcodec") in (None, "none"):
            return u
        best = best or u
    return best or ""


def main() -> None:
    print("=== אילו שמות מארח של googlevideo פתוחים ברשת הזו? ===")
    open_hosts = []
    for h in CANDIDATE_HOSTS:
        verdict = tls_issuer(h, GFE_IPS[0])
        print(f"  {h:<45} {verdict}")
        if verdict == "פתוח":
            open_hosts.append(h)

    print(f"\nנמצאו {len(open_hosts)} שמות פתוחים מתוך {len(CANDIDATE_HOSTS)}")

    print("\n=== משיכת כתובת מדיה אמיתית ===")
    url = media_url()
    if not url:
        print("  לא נמצאה כתובת מדיה")
        return
    p = urlparse(url)
    print(f"  מארח מקורי: {p.netloc}")
    print(f"  אורך הנתיב: {len(p.path) + len(p.query)} תווים")

    path = p.path + ("?" + p.query if p.query else "")
    real_host_blocked = tls_issuer(p.netloc, GFE_IPS[0]) == "חסום"
    print(f"  האם המארח המקורי חסום: {'כן' if real_host_blocked else 'לא'}")

    print("\n=== האם קצה גוגל משרת את אותו נתיב דרך שם מארח פתוח? ===")
    if not open_hosts:
        print("  אין שמות פתוחים — אי אפשר לבדוק החלפה")
        return
    for h in open_hosts[:4]:
        for ip in GFE_IPS[:2]:
            ok, detail = fetch(ip, h, path)
            mark = "✅" if ok else "❌"
            print(f"  {mark} {h} דרך {ip}\n      {detail}")


if __name__ == "__main__":
    sys.exit(main())
