from __future__ import annotations

import base64
import hashlib
import hmac
import json
import logging
import secrets
import threading
import time
from typing import Any, Optional

from fastapi import Request

from .config import settings

log = logging.getLogger("ne301.auth")

SESSION_COOKIE_NAME = "ne301_session"
_MAX_FAILURES = 5
_WINDOW_SECONDS = 300.0
_LOCKOUT_SECONDS = 300.0
_MAX_TRACKED_IPS = 4096
_MAX_REVOKED_JTIS = 1024


def _b64u_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _b64u_decode(text: str) -> bytes:
    pad = "=" * ((4 - len(text) % 4) % 4)
    return base64.urlsafe_b64decode(text + pad)


def effective_admin_user() -> str:
    user = (settings.admin_user or "").strip()
    if user:
        return user
    if settings.admin_password:
        return "admin"
    return ""


def auth_enabled() -> bool:
    return bool(effective_admin_user() and settings.admin_password)


def session_ttl_seconds() -> int:
    hours = int(getattr(settings, "session_ttl_hours", 168) or 168)
    hours = max(1, min(8760, hours))
    return hours * 3600


def is_https_request(request: Request) -> bool:
    if settings.cookie_secure is not None:
        return bool(settings.cookie_secure)
    pub = (settings.public_base_url or "").strip().lower()
    if pub.startswith("https://"):
        return True
    if request.url.scheme == "https":
        return True
    peer = request.client.host if request.client else ""
    if peer in ("127.0.0.1", "::1"):
        xfp = (request.headers.get("x-forwarded-proto") or "").split(",")[0].strip().lower()
        if xfp == "https":
            return True
    return False


def client_ip(request: Request) -> str:
    peer = request.client.host if request.client else "unknown"
    if peer in ("127.0.0.1", "::1"):
        xff = request.headers.get("x-forwarded-for") or ""
        first = xff.split(",")[0].strip()
        if first:
            return first
    return peer


class AuthManager:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._secret: Optional[bytes] = None
        self._failures: dict[str, list[float]] = {}
        self._locked_until: dict[str, float] = {}
        self._revoked_jtis: dict[str, float] = {}

    def init_secret(self, db: Any = None) -> None:
        with self._lock:
            env_secret = (settings.session_secret or "").strip()
            if env_secret:
                self._secret = env_secret.encode("utf-8")
                return
            if db is not None:
                saved = db.get_setting("auth_session_secret")
                if saved and len(saved) >= 32:
                    self._secret = saved.encode("utf-8")
                    return
                generated = secrets.token_hex(32)
                db.set_setting("auth_session_secret", generated)
                self._secret = generated.encode("utf-8")
                return
            if self._secret is None:
                self._secret = secrets.token_bytes(32)

    def _get_secret(self) -> bytes:
        with self._lock:
            if self._secret is None:
                env_secret = (settings.session_secret or "").strip()
                self._secret = env_secret.encode("utf-8") if env_secret else secrets.token_bytes(32)
            return self._secret

    def _password_version(self) -> str:
        secret = self._get_secret()
        material = f"pv:{effective_admin_user()}:{settings.admin_password}".encode("utf-8")
        return hmac.new(secret, material, hashlib.sha256).hexdigest()[:16]

    def verify_credentials(self, username: str, password: str) -> bool:
        if not auth_enabled():
            return True
        expected_user = effective_admin_user().encode("utf-8")
        expected_pass = (settings.admin_password or "").encode("utf-8")
        got_user = (username or "").encode("utf-8")
        got_pass = (password or "").encode("utf-8")
        ok_u = hmac.compare_digest(got_user, expected_user)
        ok_p = hmac.compare_digest(got_pass, expected_pass)
        return ok_u and ok_p

    def mint_token(self, username: str) -> tuple[str, int]:
        now = int(time.time())
        ttl = session_ttl_seconds()
        payload = {
            "u": username,
            "iat": now,
            "exp": now + ttl,
            "pv": self._password_version(),
            "jti": secrets.token_hex(12),
        }
        body = _b64u_encode(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
        sig = _b64u_encode(
            hmac.new(self._get_secret(), body.encode("ascii"), hashlib.sha256).digest()
        )
        return f"{body}.{sig}", ttl

    def verify_token(self, token: Optional[str]) -> Optional[dict[str, Any]]:
        if not token or "." not in token or not auth_enabled():
            return None
        parts = token.split(".", 1)
        if len(parts) != 2:
            return None
        body, sig = parts
        expected_sig = _b64u_encode(
            hmac.new(self._get_secret(), body.encode("ascii"), hashlib.sha256).digest()
        )
        if not hmac.compare_digest(sig, expected_sig):
            return None
        try:
            payload = json.loads(_b64u_decode(body).decode("utf-8"))
        except Exception:
            return None
        if not isinstance(payload, dict):
            return None
        now = time.time()
        exp = float(payload.get("exp") or 0)
        if exp <= now:
            return None
        user = str(payload.get("u") or "")
        if not hmac.compare_digest(user, effective_admin_user()):
            return None
        pv = str(payload.get("pv") or "")
        if not hmac.compare_digest(pv, self._password_version()):
            return None
        jti = str(payload.get("jti") or "")
        with self._lock:
            if jti and jti in self._revoked_jtis:
                return None
        return {"username": user, "jti": jti, "exp": exp}

    def revoke_token(self, token: Optional[str]) -> None:
        info = self.verify_token(token)
        if not info or not info.get("jti"):
            return
        now = time.time()
        with self._lock:
            self._revoked_jtis[info["jti"]] = float(info["exp"])
            if len(self._revoked_jtis) > _MAX_REVOKED_JTIS:
                self._revoked_jtis = {
                    k: v for k, v in self._revoked_jtis.items() if v > now
                }
                if len(self._revoked_jtis) > _MAX_REVOKED_JTIS:
                    for k in list(self._revoked_jtis.keys())[: len(self._revoked_jtis) - _MAX_REVOKED_JTIS]:
                        self._revoked_jtis.pop(k, None)

    def _prune_locked(self, now: float) -> None:
        for ip_k in [k for k, until in self._locked_until.items() if until <= now]:
            self._locked_until.pop(ip_k, None)
        cutoff = now - _WINDOW_SECONDS
        for ip_k in list(self._failures.keys()):
            kept = [ts for ts in self._failures[ip_k] if ts > cutoff]
            if kept:
                self._failures[ip_k] = kept
            else:
                self._failures.pop(ip_k, None)
        if len(self._failures) > _MAX_TRACKED_IPS:
            for ip_k in list(self._failures.keys())[: len(self._failures) - _MAX_TRACKED_IPS]:
                self._failures.pop(ip_k, None)

    def check_rate_limit(self, ip: str) -> int:
        now = time.time()
        with self._lock:
            until = self._locked_until.get(ip, 0.0)
            if until > now:
                return max(1, int(until - now + 0.999))
            if ip in self._locked_until:
                self._locked_until.pop(ip, None)
            return 0

    def record_failure(self, ip: str) -> tuple[int, int]:
        """Record a failed auth attempt. Returns (remaining_attempts, retry_after_s)."""
        now = time.time()
        cutoff = now - _WINDOW_SECONDS
        with self._lock:
            if len(self._failures) > _MAX_TRACKED_IPS // 2:
                self._prune_locked(now)
            hist = [ts for ts in self._failures.get(ip, []) if ts > cutoff]
            hist.append(now)
            self._failures[ip] = hist
            if len(hist) >= _MAX_FAILURES:
                self._locked_until[ip] = now + _LOCKOUT_SECONDS
                self._failures.pop(ip, None)
                return 0, int(_LOCKOUT_SECONDS)
            return _MAX_FAILURES - len(hist), 0

    def clear_failures(self, ip: str) -> None:
        with self._lock:
            self._failures.pop(ip, None)
            self._locked_until.pop(ip, None)

    def parse_basic_header(self, header_val: Optional[str]) -> Optional[tuple[str, str]]:
        if not header_val:
            return None
        parts = header_val.strip().split(" ", 1)
        if len(parts) != 2 or parts[0].lower() != "basic":
            return None
        try:
            decoded = base64.b64decode(parts[1].strip()).decode("utf-8")
        except Exception:
            return None
        if ":" not in decoded:
            return None
        user, pwd = decoded.split(":", 1)
        return user, pwd

    def parse_bearer_header(self, header_val: Optional[str]) -> Optional[str]:
        if not header_val:
            return None
        parts = header_val.strip().split(" ", 1)
        if len(parts) != 2 or parts[0].lower() != "bearer":
            return None
        return parts[1].strip() or None

    def authenticate_request(self, request: Request) -> tuple[Optional[dict[str, Any]], int]:
        """Try cookie, Bearer token, or Basic header.

        Returns (identity_dict_or_None, retry_after_s_if_rate_limited).
        """
        if not auth_enabled():
            return {"auth_enabled": False, "authenticated": True, "username": None, "method": "open"}, 0

        cookie_tok = request.cookies.get(SESSION_COOKIE_NAME)
        if cookie_tok:
            info = self.verify_token(cookie_tok)
            if info:
                return {
                    "auth_enabled": True,
                    "authenticated": True,
                    "username": info["username"],
                    "method": "cookie",
                    "jti": info["jti"],
                }, 0

        auth_hdr = request.headers.get("authorization")
        bearer_tok = self.parse_bearer_header(auth_hdr)
        if bearer_tok:
            info = self.verify_token(bearer_tok)
            if info:
                return {
                    "auth_enabled": True,
                    "authenticated": True,
                    "username": info["username"],
                    "method": "bearer",
                    "jti": info["jti"],
                }, 0

        basic = self.parse_basic_header(auth_hdr)
        if basic is not None:
            ip = client_ip(request)
            retry_after = self.check_rate_limit(ip)
            if retry_after > 0:
                return None, retry_after
            u, p = basic
            if self.verify_credentials(u, p):
                self.clear_failures(ip)
                return {
                    "auth_enabled": True,
                    "authenticated": True,
                    "username": effective_admin_user(),
                    "method": "basic",
                }, 0
            _, lock_s = self.record_failure(ip)
            if lock_s > 0:
                log.warning("Auth rate-limit lockout triggered via Basic for ip=%s", ip)
                return None, lock_s

        return None, 0


auth_manager = AuthManager()
