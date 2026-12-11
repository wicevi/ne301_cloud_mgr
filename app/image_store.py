from __future__ import annotations

import base64
import json
import re
from io import BytesIO
from pathlib import Path
from typing import Any, Optional

from PIL import Image, ImageDraw, ImageFont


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
    if 0 <= x <= 1.5 and 0 <= y <= 1.5 and 0 <= w <= 1.5 and 0 <= h <= 1.5:
        x0 = int(x * img_w)
        y0 = int(y * img_h)
        x1 = int((x + w) * img_w)
        y1 = int((y + h) * img_h)
    else:
        x0, y0 = int(x), int(y)
        x1, y1 = int(x + w), int(y + h)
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
) -> Optional[dict[str, Any]]:
    """Persist a single-shot MQTT image JSON (image_data present)."""
    image_data = payload.get("image_data")
    if not image_data or not isinstance(image_data, str):
        return None

    try:
        raw = decode_image_data(image_data)
    except Exception:
        return None

    meta = payload.get("metadata") or {}
    image_id = meta.get("image_id") or "img"
    # Device RTC capture time (not cloud receive time).
    try:
        ts = float(meta.get("timestamp") or 0)
    except (TypeError, ValueError):
        ts = 0.0
    fmt = (meta.get("format") or "jpeg").lower()
    ext = "jpg" if fmt in ("jpeg", "jpg") else fmt

    device_dir = images_dir / device_id
    device_dir.mkdir(parents=True, exist_ok=True)
    stem = f"{int(ts) if ts else int(__import__('time').time())}_{image_id}"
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
        "width": meta.get("width"),
        "height": meta.get("height"),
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
    """Assemble image_chunked_header + image_chunk messages."""

    def __init__(self) -> None:
        self._pending: dict[str, dict[str, Any]] = {}

    def feed(self, payload: dict[str, Any]) -> Optional[dict[str, Any]]:
        msg_type = payload.get("type")
        if msg_type == "image_chunked_header":
            image_id = payload.get("image_id") or ""
            self._pending[image_id] = {
                "header": payload,
                "chunks": {},
                "total": int(payload.get("total_chunks") or 0),
            }
            return None

        if msg_type == "image_chunk":
            image_id = payload.get("image_id") or ""
            state = self._pending.get(image_id)
            if not state:
                return None
            idx = int(payload.get("chunk_index") or 0)
            data_b64 = payload.get("data") or ""
            try:
                state["chunks"][idx] = base64.b64decode(data_b64)
            except Exception:
                return None
            if len(state["chunks"]) >= state["total"] > 0:
                parts = [state["chunks"][i] for i in range(state["total"]) if i in state["chunks"]]
                if len(parts) != state["total"]:
                    return None
                blob = b"".join(parts)
                header = state["header"]
                del self._pending[image_id]
                # Build a synthetic single-shot payload for save_image_payload
                b64 = base64.b64encode(blob).decode("ascii")
                return {
                    "metadata": header.get("metadata") or {
                        "image_id": image_id,
                        "size": header.get("total_size"),
                        "format": "jpeg",
                    },
                    "ai_result": header.get("ai_result"),
                    "image_data": b64,
                    "encoding": "base64",
                    "device_info": header.get("device_info"),
                }
        return None
