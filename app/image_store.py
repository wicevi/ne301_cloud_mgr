from __future__ import annotations

import base64
import json
import logging
import re
import threading
import time
import uuid
from io import BytesIO
from pathlib import Path
from typing import Any, Optional

from PIL import Image, ImageDraw, ImageFont

log = logging.getLogger("ne301.image")


DATA_URL_RE = re.compile(r"^data:image/[^;]+;base64,", re.IGNORECASE)

# Distinct colors for class labels
BOX_COLORS = [
    "#22c55e",
    "#3b82f6",
    "#f59e0b",
    "#ef4444",
    "#a855f7",
    "#06b6d4",
    "#ec4899",
    "#84cc16",
]


def decode_image_data(image_data: str) -> bytes:
    raw = image_data.strip()
    raw = DATA_URL_RE.sub("", raw)
    return base64.b64decode(raw)


def extract_detections(ai_payload: Any) -> list[dict[str, Any]]:
    """Flatten OD detections from NE301 MQTT ai_result shape."""
    if not ai_payload or not isinstance(ai_payload, dict):
        return []

    # Outer wrapper from mqtt_service: { model_name, ai_result: { type, detections } }
    inner = ai_payload.get("ai_result")
    if isinstance(inner, dict):
        detections = inner.get("detections") or []
        if detections:
            return [d for d in detections if isinstance(d, dict)]
        # also accept segments as boxes
        segments = inner.get("segments") or []
        return [d for d in segments if isinstance(d, dict)]

    detections = ai_payload.get("detections") or []
    return [d for d in detections if isinstance(d, dict)]


def _to_pixels(
    x: float, y: float, w: float, h: float, img_w: int, img_h: int
) -> tuple[int, int, int, int]:
    """NE301 OD boxes are normalized top-left x/y + w/h in [0,1]."""
    if -0.5 <= x <= 1.5 and -0.5 <= y <= 1.5 and 0 <= w <= 1.5 and 0 <= h <= 1.5:
        x0 = int(x * img_w)
        y0 = int(y * img_h)
        x1 = int((x + w) * img_w)
        y1 = int((y + h) * img_h)
    else:
        x0, y0 = int(x), int(y)
        x1, y1 = int(x + w), int(y + h)
    x0 = max(0, min(img_w - 1, x0))
    y0 = max(0, min(img_h - 1, y0))
    x1 = max(x0, min(img_w - 1, x1))
    y1 = max(y0, min(img_h - 1, y1))
    return x0, y0, x1, y1


def draw_ai_overlay(
    image_bytes: bytes,
    ai_payload: Any,
    out_path: Path,
) -> tuple[Path, int]:
    detections = extract_detections(ai_payload)
    img = Image.open(BytesIO(image_bytes)).convert("RGB")
    draw = ImageDraw.Draw(img)
    try:
        font = ImageFont.load_default()
    except Exception:
        font = None

    count = 0
    for i, det in enumerate(detections):
        try:
            x = float(det.get("x", 0))
            y = float(det.get("y", 0))
            w = float(det.get("width", 0))
            h = float(det.get("height", 0))
        except (TypeError, ValueError):
            continue
        x0, y0, x1, y1 = _to_pixels(x, y, w, h, img.width, img.height)
        if x1 <= x0 or y1 <= y0:
            continue
        color = BOX_COLORS[i % len(BOX_COLORS)]
        draw.rectangle([x0, y0, x1, y1], outline=color, width=3)
        label = det.get("class_name") or "obj"
        conf = det.get("confidence")
        if conf is not None:
            try:
                label = f"{label} {float(conf):.2f}"
            except (TypeError, ValueError):
                pass
        tw = len(label) * 7
        th = 14
        draw.rectangle([x0, max(0, y0 - th - 2), x0 + tw + 4, y0], fill=color)
        draw.text((x0 + 2, max(0, y0 - th)), label, fill="#000000", font=font)
        count += 1

    out_path.parent.mkdir(parents=True, exist_ok=True)
    img.save(out_path, format="JPEG", quality=90)
    return out_path, count


def save_image_payload(
    images_dir: Path,
    device_id: str,
    payload: dict[str, Any],
    draw_ai: bool = True,
    raw_bytes: Optional[bytes] = None,
) -> Optional[dict[str, Any]]:
    """Persist a single-shot or assembled MQTT image payload."""
    if raw_bytes is not None:
        raw = raw_bytes
    else:
        image_data = payload.get("image_data")
        if not image_data or not isinstance(image_data, str):
            return None
        try:
            raw = decode_image_data(image_data)
        except Exception:
            return None

    if not raw:
        return None

    meta = dict(payload.get("metadata") or {})
    image_id = meta.get("image_id") or "img"
    # Device RTC capture time (not cloud receive time).
    try:
        ts = float(meta.get("timestamp") or 0)
        if ts > 1e11:
            ts = ts / 1000.0
    except (TypeError, ValueError):
        ts = 0.0

    # Probe actual pixel dimensions and format when omitted or zero in JSON
    # (e.g. NE101 values.image or minimal third-party payloads).
    width = meta.get("width")
    height = meta.get("height")
    probed_fmt = None
    try:
        if not width or not height or not meta.get("format"):
            with Image.open(BytesIO(raw)) as probe_img:
                pw, ph = probe_img.size
                if not width or int(width) <= 0:
                    width = pw
                    meta["width"] = pw
                if not height or int(height) <= 0:
                    height = ph
                    meta["height"] = ph
                if probe_img.format:
                    probed_fmt = probe_img.format.lower()
    except Exception:
        pass

    fmt = (meta.get("format") or probed_fmt or "jpeg").lower()
    fmt = re.sub(r"[^a-z0-9]", "", fmt) or "jpeg"
    meta["format"] = fmt
    meta.setdefault("size", len(raw))
    ext = "jpg" if fmt in ("jpeg", "jpg") else fmt

    # Preserve per-image device_info snapshot, chunk transfer stats, and extra telemetry
    # so historical image views keep exact battery/power/fw/signal state at capture time.
    dev_info = payload.get("device_info")
    if isinstance(dev_info, dict) and dev_info:
        meta["device_info"] = {
            k: v for k, v in dev_info.items()
            if k not in ("image", "image_data") and not (isinstance(v, str) and len(v) > 1024)
        }
    chunk_meta = payload.get("_chunked")
    if isinstance(chunk_meta, dict) and chunk_meta:
        meta["_chunked"] = chunk_meta
    extra_fields = {
        k: v for k, v in payload.items()
        if k not in ("image_data", "image", "metadata", "device_info", "ai_result", "_chunked", "encoding", "values")
        and not (isinstance(v, str) and len(v) > 512)
    }
    if extra_fields:
        meta["extra"] = extra_fields

    device_dir = images_dir / device_id
    device_dir.mkdir(parents=True, exist_ok=True)
    safe_img_id = re.sub(r"[^A-Za-z0-9._-]", "_", str(image_id)).strip("._")[:64] or "img"
    uniq = f"_{uuid.uuid4().hex[:6]}" if (not image_id or image_id == "img") else ""
    stem = f"{int(ts) if ts else int(time.time())}_{safe_img_id}{uniq}"
    path = device_dir / f"{stem}.{ext}"
    path.write_bytes(raw)

    ai = payload.get("ai_result")
    has_ai = bool(ai) and ai is not None
    detections = extract_detections(ai) if has_ai else []
    annotated_path = None
    det_count = len(detections)

    if draw_ai and detections:
        ann = device_dir / f"{stem}_ai.jpg"
        try:
            _, det_count = draw_ai_overlay(raw, ai, ann)
            annotated_path = str(ann)
        except Exception:
            annotated_path = None

    return {
        "image_id": image_id,
        "created_at": ts if ts > 0 else None,
        "trigger_type": meta.get("trigger_type"),
        "width": width,
        "height": height,
        "size_bytes": meta.get("size") or len(raw),
        "format": fmt,
        "path": str(path),
        "annotated_path": annotated_path,
        "has_ai": 1 if has_ai else 0,
        "detection_count": det_count,
        "ai_json": json.dumps(ai, ensure_ascii=False) if has_ai else None,
        "metadata_json": json.dumps(meta, ensure_ascii=False),
    }


class ChunkAssembler:
    """Assemble image_chunked_header + image_chunk messages per device.

    Handles out-of-order chunk arrival (chunks arriving before header),
    isolates pending buffers by (device_id, image_id), validates chunk indices,
    and evicts stale incomplete transfers to prevent unbounded memory growth.
    """

    def __init__(self, ttl_s: float = 120.0, max_pending: int = 32) -> None:
        self._pending: dict[tuple[str, str], dict[str, Any]] = {}
        self._ttl_s = ttl_s
        self._max_pending = max_pending
        self._lock = threading.RLock()

    def clear_device(self, device_id: str) -> None:
        with self._lock:
            stale = [k for k in self._pending if k[0] == device_id]
            for k in stale:
                self._pending.pop(k, None)

    def _evict_stale(self, now: float) -> None:
        expired = [
            k for k, v in self._pending.items() if now - v["updated_at"] > self._ttl_s
        ]
        for k in expired:
            st = self._pending.pop(k, None)
            if st:
                log.warning(
                    "evicting stale chunk transfer device=%s image_id=%s (%d/%d chunks)",
                    k[0],
                    k[1],
                    len(st["chunks"]),
                    st["total"],
                )
        while len(self._pending) >= self._max_pending:
            oldest_key = min(self._pending, key=lambda k: self._pending[k]["updated_at"])
            self._pending.pop(oldest_key, None)

    def _try_complete(
        self, key: tuple[str, str]
    ) -> Optional[tuple[dict[str, Any], bytes]]:
        state = self._pending.get(key)
        if not state or state["header"] is None or state["total"] <= 0:
            return None
        total = state["total"]
        if len(state["chunks"]) < total:
            return None
        if not all(i in state["chunks"] for i in range(total)):
            return None

        blob = b"".join(state["chunks"][i] for i in range(total))
        header = state["header"]
        del self._pending[key]

        expected_size = int(header.get("total_size") or 0)
        if expected_size > 0 and len(blob) != expected_size:
            log.warning(
                "chunked image size mismatch device=%s image_id=%s got=%d expected=%d",
                key[0],
                key[1],
                len(blob),
                expected_size,
            )

        image_id = key[1]
        meta = dict(header.get("metadata") or {})
        meta.setdefault("image_id", image_id)
        meta.setdefault("size", expected_size or len(blob))
        meta.setdefault("format", "jpeg")

        assembled_payload = {
            "metadata": meta,
            "ai_result": header.get("ai_result"),
            "encoding": "base64",
            "device_info": header.get("device_info"),
            "_chunked": {
                "total_chunks": total,
                "chunk_size": header.get("chunk_size"),
                "total_size": expected_size or len(blob),
            },
        }
        return assembled_payload, blob

    def feed(
        self, payload: dict[str, Any], device_id: str = ""
    ) -> Optional[tuple[dict[str, Any], bytes]]:
        msg_type = payload.get("type")
        if msg_type not in ("image_chunked_header", "image_chunk"):
            return None

        image_id = str(payload.get("image_id") or "").strip()
        if not image_id:
            return None

        key = (device_id, image_id)
        now = time.monotonic()

        with self._lock:
            self._evict_stale(now)

            if msg_type == "image_chunked_header":
                try:
                    total = int(payload.get("total_chunks") or 0)
                except (TypeError, ValueError):
                    total = 0
                if total <= 0 or total > 4096:
                    log.warning(
                        "invalid total_chunks=%s for device=%s image_id=%s",
                        payload.get("total_chunks"),
                        device_id,
                        image_id,
                    )
                    return None
                state = self._pending.get(key)
                if state is None:
                    state = {"header": payload, "chunks": {}, "total": total, "updated_at": now}
                    self._pending[key] = state
                else:
                    state["header"] = payload
                    state["total"] = total
                    state["updated_at"] = now
                log.info(
                    "chunk header device=%s image_id=%s total_chunks=%d chunk_size=%s total_size=%s",
                    device_id,
                    image_id,
                    total,
                    payload.get("chunk_size"),
                    payload.get("total_size"),
                )
                return self._try_complete(key)

            # image_chunk
            try:
                idx = int(payload.get("chunk_index"))
                total = int(payload.get("total_chunks") or 0)
            except (TypeError, ValueError):
                return None
            if idx < 0 or (total > 0 and idx >= total) or idx >= 4096:
                log.warning(
                    "invalid chunk_index=%d total=%d device=%s image_id=%s",
                    idx,
                    total,
                    device_id,
                    image_id,
                )
                return None
            data_b64 = payload.get("data") or ""
            try:
                raw_chunk = base64.b64decode(data_b64)
            except Exception as exc:
                log.warning(
                    "chunk base64 decode failed device=%s image_id=%s idx=%d: %s",
                    device_id,
                    image_id,
                    idx,
                    exc,
                )
                return None

            state = self._pending.get(key)
            if state is None:
                # Out-of-order chunk arrived before header; buffer it until header arrives.
                state = {"header": None, "chunks": {}, "total": total, "updated_at": now}
                self._pending[key] = state
            state["chunks"][idx] = raw_chunk
            if state["total"] <= 0 and total > 0:
                state["total"] = total
            state["updated_at"] = now
            return self._try_complete(key)
