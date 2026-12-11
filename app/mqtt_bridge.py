from __future__ import annotations

import json
import logging
import threading
import time
import uuid
from typing import Any, Callable, Optional

import paho.mqtt.client as mqtt

from .config import Settings
from .db import Database
from .image_store import ChunkAssembler, save_image_payload

log = logging.getLogger("ne301.mqtt")

EventCallback = Callable[[dict[str, Any]], None]


class RetainOverwriteNeeded(Exception):
    """Raised when a new retain publish would replace an unfinished one."""

    def __init__(self, pending: list[dict[str, Any]]):
        self.pending = pending
        super().__init__("retain_overwrite_needed")


def _is_full_speed(device: dict[str, Any]) -> bool:
    """True only when device last reported full-power / full-speed supply."""
    t = str(device.get("power_supply_type") or "").lower()
    return t == "full-power" or "full" in t


class MqttBridge:
    def __init__(
        self,
        settings: Settings,
        db: Database,
        on_event: Optional[EventCallback] = None,
        draw_ai_default: bool = True,
    ) -> None:
        self.settings = settings
        self.db = db
        self.on_event = on_event
        self.draw_ai_default = draw_ai_default
        self._client: Optional[mqtt.Client] = None
        self._lock = threading.RLock()
        self._connected = False
        self._chunks = ChunkAssembler()
        self._stop = threading.Event()

    # ---------- lifecycle ----------

    def start(self) -> None:
        cid = self.settings.mqtt_client_id or f"ne301-mgr-{uuid.uuid4().hex[:8]}"
        client = mqtt.Client(
            mqtt.CallbackAPIVersion.VERSION2,
            client_id=cid,
            protocol=mqtt.MQTTv311,
        )
        if self.settings.mqtt_username:
            client.username_pw_set(
                self.settings.mqtt_username, self.settings.mqtt_password or None
            )
        client.on_connect = self._on_connect
        client.on_disconnect = self._on_disconnect
        client.on_message = self._on_message
        self._client = client
        client.connect_async(self.settings.mqtt_broker, self.settings.mqtt_port, keepalive=60)
        client.loop_start()
        log.info(
            "MQTT connecting to %s:%s",
            self.settings.mqtt_broker,
            self.settings.mqtt_port,
        )

    def stop(self) -> None:
        self._stop.set()
        if self._client:
            try:
                self._client.loop_stop()
                self._client.disconnect()
            except Exception:
                pass
            self._client = None
        self._connected = False

    def refresh_subscriptions(self) -> None:
        if not self._client or not self._connected:
            return
        for dev in self.db.list_devices():
            topic = dev["report_topic"]
            try:
                self._client.subscribe(topic, qos=max(1, int(dev.get("qos") or 1)))
                log.info("subscribed %s", topic)
            except Exception as exc:
                log.warning("subscribe %s failed: %s", topic, exc)

    # ---------- mqtt callbacks ----------

    def _on_connect(self, client, userdata, flags, reason_code, properties=None):
        ok = reason_code == 0 or str(reason_code) in ("Success", "0")
        self._connected = bool(ok)
        if ok:
            log.info("MQTT connected")
            self.refresh_subscriptions()
            self._emit(None, "mqtt", "MQTT connected", {"broker": self.settings.mqtt_broker})
        else:
            log.error("MQTT connect failed: %s", reason_code)

    def _on_disconnect(self, client, userdata, flags, reason_code, properties=None):
        self._connected = False
        log.warning("MQTT disconnected: %s", reason_code)

    def _on_message(self, client, userdata, msg):
        topic = msg.topic
        try:
            text = msg.payload.decode("utf-8", errors="replace") if msg.payload else ""
            if not text:
                return
            payload = json.loads(text)
        except Exception as exc:
            log.debug("non-json on %s: %s", topic, exc)
            return

        device = self.db.get_device_by_topic(topic)
        if not device:
            # try parse ne301/<suffix>/...
            parts = topic.split("/")
            if len(parts) >= 2 and parts[0] == "ne301":
                device = self.db.get_device_by_suffix(parts[1])
        if not device:
            log.debug("untracked topic %s", topic)
            return

        device_id = device["id"]
        try:
            self._handle_payload(device, payload)
        except Exception:
            log.exception("handle payload for %s", device_id)

    def _handle_payload(self, device: dict[str, Any], payload: dict[str, Any]) -> None:
        device_id = device["id"]

        # Update status from device_info whenever present
        info = payload.get("device_info")
        if isinstance(info, dict):
            self.db.update_device_status(device_id, info)
            self._emit(
                device_id,
                "status",
                f"{device['name']} status updated",
                info,
            )

        # Chunked image path
        msg_type = payload.get("type")
        if msg_type in ("image_chunked_header", "image_chunk"):
            assembled = self._chunks.feed(payload)
            if assembled:
                self._persist_image(device, assembled)
            return

        # Single-shot image
        if payload.get("image_data"):
            self._persist_image(device, payload)
            return

        # Command ACK / phase progress
        if payload.get("cmd"):
            self._handle_cmd_report(device, payload)
            return

        # Generic uplink (AI-only etc.) — still refresh last_seen
        if not info:
            self.db.update_device_status(device_id, {})
        self._emit(device_id, "uplink", f"{device['name']} uplink", payload)

    def _persist_image(self, device: dict[str, Any], payload: dict[str, Any]) -> None:
        device_id = device["id"]
        saved = save_image_payload(
            self.settings.images_dir,
            device_id,
            payload,
            draw_ai=self.draw_ai_default,
        )
        if not saved:
            return
        saved["device_id"] = device_id
        row = self.db.add_image(saved)
        self._emit(
            device_id,
            "image",
            f"{device['name']} image saved ({row.get('detection_count') or 0} det)",
            {"image_id": row["id"], "path": row["path"]},
        )
        # Flush after_image queued commands (LP listen window)
        self._flush_after_image_queue(device)

    def _handle_cmd_report(self, device: dict[str, Any], payload: dict[str, Any]) -> None:
        rid = payload.get("request_id")
        cmd_row = self.db.get_command_by_request(rid) if rid else None
        phase = payload.get("phase")
        success = payload.get("success")
        summary = f"{device['name']} {payload.get('cmd')}"
        if phase:
            summary += f" phase={phase}"
        if success is not None:
            summary += f" ok={bool(success)}"

        if cmd_row:
            status = "acked"
            if phase in ("failed",):
                status = "failed"
            elif phase in ("done", "boot_confirmed", "applied"):
                status = "done"
            elif phase in ("downloading", "writing", "rebooting", "upgrading"):
                status = "progress"
            self.db.update_command(
                cmd_row["id"],
                status=status,
                ack_at=time.time(),
                ack_json=json.dumps(payload, ensure_ascii=False),
                error=None if success is not False else (payload.get("message") or "failed"),
            )

        # Persist full device config from config_report
        if payload.get("cmd") == "config_report" and isinstance(payload.get("config"), dict):
            if phase in (None, "done") and success is not False:
                self.db.save_device_config(device["id"], payload["config"])
                summary += " (config saved)"

        self._emit(device["id"], "cmd_report", summary, payload)

        # OTA boot_confirmed / data.version
        data = payload.get("data")
        if isinstance(data, dict) and data.get("version"):
            self.db.update_device_status(
                device["id"], {"software_version": str(data["version"])}
            )

    def _flush_after_image_queue(self, device: dict[str, Any]) -> None:
        queued = self.db.list_queued_after_image(device["id"])
        for row in queued:
            try:
                self._publish_row(device, row, retain=False)
            except Exception as exc:
                self.db.update_command(row["id"], status="failed", error=str(exc))

    # ---------- publish API ----------

    def publish_command(
        self,
        device_id: str,
        cmd: str,
        params: Optional[dict[str, Any]] = None,
        dispatch_mode: Optional[str] = None,
        retain: Optional[bool] = None,
        request_id: Optional[str] = None,
        confirm_overwrite: bool = False,
    ) -> dict[str, Any]:
        device = self.db.get_device(device_id)
        if not device:
            raise ValueError("device not found")

        mode = dispatch_mode or device.get("dispatch_mode") or "retain"
        if mode not in ("after_image", "retain", "immediate"):
            raise ValueError(f"invalid dispatch_mode: {mode}")

        # Non-full-speed (battery / unknown): immediate is unsafe — device is
        # usually asleep; coerce to Broker retain so the next subscribe gets it.
        if mode == "immediate" and not _is_full_speed(device):
            log.info(
                "device %s not full-speed; remapping immediate → retain",
                device.get("id"),
            )
            mode = "retain"

        rid = request_id or uuid.uuid4().hex[:12]
        use_retain = bool(retain) if retain is not None else (mode == "retain")

        if use_retain:
            pending = self.db.list_open_retain_commands(device_id)
            if pending and not confirm_overwrite:
                raise RetainOverwriteNeeded(pending)
            if pending and confirm_overwrite:
                self.db.supersede_open_retain_commands(
                    device_id, reason="overwritten by newer retain command"
                )

        row = self.db.add_command(
            {
                "device_id": device_id,
                "request_id": rid,
                "cmd": cmd,
                "params_json": json.dumps(params, ensure_ascii=False) if params else None,
                "dispatch_mode": mode,
                "retain": use_retain,
                "status": "queued",
            }
        )

        if mode == "after_image" and not use_retain:
            self._emit(
                device_id,
                "cmd_queued",
                f"queued {cmd} until next image from {device['name']}",
                {"command_id": row["id"], "request_id": rid},
            )
            return row

        self._publish_row(device, row, retain=use_retain)
        return self.db.get_command(row["id"])  # type: ignore

    def _publish_row(
        self, device: dict[str, Any], row: dict[str, Any], retain: bool
    ) -> None:
        if not self._client or not self._connected:
            raise RuntimeError("MQTT not connected")

        body: dict[str, Any] = {"cmd": row["cmd"], "request_id": row["request_id"]}
        if row.get("params_json"):
            body["params"] = json.loads(row["params_json"])
        raw = json.dumps(body, ensure_ascii=False, separators=(",", ":"))
        qos = max(0, min(2, int(device.get("qos") or 1)))
        info = self._client.publish(device["control_topic"], raw, qos=qos, retain=retain)
        try:
            info.wait_for_publish(timeout=5)
        except Exception:
            pass
        self.db.update_command(
            row["id"],
            status="sent",
            sent_at=time.time(),
            retain=1 if retain else 0,
        )
        self._emit(
            device["id"],
            "cmd_sent",
            f"sent {row['cmd']} retain={int(retain)} → {device['name']}",
            {"request_id": row["request_id"], "topic": device["control_topic"]},
        )

    def clear_retain(self, device_id: str) -> None:
        device = self.db.get_device(device_id)
        if not device:
            raise ValueError("device not found")
        if not self._client or not self._connected:
            raise RuntimeError("MQTT not connected")
        superseded = self.db.supersede_open_retain_commands(
            device_id, reason="retain cleared on broker"
        )
        qos = max(0, min(2, int(device.get("qos") or 1)))
        info = self._client.publish(device["control_topic"], b"", qos=qos, retain=True)
        try:
            info.wait_for_publish(timeout=5)
        except Exception:
            pass
        self._emit(
            device_id,
            "retain_cleared",
            f"cleared retain on {device['control_topic']}"
            + (f" ({len(superseded)} pending marked superseded)" if superseded else ""),
        )

    @property
    def connected(self) -> bool:
        return self._connected

    def _emit(
        self,
        device_id: Optional[str],
        kind: str,
        summary: str,
        payload: Any = None,
    ) -> None:
        self.db.add_event(kind, summary, device_id=device_id, payload=payload)
        if self.on_event:
            try:
                self.on_event(
                    {
                        "ts": time.time(),
                        "device_id": device_id,
                        "kind": kind,
                        "summary": summary,
                        "payload": payload,
                    }
                )
            except Exception:
                log.exception("on_event failed")
