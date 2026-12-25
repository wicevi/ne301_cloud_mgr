from __future__ import annotations

import json
import re
import sqlite3
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Optional


def derive_state_topic(
    report_topic: Optional[str],
    control_topic: Optional[str],
    mac_suffix: str,
) -> str:
    """Derive per-device CT-Remote/1 state topic matching firmware convention."""
    for src in (report_topic or "", control_topic or ""):
        src = src.strip()
        if not src:
            continue
        for marker in ("/upload/", "/down/", "/up/"):
            idx = src.find(marker)
            if idx > 0:
                return f"{src[:idx]}/state"
    return f"ne301/{mac_suffix}/state"


SCHEMA = """
CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    mac_suffix TEXT NOT NULL UNIQUE,
    control_topic TEXT NOT NULL,
    report_topic TEXT NOT NULL,
    state_topic TEXT,
    client_id TEXT,
    qos INTEGER NOT NULL DEFAULT 1,
    dispatch_mode TEXT NOT NULL DEFAULT 'auto',
    notes TEXT NOT NULL DEFAULT '',
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL,
    last_seen_at REAL,
    online INTEGER NOT NULL DEFAULT 0,
    presence_state TEXT NOT NULL DEFAULT 'offline',
    presence_source TEXT,
    connectivity TEXT NOT NULL DEFAULT 'unknown',
    model TEXT,
    capabilities_json TEXT,
    quick_modes_json TEXT,
    storage_limit_mb INTEGER,
    software_version TEXT,
    hardware_version TEXT,
    battery_percent REAL,
    power_supply_type TEXT,
    communication_type TEXT,
    serial_number TEXT,
    device_name TEXT,
    mac_address TEXT,
    last_status_json TEXT,
    last_config_json TEXT,
    last_config_at REAL
);

CREATE TABLE IF NOT EXISTS images (
    id TEXT PRIMARY KEY,
    device_id TEXT NOT NULL,
    image_id TEXT,
    created_at REAL NOT NULL,
    trigger_type TEXT,
    width INTEGER,
    height INTEGER,
    size_bytes INTEGER,
    disk_bytes INTEGER NOT NULL DEFAULT 0,
    format TEXT,
    path TEXT NOT NULL,
    annotated_path TEXT,
    has_ai INTEGER NOT NULL DEFAULT 0,
    detection_count INTEGER NOT NULL DEFAULT 0,
    ai_json TEXT,
    metadata_json TEXT,
    FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS firmware (
    id TEXT PRIMARY KEY,
    device_id TEXT,
    filename TEXT NOT NULL,
    firmware_type TEXT NOT NULL DEFAULT 'app',
    version TEXT,
    size_bytes INTEGER NOT NULL,
    sha256 TEXT,
    created_at REAL NOT NULL,
    notes TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS commands (
    id TEXT PRIMARY KEY,
    device_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    cmd TEXT NOT NULL,
    params_json TEXT,
    dispatch_mode TEXT NOT NULL,
    retain INTEGER NOT NULL DEFAULT 0,
    ttl_s INTEGER,
    expires_at REAL,
    status TEXT NOT NULL DEFAULT 'queued',
    created_at REAL NOT NULL,
    sent_at REAL,
    ack_at REAL,
    ack_json TEXT,
    error TEXT,
    FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at REAL NOT NULL,
    device_id TEXT,
    kind TEXT NOT NULL,
    summary TEXT NOT NULL,
    payload_json TEXT
);

CREATE TABLE IF NOT EXISTS kv_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS http_ota_devices (
    device_id TEXT PRIMARY KEY,
    model TEXT,
    hw_rev TEXT,
    variant TEXT,
    sn TEXT,
    mac TEXT,
    channel TEXT,
    connectivity TEXT,
    power TEXT,
    battery_pct INTEGER,
    net_type TEXT,
    uptime_s INTEGER,
    time_synced INTEGER,
    components_json TEXT,
    capabilities_json TEXT,
    last_ota_json TEXT,
    last_check_at REAL,
    last_trigger TEXT,
    last_action TEXT,
    last_release_id TEXT,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS http_ota_policies (
    release_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT '*',
    hw_rev TEXT NOT NULL DEFAULT '',
    variant TEXT NOT NULL DEFAULT '',
    channel TEXT NOT NULL DEFAULT 'stable',
    target_devices_json TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    priority INTEGER NOT NULL DEFAULT 100,
    next_check_sec INTEGER NOT NULL DEFAULT 0,
    jitter_sec INTEGER NOT NULL DEFAULT 0,
    constraints_json TEXT,
    policy_json TEXT,
    packages_json TEXT,
    notes TEXT NOT NULL DEFAULT '',
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS http_ota_audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at REAL NOT NULL,
    device_ts REAL,
    req_id TEXT,
    device_id TEXT NOT NULL,
    model TEXT,
    release_id TEXT,
    pkg_index INTEGER,
    pkg_total INTEGER,
    fw_type TEXT,
    from_version TEXT,
    to_version TEXT,
    phase TEXT NOT NULL,
    percent INTEGER,
    bytes_done INTEGER,
    bytes_total INTEGER,
    success INTEGER NOT NULL DEFAULT 1,
    code INTEGER,
    message TEXT,
    raw_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_images_device ON images(device_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_commands_device ON commands(device_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_commands_pending ON commands(device_id, status);
CREATE INDEX IF NOT EXISTS idx_events_created ON events(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_device ON events(device_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_hota_logs_device ON http_ota_audit_logs(device_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_hota_logs_id ON http_ota_audit_logs(id DESC);
"""


class Database:
    def __init__(self, path: Path) -> None:
        self.path = path
        self._lock = threading.RLock()
        self._conn = sqlite3.connect(str(path), check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        self._conn.execute("PRAGMA journal_mode = WAL")
        self._conn.execute("PRAGMA synchronous = NORMAL")
        self._conn.execute("PRAGMA busy_timeout = 5000")
        self._conn.execute("PRAGMA foreign_keys = ON")
        self._conn.executescript(SCHEMA)
        self._migrate()
        self._conn.commit()

    def _migrate(self) -> None:
        """Add columns introduced after first schema."""
        cols = {
            r[1] for r in self._conn.execute("PRAGMA table_info(devices)").fetchall()
        }
        if "last_config_json" not in cols:
            self._conn.execute("ALTER TABLE devices ADD COLUMN last_config_json TEXT")
        if "last_config_at" not in cols:
            self._conn.execute("ALTER TABLE devices ADD COLUMN last_config_at REAL")
        for col_name, col_def in (
            ("state_topic", "TEXT"),
            ("client_id", "TEXT"),
            ("presence_state", "TEXT NOT NULL DEFAULT 'offline'"),
            ("presence_source", "TEXT"),
            ("connectivity", "TEXT NOT NULL DEFAULT 'unknown'"),
            ("model", "TEXT"),
            ("capabilities_json", "TEXT"),
            ("quick_modes_json", "TEXT"),
            ("storage_limit_mb", "INTEGER"),
        ):
            if col_name not in cols:
                self._conn.execute(f"ALTER TABLE devices ADD COLUMN {col_name} {col_def}")
        fw_cols = {
            r[1] for r in self._conn.execute("PRAGMA table_info(firmware)").fetchall()
        }
        if "device_id" not in fw_cols:
            self._conn.execute("ALTER TABLE firmware ADD COLUMN device_id TEXT")
        img_cols = {
            r[1] for r in self._conn.execute("PRAGMA table_info(images)").fetchall()
        }
        if "disk_bytes" not in img_cols:
            self._conn.execute("ALTER TABLE images ADD COLUMN disk_bytes INTEGER NOT NULL DEFAULT 0")
            for irow in self._conn.execute(
                "SELECT id, path, annotated_path, size_bytes FROM images"
            ).fetchall():
                dbytes = self._image_row_disk_bytes(dict(irow))
                self._conn.execute(
                    "UPDATE images SET disk_bytes = ? WHERE id = ?",
                    (dbytes, irow[0]),
                )
        # Backfill state_topic and presence_state on existing rows
        for drow in self._conn.execute(
            "SELECT id, mac_suffix, control_topic, report_topic, state_topic, online, presence_state FROM devices"
        ).fetchall():
            st_topic = drow[4]
            if not st_topic:
                st_topic = derive_state_topic(drow[3], drow[2], drow[1])
                self._conn.execute(
                    "UPDATE devices SET state_topic = ? WHERE id = ?", (st_topic, drow[0])
                )
            if not drow[6]:
                ps = "online" if drow[5] else "offline"
                self._conn.execute(
                    "UPDATE devices SET presence_state = ? WHERE id = ?", (ps, drow[0])
                )
        cmd_cols = {
            r[1] for r in self._conn.execute("PRAGMA table_info(commands)").fetchall()
        }
        if "ttl_s" not in cmd_cols:
            self._conn.execute("ALTER TABLE commands ADD COLUMN ttl_s INTEGER")
        if "expires_at" not in cmd_cols:
            self._conn.execute("ALTER TABLE commands ADD COLUMN expires_at REAL")
        # Drop older duplicate rows before creating the unique image_id index.
        self._conn.execute(
            """
            DELETE FROM images
            WHERE image_id IS NOT NULL AND image_id != '' AND image_id != 'img'
              AND rowid NOT IN (
                SELECT MAX(rowid) FROM images
                WHERE image_id IS NOT NULL AND image_id != '' AND image_id != 'img'
                GROUP BY device_id, image_id
              )
            """
        )
        self._conn.execute(
            """
            CREATE UNIQUE INDEX IF NOT EXISTS idx_images_device_image_id
                ON images(device_id, image_id)
                WHERE image_id IS NOT NULL AND image_id != '' AND image_id != 'img'
            """
        )
        # Backfill created_at from metadata.timestamp (device capture time).
        for row in self._conn.execute(
            "SELECT id, created_at, metadata_json FROM images WHERE metadata_json IS NOT NULL"
        ).fetchall():
            try:
                meta = json.loads(row[2] or "{}")
                ts = float(meta.get("timestamp") or 0)
            except Exception:
                continue
            if ts <= 0:
                continue
            old = float(row[1] or 0)
            # Rewrite when missing or clearly server-receive skewed (>2s).
            if old <= 0 or abs(old - ts) > 2.0:
                self._conn.execute(
                    "UPDATE images SET created_at = ? WHERE id = ?",
                    (ts, row[0]),
                )

    def close(self) -> None:
        with self._lock:
            self._conn.close()

    def _now(self) -> float:
        return time.time()

    def execute(self, sql: str, args: tuple = ()) -> sqlite3.Cursor:
        with self._lock:
            cur = self._conn.execute(sql, args)
            self._conn.commit()
            return cur

    def fetchone(self, sql: str, args: tuple = ()) -> Optional[dict[str, Any]]:
        with self._lock:
            row = self._conn.execute(sql, args).fetchone()
            return dict(row) if row else None

    def fetchall(self, sql: str, args: tuple = ()) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(sql, args).fetchall()
            return [dict(r) for r in rows]

    # ---------- devices ----------

    def list_devices(self) -> list[dict[str, Any]]:
        return self.fetchall("SELECT * FROM devices ORDER BY updated_at DESC")

    def get_device(self, device_id: str) -> Optional[dict[str, Any]]:
        return self.fetchone("SELECT * FROM devices WHERE id = ?", (device_id,))

    def get_device_by_topic(self, topic: str) -> Optional[dict[str, Any]]:
        return self.fetchone(
            "SELECT * FROM devices WHERE report_topic = ? OR control_topic = ? OR state_topic = ?",
            (topic, topic, topic),
        )

    def get_device_by_state_topic(self, topic: str) -> Optional[dict[str, Any]]:
        return self.fetchone(
            "SELECT * FROM devices WHERE state_topic = ?", (topic,)
        )

    def get_device_by_client_id(self, client_id: str) -> Optional[dict[str, Any]]:
        cid = (client_id or "").strip()
        if not cid:
            return None
        row = self.fetchone(
            "SELECT * FROM devices WHERE lower(client_id) = lower(?)", (cid,)
        )
        if row:
            return row
        # Fallback: match trailing 6 hex digits of client_id (e.g. NE301-278C51)
        m = re.search(r"([0-9a-f]{6})$", cid.lower())
        if m:
            return self.get_device_by_suffix(m.group(1))
        return None

    def get_device_by_suffix(self, suffix: str) -> Optional[dict[str, Any]]:
        return self.fetchone(
            "SELECT * FROM devices WHERE lower(mac_suffix) = lower(?)", (suffix.strip(),)
        )

    def create_device(
        self,
        name: str,
        mac_suffix: str,
        control_topic: Optional[str] = None,
        report_topic: Optional[str] = None,
        state_topic: Optional[str] = None,
        client_id: Optional[str] = None,
        connectivity: str = "unknown",
        qos: int = 1,
        dispatch_mode: str = "auto",
        notes: str = "",
        quick_modes_json: Optional[str] = None,
        storage_limit_mb: Optional[int] = None,
    ) -> dict[str, Any]:
        hex_chars = "".join(c for c in mac_suffix.lower().strip() if c in "0123456789abcdef")
        if len(hex_chars) < 6:
            raise ValueError("mac_suffix must contain at least 6 hex chars")
        suffix = hex_chars[-6:]
        control = (control_topic or "").strip() or f"ne301/{suffix}/down/control"
        report = (report_topic or "").strip() or f"ne301/{suffix}/upload/report"
        state = (state_topic or "").strip() or derive_state_topic(report, control, suffix)
        for tname, tval in (("control_topic", control), ("report_topic", report), ("state_topic", state)):
            if "#" in tval or "+" in tval or len(tval) >= 128:
                raise ValueError(f"invalid {tname}: wildcards forbidden and length must be < 128")
        cid = (client_id or "").strip() or None
        conn = connectivity if connectivity in ("always_online", "sleep_wakeup", "unknown") else "unknown"
        qos_clamped = max(0, min(2, int(qos)))
        if storage_limit_mb is not None:
            sl_val = int(storage_limit_mb)
            if sl_val < 1 or sl_val > 102400:
                raise ValueError("storage_limit_mb must be 1..102400")
            storage_limit_mb = sl_val
        now = self._now()
        device_id = uuid.uuid4().hex
        self.execute(
            """
            INSERT INTO devices(
                id, name, mac_suffix, control_topic, report_topic, state_topic, client_id,
                qos, dispatch_mode, connectivity, presence_state, notes, quick_modes_json,
                storage_limit_mb, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'offline', ?, ?, ?, ?, ?)
            """,
            (
                device_id,
                name,
                suffix,
                control,
                report,
                state,
                cid,
                qos_clamped,
                dispatch_mode,
                conn,
                notes or "",
                quick_modes_json,
                storage_limit_mb,
                now,
                now,
            ),
        )
        return self.get_device(device_id)  # type: ignore

    def update_device(self, device_id: str, **fields: Any) -> Optional[dict[str, Any]]:
        allowed = {
            "name",
            "control_topic",
            "report_topic",
            "state_topic",
            "client_id",
            "connectivity",
            "model",
            "qos",
            "dispatch_mode",
            "notes",
            "quick_modes_json",
            "storage_limit_mb",
        }
        cur = self.get_device(device_id)
        if not cur:
            return None
        # Normalize explicit empty strings: state_topic="" re-derives, client_id="" clears to NULL.
        clear_client_id = False
        clear_quick_modes = False
        clear_storage_limit = False
        if "quick_modes_json" in fields and fields["quick_modes_json"] is None:
            clear_quick_modes = True
            fields.pop("quick_modes_json", None)
        if "storage_limit_mb" in fields:
            raw_sl = fields["storage_limit_mb"]
            if raw_sl is None or str(raw_sl).strip() == "":
                clear_storage_limit = True
                fields.pop("storage_limit_mb", None)
            else:
                sl_val = int(raw_sl)
                if sl_val < 1 or sl_val > 102400:
                    raise ValueError("storage_limit_mb must be 1..102400")
                fields["storage_limit_mb"] = sl_val
        if "client_id" in fields and fields["client_id"] is not None:
            cid_s = str(fields["client_id"]).strip()
            if cid_s == "":
                clear_client_id = True
                fields.pop("client_id", None)
            else:
                fields["client_id"] = cid_s
        if "state_topic" in fields and fields["state_topic"] is not None:
            st_s = str(fields["state_topic"]).strip()
            if st_s == "":
                fields["state_topic"] = derive_state_topic(
                    fields.get("report_topic", cur.get("report_topic")),
                    fields.get("control_topic", cur.get("control_topic")),
                    cur.get("mac_suffix") or "",
                )
            else:
                fields["state_topic"] = st_s
        elif "report_topic" in fields or "control_topic" in fields:
            old_derived = derive_state_topic(
                cur.get("report_topic"), cur.get("control_topic"), cur.get("mac_suffix") or ""
            )
            if not cur.get("state_topic") or cur.get("state_topic") == old_derived:
                fields["state_topic"] = derive_state_topic(
                    fields.get("report_topic", cur.get("report_topic")),
                    fields.get("control_topic", cur.get("control_topic")),
                    cur.get("mac_suffix") or "",
                )
        for tname in ("control_topic", "report_topic", "state_topic"):
            if tname in fields and fields[tname] is not None:
                tval = str(fields[tname]).strip()
                if not tval or "#" in tval or "+" in tval or len(tval) >= 128:
                    raise ValueError(f"invalid {tname}: non-empty, no wildcards, length < 128")
                fields[tname] = tval
        if "qos" in fields and fields["qos"] is not None:
            fields["qos"] = max(0, min(2, int(fields["qos"])))
        if "connectivity" in fields and fields["connectivity"] is not None:
            if fields["connectivity"] not in ("always_online", "sleep_wakeup", "unknown"):
                raise ValueError(f"invalid connectivity: {fields['connectivity']}")
        sets = []
        args: list[Any] = []
        for k, v in fields.items():
            if k in allowed and v is not None:
                sets.append(f"{k} = ?")
                args.append(v)
        if clear_client_id:
            sets.append("client_id = NULL")
        if clear_quick_modes:
            sets.append("quick_modes_json = NULL")
        if clear_storage_limit:
            sets.append("storage_limit_mb = NULL")
        if not sets:
            return self.get_device(device_id)
        sets.append("updated_at = ?")
        args.append(self._now())
        args.append(device_id)
        self.execute(f"UPDATE devices SET {', '.join(sets)} WHERE id = ?", tuple(args))
        return self.get_device(device_id)

    def delete_device(self, device_id: str) -> bool:
        cur = self.execute("DELETE FROM devices WHERE id = ?", (device_id,))
        return cur.rowcount > 0

    def update_device_status(self, device_id: str, info: dict[str, Any]) -> None:
        now = self._now()
        cur = self.get_device(device_id)
        keep_source = bool(
            cur
            and cur.get("presence_source") in ("birth", "emqx_sys")
            and cur.get("connectivity") == "always_online"
            and cur.get("presence_state") == "online"
        )
        if not info:
            self.execute(
                """
                UPDATE devices
                SET last_seen_at = ?, online = 1,
                    presence_state = 'online',
                    presence_source = ?,
                    updated_at = ?
                WHERE id = ?
                """,
                (now, cur["presence_source"] if keep_source else "uplink", now, device_id),
            )
            return
        raw_bat = info.get("battery_percent") if info.get("battery_percent") is not None else info.get("battery")
        bat_val = None
        if raw_bat is not None:
            try:
                bat_val = float(str(raw_bat).strip().rstrip("%"))
            except (TypeError, ValueError):
                bat_val = None
        mapping = {
            "software_version": info.get("software_version") or info.get("fwVersion") or info.get("fw"),
            "hardware_version": info.get("hardware_version") or info.get("hwVersion"),
            "battery_percent": bat_val,
            "power_supply_type": info.get("power_supply_type"),
            "communication_type": info.get("communication_type"),
            "serial_number": info.get("serial_number") or info.get("devSn"),
            "device_name": info.get("device_name") or info.get("devName"),
            "mac_address": info.get("mac_address") or info.get("devMac"),
            "model": info.get("model"),
        }
        # Merge into existing last_status_json so partial updates (e.g. boot_confirmed)
        # do not erase previously reported telemetry like battery_percent or power_supply_type.
        merged_status: dict[str, Any] = {}
        if cur and cur.get("last_status_json"):
            try:
                prev = json.loads(cur["last_status_json"])
                if isinstance(prev, dict):
                    merged_status.update(prev)
            except Exception:
                pass
        for k, v in info.items():
            if k not in ("image", "image_data") and not (isinstance(v, str) and len(v) > 1024):
                merged_status[k] = v
        sets = [
            "last_seen_at = ?",
            "online = 1",
            "presence_state = 'online'",
            "updated_at = ?",
            "last_status_json = ?",
        ]
        args: list[Any] = [now, now, json.dumps(merged_status, ensure_ascii=False)]
        if not keep_source:
            sets.append("presence_source = 'uplink'")
        if info.get("connectivity") in ("always_online", "sleep_wakeup"):
            sets.append("connectivity = ?")
            args.append(info["connectivity"])
        for col, val in mapping.items():
            if val is not None:
                sets.append(f"{col} = ?")
                args.append(val)
        args.append(device_id)
        self.execute(
            f"UPDATE devices SET {', '.join(sets)} WHERE id = ?",
            tuple(args),
        )

    def touch_device_seen(self, device_id: str) -> None:
        now = self._now()
        self.execute(
            """
            UPDATE devices
            SET last_seen_at = ?,
                online = CASE WHEN presence_state = 'sleeping' THEN 0 ELSE 1 END,
                presence_state = CASE WHEN presence_state = 'offline' THEN 'online' ELSE presence_state END,
                presence_source = CASE
                    WHEN presence_state = 'offline' THEN 'uplink'
                    ELSE COALESCE(presence_source, 'uplink')
                END,
                updated_at = ?
            WHERE id = ?
            """,
            (now, now, device_id),
        )

    def update_device_presence(
        self,
        device_id: str,
        presence_state: str,
        presence_source: str,
        connectivity: Optional[str] = None,
        model: Optional[str] = None,
        fw: Optional[str] = None,
        capabilities: Optional[dict[str, Any]] = None,
        client_id: Optional[str] = None,
    ) -> None:
        now = self._now()
        ps = presence_state if presence_state in ("online", "sleeping", "offline") else "offline"
        online_int = 1 if ps == "online" else 0
        sets = ["presence_state = ?", "online = ?", "presence_source = ?", "updated_at = ?"]
        args: list[Any] = [ps, online_int, presence_source, now]
        if ps in ("online", "sleeping"):
            sets.append("last_seen_at = ?")
            args.append(now)
        if connectivity in ("always_online", "sleep_wakeup"):
            sets.append("connectivity = ?")
            args.append(connectivity)
        if model:
            sets.append("model = ?")
            args.append(str(model))
        if fw:
            sets.append("software_version = ?")
            args.append(str(fw))
        if client_id:
            sets.append("client_id = ?")
            args.append(str(client_id))
        if isinstance(capabilities, dict):
            sets.append("capabilities_json = ?")
            args.append(json.dumps(capabilities, ensure_ascii=False))
        args.append(device_id)
        self.execute(f"UPDATE devices SET {', '.join(sets)} WHERE id = ?", tuple(args))

    def downgrade_presence_to_passive(self, device_id: str) -> None:
        """Stop exempting a device from passive stale timeout once Birth/LWT is disabled."""
        now = self._now()
        self.execute(
            """
            UPDATE devices
            SET presence_source = 'uplink', updated_at = ?
            WHERE id = ? AND presence_source IN ('birth', 'lwt')
            """,
            (now, device_id),
        )

    def update_device_capabilities(self, device_id: str, caps: dict[str, Any]) -> None:
        now = self._now()
        sets = ["capabilities_json = ?", "last_seen_at = ?", "updated_at = ?"]
        args: list[Any] = [json.dumps(caps, ensure_ascii=False), now, now]
        if caps.get("model"):
            sets.append("model = ?")
            args.append(str(caps["model"]))
        if caps.get("fw"):
            sets.append("software_version = ?")
            args.append(str(caps["fw"]))
        conn = caps.get("connectivity")
        if conn in ("always_online", "sleep_wakeup"):
            sets.append("connectivity = ?")
            args.append(conn)
            if conn == "always_online":
                sets.append("presence_state = 'online'")
                sets.append("online = 1")
        pres_disabled = (
            caps.get("presence_enabled") is False
            or (isinstance(caps.get("features"), list) and "presence" not in caps["features"])
        )
        if pres_disabled:
            sets.append(
                "presence_source = CASE "
                "WHEN presence_source IN ('birth', 'lwt') OR presence_source IS NULL THEN 'uplink' "
                "ELSE presence_source END"
            )
        args.append(device_id)
        self.execute(f"UPDATE devices SET {', '.join(sets)} WHERE id = ?", tuple(args))

    def mark_offline_stale(self, older_than_s: float = 600) -> list[dict[str, Any]]:
        """Update stale presence states in a single transaction; return changed rows."""
        now = self._now()
        cutoff = now - older_than_s
        sleep_grace_cutoff = now - 15.0
        sleep_stale_cutoff = now - max(older_than_s * 6.0, 3600.0)
        changed: list[dict[str, Any]] = []
        with self._lock:
            to_sleep = self._conn.execute(
                """
                SELECT id, name, connectivity FROM devices
                WHERE connectivity = 'sleep_wakeup'
                  AND presence_state = 'online'
                  AND (presence_source IS NULL OR presence_source != 'emqx_sys')
                  AND last_seen_at IS NOT NULL AND last_seen_at < ?
                """,
                (sleep_grace_cutoff,),
            ).fetchall()
            if to_sleep:
                ids = [r[0] for r in to_sleep]
                ph = ",".join("?" for _ in ids)
                self._conn.execute(
                    f"UPDATE devices SET online = 0, presence_state = 'sleeping', updated_at = ? WHERE id IN ({ph})",
                    (now, *ids),
                )
                for r in to_sleep:
                    changed.append({"id": r[0], "name": r[1], "presence_state": "sleeping", "connectivity": r[2]})

            to_offline_active = self._conn.execute(
                """
                SELECT id, name, connectivity FROM devices
                WHERE (presence_source IS NULL OR presence_source NOT IN ('birth', 'emqx_sys'))
                  AND connectivity != 'sleep_wakeup'
                  AND presence_state != 'offline'
                  AND last_seen_at IS NOT NULL AND last_seen_at < ?
                """,
                (cutoff,),
            ).fetchall()
            if to_offline_active:
                ids = [r[0] for r in to_offline_active]
                ph = ",".join("?" for _ in ids)
                self._conn.execute(
                    f"UPDATE devices SET online = 0, presence_state = 'offline', presence_source = 'stale', updated_at = ? WHERE id IN ({ph})",
                    (now, *ids),
                )
                for r in to_offline_active:
                    changed.append({"id": r[0], "name": r[1], "presence_state": "offline", "connectivity": r[2]})

            to_offline_sleep = self._conn.execute(
                """
                SELECT id, name, connectivity FROM devices
                WHERE connectivity = 'sleep_wakeup'
                  AND presence_state = 'sleeping'
                  AND (presence_source IS NULL OR presence_source != 'emqx_sys')
                  AND last_seen_at IS NOT NULL AND last_seen_at < ?
                """,
                (sleep_stale_cutoff,),
            ).fetchall()
            if to_offline_sleep:
                ids = [r[0] for r in to_offline_sleep]
                ph = ",".join("?" for _ in ids)
                self._conn.execute(
                    f"UPDATE devices SET online = 0, presence_state = 'offline', presence_source = 'stale', updated_at = ? WHERE id IN ({ph})",
                    (now, *ids),
                )
                for r in to_offline_sleep:
                    changed.append({"id": r[0], "name": r[1], "presence_state": "offline", "connectivity": r[2]})

            if changed:
                self._conn.commit()
        return changed

    def save_device_config(self, device_id: str, config_obj: Any) -> None:
        self.execute(
            """
            UPDATE devices
            SET last_config_json = ?, last_config_at = ?, last_seen_at = ?,
                online = CASE WHEN presence_state = 'online' THEN 1 ELSE online END,
                updated_at = ?
            WHERE id = ?
            """,
            (
                json.dumps(config_obj, ensure_ascii=False),
                self._now(),
                self._now(),
                self._now(),
                device_id,
            ),
        )

    def get_device_config(self, device_id: str) -> Optional[dict[str, Any]]:
        row = self.get_device(device_id)
        if not row:
            return None
        raw = row.get("last_config_json")
        cfg = None
        if raw:
            try:
                cfg = json.loads(raw)
            except Exception:
                cfg = None
        return {
            "device_id": device_id,
            "last_config_at": row.get("last_config_at"),
            "config": cfg,
        }

    # ---------- images ----------

    def get_image_by_device_image_id(
        self, device_id: str, image_id: str
    ) -> Optional[dict[str, Any]]:
        if not image_id or image_id == "img":
            return None
        return self.fetchone(
            "SELECT * FROM images WHERE device_id = ? AND image_id = ?",
            (device_id, image_id),
        )

    def add_image(self, row: dict[str, Any]) -> dict[str, Any]:
        """Insert image. Same device_id+image_id is upserted (keeps capture time)."""
        image_id = row.get("image_id")
        existing = None
        if image_id and image_id != "img":
            existing = self.get_image_by_device_image_id(row["device_id"], image_id)

        created_at = row.get("created_at")
        if not created_at:
            # Fall back to metadata.timestamp, then server receive time.
            raw_meta = row.get("metadata_json")
            if raw_meta:
                try:
                    meta = json.loads(raw_meta)
                    created_at = float(meta.get("timestamp") or 0) or None
                except Exception:
                    created_at = None
        if created_at and float(created_at) > 1e11:
            created_at = float(created_at) / 1000.0
        if not created_at:
            created_at = self._now()

        if existing:
            # Prefer newer AI overlay / richer detection counts when re-delivered.
            annotated = row.get("annotated_path") or existing.get("annotated_path")
            has_ai = 1 if (row.get("has_ai") or existing.get("has_ai")) else 0
            det = int(row.get("detection_count") or 0)
            if det < int(existing.get("detection_count") or 0):
                det = int(existing.get("detection_count") or 0)
            ai_json = row.get("ai_json") or existing.get("ai_json")
            old_paths_to_unlink: list[str] = []
            if existing.get("path") and row.get("path") and existing["path"] != row["path"]:
                old_paths_to_unlink.append(str(existing["path"]))
            if existing.get("annotated_path") and annotated and existing["annotated_path"] != annotated:
                old_paths_to_unlink.append(str(existing["annotated_path"]))
            disk_bytes = self._image_row_disk_bytes(
                {"path": row["path"], "annotated_path": annotated, "size_bytes": row.get("size_bytes") or existing.get("size_bytes")}
            )
            self.execute(
                """
                UPDATE images SET
                    path = ?, annotated_path = ?, has_ai = ?, detection_count = ?,
                    ai_json = ?, metadata_json = COALESCE(?, metadata_json),
                    trigger_type = COALESCE(?, trigger_type),
                    width = COALESCE(?, width), height = COALESCE(?, height),
                    size_bytes = COALESCE(?, size_bytes), disk_bytes = ?, format = COALESCE(?, format),
                    created_at = CASE
                        WHEN ? > 0 AND (created_at IS NULL OR created_at <= 0
                                        OR ABS(created_at - ?) > 86400)
                        THEN ? ELSE created_at END
                WHERE id = ?
                """,
                (
                    row["path"],
                    annotated,
                    has_ai,
                    det,
                    ai_json,
                    row.get("metadata_json"),
                    row.get("trigger_type"),
                    row.get("width"),
                    row.get("height"),
                    row.get("size_bytes"),
                    disk_bytes,
                    row.get("format"),
                    float(created_at),
                    float(created_at),
                    float(created_at),
                    existing["id"],
                ),
            )
            for old_fp in old_paths_to_unlink:
                try:
                    Path(old_fp).unlink(missing_ok=True)
                except OSError:
                    pass
            return self.get_image(existing["id"])  # type: ignore

        image_pk = row.get("id") or uuid.uuid4().hex
        disk_bytes = self._image_row_disk_bytes(row)
        self.execute(
            """
            INSERT INTO images(
                id, device_id, image_id, created_at, trigger_type, width, height,
                size_bytes, disk_bytes, format, path, annotated_path, has_ai, detection_count,
                ai_json, metadata_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                image_pk,
                row["device_id"],
                image_id,
                float(created_at),
                row.get("trigger_type"),
                row.get("width"),
                row.get("height"),
                row.get("size_bytes"),
                disk_bytes,
                row.get("format"),
                row["path"],
                row.get("annotated_path"),
                1 if row.get("has_ai") else 0,
                int(row.get("detection_count") or 0),
                row.get("ai_json"),
                row.get("metadata_json"),
            ),
        )
        return self.get_image(image_pk)  # type: ignore

    def update_image_annotated(self, image_pk: str, annotated_path: str, det_count: int) -> Optional[dict[str, Any]]:
        row = self.get_image(image_pk)
        if not row:
            return None
        disk_bytes = self._image_row_disk_bytes(
            {"path": row.get("path"), "annotated_path": annotated_path, "size_bytes": row.get("size_bytes")}
        )
        self.execute(
            "UPDATE images SET annotated_path = ?, detection_count = ?, has_ai = 1, disk_bytes = ? WHERE id = ?",
            (annotated_path, int(det_count), disk_bytes, image_pk),
        )
        return self.get_image(image_pk)

    def get_image(self, image_pk: str) -> Optional[dict[str, Any]]:
        return self.fetchone("SELECT * FROM images WHERE id = ?", (image_pk,))

    def query_images(
        self,
        device_id: Optional[str] = None,
        limit: int = 24,
        offset: int = 0,
        trigger_type: Optional[str] = None,
        has_ai: Optional[bool] = None,
        since: Optional[float] = None,
        until: Optional[float] = None,
    ) -> dict[str, Any]:
        limit = max(1, min(200, int(limit)))
        offset = max(0, int(offset))
        base_conds: list[str] = []
        base_args: list[Any] = []
        if device_id:
            base_conds.append("device_id = ?")
            base_args.append(device_id)
        base_where = " AND ".join(base_conds) if base_conds else "1=1"

        all_row = self.fetchone(
            f"SELECT COUNT(*) AS cnt, SUM(CASE WHEN detection_count > 0 THEN 1 ELSE 0 END) AS ai_cnt "
            f"FROM images WHERE {base_where}",
            tuple(base_args),
        )
        all_total = int((all_row or {}).get("cnt") or 0)
        ai_total = int((all_row or {}).get("ai_cnt") or 0)

        trig_rows = self.fetchall(
            f"SELECT LOWER(TRIM(trigger_type)) AS t, COUNT(*) AS c FROM images "
            f"WHERE {base_where} AND trigger_type IS NOT NULL AND TRIM(trigger_type) != '' "
            f"GROUP BY LOWER(TRIM(trigger_type)) ORDER BY c DESC, t ASC",
            tuple(base_args),
        )
        triggers = [r["t"] for r in trig_rows if r.get("t")]

        conds = list(base_conds)
        args = list(base_args)
        if trigger_type:
            conds.append("LOWER(TRIM(COALESCE(trigger_type, ''))) = ?")
            args.append(trigger_type.strip().lower())
        if has_ai is True:
            conds.append("detection_count > 0")
        elif has_ai is False:
            conds.append("COALESCE(detection_count, 0) = 0")
        if since is not None:
            conds.append("created_at >= ?")
            args.append(float(since))
        if until is not None:
            conds.append("created_at <= ?")
            args.append(float(until))

        where_sql = " AND ".join(conds) if conds else "1=1"
        tot_row = self.fetchone(
            f"SELECT COUNT(*) AS cnt FROM images WHERE {where_sql}",
            tuple(args),
        )
        total = int((tot_row or {}).get("cnt") or 0)
        items = self.fetchall(
            f"SELECT * FROM images WHERE {where_sql} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?",
            tuple(args + [limit, offset]),
        )
        return {
            "items": items,
            "total": total,
            "limit": limit,
            "offset": offset,
            "all_total": all_total,
            "ai_total": ai_total,
            "triggers": triggers,
        }

    def list_images(
        self, device_id: Optional[str] = None, limit: int = 50, offset: int = 0
    ) -> list[dict[str, Any]]:
        return self.query_images(device_id=device_id, limit=limit, offset=offset)["items"]

    def list_images_for_export(
        self,
        device_id: str,
        trigger_type: Optional[str] = None,
        has_ai: Optional[bool] = None,
        since: Optional[float] = None,
        until: Optional[float] = None,
    ) -> list[dict[str, Any]]:
        conds = ["device_id = ?"]
        args: list[Any] = [device_id]
        if trigger_type:
            conds.append("LOWER(TRIM(COALESCE(trigger_type, ''))) = ?")
            args.append(trigger_type.strip().lower())
        if has_ai is True:
            conds.append("detection_count > 0")
        elif has_ai is False:
            conds.append("COALESCE(detection_count, 0) = 0")
        if since is not None:
            conds.append("created_at >= ?")
            args.append(float(since))
        if until is not None:
            conds.append("created_at <= ?")
            args.append(float(until))
        where_sql = " AND ".join(conds)
        return self.fetchall(
            f"SELECT * FROM images WHERE {where_sql} ORDER BY created_at DESC, rowid DESC",
            tuple(args),
        )

    @staticmethod
    def _image_row_disk_bytes(row: dict[str, Any]) -> int:
        total = 0
        raw_p = row.get("path")
        if raw_p:
            try:
                p = Path(str(raw_p))
                if p.is_file():
                    total += p.stat().st_size
            except OSError:
                pass
        ann_p = row.get("annotated_path")
        if ann_p and ann_p != raw_p:
            try:
                ap = Path(str(ann_p))
                if ap.is_file():
                    total += ap.stat().st_size
            except OSError:
                pass
        if total == 0:
            total = int(row.get("size_bytes") or 0)
        return total

    def get_all_devices_storage_stats(self) -> dict[str, dict[str, int]]:
        rows = self.fetchall(
            """
            SELECT device_id, COUNT(*) AS cnt,
                   COALESCE(SUM(CASE WHEN disk_bytes > 0 THEN disk_bytes ELSE COALESCE(size_bytes, 0) END), 0) AS used
            FROM images
            GROUP BY device_id
            """
        )
        return {
            r["device_id"]: {"image_count": int(r["cnt"] or 0), "used_bytes": int(r["used"] or 0)}
            for r in rows
            if r.get("device_id")
        }

    def get_device_storage_stats(self, device_id: str) -> dict[str, int]:
        row = self.fetchone(
            """
            SELECT COUNT(*) AS cnt,
                   COALESCE(SUM(CASE WHEN disk_bytes > 0 THEN disk_bytes ELSE COALESCE(size_bytes, 0) END), 0) AS used
            FROM images
            WHERE device_id = ?
            """,
            (device_id,),
        )
        return {
            "image_count": int((row or {}).get("cnt") or 0),
            "used_bytes": int((row or {}).get("used") or 0),
        }

    def enforce_device_storage_quota(
        self,
        device_id: str,
        limit_mb: int,
        protect_id: Optional[str] = None,
    ) -> dict[str, int]:
        """FIFO evict oldest images for a device until disk usage <= limit_mb.
        DB deletes run under lock using persisted disk_bytes; file unlinks run outside lock.
        """
        limit_bytes = max(1, int(limit_mb)) * 1024 * 1024
        files_to_unlink: list[str] = []
        with self._lock:
            rows = self.fetchall(
                """
                SELECT id, path, annotated_path, size_bytes, disk_bytes, created_at
                FROM images
                WHERE device_id = ?
                ORDER BY created_at ASC, rowid ASC
                """,
                (device_id,),
            )
            sized = [
                (r, int(r.get("disk_bytes") or r.get("size_bytes") or 0))
                for r in rows
            ]
            total_bytes = sum(sz for _, sz in sized)
            evicted_ids: list[str] = []
            freed_bytes = 0
            remaining = len(sized)
            for row, sz in sized:
                if total_bytes <= limit_bytes or remaining <= 1:
                    break
                if protect_id and row["id"] == protect_id:
                    continue
                evicted_ids.append(row["id"])
                for col in ("path", "annotated_path"):
                    fp = row.get(col)
                    if fp:
                        files_to_unlink.append(str(fp))
                total_bytes = max(0, total_bytes - sz)
                freed_bytes += sz
                remaining -= 1
            if evicted_ids:
                ph = ",".join("?" for _ in evicted_ids)
                self._conn.execute(f"DELETE FROM images WHERE id IN ({ph})", tuple(evicted_ids))
                self._conn.commit()
        for fp in files_to_unlink:
            try:
                Path(fp).unlink(missing_ok=True)
            except OSError:
                pass
        return {
            "evicted": len(evicted_ids),
            "freed_bytes": freed_bytes,
            "used_bytes": total_bytes,
            "remaining_count": remaining,
        }

    def has_active_ota_referencing_firmware(
        self, fw_id: str, exclude_device_id: Optional[str] = None
    ) -> bool:
        pattern = f"%/api/firmware/{fw_id}/download%"
        if exclude_device_id:
            row = self.fetchone(
                """
                SELECT 1 FROM commands
                WHERE cmd = 'ota_update'
                  AND device_id != ?
                  AND status IN ('queued', 'sent', 'progress')
                  AND COALESCE(params_json, '') LIKE ?
                LIMIT 1
                """,
                (exclude_device_id, pattern),
            )
        else:
            row = self.fetchone(
                """
                SELECT 1 FROM commands
                WHERE cmd = 'ota_update'
                  AND status IN ('queued', 'sent', 'progress')
                  AND COALESCE(params_json, '') LIKE ?
                LIMIT 1
                """,
                (pattern,),
            )
        if row is not None:
            return True

        # Also protect firmware referenced by any active CT-OTA/1 HTTP OTA policy
        policies = self.fetchall(
            "SELECT packages_json, target_devices_json FROM http_ota_policies WHERE status = 'active'"
        )
        dl_frag = f"/api/firmware/{fw_id}/download"
        for pol in policies:
            try:
                pkgs = json.loads(pol.get("packages_json") or "[]")
            except Exception:
                pkgs = []
            if not isinstance(pkgs, list):
                continue
            refs_fw = any(
                isinstance(pk, dict)
                and (
                    str(pk.get("firmware_id") or "").strip() == fw_id
                    or dl_frag in str(pk.get("url") or "")
                )
                for pk in pkgs
            )
            if not refs_fw:
                continue
            if exclude_device_id:
                try:
                    targets = json.loads(pol.get("target_devices_json") or "[]")
                except Exception:
                    targets = []
                # If the policy exclusively targets the device being deleted, don't block
                if isinstance(targets, list) and len(targets) == 1 and str(targets[0]) == exclude_device_id:
                    continue
            return True
        return False

    # ---------- firmware ----------

    def add_firmware(self, row: dict[str, Any]) -> dict[str, Any]:
        fw_id = row.get("id") or uuid.uuid4().hex
        dev_id = (str(row.get("device_id") or "").strip()) or None
        self.execute(
            """
            INSERT INTO firmware(id, device_id, filename, firmware_type, version, size_bytes, sha256, created_at, notes)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                fw_id,
                dev_id,
                row["filename"],
                row.get("firmware_type") or "app",
                row.get("version"),
                int(row.get("size_bytes") or 0),
                row.get("sha256"),
                row.get("created_at", self._now()),
                row.get("notes") or "",
            ),
        )
        return self.get_firmware(fw_id)  # type: ignore

    def list_firmware_for_device(
        self, device_id: str, include_unowned: bool = False
    ) -> list[dict[str, Any]]:
        if include_unowned:
            return self.fetchall(
                "SELECT * FROM firmware WHERE device_id = ? OR device_id IS NULL ORDER BY created_at DESC",
                (device_id,),
            )
        return self.fetchall(
            "SELECT * FROM firmware WHERE device_id = ? ORDER BY created_at DESC",
            (device_id,),
        )

    def delete_device_events(self, device_id: str) -> int:
        cur = self.execute("DELETE FROM events WHERE device_id = ?", (device_id,))
        return cur.rowcount

    def get_firmware(self, fw_id: str) -> Optional[dict[str, Any]]:
        return self.fetchone("SELECT * FROM firmware WHERE id = ?", (fw_id,))

    def list_firmware(self) -> list[dict[str, Any]]:
        return self.fetchall("SELECT * FROM firmware ORDER BY created_at DESC")

    def delete_firmware(self, fw_id: str) -> bool:
        cur = self.execute("DELETE FROM firmware WHERE id = ?", (fw_id,))
        return cur.rowcount > 0

    # ---------- commands ----------

    def add_command(self, row: dict[str, Any]) -> dict[str, Any]:
        cmd_id = row.get("id") or uuid.uuid4().hex
        created_at = float(row.get("created_at", self._now()))
        ttl_s = row.get("ttl_s")
        expires_at = row.get("expires_at")
        if expires_at is None and ttl_s is not None and int(ttl_s) > 0:
            expires_at = created_at + float(int(ttl_s))
        self.execute(
            """
            INSERT INTO commands(
                id, device_id, request_id, cmd, params_json, dispatch_mode,
                retain, ttl_s, expires_at, status, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                cmd_id,
                row["device_id"],
                row["request_id"],
                row["cmd"],
                row.get("params_json"),
                row["dispatch_mode"],
                1 if row.get("retain") else 0,
                int(ttl_s) if ttl_s is not None else None,
                float(expires_at) if expires_at is not None else None,
                row.get("status") or "queued",
                created_at,
            ),
        )
        return self.get_command(cmd_id)  # type: ignore

    def get_command(self, cmd_id: str) -> Optional[dict[str, Any]]:
        return self.fetchone("SELECT * FROM commands WHERE id = ?", (cmd_id,))

    def get_command_by_request(self, request_id: str) -> Optional[dict[str, Any]]:
        return self.fetchone(
            "SELECT * FROM commands WHERE request_id = ? ORDER BY created_at DESC LIMIT 1",
            (request_id,),
        )

    def query_commands(
        self,
        device_id: Optional[str] = None,
        limit: int = 20,
        offset: int = 0,
        cmd: Optional[str] = None,
        status: Optional[str] = None,
        dispatch_mode: Optional[str] = None,
        q: Optional[str] = None,
        since: Optional[float] = None,
        until: Optional[float] = None,
    ) -> dict[str, Any]:
        limit = max(1, min(200, int(limit)))
        offset = max(0, int(offset))
        conds: list[str] = []
        args: list[Any] = []
        if device_id:
            conds.append("device_id = ?")
            args.append(device_id)
        if cmd:
            c = cmd.strip().lower()
            aliases = {
                "config_set": ("config_set", "config_update"),
                "config_update": ("config_set", "config_update"),
                "config_get": ("config_get", "config_report"),
                "config_report": ("config_get", "config_report"),
                "reboot": ("reboot", "restart"),
                "restart": ("reboot", "restart"),
            }
            group = aliases.get(c)
            if group:
                placeholders = ",".join("?" for _ in group)
                conds.append(f"LOWER(cmd) IN ({placeholders})")
                args.extend(group)
            else:
                conds.append("LOWER(cmd) = ?")
                args.append(c)
        if status:
            conds.append("LOWER(status) = ?")
            args.append(status.strip().lower())
        if dispatch_mode:
            dm = dispatch_mode.strip().lower()
            if dm in ("after_image", "after_uplink"):
                conds.append("LOWER(dispatch_mode) IN ('after_image', 'after_uplink')")
            else:
                conds.append("LOWER(dispatch_mode) = ?")
                args.append(dm)
        if q:
            like = f"%{q.strip()}%"
            conds.append(
                "(request_id LIKE ? OR cmd LIKE ? OR COALESCE(params_json, '') LIKE ? "
                "OR COALESCE(error, '') LIKE ? OR COALESCE(ack_json, '') LIKE ?)"
            )
            args.extend([like, like, like, like, like])
        if since is not None:
            conds.append("created_at >= ?")
            args.append(float(since))
        if until is not None:
            conds.append("created_at <= ?")
            args.append(float(until))

        where_sql = f"WHERE {' AND '.join(conds)}" if conds else ""
        tot_row = self.fetchone(
            f"SELECT COUNT(*) AS cnt FROM commands {where_sql}",
            tuple(args),
        )
        total = int((tot_row or {}).get("cnt") or 0)
        items = self.fetchall(
            f"SELECT * FROM commands {where_sql} ORDER BY created_at DESC LIMIT ? OFFSET ?",
            tuple(args + [limit, offset]),
        )
        return {
            "items": items,
            "total": total,
            "limit": limit,
            "offset": offset,
        }

    def list_commands(
        self, device_id: Optional[str] = None, limit: int = 50
    ) -> list[dict[str, Any]]:
        return self.query_commands(device_id=device_id, limit=limit, offset=0)["items"]

    def list_queued_after_image(self, device_id: str) -> list[dict[str, Any]]:
        return self.fetchall(
            """
            SELECT * FROM commands
            WHERE device_id = ? AND status = 'queued' AND dispatch_mode IN ('after_image', 'after_uplink')
            ORDER BY created_at ASC
            """,
            (device_id,),
        )

    def list_queued_for_modes(
        self, device_id: str, modes: tuple[str, ...]
    ) -> list[dict[str, Any]]:
        if not modes:
            return []
        placeholders = ",".join("?" for _ in modes)
        return self.fetchall(
            f"""
            SELECT * FROM commands
            WHERE device_id = ? AND status = 'queued' AND dispatch_mode IN ({placeholders})
            ORDER BY created_at ASC
            """,
            (device_id, *modes),
        )

    def expire_stale_commands(self, device_id: str) -> list[dict[str, Any]]:
        now = self._now()
        rows = self.fetchall(
            """
            SELECT * FROM commands
            WHERE device_id = ?
              AND status IN ('queued', 'sent')
              AND expires_at IS NOT NULL
              AND expires_at < ?
            ORDER BY created_at ASC
            """,
            (device_id, now),
        )
        for r in rows:
            self.update_command(
                r["id"],
                status="expired",
                ack_at=now,
                error="TTL expired before device execution",
            )
        return rows

    def list_open_retain_commands(self, device_id: str) -> list[dict[str, Any]]:
        """Retain publishes still awaiting a terminal device outcome."""
        return self.fetchall(
            """
            SELECT * FROM commands
            WHERE device_id = ?
              AND retain = 1
              AND status NOT IN ('done', 'failed', 'superseded', 'cancelled', 'expired')
            ORDER BY created_at DESC
            """,
            (device_id,),
        )

    def cancel_command(self, cmd_id: str, reason: str = "cancelled by operator") -> Optional[dict[str, Any]]:
        row = self.get_command(cmd_id)
        if not row:
            return None
        if row.get("status") in ("done", "failed", "superseded", "cancelled", "expired"):
            return row
        return self.update_command(
            cmd_id,
            status="cancelled",
            ack_at=self._now(),
            error=reason,
        )

    def supersede_open_retain_commands(
        self, device_id: str, reason: str = "overwritten by newer retain"
    ) -> list[dict[str, Any]]:
        rows = self.list_open_retain_commands(device_id)
        for row in rows:
            self.update_command(
                row["id"],
                status="superseded",
                error=reason,
                ack_at=self._now(),
            )
        return rows

    def update_command(self, cmd_id: str, **fields: Any) -> Optional[dict[str, Any]]:
        allowed = {"status", "sent_at", "ack_at", "ack_json", "error", "retain"}
        sets = []
        args: list[Any] = []
        for k, v in fields.items():
            if k in allowed:
                sets.append(f"{k} = ?")
                args.append(v)
        if not sets:
            return self.get_command(cmd_id)
        args.append(cmd_id)
        self.execute(f"UPDATE commands SET {', '.join(sets)} WHERE id = ?", tuple(args))
        return self.get_command(cmd_id)

    # ---------- events ----------

    def add_event(
        self,
        kind: str,
        summary: str,
        device_id: Optional[str] = None,
        payload: Any = None,
    ) -> None:
        self.execute(
            """
            INSERT INTO events(created_at, device_id, kind, summary, payload_json)
            VALUES (?, ?, ?, ?, ?)
            """,
            (
                self._now(),
                device_id,
                kind,
                summary,
                json.dumps(payload, ensure_ascii=False) if payload is not None else None,
            ),
        )

    def query_events(
        self,
        device_id: Optional[str] = None,
        include_global: bool = True,
        kind: Optional[str] = None,
        q: Optional[str] = None,
        since: Optional[float] = None,
        until: Optional[float] = None,
        limit: int = 20,
        offset: int = 0,
    ) -> dict[str, Any]:
        limit = max(1, min(200, int(limit)))
        offset = max(0, int(offset))
        conds: list[str] = []
        args: list[Any] = []
        if device_id:
            if include_global:
                conds.append("(device_id = ? OR device_id IS NULL)")
            else:
                conds.append("device_id = ?")
            args.append(device_id)
        if kind:
            kinds = [k.strip() for k in kind.split(",") if k.strip()]
            if len(kinds) == 1:
                conds.append("kind = ?")
                args.append(kinds[0])
            elif kinds:
                placeholders = ",".join("?" for _ in kinds)
                conds.append(f"kind IN ({placeholders})")
                args.extend(kinds)
        if q:
            like = f"%{q.strip()}%"
            conds.append("(summary LIKE ? OR COALESCE(payload_json, '') LIKE ?)")
            args.extend([like, like])
        if since is not None:
            conds.append("created_at >= ?")
            args.append(float(since))
        if until is not None:
            conds.append("created_at <= ?")
            args.append(float(until))
        where_sql = f"WHERE {' AND '.join(conds)}" if conds else ""
        tot_row = self.fetchone(
            f"SELECT COUNT(*) AS cnt FROM events {where_sql}",
            tuple(args),
        )
        total = int((tot_row or {}).get("cnt") or 0)
        items = self.fetchall(
            f"SELECT * FROM events {where_sql} ORDER BY id DESC LIMIT ? OFFSET ?",
            tuple(args + [limit, offset]),
        )
        return {
            "items": items,
            "total": total,
            "limit": limit,
            "offset": offset,
        }

    def list_events(self, limit: int = 100) -> list[dict[str, Any]]:
        return self.query_events(limit=limit, offset=0)["items"]

    # ---------- kv settings ----------

    def get_setting(self, key: str, default: Optional[str] = None) -> Optional[str]:
        row = self.fetchone("SELECT value FROM kv_settings WHERE key = ?", (key,))
        return str(row["value"]) if row else default

    def set_setting(self, key: str, value: str) -> None:
        self.execute(
            """
            INSERT INTO kv_settings(key, value, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
            """,
            (key, str(value), self._now()),
        )

    # ---------- CT-OTA/1 HTTP OTA ----------

    def upsert_http_ota_device(self, data: dict[str, Any]) -> dict[str, Any]:
        now = self._now()
        dev_id = str(data["device_id"])
        self.execute(
            """
            INSERT INTO http_ota_devices(
                device_id, model, hw_rev, variant, sn, mac, channel,
                connectivity, power, battery_pct, net_type, uptime_s, time_synced,
                components_json, capabilities_json, last_ota_json,
                last_check_at, last_trigger, last_action, last_release_id,
                created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(device_id) DO UPDATE SET
                model = COALESCE(excluded.model, http_ota_devices.model),
                hw_rev = COALESCE(excluded.hw_rev, http_ota_devices.hw_rev),
                variant = COALESCE(excluded.variant, http_ota_devices.variant),
                sn = COALESCE(excluded.sn, http_ota_devices.sn),
                mac = COALESCE(excluded.mac, http_ota_devices.mac),
                channel = COALESCE(excluded.channel, http_ota_devices.channel),
                connectivity = COALESCE(excluded.connectivity, http_ota_devices.connectivity),
                power = COALESCE(excluded.power, http_ota_devices.power),
                battery_pct = COALESCE(excluded.battery_pct, http_ota_devices.battery_pct),
                net_type = COALESCE(excluded.net_type, http_ota_devices.net_type),
                uptime_s = COALESCE(excluded.uptime_s, http_ota_devices.uptime_s),
                time_synced = COALESCE(excluded.time_synced, http_ota_devices.time_synced),
                components_json = COALESCE(excluded.components_json, http_ota_devices.components_json),
                capabilities_json = COALESCE(excluded.capabilities_json, http_ota_devices.capabilities_json),
                last_ota_json = COALESCE(excluded.last_ota_json, http_ota_devices.last_ota_json),
                last_check_at = COALESCE(excluded.last_check_at, http_ota_devices.last_check_at),
                last_trigger = COALESCE(excluded.last_trigger, http_ota_devices.last_trigger),
                last_action = COALESCE(excluded.last_action, http_ota_devices.last_action),
                last_release_id = COALESCE(excluded.last_release_id, http_ota_devices.last_release_id),
                updated_at = excluded.updated_at
            """,
            (
                dev_id,
                data.get("model"),
                data.get("hw_rev"),
                data.get("variant"),
                data.get("sn"),
                data.get("mac"),
                data.get("channel"),
                data.get("connectivity"),
                data.get("power"),
                data.get("battery_pct"),
                data.get("net_type"),
                data.get("uptime_s"),
                data.get("time_synced"),
                data.get("components_json"),
                data.get("capabilities_json"),
                data.get("last_ota_json"),
                data.get("last_check_at"),
                data.get("last_trigger"),
                data.get("last_action"),
                data.get("last_release_id"),
                now,
                now,
            ),
        )
        return self.get_http_ota_device(dev_id) or {}

    def get_http_ota_device(self, device_id: str) -> Optional[dict[str, Any]]:
        return self.fetchone(
            "SELECT * FROM http_ota_devices WHERE device_id = ?", (device_id,)
        )

    def list_http_ota_devices(self) -> list[dict[str, Any]]:
        return self.fetchall(
            "SELECT * FROM http_ota_devices ORDER BY COALESCE(last_check_at, updated_at) DESC"
        )

    def delete_http_ota_device(self, device_id: str) -> None:
        self.execute("DELETE FROM http_ota_devices WHERE device_id = ?", (device_id,))

    def upsert_http_ota_policy(self, data: dict[str, Any]) -> dict[str, Any]:
        now = self._now()
        rid = str(data["release_id"])
        existing = self.fetchone(
            "SELECT created_at FROM http_ota_policies WHERE release_id = ?", (rid,)
        )
        created_at = float(existing["created_at"]) if existing else now
        self.execute(
            """
            INSERT INTO http_ota_policies(
                release_id, name, model, hw_rev, variant, channel,
                target_devices_json, status, priority, next_check_sec, jitter_sec,
                constraints_json, policy_json, packages_json, notes,
                created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(release_id) DO UPDATE SET
                name = excluded.name,
                model = excluded.model,
                hw_rev = excluded.hw_rev,
                variant = excluded.variant,
                channel = excluded.channel,
                target_devices_json = excluded.target_devices_json,
                status = excluded.status,
                priority = excluded.priority,
                next_check_sec = excluded.next_check_sec,
                jitter_sec = excluded.jitter_sec,
                constraints_json = excluded.constraints_json,
                policy_json = excluded.policy_json,
                packages_json = excluded.packages_json,
                notes = excluded.notes,
                updated_at = excluded.updated_at
            """,
            (
                rid,
                data.get("name") or rid,
                data.get("model") or "*",
                data.get("hw_rev") or "",
                data.get("variant") or "",
                data.get("channel") or "stable",
                json.dumps(data.get("target_devices") or [], ensure_ascii=False),
                data.get("status") or "active",
                int(data.get("priority") if data.get("priority") is not None else 100),
                int(data.get("next_check_sec") or 0),
                int(data.get("jitter_sec") or 0),
                json.dumps(data.get("constraints") or {}, ensure_ascii=False),
                json.dumps(data.get("policy") or {}, ensure_ascii=False),
                json.dumps(data.get("packages") or [], ensure_ascii=False),
                data.get("notes") or "",
                created_at,
                now,
            ),
        )
        return self.get_http_ota_policy(rid) or {}

    def get_http_ota_policy(self, release_id: str) -> Optional[dict[str, Any]]:
        return self.fetchone(
            "SELECT * FROM http_ota_policies WHERE release_id = ?", (release_id,)
        )

    def list_http_ota_policies(self) -> list[dict[str, Any]]:
        return self.fetchall(
            "SELECT * FROM http_ota_policies ORDER BY priority ASC, updated_at DESC"
        )

    def delete_http_ota_policy(self, release_id: str) -> None:
        self.execute("DELETE FROM http_ota_policies WHERE release_id = ?", (release_id,))

    def add_http_ota_audit_log(self, data: dict[str, Any]) -> dict[str, Any]:
        now = self._now()
        with self._lock:
            cur = self._conn.execute(
                """
                INSERT INTO http_ota_audit_logs(
                    created_at, device_ts, req_id, device_id, model, release_id,
                    pkg_index, pkg_total, fw_type, from_version, to_version,
                    phase, percent, bytes_done, bytes_total, success, code, message, raw_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    now,
                    data.get("device_ts"),
                    data.get("req_id"),
                    str(data.get("device_id") or "unknown"),
                    data.get("model"),
                    data.get("release_id"),
                    data.get("pkg_index"),
                    data.get("pkg_total"),
                    data.get("fw_type"),
                    data.get("from_version"),
                    data.get("to_version"),
                    str(data.get("phase") or "unknown"),
                    data.get("percent"),
                    data.get("bytes_done"),
                    data.get("bytes_total"),
                    1 if data.get("success", True) else 0,
                    data.get("code"),
                    data.get("message"),
                    data.get("raw_json"),
                ),
            )
            row_id = cur.lastrowid
            # Keep audit table bounded to latest 2000 rows
            self._conn.execute(
                """
                DELETE FROM http_ota_audit_logs
                WHERE id NOT IN (SELECT id FROM http_ota_audit_logs ORDER BY id DESC LIMIT 2000)
                """
            )
            self._conn.commit()
        return self.fetchone("SELECT * FROM http_ota_audit_logs WHERE id = ?", (row_id,)) or {}

    def query_http_ota_audit_logs(
        self,
        device_id: Optional[str] = None,
        release_id: Optional[str] = None,
        phase: Optional[str] = None,
        limit: int = 50,
        offset: int = 0,
    ) -> dict[str, Any]:
        limit = max(1, min(200, int(limit)))
        offset = max(0, int(offset))
        conds: list[str] = []
        args: list[Any] = []
        if device_id:
            conds.append("device_id = ?")
            args.append(device_id)
        if release_id:
            conds.append("release_id = ?")
            args.append(release_id)
        if phase:
            conds.append("phase = ?")
            args.append(phase)
        where_sql = f"WHERE {' AND '.join(conds)}" if conds else ""
        tot_row = self.fetchone(
            f"SELECT COUNT(*) AS cnt FROM http_ota_audit_logs {where_sql}",
            tuple(args),
        )
        total = int((tot_row or {}).get("cnt") or 0)
        items = self.fetchall(
            f"SELECT * FROM http_ota_audit_logs {where_sql} ORDER BY id DESC LIMIT ? OFFSET ?",
            tuple(args + [limit, offset]),
        )
        return {"items": items, "total": total, "limit": limit, "offset": offset}

    def clear_http_ota_audit_logs(self, device_id: Optional[str] = None) -> None:
        if device_id:
            self.execute("DELETE FROM http_ota_audit_logs WHERE device_id = ?", (device_id,))
        else:
            self.execute("DELETE FROM http_ota_audit_logs")
