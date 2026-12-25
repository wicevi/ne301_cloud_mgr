# NE301 云端管理服务 — 需求与架构说明

| 项 | 内容 |
|---|---|
| 版本 | 1.0（对齐 NE301 v4.3.3 / CT-Remote/1 / CT-OTA/1） |
| 对应工程 | 独立仓库 `ne301_cloud_mgr/` |
| 关联协议 | `CT-Remote/1`（MQTT 远程控制与运维）、`CT-OTA/1`（独立 HTTP/HTTPS 版本同步与 OTA） |
| 部署目标 | Windows、Linux、Docker / systemd 云主机 |

---

## 1. 背景与目标

NE301 / NE302 及兼容 CamThink 终端同时支持两条运维通道：
1. **MQTT 业务与远程控制（`CT-Remote/1`）**：上报图片/AI 结果、状态与指令回执，并支持远程抓拍、配置读写、模式切换、重启与 MQTT 远程 OTA。
2. **独立 HTTP/HTTPS 定时版本同步（`CT-OTA/1`）**：完全独立于 MQTT 运行，支持设备定点/顺带/手动 Check-In、按型号/通道/定向设备下发多组件升级或 `defer` 延后重试、429 限流测试及全阶段审计上报。

本服务提供统一的轻量级云端管理台，满足研发联调与现场运维需求。

---

## 2. 核心功能

### 2.1 设备管理与在线感知（多源融合）

| ID | 能力 | 说明 |
|---|---|---|
| D1 | 设备登记与编辑 | 支持按 MAC 后 6 位登记，默认主题 `ne301/<MAC6>/down/control`、`ne301/<MAC6>/upload/report` 与可选 `ne301/<MAC6>/state` |
| D2 | 主动 Birth/LWT 模式 | 设备启用 `presence_enable=true` 时，接收 `state` 主题的 Birth / `sleeping` / LWT 保留消息 |
| D3 | 被动模式兼容（默认） | 对齐 NE301 v4.3.3 默认静默策略（`presence_enable=false`）：无 `state` 主题报文时，结合业务上行活跃度、`caps_report`、`config_get`/`config_report`、`config_set`（含整型 `0/1` 功耗模式）及 `sleep` 回执自动同步 `online` / `sleeping` / `connectivity`，并支持检测 `presence_enable=false` 后自动将旧 Birth 源降级为被动追踪 |
| D4 | EMQX `$SYS` 接入（可选） | 可订阅 Broker 原生连接事件，与 Birth/LWT 及被动上行按优先级融合 |
| D5 | 实时事件流（SSE） | 实时推送连接态、状态更新、指令回执、图片到达、MQTT OTA 与 HTTP OTA 审计事件 |

### 2.2 MQTT 远程控制与智能调度（`CT-Remote/1`）

| ID | 能力 | 说明 |
|---|---|---|
| C1 | 标准指令集 | 支持 `caps_report`、`capture`、`sleep`、`task_completed`、`config_get`/`config_report`、`config_set`/`config_update`、`ota_update`、`reboot`/`restart` |
| C2 | 调度策略 | 支持 **`auto`（默认智能路由）**、`immediate`、`retain`、`after_image`/`after_uplink`、`queue_retain`（队列 + 队首 Retain 自动递补）及 TTL 过期自动清理 |
| C3 | 快捷模式切换 | 内置 NE301 全速（`current_mode=1`）/ 低功耗（`current_mode=0`）快捷按钮，也支持自定义机型模板 |
| C4 | 配置中心 | 支持全量或按 `sections` 分节拉取配置、服务端缓存查看、JSON 校验后深合并下发与二次确认 |
| C5 | MQTT 远程 OTA | 支持从固件库或外部直链发起 `ota_update`（`app`/`web`/`fsbl`/`wifi`/`ai`，旧 `ai_1`/`ai_2` 自动归一为 `ai`），展示 `accepted`/`downloading`/`writing`/`rebooting`/`boot_confirmed`/`failed` 全周期阶段 |

### 2.3 独立 HTTP/HTTPS OTA 版本管理中心（`CT-OTA/1`）

| ID | 能力 | 说明 |
|---|---|---|
| H1 | 设备公共接口 | `POST /api/v1/ota/check` 与 `POST /api/v1/ota/report`，独立使用 `CT-OTA/1` 鉴权（`none` / `bearer` / `basic` / `custom`），与管理台登录 Cookie 解耦 |
| H2 | 服务端全局策略 | 可配置鉴权模式与密钥、全局 `429 Retry-After` 限流测试秒数、无策略返回 `204` 或 `action=none`、进度上报开关及步长/最小间隔 |
| H3 | 发布策略治理 | 支持按优先级顺序匹配 `model`、`hw_rev`、`variant`、`channel`、`target_devices`、`constraints`（如 `allowed_net`）；支持 `active` / `defer` / `none` / `paused` 四态与 `allow_downgrade`（允许低版本覆盖，同版本不重刷） |
| H4 | 设备签入与审计 | 展示所有签入设备组件版本（含槽位）、网络/供电/电量、最近检查动作与最近 OTA 阶段；留存全链路检查与进度/结果审计日志并支持筛选与清空 |
| H5 | 固件库保护 | 固件包正被进行中/排队中的 MQTT OTA 或未暂停的 HTTP OTA 策略引用时禁止误删（返回 `409`） |

### 2.4 图片归档与 AI 标注

| ID | 能力 | 说明 |
|---|---|---|
| I1 | 图片接收 | 兼容单包 Base64 / data-URL 与分包（`image_chunked_header` + `image_chunk`）重组落盘 |
| I2 | AI 框叠加 | 按归一化坐标叠加绘制检测框，支持原图/标注图切换、重新绘制、大图翻页与 ZIP 批量打包导出 |

### 2.5 安全与部署

| ID | 能力 | 说明 |
|---|---|---|
| X1 | 管理员认证 | `.env` 配置 `ADMIN_USER`/`ADMIN_PASSWORD` 后启用 `/login` 签名 `HttpOnly` Cookie 会话（兼容 API `Basic Auth`）、同 IP 连续 5 次失败锁 5 分钟（`429`）、默认关闭 Swagger `/docs` |
| X2 | 公网/局域网下载 | `PUBLIC_BASE_URL` 作为固件下载与 `report_url` 的权威前缀；`GET /api/firmware/{id}/download` 免管理台 Cookie 供设备直连拉包 |
| X3 | 响应式管理 UI | 已完成 Tailwind 产品级重构，覆盖桌面（1280/1440px）、平板（854/1180px）与窄屏抽屉适配 |

---

## 3. 验收基线

1. **MQTT 远程控制**：添加设备后，无论 `presence_enable` 开或关，均能正常收图、拉取/下发配置、切换全速/低功耗模式并正确同步在线/休眠状态，支持 `auto` / `queue_retain` / `after_uplink` / `retain` 与清 Retain。
2. **MQTT 远程 OTA**：上传固件后设备可经 `PUBLIC_BASE_URL` 下载并完成 `boot_confirmed`（坏包回滚时上报 `failed (500)`）。
3. **HTTP/HTTPS OTA（`CT-OTA/1`）**：支持鉴权、多组件升级、`defer`、`429` 限流、`rolled_back (409)` 与黑名单 `skipped (412)` 闭环审计。
4. **公网安全**：启用 `ADMIN_USER`/`ADMIN_PASSWORD` 后未登录重定向 `/login`，管理接口返回 `401`，设备 Check-In / Report / 固件下载按各自协议鉴权策略正常工作。

---

## 4. 参考文档

- `CT-Remote/1` 协议：`ne301/documentation/CT_REMOTE_PROTOCOL_cn.md`（[EN](../ne301/documentation/CT_REMOTE_PROTOCOL.md)）
- `CT-OTA/1` 协议：`ne301/documentation/CT_OTA_PROTOCOL_cn.md`（[EN](../ne301/documentation/CT_OTA_PROTOCOL.md)）
- NE301 v4.3.3 配置与 HTTP API：`ne301/documentation/release/v4.3.3/`
- 设备端实现：`Custom/Services/MQTT/mqtt_service.c`、`Custom/Services/RemoteCmd/remote_cmd.c`、`Custom/Services/HttpOta/http_ota_service.c`
