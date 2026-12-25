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


VALID_DISPATCH_MODES = ("auto", "immediate", "retain", "after_image", "after_uplink", "queue_retain")


def _is_always_online_connected(device: dict[str, Any]) -> bool:
    """True when device is confirmed online and declared always_online."""
    return (
        str(device.get("presence_state") or "").lower() == "online"
        and str(device.get("connectivity") or "").lower() == "always_online"
    )


def _parse_power_mode(val: Any) -> str:
    """Normalize NE301 power_mode_config mode value (0/1 int or string) to 'low_power' | 'full_speed' | ''."""
    if val is None or isinstance(val, bool):
        return ""
    if isinstance(val, int):
        if val == 0:
            return "low_power"
        if val == 1:
            return "full_speed"
        return ""
    s = str(val).strip().lower()
    if s in ("0", "low_power", "sleep", "sleep_wakeup"):
        return "low_power"
    if s in ("1", "full_speed", "always_online"):
        return "full_speed"
    return ""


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
        self._cmd_lock = threading.RLock()
        self._connected = False
        self._subscribed_topics: dict[str, int] = {}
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
        client.reconnect_delay_set(min_delay=1, max_delay=30)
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

    def refresh_subscriptions(self, force_resubscribe: bool = False) -> None:
        with self._lock:
            client = self._client
            if not client or not self._connected:
                return
            desired: dict[str, int] = {}
            want_state = self.settings.presence_mode != "passive"
            for dev in self.db.list_devices():
                topic = (dev.get("report_topic") or "").strip()
                if topic:
                    qos = max(1, min(2, int(dev.get("qos") or 1)))
                    desired[topic] = max(desired.get(topic, 0), qos)
                if want_state:
                    st_topic = (dev.get("state_topic") or "").strip()
                    if st_topic:
                        desired[st_topic] = max(desired.get(st_topic, 0), 1)

            if self.settings.emqx_sys_enable or self.settings.presence_mode == "emqx_sys":
                desired["$SYS/brokers/+/clients/+/connected"] = 0
                desired["$SYS/brokers/+/clients/+/disconnected"] = 0

            # Unsubscribe topics no longer owned by any device
            for old_topic in list(self._subscribed_topics.keys()):
                if old_topic not in desired:
                    try:
                        client.unsubscribe(old_topic)
                        log.info("unsubscribed %s", old_topic)
                    except Exception as exc:
                        log.warning("unsubscribe %s failed: %s", old_topic, exc)
                    self._subscribed_topics.pop(old_topic, None)

            # Subscribe new, changed-QoS, or all topics after reconnect
            for topic, qos in desired.items():
                if not force_resubscribe and self._subscribed_topics.get(topic) == qos:
                    continue
                try:
                    rc, _ = client.subscribe(topic, qos=qos)
                    if rc == mqtt.MQTT_ERR_SUCCESS:
                        self._subscribed_topics[topic] = qos
                        log.info("subscribed %s (qos=%d)", topic, qos)
                    else:
                        log.warning("subscribe %s rc=%s", topic, rc)
                except Exception as exc:
                    log.warning("subscribe %s failed: %s", topic, exc)

    # ---------- mqtt callbacks ----------

    def _on_connect(self, client, userdata, flags, reason_code, properties=None):
        ok = reason_code == 0 or str(reason_code) in ("Success", "0")
        self._connected = bool(ok)
        if ok:
            log.info("MQTT connected")
            self.refresh_subscriptions(force_resubscribe=True)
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
                # Empty retained payload on state_topic means device cleared Birth/LWT (presence disabled)
                st_clear_dev = self.db.get_device_by_state_topic(topic)
                if st_clear_dev:
                    self.db.downgrade_presence_to_passive(st_clear_dev["id"])
                return
            payload = json.loads(text)
        except Exception as exc:
            log.debug("non-json on %s: %s", topic, exc)
            return

        # Optional Broker native presence (EMQX $SYS)
        if topic.startswith("$SYS/brokers/") and "/clients/" in topic:
            try:
                self._handle_emqx_sys_presence(topic, payload)
            except Exception:
                log.exception("handle emqx $SYS on %s", topic)
            return

        # CT-Remote/1 Presence (Birth / LWT / Sleeping) on per-device state_topic
        st_device = self.db.get_device_by_state_topic(topic)
        if st_device and isinstance(payload, dict) and payload.get("state") in ("online", "sleeping", "offline"):
            try:
                self._handle_presence(st_device, payload)
            except Exception:
                log.exception("handle presence for %s", st_device["id"])
            return

        device = self.db.get_device_by_topic(topic)
        if not device:
            # try parse ne301/<suffix>/... or ct/<suffix>/...
            parts = topic.split("/")
            if len(parts) >= 2 and parts[0].lower() in ("ne301", "ct"):
                device = self.db.get_device_by_suffix(parts[1])
        if not device:
            log.debug("untracked topic %s", topic)
            return

        device_id = device["id"]
        try:
            self._handle_payload(device, payload)
        except Exception:
            log.exception("handle payload for %s", device_id)

    def _handle_emqx_sys_presence(self, topic: str, payload: Any) -> None:
        parts = topic.split("/")
        action = parts[-1] if parts else ""
        if action not in ("connected", "disconnected"):
            return
        cid = ""
        if isinstance(payload, dict):
            cid = str(payload.get("clientid") or payload.get("client_id") or "")
        if not cid and len(parts) >= 2:
            cid = parts[-2]
        device = self.db.get_device_by_client_id(cid)
        if not device:
            return
        ps = "online" if action == "connected" else "offline"
        self.db.update_device_presence(
            device["id"],
            presence_state=ps,
            presence_source="emqx_sys",
            client_id=cid or None,
        )
        self._emit(
            device["id"],
            "presence",
            f"{device['name']} {ps} (EMQX $SYS)",
            {"state": ps, "source": "emqx_sys", "client_id": cid},
        )
        if ps == "online":
            fresh = self.db.get_device(device["id"])
            if fresh:
                self._on_device_online(fresh)

    def _handle_presence(self, device: dict[str, Any], payload: dict[str, Any]) -> None:
        state = str(payload.get("state") or "offline").lower()
        reason = str(payload.get("reason") or "")
        source = "lwt" if (state == "offline" and reason == "lwt") else "birth"
        conn = payload.get("connectivity")
        caps = payload.get("caps") if isinstance(payload.get("caps"), dict) else None
        if caps and conn and "connectivity" not in caps:
            caps = dict(caps, connectivity=conn)
        self.db.update_device_presence(
            device["id"],
            presence_state=state,
            presence_source=source,
            connectivity=conn,
            model=payload.get("model"),
            fw=payload.get("fw"),
            capabilities=caps,
        )
        self._emit(
            device["id"],
            "presence",
            f"{device['name']} {state} ({source}" + (f", {conn}" if conn else "") + ")",
            payload,
        )
        if state == "online":
            fresh = self.db.get_device(device["id"])
            if fresh:
                self._on_device_online(fresh)

    def _on_device_online(self, device: dict[str, Any]) -> None:
        """When an always_online device connects, flush queued commands immediately."""
        device_id = device["id"]
        with self._cmd_lock:
            expired = self.db.expire_stale_commands(device_id)
            if any(r.get("retain") for r in expired):
                self._publish_clear_retain_raw(device, wait_confirm=False)
            if not _is_always_online_connected(device):
                return
            # If there are non-retained queued auto/queue_retain commands and no open retain head, push now.
            if self.db.list_open_retain_commands(device_id):
                return
            queued = self.db.list_queued_for_modes(device_id, ("auto", "queue_retain"))
        for row in queued:
            try:
                self._publish_row(device, row, retain=False, wait_confirm=False)
            except Exception as exc:
                self.db.update_command(row["id"], status="failed", error=str(exc))

    def _handle_payload(self, device: dict[str, Any], payload: dict[str, Any]) -> None:
        device_id = device["id"]

        # Update status from device_info whenever present; otherwise still refresh last_seen
        info = payload.get("device_info")
        if isinstance(info, dict):
            self.db.update_device_status(device_id, info)
            self._emit(
                device_id,
                "status",
                f"{device['name']} status updated",
                info,
            )
        else:
            self.db.touch_device_seen(device_id)

        # Chunked image path
        msg_type = payload.get("type")
        if msg_type in ("image_chunked_header", "image_chunk"):
            assembled = self._chunks.feed(payload, device_id=device_id)
            if assembled:
                assembled_payload, raw_bytes = assembled
                self._persist_image(device, assembled_payload, raw_bytes=raw_bytes)
            return

        # Single-shot image (NE301 image_data or NE101 values.image)
        if payload.get("image_data"):
            self._persist_image(device, payload)
            return
        vals = payload.get("values")
        if isinstance(vals, dict) and vals.get("image"):
            val_snapshot = {
                k: v for k, v in vals.items()
                if k not in ("image", "image_data") and not (isinstance(v, str) and len(v) > 1024)
            }
            self.db.update_device_status(device_id, val_snapshot)
            raw_ts = payload.get("ts")
            ts_sec = int(raw_ts / 1000) if isinstance(raw_ts, (int, float)) and raw_ts > 1e11 else int(raw_ts or time.time())
            adapted = {
                "image_data": vals["image"],
                "metadata": {
                    "timestamp": ts_sec,
                    "trigger_type": vals.get("snapType") or "uplink",
                    "width": vals.get("width"),
                    "height": vals.get("height"),
                    "size": vals.get("imageSize"),
                    "quality": vals.get("quality"),
                },
                "device_info": val_snapshot,
            }
            self._persist_image(device, adapted)
            return

        # Command ACK / phase progress
        if payload.get("cmd"):
            self._handle_cmd_report(device, payload)
            return

        # Metadata-only capture report (no image_data) — still flush after_image queue
        if isinstance(payload.get("metadata"), dict):
            self._emit(device_id, "uplink", f"{device['name']} metadata report", payload)
            self._flush_after_image_queue(device)
            return

        # Generic uplink (AI telemetry etc.)
        self._emit(device_id, "uplink", f"{device['name']} uplink", payload)

    def _persist_image(
        self,
        device: dict[str, Any],
        payload: dict[str, Any],
        raw_bytes: Optional[bytes] = None,
    ) -> None:
        device_id = device["id"]
        saved = save_image_payload(
            self.settings.images_dir,
            device_id,
            payload,
            draw_ai=self.draw_ai_default,
            raw_bytes=raw_bytes,
        )
        if not saved:
            return
        saved["device_id"] = device_id
        row = self.db.add_image(saved)
        # Enforce per-device storage quota (FIFO evicts oldest archived photos)
        fresh_dev = self.db.get_device(device_id) or device
        eff_limit_mb = int(
            fresh_dev.get("storage_limit_mb")
            or self.settings.default_device_storage_mb
            or 100
        )
        quota_res = self.db.enforce_device_storage_quota(
            device_id, eff_limit_mb, protect_id=row["id"]
        )
        if quota_res.get("evicted", 0) > 0:
            freed_mb = quota_res["freed_bytes"] / (1024 * 1024)
            self._emit(
                device_id,
                "storage",
                f"{device['name']} 超出 {eff_limit_mb} MB 存储上限，已自动清理 {quota_res['evicted']} 张最旧抓拍（释放 {freed_mb:.2f} MB）",
                quota_res,
            )
        chunk_meta = payload.get("_chunked")
        chunk_note = (
            f", {chunk_meta['total_chunks']} chunks"
            if isinstance(chunk_meta, dict) and chunk_meta.get("total_chunks")
            else ""
        )
        self._emit(
            device_id,
            "image",
            f"{device['name']} image saved ({row.get('detection_count') or 0} det{chunk_note})",
            {
                "image_id": row["id"],
                "path": row["path"],
                "chunked": chunk_meta,
            },
        )
        # Flush after_image queued commands (LP listen window)
        self._flush_after_image_queue(device)

    def _handle_cmd_report(self, device: dict[str, Any], payload: dict[str, Any]) -> None:
        rid = payload.get("request_id")
        cmd_row = self.db.get_command_by_request(rid) if rid else None
        cmd_name = str(payload.get("cmd") or "")
        phase = payload.get("phase")
        success = payload.get("success")
        summary = f"{device['name']} {cmd_name}"
        if phase:
            summary += f" phase={phase}"
        if success is not None:
            summary += f" ok={bool(success)}"

        code = payload.get("code")
        terminal = False
        if cmd_row:
            if code == 410:
                status = "expired"
                terminal = True
            elif success is False or phase in ("failed",):
                status = "failed"
                terminal = True
            elif phase in ("done", "boot_confirmed", "applied"):
                status = "done"
                terminal = True
            elif cmd_name in ("reboot", "restart") and phase == "rebooting":
                status = "done"
                terminal = True
            elif phase in ("accepted", "downloading", "writing", "rebooting", "upgrading", "progress"):
                status = "progress"
            elif phase is None and success is True and cmd_name in (
                "capture",
                "sleep",
                "task_completed",
                "reboot",
                "restart",
                "caps_report",
            ):
                status = "done"
                terminal = True
            else:
                status = "acked"
            err_text = None
            if status in ("failed", "expired"):
                err_text = payload.get("message") or ("expired" if status == "expired" else "failed")
                if code and str(code) not in str(err_text):
                    err_text = f"[{code}] {err_text}"
            self.db.update_command(
                cmd_row["id"],
                status=status,
                ack_at=time.time(),
                ack_json=json.dumps(payload, ensure_ascii=False),
                error=err_text,
            )

        data = payload.get("data")
        if cmd_name in ("config_update", "config_set") and phase == "done" and success is not False:
            rr = payload.get("reboot_required")
            rebooting = payload.get("rebooting")
            deferred = payload.get("deferred_to_next_wake")
            reasons = []
            if isinstance(data, dict):
                if rr is None:
                    rr = data.get("reboot_required")
                if rebooting is None:
                    rebooting = data.get("rebooting")
                if deferred is None:
                    deferred = data.get("deferred_to_next_wake")
                if isinstance(data.get("reboot_reasons"), list):
                    reasons = [str(x) for x in data["reboot_reasons"]]
            if rebooting:
                summary += " (clearing wakeup flag & rebooting into full_speed)"
            elif deferred:
                summary += " (saved; applies on next wake)"
            elif rr:
                summary += f" (reboot required: {', '.join(reasons) or 'pending'})"
            else:
                summary += " (applied live)"

            # Sync connectivity/presence from config_set ACK so devices with active
            # presence reporting disabled (default) still reflect mode transitions cleanly.
            if cmd_row and cmd_row.get("params_json"):
                try:
                    sent_params = json.loads(cmd_row["params_json"])
                except Exception:
                    sent_params = None
                if isinstance(sent_params, dict):
                    sent_cfg = sent_params.get("config") if isinstance(sent_params.get("config"), dict) else sent_params
                    ms_p = sent_cfg.get("mqtt_service")
                    if isinstance(ms_p, dict) and "presence_enable" in ms_p and ms_p.get("presence_enable") in (False, 0):
                        self.db.downgrade_presence_to_passive(device["id"])
                    pm_p = sent_cfg.get("power_mode_config")
                    if isinstance(pm_p, dict):
                        raw_mode = pm_p.get("current_mode")
                        if raw_mode is None and rebooting:
                            raw_mode = pm_p.get("default_mode")
                        target_mode = _parse_power_mode(raw_mode)
                        fresh_dev = self.db.get_device(device["id"]) or device
                        cur_src = str(fresh_dev.get("presence_source") or "")
                        if target_mode == "low_power" and cur_src != "emqx_sys" and not (
                            cur_src == "birth"
                            and fresh_dev.get("presence_state") == "sleeping"
                            and fresh_dev.get("connectivity") == "sleep_wakeup"
                        ):
                            self.db.update_device_presence(
                                device["id"],
                                presence_state="sleeping",
                                presence_source="cmd_ack",
                                connectivity="sleep_wakeup",
                            )
                            self._emit(
                                device["id"],
                                "presence",
                                f"{device['name']} sleeping (cmd_ack, sleep_wakeup)",
                                {"state": "sleeping", "connectivity": "sleep_wakeup", "source": "cmd_ack"},
                            )
                        elif target_mode == "full_speed" and (
                            cur_src not in ("birth", "emqx_sys")
                            or fresh_dev.get("connectivity") != "always_online"
                        ):
                            next_src = cur_src if cur_src in ("birth", "emqx_sys") else "cmd_ack"
                            self.db.update_device_presence(
                                device["id"],
                                presence_state="online",
                                presence_source=next_src,
                                connectivity="always_online",
                            )
                            self._emit(
                                device["id"],
                                "presence",
                                f"{device['name']} online ({next_src}, always_online)",
                                {"state": "online", "connectivity": "always_online", "source": next_src},
                            )

        if cmd_name == "sleep" and phase in (None, "done") and success is not False:
            fresh_dev = self.db.get_device(device["id"]) or device
            if str(fresh_dev.get("presence_source") or "") != "emqx_sys":
                self.db.update_device_presence(
                    device["id"],
                    presence_state="sleeping",
                    presence_source="cmd_ack",
                    connectivity="sleep_wakeup",
                )
                self._emit(
                    device["id"],
                    "presence",
                    f"{device['name']} sleeping (sleep_ack)",
                    {"state": "sleeping", "connectivity": "sleep_wakeup", "source": "cmd_ack"},
                )

        # Persist capabilities from caps_report
        if cmd_name == "caps_report" and isinstance(data, dict) and success is not False:
            self.db.update_device_capabilities(device["id"], data)
            summary += f" ({data.get('model') or '?'} / {data.get('connectivity') or '?'})"

        # Persist full or partial device config from config_report / config_get
        cfg_obj = payload.get("config")
        if cfg_obj is None and isinstance(data, dict):
            cfg_obj = data.get("config")
        if cmd_name in ("config_report", "config_get") and isinstance(cfg_obj, dict):
            if phase in (None, "done") and success is not False:
                if payload.get("partial"):
                    existing = (self.db.get_device_config(device["id"]) or {}).get("config")
                    merged = dict(existing) if isinstance(existing, dict) else {}
                    merged.update(cfg_obj)
                    self.db.save_device_config(device["id"], merged)
                    summary += f" (partial config merged: {len(cfg_obj)} sections)"
                else:
                    self.db.save_device_config(device["id"], cfg_obj)
                    summary += " (config saved)"
                ms_cfg = cfg_obj.get("mqtt_service")
                if isinstance(ms_cfg, dict) and "presence_enable" in ms_cfg and ms_cfg.get("presence_enable") in (False, 0):
                    self.db.downgrade_presence_to_passive(device["id"])
                pm_cfg = cfg_obj.get("power_mode_config")
                if isinstance(pm_cfg, dict):
                    cm = _parse_power_mode(pm_cfg.get("current_mode"))
                    fresh_dev = self.db.get_device(device["id"]) or device
                    cur_src = str(fresh_dev.get("presence_source") or "")
                    if cm == "full_speed":
                        self.db.update_device_presence(
                            device["id"],
                            presence_state="online",
                            presence_source=cur_src if cur_src in ("birth", "emqx_sys") else "uplink",
                            connectivity="always_online",
                        )
                    elif cm == "low_power" and fresh_dev.get("connectivity") != "sleep_wakeup":
                        self.db.update_device(device["id"], {"connectivity": "sleep_wakeup"})

        self._emit(device["id"], "cmd_report", summary, payload)

        # OTA boot_confirmed / version sync (supports top-level running_version and data.version)
        running_ver = payload.get("running_version")
        if not running_ver and isinstance(data, dict):
            running_ver = data.get("running_version") or data.get("version")
        if not running_ver and phase == "boot_confirmed" and success is not False:
            if str(payload.get("firmware_type") or "app") == "app":
                running_ver = payload.get("firmware_version")
        if running_ver:
            self.db.update_device_status(
                device["id"], {"software_version": str(running_ver)}
            )

        # Promote next queued queue_retain/auto command when current head terminates
        if terminal:
            self._promote_queue_retain(device["id"], wait_confirm=False)

    def _flush_after_image_queue(self, device: dict[str, Any]) -> None:
        self.db.expire_stale_commands(device["id"])
        queued = self.db.list_queued_after_image(device["id"])
        for row in queued:
            try:
                # Called from paho's network callback thread: never block on
                # wait_for_publish() here or the network loop will deadlock.
                self._publish_row(device, row, retain=False, wait_confirm=False)
            except Exception as exc:
                self.db.update_command(row["id"], status="failed", error=str(exc))

    def _promote_queue_retain(self, device_id: str, wait_confirm: bool = False) -> Optional[dict[str, Any]]:
        """Promote next queued queue_retain/auto command onto Broker retain slot (or direct if always_online)."""
        device = self.db.get_device(device_id)
        if not device:
            return None
        with self._cmd_lock:
            expired = self.db.expire_stale_commands(device_id)
            if any(r.get("retain") for r in expired):
                self._publish_clear_retain_raw(device, wait_confirm=wait_confirm)
            if self.db.list_open_retain_commands(device_id):
                return None
            queued = self.db.list_queued_for_modes(device_id, ("queue_retain", "auto"))
            if not queued:
                return None
            head = queued[0]
            use_retain = not _is_always_online_connected(device)
            if use_retain:
                # Claim the retain slot atomically before releasing _cmd_lock.
                self.db.update_command(head["id"], retain=1)
        try:
            self._publish_row(device, head, retain=use_retain, wait_confirm=wait_confirm)
            return self.db.get_command(head["id"])
        except Exception as exc:
            self.db.update_command(head["id"], status="failed", error=str(exc))
            return None

    # ---------- publish API ----------

    def publish_command(
        self,
        device_id: str,
        cmd: str,
        params: Optional[dict[str, Any]] = None,
        dispatch_mode: Optional[str] = None,
        retain: Optional[bool] = None,
        request_id: Optional[str] = None,
        ttl_s: Optional[int] = None,
        confirm_overwrite: bool = False,
    ) -> dict[str, Any]:
        changed = self.db.mark_offline_stale(float(self.settings.offline_timeout_min) * 60.0)
        if changed and self.on_event:
            for item in changed:
                try:
                    self.on_event(
                        {
                            "ts": time.time(),
                            "device_id": item["id"],
                            "kind": "presence",
                            "summary": f"{item['name']} {item['presence_state']} (auto)",
                            "payload": item,
                        }
                    )
                except Exception:
                    log.exception("on_event presence failed")
        device = self.db.get_device(device_id)
        if not device:
            raise ValueError("device not found")

        with self._cmd_lock:
            expired = self.db.expire_stale_commands(device_id)
            if any(r.get("retain") for r in expired):
                self._publish_clear_retain_raw(device, wait_confirm=False)

        mode = (dispatch_mode or device.get("dispatch_mode") or "auto").strip()
        if mode == "after_uplink":
            mode = "after_image"
        if mode not in VALID_DISPATCH_MODES:
            raise ValueError(f"invalid dispatch_mode: {mode}")

        rid = request_id or uuid.uuid4().hex[:12]

        # Explicit retain override takes precedence only for legacy callers
        if retain is not None and dispatch_mode is None:
            mode = "retain" if retain else "immediate"

        # 1. Explicit single-slot retain mode (with 409 overwrite protection)
        if mode == "retain":
            with self._cmd_lock:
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
                        "dispatch_mode": "retain",
                        "retain": True,
                        "ttl_s": ttl_s,
                        "status": "queued",
                    }
                )
            self._publish_row(device, row, retain=True)
            return self.db.get_command(row["id"])  # type: ignore

        # 2. Explicit immediate mode (CT-Remote/1 §5.3: NEVER silently coerced!)
        if mode == "immediate":
            row = self.db.add_command(
                {
                    "device_id": device_id,
                    "request_id": rid,
                    "cmd": cmd,
                    "params_json": json.dumps(params, ensure_ascii=False) if params else None,
                    "dispatch_mode": "immediate",
                    "retain": False,
                    "ttl_s": ttl_s,
                    "status": "queued",
                }
            )
            self._publish_row(device, row, retain=False)
            return self.db.get_command(row["id"])  # type: ignore

        # 3. Explicit after_image / after_uplink queued mode
        if mode == "after_image":
            row = self.db.add_command(
                {
                    "device_id": device_id,
                    "request_id": rid,
                    "cmd": cmd,
                    "params_json": json.dumps(params, ensure_ascii=False) if params else None,
                    "dispatch_mode": "after_image",
                    "retain": False,
                    "ttl_s": ttl_s,
                    "status": "queued",
                }
            )
            self._emit(
                device_id,
                "cmd_queued",
                f"queued {cmd} until next uplink from {device['name']}",
                {"command_id": row["id"], "request_id": rid},
            )
            return row

        # 4. Auto mode: always_online+online -> direct retain=0; else queue + head-of-queue retain=1
        # 5. queue_retain (and auto fallback for sleeping/offline devices):
        #    Multi-command queue with automatic head-of-queue Broker retain=1 projection (no 409!)
        publish_now_retain: Optional[bool] = None
        with self._cmd_lock:
            has_open_retain = bool(self.db.list_open_retain_commands(device_id))
            if mode == "auto" and _is_always_online_connected(device) and not has_open_retain:
                publish_now_retain = False
            elif not has_open_retain:
                publish_now_retain = True
            row = self.db.add_command(
                {
                    "device_id": device_id,
                    "request_id": rid,
                    "cmd": cmd,
                    "params_json": json.dumps(params, ensure_ascii=False) if params else None,
                    "dispatch_mode": mode,
                    "retain": bool(publish_now_retain),
                    "ttl_s": ttl_s,
                    "status": "queued",
                }
            )
        if publish_now_retain is not None:
            self._publish_row(device, row, retain=publish_now_retain)
            return self.db.get_command(row["id"])  # type: ignore

        self._emit(
            device_id,
            "cmd_queued",
            f"queued {cmd} behind active retain head for {device['name']}",
            {"command_id": row["id"], "request_id": rid, "dispatch_mode": mode},
        )
        return row

    def cancel_command(self, device_id: str, cmd_id: str) -> dict[str, Any]:
        device = self.db.get_device(device_id)
        if not device:
            raise ValueError("device not found")
        row = self.db.get_command(cmd_id)
        if not row or row.get("device_id") != device_id:
            raise ValueError("command not found")
        was_retain_head = bool(row.get("retain")) and row.get("status") in ("sent", "progress")
        updated = self.db.cancel_command(cmd_id)
        if was_retain_head:
            self._publish_clear_retain_raw(device, wait_confirm=True)
            self._promote_queue_retain(device_id, wait_confirm=True)
        self._emit(
            device_id,
            "cmd_cancelled",
            f"cancelled {row['cmd']} ({row['request_id']})",
            {"command_id": cmd_id, "was_retain_head": was_retain_head},
        )
        return updated  # type: ignore

    def _publish_clear_retain_raw(self, device: dict[str, Any], wait_confirm: bool = True) -> None:
        with self._lock:
            client = self._client
            if not client or not self._connected:
                return
        qos = max(0, min(2, int(device.get("qos") or 1)))
        info = client.publish(device["control_topic"], b"", qos=qos, retain=True)
        on_net_thread = getattr(client, "_thread", None) is threading.current_thread()
        if wait_confirm and not on_net_thread and info.rc == mqtt.MQTT_ERR_SUCCESS:
            try:
                info.wait_for_publish(timeout=10)
            except Exception:
                pass

    def _publish_row(
        self,
        device: dict[str, Any],
        row: dict[str, Any],
        retain: bool,
        wait_confirm: bool = True,
    ) -> None:
        with self._lock:
            client = self._client
            if not client or not self._connected:
                raise RuntimeError("MQTT not connected")

        body: dict[str, Any] = {
            "ver": 1,
            "cmd": row["cmd"],
            "request_id": row["request_id"],
        }
        if retain:
            body["retained"] = True
        if row.get("ttl_s"):
            body["ttl_s"] = int(row["ttl_s"])
            body["issued_at"] = int(row.get("created_at") or time.time())
        if row.get("expires_at"):
            body["expires_at"] = int(row["expires_at"])
        if row.get("params_json"):
            body["params"] = json.loads(row["params_json"])
        raw = json.dumps(body, ensure_ascii=False, separators=(",", ":"))
        qos = max(0, min(2, int(device.get("qos") or 1)))
        info = client.publish(device["control_topic"], raw, qos=qos, retain=retain)
        if info.rc != mqtt.MQTT_ERR_SUCCESS:
            self.db.update_command(row["id"], status="failed", error=f"publish rc={info.rc}")
            raise RuntimeError(f"MQTT publish failed (rc={info.rc})")
        on_net_thread = getattr(client, "_thread", None) is threading.current_thread()
        if wait_confirm and not on_net_thread:
            try:
                info.wait_for_publish(timeout=10)
            except Exception as exc:
                self.db.update_command(row["id"], status="failed", error=f"publish timeout: {exc}")
                raise RuntimeError(f"MQTT publish did not confirm: {exc}") from exc
            if not info.is_published():
                self.db.update_command(row["id"], status="failed", error="publish not confirmed")
                raise RuntimeError("MQTT publish timed out before confirmation")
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

    def cleanup_deleted_device(self, device: dict[str, Any]) -> None:
        """Best-effort clear orphan broker retain and chunk buffers when a device is deleted."""
        self._chunks.clear_device(device["id"])
        try:
            self._publish_clear_retain_raw(device, wait_confirm=False)
        except Exception:
            log.debug("best-effort retain clear skipped for deleted device %s", device.get("id"))

    def clear_retain(self, device_id: str) -> None:
        device = self.db.get_device(device_id)
        if not device:
            raise ValueError("device not found")
        with self._lock:
            client = self._client
            if not client or not self._connected:
                raise RuntimeError("MQTT not connected")
        qos = max(0, min(2, int(device.get("qos") or 1)))
        info = client.publish(device["control_topic"], b"", qos=qos, retain=True)
        if info.rc != mqtt.MQTT_ERR_SUCCESS:
            raise RuntimeError(f"MQTT clear retain failed (rc={info.rc})")
        try:
            info.wait_for_publish(timeout=10)
        except Exception as exc:
            raise RuntimeError(f"MQTT clear retain timeout: {exc}") from exc
        superseded = self.db.supersede_open_retain_commands(
            device_id, reason="retain cleared on broker"
        )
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
