(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);

  const hota = {
    open: false,
    shellMounted: false,
    settings: null,
    settingsDirty: false,
    devices: [],
    policies: [],
    logs: [],
    logsTotal: 0,
    firmware: [],
    pollTimer: null,
    sseDebounceTimer: null,
    refreshGen: 0,
  };

  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[c]);
  }

  function fmtTs(ts) {
    if (!ts) return '—';
    const d = new Date(Number(ts) * 1000);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleString('zh-CN', { hour12: false });
  }

  function fmtBytes(n) {
    const v = Number(n);
    if (!Number.isFinite(v) || v <= 0) return '—';
    if (v < 1024) return `${v} B`;
    if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
    return `${(v / (1024 * 1024)).toFixed(2)} MB`;
  }

  function banner(msg, isError) {
    if (window.__cloudMgrWorkspace?.notify) {
      window.__cloudMgrWorkspace.notify(msg, { variant: isError ? 'error' : 'success' });
      return;
    }
    const root = $('feedback-banner');
    if (!root) return;
    root.dataset.variant = isError ? 'error' : 'success';
    root.innerHTML = `
      <div class="flex items-start gap-gutter-sm px-gutter-md py-gutter-sm rounded-xs border shadow-md font-body text-body-sm">
        <span class="material-symbols-outlined text-title-lg shrink-0 mt-0.5">${isError ? 'error' : 'check_circle'}</span>
        <p class="flex-1 min-w-0 font-label text-label-lg leading-snug pt-0.5">${esc(msg)}</p>
      </div>`;
    root.hidden = false;
    root.classList.remove('hidden');
    clearTimeout(banner._t);
    banner._t = setTimeout(() => {
      root.hidden = true;
      root.classList.add('hidden');
    }, isError ? 6000 : 3500);
  }

  async function req(path, opts = {}) {
    const res = await fetch(path, {
      headers: opts.body && !(opts.body instanceof FormData)
        ? { 'Content-Type': 'application/json', ...(opts.headers || {}) }
        : (opts.headers || {}),
      ...opts,
      body: opts.body && !(opts.body instanceof FormData) && typeof opts.body !== 'string'
        ? JSON.stringify(opts.body)
        : opts.body,
    });
    if (res.status === 401) {
      clearInterval(hota.pollTimer);
      hota.pollTimer = null;
      window.location.href = '/login';
      throw new Error('登录已过期，正在跳转到登录页');
    }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { detail: text }; }
    if (!res.ok) {
      throw new Error((data && (data.detail || data.message)) || res.statusText);
    }
    return data;
  }

  async function refreshAll(opts = {}) {
    const forceSyncForms = Boolean(opts.forceSyncForms);
    const gen = ++hota.refreshGen;
    const [s, d, p, l, fw] = await Promise.all([
      req('/api/http-ota/settings'),
      req('/api/http-ota/devices'),
      req('/api/http-ota/policies'),
      req('/api/http-ota/logs?limit=60'),
      req('/api/firmware'),
    ]);
    if (gen !== hota.refreshGen) return;
    hota.settings = s;
    hota.devices = d.items || [];
    hota.policies = p.items || [];
    hota.logs = l.items || [];
    hota.logsTotal = l.total || 0;
    hota.firmware = fw.items || [];

    if (!hota.open) return;
    ensureShell();
    if (forceSyncForms || !hota.settingsDirty) {
      syncSettingsForm();
    }
    syncFirmwareOptions();
    renderTables();
  }

  function setOpen(flag, silent = false) {
    hota.open = Boolean(flag);
    const btn = $('btn-http-ota-center');
    const panel = $('http-ota-workspace');
    const devWs = $('device-workspace');
    const emptyWs = $('empty-workspace');
    if (btn) {
      btn.setAttribute('aria-pressed', hota.open ? 'true' : 'false');
      if (hota.open) {
        btn.style.backgroundColor = '#004E9F';
        btn.style.color = '#FFFFFF';
        btn.style.borderColor = '#004E9F';
      } else {
        btn.style.backgroundColor = '';
        btn.style.color = '';
        btn.style.borderColor = '';
      }
    }
    if (panel) panel.classList.toggle('hidden', !hota.open);
    if (hota.open) {
      if (devWs) devWs.classList.add('hidden');
      if (emptyWs) emptyWs.classList.add('hidden');
      hota.settingsDirty = false;
      refreshAll({ syncForms: true }).catch((e) => banner(e.message, true));
      clearInterval(hota.pollTimer);
      hota.pollTimer = setInterval(() => {
        if (hota.open) {
          refreshAll({ syncForms: false }).catch(() => {});
        }
      }, 5000);
    } else {
      clearInterval(hota.pollTimer);
      hota.pollTimer = null;
      clearTimeout(hota.sseDebounceTimer);
      hota.sseDebounceTimer = null;
      if (!silent) {
        if (window.__cloudMgrWorkspace?.renderWorkspace) {
          window.__cloudMgrWorkspace.renderWorkspace();
        } else {
          const hasDev = Boolean(window.__cloudMgrWorkspace?.hasSelectedDevice?.());
          if (devWs) devWs.classList.toggle('hidden', !hasDev);
          if (emptyWs) emptyWs.classList.toggle('hidden', hasDev);
        }
      }
    }
  }

  function onSseEvent() {
    if (!hota.open) return;
    clearTimeout(hota.sseDebounceTimer);
    hota.sseDebounceTimer = setTimeout(() => {
      if (hota.open) {
        refreshAll({ syncForms: false }).catch(() => {});
      }
    }, 300);
  }

  window.__httpOtaCenter = {
    isOpen: () => hota.open,
    open: () => setOpen(true),
    close: (silent = false) => setOpen(false, silent),
    onSseEvent,
  };

  const PHASE_CLASS_MAP = {
    boot_confirmed: 'bg-success-container text-on-success-container',
    done: 'bg-success-container text-on-success-container',
    installed: 'bg-success-container text-on-success-container',
    accepted: 'bg-info-container text-on-info-container',
    downloading: 'bg-info-container text-on-info-container',
    writing: 'bg-info-container text-on-info-container',
    verifying: 'bg-info-container text-on-info-container',
    rebooting: 'bg-warning-container text-on-warning-container',
    skipped: 'bg-warning-container text-on-warning-container',
    failed: 'bg-light-error-container text-light-on-error-container',
    rolled_back: 'bg-light-error-container text-light-on-error-container',
  };

  function phaseBadge(phase, ok) {
    const key = String(phase || '');
    let cls = Object.hasOwn(PHASE_CLASS_MAP, key)
      ? PHASE_CLASS_MAP[key]
      : 'bg-light-surface-container text-light-on-surface-variant';
    if (key.startsWith('check:upgrade')) cls = 'bg-info-container text-on-info-container';
    else if (key.startsWith('check:defer') || key === 'check_429') cls = 'bg-warning-container text-on-warning-container';
    else if (!ok) cls = 'bg-light-error-container text-light-on-error-container';
    return `<span class="inline-flex items-center px-2 py-0.5 rounded-xs font-mono text-mono-sm ${cls}">${esc(key)}</span>`;
  }

  const STATUS_BADGE_MAP = {
    active: ['生效中 (upgrade)', 'bg-success-container text-on-success-container'],
    defer: ['延后 (defer)', 'bg-warning-container text-on-warning-container'],
    none: ['无更新 (none)', 'bg-light-surface-container text-light-on-surface-variant'],
    paused: ['已暂停', 'bg-light-surface-variant text-light-on-surface-variant'],
  };

  function statusBadge(st) {
    const key = String(st || '');
    const [label, cls] = Object.hasOwn(STATUS_BADGE_MAP, key)
      ? STATUS_BADGE_MAP[key]
      : [key, 'bg-light-surface-container'];
    return `<span class="inline-flex items-center px-2 py-0.5 rounded-xs font-label text-label-sm ${cls}">${esc(label)}</span>`;
  }

  function ensureShell() {
    const root = $('http-ota-workspace');
    if (!root || hota.shellMounted) return;

    root.innerHTML = `
      <section class="bg-light-surface-container-lowest border border-light-outline-variant rounded-sm p-gutter-md lg:p-gutter-lg flex flex-col gap-gutter-md">
        <div class="flex flex-wrap items-center justify-between gap-gutter-sm">
          <div>
            <h1 class="font-headline text-headline-md text-light-on-surface flex items-center gap-2">
              <span class="material-symbols-outlined text-light-primary">system_update_alt</span>
              HTTP/HTTPS OTA 版本管理中心 (CT-OTA/1)
            </h1>
            <p class="font-body text-body-sm text-light-on-surface-variant mt-0.5">
              独立于 MQTT 运行的通用固件版本检查、灰度发布、延后调度与升级审计服务端。
            </p>
          </div>
          <div class="flex items-center gap-gutter-sm">
            <button type="button" id="hota-btn-refresh" class="inline-flex items-center gap-1 px-gutter-md py-1.5 rounded-xs border border-light-outline-variant bg-light-surface-container-lowest hover:bg-light-surface-container-low font-label text-label-md">
              <span class="material-symbols-outlined text-title-md">refresh</span> 刷新
            </button>
            <button type="button" id="hota-btn-close" class="inline-flex items-center gap-1 px-gutter-md py-1.5 rounded-xs border border-light-outline-variant bg-light-surface-container-lowest hover:bg-light-surface-container-low font-label text-label-md">
              返回设备列表
            </button>
          </div>
        </div>

        <div id="hota-endpoints-bar" class="grid grid-cols-1 lg:grid-cols-2 gap-gutter-md p-gutter-md rounded-xs bg-light-surface-container-low border border-light-outline-variant">
          <div class="flex flex-col gap-1 min-w-0">
            <span class="font-label text-label-sm text-light-on-surface-variant">设备 Check-In 接口 (填写到设备 Web 页面 HTTP OTA 服务器地址)</span>
            <div class="flex items-center gap-2 min-w-0">
              <code id="hota-check-url-code" class="flex-1 min-w-0 h-9 flex items-center px-2.5 rounded-xs bg-light-surface-container-lowest border border-light-outline-variant font-mono text-mono-sm truncate"></code>
              <button type="button" id="hota-copy-check-url" data-copy="" class="h-9 px-3 shrink-0 whitespace-nowrap rounded-xs border border-light-outline-variant bg-light-surface-container-lowest hover:bg-light-surface-container font-label text-label-sm">复制</button>
            </div>
          </div>
          <div class="flex flex-col gap-1 min-w-0">
            <span class="font-label text-label-sm text-light-on-surface-variant">设备状态上报接口 (下发清单时自动写入 policy.report_url)</span>
            <div class="flex items-center gap-2 min-w-0">
              <code id="hota-report-url-code" class="flex-1 min-w-0 h-9 flex items-center px-2.5 rounded-xs bg-light-surface-container-lowest border border-light-outline-variant font-mono text-mono-sm truncate"></code>
              <button type="button" id="hota-copy-report-url" data-copy="" class="h-9 px-3 shrink-0 whitespace-nowrap rounded-xs border border-light-outline-variant bg-light-surface-container-lowest hover:bg-light-surface-container font-label text-label-sm">复制</button>
            </div>
          </div>
        </div>

        <form id="hota-settings-form" class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-12 gap-gutter-sm items-end">
          <div class="xl:col-span-2 min-w-0">
            <label class="block font-label text-label-sm text-light-on-surface-variant mb-1 whitespace-nowrap truncate">鉴权模式</label>
            <select name="auth_type" class="w-full h-9 py-2 px-2.5 rounded-xs bg-light-surface-container-lowest border border-light-outline-variant text-body-sm">
              <option value="none">无鉴权 (none)</option>
              <option value="bearer">Bearer Token</option>
              <option value="basic">Basic Auth</option>
              <option value="custom">自定义头 (custom)</option>
            </select>
          </div>
          <div class="xl:col-span-3 min-w-0">
            <label class="block font-label text-label-sm text-light-on-surface-variant mb-1 whitespace-nowrap truncate">鉴权密钥 / Secret</label>
            <input name="secret" type="text" value="" placeholder="无鉴权时留空；启用鉴权时必填" class="block w-full h-9 py-0 px-2.5 rounded-xs bg-light-surface-container-lowest border border-light-outline-variant font-mono text-mono-sm">
          </div>
          <div class="xl:col-span-2 min-w-0">
            <label class="block font-label text-label-sm text-light-on-surface-variant mb-1 whitespace-nowrap truncate">全局 429 限流 (秒)</label>
            <input name="rate_limit_429_sec" type="number" min="0" max="86400" value="0" class="block w-full h-9 py-0 px-2.5 rounded-xs bg-light-surface-container-lowest border border-light-outline-variant font-mono text-mono-sm">
          </div>
          <div class="xl:col-span-2 min-w-0">
            <label class="block font-label text-label-sm text-light-on-surface-variant mb-1 whitespace-nowrap truncate">进度步长 (%)</label>
            <input name="progress_step_pct" type="number" min="5" max="50" value="20" class="block w-full h-9 py-0 px-2.5 rounded-xs bg-light-surface-container-lowest border border-light-outline-variant font-mono text-mono-sm">
          </div>
          <div class="sm:col-span-2 xl:col-span-3 h-9 flex items-center justify-end gap-3 min-w-0">
            <label class="inline-flex items-center gap-1.5 text-body-sm cursor-pointer whitespace-nowrap select-none">
              <input name="report_progress" type="checkbox" checked class="rounded-xs border-light-outline-variant text-light-primary">
              进度上报
            </label>
            <button type="submit" class="h-9 px-4 rounded-xs bg-light-primary text-light-on-primary font-label text-label-md hover:bg-light-primary-container whitespace-nowrap shrink-0">保存</button>
          </div>
        </form>
      </section>

      <section class="bg-light-surface-container-lowest border border-light-outline-variant rounded-sm p-gutter-md lg:p-gutter-lg flex flex-col gap-gutter-md">
        <div class="flex flex-wrap items-center justify-between gap-gutter-sm">
          <h2 class="font-headline text-title-lg text-light-on-surface">发布策略管理 (<span id="hota-policies-count">0</span>)</h2>
          <span class="font-body text-body-sm text-light-on-surface-variant">按优先级数值从小到大匹配首条非暂停策略（数值越小越优先）</span>
        </div>

        <form id="hota-policy-form" class="p-gutter-md rounded-xs bg-light-surface-container-low border border-light-outline-variant flex flex-col gap-3">
          <div class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-gutter-sm">
            <div class="min-w-0">
              <label class="block font-label text-label-sm text-light-on-surface-variant mb-1 whitespace-nowrap truncate">Release ID</label>
              <input name="release_id" type="text" placeholder="留空自动生成" class="block w-full h-9 py-0 px-2.5 rounded-xs bg-light-surface-container-lowest border border-light-outline-variant font-mono text-mono-sm">
            </div>
            <div class="min-w-0">
              <label class="block font-label text-label-sm text-light-on-surface-variant mb-1 whitespace-nowrap truncate">策略名称</label>
              <input name="name" type="text" placeholder="如 NE301 v4.3.3 正式版" class="block w-full h-9 py-0 px-2.5 rounded-xs bg-light-surface-container-lowest border border-light-outline-variant text-body-sm">
            </div>
            <div class="min-w-0">
              <label class="block font-label text-label-sm text-light-on-surface-variant mb-1 whitespace-nowrap truncate">目标型号</label>
              <input name="model" type="text" value="NE301" class="block w-full h-9 py-0 px-2.5 rounded-xs bg-light-surface-container-lowest border border-light-outline-variant font-mono text-mono-sm">
            </div>
            <div class="min-w-0">
              <label class="block font-label text-label-sm text-light-on-surface-variant mb-1 whitespace-nowrap truncate">通道 (channel)</label>
              <input name="channel" type="text" value="stable" class="block w-full h-9 py-0 px-2.5 rounded-xs bg-light-surface-container-lowest border border-light-outline-variant font-mono text-mono-sm">
            </div>
          </div>

          <div class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-12 gap-gutter-sm">
            <div class="xl:col-span-3 min-w-0">
              <label class="block font-label text-label-sm text-light-on-surface-variant mb-1 whitespace-nowrap truncate">动作状态</label>
              <select name="status" class="w-full h-9 py-2 px-2.5 rounded-xs bg-light-surface-container-lowest border border-light-outline-variant text-body-sm">
                <option value="active">下发升级 (active)</option>
                <option value="defer">延后重试 (defer)</option>
                <option value="none">无更新 (none)</option>
                <option value="paused">暂停 (paused)</option>
              </select>
            </div>
            <div class="xl:col-span-2 min-w-0">
              <label class="block font-label text-label-sm text-light-on-surface-variant mb-1 whitespace-nowrap truncate">延迟秒数 (defer)</label>
              <input name="next_check_sec" type="number" min="0" value="0" class="block w-full h-9 py-0 px-2.5 rounded-xs bg-light-surface-container-lowest border border-light-outline-variant font-mono text-mono-sm">
            </div>
            <div class="sm:col-span-2 xl:col-span-7 min-w-0">
              <label class="block font-label text-label-sm text-light-on-surface-variant mb-1 whitespace-nowrap truncate">从固件库选择固件包</label>
              <select id="hota-policy-fw-select" name="firmware_id" class="w-full h-9 py-2 px-2.5 rounded-xs bg-light-surface-container-lowest border border-light-outline-variant text-body-sm">
                <option value="">— 选择已上传固件（留空则使用下方外部直链）—</option>
              </select>
            </div>
          </div>

          <div class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-12 gap-gutter-sm">
            <div class="sm:col-span-2 xl:col-span-7 min-w-0">
              <label class="block font-label text-label-sm text-light-on-surface-variant mb-1 whitespace-nowrap truncate">或外部直链 URL (HTTPS / GitHub)</label>
              <input name="ext_url" type="text" placeholder="https://..." class="block w-full h-9 py-0 px-2.5 rounded-xs bg-light-surface-container-lowest border border-light-outline-variant font-mono text-mono-sm">
            </div>
            <div class="xl:col-span-2 min-w-0">
              <label class="block font-label text-label-sm text-light-on-surface-variant mb-1 whitespace-nowrap truncate">组件类型</label>
              <select name="ext_type" class="w-full h-9 py-2 px-2.5 rounded-xs bg-light-surface-container-lowest border border-light-outline-variant text-body-sm">
                <option value="app">app</option>
                <option value="web">web</option>
                <option value="fsbl">fsbl</option>
                <option value="wifi">wifi</option>
                <option value="ai">ai</option>
              </select>
            </div>
            <div class="xl:col-span-3 min-w-0">
              <label class="block font-label text-label-sm text-light-on-surface-variant mb-1 whitespace-nowrap truncate">目标版本</label>
              <input name="ext_version" type="text" placeholder="如 4.3.3.7" class="block w-full h-9 py-0 px-2.5 rounded-xs bg-light-surface-container-lowest border border-light-outline-variant font-mono text-mono-sm">
            </div>
          </div>

          <div class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-gutter-sm">
            <div class="min-w-0">
              <label class="block font-label text-label-sm text-light-on-surface-variant mb-1 whitespace-nowrap truncate">定向设备 ID（逗号分隔，留空表示全部）</label>
              <input name="target_devices" type="text" placeholder="如 349454281991" class="block w-full h-9 py-0 px-2.5 rounded-xs bg-light-surface-container-lowest border border-light-outline-variant font-mono text-mono-sm">
            </div>
            <div class="min-w-0">
              <label class="block font-label text-label-sm text-light-on-surface-variant mb-1 whitespace-nowrap truncate">允许网络（逗号分隔，如 wifi,ethernet）</label>
              <input name="allowed_net" type="text" placeholder="留空不限" class="block w-full h-9 py-0 px-2.5 rounded-xs bg-light-surface-container-lowest border border-light-outline-variant font-mono text-mono-sm">
            </div>
            <div class="sm:col-span-2 xl:col-span-1 min-w-0">
              <label class="block font-label text-label-sm text-light-on-surface-variant mb-1 whitespace-nowrap truncate">备注</label>
              <input name="notes" type="text" placeholder="可选说明" class="block w-full h-9 py-0 px-2.5 rounded-xs bg-light-surface-container-lowest border border-light-outline-variant text-body-sm">
            </div>
          </div>

          <div class="flex flex-wrap items-center justify-between gap-gutter-sm pt-2 border-t border-light-outline-variant/60">
            <label class="inline-flex items-center gap-2 text-body-sm text-light-on-surface cursor-pointer select-none">
              <input name="allow_downgrade" type="checkbox" class="rounded-xs border-light-outline-variant text-light-primary">
              <span>允许降级（允许低版本覆盖，同版本不重刷）</span>
            </label>
            <button type="submit" class="h-9 px-4 rounded-xs bg-light-primary text-light-on-primary font-label text-label-md hover:bg-light-primary-container whitespace-nowrap shrink-0">保存策略</button>
          </div>
        </form>

        <div class="overflow-x-auto">
          <table class="w-full text-left border-collapse">
            <thead>
              <tr class="border-b border-light-outline-variant text-label-sm text-light-on-surface-variant">
                <th class="py-2 pr-3">Release ID / 名称</th>
                <th class="py-2 pr-3">目标</th>
                <th class="py-2 pr-3">状态</th>
                <th class="py-2 pr-3">固件包 / 延迟</th>
                <th class="py-2 text-right">操作</th>
              </tr>
            </thead>
            <tbody id="hota-policies-tbody" class="divide-y divide-light-outline-variant/60 text-body-sm"></tbody>
          </table>
        </div>
      </section>

      <section class="bg-light-surface-container-lowest border border-light-outline-variant rounded-sm p-gutter-md lg:p-gutter-lg flex flex-col gap-gutter-md">
        <h2 class="font-headline text-title-lg text-light-on-surface">已签入设备 (<span id="hota-devices-count">0</span>)</h2>
        <div class="overflow-x-auto">
          <table class="w-full text-left border-collapse">
            <thead>
              <tr class="border-b border-light-outline-variant text-label-sm text-light-on-surface-variant">
                <th class="py-2 pr-3">设备 ID / 型号</th>
                <th class="py-2 pr-3">通道 / 模式 / 网络</th>
                <th class="py-2 pr-3">当前组件版本</th>
                <th class="py-2 pr-3">最近检查</th>
                <th class="py-2">最近 OTA 结果</th>
              </tr>
            </thead>
            <tbody id="hota-devices-tbody" class="divide-y divide-light-outline-variant/60 text-body-sm"></tbody>
          </table>
        </div>
      </section>

      <section class="bg-light-surface-container-lowest border border-light-outline-variant rounded-sm p-gutter-md lg:p-gutter-lg flex flex-col gap-gutter-md">
        <div class="flex items-center justify-between gap-2">
          <h2 class="font-headline text-title-lg text-light-on-surface">检查与升级审计日志 (<span id="hota-logs-count">0</span>)</h2>
          <button type="button" id="hota-btn-clear-logs" class="px-2.5 py-1 rounded-xs border border-light-outline-variant hover:bg-light-surface-container-low text-label-sm">清空日志</button>
        </div>
        <div class="overflow-x-auto">
          <table class="w-full text-left border-collapse">
            <thead>
              <tr class="border-b border-light-outline-variant text-label-sm text-light-on-surface-variant">
                <th class="py-2 pr-3">时间</th>
                <th class="py-2 pr-3">设备</th>
                <th class="py-2 pr-3">阶段</th>
                <th class="py-2 pr-3">包 / 版本</th>
                <th class="py-2 pr-3">进度 / 状态码</th>
                <th class="py-2">说明</th>
              </tr>
            </thead>
            <tbody id="hota-logs-tbody" class="divide-y divide-light-outline-variant/60 text-body-sm"></tbody>
          </table>
        </div>
      </section>
    `;
    hota.shellMounted = true;
  }

  function syncSettingsForm() {
    const form = $('hota-settings-form');
    const s = hota.settings;
    if (!form || !s) return;
    const setVal = (name, val) => {
      const el = form.elements.namedItem(name);
      if (!el) return;
      if (el.type === 'checkbox') el.checked = Boolean(val);
      else el.value = String(val ?? '');
    };
    setVal('auth_type', s.auth_type || 'none');
    setVal('secret', s.secret || '');
    setVal('rate_limit_429_sec', Number(s.rate_limit_429_sec || 0));
    setVal('progress_step_pct', Number(s.progress_step_pct || 20));
    setVal('report_progress', s.report_progress !== false);
    hota.settingsDirty = false;
  }

  function syncFirmwareOptions() {
    const sel = $('hota-policy-fw-select');
    if (!sel) return;
    const prev = sel.value;
    const optsHtml = '<option value="">— 选择已上传固件（留空则使用下方外部直链）—</option>'
      + hota.firmware
        .map((f) => `<option value="${esc(f.id)}">[${esc(f.firmware_type)}] ${esc(f.version || f.filename)} (${fmtBytes(f.size_bytes)})</option>`)
        .join('');
    if (sel.dataset.renderedHash !== optsHtml) {
      sel.innerHTML = optsHtml;
      sel.dataset.renderedHash = optsHtml;
      if (prev && Array.from(sel.options).some((o) => o.value === prev)) {
        sel.value = prev;
      }
    }
  }

  function renderTables() {
    const s = hota.settings || {};
    const checkCode = $('hota-check-url-code');
    const copyCheck = $('hota-copy-check-url');
    const reportCode = $('hota-report-url-code');
    const copyReport = $('hota-copy-report-url');
    if (checkCode) checkCode.textContent = s.check_url || '';
    if (copyCheck) copyCheck.setAttribute('data-copy', s.check_url || '');
    if (reportCode) reportCode.textContent = s.report_url || '';
    if (copyReport) copyReport.setAttribute('data-copy', s.report_url || '');

    const polCount = $('hota-policies-count');
    if (polCount) polCount.textContent = String(hota.policies.length);
    const polBody = $('hota-policies-tbody');
    if (polBody) {
      polBody.innerHTML = hota.policies.length === 0
        ? '<tr><td colspan="5" class="py-6 text-center text-light-on-surface-variant">暂无发布策略（设备查询将返回无更新）</td></tr>'
        : hota.policies.map((p) => {
          const pkgDesc = (p.packages || [])
            .map((pk) => {
              const t = pk.type || pk.resolved_type || '?';
              const v = pk.version || pk.resolved_version || '?';
              return `[${t}] ${v}${pk.allow_downgrade ? ' (可降级)' : ''}`;
            })
            .join(' + ');
          const isPaused = p.status === 'paused';
          const resumeStatus = Number(p.next_check_sec || 0) > 0
            ? 'defer'
            : ((p.packages && p.packages.length > 0) ? 'active' : 'none');
          const nextSt = isPaused ? resumeStatus : 'paused';
          const toggleLabel = isPaused ? '启用' : '暂停';
          const deferSec = Math.max(60, Number(p.next_check_sec || 180));
          return `
            <tr>
              <td class="py-2 pr-3">
                <div class="font-mono text-mono-sm font-medium">${esc(p.release_id)}</div>
                <div class="text-body-sm text-light-on-surface-variant">${esc(p.name)}</div>
              </td>
              <td class="py-2 pr-3 font-mono text-mono-sm">
                ${esc(p.model)} / ${esc(p.channel)}
                ${p.hw_rev ? `<div class="text-light-on-surface-variant">hw:${esc(p.hw_rev)}</div>` : ''}
                ${p.variant ? `<div class="text-light-on-surface-variant">var:${esc(p.variant)}</div>` : ''}
                ${(p.target_devices || []).length ? `<div class="text-light-primary">定向: ${esc(p.target_devices.join(','))}</div>` : ''}
              </td>
              <td class="py-2 pr-3">${statusBadge(p.status)}</td>
              <td class="py-2 pr-3 font-mono text-mono-sm">
                ${p.status === 'defer' ? `defer ${deferSec}s` : esc(pkgDesc || '—')}
              </td>
              <td class="py-2 text-right whitespace-nowrap">
                <button type="button" data-pol-toggle="${esc(p.release_id)}" data-next-status="${esc(nextSt)}" class="px-2 py-1 rounded-xs border border-light-outline-variant hover:bg-light-surface-container-low text-label-sm mr-1">
                  ${toggleLabel}
                </button>
                <button type="button" data-pol-del="${esc(p.release_id)}" class="px-2 py-1 rounded-xs border border-light-error text-light-error hover:bg-light-error-container text-label-sm">删除</button>
              </td>
            </tr>`;
        }).join('');
    }

    const devCount = $('hota-devices-count');
    if (devCount) devCount.textContent = String(hota.devices.length);
    const devBody = $('hota-devices-tbody');
    if (devBody) {
      devBody.innerHTML = hota.devices.length === 0
        ? '<tr><td colspan="5" class="py-6 text-center text-light-on-surface-variant">尚无设备向 /api/v1/ota/check 发起过签入</td></tr>'
        : hota.devices.map((d) => {
          const comps = d.components || {};
          const compBadges = Object.entries(comps)
            .map(([k, v]) => `<span class="inline-block mr-1 mb-1 px-1.5 py-0.5 rounded-xs bg-light-surface-container font-mono text-mono-sm">${esc(k)}:${esc(v?.version || '?')}${v?.slot ? `(${esc(v.slot)})` : ''}</span>`)
            .join('');
          const lo = d.last_ota;
          const batPct = (
            d.battery_pct !== ''
            && d.battery_pct != null
            && Number.isFinite(Number(d.battery_pct))
            && Number(d.battery_pct) >= 0
          ) ? ` (${Number(d.battery_pct)}%)` : '';
          return `
            <tr>
              <td class="py-2 pr-3">
                <div class="font-mono text-mono-sm font-medium">${esc(d.device_id)}</div>
                <div class="text-body-sm text-light-on-surface-variant">${esc(d.model || '')} ${esc(d.variant || '')} ${esc(d.hw_rev || '')}</div>
              </td>
              <td class="py-2 pr-3 font-mono text-mono-sm">
                ${esc(d.channel || 'stable')} · ${esc(d.connectivity || '—')}<br>
                ${esc(d.net_type || '—')} · ${esc(d.power || '—')}${batPct}
              </td>
              <td class="py-2 pr-3">${compBadges || '—'}</td>
              <td class="py-2 pr-3 font-mono text-mono-sm">
                ${fmtTs(d.last_check_at)}<br>
                <span class="text-light-on-surface-variant">${esc(d.last_trigger || '')} → ${esc(d.last_action || '')}</span>
              </td>
              <td class="py-2 font-mono text-mono-sm">
                ${lo ? `${phaseBadge(lo.phase, lo.success !== false)} <span class="ml-1">${esc(lo.type || '')} ${esc(lo.to_version || '')}</span>` : '—'}
              </td>
            </tr>`;
        }).join('');
    }

    const logsCount = $('hota-logs-count');
    if (logsCount) logsCount.textContent = String(hota.logsTotal);
    const logsBody = $('hota-logs-tbody');
    if (logsBody) {
      logsBody.innerHTML = hota.logs.length === 0
        ? '<tr><td colspan="6" class="py-6 text-center text-light-on-surface-variant">暂无日志</td></tr>'
        : hota.logs.map((l) => `
          <tr>
            <td class="py-1.5 pr-3 font-mono text-mono-sm whitespace-nowrap">${fmtTs(l.created_at)}</td>
            <td class="py-1.5 pr-3 font-mono text-mono-sm">${esc(l.device_id)}</td>
            <td class="py-1.5 pr-3">${phaseBadge(l.phase, Boolean(l.success))}</td>
            <td class="py-1.5 pr-3 font-mono text-mono-sm">
              ${l.fw_type ? `[${esc(l.fw_type)}] ${esc(l.from_version || '')}→${esc(l.to_version || '')}` : esc(l.release_id || '—')}
            </td>
            <td class="py-1.5 pr-3 font-mono text-mono-sm whitespace-nowrap">
              ${l.percent != null ? `${l.percent}% ` : ''}${l.code != null ? `(${l.code})` : ''}
            </td>
            <td class="py-1.5 text-body-sm text-light-on-surface-variant">${esc(l.message || '')}</td>
          </tr>`).join('');
    }
  }

  function bind() {
    $('btn-http-ota-center')?.addEventListener('click', () => setOpen(!hota.open));

    const ws = $('http-ota-workspace');
    ws?.addEventListener('input', (ev) => {
      if (ev.target.closest('#hota-settings-form')) {
        hota.settingsDirty = true;
      }
    });
    ws?.addEventListener('change', (ev) => {
      if (ev.target.closest('#hota-settings-form')) {
        hota.settingsDirty = true;
      }
    });

    ws?.addEventListener('click', async (ev) => {
      if (ev.target.closest('#hota-btn-close')) {
        setOpen(false);
        return;
      }
      if (ev.target.closest('#hota-btn-refresh')) {
        refreshAll({ syncForms: !hota.settingsDirty }).catch((e) => banner(e.message, true));
        return;
      }
      const copyBtn = ev.target.closest('[data-copy]');
      if (copyBtn) {
        try {
          await navigator.clipboard.writeText(copyBtn.getAttribute('data-copy') || '');
          banner('已复制到剪贴板', false);
        } catch {
          banner('复制失败，请手动复制', true);
        }
        return;
      }
      const togBtn = ev.target.closest('[data-pol-toggle]');
      if (togBtn) {
        const rid = togBtn.getAttribute('data-pol-toggle');
        const nextSt = togBtn.getAttribute('data-next-status');
        const pol = hota.policies.find((x) => x.release_id === rid);
        if (pol) {
          try {
            await req('/api/http-ota/policies', {
              method: 'POST',
              body: { ...pol, status: nextSt },
            });
            banner(`策略 ${rid} 已切换为 ${nextSt}`, false);
            await refreshAll({ syncForms: false });
          } catch (e) {
            banner(e.message, true);
          }
        }
        return;
      }
      const delBtn = ev.target.closest('[data-pol-del]');
      if (delBtn) {
        const rid = delBtn.getAttribute('data-pol-del');
        if (!window.confirm(`确认删除发布策略「${rid}」？`)) return;
        try {
          await req(`/api/http-ota/policies/${encodeURIComponent(rid)}`, { method: 'DELETE' });
          banner(`已删除策略 ${rid}`, false);
          await refreshAll({ syncForms: false });
        } catch (e) {
          banner(e.message, true);
        }
        return;
      }
      if (ev.target.closest('#hota-btn-clear-logs')) {
        if (!window.confirm('确认清空所有 HTTP OTA 审计日志？此操作不可撤销。')) return;
        try {
          await req('/api/http-ota/logs', { method: 'DELETE' });
          banner('审计日志已清空', false);
          await refreshAll({ syncForms: false });
        } catch (e) {
          banner(e.message, true);
        }
      }
    });

    ws?.addEventListener('submit', async (ev) => {
      if (ev.target.id === 'hota-settings-form') {
        ev.preventDefault();
        const fd = new FormData(ev.target);
        const authType = String(fd.get('auth_type') || 'none');
        const secret = String(fd.get('secret') || '');
        if (authType !== 'none' && !secret.trim()) {
          banner('启用鉴权时密钥不能为空', true);
          return;
        }
        try {
          await req('/api/http-ota/settings', {
            method: 'PUT',
            body: {
              auth_type: authType,
              secret,
              rate_limit_429_sec: Number(fd.get('rate_limit_429_sec') || 0),
              progress_step_pct: Number(fd.get('progress_step_pct') || 20),
              report_progress: fd.get('report_progress') === 'on',
            },
          });
          hota.settingsDirty = false;
          banner('HTTP OTA 服务配置已保存', false);
          await refreshAll({ forceSyncForms: true });
        } catch (e) {
          banner(e.message, true);
        }
      } else if (ev.target.id === 'hota-policy-form') {
        ev.preventDefault();
        const fd = new FormData(ev.target);
        const status = String(fd.get('status') || 'active');
        const fwId = String(fd.get('firmware_id') || '').trim();
        const extUrl = String(fd.get('ext_url') || '').trim();
        const allowDg = fd.get('allow_downgrade') === 'on';
        const pkgs = [];
        if (fwId) {
          pkgs.push({ firmware_id: fwId, allow_downgrade: allowDg });
        } else if (extUrl) {
          if (!/^https?:\/\//i.test(extUrl) && !extUrl.startsWith('/')) {
            banner('外部直链须以 http://、https:// 或 / 开头', true);
            return;
          }
          pkgs.push({
            type: String(fd.get('ext_type') || 'app'),
            version: String(fd.get('ext_version') || '').trim() || '0.0.0.0',
            url: extUrl,
            auth_inherit: false,
            allow_downgrade: allowDg,
          });
        }
        if (status === 'active' && pkgs.length === 0) {
          banner('下发升级 (active) 策略必须选择固件库固件或填写外部直链', true);
          return;
        }
        const targets = String(fd.get('target_devices') || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const allowedNet = String(fd.get('allowed_net') || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const constraints = {};
        if (allowedNet.length) constraints.allowed_net = allowedNet;
        try {
          await req('/api/http-ota/policies', {
            method: 'POST',
            body: {
              release_id: String(fd.get('release_id') || '').trim() || null,
              name: String(fd.get('name') || '').trim(),
              model: String(fd.get('model') || '*').trim() || '*',
              channel: String(fd.get('channel') || 'stable').trim() || 'stable',
              status,
              next_check_sec: Number(fd.get('next_check_sec') || 0),
              target_devices: targets,
              constraints,
              packages: pkgs,
              notes: String(fd.get('notes') || '').trim(),
            },
          });
          banner('发布策略已保存', false);
          ev.target.reset();
          await refreshAll({ syncForms: false });
        } catch (e) {
          banner(e.message, true);
        }
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bind);
  } else {
    bind();
  }
})();
