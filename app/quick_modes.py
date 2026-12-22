from __future__ import annotations

import copy
import json
import re
from typing import Any, Optional

_ICON_RE = re.compile(r"^[a-z0-9_]{1,40}$")
_VALID_CONN = {"always_online", "sleep_wakeup"}

NE301_QUICK_MODES: list[dict[str, Any]] = [
    {
        "id": "full_speed",
        "label": "切换全速模式",
        "icon": "bolt",
        "target_connectivity": "always_online",
        "cmd": "config_set",
        "params": {
            "config": {
                "power_mode_config": {"current_mode": 1, "default_mode": 1}
            }
        },
        "confirm": "将下发全速模式配置（power_mode_config: current_mode=1, default_mode=1）。设备收到后将清除唤醒标志并立即重启进入全速常连模式（若当前正处于深睡，将在下次唤醒收到指令后立即执行），确认下发？",
    },
    {
        "id": "low_power",
        "label": "切换低功耗模式",
        "icon": "battery_saver",
        "target_connectivity": "sleep_wakeup",
        "cmd": "config_set",
        "params": {
            "config": {
                "power_mode_config": {"current_mode": 0, "default_mode": 0}
            }
        },
        "confirm": "将下发低功耗模式配置（power_mode_config: current_mode=0, default_mode=0）。切换后设备可进入低功耗休眠，下发前请确认已配置定时抓拍或唤醒触发条件，确认下发？",
    },
]

QUICK_MODE_TEMPLATES: dict[str, dict[str, Any]] = {
    "ne301": {
        "name": "NE301 默认（power_mode_config）",
        "description": "适用于 NE301（通过 power_mode_config.current_mode / default_mode 切换全速与低功耗）",
        "modes": NE301_QUICK_MODES,
    },
    "generic_config": {
        "name": "通用配置字段模板（config_set）",
        "description": "适用于通过 config_set 修改自定义字段切换模式的设备，请按实际协议修改字段名和值",
        "modes": [
            {
                "id": "always_on",
                "label": "切换常连模式",
                "icon": "bolt",
                "target_connectivity": "always_online",
                "cmd": "config_set",
                "params": {"config": {"work_mode": "always_online"}},
                "confirm": "确认下发常连模式配置？",
            },
            {
                "id": "low_power",
                "label": "切换低功耗模式",
                "icon": "battery_saver",
                "target_connectivity": "sleep_wakeup",
                "cmd": "config_set",
                "params": {"config": {"work_mode": "sleep_wakeup"}},
                "confirm": "确认下发低功耗模式配置？",
            },
        ],
    },
    "custom_cmd": {
        "name": "自定义指令模板（独立 cmd）",
        "description": "适用于使用独立指令名（而非 config_set）切换工作模式的设备",
        "modes": [
            {
                "id": "active",
                "label": "进入常连调试",
                "icon": "bolt",
                "target_connectivity": "always_online",
                "cmd": "set_mode",
                "params": {"mode": "active"},
                "confirm": "确认向设备发送 set_mode(active)？",
            },
            {
                "id": "sleep_mode",
                "label": "恢复低功耗",
                "icon": "battery_saver",
                "target_connectivity": "sleep_wakeup",
                "cmd": "set_mode",
                "params": {"mode": "low_power"},
                "confirm": "确认向设备发送 set_mode(low_power)？",
            },
        ],
    },
}


def normalize_quick_modes(raw: Any) -> list[dict[str, Any]]:
    """Validate and normalize a quick_modes descriptor list."""
    if not isinstance(raw, list):
        raise ValueError("quick_modes must be a JSON array")
    if len(raw) > 8:
        raise ValueError("quick_modes supports at most 8 items")
    out: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for idx, item in enumerate(raw):
        if not isinstance(item, dict):
            raise ValueError(f"quick_modes[{idx}] must be an object")
        label = str(item.get("label") or "").strip()
        cmd = str(item.get("cmd") or "").strip()
        if not label or len(label) > 40:
            raise ValueError(f"quick_modes[{idx}].label is required (1..40 chars)")
        if not cmd or len(cmd) > 48:
            raise ValueError(f"quick_modes[{idx}].cmd is required (1..48 chars)")
        raw_id = str(item.get("id") or f"mode_{idx + 1}").strip()
        if not raw_id or len(raw_id) > 40:
            raw_id = f"mode_{idx + 1}"
        while raw_id in seen_ids:
            raw_id = f"{raw_id}_{idx + 1}"
        seen_ids.add(raw_id)

        params = item.get("params")
        if params is not None and not isinstance(params, dict):
            raise ValueError(f"quick_modes[{idx}].params must be an object or null")

        target_conn = item.get("target_connectivity")
        if target_conn is not None:
            tc = str(target_conn).strip().lower()
            target_conn = tc if tc in _VALID_CONN else None

        icon = str(item.get("icon") or "").strip().lower()
        if not _ICON_RE.match(icon):
            icon = (
                "bolt"
                if target_conn == "always_online"
                else ("battery_saver" if target_conn == "sleep_wakeup" else "tune")
            )

        confirm = str(item.get("confirm") or "").strip()[:300]
        entry: dict[str, Any] = {
            "id": raw_id,
            "label": label,
            "icon": icon,
            "cmd": cmd,
            "params": copy.deepcopy(params) if params is not None else {},
        }
        if target_conn:
            entry["target_connectivity"] = target_conn
        if confirm:
            entry["confirm"] = confirm
        out.append(entry)
    return out


def _parse_json_obj(raw: Any) -> Optional[Any]:
    if raw is None:
        return None
    if isinstance(raw, (dict, list)):
        return raw
    try:
        return json.loads(str(raw))
    except Exception:
        return None


def resolve_device_quick_modes(
    device_row: dict[str, Any],
) -> tuple[list[dict[str, Any]], str]:
    """Resolve effective quick mode buttons with 3-layer priority:
    1. Per-device custom quick_modes_json (even [] explicitly disables)
    2. Device self-advertised caps.quick_modes from Birth / caps_report
    3. Built-in model/schema profile (currently NE301)
    """
    raw_custom = device_row.get("quick_modes_json")
    if raw_custom is not None:
        parsed = _parse_json_obj(raw_custom)
        if isinstance(parsed, list):
            try:
                return normalize_quick_modes(parsed), "custom"
            except ValueError:
                pass

    caps = _parse_json_obj(device_row.get("capabilities_json"))
    if isinstance(caps, dict):
        cap_modes = caps.get("quick_modes")
        if isinstance(cap_modes, list) and cap_modes:
            try:
                return normalize_quick_modes(cap_modes), "caps"
            except ValueError:
                pass

    model = str(device_row.get("model") or "").strip().upper()
    config_schema = (
        str(caps.get("config_schema") or "").strip().lower()
        if isinstance(caps, dict)
        else ""
    )
    config_sections = (
        caps.get("config_sections")
        if isinstance(caps, dict) and isinstance(caps.get("config_sections"), list)
        else []
    )
    last_cfg = _parse_json_obj(device_row.get("last_config_json"))
    ctrl_topic = str(device_row.get("control_topic") or "").strip().lower()

    is_ne301 = (
        model.startswith("NE301")
        or config_schema == "ne301-full-v1"
        or "power_mode_config" in config_sections
        or (isinstance(last_cfg, dict) and "power_mode_config" in last_cfg)
        or (not model and ctrl_topic.startswith("ne301/"))
    )
    if is_ne301:
        return copy.deepcopy(NE301_QUICK_MODES), "profile:ne301"

    return [], "none"


def enrich_device_dict(device_row: dict[str, Any]) -> dict[str, Any]:
    """Return device dict with parsed custom quick_modes and resolved_quick_modes."""
    out = dict(device_row)
    raw_custom = device_row.get("quick_modes_json")
    parsed_custom = _parse_json_obj(raw_custom) if raw_custom is not None else None
    out["quick_modes"] = parsed_custom if isinstance(parsed_custom, list) else None
    resolved, source = resolve_device_quick_modes(device_row)
    out["resolved_quick_modes"] = resolved
    out["quick_modes_source"] = source
    return out
