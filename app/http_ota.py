from __future__ import annotations

import hmac
import json
import logging
import time
import uuid
from typing import Any, Callable, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from .config import settings
from .db import Database

log = logging.getLogger("ne301.http_ota")

PROTO_ID = "ct-ota/1"
VALID_AUTH_TYPES = ("none", "bearer", "basic", "custom")
VALID_POLICY_STATUSES = ("active", "paused", "defer", "none")
VALID_COMP_TYPES = ("app", "web", "fsbl", "wifi", "ai")

DEFAULT_HOTA_SETTINGS: dict[str, Any] = {
    "auth_type": "none",
    "secret": "",
    "rate_limit_429_sec": 0,
    "no_policy_http_204": False,
    "report_progress": True,
    "progress_step_pct": 20,
    "progress_min_interval_sec": 3,
}


def _parse_json_field(raw: Any, fallback: Any) -> Any:
    if raw is None:
        return fallback
    if isinstance(raw, (dict, list)):
        return raw
    try:
        val = json.loads(raw)
        return val if val is not None else fallback
    except Exception:
        return fallback


def _get_hota_settings(db: Database) -> dict[str, Any]:
    raw = db.get_setting("http_ota_settings")
    merged = dict(DEFAULT_HOTA_SETTINGS)
    if raw:
        try:
            obj = json.loads(raw)
            if isinstance(obj, dict):
                merged.update(obj)
        except Exception:
            pass
    if merged.get("auth_type") not in VALID_AUTH_TYPES:
        merged["auth_type"] = "none"
    merged["secret"] = str(merged.get("secret") or "").strip()
    merged["rate_limit_429_sec"] = max(0, min(86400, int(merged.get("rate_limit_429_sec") or 0)))
    merged["no_policy_http_204"] = bool(merged.get("no_policy_http_204", False))
    merged["report_progress"] = bool(merged.get("report_progress", True))
    merged["progress_step_pct"] = max(5, min(50, int(merged.get("progress_step_pct") or 20)))
    merged["progress_min_interval_sec"] = max(
        1, min(60, int(merged.get("progress_min_interval_sec") or 3))
    )
    return merged


def _resolve_public_base_url(request: Request) -> str:
    """Prefer explicitly configured PUBLIC_BASE_URL to prevent Host-header injection
    and reverse-proxy HTTPS->HTTP downgrade; fall back to request origin only if unset."""
    configured = (settings.public_base_url or "").strip()
    if configured:
        return configured.rstrip("/")
    if request.url.netloc:
        return f"{request.url.scheme}://{request.url.netloc}".rstrip("/")
    return ""


def _safe_opt_int(val: Any, field_name: str) -> Optional[int]:
    if val is None or val == "":
        return None
    if isinstance(val, bool):
        raise HTTPException(status_code=400, detail=f"Invalid integer field: {field_name}")
    try:
        return int(val)
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail=f"Invalid integer field: {field_name}")


def _safe_opt_str(val: Any, default: Optional[str] = None) -> Optional[str]:
    if val is None or isinstance(val, (dict, list)):
        return default
    s = str(val).strip()
    return s if s else default


def _coerce_clamped_int(val: Any, fallback: int, lo: int, hi: int) -> int:
    if val is None or isinstance(val, bool) or val == "":
        return fallback
    try:
        return max(lo, min(hi, int(val)))
    except (TypeError, ValueError):
        return fallback


def _verify_device_auth(request: Request, cfg: dict[str, Any]) -> None:
    """Validate CT-OTA/1 Authorization header independently of Admin Console cookies."""
    auth_type = cfg.get("auth_type") or "none"
    secret = cfg.get("secret") or ""
    if auth_type == "none" or not secret:
        return
    hdr = (request.headers.get("authorization") or "").strip()
    if not hdr:
        raise HTTPException(status_code=401, detail="CT-OTA/1 authentication failed")
    if auth_type in ("bearer", "basic"):
        scheme, sep, cred = hdr.partition(" ")
        if not sep or scheme.lower() != auth_type or not hmac.compare_digest(cred.strip(), secret):
            raise HTTPException(status_code=401, detail="CT-OTA/1 authentication failed")
    elif auth_type == "custom":
        if not hmac.compare_digest(hdr, secret):
            raise HTTPException(status_code=401, detail="CT-OTA/1 authentication failed")


def _compare_numeric_version(a: str, b: str) -> int:
    def parse(s: str) -> tuple[int, ...]:
        s = (s or "").strip().lstrip("vV")
        parts: list[int] = []
        for tok in s.split("."):
            digits = ""
            for ch in tok:
                if ch.isdigit():
                    digits += ch
                else:
                    break
            parts.append(int(digits) if digits else 0)
        return tuple(parts or [0])

    pa, pb = parse(a), parse(b)
    n = max(len(pa), len(pb))
    pa += (0,) * (n - len(pa))
    pb += (0,) * (n - len(pb))
    if pa < pb:
        return -1
    if pa > pb:
        return 1
    return 0


def _compare_semver_version(a: str, b: str) -> int:
    core = _compare_numeric_version(a, b)
    if core != 0:
        return core
    da = a.split("-", 1)[1] if "-" in (a or "") else None
    db_s = b.split("-", 1)[1] if "-" in (b or "") else None
    if da is None and db_s is None:
        return 0
    if da is None and db_s is not None:
        return 1
    if da is not None and db_s is None:
        return -1
    return -1 if da < db_s else (1 if da > db_s else 0)


def _compare_version(scheme: str, target: str, current: str) -> int:
    sc = (scheme or "numeric").strip().lower()
    if sc == "semver":
        return _compare_semver_version(target, current)
    if sc == "hash":
        return 0 if (target or "").strip().lower() == (current or "").strip().lower() else 1
    return _compare_numeric_version(target, current)


def _decode_policy(row: dict[str, Any], db: Optional[Database] = None) -> dict[str, Any]:
    out = dict(row)
    out["target_devices"] = _parse_json_field(row.get("target_devices_json"), [])
    out["constraints"] = _parse_json_field(row.get("constraints_json"), {})
    out["policy"] = _parse_json_field(row.get("policy_json"), {})
    pkgs = _parse_json_field(row.get("packages_json"), [])
    if db is not None and isinstance(pkgs, list):
        enriched: list[dict[str, Any]] = []
        for pk in pkgs:
            if not isinstance(pk, dict):
                continue
            item = dict(pk)
            fw_id = str(item.get("firmware_id") or "").strip()
            if fw_id:
                fw_row = db.get_firmware(fw_id)
                if fw_row:
                    ftype = str(fw_row.get("firmware_type") or "app").strip().lower()
                    if ftype in ("ai_1", "ai_2"):
                        ftype = "ai"
                    item["resolved_type"] = ftype
                    item["resolved_version"] = str(fw_row.get("version") or fw_row.get("filename") or "")
                    item["resolved_filename"] = str(fw_row.get("filename") or "")
            enriched.append(item)
        out["packages"] = enriched
    else:
        out["packages"] = pkgs
    return out


def _decode_device(row: dict[str, Any]) -> dict[str, Any]:
    out = dict(row)
    out["components"] = _parse_json_field(row.get("components_json"), {})
    out["capabilities"] = _parse_json_field(row.get("capabilities_json"), {})
    out["last_ota"] = _parse_json_field(row.get("last_ota_json"), None)
    return out


def _policy_matches_device(pol: dict[str, Any], dev: dict[str, Any]) -> bool:
    status = str(pol.get("status") or "paused")
    if status == "paused":
        return False

    targets = pol.get("target_devices") or []
    dev_id = str(dev.get("device_id") or "")
    dev_sn = str(dev.get("sn") or "")
    dev_mac = str(dev.get("mac") or "").replace(":", "").upper()

    if targets:
        matched_target = False
        for t in targets:
            ts = str(t or "").strip()
            if not ts:
                continue
            if ts == "*" or ts == dev_id or (dev_sn and ts == dev_sn):
                matched_target = True
                break
            if dev_mac and ts.replace(":", "").upper() == dev_mac:
                matched_target = True
                break
        if not matched_target:
            return False

    # Note: if explicit target_devices matched, allow mismatched pol['model'] to pass through
    # ONLY when policy.force_manifest_model is True (lets us test device-side 422 model guard!).
    pol_opts = pol.get("policy") or {}
    force_manifest = bool(pol_opts.get("force_manifest_model", False))

    p_model = str(pol.get("model") or "*").strip()
    if p_model and p_model != "*" and not force_manifest:
        if str(dev.get("model") or "").strip().upper() != p_model.upper():
            return False

    p_hw_rev = str(pol.get("hw_rev") or "").strip()
    if p_hw_rev and p_hw_rev != "*" and not force_manifest:
        if str(dev.get("hw_rev") or "").strip().lower() != p_hw_rev.lower():
            return False

    p_variant = str(pol.get("variant") or "").strip()
    if p_variant and p_variant != "*" and not force_manifest:
        if str(dev.get("variant") or "").strip().lower() != p_variant.lower():
            return False

    p_channel = str(pol.get("channel") or "*").strip()
    if p_channel and p_channel != "*":
        if str(dev.get("channel") or "stable").strip().lower() != p_channel.lower():
            return False

    return True


def _resolve_package_entry(
    db: Database,
    pkg_in: dict[str, Any],
    base_url: str,
) -> dict[str, Any]:
    """Build a CT-OTA/1 packages[] object from either firmware_id or raw URL."""
    pkg: dict[str, Any] = {}
    fw_id = str(pkg_in.get("firmware_id") or "").strip()
    fw_row = db.get_firmware(fw_id) if fw_id else None

    comp_type = str(pkg_in.get("type") or (fw_row or {}).get("firmware_type") or "app").strip().lower()
    if comp_type in ("ai_1", "ai_2"):
        comp_type = "ai"
    pkg["type"] = comp_type

    version = str(pkg_in.get("version") or (fw_row or {}).get("version") or "").strip()
    pkg["version"] = version or "0.0.0.0"

    if pkg_in.get("version_scheme"):
        pkg["version_scheme"] = str(pkg_in["version_scheme"])
    if pkg_in.get("format"):
        pkg["format"] = str(pkg_in["format"])
    else:
        pkg["format"] = "otau"
    if pkg_in.get("mode"):
        pkg["mode"] = str(pkg_in["mode"])

    raw_url = str(pkg_in.get("url") or "").strip()
    if raw_url:
        pkg["url"] = raw_url
    elif fw_row:
        pkg["url"] = f"{base_url.rstrip('/')}/api/firmware/{fw_row['id']}/download"
    else:
        pkg["url"] = ""

    size_val = pkg_in.get("size")
    if size_val is None and fw_row:
        size_val = fw_row.get("size_bytes")
    if size_val is not None:
        try:
            sz_int = int(size_val)
            if sz_int > 0:
                pkg["size"] = sz_int
        except (TypeError, ValueError):
            pass

    sha_val = str(pkg_in.get("sha256") if pkg_in.get("sha256") is not None else ((fw_row or {}).get("sha256") or "")).strip()
    if sha_val:
        pkg["sha256"] = sha_val

    if "reboot" in pkg_in and pkg_in["reboot"] is not None:
        pkg["reboot"] = bool(pkg_in["reboot"])
    if "auth_inherit" in pkg_in and pkg_in["auth_inherit"] is not None:
        pkg["auth_inherit"] = bool(pkg_in["auth_inherit"])
    if "allow_downgrade" in pkg_in and pkg_in["allow_downgrade"] is not None:
        pkg["allow_downgrade"] = bool(pkg_in["allow_downgrade"])
    if pkg_in.get("min_version"):
        pkg["min_version"] = str(pkg_in["min_version"])
    if pkg_in.get("max_version"):
        pkg["max_version"] = str(pkg_in["max_version"])
    return pkg


class HttpOtaSettingsUpdate(BaseModel):
    auth_type: Optional[str] = None
    secret: Optional[str] = None
    rate_limit_429_sec: Optional[int] = None
    no_policy_http_204: Optional[bool] = None
    report_progress: Optional[bool] = None
    progress_step_pct: Optional[int] = None
    progress_min_interval_sec: Optional[int] = None


class HttpOtaPolicyUpsert(BaseModel):
    release_id: Optional[str] = None
    name: str = ""
    model: str = "*"
    hw_rev: str = ""
    variant: str = ""
    channel: str = "stable"
    target_devices: list[str] = Field(default_factory=list)
    status: str = "active"
    priority: int = 100
    next_check_sec: int = 0
    jitter_sec: int = 0
    constraints: dict[str, Any] = Field(default_factory=dict)
    policy: dict[str, Any] = Field(default_factory=dict)
    packages: list[dict[str, Any]] = Field(default_factory=list)
    notes: str = ""


def create_http_ota_router(
    get_db: Callable[[], Database],
    require_auth_dep: Any,
    broadcast_event: Callable[[dict[str, Any]], None],
) -> APIRouter:
    router = APIRouter()

    # ==================== Device Public CT-OTA/1 Endpoints ====================

    @router.post("/api/v1/ota/check")
    async def device_ota_check(request: Request):
        db = get_db()
        cfg = _get_hota_settings(db)
        _verify_device_auth(request, cfg)

        try:
            body = await request.json()
        except Exception:
            raise HTTPException(status_code=400, detail="Invalid JSON body")
        if not isinstance(body, dict):
            raise HTTPException(status_code=400, detail="JSON body must be an object")

        proto = str(body.get("proto") or "").strip().lower()
        if proto != PROTO_ID:
            raise HTTPException(status_code=400, detail=f"Unsupported proto: {proto}")

        req_id = _safe_opt_str(body.get("req_id")) or f"srv-{uuid.uuid4().hex[:10]}"
        trigger = _safe_opt_str(body.get("trigger"), "scheduled") or "scheduled"
        dev = body.get("device") if isinstance(body.get("device"), dict) else {}
        comps = body.get("components") if isinstance(body.get("components"), dict) else {}
        caps = body.get("capabilities") if isinstance(body.get("capabilities"), dict) else {}
        last_ota = body.get("last_ota") if isinstance(body.get("last_ota"), dict) else None
        dev_model = _safe_opt_str(dev.get("model"))
        dev_hw_rev = _safe_opt_str(dev.get("hw_rev"))
        dev_variant = _safe_opt_str(dev.get("variant"))
        dev_sn = _safe_opt_str(dev.get("sn"))
        dev_mac = _safe_opt_str(dev.get("mac"))
        dev_channel = _safe_opt_str(dev.get("channel"), "stable") or "stable"
        dev_connectivity = _safe_opt_str(dev.get("connectivity"))
        dev_power = _safe_opt_str(dev.get("power"))
        dev_battery_pct = _safe_opt_int(dev.get("battery_pct"), "device.battery_pct")
        dev_net_type = _safe_opt_str(dev.get("net_type"))
        dev_uptime_s = _safe_opt_int(dev.get("uptime_s"), "device.uptime_s")
        device_id = _safe_opt_str(dev.get("device_id")) or dev_sn or dev_mac or "unknown"
        now_ts = int(time.time())

        # Optional server-side 429 rate-limit testing knob
        rl_sec = int(cfg.get("rate_limit_429_sec") or 0)
        if rl_sec > 0:
            db.upsert_http_ota_device(
                {
                    "device_id": device_id,
                    "model": dev_model,
                    "hw_rev": dev_hw_rev,
                    "variant": dev_variant,
                    "sn": dev_sn,
                    "mac": dev_mac,
                    "channel": dev_channel,
                    "connectivity": dev_connectivity,
                    "power": dev_power,
                    "battery_pct": dev_battery_pct,
                    "net_type": dev_net_type,
                    "uptime_s": dev_uptime_s,
                    "time_synced": 1 if dev.get("time_synced") else 0,
                    "components_json": json.dumps(comps, ensure_ascii=False),
                    "capabilities_json": json.dumps(caps, ensure_ascii=False),
                    "last_ota_json": json.dumps(last_ota, ensure_ascii=False) if last_ota else None,
                    "last_check_at": float(now_ts),
                    "last_trigger": trigger,
                    "last_action": f"429_defer({rl_sec}s)",
                    "last_release_id": None,
                }
            )
            db.add_http_ota_audit_log(
                {
                    "device_ts": now_ts,
                    "req_id": req_id,
                    "device_id": device_id,
                    "model": dev_model,
                    "release_id": "",
                    "phase": "check_429",
                    "success": True,
                    "code": 429,
                    "message": f"Rate limited (Retry-After: {rl_sec}s, trigger={trigger})",
                }
            )
            broadcast_event(
                {
                    "kind": "http_ota",
                    "device_id": device_id,
                    "summary": f"HTTP OTA check {device_id} ({trigger}) -> 429 Retry-After {rl_sec}s",
                    "ts": time.time(),
                }
            )
            return JSONResponse(
                status_code=429,
                content={"proto": PROTO_ID, "req_id": req_id, "detail": "Too Many Requests"},
                headers={"Retry-After": str(rl_sec)},
            )

        # Match highest-priority non-paused policy
        policies = [_decode_policy(r) for r in db.list_http_ota_policies()]
        matched: Optional[dict[str, Any]] = None
        for pol in policies:
            if _policy_matches_device(pol, dev):
                matched = pol
                break

        base_url = _resolve_public_base_url(request)
        report_url = f"{base_url}/api/v1/ota/report" if base_url else "/api/v1/ota/report"

        action = "none"
        release_id = ""
        resp_obj: Optional[dict[str, Any]] = None

        if matched is None:
            action = "204_none" if cfg.get("no_policy_http_204") else "none"
            if not cfg.get("no_policy_http_204"):
                resp_obj = {
                    "proto": PROTO_ID,
                    "req_id": req_id,
                    "server_time": now_ts,
                    "action": "none",
                }
        else:
            release_id = matched["release_id"]
            st = matched.get("status") or "active"
            pol_opts = matched.get("policy") or {}

            if st == "defer":
                action = "defer"
                defer_sec = max(60, int(matched.get("next_check_sec") or 180))
                resp_policy: dict[str, Any] = {"next_check_sec": defer_sec}
                if int(matched.get("jitter_sec") or 0) > 0:
                    resp_policy["jitter_sec"] = int(matched["jitter_sec"])
                resp_obj = {
                    "proto": PROTO_ID,
                    "req_id": req_id,
                    "server_time": now_ts,
                    "release_id": release_id,
                    "action": "defer",
                    "policy": resp_policy,
                }
            elif st == "none":
                action = "none"
                resp_obj = {
                    "proto": PROTO_ID,
                    "req_id": req_id,
                    "server_time": now_ts,
                    "release_id": release_id,
                    "action": "none",
                }
                if int(matched.get("next_check_sec") or 0) > 0:
                    resp_obj["policy"] = {"next_check_sec": int(matched["next_check_sec"])}
            else:
                # status == 'active'
                resolved_pkgs = [
                    _resolve_package_entry(db, p, base_url)
                    for p in (matched.get("packages") or [])
                    if isinstance(p, dict)
                ]
                resolved_pkgs = [p for p in resolved_pkgs if p.get("url")]

                # Filter out already-at-same-version unless allow_same_in_manifest is set (for device skip testing)
                keep_all = bool(pol_opts.get("always_return_packages", False))
                filtered_pkgs: list[dict[str, Any]] = []
                for p in resolved_pkgs:
                    if keep_all:
                        filtered_pkgs.append(p)
                        continue
                    ptype = p["type"]
                    c_raw = comps.get(ptype)
                    if not isinstance(c_raw, dict) and ptype == "fsbl":
                        c_raw = comps.get("bootloader")
                    elif not isinstance(c_raw, dict) and ptype == "bootloader":
                        c_raw = comps.get("fsbl")
                    c_info = c_raw if isinstance(c_raw, dict) else {}
                    cur_ver = str(c_info.get("version") or "")
                    v_scheme = str(p.get("version_scheme") or "numeric")
                    if cur_ver and p.get("version") and _compare_version(v_scheme, p["version"], cur_ver) == 0:
                        continue
                    filtered_pkgs.append(p)

                if not filtered_pkgs:
                    action = "none"
                    resp_obj = {
                        "proto": PROTO_ID,
                        "req_id": req_id,
                        "server_time": now_ts,
                        "release_id": release_id,
                        "action": "none",
                    }
                else:
                    action = "upgrade"
                    resp_policy = {
                        "report_url": pol_opts.get("report_url") or report_url,
                        "report_progress": bool(
                            pol_opts.get("report_progress")
                            if "report_progress" in pol_opts
                            else cfg.get("report_progress", True)
                        ),
                        "progress_step_pct": _coerce_clamped_int(
                            pol_opts.get("progress_step_pct"),
                            int(cfg.get("progress_step_pct") or 20),
                            5,
                            50,
                        ),
                        "progress_min_interval_sec": _coerce_clamped_int(
                            pol_opts.get("progress_min_interval_sec"),
                            int(cfg.get("progress_min_interval_sec") or 3),
                            1,
                            60,
                        ),
                    }
                    if int(matched.get("next_check_sec") or 0) > 0:
                        resp_policy["next_check_sec"] = int(matched["next_check_sec"])
                    if int(matched.get("jitter_sec") or 0) > 0:
                        resp_policy["jitter_sec"] = int(matched["jitter_sec"])

                    resp_obj = {
                        "proto": PROTO_ID,
                        "req_id": req_id,
                        "server_time": now_ts,
                        "release_id": release_id,
                        "action": "upgrade",
                        "policy": resp_policy,
                        "packages": filtered_pkgs,
                    }
                    p_model = str(matched.get("model") or "*").strip()
                    if p_model and p_model != "*":
                        resp_obj["model"] = p_model
                    p_hw_rev = str(matched.get("hw_rev") or "").strip()
                    if p_hw_rev and p_hw_rev != "*":
                        resp_obj["hw_rev"] = p_hw_rev
                    p_variant = str(matched.get("variant") or "").strip()
                    if p_variant and p_variant != "*":
                        resp_obj["variant"] = p_variant
                    cons = matched.get("constraints") or {}
                    clean_cons = {k: v for k, v in cons.items() if v is not None and v != "" and v != []}
                    if clean_cons:
                        resp_obj["constraints"] = clean_cons

        db.upsert_http_ota_device(
            {
                "device_id": device_id,
                "model": dev_model,
                "hw_rev": dev_hw_rev,
                "variant": dev_variant,
                "sn": dev_sn,
                "mac": dev_mac,
                "channel": dev_channel,
                "connectivity": dev_connectivity,
                "power": dev_power,
                "battery_pct": dev_battery_pct,
                "net_type": dev_net_type,
                "uptime_s": dev_uptime_s,
                "time_synced": 1 if dev.get("time_synced") else 0,
                "components_json": json.dumps(comps, ensure_ascii=False),
                "capabilities_json": json.dumps(caps, ensure_ascii=False),
                "last_ota_json": json.dumps(last_ota, ensure_ascii=False) if last_ota else None,
                "last_check_at": float(now_ts),
                "last_trigger": trigger,
                "last_action": action,
                "last_release_id": release_id,
            }
        )
        db.add_http_ota_audit_log(
            {
                "device_ts": now_ts,
                "req_id": req_id,
                "device_id": device_id,
                "model": dev_model,
                "release_id": release_id,
                "phase": f"check:{action}",
                "success": True,
                "code": 204 if resp_obj is None else 200,
                "message": f"trigger={trigger} channel={dev_channel} conn={dev_connectivity or '?'}",
                "raw_json": json.dumps({"request": body, "response": resp_obj}, ensure_ascii=False),
            }
        )
        broadcast_event(
            {
                "kind": "http_ota",
                "device_id": device_id,
                "summary": f"HTTP OTA check {device_id} ({trigger}) -> {action} {release_id}".strip(),
                "ts": time.time(),
            }
        )

        if resp_obj is None:
            return Response(status_code=204)
        return JSONResponse(status_code=200, content=resp_obj)

    @router.post("/api/v1/ota/report")
    async def device_ota_report(request: Request):
        db = get_db()
        cfg = _get_hota_settings(db)
        _verify_device_auth(request, cfg)

        try:
            body = await request.json()
        except Exception:
            raise HTTPException(status_code=400, detail="Invalid JSON body")
        if not isinstance(body, dict):
            raise HTTPException(status_code=400, detail="JSON body must be an object")

        proto = str(body.get("proto") or "").strip().lower()
        if proto and proto != PROTO_ID:
            raise HTTPException(status_code=400, detail=f"Unsupported proto: {proto}")

        device_id = _safe_opt_str(body.get("device_id"), "unknown") or "unknown"
        phase = _safe_opt_str(body.get("phase"), "unknown") or "unknown"
        release_id = _safe_opt_str(body.get("release_id"), "") or ""
        fw_type = _safe_opt_str(body.get("type"), "") or ""
        from_ver = _safe_opt_str(body.get("from_version"), "") or ""
        to_ver = _safe_opt_str(body.get("to_version"), "") or ""
        rpt_req_id = _safe_opt_str(body.get("req_id"))
        rpt_model = _safe_opt_str(body.get("model"))
        percent = _safe_opt_int(body.get("percent"), "percent")
        code = _safe_opt_int(body.get("code"), "code")
        pkg_index = _safe_opt_int(body.get("pkg_index"), "pkg_index")
        pkg_total = _safe_opt_int(body.get("pkg_total"), "pkg_total")
        bytes_done = _safe_opt_int(body.get("bytes_done"), "bytes_done")
        bytes_total = _safe_opt_int(body.get("bytes_total"), "bytes_total")
        device_ts = _safe_opt_int(body.get("ts"), "ts")
        success = bool(body.get("success", True))
        msg = _safe_opt_str(body.get("message"), "") or ""

        row = db.add_http_ota_audit_log(
            {
                "device_ts": device_ts,
                "req_id": rpt_req_id,
                "device_id": device_id,
                "model": rpt_model,
                "release_id": release_id,
                "pkg_index": pkg_index,
                "pkg_total": pkg_total,
                "fw_type": fw_type,
                "from_version": from_ver,
                "to_version": to_ver,
                "phase": phase,
                "percent": percent,
                "bytes_done": bytes_done,
                "bytes_total": bytes_total,
                "success": success,
                "code": code,
                "message": msg,
                "raw_json": json.dumps(body, ensure_ascii=False),
            }
        )

        # Update device's last_ota snapshot
        last_ota_snap = {
            "release_id": release_id,
            "type": fw_type,
            "from_version": from_ver,
            "to_version": to_ver,
            "phase": phase,
            "percent": percent,
            "success": success,
            "code": code,
            "message": msg,
            "ts": device_ts or int(time.time()),
        }
        db.upsert_http_ota_device(
            {
                "device_id": device_id,
                "model": rpt_model,
                "last_ota_json": json.dumps(last_ota_snap, ensure_ascii=False),
                "last_release_id": release_id or None,
            }
        )

        pct_str = f" {percent}%" if percent is not None else ""
        broadcast_event(
            {
                "kind": "http_ota",
                "device_id": device_id,
                "summary": f"HTTP OTA {device_id} [{fw_type or '-'}] {phase}{pct_str} (code={code}) {msg}".strip(),
                "payload": row,
                "ts": time.time(),
            }
        )
        return {"ok": True, "proto": PROTO_ID, "id": row.get("id")}

    # ==================== Admin Console Management Endpoints ====================

    @router.get("/api/http-ota/settings")
    async def admin_get_hota_settings(request: Request, _: Any = Depends(require_auth_dep)):
        db = get_db()
        cfg = _get_hota_settings(db)
        base_url = _resolve_public_base_url(request)
        return {
            **cfg,
            "check_url": f"{base_url}/api/v1/ota/check",
            "report_url": f"{base_url}/api/v1/ota/report",
        }

    @router.put("/api/http-ota/settings")
    async def admin_put_hota_settings(
        body: HttpOtaSettingsUpdate,
        request: Request,
        _: Any = Depends(require_auth_dep),
    ):
        db = get_db()
        cfg = _get_hota_settings(db)
        if body.auth_type is not None:
            if body.auth_type not in VALID_AUTH_TYPES:
                raise HTTPException(400, f"Invalid auth_type: {body.auth_type}")
            cfg["auth_type"] = body.auth_type
        if body.secret is not None:
            cfg["secret"] = body.secret.replace("\r", "").replace("\n", "").strip()
        if cfg["auth_type"] != "none" and not cfg["secret"]:
            raise HTTPException(400, "启用鉴权时密钥不能为空")
        if body.rate_limit_429_sec is not None:
            cfg["rate_limit_429_sec"] = max(0, min(86400, int(body.rate_limit_429_sec)))
        if body.no_policy_http_204 is not None:
            cfg["no_policy_http_204"] = bool(body.no_policy_http_204)
        if body.report_progress is not None:
            cfg["report_progress"] = bool(body.report_progress)
        if body.progress_step_pct is not None:
            cfg["progress_step_pct"] = max(5, min(50, int(body.progress_step_pct)))
        if body.progress_min_interval_sec is not None:
            cfg["progress_min_interval_sec"] = max(1, min(60, int(body.progress_min_interval_sec)))
        db.set_setting("http_ota_settings", json.dumps(cfg, ensure_ascii=False))
        base_url = _resolve_public_base_url(request)
        return {
            **cfg,
            "check_url": f"{base_url}/api/v1/ota/check",
            "report_url": f"{base_url}/api/v1/ota/report",
        }

    @router.get("/api/http-ota/devices")
    async def admin_list_hota_devices(_: Any = Depends(require_auth_dep)):
        db = get_db()
        return {"items": [_decode_device(r) for r in db.list_http_ota_devices()]}

    @router.delete("/api/http-ota/devices/{device_id:path}")
    async def admin_delete_hota_device(device_id: str, _: Any = Depends(require_auth_dep)):
        db = get_db()
        db.delete_http_ota_device(device_id)
        return {"ok": True}

    @router.get("/api/http-ota/policies")
    async def admin_list_hota_policies(_: Any = Depends(require_auth_dep)):
        db = get_db()
        return {"items": [_decode_policy(r, db=db) for r in db.list_http_ota_policies()]}

    @router.post("/api/http-ota/policies")
    async def admin_upsert_hota_policy(
        body: HttpOtaPolicyUpsert,
        _: Any = Depends(require_auth_dep),
    ):
        db = get_db()
        if body.status not in VALID_POLICY_STATUSES:
            raise HTTPException(400, f"Invalid status: {body.status}")
        rid = (body.release_id or "").strip() or f"rel-{time.strftime('%Y%m%d')}-{uuid.uuid4().hex[:6]}"
        if "/" in rid or "\\" in rid:
            raise HTTPException(400, "release_id 不能包含斜杠 '/' 或 '\\'")

        clean_pkgs: list[dict[str, Any]] = []
        for pk in (body.packages or []):
            if not isinstance(pk, dict):
                continue
            item = {k: v for k, v in pk.items() if not k.startswith("resolved_")}
            raw_url = str(item.get("url") or "").strip()
            fw_id = str(item.get("firmware_id") or "").strip()
            if raw_url:
                low = raw_url.lower()
                if not (low.startswith("http://") or low.startswith("https://") or raw_url.startswith("/")):
                    raise HTTPException(400, f"固件下载链接须以 http://、https:// 或 / 开头: {raw_url}")
            if fw_id and not db.get_firmware(fw_id):
                raise HTTPException(400, f"固件库中未找到指定固件: {fw_id}")
            if raw_url or fw_id:
                clean_pkgs.append(item)

        if body.status == "active" and not clean_pkgs:
            raise HTTPException(400, "active 策略必须至少包含一个固件包（选择固件库固件或填写外部链接）")

        row = db.upsert_http_ota_policy(
            {
                "release_id": rid,
                "name": body.name.strip() or rid,
                "model": body.model.strip() or "*",
                "hw_rev": body.hw_rev.strip(),
                "variant": body.variant.strip(),
                "channel": body.channel.strip() or "stable",
                "target_devices": [str(x).strip() for x in body.target_devices if str(x).strip()],
                "status": body.status,
                "priority": body.priority,
                "next_check_sec": max(0, int(body.next_check_sec)),
                "jitter_sec": max(0, int(body.jitter_sec)),
                "constraints": body.constraints or {},
                "policy": body.policy or {},
                "packages": clean_pkgs,
                "notes": body.notes.strip(),
            }
        )
        broadcast_event(
            {
                "kind": "http_ota",
                "summary": f"HTTP OTA policy saved: {rid} ({body.status})",
                "ts": time.time(),
            }
        )
        return _decode_policy(row, db=db)

    @router.delete("/api/http-ota/policies/{release_id}")
    async def admin_delete_hota_policy(release_id: str, _: Any = Depends(require_auth_dep)):
        db = get_db()
        db.delete_http_ota_policy(release_id)
        broadcast_event(
            {
                "kind": "http_ota",
                "summary": f"HTTP OTA policy deleted: {release_id}",
                "ts": time.time(),
            }
        )
        return {"ok": True}

    @router.get("/api/http-ota/logs")
    async def admin_list_hota_logs(
        device_id: Optional[str] = None,
        release_id: Optional[str] = None,
        phase: Optional[str] = None,
        limit: int = Query(50, ge=1, le=200),
        offset: int = Query(0, ge=0),
        _: Any = Depends(require_auth_dep),
    ):
        db = get_db()
        return db.query_http_ota_audit_logs(
            device_id=device_id,
            release_id=release_id,
            phase=phase,
            limit=limit,
            offset=offset,
        )

    @router.delete("/api/http-ota/logs")
    async def admin_clear_hota_logs(
        device_id: Optional[str] = None,
        _: Any = Depends(require_auth_dep),
    ):
        db = get_db()
        db.clear_http_ota_audit_logs(device_id=device_id)
        return {"ok": True}

    return router
