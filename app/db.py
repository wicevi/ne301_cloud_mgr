from __future__ import annotations

import json
import sqlite3
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Optional


SCHEMA = """
CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    mac_suffix TEXT NOT NULL UNIQUE,
    control_topic TEXT NOT NULL,
    report_topic TEXT NOT NULL,
    qos INTEGER NOT NULL DEFAULT 1,
    dispatch_mode TEXT NOT NULL DEFAULT 'retain',
    notes TEXT NOT NULL DEFAULT '',
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL,
    last_seen_at REAL,
    online INTEGER NOT NULL DEFAULT 0,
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

CREATE INDEX IF NOT EXISTS idx_images_device ON images(device_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_commands_device ON commands(device_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_commands_pending ON commands(device_id, status);
CREATE INDEX IF NOT EXISTS idx_events_created ON events(created_at DESC);
"""


class Database:
    def __init__(self, path: Path) -> None:
        self.path = path
        self._lock = threading.RLock()
        self._conn = sqlite3.connect(str(path), check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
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
            "SELECT * FROM devices WHERE report_topic = ? OR control_topic = ?",
            (topic, topic),
        )

    def get_device_by_suffix(self, suffix: str) -> Optional[dict[str, Any]]:
        return self.fetchone(
            "SELECT * FROM devices WHERE mac_suffix = ?", (suffix.lower(),)
        )

    def create_device(
        self,
        name: str,
        mac_suffix: str,
        control_topic: Optional[str] = None,
        report_topic: Optional[str] = None,
        qos: int = 1,
        dispatch_mode: str = "retain",
        notes: str = "",
    ) -> dict[str, Any]:
        suffix = mac_suffix.lower().strip()
        if len(suffix) < 6:
            raise ValueError("mac_suffix must be at least 6 hex chars")
        suffix = "".join(c for c in suffix if c in "0123456789abcdef")[-6:]
        control = control_topic or f"ne301/{suffix}/down/control"
        report = report_topic or f"ne301/{suffix}/upload/report"
        now = self._now()
        device_id = uuid.uuid4().hex
        self.execute(
            """
            INSERT INTO devices(
                id, name, mac_suffix, control_topic, report_topic, qos,
                dispatch_mode, notes, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                device_id,
                name,
                suffix,
                control,
                report,
                int(qos),
                dispatch_mode,
                notes or "",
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
            "qos",
            "dispatch_mode",
            "notes",
        }
        sets = []
        args: list[Any] = []
        for k, v in fields.items():
            if k in allowed and v is not None:
                sets.append(f"{k} = ?")
                args.append(v)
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
        mapping = {
            "software_version": info.get("software_version"),
            "hardware_version": info.get("hardware_version"),
            "battery_percent": info.get("battery_percent"),
            "power_supply_type": info.get("power_supply_type"),
            "communication_type": info.get("communication_type"),
            "serial_number": info.get("serial_number"),
            "device_name": info.get("device_name"),
            "mac_address": info.get("mac_address"),
        }
        sets = ["last_seen_at = ?", "online = 1", "updated_at = ?", "last_status_json = ?"]
        args: list[Any] = [self._now(), self._now(), json.dumps(info, ensure_ascii=False)]
        for col, val in mapping.items():
            if val is not None:
                sets.append(f"{col} = ?")
                args.append(val)
        args.append(device_id)
        self.execute(
            f"UPDATE devices SET {', '.join(sets)} WHERE id = ?",
            tuple(args),
        )

    def mark_offline_stale(self, older_than_s: float = 600) -> None:
        cutoff = self._now() - older_than_s
        self.execute(
            "UPDATE devices SET online = 0 WHERE last_seen_at IS NOT NULL AND last_seen_at < ?",
            (cutoff,),
        )

    def save_device_config(self, device_id: str, config_obj: Any) -> None:
        self.execute(
            """
            UPDATE devices
            SET last_config_json = ?, last_config_at = ?, last_seen_at = ?,
                online = 1, updated_at = ?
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
            self.execute(
                """
                UPDATE images SET
                    path = ?, annotated_path = ?, has_ai = ?, detection_count = ?,
                    ai_json = ?, metadata_json = COALESCE(?, metadata_json),
                    trigger_type = COALESCE(?, trigger_type),
                    width = COALESCE(?, width), height = COALESCE(?, height),
                    size_bytes = COALESCE(?, size_bytes), format = COALESCE(?, format),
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
                    row.get("format"),
                    float(created_at),
                    float(created_at),
                    float(created_at),
                    existing["id"],
                ),
            )
            return self.get_image(existing["id"])  # type: ignore

        image_pk = row.get("id") or uuid.uuid4().hex
        self.execute(
            """
            INSERT INTO images(
                id, device_id, image_id, created_at, trigger_type, width, height,
                size_bytes, format, path, annotated_path, has_ai, detection_count,
                ai_json, metadata_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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

    def get_image(self, image_pk: str) -> Optional[dict[str, Any]]:
        return self.fetchone("SELECT * FROM images WHERE id = ?", (image_pk,))

    def list_images(
        self, device_id: Optional[str] = None, limit: int = 50, offset: int = 0
    ) -> list[dict[str, Any]]:
        # Collapse historical duplicates by device image_id (keep newest rowid).
        if device_id:
            return self.fetchall(
                """
                SELECT * FROM images
                WHERE device_id = ?
                  AND (
                    image_id IS NULL OR image_id = '' OR image_id = 'img'
                    OR rowid = (
                      SELECT MAX(rowid) FROM images i2
                      WHERE i2.device_id = images.device_id
                        AND i2.image_id = images.image_id
                    )
                  )
                ORDER BY created_at DESC LIMIT ? OFFSET ?
                """,
                (device_id, limit, offset),
            )
        return self.fetchall(
            """
            SELECT * FROM images
            WHERE image_id IS NULL OR image_id = '' OR image_id = 'img'
               OR rowid = (
                 SELECT MAX(rowid) FROM images i2
                 WHERE i2.device_id = images.device_id
                   AND i2.image_id = images.image_id
               )
            ORDER BY created_at DESC LIMIT ? OFFSET ?
            """,
            (limit, offset),
        )

    # ---------- firmware ----------

    def add_firmware(self, row: dict[str, Any]) -> dict[str, Any]:
        fw_id = row.get("id") or uuid.uuid4().hex
        self.execute(
            """
            INSERT INTO firmware(id, filename, firmware_type, version, size_bytes, sha256, created_at, notes)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                fw_id,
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
        self.execute(
            """
            INSERT INTO commands(
                id, device_id, request_id, cmd, params_json, dispatch_mode,
                retain, status, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                cmd_id,
                row["device_id"],
                row["request_id"],
                row["cmd"],
                row.get("params_json"),
                row["dispatch_mode"],
                1 if row.get("retain") else 0,
                row.get("status") or "queued",
                row.get("created_at", self._now()),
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

    def list_commands(
        self, device_id: Optional[str] = None, limit: int = 50
    ) -> list[dict[str, Any]]:
        if device_id:
            return self.fetchall(
                """
                SELECT * FROM commands WHERE device_id = ?
                ORDER BY created_at DESC LIMIT ?
                """,
                (device_id, limit),
            )
        return self.fetchall(
            "SELECT * FROM commands ORDER BY created_at DESC LIMIT ?", (limit,)
        )

    def list_queued_after_image(self, device_id: str) -> list[dict[str, Any]]:
        return self.fetchall(
            """
            SELECT * FROM commands
            WHERE device_id = ? AND status = 'queued' AND dispatch_mode = 'after_image'
            ORDER BY created_at ASC
            """,
            (device_id,),
        )

    def list_open_retain_commands(self, device_id: str) -> list[dict[str, Any]]:
        """Retain publishes still awaiting a terminal device outcome."""
        return self.fetchall(
            """
            SELECT * FROM commands
            WHERE device_id = ?
              AND retain = 1
              AND status NOT IN ('done', 'failed', 'superseded', 'cancelled')
            ORDER BY created_at DESC
            """,
            (device_id,),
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

    def list_events(self, limit: int = 100) -> list[dict[str, Any]]:
        return self.fetchall(
            "SELECT * FROM events ORDER BY id DESC LIMIT ?", (limit,)
        )
