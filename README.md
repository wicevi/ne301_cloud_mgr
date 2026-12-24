# NE301 Cloud Manager

独立仓库：跨平台（Windows / Linux）Python 服务，对接 NE301 设备 MQTT 上行，管理端可添加设备、看实时状态、下发指令、拉取/下发配置、上传固件一键 OTA、保存图片并可选绘制 AI 框。

原路径 `ne301/tools/ne301_cloud_mgr` 已迁出为本仓库。

## 功能

| 能力 | 说明 |
|------|------|
| 设备 | 按 MAC 后 6 位添加；默认主题 `ne301/<suffix>/down/control`、`ne301/<suffix>/upload/report` |
| 状态 | 从上报的 `device_info` 更新版本、电量、通信方式等 |
| 指令 | capture / sleep / task_completed / config_report / config_update / ota_update |
| 配置 | **拉取** `config_report` → 缓存可编辑；**下发** `config_update` |
| 调度 | 默认 `retain`；`after_image`（收图后再发）；`immediate`（仅全速） |
| OTA | 上传固件 → 生成可下载 URL → 一键发 `ota_update` |
| 图片 | 单包 / 分片组装落盘；有 AI 结果可绘制框，界面可切换原图/标注图 |

设备需开启 `remote_cmd_enable`，并与本服务连 **同一 MQTT Broker**。OTA 时设备必须能 HTTP 访问 `PUBLIC_BASE_URL`。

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
# 编辑 .env：MQTT_BROKER、PUBLIC_BASE_URL（设备可达的本机/云地址）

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
  - 设备 OTA 拉包端点 `GET /api/firmware/{id}/download` 保持免鉴权直连。

## 配置 API 摘要

- `GET  /api/devices/{id}/config` — 读服务器缓存
- `POST /api/devices/{id}/config/fetch` — 下发 `config_report`
- `POST /api/devices/{id}/config/push` — body `{ "config": { ... } }` 下发 `config_update`
- `POST /api/devices/{id}/commands` — 通用指令
- `POST /api/devices/{id}/ota` — `{ "firmware_id", "firmware_type?" }`
- `GET  /api/firmware/{id}/download` — 设备拉包（无鉴权）

## 与设备联调提示

1. 设备 Web：MQTT 指到同一 Broker，高级配置打开远程指令
2. 本服务添加设备（MAC 后缀与主题一致）
3. 全速：调度选「立即」测 capture / 拉配置
4. 低功耗：调度选「等图片」或 Retain，等唤醒上报后再执行
5. OTA：`PUBLIC_BASE_URL` 必须是设备路由可达地址（公网或同网段 IP，不要用仅本机 loopback）
