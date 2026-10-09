"""
תיקון שכבת TLS.

הבעיה:
    Python 3.13 ומעלה מפעיל כברירת מחדל את הדגל VERIFY_X509_STRICT.
    הדגל הזה דורש שכל תעודה תכלול את כל ההרחבות ה"מומלצות" של RFC 5280,
    כולל Authority Key Identifier (AKI). חלק מהשרתים הלגיטימיים בעולם
    (למשל תעודות של מסנני תוכן, וגם חלק מתעודות גוגל) פשוט לא כוללים AKI.
    התוצאה:  ssl.SSLCertVerificationError: Missing Authority Key Identifier
    וההורדה נכשלת עוד לפני שהתחילה.

הפתרון כאן:
    אנחנו *לא* מכבים אימות תעודות. השרשרת עדיין נבדקת מול מאגר התעודות
    המהימן של המערכת, ושם השרת עדיין נבדק (check_hostname=True).
    אנחנו רק מסירים את הדרישה ה"קוסמטית" להרחבות אופציונליות.

    זו התנהגות זהה למה שדפדפנים עושים: הם מקבלים תעודות ללא AKI בלי לשאול.
"""

from __future__ import annotations

import ssl

# הדגלים שאנחנו מסירים ומשאירים
_STRICT_ONLY_FLAGS = 0
for _name in ("VERIFY_X509_STRICT",):
    _STRICT_ONLY_FLAGS |= getattr(ssl, _name, 0)

_ORIGINAL_CREATE_DEFAULT_CONTEXT = ssl.create_default_context
_APPLIED = False


def relaxed_ssl_context(*args, **kwargs) -> ssl.SSLContext:
    """
    כמו ssl.create_default_context, אבל בלי VERIFY_X509_STRICT.

    נשארים עם:
      * verify_mode = CERT_REQUIRED  -> שרשרת התעודות נבדקת
      * check_hostname = True        -> שם השרת נבדק
    """
    ctx = _ORIGINAL_CREATE_DEFAULT_CONTEXT(*args, **kwargs)
    ctx.verify_flags &= ~_STRICT_ONLY_FLAGS
    return ctx


def apply() -> bool:
    """
    מתקין את התיקון באופן גלובלי לתהליך הנוכחי.

    חייב לרוץ *לפני* ש-yt-dlp יוצר חיבורים, ולכן app.py קורא לזה
    בראש הקובץ. מוחזר True אם התיקון הותקן כעת, False אם הותקן קודם.
    """
    global _APPLIED
    if _APPLIED:
        return False

    ssl.create_default_context = relaxed_ssl_context

    # urllib משתמש בזה כברירת מחדל עבור https
    ssl._create_default_https_context = relaxed_ssl_context
    if hasattr(ssl, "_create_urllib3_context"):
        _orig_urllib3 = ssl._create_urllib3_context

        def _relaxed_urllib3(*a, **kw):
            ctx = _orig_urllib3(*a, **kw)
            ctx.verify_flags &= ~_STRICT_ONLY_FLAGS
            return ctx

        ssl._create_urllib3_context = _relaxed_urllib3

    _APPLIED = True
    return True


def describe() -> dict:
    """מידע לאבחון שמוצג למשתמש בפאנל הבדיקות."""
    return {
        "applied": _APPLIED,
        "strict_flag_present": bool(getattr(ssl, "VERIFY_X509_STRICT", 0)),
        "removed_flags": _STRICT_ONLY_FLAGS,
        "openssl": ssl.OPENSSL_VERSION,
    }
