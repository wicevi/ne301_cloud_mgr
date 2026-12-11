#!/usr/bin/env python3
"""Verify after_image dispatch: queue cmd, then capture flushes it."""

from __future__ import annotations

import json
import time
import urllib.request

BASE = "http://127.0.0.1:8080"
DID = "8e09461a40c04c4098f7cbade58c535d"


def get(url: str) -> dict:
    with urllib.request.urlopen(url, timeout=30) as r:
        return json.loads(r.read().decode())


def post(url: str, payload: dict) -> dict:
    body = json.dumps(payload).encode()
    req = urllib.request.Request(
        url, data=body, headers={"Content-Type": "application/json"}, method="POST"
    )
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read().decode())


def main() -> None:
    # wait device mqtt again after OTA reboot
    for i in range(60):
        h = get(BASE + "/api/health")
        d = get(BASE + f"/api/devices/{DID}")
        if h.get("mqtt_connected") and d.get("online"):
            break
        time.sleep(2)
    print("device online", d.get("software_version"), d.get("last_seen_at"))

    q = post(
        f"{BASE}/api/devices/{DID}/commands",
        {"cmd": "config_report", "dispatch_mode": "after_image"},
    )
    print("queued", q["status"], q["request_id"])
    assert q["status"] == "queued", q

    cap = post(
        f"{BASE}/api/devices/{DID}/commands",
        {
            "cmd": "capture",
            "params": {"enable_ai": False},
            "dispatch_mode": "immediate",
        },
    )
    print("capture", cap["status"], cap["request_id"])

    flushed = False
    for i in range(90):
        time.sleep(1)
        cmds = get(f"{BASE}/api/devices/{DID}/commands?limit=20")["items"]
        row = next((c for c in cmds if c["request_id"] == q["request_id"]), None)
        cfg = get(f"{BASE}/api/devices/{DID}/config")
        if row and row["status"] in ("sent", "acked", "done", "progress"):
            print("flushed status", row["status"], "at", i)
            flushed = True
            if row["status"] == "done" or cfg.get("config"):
                break
    print("PASS after_image" if flushed else "FAIL after_image")
    # retain clear smoke
    post(f"{BASE}/api/devices/{DID}/clear-retain", {})
    print("PASS clear_retain")


if __name__ == "__main__":
    main()
