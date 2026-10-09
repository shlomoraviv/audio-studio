"""
אבחון רשת: מזהה חסימות ומירכוז (MITM) ברשת המקומית.

הרעיון:
    לפני שאנחנו מבטיחים למשתמש שההורדה תעבוד, אנחנו בודקים בפועל
    מה קורה ל-4 מארחים שונים של יוטיוב. אם אחד מהם מוחלף על ידי
    מסנן תוכן – נזהה את זה ונציג למשתמש הסבר אמיתי במקום שגיאה סתומה.
"""

from __future__ import annotations

import socket
import ssl
import urllib.error
import urllib.request
from dataclasses import dataclass, field, asdict
from typing import Iterable

# חתימות של מסנני תוכן נפוצים. אם התעודה מונפקת על ידי אחד מאלה,
    # סימן שמישהו "מאזין" באמצע הדרך.
KNOWN_INTERCEPTOR_SIGNATURES = (
    "netspark",
    "etrog",
    "safepage",
    "netfree",
    "zscaler",
    "fortinet",
    "fortigate",
    "bluecoat",
    "symantec web",
    "kaspersky",
    "eset",
    "avast",
    "bitdefender",
)

BLOCK_PAGE_SIGNATURES = (
    b"safepage",
    b"etrog",
    b"netspark",
    b"netfree",
    b"blocked",
    b"content filter",
)

# מארחי יוטיוב שקריטיים לשרשרת ההורדה
PROBE_TARGETS = (
    ("www.youtube.com", "אתר יוטיוב – נדרש לחילוץ פרטי הסרטון"),
    ("youtubei.googleapis.com", "מודעה פנימית של יוטיוב (InnerTube) – כאן מגיעים פרטי הפורמטים"),
    ("i.ytimg.com", "שרת התמונות – משמש לתצוגה המקדימה"),
    ("redirector.googlevideo.com", "רשת ה-CDN – מכאן יורדת המדיה עצמה בפועל"),
)


@dataclass
class HostProbe:
    host: str
    purpose: str
    dns_ok: bool = False
    resolved_ip: str | None = None
    tls_ok: bool = False
    tls_version: str | None = None
    certificate_ok: bool = False
    certificate_error: str | None = None
    issuer: str | None = None
    intercepted_by: str | None = None
    reachable: bool = False
    error: str | None = None

    @property
    def status(self) -> str:
        if self.intercepted_by:
            return "intercepted"
        if self.reachable:
            return "ok"
        return "blocked"


@dataclass
class NetworkReport:
    hosts: list[HostProbe] = field(default_factory=list)
    filter_detected: bool = False
    filter_name: str | None = None
    can_download_locally: bool = False
    summary_he: str = ""
    advice_he: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {
            "hosts": [{**asdict(h), "status": h.status} for h in self.hosts],
            "filter_detected": self.filter_detected,
            "filter_name": self.filter_name,
            "can_download_locally": self.can_download_locally,
            "summary_he": self.summary_he,
            "advice_he": self.advice_he,
        }


def _detect_interceptor(cert_subject: str, cert_issuer: str) -> str | None:
    blob = f"{cert_subject} {cert_issuer}".lower()
    for sig in KNOWN_INTERCEPTOR_SIGNATURES:
        if sig in blob:
            return sig
    return None


def probe_host(host: str, purpose: str, timeout: float = 8.0) -> HostProbe:
    """בודק מארח בודד: DNS, TLS, תעודה, ותוכן."""
    p = HostProbe(host=host, purpose=purpose)

    # 1. DNS
    try:
        p.resolved_ip = socket.gethostbyname(host)
        p.dns_ok = True
    except Exception as exc:  # noqa: BLE001
        p.error = f"כשל בפתרון DNS: {exc}"
        return p

    # 2. TLS + תעודה (עם אימות מלא, אבל בלי דרישת הרחבות אופציונליות)
    try:
        from . import tlsfix

        ctx = tlsfix.relaxed_ssl_context()
        with socket.create_connection((host, 443), timeout=timeout) as raw:
            with ctx.wrap_socket(raw, server_hostname=host) as tls:
                p.tls_ok = True
                p.tls_version = tls.version()
                p.certificate_ok = True
                cert = tls.getpeercert() or {}
                subject = " ".join(
                    f"{k}={v}" for rdn in cert.get("subject", ()) for k, v in rdn
                )
                issuer = " ".join(
                    f"{k}={v}" for rdn in cert.get("issuer", ()) for k, v in rdn
                )
                p.issuer = issuer or None
                p.intercepted_by = _detect_interceptor(subject, issuer)
    except ssl.SSLCertVerificationError as exc:
        p.certificate_error = str(exc)
        p.error = f"אימות תעודה נכשל: {exc}"
    except Exception as exc:  # noqa: BLE001
        p.error = f"{type(exc).__name__}: {exc}"

    # 3. משיכת תוכן קצר כדי לזהות דף חסימה
    try:
        from . import tlsfix

        ctx = tlsfix.relaxed_ssl_context()
        opener = urllib.request.build_opener(urllib.request.HTTPSHandler(context=ctx))
        req = urllib.request.Request(
            f"https://{host}/",
            headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"},
        )
        with opener.open(req, timeout=timeout) as resp:
            body = resp.read(2048)
            p.reachable = True
            low = body.lower()
            if any(sig in low for sig in BLOCK_PAGE_SIGNATURES):
                p.error = "התקבל דף חסימה של מסנן תוכן"
                p.reachable = False
    except urllib.error.HTTPError as exc:
        # שגיאת HTTP רגילה (404/405) מעידה דווקא על כך שהשרת *כן* זמין
        if exc.code in (400, 401, 403, 404, 405, 501):
            p.reachable = True
    except Exception as exc:  # noqa: BLE001
        if not p.error:
            p.error = f"{type(exc).__name__}: {exc}"

    return p


def run_diagnostics(targets: Iterable[tuple[str, str]] | None = None,
                    timeout: float = 8.0) -> NetworkReport:
    """מריץ את כל הבדיקות ומחזיר דוח מובנה עם הסבר בעברית."""
    report = NetworkReport()
    targets = tuple(targets or PROBE_TARGETS)

    for host, purpose in targets:
        report.hosts.append(probe_host(host, purpose, timeout=timeout))

    interceptors = [h.intercepted_by for h in report.hosts if h.intercepted_by]
    if interceptors:
        report.filter_detected = True
        report.filter_name = interceptors[0]

    media_host = next((h for h in report.hosts if "googlevideo" in h.host), None)
    site_host = next((h for h in report.hosts if h.host == "www.youtube.com"), None)
    api_host = next((h for h in report.hosts if "youtubei" in h.host), None)

    media_blocked = bool(media_host and media_host.status != "ok")
    site_blocked = bool(site_host and site_host.status != "ok")
    api_ok = bool(api_host and api_host.status == "ok")

    report.can_download_locally = not (media_blocked or site_blocked)

    if report.can_download_locally:
        report.summary_he = "הרשת פנויה – ההורדה תתבצע ישירות במחשב הזה."
        report.advice_he.append("אפשר להוריד באיכות הגבוהה ביותר.")
    else:
        parts = []
        if site_blocked:
            parts.append("אתר יוטיוב")
        if media_blocked:
            parts.append("שרתי המדיה (googlevideo)")

        if len(parts) > 1:
            blocked_txt = f"{parts[0]} וגם {parts[1]} אינם נגישים ישירות"
        elif parts:
            blocked_txt = f"{parts[0]} אינו נגיש ישירות"
        else:
            blocked_txt = "התוכן של יוטיוב אינו נגיש ישירות"

        report.summary_he = (
            f"הרשת שלך מסוננת: {blocked_txt}. "
            "המסנן מחליף את תוכן המדיה בגוף זר, ולכן הורדה מקומית תייצר "
            "קובץ פגום או ריק – בלי שום קשר לשגיאה שמוצגת בדפדפן."
        )
        if api_ok:
            report.advice_he.append(
                "מטא-הנתונים (שם, אורך, תמונה) עדיין נשלפים בהצלחה דרך ה-API."
            )
        report.advice_he.append(
            "כדי להוריד בפועל – הפעל את מצב הסוכן המרוחק: ההורדה תתבצע בשרת חופשי "
            "(Render) והקובץ יחזור אליך מוכן."
        )
        report.advice_he.append(
            "הערה: בדיקת ה-CDN שלמטה היא הערכה בלבד. מסננים רבים מחליפים מדיה "
            "רק בכתובות של סרטון מסוים, ולכן הבדיקה האמיתית נעשית בזמן ההורדה "
            "עצמה – כשהאתר מאמת שלקובץ שהתקבל יש באמת ערוץ שמע."
        )
        report.advice_he.append(
            "חלופה נוספת: חבר את המחשב ל-VPN או לרשת אחרת, ואז ההורדה תעבוד מקומית."
        )
        if report.filter_name:
            report.advice_he.append(
                f"המסנן שזוהה: {report.filter_name}. אם הוא שלך – אפשר לבקש ממנו לפתוח את האתר."
            )

    return report
