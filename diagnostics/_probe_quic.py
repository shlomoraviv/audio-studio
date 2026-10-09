"""בדיקה: האם QUIC (HTTP/3) מגיע למארח המדיה שהסינון חוסם ב-TCP?

סינון לפי SNI מבוסס על קריאת ה-ClientHello בטקסט גלוי מעל TCP. ב-QUIC
כל ה-TLS מוצפן, ולכן מסנן TCP לא רואה את שם המארח. בנוסף, מיירט טיפוסי
כמו Netspark בכלל לא מדבר QUIC.

הבדיקה:
  1. שולחת בקשת HTTP/3 למארח מדיה חסום ומשווה למארח שאינו חסום.
  2. בודקת את התעודה עם אימות מלא — אם היא של גוגל, המסלול ישיר.
"""
from __future__ import annotations

import asyncio
import socket
import ssl
import sys
from urllib.parse import urlparse

from aioquic.asyncio.client import connect
from aioquic.asyncio.protocol import QuicConnectionProtocol
from aioquic.h3.connection import H3_ALPN, H3Connection
from aioquic.h3.events import DataReceived, HeadersReceived
from aioquic.quic.configuration import QuicConfiguration

GFE = ["142.251.152.119", "142.250.75.150"]
BLOCKED = "rr1---sn-gphvo-ua8l.googlevideo.com"
OPEN_HOST = "i.ytimg.com"


class H3Client(QuicConnectionProtocol):
    def __init__(self, *a, **kw):
        super().__init__(*a, **kw)
        self._http = H3Connection(self._quic)
        self.status: str | None = None
        self.body = b""
        self.done = asyncio.Event()

    def http_event_received(self, event) -> None:
        if isinstance(event, HeadersReceived):
            self.status = next(
                (v.decode() for k, v in event.headers if k == b":status"),
                self.status)
            if self.status and self.status[0] in "45":
                self.done.set()
        elif isinstance(event, DataReceived):
            self.body += event.data
            if event.stream_ended or len(self.body) >= 65536:
                self.done.set()

    def quic_event_received(self, event) -> None:
        for he in self._http.handle_event(event):
            self.http_event_received(he)


async def h3_get(host: str, ip: str, path: str, verify: bool,
                 limit: int = 4096) -> str:
    cafile = None
    if verify:
        try:
            import certifi
            cafile = certifi.where()
        except Exception:  # noqa: BLE001
            paths = ssl.get_default_verify_paths()
            cafile = paths.cafile
    cfg = QuicConfiguration(
        is_client=True,
        alpn_protocols=H3_ALPN,
        verify_mode=ssl.CERT_REQUIRED if verify else ssl.CERT_NONE,
        cafile=cafile,
    )
    if verify and not cafile:
        return "אין מאגר תעודות מקומי לבדיקת אימות"

    try:
        async with connect(ip, 443, configuration=cfg,
                           create_protocol=H3Client,
                           wait_connected=True) as proto:
            sid = proto._quic.get_next_available_stream_id()
            proto._http.send_headers(sid, [
                (b":method", b"GET"),
                (b":scheme", b"https"),
                (b":authority", host.encode()),
                (b":path", path.encode()),
                (b"user-agent", b"com.google.android.youtube/19.29.37"),
            ])
            proto.transmit()
            await asyncio.wait_for(proto.done.wait(), timeout=25)
        head = f"status={proto.status} | {len(proto.body)} בייטים"
        return head
    except Exception as exc:
        return f"{type(exc).__name__}: {str(exc)[:120]}"


async def guarded(host: str, ip: str, path: str, verify: bool,
                  label: str) -> None:
    print(f"  {label}")
    try:
        out = await asyncio.wait_for(h3_get(host, ip, path, verify), timeout=18)
    except asyncio.TimeoutError:
        out = "פסק זמן — לא התקבלה תשובת QUIC (כנראה UDP 443 חסום)"
    print("     " + out)


async def main() -> None:
    print(f"מארח חסום ב-TCP : {BLOCKED}")
    print(f"מארח פתוח       : {OPEN_HOST}\n")

    for ip in GFE[:1]:
        print(f"──── כתובת {ip}")
        await guarded(OPEN_HOST, ip, "/vi/OLlWZWN5Egc/hqdefault.jpg", False,
                      "1. ביקורת — מארח פתוח, QUIC בלי אימות:")
        await guarded(BLOCKED, ip, "/", False,
                      "2. מארח חסום, QUIC בלי אימות:")
        await guarded(BLOCKED, ip, "/", True,
                      "3. מארח חסום, QUIC עם אימות תעודה מלא:")
        print()


if __name__ == "__main__":
    if sys.platform == "win32":
        asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())
    sys.exit(asyncio.run(main()))
