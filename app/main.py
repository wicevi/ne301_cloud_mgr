from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import secrets
import shutil
import struct
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Optional

from fastapi import (
    Depends,
    FastAPI,
    File,
    Form,
    HTTPException,
    Query,
    Request,
    UploadFile,
)
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, StreamingResponse
from fastapi.security import HTTPBasic, HTTPBasicCredentials
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from .config import settings
from .db import Database
from .image_store import draw_ai_overlay
from .mqtt_bridge import MqttBridge, RetainOverwriteNeeded, VALID_DISPATCH_MODES

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
)
log = logging.getLogger("ne301.mgr")

db: Database
bridge: MqttBridge
_sse_queues: list[asyncio.Queue] = []
_sse_loop: Optional[asyncio.AbstractEventLoop] = None
security = HTTPBasic(auto_error=False)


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
        0x04: "ai_2",
        0x05: "ai_2",
        0x08: "wifi",
    }
    fw_type = type_map.get(fw_code)
    major, minor, patch, build_lo, build_hi = head[0xA0:0xA5]
    build = build_lo + (build_hi << 8)
    version = f"{major}.{minor}.{patch}.{build}" if (major or minor or patch or build) else None
    return fw_type, version


@asynccontextmanager
async def lifespan(app: FastAPI):
    global db, bridge, _sse_loop
    settings.ensure_dirs()
    db = Database(settings.db_path)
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
    bridge = MqttBridge(settings, db, on_event=_broadcast_event, draw_ai_default=True)
    _sse_loop = asyncio.get_running_loop()
    bridge.start()
    # wait briefly for MQTT
    for _ in range(50):
        if bridge.connected:
            break
        await asyncio.sleep(0.1)
    log.info("NE301 cloud mgr ready  public=%s", settings.public_base_url)
    yield
    bridge.stop()
    db.close()


app = FastAPI(title="NE301 Cloud Manager", version="0.1.0", lifespan=lifespan)

STATIC_DIR = Path(__file__).resolve().parent / "static"
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


def require_auth(credentials: Optional[HTTPBasicCredentials] = Depends(security)):
    if not settings.admin_user:
        return
    if credentials is None:
        raise HTTPException(
            status_code=401,
            detail="Auth required",
            headers={"WWW-Authenticate": "Basic"},
        )
    ok_user = secrets.compare_digest(credentials.username, settings.admin_user)
    ok_pass = secrets.compare_digest(credentials.password, settings.admin_password or "")
    if not (ok_user and ok_pass):
        raise HTTPException(
            status_code=401,
            detail="Invalid credentials",
            headers={"WWW-Authenticate": "Basic"},
        )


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


class CommandRequest(BaseModel):
    cmd: str
    params: Optional[dict[str, Any]] = None
    dispatch_mode: Optional[str] = None
    retain: Optional[bool] = None
    request_id: Optional[str] = None
    ttl_s: Optional[int] = None
    confirm_overwrite: bool = False


class OtaRequest(BaseModel):
    firmware_id: str
    firmware_type: Optional[str] = None
    dispatch_mode: Optional[str] = None
    retain: Optional[bool] = None
    ttl_s: Optional[int] = None
    confirm_overwrite: bool = False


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


# ==================== pages ====================


@app.get("/", response_class=HTMLResponse)
async def index(_: Any = Depends(require_auth)):
    index_path = STATIC_DIR / "index.html"
    return HTMLResponse(index_path.read_text(encoding="utf-8"))


# ==================== system ====================


@app.get("/api/health")
async def health():
    return {
        "ok": True,
        "protocol": "CT-Remote/1",
        "mqtt_connected": bridge.connected if bridge else False,
        "broker": f"{settings.mqtt_broker}:{settings.mqtt_port}",
        "mqtt_broker": settings.mqtt_broker,
        "mqtt_port": settings.mqtt_port,
        "public_base_url": settings.public_base_url,
        "offline_timeout_min": settings.offline_timeout_min,
        "presence_mode": settings.presence_mode,
        "emqx_sys_enable": settings.emqx_sys_enable,
    }


class SettingsUpdate(BaseModel):
    offline_timeout_min: Optional[int] = None
    presence_mode: Optional[str] = None
    emqx_sys_enable: Optional[bool] = None


def _settings_payload() -> dict[str, Any]:
    return {
        "mqtt_broker": settings.mqtt_broker,
        "mqtt_port": settings.mqtt_port,
        "mqtt_username": settings.mqtt_username,
        "public_base_url": settings.public_base_url,
        "offline_timeout_min": settings.offline_timeout_min,
        "presence_mode": settings.presence_mode,
        "emqx_sys_enable": settings.emqx_sys_enable,
        "mqtt_connected": bridge.connected if bridge else False,
        "broker_readonly": True,
        "public_base_url_readonly": True,
    }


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
    return _settings_payload()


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
async def list_events(limit: int = 100, _: Any = Depends(require_auth)):
    return {"items": db.list_events(limit=limit)}


# ==================== devices ====================


@app.get("/api/devices")
async def list_devices(_: Any = Depends(require_auth)):
    db.mark_offline_stale(float(settings.offline_timeout_min) * 60.0)
    return {"items": db.list_devices(), "mqtt_connected": bridge.connected}


@app.post("/api/devices")
async def create_device(body: DeviceCreate, _: Any = Depends(require_auth)):
    if body.dispatch_mode not in VALID_DISPATCH_MODES:
        raise HTTPException(400, f"invalid dispatch_mode: {body.dispatch_mode}")
    if body.qos < 0 or body.qos > 2:
        raise HTTPException(400, "qos must be 0, 1, or 2")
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
        )
    except Exception as exc:
        raise HTTPException(400, str(exc)) from exc
    bridge.refresh_subscriptions()
    db.add_event("device", f"added device {row['name']}", device_id=row["id"])
    return row


@app.get("/api/devices/{device_id}")
async def get_device(device_id: str, _: Any = Depends(require_auth)):
    db.mark_offline_stale(float(settings.offline_timeout_min) * 60.0)
    row = db.get_device(device_id)
    if not row:
        raise HTTPException(404, "device not found")
    return row


@app.patch("/api/devices/{device_id}")
async def patch_device(device_id: str, body: DeviceUpdate, _: Any = Depends(require_auth)):
    updates = body.model_dump(exclude_unset=True)
    if "dispatch_mode" in updates and updates["dispatch_mode"] is not None:
        if updates["dispatch_mode"] not in VALID_DISPATCH_MODES:
            raise HTTPException(400, f"invalid dispatch_mode: {updates['dispatch_mode']}")
    if "qos" in updates and updates["qos"] is not None:
        if updates["qos"] < 0 or updates["qos"] > 2:
            raise HTTPException(400, "qos must be 0, 1, or 2")
    try:
        row = db.update_device(device_id, **updates)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    if not row:
        raise HTTPException(404, "device not found")
    bridge.refresh_subscriptions()
    return row


@app.delete("/api/devices/{device_id}")
async def delete_device(device_id: str, _: Any = Depends(require_auth)):
    if not db.delete_device(device_id):
        raise HTTPException(404, "device not found")
    bridge.refresh_subscriptions()
    device_img_dir = settings.images_dir / device_id
    if device_img_dir.is_dir():
        shutil.rmtree(device_img_dir, ignore_errors=True)
    return {"ok": True}


# ==================== commands ====================


@app.get("/api/devices/{device_id}/commands")
async def list_commands(device_id: str, limit: int = 50, _: Any = Depends(require_auth)):
    return {"items": db.list_commands(device_id=device_id, limit=limit)}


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


@app.post("/api/devices/{device_id}/ota")
async def ota_device(device_id: str, body: OtaRequest, _: Any = Depends(require_auth)):
    fw = db.get_firmware(body.firmware_id)
    if not fw:
        raise HTTPException(404, "firmware not found")
    fw_type = body.firmware_type or fw.get("firmware_type") or "app"
    url = f"{settings.public_base_url.rstrip('/')}/api/firmware/{fw['id']}/download"
    ota_params: dict[str, Any] = {"url": url, "firmware_type": fw_type}
    if fw.get("version"):
        ota_params["version"] = fw["version"]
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


@app.get("/api/images")
async def list_images(
    device_id: Optional[str] = None,
    limit: int = 40,
    offset: int = 0,
    _: Any = Depends(require_auth),
):
    return {"items": db.list_images(device_id=device_id, limit=limit, offset=offset)}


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
    db.execute(
        "UPDATE images SET annotated_path = ?, detection_count = ?, has_ai = 1 WHERE id = ?",
        (str(out), count, image_pk),
    )
    return db.get_image(image_pk)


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
    _: Any = Depends(require_auth),
):
    safe_name = Path(file.filename or "firmware.bin").name
    ts = int(time.time())
    stored = f"{ts}_{safe_name}"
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
                fh.write(chunk)
                hasher.update(chunk)
                total_bytes += len(chunk)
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
    resolved_type = firmware_type.strip() or hdr_type or "app"

    row = db.add_firmware(
        {
            "filename": stored,
            "firmware_type": resolved_type,
            "version": resolved_ver or None,
            "size_bytes": total_bytes,
            "sha256": hasher.hexdigest(),
            "notes": notes,
        }
    )
    return row


@app.delete("/api/firmware/{fw_id}")
async def delete_firmware(fw_id: str, _: Any = Depends(require_auth)):
    row = db.get_firmware(fw_id)
    if not row:
        raise HTTPException(404, "not found")
    path = settings.firmware_dir / row["filename"]
    if path.is_file():
        path.unlink(missing_ok=True)
    db.delete_firmware(fw_id)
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
