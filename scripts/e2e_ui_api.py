#!/usr/bin/env python3
"""Smoke: health/settings + config/capture against live device via mgr API."""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.request

BASE = "http://127.0.0.1:8080"
DEV = "http://192.168.20.1"
AUTH_HEADER = "Basic " + __import__("base64").b64encode(b"admin:hicamthink").decode()


def req(url: str, method: str = "GET", data=None, headers=None, timeout: float = 30):
    h = dict(headers or {})
    body = None
    if data is not None:
        body = json.dumps(data).encode()
        h.setdefault("Content-Type", "application/json")
    r = urllib.request.Request(url, data=body, headers=h, method=method)
    try:
        with urllib.request.urlopen(r, timeout=timeout) as resp:
            raw = resp.read().decode()
            return resp.status, json.loads(raw) if raw else {}
    except urllib.error.HTTPError as e:
        raw = e.read().decode()
        try:
            j = json.loads(raw)
        except Exception:
            j = {"detail": raw}
        return e.code, j


def ok(name: str, cond: bool, detail: str = "") -> bool:
    print(("PASS" if cond else "FAIL"), name, detail)
    return cond


def main() -> None:
    st, h = req(BASE + "/api/health")
    ok("health", st == 200 and h.get("mqtt_connected") is True, str(h))

    st, s = req(BASE + "/api/settings")
    ok("settings get", st == 200 and "public_base_url" in s, str(s)[:120])

    # ensure device mqtt
    st, cfg = req(DEV + "/api/v1/apps/mqtt/config", headers={"Authorization": AUTH_HEADER})
    connected = (cfg.get("data") or {}).get("status", {}).get("connected")
    if not connected:
        req(
            DEV + "/api/v1/apps/mqtt/connect",
            method="POST",
            data={},
            headers={"Authorization": AUTH_HEADER},
        )
        time.sleep(3)

    st, items = req(BASE + "/api/devices")
    devs = items.get("items") or []
    dev = next((d for d in devs if d.get("mac_suffix") == "281991"), None)
    if not dev:
        st, dev = req(
            BASE + "/api/devices",
            method="POST",
            data={
                "name": "NE301 Lab",
                "mac_suffix": "281991",
                "dispatch_mode": "immediate",
                "qos": 1,
            },
        )
    else:
        st, dev = req(
            BASE + f"/api/devices/{dev['id']}",
            method="PATCH",
            data={"dispatch_mode": "immediate"},
        )
    did = dev["id"]
    ok("device ready", bool(did), did)

    st, r = req(
        BASE + f"/api/devices/{did}/config/fetch",
        method="POST",
        data={"dispatch_mode": "immediate"},
    )
    print("config_fetch", st, r.get("command", {}).get("status"))
    got = False
    for _ in range(40):
        time.sleep(1)
        st, c = req(BASE + f"/api/devices/{did}/config")
        if c.get("config"):
            got = True
            break
    ok("config cached for UI", got)

    st, r = req(
        BASE + f"/api/devices/{did}/commands",
        method="POST",
        data={
            "cmd": "capture",
            "params": {"enable_ai": True},
            "dispatch_mode": "immediate",
        },
    )
    img = False
    for _ in range(60):
        time.sleep(1)
        st, imgs = req(BASE + f"/api/images?device_id={did}&limit=3")
        if imgs.get("items"):
            img = True
            print("image", imgs["items"][0].get("id"), "det", imgs["items"][0].get("detection_count"))
            break
    ok("capture image for gallery", img)

    # page loads
    with urllib.request.urlopen(BASE + "/", timeout=10) as resp:
        html = resp.read().decode("utf-8", "replace")
    ok("index has design tokens", "light-primary" in html and "app.js" in html)
    with urllib.request.urlopen(BASE + "/static/app.js", timeout=10) as resp:
        js = resp.read().decode("utf-8", "replace")
    ok("app.js has tabs", "概览与控制" in js and "配置管理" in js and "固件与 OTA" in js)


if __name__ == "__main__":
    main()
