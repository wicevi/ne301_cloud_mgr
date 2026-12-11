from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import secrets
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
from .mqtt_bridge import MqttBridge, RetainOverwriteNeeded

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


def _broadcast_event(evt: dict[str, Any]) -> None:
    loop = _sse_loop
    if not loop:
        return
    for q in list(_sse_queues):
        try:
            loop.call_soon_threadsafe(q.put_nowait, evt)
        except Exception:
            pass


@asynccontextmanager
async def lifespan(app: FastAPI):
    global db, bridge, _sse_loop
    settings.ensure_dirs()
    db = Database(settings.db_path)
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
    qos: int = 1
    dispatch_mode: str = "retain"  # retain | after_image | immediate
    notes: str = ""


class DeviceUpdate(BaseModel):
    name: Optional[str] = None
    control_topic: Optional[str] = None
    report_topic: Optional[str] = None
    qos: Optional[int] = None
    dispatch_mode: Optional[str] = None
    notes: Optional[str] = None


class CommandRequest(BaseModel):
    cmd: str
    params: Optional[dict[str, Any]] = None
    dispatch_mode: Optional[str] = None
    retain: Optional[bool] = None
    request_id: Optional[str] = None
    confirm_overwrite: bool = False


class OtaRequest(BaseModel):
    firmware_id: str
    firmware_type: Optional[str] = None
    dispatch_mode: Optional[str] = None
    retain: Optional[bool] = None
    confirm_overwrite: bool = False


class ConfigPushRequest(BaseModel):
    config: dict[str, Any]
    dispatch_mode: Optional[str] = None
    retain: Optional[bool] = None
    confirm_overwrite: bool = False


class ConfigFetchRequest(BaseModel):
    dispatch_mode: Optional[str] = None
    retain: Optional[bool] = None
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
        "mqtt_connected": bridge.connected if bridge else False,
        "broker": f"{settings.mqtt_broker}:{settings.mqtt_port}",
        "mqtt_broker": settings.mqtt_broker,
        "mqtt_port": settings.mqtt_port,
        "public_base_url": settings.public_base_url,
        "offline_timeout_min": settings.offline_timeout_min,
    }


class SettingsUpdate(BaseModel):
    offline_timeout_min: Optional[int] = None


def _settings_payload() -> dict[str, Any]:
    return {
        "mqtt_broker": settings.mqtt_broker,
        "mqtt_port": settings.mqtt_port,
        "mqtt_username": settings.mqtt_username,
        "public_base_url": settings.public_base_url,
        "offline_timeout_min": settings.offline_timeout_min,
        "mqtt_connected": bridge.connected if bridge else False,
        "broker_readonly": True,
        "public_base_url_readonly": True,
    }


@app.get("/api/settings")
async def get_settings(_: Any = Depends(require_auth)):
    return _settings_payload()


@app.put("/api/settings")
async def put_settings(body: SettingsUpdate, _: Any = Depends(require_auth)):
    if body.offline_timeout_min is not None:
        if body.offline_timeout_min < 1 or body.offline_timeout_min > 1440:
            raise HTTPException(400, "offline_timeout_min must be 1..1440")
        settings.offline_timeout_min = int(body.offline_timeout_min)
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
    try:
        row = db.create_device(
            name=body.name,
            mac_suffix=body.mac_suffix,
            control_topic=body.control_topic,
            report_topic=body.report_topic,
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
    row = db.get_device(device_id)
    if not row:
        raise HTTPException(404, "device not found")
    return row


@app.patch("/api/devices/{device_id}")
async def patch_device(device_id: str, body: DeviceUpdate, _: Any = Depends(require_auth)):
    row = db.update_device(device_id, **body.model_dump(exclude_unset=True))
    if not row:
        raise HTTPException(404, "device not found")
    bridge.refresh_subscriptions()
    return row


@app.delete("/api/devices/{device_id}")
async def delete_device(device_id: str, _: Any = Depends(require_auth)):
    if not db.delete_device(device_id):
        raise HTTPException(404, "device not found")
    bridge.refresh_subscriptions()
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
            confirm_overwrite=body.confirm_overwrite,
        )
    except RetainOverwriteNeeded as exc:
        return _retain_conflict_response(exc)
    except Exception as exc:
        raise HTTPException(400, str(exc)) from exc
    return row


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
    """Ask device to export config via MQTT config_report."""
    req = body or ConfigFetchRequest()
    try:
        row = bridge.publish_command(
            device_id=device_id,
            cmd="config_report",
            params=None,
            dispatch_mode=req.dispatch_mode,
            retain=req.retain,
            confirm_overwrite=req.confirm_overwrite,
        )
    except RetainOverwriteNeeded as exc:
        return _retain_conflict_response(exc)
    except Exception as exc:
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
            confirm_overwrite=body.confirm_overwrite,
        )
    except RetainOverwriteNeeded as exc:
        return _retain_conflict_response(exc)
    except Exception as exc:
        raise HTTPException(400, str(exc)) from exc
    return {"command": row}


@app.post("/api/devices/{device_id}/ota")
async def ota_device(device_id: str, body: OtaRequest, _: Any = Depends(require_auth)):
    fw = db.get_firmware(body.firmware_id)
    if not fw:
        raise HTTPException(404, "firmware not found")
    fw_type = body.firmware_type or fw.get("firmware_type") or "app"
    url = f"{settings.public_base_url.rstrip('/')}/api/firmware/{fw['id']}/download"
    try:
        row = bridge.publish_command(
            device_id=device_id,
            cmd="ota_update",
            params={"url": url, "firmware_type": fw_type},
            dispatch_mode=body.dispatch_mode,
            retain=body.retain,
            confirm_overwrite=body.confirm_overwrite,
        )
    except RetainOverwriteNeeded as exc:
        return _retain_conflict_response(exc)
    except Exception as exc:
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
    data = await file.read()
    if not data:
        raise HTTPException(400, "empty file")
    safe_name = Path(file.filename or "firmware.bin").name
    ts = int(time.time())
    stored = f"{ts}_{safe_name}"
    dest = settings.firmware_dir / stored
    dest.write_bytes(data)
    sha = hashlib.sha256(data).hexdigest()
    row = db.add_firmware(
        {
            "filename": stored,
            "firmware_type": firmware_type or "app",
            "version": version or None,
            "size_bytes": len(data),
            "sha256": sha,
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
