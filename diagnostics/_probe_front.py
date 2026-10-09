"""בדיקה: האם אפשר להביא את קובץ המדיה מיוטיוב בלי לעבור דרך הסינון?

הסינון פועל לפי SNI. אם שולחים SNI של מארח גוגל *שאינו* חסום (למשל
www.google.com) אבל מבקשים בכותרת Host את מארח המדיה של יוטיוב, ייתכן
שהקצה של גוגל ישרת את הקובץ בכל זאת. זה נקרא domain fronting.
"""
import json
import socket
import ssl
import sys
import urllib.request

VIDEO = "https://www.youtube.com/watch?v=OLlWZWN5Egc"


def doh_resolve(host: str, rtype: str = "A") -> list[str]:
    req = urllib.request.Request(
        f"https://1.1.1.1/dns-query?name={host}&type={rtype}",
        headers={"accept": "application/dns-json"},
    )
    with urllib.request.urlopen(req, timeout=15) as r:
        data = json.load(r)
    return [a["data"] for a in data.get("Answer", []) if a.get("type") == 1]


def get_media_url() -> str:
    """מחלץ כתובת מדיה אמיתית עם הלקוח שעובד ברשת הזו."""
    import yt_dlp

    opts = {
        "quiet": True,
        "no_warnings": True,
        "skip_download": True,
        "extractor_args": {"youtube": {"player_client": ["android"]}},
    }
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(VIDEO, download=False)
    # מעדיפים פורמט פרוגרסיבי (וידאו+שמע בקובץ אחד) כדי שבדיקה אחת תספיק
    for f in info.get("formats", []):
        if f.get("url") and f.get("acodec") not in (None, "none") \
                and f.get("vcodec") not in (None, "none"):
            return f["url"]
    for f in info.get("formats", []):
        if f.get("url"):
            return f["url"]
    raise SystemExit("לא נמצאה כתובת מדיה")


def raw_get(ip: str, sni: str, host_header: str, path: str,
            limit: int = 2048) -> str:
    """בקשת HTTPS ידנית עם הפרדה בין SNI לכותרת Host."""
    ctx = ssl.create_default_context()
    try:
        with socket.create_connection((ip, 443), timeout=25) as raw:
            with ctx.wrap_socket(raw, server_hostname=sni) as tls:
                peer = tls.getpeercert()
                issuer = dict(x[0] for x in peer.get("issuer", ()))
                cn = issuer.get("commonName") or issuer.get("organizationName")
                req = (
                    f"GET {path} HTTP/1.1\r\n"
                    f"Host: {host_header}\r\n"
                    "User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64)\r\n"
                    "Accept: */*\r\n"
                    "Connection: close\r\n\r\n"
                )
                tls.sendall(req.encode())
                buf = b""
                while len(buf) < limit:
                    chunk = tls.recv(4096)
                    if not chunk:
                        break
                    buf += chunk
                text = buf.decode("utf-8", "replace")
                head = text.split("\r\n\r\n", 1)[0]
                first = head.split("\r\n")[0]
                got = len(buf) - len(head)
                return f"תעודה: {cn}\n  {first}\n  בייטים שהתקבלו: {got}"
    except Exception as exc:
        return f"{type(exc).__name__}: {exc}"


def main() -> None:
    print("מחלץ כתובת מדיה אמיתית מיוטיוב…")
    url = get_media_url()
    from urllib.parse import urlparse

    p = urlparse(url)
    host, path = p.netloc, p.path + ("?" + p.query if p.query else "")
    print(f"\nמארח המדיה: {host}")

    print("\n=== 1. חיבור רגיל (SNI = מארח המדיה) ===")
    print("  " + raw_get(host, host, host, path))

    print("\n=== 2. חיבור ישיר לכתובת גוגל אמיתית (SNI = מארח המדיה) ===")
    try:
        real = doh_resolve(host)[0]
    except Exception as exc:
        real = None
        print(f"  DoH נכשל: {exc}")
    if real:
        print(f"  כתובת אמיתית: {real}")
        print("  " + raw_get(real, host, host, path))

    print("\n=== 3. Domain fronting: SNI לא חסום + Host של המדיה ===")
    for sni_host in ("www.google.com", "i.ytimg.com",
                     "youtubei.googleapis.com"):
        try:
            ip = doh_resolve(sni_host)[0]
        except Exception as exc:
            print(f"  {sni_host}: DoH נכשל ({exc})")
            continue
        print(f"\n  SNI={sni_host} ({ip})")
        print("  " + raw_get(ip, sni_host, host, path))


if __name__ == "__main__":
    sys.exit(main())
