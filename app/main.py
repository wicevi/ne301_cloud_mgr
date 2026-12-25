from __future__ import annotations

import asyncio
import hashlib
import ipaddress
import json
import logging
import os
import re
import secrets
import shutil
import socket
import struct
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zipfile
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path
from typing import Any, Optional

from fastapi import (
    BackgroundTasks,
    Depends,
    FastAPI,
    File,
    Form,
    HTTPException,
    Query,
    Request,
    UploadFile,
)
from fastapi.responses import (
    FileResponse,
    HTMLResponse,
    JSONResponse,
    RedirectResponse,
    StreamingResponse,
)
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from .auth import (
    SESSION_COOKIE_NAME,
    auth_enabled,
    auth_manager,
    client_ip,
    effective_admin_user,
    is_https_request,
)
from .config import settings
from .db import Database
from .http_ota import create_http_ota_router
from .image_store import draw_ai_overlay
from .mqtt_bridge import MqttBridge, RetainOverwriteNeeded, VALID_DISPATCH_MODES
from .quick_modes import (
    QUICK_MODE_TEMPLATES,
    enrich_device_dict,
    normalize_quick_modes,
)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
)
log = logging.getLogger("ne301.mgr")

db: Database
bridge: MqttBridge
_sse_queues: list[asyncio.Queue] = []
_sse_loop: Optional[asyncio.AbstractEventLoop] = None
_export_sem = asyncio.Semaphore(2)
_MAX_EXPORT_BYTES = 512 * 1024 * 1024  # 512 MB cap per ZIP export
_MAX_FIRMWARE_BYTES = 128 * 1024 * 1024  # 128 MB cap per firmware upload
_MAX_OTA_URL_LEN = 1024
_VALID_OTA_FW_TYPES = ("app", "web", "fsbl", "wifi", "ai")


def _enqueue_sse(q: asyncio.Queue, evt: dict[str, Any]) -> None:
    if q.full():
        try:
            q.get_nowait()
        except asyncio.QueueEmpty:
            pass
    try:
        q.put_nowait(evt)
    except asyncio.QueueFull:
        pass


def _broadcast_event(evt: dict[str, Any]) -> None:
    loop = _sse_loop
    if not loop or loop.is_closed():
        return
    for q in list(_sse_queues):
        try:
            loop.call_soon_threadsafe(_enqueue_sse, q, evt)
        except Exception:
            pass


def _parse_ne301_ota_header(head: bytes) -> tuple[Optional[str], Optional[str]]:
    """Best-effort extract (firmware_type, version) from a 1024-byte NE301 OTA header."""
    if len(head) < 0xB0:
        return None, None
    magic = struct.unpack_from("<I", head, 0x00)[0]
    if magic != 0x4F544155:  # "OTAU"
        return None, None
    fw_code = head[0x0C]
    type_map = {
        0x01: "fsbl",
        0x02: "app",
        0x03: "web",
        0x04: "ai",
        0x05: "ai",
        0x08: "wifi",
    }
    fw_type = type_map.get(fw_code)
    major, minor, patch, build_lo, build_hi = head[0xA0:0xA5]
    build = build_lo + (build_hi << 8)
    version = f"{major}.{minor}.{patch}.{build}" if (major or minor or patch or build) else None
    return fw_type, version


def _validate_ota_url(raw_url: str) -> str:
    url = (raw_url or "").strip()
    if not url:
        raise HTTPException(400, "固件下载链接不能为空")
    if len(url) > _MAX_OTA_URL_LEN:
        raise HTTPException(400, f"链接长度超出上限（最大 {_MAX_OTA_URL_LEN} 字符）")
    if any(c.isspace() or ord(c) < 0x20 for c in url):
        raise HTTPException(400, "链接不能包含空格或控制字符")
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise HTTPException(400, "仅支持 http:// 或 https:// 完整下载链接")
    return url


def _check_probe_host_safe(hostname: str) -> None:
    """Reject loopback / link-local (e.g. cloud IMDS 169.254.169.254) / unspecified hosts."""
    try:
        infos = socket.getaddrinfo(hostname, None)
    except OSError as exc:
        raise ValueError(f"域名解析失败: {hostname} ({exc})") from exc
    if not infos:
        raise ValueError(f"域名无解析记录: {hostname}")
    for info in infos:
        ip_str = info[4][0]
        try:
            ip_obj = ipaddress.ip_address(ip_str)
        except ValueError:
            continue
        if (
            ip_obj.is_loopback
            or ip_obj.is_link_local
            or ip_obj.is_unspecified
            or ip_obj.is_multicast
        ):
            raise ValueError(f"禁止探测本机或链路本地地址: {hostname} ({ip_str})")


def _probe_ota_url_sync(url: str) -> dict[str, Any]:
    parsed0 = urllib.parse.urlparse(url)
    redirects: list[dict[str, Any]] = []
    try:
        _check_probe_host_safe(parsed0.hostname or "")
    except ValueError as exc:
        return {
            "ok": False,
            "reachable": False,
            "http_status": None,
            "error": str(exc),
            "redirect_count": 0,
            "redirects": [],
        }

    class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            if len(redirects) >= 5:
                raise ValueError("重定向次数过多（超过 5 次）")
            old_p = urllib.parse.urlparse(req.full_url)
            new_p = urllib.parse.urlparse(newurl)
            if new_p.scheme not in ("http", "https") or not new_p.hostname:
                raise ValueError("重定向目标 URL 非法")
            if old_p.scheme == "https" and new_p.scheme == "http":
                raise ValueError("拒绝从 HTTPS 降级重定向到 HTTP")
            _check_probe_host_safe(new_p.hostname)
            redirects.append(
                {
                    "status": int(code),
                    "host": new_p.hostname,
                    "url_len": len(newurl),
                }
            )
            return super().redirect_request(req, fp, code, msg, headers, newurl)

    opener = urllib.request.build_opener(_SafeRedirectHandler())
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": "NE301-CloudMgr-Probe/1.0",
            "Range": "bytes=0-1023",
        },
        method="GET",
    )
    try:
        with opener.open(req, timeout=15) as resp:
            head = resp.read(1024)
            http_status = int(resp.status)
            final_url = resp.geturl()
            content_type = resp.headers.get("Content-Type") or ""
            content_range = resp.headers.get("Content-Range") or ""
            content_len = resp.headers.get("Content-Length") or ""
    except urllib.error.HTTPError as exc:
        return {
            "ok": False,
            "reachable": False,
            "http_status": int(exc.code),
            "error": f"HTTP {exc.code} {exc.reason}",
            "redirect_count": len(redirects),
            "redirects": redirects,
        }
    except Exception as exc:
        return {
            "ok": False,
            "reachable": False,
            "http_status": None,
            "error": str(exc),
            "redirect_count": len(redirects),
            "redirects": redirects,
        }

    size_bytes: Optional[int] = None
    m_range = re.search(r"/(\d+)\s*$", content_range)
    if m_range:
        size_bytes = int(m_range.group(1))
    elif http_status == 200 and content_len.isdigit():
        size_bytes = int(content_len)

    det_type, det_ver = _parse_ne301_ota_header(head)
    valid_ota = bool(
        len(head) >= 4 and struct.unpack_from("<I", head, 0x00)[0] == 0x4F544155
    )
    warnings: list[str] = []
    if not valid_ota:
        warnings.append(
            "未检测到 NE301 OTAU 包头（可能指向了网页/登录页或非打包固件，请确认使用直链下载地址）"
        )
    if redirects:
        warnings.append(
            f"检测到 {len(redirects)} 次重定向（目标域名 {redirects[-1]['host']}，要求设备固件支持 HTTP 3xx 跳转）"
        )

    final_p = urllib.parse.urlparse(final_url)
    return {
        "ok": valid_ota,
        "reachable": True,
        "http_status": http_status,
        "final_host": final_p.hostname,
        "redirect_count": len(redirects),
        "redirects": redirects,
        "content_type": content_type,
        "size_bytes": size_bytes,
        "valid_ota_header": valid_ota,
        "detected_firmware_type": det_type,
        "detected_version": det_ver,
        "warnings": warnings,
    }


@asynccontextmanager
async def lifespan(app: FastAPI):
    global db, bridge, _sse_loop
    settings.ensure_dirs()
    db = Database(settings.db_path)
    auth_manager.init_secret(db)
    if settings.admin_user.strip() and not settings.admin_password:
        log.warning(
            "ADMIN_USER is set but ADMIN_PASSWORD is empty — authentication is DISABLED!"
        )
    elif auth_enabled():
        log.info("Admin authentication ENABLED (user=%s)", effective_admin_user())
    else:
        log.warning("Admin authentication DISABLED (set ADMIN_USER + ADMIN_PASSWORD for public deployments)")
    saved_timeout = db.get_setting("offline_timeout_min")
    if saved_timeout is not None:
        try:
            val = int(saved_timeout)
            if 1 <= val <= 1440:
                settings.offline_timeout_min = val
        except ValueError:
            pass
    saved_pm = db.get_setting("presence_mode")
    if saved_pm in ("auto", "birth_lwt", "emqx_sys", "passive"):
        settings.presence_mode = saved_pm
    saved_sys = db.get_setting("emqx_sys_enable")
    if saved_sys is not None:
        settings.emqx_sys_enable = saved_sys in ("1", "true", "True")
    saved_storage_mb = db.get_setting("default_device_storage_mb")
    if saved_storage_mb is not None:
        try:
            sm = int(saved_storage_mb)
            if 1 <= sm <= 102400:
                settings.default_device_storage_mb = sm
        except ValueError:
            pass
    bridge = MqttBridge(settings, db, on_event=_broadcast_event, draw_ai_default=True)
    _sse_loop = asyncio.get_running_loop()
    bridge.start()
    # wait briefly for MQTT
    for _ in range(50):
        if bridge.connected:
            break
        await asyncio.sleep(0.1)

    async def _presence_sweeper() -> None:
        while True:
            await asyncio.sleep(5.0)
            try:
                changed = await asyncio.to_thread(
                    db.mark_offline_stale, float(settings.offline_timeout_min) * 60.0
                )
                for item in changed:
                    summary = f"{item['name']} {item['presence_state']} (auto)"
                    _broadcast_event(
                        {
                            "kind": "presence",
                            "device_id": item["id"],
                            "summary": summary,
                            "payload": item,
                            "ts": time.time(),
                        }
                    )
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception("presence sweeper failed")

    sweeper_task = asyncio.create_task(_presence_sweeper())
    log.info("NE301 cloud mgr ready  public=%s", settings.public_base_url)
    yield
    sweeper_task.cancel()
    try:
        await sweeper_task
    except asyncio.CancelledError:
        pass
    bridge.stop()
    db.close()


app = FastAPI(
    title="NE301 Cloud Manager",
    version="0.1.0",
    lifespan=lifespan,
    docs_url="/docs" if settings.enable_docs else None,
    redoc_url="/redoc" if settings.enable_docs else None,
    openapi_url="/openapi.json" if settings.enable_docs else None,
)

STATIC_DIR = Path(__file__).resolve().parent / "static"


@app.middleware("http")
async def security_and_static_guard(request: Request, call_next):
    path = request.url.path
    # Never expose raw HTML pages via /static/*; / and /login are the sole entry points.
    if path in ("/static/index.html", "/static/login.html"):
        return JSONResponse({"detail": "Not Found"}, status_code=404)
    # Guard frontend app bundle when auth is enabled so scanners cannot scrape API paths.
    if path.startswith("/static/") and auth_enabled():
        ident, retry_after = auth_manager.authenticate_request(request)
        if retry_after > 0:
            return JSONResponse(
                {"detail": f"认证失败次数过多，请 {retry_after} 秒后再试"},
                status_code=429,
                headers={"Retry-After": str(retry_after)},
            )
        if ident is None:
            return JSONResponse({"detail": "请先登录管理控制台"}, status_code=401)

    response = await call_next(request)
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "DENY")
    response.headers.setdefault("Referrer-Policy", "same-origin")
    if (
        path in ("/", "/login")
        or (
            path.startswith("/api/")
            and not path.endswith("/file")
            and not path.endswith("/download")
        )
    ):
        response.headers.setdefault("Cache-Control", "no-store")
    return response


app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


def require_auth(request: Request) -> dict[str, Any]:
    ident, retry_after = auth_manager.authenticate_request(request)
    if retry_after > 0:
        raise HTTPException(
            status_code=429,
            detail=f"认证失败次数过多，请 {retry_after} 秒后再试",
            headers={"Retry-After": str(retry_after)},
        )
    if ident is None:
        raise HTTPException(status_code=401, detail="请先登录管理控制台")
    return ident


def _safe_next_url(raw: Optional[str]) -> str:
    val = (raw or "").strip()
    if not val or not val.startswith("/") or val.startswith("//") or val.startswith("/\\"):
        return "/"
    if val.startswith("/login"):
        return "/"
    return val


# ==================== models ====================


class DeviceCreate(BaseModel):
    name: str
    mac_suffix: str = Field(..., description="Last 6 hex of MAC, e.g. 281991")
    control_topic: Optional[str] = None
    report_topic: Optional[str] = None
    state_topic: Optional[str] = None
    client_id: Optional[str] = None
    connectivity: str = "unknown"  # unknown | always_online | sleep_wakeup
    qos: int = 1
    dispatch_mode: str = "auto"  # auto | immediate | retain | queue_retain | after_image
    notes: str = ""
    quick_modes: Optional[list[dict[str, Any]]] = None
    storage_limit_mb: Optional[int] = None


class DeviceUpdate(BaseModel):
    name: Optional[str] = None
    control_topic: Optional[str] = None
    report_topic: Optional[str] = None
    state_topic: Optional[str] = None
    client_id: Optional[str] = None
    connectivity: Optional[str] = None
    qos: Optional[int] = None
    dispatch_mode: Optional[str] = None
    notes: Optional[str] = None
    quick_modes: Optional[list[dict[str, Any]]] = None
    storage_limit_mb: Optional[int] = None


class CommandRequest(BaseModel):
    cmd: str
    params: Optional[dict[str, Any]] = None
    dispatch_mode: Optional[str] = None
    retain: Optional[bool] = None
    request_id: Optional[str] = None
    ttl_s: Optional[int] = None
    confirm_overwrite: bool = False


class OtaRequest(BaseModel):
    firmware_id: Optional[str] = None
    url: Optional[str] = None
    firmware_type: Optional[str] = None
    version: Optional[str] = None
    dispatch_mode: Optional[str] = None
    retain: Optional[bool] = None
    ttl_s: Optional[int] = None
    confirm_overwrite: bool = False


class OtaProbeRequest(BaseModel):
    url: str


class ConfigPushRequest(BaseModel):
    config: dict[str, Any]
    dispatch_mode: Optional[str] = None
    retain: Optional[bool] = None
    ttl_s: Optional[int] = None
    confirm_overwrite: bool = False


class ConfigFetchRequest(BaseModel):
    sections: Optional[list[str]] = None
    dispatch_mode: Optional[str] = None
    retain: Optional[bool] = None
    ttl_s: Optional[int] = None
    confirm_overwrite: bool = False


class CapsFetchRequest(BaseModel):
    dispatch_mode: Optional[str] = None
    retain: Optional[bool] = None
    ttl_s: Optional[int] = None
    confirm_overwrite: bool = False


def _retain_conflict_response(exc: RetainOverwriteNeeded) -> JSONResponse:
    pending = [
        {
            "id": r.get("id"),
            "cmd": r.get("cmd"),
            "request_id": r.get("request_id"),
            "status": r.get("status"),
            "created_at": r.get("created_at"),
        }
        for r in (exc.pending or [])
    ]
    return JSONResponse(
        status_code=409,
        content={
            "detail": "retain_overwrite_needed",
            "message": "Broker 上仍有未完结的保留指令，新指令将覆盖旧指令",
            "pending": pending,
        },
    )


# ==================== pages & auth ====================


class LoginRequest(BaseModel):
    username: str = Field(..., min_length=1, max_length=128)
    password: str = Field(..., min_length=1, max_length=256)


@app.get("/login", response_class=HTMLResponse)
async def login_page(request: Request, next: Optional[str] = None):
    if not auth_enabled():
        return RedirectResponse(url=_safe_next_url(next), status_code=302)
    ident, _ = auth_manager.authenticate_request(request)
    if ident is not None:
        return RedirectResponse(url=_safe_next_url(next), status_code=302)
    login_path = STATIC_DIR / "login.html"
    return HTMLResponse(login_path.read_text(encoding="utf-8"))


@app.get("/", response_class=HTMLResponse)
async def index(request: Request):
    if auth_enabled():
        ident, _ = auth_manager.authenticate_request(request)
        if ident is None:
            return RedirectResponse(url="/login", status_code=302)
    index_path = STATIC_DIR / "index.html"
    return HTMLResponse(index_path.read_text(encoding="utf-8"))


@app.get("/api/auth/me")
async def auth_me(request: Request):
    if not auth_enabled():
        return {"auth_enabled": False, "authenticated": True, "username": None}
    ident, _ = auth_manager.authenticate_request(request)
    if ident is None:
        return {"auth_enabled": True, "authenticated": False, "username": None}
    return {
        "auth_enabled": True,
        "authenticated": True,
        "username": ident.get("username"),
    }


@app.post("/api/auth/login")
async def auth_login(body: LoginRequest, request: Request):
    if not auth_enabled():
        return {"ok": True, "auth_enabled": False, "username": None}
    ip = client_ip(request)
    retry_after = auth_manager.check_rate_limit(ip)
    if retry_after > 0:
        raise HTTPException(
            status_code=429,
            detail=f"登录失败次数过多，请 {retry_after} 秒后再试",
            headers={"Retry-After": str(retry_after)},
        )
    if not auth_manager.verify_credentials(body.username.strip(), body.password):
        remaining, lock_s = auth_manager.record_failure(ip)
        await asyncio.sleep(0.35)
        log.warning("Failed login attempt from ip=%s user=%r", ip, body.username.strip())
        if lock_s > 0:
            raise HTTPException(
                status_code=429,
                detail=f"登录失败次数过多，已暂时锁定 {lock_s} 秒",
                headers={"Retry-After": str(lock_s)},
            )
        raise HTTPException(
            status_code=401,
            detail=f"用户名或密码错误（还可重试 {remaining} 次）",
        )
    auth_manager.clear_failures(ip)
    user = effective_admin_user()
    token, ttl = auth_manager.mint_token(user)
    resp = JSONResponse({"ok": True, "auth_enabled": True, "username": user, "expires_in": ttl})
    resp.set_cookie(
        key=SESSION_COOKIE_NAME,
        value=token,
        max_age=ttl,
        httponly=True,
        samesite="lax",
        secure=is_https_request(request),
        path="/",
    )
    log.info("Admin login succeeded ip=%s user=%s", ip, user)
    return resp


@app.post("/api/auth/logout")
async def auth_logout(request: Request):
    tok = request.cookies.get(SESSION_COOKIE_NAME)
    if tok:
        auth_manager.revoke_token(tok)
    bearer = auth_manager.parse_bearer_header(request.headers.get("authorization"))
    if bearer:
        auth_manager.revoke_token(bearer)
    resp = JSONResponse({"ok": True})
    resp.delete_cookie(key=SESSION_COOKIE_NAME, path="/")
    return resp


# ==================== system ====================


@app.get("/api/health")
async def health(request: Request):
    if auth_enabled():
        ident, _ = auth_manager.authenticate_request(request)
        if ident is None:
            return {"ok": True}
    return {
        "ok": True,
        "protocol": "CT-Remote/1",
        "mqtt_connected": bridge.connected if bridge else False,
        "broker": f"{settings.mqtt_broker}:{settings.mqtt_port}",
        "mqtt_broker": settings.mqtt_broker,
        "mqtt_port": settings.mqtt_port,
        "public_base_url": settings.public_base_url,
        "offline_timeout_min": settings.offline_timeout_min,
        "default_device_storage_mb": settings.default_device_storage_mb,
        "presence_mode": settings.presence_mode,
        "emqx_sys_enable": settings.emqx_sys_enable,
    }


class SettingsUpdate(BaseModel):
    offline_timeout_min: Optional[int] = None
    default_device_storage_mb: Optional[int] = None
    presence_mode: Optional[str] = None
    emqx_sys_enable: Optional[bool] = None


def _settings_payload() -> dict[str, Any]:
    return {
        "mqtt_broker": settings.mqtt_broker,
        "mqtt_port": settings.mqtt_port,
        "mqtt_username": settings.mqtt_username,
        "public_base_url": settings.public_base_url,
        "offline_timeout_min": settings.offline_timeout_min,
        "default_device_storage_mb": settings.default_device_storage_mb,
        "presence_mode": settings.presence_mode,
        "emqx_sys_enable": settings.emqx_sys_enable,
        "mqtt_connected": bridge.connected if bridge else False,
        "broker_readonly": True,
        "public_base_url_readonly": True,
    }


def _enrich_device(
    device_row: dict[str, Any],
    stats_map: Optional[dict[str, dict[str, int]]] = None,
    all_fw: Optional[list[dict[str, Any]]] = None,
) -> dict[str, Any]:
    out = enrich_device_dict(device_row)
    did = device_row["id"]
    if stats_map is not None:
        stats = stats_map.get(did) or {"image_count": 0, "used_bytes": 0}
    else:
        stats = db.get_device_storage_stats(did)
    eff_limit = int(
        device_row.get("storage_limit_mb")
        or settings.default_device_storage_mb
        or 100
    )
    fw_rows = all_fw if all_fw is not None else db.list_firmware()
    owned_fw = [f for f in fw_rows if f.get("device_id") == did]
    unowned_fw = [f for f in fw_rows if not f.get("device_id")]
    out["storage_used_bytes"] = stats["used_bytes"]
    out["storage_image_count"] = stats["image_count"]
    out["effective_storage_limit_mb"] = eff_limit
    out["owned_firmware_count"] = len(owned_fw)
    out["owned_firmware_bytes"] = sum(int(f.get("size_bytes") or 0) for f in owned_fw)
    out["shared_firmware_count"] = len(unowned_fw)
    out["shared_firmware_bytes"] = sum(int(f.get("size_bytes") or 0) for f in unowned_fw)
    return out


@app.get("/api/settings")
async def get_settings(_: Any = Depends(require_auth)):
    return _settings_payload()


@app.put("/api/settings")
async def put_settings(body: SettingsUpdate, _: Any = Depends(require_auth)):
    resub = False
    if body.offline_timeout_min is not None:
        if body.offline_timeout_min < 1 or body.offline_timeout_min > 1440:
            raise HTTPException(400, "offline_timeout_min must be 1..1440")
        settings.offline_timeout_min = int(body.offline_timeout_min)
        db.set_setting("offline_timeout_min", str(settings.offline_timeout_min))
    if body.default_device_storage_mb is not None:
        if body.default_device_storage_mb < 1 or body.default_device_storage_mb > 102400:
            raise HTTPException(400, "default_device_storage_mb must be 1..102400")
        settings.default_device_storage_mb = int(body.default_device_storage_mb)
        db.set_setting("default_device_storage_mb", str(settings.default_device_storage_mb))

        def _sweep_default_quotas() -> list[tuple[dict[str, Any], dict[str, int]]]:
            out_ev: list[tuple[dict[str, Any], dict[str, int]]] = []
            for dev in db.list_devices():
                if dev.get("storage_limit_mb") is None:
                    qres = db.enforce_device_storage_quota(dev["id"], settings.default_device_storage_mb)
                    if qres.get("evicted", 0) > 0:
                        out_ev.append((dev, qres))
            return out_ev

        for dev, qres in await asyncio.to_thread(_sweep_default_quotas):
            ev_sum = f"{dev['name']} 调整全局配额至 {settings.default_device_storage_mb} MB，已清理 {qres['evicted']} 张最旧抓拍"
            db.add_event("storage", ev_sum, device_id=dev["id"], payload=qres)
            _broadcast_event({"kind": "storage", "summary": ev_sum, "device_id": dev["id"], "ts": time.time()})
    if body.presence_mode is not None:
        if body.presence_mode not in ("auto", "birth_lwt", "emqx_sys", "passive"):
            raise HTTPException(400, "presence_mode must be auto|birth_lwt|emqx_sys|passive")
        settings.presence_mode = body.presence_mode
        db.set_setting("presence_mode", settings.presence_mode)
        resub = True
    if body.emqx_sys_enable is not None:
        settings.emqx_sys_enable = bool(body.emqx_sys_enable)
        db.set_setting("emqx_sys_enable", "1" if settings.emqx_sys_enable else "0")
        resub = True
    if resub and bridge:
        bridge.refresh_subscriptions()
    changed = [k for k, v in body.model_dump(exclude_unset=True).items() if v is not None]
    if changed:
        summary = f"updated settings ({', '.join(changed)})"
        db.add_event("settings", summary, device_id=None, payload=body.model_dump(exclude_unset=True))
        _broadcast_event({"kind": "settings", "summary": summary, "device_id": None, "ts": time.time()})
    return _settings_payload()


@app.get("/api/quick-mode-templates")
async def list_quick_mode_templates(_: Any = Depends(require_auth)):
    return {"templates": QUICK_MODE_TEMPLATES}


@app.get("/api/events/stream")
async def events_stream(_: Any = Depends(require_auth)):
    q: asyncio.Queue = asyncio.Queue(maxsize=200)
    _sse_queues.append(q)

    async def gen():
        try:
            yield f"data: {json.dumps({'kind': 'hello', 'summary': 'SSE connected'})}\n\n"
            while True:
                try:
                    evt = await asyncio.wait_for(q.get(), timeout=25)
                    yield f"data: {json.dumps(evt, ensure_ascii=False, default=str)}\n\n"
                except asyncio.TimeoutError:
                    yield ": ping\n\n"
        finally:
            if q in _sse_queues:
                _sse_queues.remove(q)

    return StreamingResponse(gen(), media_type="text/event-stream")


@app.get("/api/events")
async def list_events(
    device_id: Optional[str] = None,
    include_global: bool = True,
    kind: Optional[str] = None,
    q: Optional[str] = None,
    since: Optional[float] = None,
    until: Optional[float] = None,
    limit: int = 20,
    offset: int = 0,
    _: Any = Depends(require_auth),
):
    return db.query_events(
        device_id=device_id,
        include_global=include_global,
        kind=kind,
        q=q,
        since=since,
        until=until,
        limit=limit,
        offset=offset,
    )


# ==================== devices ====================


@app.get("/api/devices")
async def list_devices(_: Any = Depends(require_auth)):
    devices = db.list_devices()
    stats_map = db.get_all_devices_storage_stats()
    all_fw = db.list_firmware()
    return {
        "items": [_enrich_device(d, stats_map=stats_map, all_fw=all_fw) for d in devices],
        "mqtt_connected": bridge.connected,
    }


@app.post("/api/devices")
async def create_device(body: DeviceCreate, _: Any = Depends(require_auth)):
    if body.dispatch_mode not in VALID_DISPATCH_MODES:
        raise HTTPException(400, f"invalid dispatch_mode: {body.dispatch_mode}")
    if body.qos < 0 or body.qos > 2:
        raise HTTPException(400, "qos must be 0, 1, or 2")
    qm_json: Optional[str] = None
    if body.quick_modes is not None:
        try:
            qm_json = json.dumps(normalize_quick_modes(body.quick_modes), ensure_ascii=False)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
    try:
        row = db.create_device(
            name=body.name,
            mac_suffix=body.mac_suffix,
            control_topic=body.control_topic,
            report_topic=body.report_topic,
            state_topic=body.state_topic,
            client_id=body.client_id,
            connectivity=body.connectivity,
            qos=body.qos,
            dispatch_mode=body.dispatch_mode,
            notes=body.notes,
            quick_modes_json=qm_json,
            storage_limit_mb=body.storage_limit_mb,
        )
    except Exception as exc:
        raise HTTPException(400, str(exc)) from exc
    bridge.refresh_subscriptions()
    summary = f"added device {row['name']}"
    db.add_event("device", summary, device_id=row["id"])
    _broadcast_event({"kind": "device", "summary": summary, "device_id": row["id"], "ts": time.time()})
    return _enrich_device(row)


@app.get("/api/devices/{device_id}")
async def get_device(device_id: str, _: Any = Depends(require_auth)):
    row = db.get_device(device_id)
    if not row:
        raise HTTPException(404, "device not found")
    return _enrich_device(row)


@app.patch("/api/devices/{device_id}")
async def patch_device(device_id: str, body: DeviceUpdate, _: Any = Depends(require_auth)):
    updates = body.model_dump(exclude_unset=True)
    if "dispatch_mode" in updates and updates["dispatch_mode"] is not None:
        if updates["dispatch_mode"] not in VALID_DISPATCH_MODES:
            raise HTTPException(400, f"invalid dispatch_mode: {updates['dispatch_mode']}")
    if "qos" in updates and updates["qos"] is not None:
        if updates["qos"] < 0 or updates["qos"] > 2:
            raise HTTPException(400, "qos must be 0, 1, or 2")
    if "quick_modes" in updates:
        raw_qm = updates.pop("quick_modes")
        if raw_qm is None:
            updates["quick_modes_json"] = None
        else:
            try:
                updates["quick_modes_json"] = json.dumps(
                    normalize_quick_modes(raw_qm), ensure_ascii=False
                )
            except ValueError as exc:
                raise HTTPException(400, str(exc)) from exc
    try:
        row = db.update_device(device_id, **updates)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    if not row:
        raise HTTPException(404, "device not found")
    if "storage_limit_mb" in body.model_dump(exclude_unset=True):
        eff_limit = int(row.get("storage_limit_mb") or settings.default_device_storage_mb or 100)
        qres = await asyncio.to_thread(db.enforce_device_storage_quota, device_id, eff_limit)
        if qres.get("evicted", 0) > 0:
            ev_sum = f"{row['name']} 调整存储上限至 {eff_limit} MB，已自动清理 {qres['evicted']} 张最旧抓拍"
            db.add_event("storage", ev_sum, device_id=row["id"], payload=qres)
            _broadcast_event({"kind": "storage", "summary": ev_sum, "device_id": row["id"], "ts": time.time()})
    bridge.refresh_subscriptions()
    changed_keys = [k for k in body.model_dump(exclude_unset=True).keys()]
    if changed_keys:
        summary = f"updated device {row['name']} ({', '.join(changed_keys)})"
        db.add_event("device", summary, device_id=row["id"])
        _broadcast_event({"kind": "device", "summary": summary, "device_id": row["id"], "ts": time.time()})
    return _enrich_device(row)


@app.delete("/api/devices/{device_id}")
async def delete_device(
    device_id: str,
    delete_firmware: bool = Query(True),
    include_shared_firmware: bool = Query(False),
    _: Any = Depends(require_auth),
):
    existing = db.get_device(device_id)
    if not existing:
        raise HTTPException(404, "device not found")
    img_stats = db.get_device_storage_stats(device_id)
    other_devices_count = sum(1 for d in db.list_devices() if d["id"] != device_id)
    deleted_fw_count = 0
    skipped_fw_count = 0
    if delete_firmware:
        fw_to_remove = db.list_firmware_for_device(
            device_id,
            include_unowned=(include_shared_firmware or other_devices_count == 0),
        )
        for fw in fw_to_remove:
            if other_devices_count > 0 and db.has_active_ota_referencing_firmware(
                fw["id"], exclude_device_id=device_id
            ):
                skipped_fw_count += 1
                continue
            fw_path = settings.firmware_dir / fw["filename"]
            if fw_path.is_file():
                try:
                    fw_path.unlink(missing_ok=True)
                except OSError:
                    pass
            db.delete_firmware(fw["id"])
            deleted_fw_count += 1
    bridge.cleanup_deleted_device(existing)
    db.delete_device_events(device_id)
    if not db.delete_device(device_id):
        raise HTTPException(404, "device not found")
    bridge.refresh_subscriptions()
    device_img_dir = settings.images_dir / device_id
    if device_img_dir.is_dir():
        await asyncio.to_thread(shutil.rmtree, device_img_dir, True)
    dname = existing["name"]
    summary = (
        f"deleted device {dname} "
        f"(photos={img_stats['image_count']}, firmware={deleted_fw_count})"
    )
    db.add_event("device", summary, device_id=None)
    _broadcast_event({"kind": "device", "summary": summary, "device_id": None, "ts": time.time()})
    return {
        "ok": True,
        "deleted_images": img_stats["image_count"],
        "deleted_image_bytes": img_stats["used_bytes"],
        "deleted_firmware": deleted_fw_count,
        "skipped_firmware": skipped_fw_count,
    }


# ==================== commands ====================


@app.get("/api/devices/{device_id}/commands")
async def list_commands(
    device_id: str,
    limit: int = 20,
    offset: int = 0,
    cmd: Optional[str] = None,
    status: Optional[str] = None,
    dispatch_mode: Optional[str] = None,
    q: Optional[str] = None,
    since: Optional[float] = None,
    until: Optional[float] = None,
    _: Any = Depends(require_auth),
):
    return db.query_commands(
        device_id=device_id,
        limit=limit,
        offset=offset,
        cmd=cmd,
        status=status,
        dispatch_mode=dispatch_mode,
        q=q,
        since=since,
        until=until,
    )


@app.post("/api/devices/{device_id}/commands")
async def send_command(device_id: str, body: CommandRequest, _: Any = Depends(require_auth)):
    try:
        row = bridge.publish_command(
            device_id=device_id,
            cmd=body.cmd,
            params=body.params,
            dispatch_mode=body.dispatch_mode,
            retain=body.retain,
            request_id=body.request_id,
            ttl_s=body.ttl_s,
            confirm_overwrite=body.confirm_overwrite,
        )
    except RetainOverwriteNeeded as exc:
        return _retain_conflict_response(exc)
    except Exception as exc:
        log.warning("publish_command failed for device=%s: %s", device_id, exc)
        raise HTTPException(400, str(exc)) from exc
    return row


@app.delete("/api/devices/{device_id}/commands/{cmd_id}")
async def cancel_device_command(
    device_id: str, cmd_id: str, _: Any = Depends(require_auth)
):
    try:
        return bridge.cancel_command(device_id, cmd_id)
    except Exception as exc:
        raise HTTPException(400, str(exc)) from exc


@app.post("/api/devices/{device_id}/caps/fetch")
async def fetch_device_caps(
    device_id: str,
    body: Optional[CapsFetchRequest] = None,
    _: Any = Depends(require_auth),
):
    req = body or CapsFetchRequest()
    try:
        row = bridge.publish_command(
            device_id=device_id,
            cmd="caps_report",
            params=None,
            dispatch_mode=req.dispatch_mode,
            retain=req.retain,
            ttl_s=req.ttl_s,
            confirm_overwrite=req.confirm_overwrite,
        )
    except RetainOverwriteNeeded as exc:
        return _retain_conflict_response(exc)
    except Exception as exc:
        raise HTTPException(400, str(exc)) from exc
    return {"command": row}


@app.post("/api/devices/{device_id}/clear-retain")
async def clear_retain(device_id: str, _: Any = Depends(require_auth)):
    try:
        bridge.clear_retain(device_id)
    except Exception as exc:
        raise HTTPException(400, str(exc)) from exc
    return {"ok": True}


@app.get("/api/devices/{device_id}/config")
async def get_cached_config(device_id: str, _: Any = Depends(require_auth)):
    """Return last config_report payload cached on the server."""
    if not db.get_device(device_id):
        raise HTTPException(404, "device not found")
    return db.get_device_config(device_id)


@app.post("/api/devices/{device_id}/config/fetch")
async def fetch_device_config(
    device_id: str,
    body: Optional[ConfigFetchRequest] = None,
    _: Any = Depends(require_auth),
):
    """Ask device to export config via CT-Remote/1 config_get (or full config_report)."""
    req = body or ConfigFetchRequest()
    cmd_name = "config_get" if req.sections else "config_report"
    params = {"sections": req.sections} if req.sections else None
    try:
        row = bridge.publish_command(
            device_id=device_id,
            cmd=cmd_name,
            params=params,
            dispatch_mode=req.dispatch_mode,
            retain=req.retain,
            ttl_s=req.ttl_s,
            confirm_overwrite=req.confirm_overwrite,
        )
    except RetainOverwriteNeeded as exc:
        return _retain_conflict_response(exc)
    except Exception as exc:
        log.warning("publish_command failed for device=%s: %s", device_id, exc)
        raise HTTPException(400, str(exc)) from exc
    return {"command": row}


@app.post("/api/devices/{device_id}/config/push")
async def push_device_config(
    device_id: str, body: ConfigPushRequest, _: Any = Depends(require_auth)
):
    """Push config JSON to device via MQTT config_update."""
    if not body.config:
        raise HTTPException(400, "config object required")
    try:
        row = bridge.publish_command(
            device_id=device_id,
            cmd="config_update",
            params={"config": body.config},
            dispatch_mode=body.dispatch_mode,
            retain=body.retain,
            ttl_s=body.ttl_s,
            confirm_overwrite=body.confirm_overwrite,
        )
    except RetainOverwriteNeeded as exc:
        return _retain_conflict_response(exc)
    except Exception as exc:
        log.warning("publish_command failed for device=%s: %s", device_id, exc)
        raise HTTPException(400, str(exc)) from exc
    return {"command": row}


@app.post("/api/ota/probe-url")
async def probe_ota_url(body: OtaProbeRequest, _: Any = Depends(require_auth)):
    url = _validate_ota_url(body.url)
    return await asyncio.to_thread(_probe_ota_url_sync, url)


@app.post("/api/devices/{device_id}/ota")
async def ota_device(device_id: str, body: OtaRequest, _: Any = Depends(require_auth)):
    has_fw = bool(body.firmware_id and body.firmware_id.strip())
    has_url = bool(body.url and body.url.strip())
    if has_fw and has_url:
        raise HTTPException(400, "firmware_id 与 url 不能同时指定")
    if not has_fw and not has_url:
        raise HTTPException(400, "请提供 firmware_id 或下载链接 url")

    fw: Optional[dict[str, Any]] = None
    if has_fw:
        fw = db.get_firmware(body.firmware_id.strip())
        if not fw:
            raise HTTPException(404, "firmware not found")
        fw_type = (body.firmware_type or fw.get("firmware_type") or "app").strip().lower()
        url = f"{settings.public_base_url.rstrip('/')}/api/firmware/{fw['id']}/download"
        version = (body.version or fw.get("version") or "").strip()
    else:
        url = _validate_ota_url(body.url or "")
        fw_type = (body.firmware_type or "app").strip().lower()
        version = (body.version or "").strip()

    if fw_type in ("ai_1", "ai_2"):
        fw_type = "ai"

    if fw_type not in _VALID_OTA_FW_TYPES:
        raise HTTPException(
            400, f"不支持的 firmware_type: {fw_type}（允许: {', '.join(_VALID_OTA_FW_TYPES)}）"
        )

    ota_params: dict[str, Any] = {"url": url, "firmware_type": fw_type}
    if version:
        ota_params["version"] = version[:32]
    try:
        row = bridge.publish_command(
            device_id=device_id,
            cmd="ota_update",
            params=ota_params,
            dispatch_mode=body.dispatch_mode,
            retain=body.retain,
            ttl_s=body.ttl_s,
            confirm_overwrite=body.confirm_overwrite,
        )
    except RetainOverwriteNeeded as exc:
        return _retain_conflict_response(exc)
    except Exception as exc:
        log.warning("publish_command failed for device=%s: %s", device_id, exc)
        raise HTTPException(400, str(exc)) from exc
    return {"command": row, "download_url": url, "firmware": fw}


# ==================== images ====================


def _safe_unlink(path_str: str) -> None:
    try:
        if path_str and os.path.exists(path_str):
            os.unlink(path_str)
    except OSError:
        pass


def _build_images_zip_sync(
    dev: dict[str, Any],
    rows: list[dict[str, Any]],
    include_annotated: bool,
) -> tuple[str, int]:
    fd, tmp_zip = tempfile.mkstemp(prefix="ne301_imgs_", suffix=".zip")
    os.close(fd)
    manifest: list[dict[str, Any]] = []
    used_names: set[str] = set()
    written_bytes = 0
    try:
        with zipfile.ZipFile(tmp_zip, "w", compression=zipfile.ZIP_STORED) as zf:
            for row in rows:
                src = Path(str(row.get("path") or ""))
                try:
                    if not src.is_file():
                        continue
                    src_size = src.stat().st_size
                except OSError:
                    continue
                if written_bytes + src_size > _MAX_EXPORT_BYTES:
                    break

                raw_ts = float(row.get("created_at") or 0)
                if raw_ts > 1e11:
                    raw_ts /= 1000.0
                if raw_ts <= 0 or raw_ts > 4e9:
                    raw_ts = time.time()
                try:
                    ts_str = datetime.fromtimestamp(raw_ts).strftime("%Y%m%d_%H%M%S")
                except (OSError, ValueError, OverflowError):
                    ts_str = datetime.now().strftime("%Y%m%d_%H%M%S")

                trig = re.sub(r"[^a-zA-Z0-9_-]+", "", str(row.get("trigger_type") or "img")) or "img"
                raw_ext = (src.suffix.lstrip(".").lower() or ("png" if str(row.get("format") or "").lower() == "png" else "jpg"))
                stem = f"{ts_str}_{trig}_{row['id'][:8]}"
                name = stem
                idx = 1
                while name in used_names:
                    idx += 1
                    name = f"{stem}_{idx}"
                used_names.add(name)

                raw_arc = f"images/{name}.{raw_ext}"
                try:
                    zf.write(src, arcname=raw_arc)
                    written_bytes += src_size
                except OSError:
                    continue

                ann_arc = None
                if include_annotated and row.get("annotated_path"):
                    ap = Path(str(row["annotated_path"]))
                    try:
                        if ap.is_file():
                            ann_size = ap.stat().st_size
                            if written_bytes + ann_size <= _MAX_EXPORT_BYTES:
                                ann_ext = ap.suffix.lstrip(".").lower() or "jpg"
                                ann_arc = f"annotated/{name}_ai.{ann_ext}"
                                zf.write(ap, arcname=ann_arc)
                                written_bytes += ann_size
                    except OSError:
                        ann_arc = None

                meta_obj = None
                ai_obj = None
                try:
                    meta_obj = json.loads(row["metadata_json"]) if row.get("metadata_json") else None
                except Exception:
                    pass
                try:
                    ai_obj = json.loads(row["ai_json"]) if row.get("ai_json") else None
                except Exception:
                    pass
                manifest.append(
                    {
                        "id": row["id"],
                        "image_id": row.get("image_id"),
                        "file": raw_arc,
                        "annotated_file": ann_arc,
                        "captured_at": raw_ts,
                        "trigger_type": row.get("trigger_type"),
                        "width": row.get("width"),
                        "height": row.get("height"),
                        "size_bytes": row.get("size_bytes"),
                        "detection_count": row.get("detection_count") or 0,
                        "metadata": meta_obj,
                        "ai_result": ai_obj,
                    }
                )
            zf.writestr(
                "manifest.json",
                json.dumps(
                    {
                        "device": {
                            "id": dev["id"],
                            "name": dev["name"],
                            "mac_suffix": dev.get("mac_suffix"),
                            "model": dev.get("model"),
                        },
                        "exported_at": time.time(),
                        "count": len(manifest),
                        "truncated_by_size_cap": len(manifest) < len(rows),
                        "items": manifest,
                    },
                    ensure_ascii=False,
                    indent=2,
                ),
                compress_type=zipfile.ZIP_DEFLATED,
            )
    except Exception:
        _safe_unlink(tmp_zip)
        raise
    return tmp_zip, len(manifest)


@app.get("/api/devices/{device_id}/images/export")
async def export_device_images(
    device_id: str,
    background_tasks: BackgroundTasks,
    trigger_type: Optional[str] = None,
    has_ai: Optional[bool] = None,
    since: Optional[float] = None,
    until: Optional[float] = None,
    include_annotated: bool = Query(True),
    _: Any = Depends(require_auth),
):
    dev = db.get_device(device_id)
    if not dev:
        raise HTTPException(404, "device not found")
    rows = db.list_images_for_export(
        device_id=device_id,
        trigger_type=trigger_type,
        has_ai=has_ai,
        since=since,
        until=until,
    )
    if not rows:
        raise HTTPException(404, "no matching images to export")

    async with _export_sem:
        tmp_zip, count = await asyncio.to_thread(
            _build_images_zip_sync, dev, rows, include_annotated
        )

    if count == 0:
        _safe_unlink(tmp_zip)
        raise HTTPException(404, "no readable image files on disk")

    safe_dev = (
        re.sub(r"[^a-zA-Z0-9._-]+", "_", str(dev.get("name") or "")).strip("._")
        or str(dev.get("mac_suffix") or dev["id"][:8])
    )
    dl_name = f"{safe_dev}_images_{datetime.now().strftime('%Y%m%d_%H%M%S')}.zip"
    background_tasks.add_task(_safe_unlink, tmp_zip)
    return FileResponse(
        tmp_zip,
        filename=dl_name,
        media_type="application/zip",
    )


@app.get("/api/images")
async def list_images(
    device_id: Optional[str] = None,
    limit: int = 24,
    offset: int = 0,
    trigger_type: Optional[str] = None,
    has_ai: Optional[bool] = None,
    since: Optional[float] = None,
    until: Optional[float] = None,
    _: Any = Depends(require_auth),
):
    return db.query_images(
        device_id=device_id,
        limit=limit,
        offset=offset,
        trigger_type=trigger_type,
        has_ai=has_ai,
        since=since,
        until=until,
    )


@app.get("/api/images/{image_pk}")
async def get_image_meta(image_pk: str, _: Any = Depends(require_auth)):
    row = db.get_image(image_pk)
    if not row:
        raise HTTPException(404, "image not found")
    return row


@app.get("/api/images/{image_pk}/file")
async def get_image_file(
    image_pk: str,
    annotated: bool = Query(False),
    _: Any = Depends(require_auth),
):
    row = db.get_image(image_pk)
    if not row:
        raise HTTPException(404, "image not found")
    path = row.get("annotated_path") if annotated and row.get("annotated_path") else row["path"]
    p = Path(path)
    if not p.is_file():
        raise HTTPException(404, "file missing")
    return FileResponse(p)


@app.post("/api/images/{image_pk}/redraw")
async def redraw_image(image_pk: str, _: Any = Depends(require_auth)):
    row = db.get_image(image_pk)
    if not row:
        raise HTTPException(404, "image not found")
    if not row.get("ai_json"):
        raise HTTPException(400, "no AI result")
    src = Path(row["path"])
    if not src.is_file():
        raise HTTPException(404, "source missing")
    ai = json.loads(row["ai_json"])
    out = src.with_name(src.stem + "_ai.jpg")
    try:
        _, count = draw_ai_overlay(src.read_bytes(), ai, out)
    except Exception as exc:
        raise HTTPException(500, str(exc)) from exc
    updated = db.update_image_annotated(image_pk, str(out), count)
    dev = db.get_device(row["device_id"])
    if dev:
        eff_limit = int(dev.get("storage_limit_mb") or settings.default_device_storage_mb or 100)
        await asyncio.to_thread(
            db.enforce_device_storage_quota, dev["id"], eff_limit, image_pk
        )
    return updated


# ==================== firmware ====================


@app.get("/api/firmware")
async def list_firmware(_: Any = Depends(require_auth)):
    return {"items": db.list_firmware()}


@app.post("/api/firmware")
async def upload_firmware(
    file: UploadFile = File(...),
    firmware_type: str = Form("app"),
    version: str = Form(""),
    notes: str = Form(""),
    device_id: str = Form(""),
    _: Any = Depends(require_auth),
):
    raw_name = Path(file.filename or "firmware.bin").name
    safe_name = re.sub(r"[^a-zA-Z0-9._-]+", "_", raw_name).strip("._")[:100] or "firmware.bin"
    ts = int(time.time())
    stored = f"{ts}_{uuid.uuid4().hex[:8]}_{safe_name}"
    dest = settings.firmware_dir / stored

    hasher = hashlib.sha256()
    total_bytes = 0
    header_buf = bytearray()
    try:
        with dest.open("wb") as fh:
            while True:
                chunk = await file.read(65536)
                if not chunk:
                    break
                total_bytes += len(chunk)
                if total_bytes > _MAX_FIRMWARE_BYTES:
                    raise HTTPException(413, "firmware exceeds 128 MB limit")
                fh.write(chunk)
                hasher.update(chunk)
                if len(header_buf) < 1024:
                    need = 1024 - len(header_buf)
                    header_buf.extend(chunk[:need])
    except Exception:
        dest.unlink(missing_ok=True)
        raise

    if total_bytes == 0:
        dest.unlink(missing_ok=True)
        raise HTTPException(400, "empty file")

    hdr_type, hdr_ver = _parse_ne301_ota_header(bytes(header_buf))
    resolved_ver = version.strip() or hdr_ver
    resolved_type = (firmware_type.strip() or hdr_type or "app").lower()
    if resolved_type in ("ai_1", "ai_2"):
        resolved_type = "ai"

    row = db.add_firmware(
        {
            "device_id": device_id.strip() or None,
            "filename": stored,
            "firmware_type": resolved_type,
            "version": resolved_ver or None,
            "size_bytes": total_bytes,
            "sha256": hasher.hexdigest(),
            "notes": notes,
        }
    )
    summary = f"uploaded firmware {resolved_type} {resolved_ver or safe_name} ({total_bytes} B)"
    db.add_event("firmware", summary, device_id=None, payload={"firmware_id": row["id"]})
    _broadcast_event({"kind": "firmware", "summary": summary, "device_id": None, "ts": time.time()})
    return row


@app.delete("/api/firmware/{fw_id}")
async def delete_firmware(
    fw_id: str,
    force: bool = Query(False),
    _: Any = Depends(require_auth),
):
    row = db.get_firmware(fw_id)
    if not row:
        raise HTTPException(404, "not found")
    if not force and db.has_active_ota_referencing_firmware(fw_id):
        raise HTTPException(
            409,
            "该固件包正在被进行中/排队中的 MQTT OTA 任务或未暂停的 HTTP OTA 发布策略引用，请先取消对应指令或暂停/删除策略后再删除",
        )
    path = settings.firmware_dir / row["filename"]
    if path.is_file():
        path.unlink(missing_ok=True)
    db.delete_firmware(fw_id)
    summary = f"deleted firmware {row.get('firmware_type') or ''} {row.get('version') or row.get('filename') or fw_id}"
    db.add_event("firmware", summary, device_id=None)
    _broadcast_event({"kind": "firmware", "summary": summary, "device_id": None, "ts": time.time()})
    return {"ok": True}


@app.get("/api/firmware/{fw_id}/download")
async def download_firmware(fw_id: str):
    """Public download URL for device OTA HTTP GET (no auth)."""
    row = db.get_firmware(fw_id)
    if not row:
        raise HTTPException(404, "not found")
    path = settings.firmware_dir / row["filename"]
    if not path.is_file():
        raise HTTPException(404, "file missing")
    return FileResponse(
        path,
        filename=row["filename"],
        media_type="application/octet-stream",
    )


@app.exception_handler(Exception)
async def unhandled(request: Request, exc: Exception):
    log.exception("unhandled %s", request.url.path)
    return JSONResponse({"detail": str(exc)}, status_code=500)


app.include_router(
    create_http_ota_router(
        get_db=lambda: db,
        require_auth_dep=require_auth,
        broadcast_event=_broadcast_event,
    )
)
