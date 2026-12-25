# NE301 Cloud Manager

独立仓库：跨平台（Windows / Linux / Docker）Python 云端管理服务，同时实现 **`CT-Remote/1`**（MQTT 远程控制与运维）与 **`CT-OTA/1`**（独立 HTTP/HTTPS 定时版本同步与 OTA 版本管理中心），对接 NE301 / NE302 及兼容 CamThink 终端。

原路径 `ne301/tools/ne301_cloud_mgr` 已迁出为本仓库。

## 核心功能

| 能力 | 说明 |
|---|---|
| **设备与在线态** | 按 MAC 后 6 位添加设备（默认主题 `ne301/<MAC6>/down/control`、`ne301/<MAC6>/upload/report`、可选 `ne301/<MAC6>/state`）；多源融合在线态（兼容设备默认静默 `presence_enable=false` 时的被动上行/`cmd_ack`/`config_get` 同步、主动 Birth/LWT 及 EMQX `$SYS`） |
| **MQTT 远程控制** | 支持 `caps_report` / `capture` / `sleep` / `task_completed` / `config_get` / `config_set` / `ota_update` / `reboot`，内置全速/低功耗快捷切换 |
| **智能调度** | 默认 **`auto`**（常连在线走 `immediate`，深睡/离线自动走 `queue_retain` 队列 + 队首 Retain 自动递补与 TTL 清理），亦支持单次覆盖为 `immediate` / `retain` / `after_image` / `after_uplink` / `queue_retain` |
| **配置中心** | 支持全量或按 `sections` 分节拉取设备配置 → 缓存编辑 → 深合并下发 |
| **MQTT 远程 OTA** | 上传固件（`app`/`web`/`fsbl`/`wifi`/`ai`）或填写外部直链 → 一键下发 `ota_update` → 跟踪全阶段至 `boot_confirmed` / `failed` |
| **HTTP/HTTPS OTA 中心** | 独立 `CT-OTA/1` 服务端（`POST /api/v1/ota/check`、`POST /api/v1/ota/report`）：支持 `none`/`bearer`/`basic`/`custom` 鉴权、按型号/通道/定向设备发布策略（`active`/`defer`/`none`/`paused`）、全局 429 限流测试、已签入设备清单与升级审计日志 |
| **图片与 AI 标注** | 单包/分片组装落盘、AI 检测框叠加绘制与切换、大图浏览及 ZIP 打包下载 |

设备使用 MQTT 控制时需连接**同一 MQTT Broker**（低功耗深睡唤醒需开启 `remote_cmd_enable`，MQTT 远程 OTA 需开启 `remote_ota_enable`）；使用 HTTP/HTTPS OTA 时设备无需连接 MQTT，只需能访问 `PUBLIC_BASE_URL`。

## 快速启动（本机）

```bash
cd ne301_cloud_mgr
python -m venv .venv

# Windows
.venv\Scripts\activate
# Linux / macOS
# source .venv/bin/activate

pip install -r requirements.txt
copy .env.example .env   # Windows；Linux: cp .env.example .env
# 编辑 .env：MQTT_BROKER、PUBLIC_BASE_URL（设备可达的本机/云地址）、ADMIN_USER / ADMIN_PASSWORD

python run.py
```

浏览器打开 `http://127.0.0.1:8080`。

## Docker

```bash
cd ne301_cloud_mgr
export PUBLIC_BASE_URL=http://<设备能访问的主机IP>:8080
export MQTT_BROKER=broker.emqx.io
docker compose up -d --build
```

## 管理员认证与公网安全

- 在 `.env` 中配置 `ADMIN_USER` 与 `ADMIN_PASSWORD` 即可开启登录保护（留空则开放，仅限本机开发）。
- 启用后：
  - 浏览器访问 `/` 自动跳转到 `/login` 登录页，验证通过后下发 `HttpOnly; SameSite=Lax` 签名会话 Cookie（顶栏带「退出」按钮，退出或修改密码均会立即吊销旧会话）。
  - 同 IP 连续 5 次认证失败自动锁定 5 分钟（返回 `429`）。
  - 默认关闭 `/docs`、`/redoc`、`/openapi.json`（如需本机调试可设 `ENABLE_DOCS=true`）；未登录访问 `/api/health` 仅返回 `{"ok": true}`。
  - 脚本/CLI 仍兼容 `Authorization: Basic ...` 请求头。
  - 设备端接口 `GET /api/firmware/{id}/download` 保持免管理台 Cookie 直连；`POST /api/v1/ota/check` 与 `POST /api/v1/ota/report` 使用 HTTP OTA 中心独立配置的 `CT-OTA/1` 鉴权。

## 主要 API 摘要

- **MQTT 远程控制**：
  - `GET  /api/devices/{id}/config` — 读服务器缓存配置
  - `POST /api/devices/{id}/config/fetch` — 下发 `config_get`（支持可选 `sections`）
  - `POST /api/devices/{id}/config/push` — body `{ "config": { ... } }` 下发 `config_set`
  - `POST /api/devices/{id}/commands` — 通用 `CT-Remote/1` 指令
  - `POST /api/devices/{id}/ota` — `{ "firmware_id" | "url", "firmware_type?" }`
  - `GET  /api/firmware/{id}/download` — 设备拉包（免管理台登录）
- **HTTP/HTTPS OTA（`CT-OTA/1`）**：
  - `POST /api/v1/ota/check` — 设备版本检查（Check-In）
  - `POST /api/v1/ota/report` — 设备升级进度与结果上报
  - `GET / PUT /api/http-ota/settings` — 全局鉴权、429 限流、进度上报配置
  - `GET / POST / DELETE /api/http-ota/policies` — 发布策略管理
  - `GET / DELETE /api/http-ota/devices` — 已签入设备管理
  - `GET / DELETE /api/http-ota/logs` — 检查与升级审计日志

## 与设备联调提示

1. **MQTT 联调**：设备 Web 将 MQTT 指向同一 Broker；全速模式默认即可响应控制指令（低功耗深睡唤醒需开启「低功耗唤醒接收控制指令」，MQTT 远程 OTA 需开启「允许远程 OTA」，可选开启「主动状态上报」发送 Birth/LWT）。
2. **智能调度**：默认 `auto` 会自动区分常连在线直发与深睡队列+Retain 递补，也可单次手动指定 `immediate` / `retain` / `after_image` / `queue_retain`。
3. **HTTP/HTTPS OTA 联调**：打开顶栏「HTTP OTA 中心」复制 Check-In 地址填到设备 Web 的「系统设置 → 固件升级 → HTTP/HTTPS 定时版本同步」，新建 `active` 策略后可直接在设备端点击「立即检查」。
4. **下载可达性**：`PUBLIC_BASE_URL` 必须是设备网络路由可达的地址（公网 IP/域名或同网段局域网 IP，切勿使用 `127.0.0.1`）。
