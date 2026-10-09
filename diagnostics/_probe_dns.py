"""בדיקה: האם הסינון מבוסס DNS בלבד, או שהוא מיירט גם חיבורים לפי כתובת?

אם המירכוז מבוצע בעזרת החלפת תשובות DNS בלבד, אז חיבור ישיר לכתובת
האמיתית של גוגל (שנפתרת דרך DoH) יעקוף את הסינון — ואפשר לפתור הכל מקומית.
"""
import json
import socket
import ssl
import sys
import urllib.request


def doh_resolve(host: str) -> list[str]:
    """פותר כתובת דרך Cloudflare DoH, בלי להשתמש ב-DNS של המערכת."""
    req = urllib.request.Request(
        "https://1.1.1.1/dns-query?name=" + host + "&type=A",
        headers={"accept": "application/dns-json"},
    )
    with urllib.request.urlopen(req, timeout=15) as r:
        data = json.load(r)
    return [a["data"] for a in data.get("Answer", []) if a.get("type") == 1]


def peek_cert(host: str, ip: str) -> str:
    """מתחבר לכתובת מסוימת עם SNI של המארח, ומחזיר מי הנפיק את התעודה."""
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    try:
        with socket.create_connection((ip, 443), timeout=12) as raw:
            with ctx.wrap_socket(raw, server_hostname=host) as tls:
                cert = tls.getpeercert()
                issuer = dict(x[0] for x in cert.get("issuer", ()))
                return "issuer=" + str(issuer.get("commonName") or issuer)
    except Exception as exc:
        return f"{type(exc).__name__}: {exc}"


def system_resolve(host: str) -> str:
    try:
        return socket.gethostbyname(host)
    except Exception as exc:
        return f"שגיאה: {exc}"


TARGETS = [
    "www.youtube.com",
    "i.ytimg.com",
    "youtubei.googleapis.com",
]

print("=== השוואה: DNS של המערכת מול DNS אמיתי (DoH) ===")
names = []
for host in TARGETS:
    sys_ip = system_resolve(host)
    try:
        real = doh_resolve(host)
    except Exception as exc:
        real = [f"DoH נכשל: {exc}"]
    same = sys_ip in real
    print(f"\n{host}")
    print(f"  DNS של המערכת : {sys_ip}")
    print(f"  DNS אמיתי (DoH): {', '.join(real) or '—'}")
    print(f"  אותו יעד?     : {'כן' if same else 'לא — הוחלף!'}")
    if real and not str(real[0]).startswith("DoH"):
        names.append((host, real[0]))

print("\n\n=== האם חיבור ישיר לכתובת האמיתית מיורט? ===")
for host, ip in names:
    sys_ip = system_resolve(host)
    print(f"\n{host}")
    print(f"  דרך המערכת ({sys_ip}): {peek_cert(host, sys_ip)}")
    print(f"  ישיר      ({ip}): {peek_cert(host, ip)}")
