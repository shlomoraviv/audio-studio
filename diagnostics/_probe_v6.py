"""בדיקה: האם הסינון מיירט גם תעבורת IPv6?

סינון לפי SNI מיושם לרוב רק על IPv4. אם IPv6 מגיע ישירות לגוגל,
אפשר להוריד מקומית בלי שום שרת עזר.
"""
from __future__ import annotations

import json
import socket
import ssl
import sys
import urllib.request

BLOCKED_SNI = "rr1---sn-gphvo-ua8l.googlevideo.com"
BLOCKED_WEB = "www.youtube.com"


def doh(host: str, rtype: str) -> list[str]:
    req = urllib.request.Request(
        f"https://1.1.1.1/dns-query?name={host}&type={rtype}",
        headers={"accept": "application/dns-json"},
    )
    with urllib.request.urlopen(req, timeout=15) as r:
        data = json.load(r)
    want = 28 if rtype == "AAAA" else 1
    return [a["data"] for a in data.get("Answer", []) if a.get("type") == want]


def has_v6() -> bool:
    try:
        s = socket.socket(socket.AF_INET6, socket.SOCK_STREAM)
        s.settimeout(8)
        s.connect(("2606:4700:4700::1111", 443))   # Cloudflare
        s.close()
        return True
    except Exception:
        return False


def issuer_over_v6(host: str, ipv6: str) -> str:
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    try:
        raw = socket.socket(socket.AF_INET6, socket.SOCK_STREAM)
        raw.settimeout(12)
        raw.connect((ipv6, 443))
        with ctx.wrap_socket(raw, server_hostname=host) as tls:
            blob = (tls.getpeercert(binary_form=True) or b"").lower()
        if b"netspark" in blob:
            return "Netspark (מיורט)"
        if b"google trust" in blob:
            return "Google Trust Services (ישיר!)"
        return "לא מזוהה"
    except Exception as exc:
        return f"{type(exc).__name__}: {exc}"


def main() -> None:
    print("=== האם יש חיבור IPv6 ברשת הזו? ===")
    ok = has_v6()
    print("  IPv6:", "כן" if ok else "לא — אין תעבורת IPv6")
    if not ok:
        print("\nמסקנה: אי אפשר להשתמש ב-IPv6 כדי לעקוף את הסינון.")
        return

    print("\n=== כתובות IPv6 אמיתיות של גוגל (דרך DoH) ===")
    targets: list[str] = []
    for name in ("www.google.com", "i.ytimg.com", "youtubei.googleapis.com"):
        try:
            addrs = doh(name, "AAAA")
        except Exception as exc:
            print(f"  {name}: DoH נכשל ({exc})")
            continue
        print(f"  {name}: {', '.join(addrs[:2]) or '—'}")
        targets.extend(addrs[:2])

    if not targets:
        print("  לא נמצאו כתובות IPv6 של גוגל")
        return

    print("\n=== חיבור ב-IPv6 עם שם מארח שחסום ב-IPv4 ===")
    for host in (BLOCKED_SNI, BLOCKED_WEB):
        for ip in targets[:3]:
            print(f"  SNI={host[:42]:<44} דרך [{ip}]")
            print(f"      → {issuer_over_v6(host, ip)}")


if __name__ == "__main__":
    sys.exit(main())
