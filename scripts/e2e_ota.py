#!/usr/bin/env python3
from __future__ import annotations

import json
import os
import time
import urllib.request
import uuid

BASE = "http://127.0.0.1:8080"
DID = "8e09461a40c04c4098f7cbade58c535d"
FW = r"E:\stm_workspace\ne301\build\ne301_App_signed_v4.3.2.53_pkg.bin"


def multipart(url: str, fields: dict, files: dict) -> dict:
    boundary = "----bound" + uuid.uuid4().hex
    body = b""
    for k, v in fields.items():
        body += (
            f"--{boundary}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n"
        ).encode()
    for name, path in files.items():
        data = open(path, "rb").read()
        fname = os.path.basename(path)
        body += (
            f"--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"; "
            f"filename=\"{fname}\"\r\nContent-Type: application/octet-stream\r\n\r\n"
        ).encode() + data + b"\r\n"
    body += f"--{boundary}--\r\n".encode()
    req = urllib.request.Request(
        url,
        data=body,
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=120) as resp:
        return json.loads(resp.read().decode())


def get_json(url: str) -> dict:
    with urllib.request.urlopen(url, timeout=30) as resp:
        return json.loads(resp.read().decode())


def post_json(url: str, payload: dict) -> dict:
    body = json.dumps(payload).encode()
    req = urllib.request.Request(
        url, data=body, headers={"Content-Type": "application/json"}, method="POST"
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.loads(resp.read().decode())


def main() -> None:
    fw = multipart(
        BASE + "/api/firmware",
        {"firmware_type": "app", "version": "4.3.2.53", "notes": "e2e"},
        {"file": FW},
    )
    print("uploaded", fw["id"], fw["size_bytes"])

    url2 = f"http://192.168.20.2:8080/api/firmware/{fw['id']}/download"
    with urllib.request.urlopen(url2, timeout=30) as r:
        print("lan download ok", r.status, r.headers.get("content-length"))

    ota = post_json(
        f"{BASE}/api/devices/{DID}/ota",
        {
            "firmware_id": fw["id"],
            "firmware_type": "app",
            "dispatch_mode": "immediate",
        },
    )
    print("ota cmd", ota["command"]["status"], ota["download_url"])
    rid = ota["command"]["request_id"]

    done = False
    for i in range(360):
        time.sleep(2)
        cmds = get_json(f"{BASE}/api/devices/{DID}/commands?limit=20")["items"]
        row = next((c for c in cmds if c.get("request_id") == rid), None)
        if not row:
            continue
        ack = row.get("ack_json") or ""
        st = row.get("status")
        if i % 5 == 0:
            print(f"[{i*2}s] status={st} ack={ack[:180]}")
        if st in ("done", "failed") or "boot_confirmed" in ack or '"phase": "failed"' in ack:
            print("FINAL", st, ack[:400])
            done = True
            break
    print("OTA_DONE" if done else "OTA_TIMEOUT")
    print("FW_ID", fw["id"])


if __name__ == "__main__":
    main()
