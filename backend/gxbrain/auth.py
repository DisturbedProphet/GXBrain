"""Pairing tokens, browser sessions, and same-origin write protection."""
from __future__ import annotations

import hmac
import ipaddress
import os
import re
import secrets
from pathlib import Path
from tempfile import NamedTemporaryFile
from urllib.parse import urlsplit

from aiohttp import web

COOKIE = "gxbrain_token"
COOKIE_MAX_AGE = 31_536_000
READ_METHODS = {"GET", "HEAD", "OPTIONS"}

PAIR_HTML = """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black">
<meta name="apple-mobile-web-app-title" content="GXBrain">
<meta name="theme-color" content="#111315">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">
<title>Pair GXBrain</title>
<style>
* { box-sizing: border-box; }
html { color-scheme: dark; background: #111315; color: #f8fbfd; min-height: min(100lvh, calc(100% + env(safe-area-inset-top, 0px))); }
body { min-height: 100vh; min-height: 100dvh; margin: 0; display: grid;
  place-items: center; padding: calc(28px + env(safe-area-inset-top)) 20px
  calc(28px + env(safe-area-inset-bottom)); font: 16px/1.5 -apple-system, BlinkMacSystemFont, system-ui, sans-serif; }
.wrap { width: min(100%, 380px); display: grid; justify-items: center; gap: 22px; }
.emblem-wrap { position: relative; width: 72px; height: 72px; display: grid; place-items: center; }
.emblem-wrap::before { content: ""; position: absolute; inset: -24px; border-radius: 50%;
  background: radial-gradient(circle, rgba(56,189,248,0.34), rgba(96,165,250,0.08) 50%, transparent 72%); pointer-events: none; }
.emblem { position: relative; width: 64px; height: 64px; filter: drop-shadow(0 0 18px rgba(125,211,252,0.45)); }
form { width: 100%; padding: 24px; background: #181b1e;
  border: 1px solid rgba(255,255,255,0.09); border-radius: 24px;
  box-shadow: inset 0 1px 0 rgba(255,255,255,0.08), 0 16px 40px rgba(0,0,0,0.55); }
h1 { margin: 0 0 6px; font-size: 24px; font-weight: 700; letter-spacing: -.02em; text-align: center;
  background: linear-gradient(180deg, #ffffff 0%, #bae6fd 100%); -webkit-background-clip: text; background-clip: text; color: transparent; }
.sub { margin: 0 0 20px; color: #b6bec6; font-size: 14px; line-height: 1.45; text-align: center; }
label { display: block; margin-bottom: 6px; color: #b6bec6; font-size: 13px; font-weight: 500; }
input { display: block; width: 100%; min-height: 48px; margin-bottom: 16px; padding: 12px 14px;
  border: 1px solid rgba(255,255,255,0.12); border-radius: 14px; background: #0b0c0e; color: #f8fbfd;
  font: 16px -apple-system, BlinkMacSystemFont, system-ui, sans-serif; }
input::placeholder { color: #7f8890; }
button { width: 100%; min-height: 52px; border: 0; border-radius: 16px;
  background: linear-gradient(180deg, #f8fcff 0%, #bae6fd 52%, #7dd3fc 100%); color: #0a1219; font: inherit;
  font-weight: 600; box-shadow: inset 0 1px 0 rgba(255,255,255,0.5), 0 0 18px rgba(125,211,252,0.35); cursor: pointer; }
.note { margin: 14px 0 0; color: #7f8890; font-size: 12px; line-height: 1.45; text-align: center; }
:focus-visible { outline: 2px solid #bae6fd; outline-offset: 2px; }
</style>
</head>
<body>
<div class="wrap">
  <div class="emblem-wrap" aria-hidden="true">
    <svg class="emblem" viewBox="0 0 64 64" fill="none" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <radialGradient id="gl" cx="50%" cy="38%" r="55%">
          <stop offset="0%" stop-color="#f8fcff"/>
          <stop offset="45%" stop-color="#bae6fd"/>
          <stop offset="100%" stop-color="#38bdf8"/>
        </radialGradient>
        <linearGradient id="gb" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#f8fcff"/>
          <stop offset="100%" stop-color="#38bdf8"/>
        </linearGradient>
      </defs>
      <circle cx="32" cy="32" r="28" fill="#181b1e" stroke="rgba(255,255,255,0.12)" stroke-width="1.5"/>
      <path d="M 32 10 A 22 22 0 0 1 51.05 21" stroke="url(#gb)" stroke-width="3" stroke-linecap="round"/>
      <path d="M 51.05 43 A 22 22 0 0 1 32 54" stroke="url(#gb)" stroke-width="3" stroke-linecap="round"/>
      <path d="M 12.95 43 A 22 22 0 0 1 12.95 21" stroke="url(#gb)" stroke-width="3" stroke-linecap="round"/>
      <circle cx="32" cy="32" r="12" fill="url(#gl)"/>
    </svg>
  </div>
  <form id="pair" action="/auth" method="get">
    <h1>Pair GXBrain</h1>
    <p class="sub">Connect once to stay signed in on this device.</p>
    <label for="token">Pairing token or link</label>
    <input id="token" name="token" type="password" autocomplete="off"
      autocapitalize="none" spellcheck="false" placeholder="Paste token or link" required>
    <button type="submit">Connect to GXBrain</button>
    <p class="note">Safari and the Home Screen app store separate sign-ins — pair once after adding to Home Screen.</p>
  </form>
</div>
<script>
document.getElementById('pair').addEventListener('submit', function () {
  const input = document.getElementById('token');
  const raw = input.value.trim();
  let token = raw;
  try {
    const link = new URL(raw);
    token = (link.searchParams.get('token') || raw).trim();
  } catch (_) {}
  input.value = token;
});
</script>
</body>
</html>
"""


def _load_token(path: Path) -> str:
    path.parent.mkdir(parents=True, exist_ok=True)
    if not path.exists():
        token = secrets.token_hex(32)
        with NamedTemporaryFile(mode="w", encoding="ascii", dir=path.parent, delete=False) as file:
            tmp = Path(file.name)
            try:
                os.fchmod(file.fileno(), 0o600)
                file.write(token + "\n")
                file.close()
                try:
                    os.link(tmp, path)
                except FileExistsError:
                    pass
            finally:
                tmp.unlink(missing_ok=True)
    path.chmod(0o600)
    token = path.read_text(encoding="ascii").strip()
    if re.fullmatch(r"[0-9a-fA-F]{64}", token) is None:
        raise ValueError(f"Invalid 256-bit pairing token in {path}")
    return token


def _header_first(request: web.Request, header: str) -> str:
    return request.headers.get(header, "").split(",", 1)[0].strip()


def _secure(request: web.Request) -> bool:
    return request.secure or _header_first(request, "X-Forwarded-Proto").lower() == "https"


def _loopback(request: web.Request) -> bool:
    try:
        addr = ipaddress.ip_address(request.remote or "")
    except ValueError:
        return False
    return (getattr(addr, "ipv4_mapped", None) or addr).is_loopback


def same_origin_write(request: web.Request) -> bool:
    origin = request.headers.get("Origin")
    if not origin:
        return request.headers.get("Sec-Fetch-Site", "").lower() != "cross-site"
    try:
        url = urlsplit(origin)
        if (url.scheme not in {"http", "https"} or not url.hostname or url.username is not None
                or url.path or url.query or url.fragment):
            return False
    except ValueError:
        return False
    host = request.headers.get("Host", "").lower()
    if url.netloc.lower() == host:
        return True
    return _loopback(request) and url.netloc.lower() == _header_first(request, "X-Forwarded-Host").lower()


def pair_page() -> web.Response:
    return web.Response(text=PAIR_HTML, status=401, content_type="text/html",
                        headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"})


class Auth:
    def __init__(self, data_dir: Path):
        self.token = _load_token(Path(data_dir) / "auth-token.txt")

    def verify(self, token: str | None) -> bool:
        return hmac.compare_digest((token or "").encode("utf-8"), self.token.encode("ascii"))

    def bearer(self, request: web.Request) -> bool:
        scheme, _, token = request.headers.get("Authorization", "").partition(" ")
        return scheme.lower() == "bearer" and self.verify(token.strip())

    async def pair(self, request: web.Request) -> web.Response:
        if not self.verify(request.query.get("token")):
            return pair_page()
        response = web.Response(status=302, headers={
            "Location": "/", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
        })
        self._cookie(request, response, self.token, COOKIE_MAX_AGE)
        return response

    async def logout(self, request: web.Request) -> web.Response:
        response = web.json_response({"ok": True})
        self._cookie(request, response, "", 0)
        return response

    @staticmethod
    def _cookie(request: web.Request, response: web.Response, token: str, max_age: int) -> None:
        response.set_cookie(COOKIE, token, path="/", max_age=max_age, httponly=True,
                            samesite="Lax", secure=_secure(request))

    @web.middleware
    async def middleware(self, request: web.Request, handler):
        path = request.path
        if request.method in READ_METHODS and (
            path in {"/auth", "/api/health", "/version.json", "/manifest.webmanifest", "/sw.js", "/favicon.ico"}
            or path.startswith("/icons/")
        ):
            return await handler(request)
        bearer = self.bearer(request)
        is_api = path.startswith("/api/")
        if not bearer and not self.verify(request.cookies.get(COOKIE)):
            if is_api:
                return web.json_response({"error": "Authentication required"}, status=401)
            return pair_page()
        if is_api and request.method not in READ_METHODS and not bearer and not same_origin_write(request):
            return web.json_response({"error": "Cross-origin writes are disabled"}, status=403)
        return await handler(request)
