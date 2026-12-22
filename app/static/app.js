(function () {
  'use strict';

  const DISPATCH_LABELS = {
    auto: '智能路由（自动）',
    immediate: '立即发送（retain=0）',
    queue_retain: '队列 + 队首保留',
    retain: '单槽 Broker 保留',
    after_image: '等下次上报后再发',
    after_uplink: '等下次上报后再发',
  };

  const CONNECTIVITY_LABELS = {
    always_online: '常连保活',
    sleep_wakeup: '深睡短连',
    unknown: '自动识别',
  };

  const CMD_LABELS = {
    capture: '拍照抓拍',
    caps_report: '能力探测',
    config_report: '拉取配置',
    config_get: '拉取配置',
    config_update: '下发配置更新',
    config_set: '下发配置更新',
    ota_update: '固件 OTA',
    sleep: '休眠放行',
    task_completed: '任务完成',
    reboot: '重启设备',
    restart: '重启设备',
  };

  const EVENT_LABELS = {
    hello: 'SSE 已连接',
    presence: '在线状态变更',
    status: '设备状态',
    image: '图片归档',
    cmd_sent: '指令已发送',
    cmd_queued: '指令已入队',
    cmd_cancelled: '指令已取消',
    cmd_report: '指令应答',
    device: '设备',
  };

  const state = {
    devices: [],
    selected: null,
    health: null,
    settingsEditable: false,
    settings: null,
    tab: 'overview',
    deviceFilter: 'all',
    deviceSearch: '',
    sessionDispatch: '',
    sessionTtl: '',
    galleryFilter: 'all',
    expandedCmdId: null,
    configDirty: false,
    configSectionPreset: '',
    images: [],
    firmware: [],
    commands: [],
    events: [],
    imageCount: 0,
    galleryAnnotated: true,
    previewAnnotated: true,
    modalAnnotated: true,
    currentImageId: null,
    deviceModalMode: 'add',
    protocolOpen: false,
    sseStatus: 'connecting',
  };

  const $ = (id) => document.getElementById(id);

  function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[c]);
  }

  const actionLocks = new Set();
  const FEEDBACK_ICONS = {
    success: 'check_circle',
    error: 'error',
    info: 'info',
    warning: 'warning',
  };

  /**
   * Top-center banner (replaces corner toast). variant: success|error|info|warning
   * opts.durationMs — 0 keeps until dismiss; default 4500 / 7000 for error.
   */
  function notify(msg, opts = {}) {
    const root = $('feedback-banner');
    if (!root) return;
    const variant = typeof opts === 'boolean'
      ? (opts ? 'error' : 'success')
      : (opts.variant || (opts.isError ? 'error' : 'success'));
    const duration = typeof opts === 'boolean'
      ? (opts ? 7000 : 4500)
      : (opts.durationMs != null
        ? opts.durationMs
        : (variant === 'error' ? 7000 : 4500));
    const icon = FEEDBACK_ICONS[variant] || 'info';
    root.dataset.variant = variant;
    root.innerHTML = `
      <div class="flex items-start gap-gutter-sm px-gutter-md py-gutter-sm rounded-xs border shadow-md font-body text-body-sm">
        <span class="material-symbols-outlined text-title-lg shrink-0 mt-0.5" aria-hidden="true">${icon}</span>
        <p class="flex-1 min-w-0 font-label text-label-lg leading-snug pt-0.5">${escapeHtml(msg)}</p>
        <button type="button" data-feedback-dismiss class="shrink-0 inline-flex items-center justify-center w-8 h-8 rounded-xs hover:bg-black/5" aria-label="关闭">
          <span class="material-symbols-outlined text-title-md">close</span>
        </button>
      </div>`;
    root.hidden = false;
    root.classList.remove('hidden');
    clearTimeout(notify._t);
    if (duration > 0) {
      notify._t = setTimeout(() => hideNotify(), duration);
    }
  }

  function hideNotify() {
    const root = $('feedback-banner');
    if (!root) return;
    root.hidden = true;
    root.classList.add('hidden');
    clearTimeout(notify._t);
  }

  /** @deprecated use notify — kept for call-site compatibility during sweep */
  function toast(msg, isError) {
    notify(msg, { variant: isError ? 'error' : 'success' });
  }

  /**
   * Serialize a user action: ignore re-entry, optionally disable button(s).
   * Returns undefined if already in flight (and shows a warning).
   */
  async function runAction(key, fn, opts = {}) {
    if (actionLocks.has(key)) {
      notify('操作进行中，请稍候…', { variant: 'warning', durationMs: 2500 });
      return undefined;
    }
    actionLocks.add(key);
    const buttons = []
      .concat(opts.button || [])
      .concat(opts.buttons || [])
      .filter(Boolean);
    buttons.forEach((b) => {
      b.disabled = true;
      b.dataset.busy = '1';
    });
    try {
      return await fn();
    } finally {
      actionLocks.delete(key);
      buttons.forEach((b) => {
        b.disabled = false;
        delete b.dataset.busy;
      });
    }
  }

  async function api(path, opts = {}) {
    const res = await fetch(path, {
      headers: opts.body && !(opts.body instanceof FormData)
        ? { 'Content-Type': 'application/json', ...(opts.headers || {}) }
        : (opts.headers || {}),
      ...opts,
      body: opts.body && !(opts.body instanceof FormData) && typeof opts.body !== 'string'
        ? JSON.stringify(opts.body) : opts.body,
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { detail: text }; }
    if (!res.ok) {
      const detail = data && (data.detail || data.message);
      const err = new Error(
        typeof detail === 'string'
          ? detail
          : (data && data.message) || res.statusText
      );
      err.status = res.status;
      err.payload = data;
      throw err;
    }
    return data;
  }

  function cmdLabel(cmd) {
    return CMD_LABELS[cmd] || cmd || '指令';
  }

  /** If retain would overwrite an unfinished command, ask user; sets confirm_overwrite. */
  async function withRetainOverwriteConfirm(body, run) {
    try {
      return await run(body);
    } catch (e) {
      if (e.status !== 409 || e.payload?.detail !== 'retain_overwrite_needed') {
        throw e;
      }
      const pending = e.payload.pending || [];
      const first = pending[0];
      const tip = first
        ? `当前仍有未完结保留指令「${cmdLabel(first.cmd)}」（${first.status || '?'} / ${first.request_id || first.id}）。继续将覆盖 Broker 保留消息，并把上一条标为已覆盖。`
        : (e.payload.message || '继续将覆盖未完结的保留指令。');
      if (!confirm(`${tip}\n\n确认覆盖？`)) {
        notify('已取消发送', { variant: 'info', durationMs: 2500 });
        return null;
      }
      body.confirm_overwrite = true;
      return run(body);
    }
  }

  function dispatchLabel(mode) {
    return DISPATCH_LABELS[mode] || mode || '—';
  }

  function fmtTime(ts) {
    if (!ts) return '—';
    return new Date(ts * 1000).toLocaleString('zh-CN', { hour12: false });
  }

  function fmtTimeShort(ts) {
    if (!ts) return '—';
    return new Date(ts * 1000).toLocaleTimeString('zh-CN', { hour12: false });
  }

  /** Prefer device capture time from metadata JSON over server receive time. */
  function imageCaptureTs(img) {
    if (!img) return 0;
    const meta = parseImageMeta(img);
    const t = Number(meta?.timestamp);
    if (t > 0) return t;
    return Number(img.created_at) || 0;
  }

  function parseJsonSafe(raw) {
    if (!raw) return null;
    if (typeof raw === 'object') return raw;
    try { return JSON.parse(raw); } catch { return null; }
  }

  function parseImageMeta(img) {
    return parseJsonSafe(img?.metadata_json) || {};
  }

  function parseImageAi(img) {
    return parseJsonSafe(img?.ai_json) || null;
  }

  function formatBytes(n) {
    const v = Number(n);
    if (!Number.isFinite(v) || v <= 0) return '—';
    if (v < 1024) return `${v} B`;
    if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
    return `${(v / 1024 / 1024).toFixed(2)} MB`;
  }

  function imageDeviceSnapshot(img, fallbackDevice) {
    const meta = parseImageMeta(img);
    if (meta.device_info && typeof meta.device_info === 'object' && Object.keys(meta.device_info).length) {
      return { info: meta.device_info, fromSnapshot: true };
    }
    if (fallbackDevice) {
      return {
        info: {
          battery_percent: fallbackDevice.battery_percent,
          power_supply_type: fallbackDevice.power_supply_type,
          communication_type: fallbackDevice.communication_type,
          software_version: fallbackDevice.software_version,
          hardware_version: fallbackDevice.hardware_version,
          device_name: fallbackDevice.device_name || fallbackDevice.name,
          mac_address: fallbackDevice.mac_address,
          serial_number: fallbackDevice.serial_number,
        },
        fromSnapshot: false,
      };
    }
    return { info: null, fromSnapshot: false };
  }

  function formatBatterySummary(info) {
    if (!info || typeof info !== 'object') return null;
    const rawBat = info.battery_percent ?? info.battery;
    const pwr = info.power_supply_type || null;
    const hasBat = rawBat !== undefined && rawBat !== null && rawBat !== '';
    const batStr = hasBat
      ? (String(rawBat).includes('%') ? String(rawBat) : `${rawBat}%`)
      : null;
    if (pwr && batStr) return `${pwr} · ${batStr}`;
    if (batStr) return `电量 ${batStr}`;
    if (pwr) return String(pwr);
    return null;
  }

  function imageResolutionText(img) {
    const meta = parseImageMeta(img);
    const w = img?.width || meta?.width;
    const h = img?.height || meta?.height;
    return w && h ? `${w}×${h}` : '—';
  }

  function fmtRelative(ts) {
    if (!ts) return '从未上报';
    const sec = Math.floor(Date.now() / 1000 - ts);
    if (sec < 45) return '刚刚';
    if (sec < 3600) return `${Math.floor(sec / 60)} 分钟前`;
    if (sec < 86400) return `${Math.floor(sec / 3600)} 小时前`;
    return `${Math.floor(sec / 86400)} 天前`;
  }

  function formatMacSuffix(suffix) {
    const h = String(suffix || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();
    if (h.length >= 6) {
      const tail = h.slice(-6);
      return `${tail.slice(0, 2)}:${tail.slice(2, 4)}:${tail.slice(4, 6)}`;
    }
    return suffix || '—';
  }

  /** Prefer full MAC from device_info; fall back to suffix-only. */
  function formatFullMac(d) {
    if (!d) return '—';
    const raw = String(d.mac_address || '').trim();
    if (raw) {
      const h = raw.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
      if (h.length >= 12) {
        return h.match(/.{1,2}/g).slice(0, 6).join(':');
      }
      return raw.toUpperCase();
    }
    return formatMacSuffix(d.mac_suffix);
  }

  function devicePresenceState(d) {
    const ps = String(d?.presence_state || '').toLowerCase();
    if (ps === 'online' || ps === 'sleeping' || ps === 'offline') return ps;
    return d?.online ? 'online' : 'offline';
  }

  function parseCapabilities(d) {
    if (!d?.capabilities_json) return null;
    if (typeof d.capabilities_json === 'object') return d.capabilities_json;
    try { return JSON.parse(d.capabilities_json); } catch { return null; }
  }

  function connectivityLabel(conn) {
    return CONNECTIVITY_LABELS[conn] || conn || '自动识别';
  }

  function currentDevice() {
    return state.devices.find((d) => d.id === state.selected) || null;
  }

  function parseAckJson(raw) {
    if (!raw) return null;
    if (typeof raw === 'object') return raw;
    try { return JSON.parse(raw); } catch { return null; }
  }

  function latestOtaPhase(commands) {
    const row = (commands || []).find((c) => c.cmd === 'ota_update');
    if (!row) return null;
    const ack = parseAckJson(row.ack_json);
    if (!ack) return row.status || null;
    return ack.phase || ack.status || ack.state || null;
  }

  function statusBadgeClass(presenceOrOnline) {
    const st = typeof presenceOrOnline === 'string'
      ? presenceOrOnline
      : (presenceOrOnline ? 'online' : 'offline');
    if (st === 'online') return 'bg-success-container text-on-success-container';
    if (st === 'sleeping') return 'bg-info-container text-on-info-container';
    return 'bg-light-error-container text-light-on-error-container';
  }

  function statusDotClass(presenceOrOnline) {
    const st = typeof presenceOrOnline === 'string'
      ? presenceOrOnline
      : (presenceOrOnline ? 'online' : 'offline');
    if (st === 'online') return 'bg-success';
    if (st === 'sleeping') return 'bg-info';
    return 'bg-light-error';
  }

  function statusText(presenceOrOnline) {
    const st = typeof presenceOrOnline === 'string'
      ? presenceOrOnline
      : (presenceOrOnline ? 'online' : 'offline');
    if (st === 'online') return '在线';
    if (st === 'sleeping') return '休眠中';
    return '离线';
  }

  function closeDrawer() {
    const sidebar = $('device-sidebar');
    const backdrop = $('drawer-backdrop');
    if (!sidebar || !backdrop) return;
    sidebar.classList.add('hidden');
    sidebar.classList.remove('flex');
    backdrop.classList.add('hidden');
  }

  function openDrawer() {
    const sidebar = $('device-sidebar');
    const backdrop = $('drawer-backdrop');
    if (!sidebar || !backdrop) return;
    sidebar.classList.remove('hidden');
    sidebar.classList.add('flex');
    backdrop.classList.remove('hidden');
  }

  function showModal(id) {
    const el = $(id);
    if (el) el.classList.remove('hidden');
  }

  function hideModal(id) {
    const el = $(id);
    if (el) el.classList.add('hidden');
  }

  async function refreshHealth() {
    try {
      state.health = await api('/api/health');
      const dot = $('header-mqtt-dot');
      const label = $('header-mqtt-label');
      const broker = $('header-broker');
      const pub = $('header-public-url');
      if (dot) {
        dot.className = `inline-block w-2 h-2 rounded-full shrink-0 ${state.health.mqtt_connected ? 'bg-success' : 'bg-light-error'}`;
      }
      if (label) {
        label.textContent = state.health.mqtt_connected ? 'MQTT 已连接' : 'MQTT 未连接';
      }
      if (broker) broker.textContent = state.health.broker || '';
      if (pub) pub.textContent = state.health.public_base_url || '—';
    } catch {
      const label = $('header-mqtt-label');
      if (label) label.textContent = '服务不可用';
    }
  }

  function renderFilterChips() {
    const root = $('device-filter-chips');
    if (!root) return;
    const all = state.devices.length;
    const online = state.devices.filter((d) => devicePresenceState(d) === 'online').length;
    const sleeping = state.devices.filter((d) => devicePresenceState(d) === 'sleeping').length;
    const offline = all - online - sleeping;
    const chips = [
      ['all', `全部 ${all}`],
      ['online', `在线 ${online}`],
      ['sleeping', `休眠 ${sleeping}`],
      ['offline', `离线 ${offline}`],
    ];
    root.innerHTML = chips.map(([key, text]) => {
      const active = state.deviceFilter === key;
      const cls = active
        ? 'filter-chip px-gutter-sm py-0.5 rounded-xs bg-light-on-surface text-light-surface font-label text-label-sm'
        : 'filter-chip px-gutter-sm py-0.5 rounded-xs bg-light-surface-container text-light-on-surface-variant border border-light-outline-variant hover:text-light-on-surface font-label text-label-sm';
      return `<button type="button" class="${cls}" data-filter="${key}">${text}</button>`;
    }).join('');
  }

  function deviceMatchesFilter(d) {
    const q = state.deviceSearch.trim().toLowerCase();
    if (q) {
      const hay = `${d.name} ${d.mac_suffix} ${d.mac_address || ''} ${d.model || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    const ps = devicePresenceState(d);
    if (state.deviceFilter === 'online') return ps === 'online';
    if (state.deviceFilter === 'sleeping') return ps === 'sleeping';
    if (state.deviceFilter === 'offline') return ps === 'offline';
    return true;
  }

  function renderDeviceList() {
    const root = $('device-list-container');
    const countEl = $('device-list-count');
    if (countEl) countEl.textContent = `${state.devices.length} 台设备`;
    renderFilterChips();
    if (!root) return;

    const visible = state.devices.filter(deviceMatchesFilter);
    if (!state.devices.length) {
      root.innerHTML = `<p class="font-body text-body-sm text-light-on-surface-variant text-center py-gutter-lg px-gutter-sm">暂无设备。点击顶栏「添加设备」注册第一台终端。</p>`;
      return;
    }
    if (!visible.length) {
      root.innerHTML = `<p class="font-body text-body-sm text-light-on-surface-variant text-center py-gutter-lg">没有符合筛选条件的设备</p>`;
      return;
    }

    root.innerHTML = visible.map((d) => {
      const selected = state.selected === d.id;
      const border = selected
        ? 'border-2 border-light-primary'
        : 'border border-light-outline-variant hover:border-light-outline';
      const ps = devicePresenceState(d);
      const conn = connectivityLabel(d.connectivity);
      const sub = `${d.model ? d.model + ' · ' : ''}${conn} · ${fmtRelative(d.last_seen_at)}`;
      return `
        <div role="button" tabindex="0" class="device-item p-gutter-md rounded-sm bg-light-surface-container-lowest ${border} cursor-pointer transition-colors duration-state-change" data-device-id="${escapeHtml(d.id)}">
          <header class="flex items-center justify-between gap-gutter-sm mb-gutter-xs">
            <h3 class="font-body text-title-md text-light-on-surface truncate">${escapeHtml(d.name)}</h3>
            <span role="status" title="来源: ${escapeHtml(d.presence_source || '—')}" class="inline-flex items-center gap-gutter-xs px-gutter-sm py-0.5 rounded-xs ${statusBadgeClass(ps)} shrink-0">
              <span class="w-1.5 h-1.5 rounded-full ${statusDotClass(ps)}" aria-hidden="true"></span>
              <span class="font-label text-label-sm">${statusText(ps)}</span>
            </span>
          </header>
          <div class="flex items-center justify-between text-light-on-surface-variant mb-gutter-xs">
            <span class="font-mono text-mono-sm tabular-nums">${escapeHtml(formatFullMac(d))}</span>
            <span class="font-mono text-mono-sm tabular-nums">${escapeHtml(d.software_version || '—')}</span>
          </div>
          <div class="flex items-center justify-between text-light-on-surface-variant">
            <span class="font-body text-body-sm tabular-nums">${escapeHtml(sub)}</span>
            <span class="font-label text-label-sm ${d.dispatch_mode === 'immediate' || d.dispatch_mode === 'auto' ? 'text-light-secondary' : 'text-light-on-surface-variant'}">${escapeHtml(dispatchLabel(d.dispatch_mode))}</span>
          </div>
        </div>`;
    }).join('');
  }

  function tabBtnClass(active) {
    const base = 'inline-flex items-center gap-gutter-sm pb-gutter-sm border-b-2 font-label text-label-lg whitespace-nowrap';
    return active
      ? `${base} border-light-primary text-light-primary`
      : `${base} border-transparent text-light-on-surface-variant hover:text-light-on-surface`;
  }

  function copyText(text, label = '内容') {
    if (!text) return;
    const ok = () => notify(`已复制${label}`, { variant: 'info', durationMs: 2200 });
    const fail = () => notify(`复制${label}失败`, { variant: 'error', durationMs: 2500 });
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(ok).catch(fail);
      return;
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      ok();
    } catch {
      fail();
    }
  }

  function isExternalPowerType(pwr) {
    const s = String(pwr || '').toLowerCase();
    return s.includes('full-power') || s.includes('external') || s.includes('poe') || s.includes('usb') || s.includes('dc');
  }

  function powerCardDisplay(d) {
    const pwr = d.power_supply_type || '';
    const bat = d.battery_percent;
    const hasBat = bat !== null && bat !== undefined && bat !== '';
    const numBat = hasBat ? Number(bat) : NaN;
    if (isExternalPowerType(pwr) && (!hasBat || numBat === 0)) {
      return { main: '外部供电', sub: pwr || '常供电' };
    }
    if (hasBat && Number.isFinite(numBat)) {
      return { main: `${numBat}%`, sub: [pwr || null, `电量 ${numBat}%`].filter(Boolean).join(' · ') };
    }
    if (pwr) return { main: pwr, sub: '供电方式' };
    return { main: '—', sub: '尚无供电遥测' };
  }

  function effectiveDispatchMode(d) {
    return state.sessionDispatch || d?.dispatch_mode || 'auto';
  }

  function dispatchRiskHint(d, mode) {
    const eff = mode || effectiveDispatchMode(d);
    const ps = devicePresenceState(d);
    if (eff === 'immediate' && ps !== 'online') {
      return '提示：当前设备非在线状态，立即发送（retain=0）可能无法送达；系统仍将按您的选择直接发送。';
    }
    return '';
  }

  function buildTtlOptionsHtml(selectedVal) {
    const cur = String(selectedVal || '');
    return [
      ['', '不限'],
      ['60', '1 分钟'],
      ['600', '10 分钟'],
      ['3600', '1 小时'],
      ['86400', '24 小时'],
    ].map(([v, l]) => `<option value="${v}"${cur === v ? ' selected' : ''}>${l}</option>`).join('');
  }

  function formatCommandDetail(r) {
    const ack = parseAckJson(r.ack_json);
    const parts = [];
    if (ack?.phase && ack.phase !== r.status) parts.push(ack.phase);
    if (ack?.code && ack.code !== 200 && (!r.error || !String(r.error).includes(String(ack.code)))) {
      parts.push(`错误码 ${ack.code}`);
    }
    if (r.error) parts.push(r.error);
    else if (ack?.message && (ack.success === false || ack.phase === 'boot_confirmed' || ack.phase === 'rebooting')) {
      parts.push(ack.message);
    } else if (Array.isArray(ack?.data?.applied_live) && ack.data.applied_live.length) {
      parts.push(`热生效: ${ack.data.applied_live.join(', ')}`);
    }
    return parts.join(' · ');
  }

  function copyableFieldBox(title, value, copyLabel) {
    const val = value || '—';
    return `
      <div class="p-gutter-sm rounded-xs bg-light-surface-container-low border border-light-outline-variant flex flex-col gap-1">
        <div class="flex items-center justify-between gap-1">
          <span class="font-label text-label-sm text-light-on-surface-variant">${escapeHtml(title)}</span>
          ${value ? `<button type="button" data-copy-text="${escapeHtml(value)}" data-copy-label="${escapeHtml(copyLabel || title)}" title="复制${escapeHtml(copyLabel || title)}" class="text-label-sm text-light-primary hover:underline shrink-0">复制</button>` : ''}
        </div>
        <span class="font-mono text-mono-sm text-light-on-surface break-all">${escapeHtml(val)}</span>
      </div>`;
  }

  function renderWorkspaceHeader() {
    const d = currentDevice();
    const header = $('workspace-device-header');
    if (!d || !header) return;

    const ps = devicePresenceState(d);
    const caps = parseCapabilities(d);
    const noteParts = [
      d.notes || null,
      `连接模式：${connectivityLabel(d.connectivity)}`,
      `默认策略：${dispatchLabel(d.dispatch_mode)}`,
      d.presence_source ? `在线源：${d.presence_source}` : null,
    ].filter(Boolean);
    const note = noteParts.join(' · ');

    header.innerHTML = `
      <div class="flex flex-wrap items-start justify-between gap-gutter-md">
        <div class="flex flex-col gap-gutter-xs min-w-0">
          <div class="flex flex-wrap items-center gap-gutter-sm">
            <h1 class="font-headline text-headline-lg text-light-on-surface">${escapeHtml(d.name)}</h1>
            <span class="inline-flex items-center gap-gutter-xs px-gutter-sm py-gutter-xs rounded-xs ${statusBadgeClass(ps)}">
              <span class="w-1.5 h-1.5 rounded-full ${statusDotClass(ps)}"></span>
              <span class="font-label text-label-sm">${statusText(ps)}</span>
            </span>
            ${d.model ? `<span class="font-mono text-mono-sm text-light-primary bg-light-primary-container/20 px-gutter-sm py-0.5 rounded-xs">${escapeHtml(d.model)}</span>` : ''}
            <span class="font-mono text-mono-md text-light-on-surface-variant bg-light-surface-container-low px-gutter-sm py-0.5 rounded-xs border border-light-outline-variant tabular-nums">MAC ${escapeHtml(formatFullMac(d))}</span>
            ${d.serial_number ? `<span class="font-mono text-mono-sm text-light-on-surface-variant tabular-nums">${escapeHtml(d.serial_number)}</span>` : ''}
          </div>
          <p class="font-body text-body-sm text-light-on-surface-variant">${escapeHtml(note)}</p>
        </div>
        <div class="flex items-center gap-gutter-sm flex-wrap">
          <button type="button" id="toggle-protocol-btn" aria-expanded="${state.protocolOpen ? 'true' : 'false'}" class="inline-flex items-center gap-gutter-xs px-gutter-md py-gutter-xs rounded-xs bg-light-surface-container-low text-light-on-surface-variant border border-light-outline-variant hover:text-light-on-surface font-label text-label-md">
            <span class="material-symbols-outlined text-title-md">code</span>
            高级 / 协议详情
          </button>
          <button type="button" id="btn-edit-device" class="inline-flex items-center gap-gutter-xs px-gutter-md py-gutter-xs rounded-xs bg-light-surface-container-lowest text-light-on-surface border border-light-outline-variant hover:bg-light-surface-container-low font-label text-label-lg">
            <span class="material-symbols-outlined text-title-md">edit</span>
            编辑设备
          </button>
        </div>
      </div>
      <div id="protocol-details-panel" class="${state.protocolOpen ? '' : 'hidden'} pt-gutter-md border-t border-light-outline-variant flex flex-col gap-gutter-sm">
        <div class="grid grid-cols-1 md:grid-cols-4 gap-gutter-md">
          ${copyableFieldBox('控制下行主题', d.control_topic, '控制主题')}
          ${copyableFieldBox('上报主题', d.report_topic, '上报主题')}
          ${copyableFieldBox('在线状态主题 (State)', d.state_topic, '状态主题')}
          ${copyableFieldBox('Client ID / QoS', d.client_id ? `${d.client_id} (QoS ${d.qos ?? 1})` : `QoS ${d.qos ?? 1}`, 'Client ID')}
        </div>
        ${caps ? `
        <div class="p-gutter-sm rounded-xs bg-light-surface-container-low border border-light-outline-variant flex flex-wrap items-center gap-x-gutter-md gap-y-1 font-mono text-mono-sm text-light-on-surface-variant">
          <span><strong class="font-label text-light-on-surface">能力清单：</strong>${escapeHtml((caps.commands || []).join(', ') || '—')}</span>
          <span><strong class="font-label text-light-on-surface">OTA：</strong>${escapeHtml((caps.ota_types || ['app']).join(', '))}</span>
          ${caps.config_schema ? `<span><strong class="font-label text-light-on-surface">配置 Schema：</strong>${escapeHtml(caps.config_schema)}</span>` : ''}
        </div>` : ''}
      </div>
      <div class="pt-gutter-xs">
        <div role="tablist" aria-label="设备工作台视图" class="flex items-center gap-gutter-lg border-b border-light-outline-variant overflow-x-auto">
          <button role="tab" type="button" data-tab="overview" aria-selected="${state.tab === 'overview'}" class="${tabBtnClass(state.tab === 'overview')}">
            <span class="material-symbols-outlined text-title-md">dashboard</span>
            概览与控制
          </button>
          <button role="tab" type="button" data-tab="config" aria-selected="${state.tab === 'config'}" class="${tabBtnClass(state.tab === 'config')}">
            <span class="material-symbols-outlined text-title-md">tune</span>
            配置管理
          </button>
          <button role="tab" type="button" data-tab="gallery" aria-selected="${state.tab === 'gallery'}" class="${tabBtnClass(state.tab === 'gallery')}">
            <span class="material-symbols-outlined text-title-md">photo_library</span>
            图库与 AI
            ${state.imageCount ? `<span class="inline-flex items-center justify-center min-w-[20px] px-1.5 py-0.5 rounded-full bg-info-container text-on-info-container tabular-nums font-label text-label-sm">${state.imageCount}</span>` : ''}
          </button>
          <button role="tab" type="button" data-tab="ota" aria-selected="${state.tab === 'ota'}" class="${tabBtnClass(state.tab === 'ota')}">
            <span class="material-symbols-outlined text-title-md">system_update_alt</span>
            固件与 OTA
          </button>
        </div>
      </div>`;
  }

  function cmdStatusBadge(status) {
    const s = (status || '').toLowerCase();
    const labels = {
      superseded: '已覆盖',
      cancelled: '已取消',
      expired: '已过期',
      progress: '进行中',
      sent: '已发送',
      queued: '排队中',
      done: '完成',
      failed: '失败',
      acked: '已应答',
    };
    let cls = 'bg-info-container text-on-info-container';
    if (s === 'done' || s === 'acked' || s.includes('ok') || s.includes('success')) {
      cls = 'bg-success-container text-on-success-container';
    } else if (s.includes('fail') || s.includes('error')) {
      cls = 'bg-light-error-container text-light-on-error-container';
    } else if (s === 'superseded' || s === 'cancelled' || s === 'expired') {
      cls = 'bg-warning-container text-on-warning-container';
    }
    const text = labels[s] || status || '—';
    return `<span class="inline-flex items-center gap-1 px-gutter-sm py-0.5 rounded-xs ${cls} font-label text-label-sm">${escapeHtml(text)}</span>`;
  }

  function otaProgressFromCommands(commands) {
    const row = (commands || []).find((c) => c.cmd === 'ota_update'
      && !['done', 'failed', 'superseded', 'cancelled'].includes(String(c.status || '').toLowerCase()));
    const fallback = (commands || []).find((c) => c.cmd === 'ota_update');
    const use = row || fallback;
    if (!use) return null;
    const ack = parseAckJson(use.ack_json);
    const data = ack && typeof ack.data === 'object' ? ack.data : null;
    let percent = null;
    if (data && data.percent != null) percent = Number(data.percent);
    else if (ack && ack.percent != null) percent = Number(ack.percent);
    if (percent != null && !Number.isFinite(percent)) percent = null;
    if (percent != null) percent = Math.max(0, Math.min(100, Math.round(percent)));
    const phase = (ack && (ack.phase || ack.status)) || use.status || null;
    const failed = String(use.status || '').toLowerCase() === 'failed'
      || phase === 'failed'
      || (ack && ack.success === false);
    if (!failed && (phase === 'boot_confirmed' || phase === 'done')) percent = 100;
    return {
      phase,
      failed,
      percent,
      message: (ack && ack.message) || use.error || '',
      bytes: data && data.bytes != null ? Number(data.bytes) : null,
      total: data && data.total != null ? Number(data.total) : null,
    };
  }

  function renderOverviewPanel() {
    const d = currentDevice();
    const panel = $('workspace-tab-panels');
    if (!d || !panel) return;

    const pwrCard = powerCardDisplay(d);
    const net = d.communication_type || '—';
    const latestImg = state.images[0];
    const imgUrl = latestImg
      ? `/api/images/${latestImg.id}/file?annotated=${state.previewAnnotated && latestImg.annotated_path ? '1' : '0'}&t=${Date.now()}`
      : '';
    const latestMeta = latestImg ? parseImageMeta(latestImg) : {};
    const latestSnap = latestImg ? imageDeviceSnapshot(latestImg, d) : { info: null, fromSnapshot: false };
    const latestBat = formatBatterySummary(latestSnap.info);
    const latestRes = latestImg ? imageResolutionText(latestImg) : '—';
    const latestSize = latestImg ? formatBytes(latestImg.size_bytes || latestMeta.size) : '—';
    const latestFmt = latestImg
      ? `${String(latestImg.format || latestMeta.format || 'jpeg').toUpperCase()}${latestMeta.quality != null ? ` Q${latestMeta.quality}` : ''}`
      : '';
    const imgMeta = latestImg
      ? `${latestImg.image_id || latestImg.id} · ${fmtTime(imageCaptureTs(latestImg))}`
      : '暂无上报图片';
    const imgBadges = latestImg
      ? [
          `分辨率 ${latestRes}`,
          `大小 ${latestSize}`,
          latestFmt || null,
          latestImg.trigger_type ? `触发 ${latestImg.trigger_type}` : null,
          latestBat ? `供电/电量 ${latestBat}` : null,
          latestSnap.info?.communication_type ? `网络 ${latestSnap.info.communication_type}` : null,
          latestImg.detection_count != null ? `AI 检测 ${latestImg.detection_count}` : null,
          latestMeta._chunked?.total_chunks ? `分片 ${latestMeta._chunked.total_chunks} 块` : null,
        ]
          .filter(Boolean)
          .map((t) => `<span class="inline-flex items-center px-gutter-sm py-0.5 rounded-xs bg-light-surface-container-low border border-light-outline-variant font-mono text-mono-sm text-light-on-surface-variant tabular-nums">${escapeHtml(t)}</span>`)
          .join('')
      : '';

    const cmdRows = state.commands.slice(0, 20).map((r) => {
      let statusCell = cmdStatusBadge(r.status);
      const ack = parseAckJson(r.ack_json);
      if (r.cmd === 'ota_update') {
        const data = ack && typeof ack.data === 'object' ? ack.data : null;
        let pct = data && data.percent != null
          ? Number(data.percent)
          : (ack && ack.percent != null ? Number(ack.percent) : null);
        if (pct != null && Number.isFinite(pct)) {
          statusCell += ` <span class="font-mono text-mono-sm text-light-on-surface-variant">${Math.round(pct)}%</span>`;
        }
      } else if (r.cmd === 'config_update' || r.cmd === 'config_set') {
        const rr = ack && (ack.reboot_required ?? ack.data?.reboot_required);
        const rb = ack && (ack.rebooting ?? ack.data?.rebooting);
        if (rb === true) {
          statusCell += ' <span class="inline-flex items-center px-1.5 py-0.5 rounded-xs bg-info-container text-on-info-container font-label text-label-sm">重启中</span>';
        } else if (rr === true) {
          statusCell += ' <span class="inline-flex items-center px-1.5 py-0.5 rounded-xs bg-warning-container text-on-warning-container font-label text-label-sm">需重启</span>';
        }
      }
      const detailHint = formatCommandDetail(r);
      const canCancel = ['queued', 'sent'].includes(String(r.status || '').toLowerCase());
      const expanded = state.expandedCmdId === r.id;
      const expandedJson = expanded
        ? JSON.stringify({
            cmd: r.cmd,
            request_id: r.request_id,
            status: r.status,
            dispatch_mode: r.dispatch_mode,
            retain: Boolean(r.retain),
            ttl_s: r.ttl_s || null,
            error: r.error || null,
            params: parseJsonSafe(r.params_json),
            ack,
          }, null, 2)
        : '';
      return `
      <tr class="hover:bg-light-surface-container-low/60">
        <td class="py-gutter-sm pr-gutter-md font-mono text-mono-sm text-light-on-surface-variant tabular-nums align-top">${fmtTimeShort(r.created_at)}</td>
        <td class="py-gutter-sm pr-gutter-md font-body text-body-md text-light-on-surface align-top">${escapeHtml(CMD_LABELS[r.cmd] || r.cmd)}</td>
        <td class="py-gutter-sm pr-gutter-md font-body text-body-sm text-light-on-surface-variant align-top">${escapeHtml(dispatchLabel(r.dispatch_mode))}${r.retain ? ' <span title="Retain=1" class="text-light-primary font-mono">*</span>' : ''}${r.ttl_s ? ` <span class="font-mono text-label-sm">(${r.ttl_s}s)</span>` : ''}</td>
        <td class="py-gutter-sm pr-gutter-md align-top">
          <div class="flex flex-wrap items-center gap-1">${statusCell}${canCancel ? `<button type="button" data-cancel-cmd="${escapeHtml(r.id)}" class="ml-1 text-label-sm text-light-error hover:underline">取消</button>` : ''}</div>
          ${detailHint ? `<p class="font-mono text-mono-sm ${r.status === 'failed' ? 'text-light-error' : 'text-light-on-surface-variant'} mt-0.5 break-words max-w-xs">${escapeHtml(detailHint)}</p>` : ''}
        </td>
        <td class="py-gutter-sm font-mono text-mono-sm text-light-on-surface-variant tabular-nums align-top">
          <div class="flex items-center justify-between gap-2">
            <span class="break-all">${escapeHtml(r.request_id || '—')}</span>
            <button type="button" data-toggle-cmd="${escapeHtml(r.id)}" class="text-label-sm text-light-primary hover:underline shrink-0">${expanded ? '收起' : '详情'}</button>
          </div>
        </td>
      </tr>
      ${expanded ? `
      <tr class="bg-light-surface-container-low">
        <td colspan="5" class="p-gutter-sm">
          <pre class="p-gutter-sm rounded-xs bg-light-surface border border-light-outline-variant font-mono text-mono-sm text-light-on-surface overflow-x-auto max-h-60">${escapeHtml(expandedJson)}</pre>
        </td>
      </tr>` : ''}`;
    }).join('');

    const deviceEvents = state.events
      .filter((e) => !e.device_id || e.device_id === d.id)
      .slice(0, 12);

    const eventItems = deviceEvents.length
      ? deviceEvents.map((e) => {
        const imgId = e.kind === 'image' ? (e.payload?.image_id || parseJsonSafe(e.payload_json)?.image_id) : null;
        return `
        <li class="p-gutter-sm rounded-xs bg-light-surface-container-low border border-light-outline-variant flex items-start justify-between gap-gutter-sm">
          <div class="flex flex-col gap-0.5 min-w-0">
            <span class="font-label text-label-md text-light-on-surface">${escapeHtml(EVENT_LABELS[e.kind] || e.kind || '事件')}</span>
            <span class="font-body text-body-sm text-light-on-surface-variant break-words">${escapeHtml(e.summary || '')}</span>
            ${imgId ? `<button type="button" data-image-id="${escapeHtml(imgId)}" class="self-start text-label-sm text-light-primary hover:underline mt-0.5">查看该抓拍 →</button>` : ''}
          </div>
          <span class="font-mono text-mono-sm text-light-on-surface-variant tabular-nums shrink-0">${fmtTimeShort(e.created_at || e.ts)}</span>
        </li>`;
      }).join('')
      : '<li class="font-body text-body-sm text-light-on-surface-variant text-center py-gutter-md">暂无事件</li>';

    clampSessionDispatch(d);
    const dispatchOptions = buildDispatchOptionsHtml(d, state.sessionDispatch);
    const riskHint = dispatchRiskHint(d);
    const sleepBlocked = d.connectivity === 'always_online';

    panel.innerHTML = `
      <section aria-label="设备关键遥测" class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-gutter-md items-stretch">
        ${telemetryCard('固件与硬件版本', 'memory', escapeHtml(d.software_version || '—'), escapeHtml(d.hardware_version || '—'))}
        ${telemetryCard('电量与供电方式', 'battery_charging_full', escapeHtml(pwrCard.main), escapeHtml(pwrCard.sub))}
        ${telemetryCard('通信链路', 'wifi', escapeHtml(net), escapeHtml(fmtRelative(d.last_seen_at)))}
        ${telemetryCard('最近上报', 'schedule', escapeHtml(fmtRelative(d.last_seen_at)), escapeHtml(fmtTime(d.last_seen_at)))}
      </section>
      <div class="grid grid-cols-1 lg:grid-cols-12 gap-gutter-lg items-start mt-gutter-lg">
        <div class="lg:col-span-7 flex flex-col gap-gutter-lg">
          <article class="p-gutter-lg rounded-sm bg-light-surface-container-lowest border border-light-outline-variant flex flex-col gap-gutter-md">
            <header class="flex flex-wrap items-center justify-between gap-gutter-sm border-b border-light-outline-variant pb-gutter-sm">
              <div>
                <h2 class="font-headline text-title-lg text-light-on-surface">远程控制与下发策略</h2>
                <p class="font-body text-body-sm text-light-on-surface-variant">选择本次策略与可选有效期（TTL），再执行快捷指令</p>
              </div>
              <div class="flex flex-wrap items-center gap-gutter-sm">
                <label class="flex items-center gap-gutter-xs font-label text-label-sm text-light-on-surface-variant">
                  策略
                  <select id="dispatch-override" class="dispatch-select rounded-xs border border-light-outline-variant bg-light-surface text-body-sm">${dispatchOptions}</select>
                </label>
                <label class="flex items-center gap-gutter-xs font-label text-label-sm text-light-on-surface-variant" title="指令有效期（超过后设备侧自动拒绝并返回 410 Expired）">
                  TTL
                  <select id="ttl-override" class="rounded-xs border border-light-outline-variant bg-light-surface text-body-sm py-1 px-2">${buildTtlOptionsHtml(state.sessionTtl)}</select>
                </label>
                <button type="button" data-action="clear-retain" title="清除 Broker 上该设备控制主题的 Retain 消息" class="inline-flex items-center gap-gutter-xs px-gutter-sm py-1 rounded-xs bg-transparent text-light-on-surface-variant border border-light-outline-variant hover:border-light-error hover:text-light-error font-label text-label-sm">
                  <span class="material-symbols-outlined text-body-lg">delete_sweep</span>
                  清除保留
                </button>
              </div>
            </header>
            ${riskHint ? `<p id="dispatch-risk-hint" class="px-gutter-sm py-gutter-xs rounded-xs bg-warning-container text-on-warning-container font-body text-body-sm">${escapeHtml(riskHint)}</p>` : ''}
            <div class="flex flex-wrap items-center gap-gutter-sm">
              <button type="button" data-cmd="capture" data-params='{"enable_ai":true,"store_to_sd":false}' title="远程抓拍并开启 AI 推理" class="cmd-trigger inline-flex items-center gap-gutter-sm px-gutter-md py-gutter-sm rounded-xs bg-light-primary text-light-on-primary border border-light-primary hover:bg-light-primary-container font-label text-label-lg">
                <span class="material-symbols-outlined text-title-lg">photo_camera</span>
                拍照 + AI
              </button>
              <button type="button" data-cmd="capture" data-params='{"enable_ai":false}' title="远程抓拍，不上报 AI 结果" class="cmd-trigger inline-flex items-center gap-gutter-sm px-gutter-md py-gutter-sm rounded-xs bg-light-surface-container-lowest text-light-on-surface border border-light-outline-variant hover:bg-light-surface-container-low font-label text-label-lg">
                拍照（无 AI）
              </button>
              <button type="button" data-action="config-fetch" class="inline-flex items-center gap-gutter-sm px-gutter-md py-gutter-sm rounded-xs bg-light-surface-container-lowest text-light-on-surface border border-light-outline-variant hover:bg-light-surface-container-low font-label text-label-lg">
                <span class="material-symbols-outlined text-title-md">cloud_download</span>
                拉取最新配置
              </button>
              <button type="button" data-cmd="sleep" data-params='{"duration_sec":0}' ${sleepBlocked ? 'disabled' : ''} title="${sleepBlocked ? '当前设备为常连/全速模式，不支持远程休眠（请先通过远程配置切换为低功耗模式）' : '按定时配置立即进入低功耗休眠'}" class="cmd-trigger inline-flex items-center gap-gutter-xs px-gutter-md py-gutter-sm rounded-xs bg-light-surface-container-lowest text-light-on-surface-variant border border-light-outline-variant font-label text-label-md ${sleepBlocked ? 'opacity-50 cursor-not-allowed' : 'hover:bg-light-surface-container-low'}">
                <span class="material-symbols-outlined text-title-md">bedtime</span>
                休眠
              </button>
              <button type="button" data-cmd="task_completed" data-params='{}' title="通知设备当前任务已完成" class="cmd-trigger inline-flex items-center gap-gutter-xs px-gutter-md py-gutter-sm rounded-xs bg-light-surface-container-lowest text-light-on-surface-variant border border-light-outline-variant hover:bg-light-surface-container-low font-label text-label-md">
                <span class="material-symbols-outlined text-title-md">task_alt</span>
                任务完成
              </button>
              <button type="button" data-action="caps-fetch" title="查询设备型号、连接模式与支持的能力清单 (caps_report)" class="inline-flex items-center gap-gutter-xs px-gutter-md py-gutter-sm rounded-xs bg-light-surface-container-lowest text-light-on-surface border border-light-outline-variant hover:bg-light-surface-container-low font-label text-label-md">
                <span class="material-symbols-outlined text-title-md">info</span>
                探测能力
              </button>
              <button type="button" data-action="device-reboot" title="远程复位重启设备（用于使需重启生效的配置生效）" class="inline-flex items-center gap-gutter-xs px-gutter-md py-gutter-sm rounded-xs bg-light-surface-container-lowest text-light-error border border-light-outline-variant hover:border-light-error hover:bg-light-error-container font-label text-label-md">
                <span class="material-symbols-outlined text-title-md">restart_alt</span>
                重启设备
              </button>
            </div>
            <p class="font-body text-body-sm text-light-on-surface-variant border-t border-light-outline-variant pt-gutter-sm">CT-Remote/1：可自由选择任意下发策略。「智能路由」对常连在线设备直发（retain=0），对深睡/离线设备自动队列并投影队首 Retain（零额外等待）。</p>
          </article>
          <section class="p-gutter-lg rounded-sm bg-light-surface-container-lowest border border-light-outline-variant flex flex-col gap-gutter-md">
            <header>
              <h2 class="font-headline text-title-lg text-light-on-surface">最近指令历史</h2>
              <p class="font-body text-body-sm text-light-on-surface-variant">通过 request_id 关联设备 ACK</p>
            </header>
            <div class="overflow-x-auto">
              <table class="w-full text-left border-collapse">
                <thead>
                  <tr class="border-b border-light-outline-variant text-light-on-surface-variant">
                    <th class="py-gutter-sm pr-gutter-md font-label text-label-md">时间</th>
                    <th class="py-gutter-sm pr-gutter-md font-label text-label-md">指令</th>
                    <th class="py-gutter-sm pr-gutter-md font-label text-label-md">下发策略</th>
                    <th class="py-gutter-sm pr-gutter-md font-label text-label-md">状态</th>
                    <th class="py-gutter-sm font-label text-label-md">request_id</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-light-outline-variant">
                  ${cmdRows || '<tr><td colspan="5" class="py-gutter-lg text-center font-body text-body-sm text-light-on-surface-variant">暂无指令记录</td></tr>'}
                </tbody>
              </table>
            </div>
          </section>
        </div>
        <div class="lg:col-span-5 flex flex-col gap-gutter-lg">
          <section class="p-gutter-lg rounded-sm bg-light-surface-container-lowest border border-light-outline-variant flex flex-col gap-gutter-md">
            <header class="flex items-center justify-between gap-gutter-sm flex-wrap">
              <div>
                <h2 class="font-headline text-title-lg text-light-on-surface">最新上报抓拍</h2>
                <p class="font-body text-body-sm text-light-on-surface-variant tabular-nums">${escapeHtml(imgMeta)}</p>
              </div>
              <div class="inline-flex rounded-xs border border-light-outline-variant bg-light-surface-container-low p-0.5" role="group">
                <button type="button" id="btn-preview-ai" class="px-gutter-sm py-gutter-xs rounded-xs font-label text-label-sm ${state.previewAnnotated ? 'bg-light-surface-container-lowest text-light-on-surface border border-light-outline-variant' : 'text-light-on-surface-variant'}">AI 标注</button>
                <button type="button" id="btn-preview-raw" class="px-gutter-sm py-gutter-xs rounded-xs font-label text-label-sm ${!state.previewAnnotated ? 'bg-light-surface-container-lowest text-light-on-surface border border-light-outline-variant' : 'text-light-on-surface-variant'}">原图</button>
              </div>
            </header>
            <div class="rounded-sm overflow-hidden border border-light-outline-variant bg-light-surface-container min-h-[14rem] flex items-center justify-center">
              ${latestImg ? `<button type="button" data-image-id="${escapeHtml(latestImg.id)}" title="点击查看原图与完整元数据" class="w-full block cursor-pointer"><img src="${imgUrl}" alt="最新抓拍" class="w-full max-h-56 object-contain block"></button>` : '<p class="font-body text-body-sm text-light-on-surface-variant p-gutter-lg">尚无图片上报</p>'}
            </div>
            ${imgBadges ? `<div class="flex flex-wrap gap-1.5">${imgBadges}</div>` : ''}
            ${latestImg ? `<div class="flex items-center justify-between gap-gutter-sm"><button type="button" data-image-id="${escapeHtml(latestImg.id)}" class="font-label text-label-md text-light-on-surface-variant hover:text-light-on-surface hover:underline">查看完整元数据</button><button type="button" data-tab-jump="gallery" class="font-label text-label-md text-light-primary hover:underline">进入图库查看 →</button></div>` : ''}
          </section>
          <section class="p-gutter-lg rounded-sm bg-light-surface-container-lowest border border-light-outline-variant flex flex-col gap-gutter-md">
            <header class="flex items-center justify-between gap-gutter-sm border-b border-light-outline-variant pb-gutter-sm">
              <div class="flex items-center gap-gutter-sm">
                <span id="sse-status-dot" class="w-2 h-2 rounded-full ${state.sseStatus === 'live' ? 'bg-success' : 'bg-warning'}"></span>
                <h2 class="font-headline text-title-lg text-light-on-surface">实时事件流</h2>
              </div>
              <span id="sse-status-text" class="font-mono text-mono-sm text-light-on-surface-variant">${state.sseStatus === 'live' ? 'SSE 订阅中' : 'SSE 重连中…'}</span>
            </header>
            <ul id="sse-event-list" class="flex flex-col gap-gutter-sm max-h-80 overflow-y-auto">${eventItems}</ul>
          </section>
        </div>
      </div>`;
  }

  function telemetryCard(title, icon, main, sub) {
    return `
      <article class="h-full p-gutter-md rounded-sm bg-light-surface-container-lowest border border-light-outline-variant flex flex-col justify-between gap-gutter-sm">
        <header class="flex items-center justify-between gap-gutter-sm">
          <h3 class="font-label text-label-md text-light-on-surface-variant">${title}</h3>
          <span class="material-symbols-outlined text-title-md text-light-on-surface-variant">${icon}</span>
        </header>
        <div class="flex flex-col gap-gutter-xs">
          <p class="font-headline text-headline-md text-light-on-surface tabular-nums">${main}</p>
          <p class="font-body text-body-sm text-light-on-surface-variant tabular-nums">${sub}</p>
        </div>
      </article>`;
  }

  function updateConfigJsonStatus() {
    const ed = $('config-editor');
    const badge = $('config-json-status');
    if (!ed || !badge) return;
    const raw = ed.value.trim();
    if (!raw) {
      badge.className = 'inline-flex items-center px-gutter-sm py-0.5 rounded-xs bg-light-surface-container text-light-on-surface-variant font-label text-label-sm';
      badge.textContent = '空';
      return;
    }
    try {
      JSON.parse(raw);
      badge.className = 'inline-flex items-center px-gutter-sm py-0.5 rounded-xs bg-success-container text-on-success-container font-label text-label-sm';
      badge.textContent = state.configDirty ? 'JSON 有效 · 已修改' : 'JSON 有效';
    } catch (err) {
      badge.className = 'inline-flex items-center px-gutter-sm py-0.5 rounded-xs bg-light-error-container text-light-on-error-container font-label text-label-sm';
      badge.textContent = 'JSON 语法错误';
      badge.title = err?.message || '';
    }
  }

  function renderConfigPanel() {
    const d = currentDevice();
    const panel = $('workspace-tab-panels');
    if (!d || !panel) return;
    panel.innerHTML = `
      <section class="p-gutter-lg rounded-sm bg-light-surface-container-lowest border border-light-outline-variant flex flex-col gap-gutter-md">
        <header class="flex flex-wrap items-center justify-between gap-gutter-sm">
          <div>
            <h2 class="font-headline text-title-lg text-light-on-surface">配置编辑与下发</h2>
            <p id="config-meta" class="font-body text-body-sm text-light-on-surface-variant">加载中…</p>
          </div>
          <div class="flex flex-wrap items-center gap-gutter-sm">
            <label class="flex items-center gap-gutter-xs font-label text-label-sm text-light-on-surface-variant">
              拉取范围
              <select id="config-sections-select" class="rounded-xs border border-light-outline-variant bg-light-surface text-body-sm py-1.5 px-2">
                ${[
                  ['', '全量配置'],
                  ['mqtt_service', '仅 MQTT 配置'],
                  ['power_mode_config', '仅功耗模式'],
                  ['device_service', '仅图像与补光'],
                  ['network_service', '仅网络配置'],
                  ['ai_debug', '仅 AI 参数'],
                ].map(([v, l]) => `<option value="${v}"${state.configSectionPreset === v ? ' selected' : ''}>${l}</option>`).join('')}
              </select>
            </label>
            <label class="flex items-center gap-gutter-xs font-label text-label-sm text-light-on-surface-variant">
              本次策略
              <select id="dispatch-override-config" class="dispatch-select rounded-xs border border-light-outline-variant bg-light-surface text-body-sm">${dispatchSelectOptions(d)}</select>
            </label>
            <button type="button" id="btn-config-fetch" class="inline-flex items-center gap-gutter-xs px-gutter-md py-gutter-sm rounded-xs bg-light-primary text-light-on-primary border border-light-primary font-label text-label-lg">从设备拉取</button>
            <button type="button" id="btn-config-push" class="inline-flex items-center gap-gutter-xs px-gutter-md py-gutter-sm rounded-xs border border-light-outline-variant bg-light-surface-container-low font-label text-label-lg">下发当前编辑</button>
          </div>
        </header>
        <div class="flex flex-wrap items-center justify-between gap-gutter-sm">
          <div class="flex flex-wrap gap-gutter-sm">
            <button type="button" id="btn-config-format" class="px-gutter-md py-gutter-xs rounded-xs border border-light-outline-variant font-label text-label-md">格式化 JSON</button>
            <button type="button" id="btn-config-copy" class="px-gutter-md py-gutter-xs rounded-xs border border-light-outline-variant font-label text-label-md">复制</button>
            <button type="button" id="btn-config-reload" class="px-gutter-md py-gutter-xs rounded-xs border border-light-outline-variant font-label text-label-md">重新加载缓存</button>
          </div>
          <span id="config-json-status" class="inline-flex items-center px-gutter-sm py-0.5 rounded-xs bg-light-surface-container text-light-on-surface-variant font-label text-label-sm">—</span>
        </div>
        <div id="config-reboot-banner" class="hidden flex flex-wrap items-center justify-between gap-gutter-sm px-gutter-md py-gutter-sm rounded-xs bg-warning-container text-on-warning-container border border-warning">
          <span id="config-reboot-msg" class="font-label text-label-md"></span>
          <button type="button" data-action="device-reboot" class="inline-flex items-center gap-1 px-gutter-md py-1 rounded-xs bg-light-surface-container-lowest text-light-on-surface border border-light-outline-variant hover:border-light-error font-label text-label-md">立即重启设备</button>
        </div>
        <textarea id="config-editor" spellcheck="false" placeholder="尚无缓存配置。点击「从设备拉取」等待设备上报 config_get。" class="w-full min-h-[420px] font-mono text-mono-sm rounded-xs border border-light-outline-variant bg-light-surface p-gutter-md text-light-on-surface focus:border-light-primary focus:ring-0"></textarea>
        <p class="font-body text-body-sm text-light-on-surface-variant">支持局部 JSON 下发（仅填写需修改的模块）；下发前请确认右上角显示「JSON 有效」。</p>
      </section>`;
    const cfgDispatch = $('dispatch-override-config');
    if (cfgDispatch) cfgDispatch.value = state.sessionDispatch;
    syncConfigEditor(true);
  }

  function clampSessionDispatch() {
    /* CT-Remote/1 §5.3: never override or disable the operator's chosen dispatch mode. */
  }

  function buildDispatchOptionsHtml(d, selectedValue) {
    const cur = selectedValue == null ? '' : selectedValue;
    return ['', 'auto', 'immediate', 'queue_retain', 'retain', 'after_image'].map((v) => {
      const label = v === '' ? `默认 · ${dispatchLabel(d.dispatch_mode || 'auto')}` : dispatchLabel(v);
      const sel = cur === v ? ' selected' : '';
      return `<option value="${v}"${sel}>${escapeHtml(label)}</option>`;
    }).join('');
  }

  function dispatchSelectOptions(d) {
    return buildDispatchOptionsHtml(d, state.sessionDispatch);
  }

  /** Resolve explicit dispatch_mode for API calls without mutating user choice. */
  function resolveDispatchMode(d, selectEl) {
    let mode = (selectEl && selectEl.value) || state.sessionDispatch || undefined;
    if (mode === '') mode = undefined;
    return mode;
  }

  function filteredGalleryImages() {
    const f = state.galleryFilter || 'all';
    if (f === 'all') return state.images;
    if (f === 'ai') return state.images.filter((img) => Number(img.detection_count || 0) > 0);
    return state.images.filter((img) => String(img.trigger_type || '').toLowerCase() === f);
  }

  function renderGalleryPanel() {
    const panel = $('workspace-tab-panels');
    if (!panel) return;
    const triggers = Array.from(new Set(state.images.map((i) => String(i.trigger_type || '').toLowerCase()).filter(Boolean)));
    const aiCount = state.images.filter((i) => Number(i.detection_count || 0) > 0).length;
    const filterChips = [
      ['all', `全部 ${state.images.length}`],
      ['ai', `含 AI 目标 ${aiCount}`],
      ...triggers.map((t) => [t, t]),
    ].map(([key, label]) => {
      const active = state.galleryFilter === key;
      const cls = active
        ? 'px-gutter-sm py-0.5 rounded-xs bg-light-on-surface text-light-surface font-label text-label-sm'
        : 'px-gutter-sm py-0.5 rounded-xs bg-light-surface-container text-light-on-surface-variant border border-light-outline-variant hover:text-light-on-surface font-label text-label-sm';
      return `<button type="button" class="${cls}" data-gallery-filter="${escapeHtml(key)}">${escapeHtml(label)}</button>`;
    }).join('');
    const visible = filteredGalleryImages();
    const grid = visible.length
      ? visible.map((img) => {
        const ann = state.galleryAnnotated && img.annotated_path;
        const url = `/api/images/${img.id}/file?annotated=${ann ? '1' : '0'}`;
        const meta = parseImageMeta(img);
        const snap = imageDeviceSnapshot(img, null);
        const bat = formatBatterySummary(snap.info);
        const res = imageResolutionText(img);
        const size = formatBytes(img.size_bytes || meta.size);
        return `
          <button type="button" class="text-left rounded-sm border border-light-outline-variant overflow-hidden bg-light-surface-container-lowest hover:border-light-primary transition-colors flex flex-col" data-image-id="${escapeHtml(img.id)}">
            <img src="${url}" alt="" loading="lazy" class="w-full h-32 object-cover bg-light-surface-container block">
            <div class="p-gutter-sm flex flex-col gap-1 font-body text-body-sm text-light-on-surface-variant">
              <div class="flex items-center justify-between gap-1 font-mono text-mono-sm text-light-on-surface tabular-nums">
                <span>${escapeHtml(res)}</span>
                <span>${escapeHtml(size)}</span>
              </div>
              <div class="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-label-sm tabular-nums">
                <span>${fmtTimeShort(imageCaptureTs(img))}</span>
                <span>· ${escapeHtml(img.trigger_type || '?')}</span>
                <span>· AI ${img.detection_count || 0}</span>
                ${bat ? `<span class="text-light-primary">· ${escapeHtml(bat)}</span>` : ''}
              </div>
            </div>
          </button>`;
      }).join('')
      : '<p class="col-span-full font-body text-body-sm text-light-on-surface-variant text-center py-gutter-xl border border-dashed border-light-outline-variant rounded-sm">当前筛选条件下暂无图片</p>';

    panel.innerHTML = `
      <section class="p-gutter-lg rounded-sm bg-light-surface-container-lowest border border-light-outline-variant flex flex-col gap-gutter-md">
        <header class="flex flex-wrap items-center justify-between gap-gutter-sm">
          <div>
            <h2 class="font-headline text-title-lg text-light-on-surface">图库与 AI 标注</h2>
            <p class="font-body text-body-sm text-light-on-surface-variant tabular-nums">显示 ${visible.length} / ${state.images.length} 张 · 点击任意卡片查看完整元数据（支持 ← / → 翻页）</p>
          </div>
          <div class="flex items-center gap-gutter-md flex-wrap">
            <label class="inline-flex items-center gap-gutter-xs font-body text-body-sm text-light-on-surface cursor-pointer" title="切换缩略图是否叠加 AI 检测框（非按 AI 结果筛选）">
              <input type="checkbox" id="gallery-annotated-toggle" class="rounded-xs border-light-outline-variant text-light-primary focus:ring-light-primary" ${state.galleryAnnotated ? 'checked' : ''}>
              显示 AI 标注框
            </label>
            <button type="button" id="btn-gallery-refresh" class="px-gutter-md py-gutter-xs rounded-xs border border-light-outline-variant font-label text-label-md">刷新</button>
          </div>
        </header>
        <div class="flex flex-wrap items-center gap-gutter-xs" role="group" aria-label="图库筛选">${filterChips}</div>
        <div class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-gutter-md">${grid}</div>
      </section>`;
  }

  function renderOtaPanel() {
    const d = currentDevice();
    const panel = $('workspace-tab-panels');
    if (!d || !panel) return;
    const otaProg = otaProgressFromCommands(state.commands);
    const phase = otaProg?.phase || latestOtaPhase(state.commands);
    const percent = otaProg?.percent;
    const fwList = state.firmware.length
      ? state.firmware.map((f) => `
        <article class="p-gutter-md rounded-sm border border-light-outline-variant bg-light-surface-container-low flex flex-wrap items-center justify-between gap-gutter-md">
          <div>
            <p class="font-label text-label-lg text-light-on-surface">${escapeHtml(f.firmware_type)} ${escapeHtml(f.version || '')}</p>
            <p class="font-body text-body-sm text-light-on-surface-variant">${escapeHtml(f.filename)} · ${(f.size_bytes / 1024 / 1024).toFixed(2)} MB · ${fmtTime(f.created_at)}</p>
            ${f.notes ? `<p class="font-body text-body-sm text-light-on-surface-variant">${escapeHtml(f.notes)}</p>` : ''}
          </div>
          <div class="flex flex-wrap gap-gutter-sm">
            <button type="button" class="ota-send px-gutter-md py-gutter-sm rounded-xs bg-light-primary text-light-on-primary border border-light-primary font-label text-label-md" data-fw-id="${escapeHtml(f.id)}" data-fw-type="${escapeHtml(f.firmware_type)}">一键 OTA</button>
            <a href="/api/firmware/${escapeHtml(f.id)}/download" target="_blank" rel="noopener" class="inline-flex items-center px-gutter-md py-gutter-sm rounded-xs border border-light-outline-variant font-label text-label-md">下载</a>
            <button type="button" class="ota-delete px-gutter-md py-gutter-sm rounded-xs border border-light-error text-light-error font-label text-label-md" data-fw-id="${escapeHtml(f.id)}">删除</button>
          </div>
        </article>`).join('')
      : '<p class="font-body text-body-sm text-light-on-surface-variant py-gutter-lg text-center border border-dashed border-light-outline-variant rounded-sm">尚未上传固件包</p>';

    const pctLabel = percent != null
      ? `${percent}%${otaProg?.bytes != null && otaProg?.total ? ` (${(otaProg.bytes / 1024).toFixed(0)}/${(otaProg.total / 1024).toFixed(0)} KB)` : ''}`
      : '—';
    const barWidth = percent != null ? `${percent}%` : '0%';
    const showBanner = !!(phase || percent != null);
    const isFailed = !!(otaProg?.failed || phase === 'failed');
    const isDone = !isFailed && (phase === 'boot_confirmed' || phase === 'done');
    const bannerTone = isFailed
      ? 'bg-light-error-container text-light-on-error-container border-light-error/40'
      : (isDone
        ? 'bg-success-container text-on-success-container border-success/30'
        : 'bg-info-container text-on-info-container border-light-outline-variant');
    const barTone = isFailed ? 'bg-light-error' : (isDone ? 'bg-success' : 'bg-light-primary');
    panel.innerHTML = `
      <section class="p-gutter-md rounded-sm border ${bannerTone} mb-gutter-lg ${showBanner ? '' : 'hidden'}" id="ota-phase-banner">
        <div class="flex flex-wrap items-center justify-between gap-gutter-sm mb-gutter-sm">
          <p class="font-label text-label-md">当前 OTA：<span id="ota-phase-text">${escapeHtml(String(phase || '—'))}</span></p>
          <p class="font-mono text-mono-sm tabular-nums" id="ota-percent-text">${escapeHtml(pctLabel)}</p>
        </div>
        <div class="h-2 rounded-xs bg-light-surface-container overflow-hidden border border-light-outline-variant/40">
          <div id="ota-percent-bar" class="h-full ${barTone} transition-all duration-state-change" style="width:${barWidth}"></div>
        </div>
        <p id="ota-phase-msg" class="font-body text-body-sm mt-gutter-sm ${otaProg?.message ? '' : 'hidden'}">${escapeHtml(otaProg?.message || '')}</p>
      </section>
      <section class="p-gutter-lg rounded-sm bg-light-surface-container-lowest border border-light-outline-variant flex flex-col gap-gutter-md mb-gutter-lg">
        <h2 class="font-headline text-title-lg text-light-on-surface">上传固件包</h2>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-gutter-md">
          <label class="flex flex-col gap-1 font-label text-label-sm text-light-on-surface-variant">类型
            <select id="fw-type" class="rounded-xs border border-light-outline-variant bg-light-surface text-body-sm py-2">
              ${['app', 'web', 'fsbl', 'wifi', 'ai_1', 'ai_2'].map((t) => `<option value="${t}">${t}</option>`).join('')}
            </select>
          </label>
          <label class="flex flex-col gap-1 font-label text-label-sm text-light-on-surface-variant">版本备注
            <input id="fw-version" class="rounded-xs border border-light-outline-variant bg-light-surface text-body-sm py-2 px-2" placeholder="可选">
          </label>
          <label class="flex flex-col gap-1 font-label text-label-sm text-light-on-surface-variant sm:col-span-2">备注
            <input id="fw-notes" class="rounded-xs border border-light-outline-variant bg-light-surface text-body-sm py-2 px-2" placeholder="可选">
          </label>
          <label class="flex flex-col gap-1 font-label text-label-sm text-light-on-surface-variant sm:col-span-2">固件文件
            <input type="file" id="fw-file" class="text-body-sm">
          </label>
        </div>
        <div class="flex flex-wrap items-center gap-gutter-sm">
          <button type="button" id="btn-fw-upload" class="inline-flex items-center px-gutter-md py-gutter-sm rounded-xs bg-light-primary text-light-on-primary border border-light-primary font-label text-label-lg">上传固件</button>
        </div>
        <p class="font-body text-body-sm text-light-on-surface-variant">仅上传到云端固件库，不会下发到设备。</p>
      </section>
      <section class="flex flex-col gap-gutter-md">
        <header class="flex flex-wrap items-center justify-between gap-gutter-sm">
          <div>
            <h2 class="font-headline text-title-lg text-light-on-surface">固件库</h2>
            <p class="font-body text-body-sm text-light-on-surface-variant">选择下发策略后，点「一键 OTA」才会向设备发指令</p>
          </div>
          <label class="flex items-center gap-gutter-sm font-label text-label-sm text-light-on-surface-variant">
            本次策略
            <select id="dispatch-override-ota-select" class="dispatch-select rounded-xs border border-light-outline-variant bg-light-surface text-body-sm">${dispatchSelectOptions(d)}</select>
          </label>
        </header>
        ${fwList}
      </section>`;

    const banner = panel.querySelector('#ota-phase-banner');
    if (banner) banner.classList.toggle('hidden', !showBanner);
  }

  function renderWorkspace() {
    const d = currentDevice();
    const empty = $('empty-workspace');
    const ws = $('device-workspace');
    if (!d) {
      if (empty) empty.classList.remove('hidden');
      if (ws) ws.classList.add('hidden');
      return;
    }
    if (empty) empty.classList.add('hidden');
    if (ws) ws.classList.remove('hidden');
    renderWorkspaceHeader();
    if (state.tab === 'overview') renderOverviewPanel();
    else if (state.tab === 'config') renderConfigPanel();
    else if (state.tab === 'gallery') renderGalleryPanel();
    else if (state.tab === 'ota') renderOtaPanel();
  }

  function updateOtaBannerInPlace() {
    const banner = $('ota-phase-banner');
    if (!banner) return;
    const otaProg = otaProgressFromCommands(state.commands);
    const phase = otaProg?.phase || latestOtaPhase(state.commands);
    const percent = otaProg?.percent;
    const showBanner = !!(phase || percent != null);
    const isFailed = !!(otaProg?.failed || phase === 'failed');
    const isDone = !isFailed && (phase === 'boot_confirmed' || phase === 'done');
    const bannerTone = isFailed
      ? 'bg-light-error-container text-light-on-error-container border-light-error/40'
      : (isDone
        ? 'bg-success-container text-on-success-container border-success/30'
        : 'bg-info-container text-on-info-container border-light-outline-variant');
    const barTone = isFailed ? 'bg-light-error' : (isDone ? 'bg-success' : 'bg-light-primary');
    banner.className = `p-gutter-md rounded-sm border ${bannerTone} mb-gutter-lg ${showBanner ? '' : 'hidden'}`;
    const phaseEl = $('ota-phase-text');
    const pctEl = $('ota-percent-text');
    const barEl = $('ota-percent-bar');
    const msgEl = $('ota-phase-msg');
    if (phaseEl) phaseEl.textContent = String(phase || '—');
    if (pctEl) {
      pctEl.textContent = percent != null
        ? `${percent}%${otaProg?.bytes != null && otaProg?.total ? ` (${(otaProg.bytes / 1024).toFixed(0)}/${(otaProg.total / 1024).toFixed(0)} KB)` : ''}`
        : '—';
    }
    if (barEl) {
      barEl.className = `h-full ${barTone} transition-all duration-state-change`;
      barEl.style.width = percent != null ? `${percent}%` : '0%';
    }
    if (msgEl) {
      msgEl.textContent = otaProg?.message || '';
      msgEl.classList.toggle('hidden', !otaProg?.message);
    }
  }

  async function refreshDevices(preserveForm = false) {
    try {
      const data = await api('/api/devices');
      state.devices = data.items || [];
      if (!state.selected && state.devices.length) {
        state.selected = state.devices[0].id;
      }
      if (state.selected && !state.devices.find((x) => x.id === state.selected)) {
        state.selected = state.devices.length ? state.devices[0].id : null;
      }
      renderDeviceList();
      if (preserveForm && (state.tab === 'config' || state.tab === 'ota')) {
        renderWorkspaceHeader();
        if (state.tab === 'ota') updateOtaBannerInPlace();
      } else {
        renderWorkspace();
      }
    } catch (e) {
      notify(e.message, { variant: 'error' });
    }
  }

  async function loadCommands() {
    if (!state.selected) return;
    const data = await api(`/api/devices/${state.selected}/commands?limit=30`);
    state.commands = data.items || [];
  }

  async function loadImages() {
    if (!state.selected) return;
    const data = await api(`/api/images?device_id=${state.selected}&limit=80`);
    const items = data.items || [];
    // Dedupe by device image_id (keep first = newest after capture-time sort).
    const seen = new Set();
    const deduped = [];
    items
      .slice()
      .sort((a, b) => imageCaptureTs(b) - imageCaptureTs(a))
      .forEach((img) => {
        const key = img.image_id && img.image_id !== 'img' ? img.image_id : img.id;
        if (seen.has(key)) return;
        seen.add(key);
        deduped.push(img);
      });
    state.images = deduped.slice(0, 40);
    state.imageCount = state.images.length;
  }

  async function loadFirmware() {
    const data = await api('/api/firmware');
    state.firmware = data.items || [];
  }

  async function loadEvents() {
    try {
      const data = await api('/api/events?limit=40');
      state.events = data.items || [];
    } catch {
      state.events = [];
    }
  }

  async function loadTabData() {
    if (!state.selected) return;
    if (state.tab === 'overview') {
      await Promise.all([loadCommands(), loadImages(), loadEvents()]);
    } else if (state.tab === 'config') {
      await loadCommands();
    } else if (state.tab === 'gallery') {
      await loadImages();
    } else if (state.tab === 'ota') {
      await Promise.all([loadFirmware(), loadCommands()]);
    }
    renderWorkspace();
  }

  async function selectDevice(id) {
    if (state.selected !== id) {
      state.sessionDispatch = '';
      state.sessionTtl = '';
      state.galleryFilter = 'all';
      state.expandedCmdId = null;
      state.configDirty = false;
      state.currentImageId = null;
    }
    state.selected = id;
    state.protocolOpen = false;
    closeDrawer();
    renderDeviceList();
    await loadTabData();
  }

  async function syncConfigEditor(force = false) {
    if (!state.selected || state.tab !== 'config') return;
    if (!force && state.configDirty) {
      notify('收到设备新配置缓存，但编辑器有未下发修改，点击「重新加载缓存」可覆盖刷新', { variant: 'info', durationMs: 5000 });
      return;
    }
    try {
      const data = await api(`/api/devices/${state.selected}/config`);
      const meta = $('config-meta');
      const editor = $('config-editor');
      if (meta) {
        meta.textContent = data.last_config_at
          ? `缓存于 ${fmtTime(data.last_config_at)}`
          : '尚无服务端缓存';
      }
      if (editor) {
        editor.value = data.config ? JSON.stringify(data.config, null, 2) : '';
      }
      state.configDirty = false;
      updateConfigJsonStatus();
    } catch (e) {
      notify(e.message, { variant: 'error' });
    }
  }

  function readDispatchFromPanel(selectId) {
    const d = currentDevice();
    const sel = $(selectId);
    if (sel) state.sessionDispatch = sel.value;
    return resolveDispatchMode(d, sel);
  }

  function applyDispatchToBody(body, mode) {
    if (mode) {
      body.dispatch_mode = mode;
      if (mode === 'retain') body.retain = true;
    }
    const ttlNum = Number(state.sessionTtl || 0);
    if (ttlNum > 0) {
      body.ttl_s = ttlNum;
    }
  }

  async function sendCommand(cmd, params, btn) {
    if (!state.selected) return;
    const mode = readDispatchFromPanel('dispatch-override');
    const body = { cmd, params };
    applyDispatchToBody(body, mode);
    await runAction(`cmd:${cmd}`, async () => {
      try {
        const row = await withRetainOverwriteConfirm(body, (b) =>
          api(`/api/devices/${state.selected}/commands`, { method: 'POST', body: b }));
        if (!row) {
          await loadCommands();
          renderWorkspace();
          return;
        }
        notify(`${cmdLabel(cmd)} 已提交（${row.status || 'queued'}），请在指令历史查看设备应答`, {
          variant: 'success',
          durationMs: 5500,
        });
        await loadCommands();
        renderWorkspace();
      } catch (e) {
        notify(e.message, { variant: 'error' });
      }
    }, { button: btn });
  }

  async function fetchConfigRemote(btn) {
    if (!state.selected) return;
    const sel = $('dispatch-override-config') || $('dispatch-override');
    if (sel) state.sessionDispatch = sel.value;
    const mode = resolveDispatchMode(currentDevice(), sel);
    const body = {};
    const secSel = $('config-sections-select');
    const secPreset = secSel ? secSel.value : '';
    if (secPreset) {
      body.sections = secPreset.split(',').map((s) => s.trim()).filter(Boolean);
    }
    applyDispatchToBody(body, mode);
    await runAction('config-fetch', async () => {
      try {
        const r = await withRetainOverwriteConfirm(body, (b) =>
          api(`/api/devices/${state.selected}/config/fetch`, { method: 'POST', body: b }));
        if (!r) {
          await loadCommands();
          return;
        }
        notify(`已请求设备上报配置（${r.command?.status || 'queued'}），完成后编辑器会更新缓存`, {
          variant: 'success',
          durationMs: 5500,
        });
        await loadCommands();
      } catch (e) {
        notify(e.message, { variant: 'error' });
      }
    }, { button: btn });
  }

  async function pushConfigRemote(btn) {
    if (!state.selected) return;
    const editor = $('config-editor');
    let config;
    try {
      config = JSON.parse(editor?.value || '');
    } catch {
      notify('JSON 格式错误，请先修正再下发', { variant: 'error' });
      return;
    }
    if (!confirm('确认将当前配置下发到设备？错误配置可能导致通信异常。')) return;
    const mode = readDispatchFromPanel('dispatch-override-config');
    const body = { config };
    applyDispatchToBody(body, mode);
    await runAction('config-push', async () => {
      try {
        const r = await withRetainOverwriteConfirm(body, (b) =>
          api(`/api/devices/${state.selected}/config/push`, { method: 'POST', body: b }));
        if (!r) {
          await loadCommands();
          return;
        }
        notify(`配置下发指令已发送（${r.command?.status || 'queued'}）。无需重复点击，请在指令历史等待设备确认。`, {
          variant: 'success',
          durationMs: 7000,
        });
        state.configDirty = false;
        updateConfigJsonStatus();
        await loadCommands();
      } catch (e) {
        notify(e.message, { variant: 'error' });
      }
    }, { button: btn });
  }

  async function fetchCapsRemote(btn) {
    if (!state.selected) return;
    const sel = $('dispatch-override');
    if (sel) state.sessionDispatch = sel.value;
    const mode = resolveDispatchMode(currentDevice(), sel);
    const body = {};
    applyDispatchToBody(body, mode);
    await runAction('caps-fetch', async () => {
      try {
        const r = await withRetainOverwriteConfirm(body, (b) =>
          api(`/api/devices/${state.selected}/caps/fetch`, { method: 'POST', body: b }));
        if (r) {
          notify(`能力探测已提交（${r.command?.status || 'queued'}）`, { variant: 'success' });
        }
        await loadCommands();
        renderWorkspace();
      } catch (e) {
        notify(e.message, { variant: 'error' });
      }
    }, { button: btn });
  }

  async function cancelCmd(cmdId, btn) {
    if (!state.selected || !cmdId) return;
    await runAction(`cancel:${cmdId}`, async () => {
      try {
        await api(`/api/devices/${state.selected}/commands/${cmdId}`, { method: 'DELETE' });
        notify('已取消该指令（若为 Retain 队首已自动清理并推进队列）', { variant: 'info' });
        await loadCommands();
        renderWorkspace();
      } catch (e) {
        notify(e.message, { variant: 'error' });
      }
    }, { button: btn });
  }

  async function clearRetain(btn) {
    if (!state.selected) return;
    await runAction('clear-retain', async () => {
      try {
        await api(`/api/devices/${state.selected}/clear-retain`, { method: 'POST' });
        notify('已清除 Broker 上该设备控制主题的保留消息', { variant: 'success' });
        await loadCommands();
        renderWorkspace();
      } catch (e) {
        notify(e.message, { variant: 'error' });
      }
    }, { button: btn });
  }

  function buildDeviceForm(mode) {
    const d = mode === 'edit' ? currentDevice() : null;
    return `
      <label class="font-label text-label-sm text-light-on-surface-variant">名称
        <input name="name" required value="${escapeHtml(d?.name || '')}" class="mt-1 w-full rounded-xs border border-light-outline-variant bg-light-surface py-2 px-2 text-body-sm">
      </label>
      ${mode === 'add' ? `
      <label class="font-label text-label-sm text-light-on-surface-variant">MAC 后 6 位（hex）
        <input name="mac_suffix" required placeholder="281991" class="mt-1 w-full rounded-xs border border-light-outline-variant bg-light-surface py-2 px-2 text-body-sm font-mono">
      </label>` : `
      <p class="font-mono text-mono-sm text-light-on-surface-variant">MAC 后缀：${escapeHtml(d?.mac_suffix || '')}</p>`}
      <label class="font-label text-label-sm text-light-on-surface-variant">控制主题
        <input name="control_topic" value="${escapeHtml(d?.control_topic || '')}" placeholder="留空则自动生成" class="mt-1 w-full rounded-xs border border-light-outline-variant bg-light-surface py-2 px-2 text-body-sm font-mono">
      </label>
      <label class="font-label text-label-sm text-light-on-surface-variant">上报主题
        <input name="report_topic" value="${escapeHtml(d?.report_topic || '')}" placeholder="留空则自动生成" class="mt-1 w-full rounded-xs border border-light-outline-variant bg-light-surface py-2 px-2 text-body-sm font-mono">
      </label>
      <div class="grid grid-cols-2 gap-gutter-md">
        <label class="font-label text-label-sm text-light-on-surface-variant">在线状态主题 (State，可选)
          <input name="state_topic" value="${escapeHtml(d?.state_topic || '')}" placeholder="留空自动派生 .../state" class="mt-1 w-full rounded-xs border border-light-outline-variant bg-light-surface py-2 px-2 text-body-sm font-mono">
        </label>
        <label class="font-label text-label-sm text-light-on-surface-variant">MQTT Client ID（可选，EMQX $SYS）
          <input name="client_id" value="${escapeHtml(d?.client_id || '')}" placeholder="如 NE301-278C51" class="mt-1 w-full rounded-xs border border-light-outline-variant bg-light-surface py-2 px-2 text-body-sm font-mono">
        </label>
      </div>
      <div class="grid grid-cols-3 gap-gutter-md">
        <label class="font-label text-label-sm text-light-on-surface-variant">默认下发策略
          <select name="dispatch_mode" class="mt-1 w-full rounded-xs border border-light-outline-variant bg-light-surface py-2 px-2 text-body-sm">
            ${['auto', 'immediate', 'queue_retain', 'retain', 'after_image'].map((m) => {
              const cur = d?.dispatch_mode || 'auto';
              return `<option value="${m}" ${cur === m ? 'selected' : ''}>${escapeHtml(dispatchLabel(m))}</option>`;
            }).join('')}
          </select>
        </label>
        <label class="font-label text-label-sm text-light-on-surface-variant">设备连接形态
          <select name="connectivity" class="mt-1 w-full rounded-xs border border-light-outline-variant bg-light-surface py-2 px-2 text-body-sm">
            ${['unknown', 'always_online', 'sleep_wakeup'].map((c) => {
              const cur = d?.connectivity || 'unknown';
              return `<option value="${c}" ${cur === c ? 'selected' : ''}>${escapeHtml(connectivityLabel(c))}</option>`;
            }).join('')}
          </select>
        </label>
        <label class="font-label text-label-sm text-light-on-surface-variant">QoS
          <select name="qos" class="mt-1 w-full rounded-xs border border-light-outline-variant bg-light-surface py-2 px-2 text-body-sm">
            ${[0, 1, 2].map((q) => `<option value="${q}" ${Number(d?.qos ?? 1) === q ? 'selected' : ''}>${q}</option>`).join('')}
          </select>
        </label>
      </div>
      <label class="font-label text-label-sm text-light-on-surface-variant">备注
        <textarea name="notes" rows="2" class="mt-1 w-full rounded-xs border border-light-outline-variant bg-light-surface py-2 px-2 text-body-sm">${escapeHtml(d?.notes || '')}</textarea>
      </label>`;
  }

  function openDeviceModal(mode) {
    state.deviceModalMode = mode;
    const title = $('modal-device-title');
    const form = $('modal-device-form');
    const footer = $('modal-device-footer');
    if (title) title.textContent = mode === 'add' ? '添加设备' : '编辑设备';
    if (form) form.innerHTML = buildDeviceForm(mode);
    if (footer) {
      footer.innerHTML = mode === 'edit'
        ? `<button type="button" id="btn-device-delete" class="px-gutter-md py-gutter-sm rounded-xs border border-light-error text-light-error font-label text-label-md">删除设备</button>
           <div class="flex gap-gutter-sm">
             <button type="button" data-modal-close="modal-device" class="px-gutter-md py-gutter-sm rounded-xs border border-light-outline-variant font-label text-label-md">取消</button>
             <button type="submit" form="modal-device-form" class="px-gutter-md py-gutter-sm rounded-xs bg-light-primary text-light-on-primary border border-light-primary font-label text-label-lg">保存</button>
           </div>`
        : `<button type="button" data-modal-close="modal-device" class="px-gutter-md py-gutter-sm rounded-xs border border-light-outline-variant font-label text-label-md">取消</button>
           <button type="submit" form="modal-device-form" class="px-gutter-md py-gutter-sm rounded-xs bg-light-primary text-light-on-primary border border-light-primary font-label text-label-lg">添加</button>`;
    }
    showModal('modal-device');
  }

  async function submitDeviceForm(ev) {
    ev.preventDefault();
    const submitBtn = ev.target.querySelector('[type="submit"]')
      || document.querySelector('#modal-device-footer [type="submit"]');
    const fd = new FormData(ev.target);
    const payload = {
      name: String(fd.get('name') || '').trim(),
      dispatch_mode: String(fd.get('dispatch_mode') || 'auto'),
      connectivity: String(fd.get('connectivity') || 'unknown'),
      qos: Number(fd.get('qos') || 1),
      notes: String(fd.get('notes') || ''),
    };
    const ct = String(fd.get('control_topic') || '').trim();
    const rt = String(fd.get('report_topic') || '').trim();
    const st = String(fd.get('state_topic') || '').trim();
    const cid = String(fd.get('client_id') || '').trim();
    if (ct) payload.control_topic = ct;
    if (rt) payload.report_topic = rt;
    if (state.deviceModalMode === 'edit') {
      // Allow explicitly clearing state_topic (re-derive) or client_id (NULL) when editing.
      payload.state_topic = st;
      payload.client_id = cid;
    } else {
      if (st) payload.state_topic = st;
      if (cid) payload.client_id = cid;
    }

    await runAction('device-form', async () => {
      try {
        if (state.deviceModalMode === 'add') {
          payload.mac_suffix = String(fd.get('mac_suffix') || '').trim();
          if (!payload.name || !payload.mac_suffix) {
            notify('请填写名称与 MAC 后缀', { variant: 'error' });
            return;
          }
          const row = await api('/api/devices', { method: 'POST', body: payload });
          notify(`已添加设备「${row.name}」`, { variant: 'success' });
          hideModal('modal-device');
          await refreshDevices();
          selectDevice(row.id);
        } else {
          const row = await api(`/api/devices/${state.selected}`, { method: 'PATCH', body: payload });
          notify('设备信息已保存', { variant: 'success' });
          hideModal('modal-device');
          await refreshDevices();
          state.selected = row.id;
          renderWorkspace();
        }
      } catch (e) {
        notify(e.message, { variant: 'error' });
      }
    }, { button: submitBtn });
  }

  async function deleteDevice(btn) {
    if (!state.selected) return;
    if (!confirm('确认删除该设备及其本地图片记录？')) return;
    await runAction('device-delete', async () => {
      try {
        await api(`/api/devices/${state.selected}`, { method: 'DELETE' });
        notify('设备已删除', { variant: 'success' });
        hideModal('modal-device');
        state.selected = null;
        await refreshDevices();
      } catch (e) {
        notify(e.message, { variant: 'error' });
      }
    }, { button: btn });
  }

  async function openSettingsModal() {
    const body = $('modal-settings-body');
    const footer = $('modal-settings-footer');
    state.settingsEditable = false;
    state.settings = null;
    try {
      state.settings = await api('/api/settings');
      state.settingsEditable = true;
    } catch (e) {
      if (!String(e.message).includes('404') && !String(e.message).includes('Not Found')) {
        notify(e.message, { variant: 'error' });
      }
    }

    const h = state.health || {};
    if (state.settingsEditable && state.settings) {
      const s = state.settings;
      body.innerHTML = `
        <dl class="grid gap-gutter-sm font-body text-body-sm">
          <div>
            <dt class="font-label text-label-sm text-light-on-surface-variant">PUBLIC_BASE_URL（只读）</dt>
            <dd class="mt-1 font-mono text-mono-sm break-all px-gutter-sm py-2 rounded-xs border border-light-outline-variant bg-light-surface-container-low">${escapeHtml(s.public_base_url || h.public_base_url || '—')}</dd>
          </div>
          <div>
            <dt class="font-label text-label-sm text-light-on-surface-variant">Broker（只读）</dt>
            <dd class="mt-1 font-mono text-mono-sm px-gutter-sm py-2 rounded-xs border border-light-outline-variant bg-light-surface-container-low">${escapeHtml(h.broker || `${s.mqtt_broker || ''}:${s.mqtt_port || ''}` || '—')}</dd>
          </div>
        </dl>
        <label class="font-label text-label-sm text-light-on-surface-variant">离线判定（分钟，被动模式兜底）
          <input id="settings-offline-min" type="number" min="1" value="${escapeHtml(String(s.offline_timeout_min ?? 10))}" class="mt-1 w-full rounded-xs border border-light-outline-variant py-2 px-2">
        </label>
        <label class="font-label text-label-sm text-light-on-surface-variant">在线感知模式 (CT-Remote/1)
          <select id="settings-presence-mode" class="mt-1 w-full rounded-xs border border-light-outline-variant bg-light-surface py-2 px-2 text-body-sm">
            ${[
              ['auto', '自动融合（Birth/LWT + 被动兜底）'],
              ['birth_lwt', '仅标准 Birth/LWT（订阅 <prefix>/state）'],
              ['emqx_sys', 'EMQX $SYS 系统主题 + Birth/LWT'],
              ['passive', '仅被动业务活跃度（不订阅 State 主题）'],
            ].map(([v, l]) => `<option value="${v}" ${(s.presence_mode || 'auto') === v ? 'selected' : ''}>${l}</option>`).join('')}
          </select>
        </label>
        <p class="font-body text-body-sm text-light-on-surface-variant -mt-gutter-xs">常连设备推荐使用「自动融合」或「Birth/LWT」；若接入方不希望增加状态主题，可选「仅被动业务活跃度」或「EMQX $SYS」。</p>
        <label class="inline-flex items-center gap-gutter-xs font-body text-body-sm text-light-on-surface">
          <input id="settings-emqx-sys" type="checkbox" ${s.emqx_sys_enable ? 'checked' : ''} class="rounded-xs border border-light-outline-variant">
          叠加订阅 EMQX $SYS 客户端上下线主题
        </label>`;
      footer.innerHTML = `<button type="button" data-modal-close="modal-settings" class="px-gutter-md py-gutter-sm rounded-xs border border-light-outline-variant font-label text-label-md">取消</button>
        <button type="button" id="btn-settings-save" class="px-gutter-md py-gutter-sm rounded-xs bg-light-primary text-light-on-primary border border-light-primary font-label text-label-lg">保存</button>`;
    } else {
      body.innerHTML = `
        <p class="font-body text-body-sm text-light-on-surface-variant">设置 API 不可用，以下为运行状态只读信息：</p>
        <dl class="grid gap-gutter-sm font-body text-body-sm">
          <div><dt class="text-light-on-surface-variant">MQTT</dt><dd class="font-mono text-mono-sm">${escapeHtml(h.mqtt_connected ? '已连接' : '未连接')} · ${escapeHtml(h.broker || '')}</dd></div>
          <div><dt class="text-light-on-surface-variant">PUBLIC_BASE_URL</dt><dd class="font-mono text-mono-sm break-all">${escapeHtml(h.public_base_url || '—')}</dd></div>
        </dl>`;
      footer.innerHTML = `<button type="button" data-modal-close="modal-settings" class="px-gutter-md py-gutter-sm rounded-xs border border-light-outline-variant font-label text-label-md">关闭</button>`;
    }
    showModal('modal-settings');
  }

  async function saveSettings(btn) {
    const offline = Number($('settings-offline-min')?.value || 10);
    const presenceMode = $('settings-presence-mode')?.value || 'auto';
    const emqxSys = Boolean($('settings-emqx-sys')?.checked);
    await runAction('settings-save', async () => {
      try {
        await api('/api/settings', {
          method: 'PUT',
          body: {
            offline_timeout_min: offline,
            presence_mode: presenceMode,
            emqx_sys_enable: emqxSys,
          },
        });
        notify('系统设置已保存', { variant: 'success' });
        hideModal('modal-settings');
        await refreshHealth();
      } catch (e) {
        notify(e.message, { variant: 'error' });
      }
    }, { button: btn });
  }

  async function uploadFirmware(btn) {
    const file = $('fw-file')?.files?.[0];
    if (!file) {
      notify('请先选择固件文件', { variant: 'error' });
      return;
    }
    const fd = new FormData();
    fd.append('file', file);
    fd.append('firmware_type', $('fw-type')?.value || 'app');
    fd.append('version', $('fw-version')?.value || '');
    fd.append('notes', $('fw-notes')?.value || '');
    await runAction('fw-upload', async () => {
      try {
        await api('/api/firmware', { method: 'POST', body: fd });
        notify('固件上传成功，可在下方列表一键 OTA', { variant: 'success' });
        await loadFirmware();
        if (state.tab === 'ota') renderOtaPanel();
      } catch (e) {
        notify(e.message, { variant: 'error' });
      }
    }, { button: btn });
  }

  async function otaSend(fwId, fwType, btn) {
    if (!state.selected) {
      notify('请先在左侧选择设备', { variant: 'error' });
      return;
    }
    if (!confirm(`确认向当前设备下发 OTA（${fwType}）？`)) return;
    const mode = readDispatchFromPanel('dispatch-override-ota-select');
    const body = { firmware_id: fwId, firmware_type: fwType };
    applyDispatchToBody(body, mode);
    await runAction(`ota:${fwId}`, async () => {
      try {
        const r = await withRetainOverwriteConfirm(body, (b) =>
          api(`/api/devices/${state.selected}/ota`, { method: 'POST', body: b }));
        if (!r) {
          await loadCommands();
          renderWorkspace();
          return;
        }
        notify('OTA 指令已发送。无需重复点击；进度见上方进度条与指令历史', {
          variant: 'success',
          durationMs: 8000,
        });
        await loadCommands();
        renderWorkspace();
      } catch (e) {
        notify(e.message, { variant: 'error' });
      }
    }, { button: btn });
  }

  async function deleteFirmware(fwId, btn) {
    if (!confirm('确认删除该固件包？')) return;
    await runAction(`fw-del:${fwId}`, async () => {
      try {
        await api(`/api/firmware/${fwId}`, { method: 'DELETE' });
        notify('固件包已删除', { variant: 'success' });
        await loadFirmware();
        renderOtaPanel();
      } catch (e) {
        notify(e.message, { variant: 'error' });
      }
    }, { button: btn });
  }

  function kvItem(label, value) {
    if (value === undefined || value === null || value === '') return '';
    return `
      <div class="p-gutter-xs rounded-xs bg-light-surface border border-light-outline-variant/70">
        <dt class="font-label text-label-sm text-light-on-surface-variant">${escapeHtml(label)}</dt>
        <dd class="font-mono text-mono-sm text-light-on-surface tabular-nums break-all mt-0.5">${escapeHtml(String(value))}</dd>
      </div>`;
  }

  function renderImageModalDetails(img) {
    const root = $('modal-image-details');
    if (!root) return;
    if (!img) {
      root.innerHTML = '';
      return;
    }
    const d = currentDevice();
    const meta = parseImageMeta(img);
    const ai = parseImageAi(img);
    const snap = imageDeviceSnapshot(img, d);
    const info = snap.info || {};
    const chunked = meta._chunked || null;

    const fmtLabel = `${String(img.format || meta.format || 'jpeg').toUpperCase()}${meta.quality != null ? ` · Q${meta.quality}` : ''}`;
    const sizeText = img.size_bytes || meta.size
      ? `${formatBytes(img.size_bytes || meta.size)} (${Number(img.size_bytes || meta.size).toLocaleString()} B)`
      : '—';
    const chunkText = chunked?.total_chunks
      ? `${chunked.total_chunks} 片${chunked.chunk_size ? ` × ${formatBytes(chunked.chunk_size)}` : ''}`
      : null;

    const imgGrid = [
      kvItem('分辨率', imageResolutionText(img)),
      kvItem('文件大小', sizeText),
      kvItem('格式 / 质量', fmtLabel),
      kvItem('触发方式', img.trigger_type || meta.trigger_type || '—'),
      kvItem('拍摄时间', fmtTime(imageCaptureTs(img))),
      kvItem('图片 ID', img.image_id || img.id),
      kvItem('分片传输', chunkText),
    ].filter(Boolean).join('');

    const rawBat = info.battery_percent ?? info.battery;
    const batDisplay = rawBat !== undefined && rawBat !== null && rawBat !== ''
      ? (String(rawBat).includes('%') ? String(rawBat) : `${rawBat}%`)
      : '—';
    const knownInfoKeys = new Set([
      'battery_percent', 'battery', 'power_supply_type', 'communication_type',
      'software_version', 'fwVersion', 'fw', 'hardware_version', 'hwVersion',
      'device_name', 'devName', 'mac_address', 'devMac', 'serial_number', 'devSn',
    ]);
    const extraInfoCards = Object.entries(info)
      .filter(([k, v]) => !knownInfoKeys.has(k) && v !== null && v !== undefined && v !== '' && typeof v !== 'object')
      .map(([k, v]) => kvItem(k, v));
    const extraTopCards = meta.extra && typeof meta.extra === 'object'
      ? Object.entries(meta.extra)
          .filter(([, v]) => v !== null && v !== undefined && v !== '' && typeof v !== 'object')
          .map(([k, v]) => kvItem(k, v))
      : [];

    const devGrid = [
      kvItem('电量', batDisplay),
      kvItem('供电方式', info.power_supply_type || '—'),
      kvItem('通信链路', info.communication_type || '—'),
      kvItem('固件版本', info.software_version || info.fwVersion || info.fw || '—'),
      kvItem('硬件版本', info.hardware_version || info.hwVersion || '—'),
      kvItem('设备名称', info.device_name || info.devName || '—'),
      kvItem('MAC 地址', info.mac_address || info.devMac || '—'),
      kvItem('序列号 (SN)', info.serial_number || info.devSn || '—'),
      ...extraInfoCards,
      ...extraTopCards,
    ].filter(Boolean).join('');

    let aiHtml = '';
    if (ai && typeof ai === 'object') {
      const inner = ai.ai_result && typeof ai.ai_result === 'object' ? ai.ai_result : ai;
      const items = (Array.isArray(inner.detections) && inner.detections.length
        ? inner.detections
        : (Array.isArray(inner.segments) ? inner.segments : []));
      const detChips = items.length
        ? items.map((det) => {
          const cls = det.class_name || det.label || 'obj';
          const conf = det.confidence != null ? ` ${(Number(det.confidence) * 100).toFixed(1)}%` : '';
          return `<span class="inline-flex items-center px-gutter-sm py-0.5 rounded-xs bg-info-container text-on-info-container font-mono text-mono-sm">${escapeHtml(cls + conf)}</span>`;
        }).join('')
        : '<span class="font-body text-body-sm text-light-on-surface-variant">无检测目标</span>';
      aiHtml = `
        <section class="p-gutter-sm rounded-xs bg-light-surface-container-low border border-light-outline-variant flex flex-col gap-gutter-sm">
          <div class="flex flex-wrap items-center justify-between gap-gutter-sm">
            <h3 class="font-label text-label-md text-light-on-surface">AI 推理详情</h3>
            <span class="font-mono text-mono-sm text-light-on-surface-variant">${escapeHtml(ai.model_name || 'AI Model')}${ai.model_version ? ` v${escapeHtml(ai.model_version)}` : ''}${ai.inference_time_ms ? ` · ${ai.inference_time_ms} ms` : ''}</span>
          </div>
          <div class="flex flex-wrap gap-1.5">${detChips}</div>
        </section>`;
    }

    const rawDebug = JSON.stringify({ metadata: meta, ai_result: ai }, null, 2);
    root.innerHTML = `
      <div class="grid grid-cols-1 lg:grid-cols-2 gap-gutter-md">
        <section class="p-gutter-sm rounded-xs bg-light-surface-container-low border border-light-outline-variant flex flex-col gap-gutter-sm">
          <h3 class="font-label text-label-md text-light-on-surface">图像元数据</h3>
          <dl class="grid grid-cols-2 sm:grid-cols-3 gap-gutter-xs">${imgGrid}</dl>
        </section>
        <section class="p-gutter-sm rounded-xs bg-light-surface-container-low border border-light-outline-variant flex flex-col gap-gutter-sm">
          <div class="flex items-center justify-between gap-gutter-sm">
            <h3 class="font-label text-label-md text-light-on-surface">拍摄时设备状态</h3>
            <span class="font-body text-label-sm text-light-on-surface-variant">${snap.fromSnapshot ? '随图快照' : '历史图无快照，回退显示当前设备状态'}</span>
          </div>
          <dl class="grid grid-cols-2 sm:grid-cols-3 gap-gutter-xs">${devGrid}</dl>
        </section>
      </div>
      ${aiHtml}
      <details class="p-gutter-sm rounded-xs bg-light-surface-container-low border border-light-outline-variant">
        <summary class="cursor-pointer font-label text-label-md text-light-on-surface-variant select-none">查看原始 JSON 元数据</summary>
        <pre class="mt-gutter-sm p-gutter-sm rounded-xs bg-light-surface border border-light-outline-variant font-mono text-mono-sm text-light-on-surface overflow-x-auto max-h-60">${escapeHtml(rawDebug)}</pre>
      </details>`;
  }

  function updateImageModalPreview(img) {
    if (!img) return;
    const hasAnn = Boolean(img.annotated_path);
    const useAnn = state.modalAnnotated && hasAnn;
    const url = `/api/images/${img.id}/file?annotated=${useAnn ? '1' : '0'}&t=${Date.now()}`;
    $('modal-image-preview').src = url;
    const dl = $('modal-image-download');
    if (dl) {
      dl.href = `/api/images/${img.id}/file?annotated=${useAnn ? '1' : '0'}`;
      dl.download = `${img.image_id || img.id}.${img.format === 'png' ? 'png' : 'jpg'}`;
    }
    const toggleWrap = $('modal-image-view-toggle');
    if (toggleWrap) toggleWrap.hidden = !hasAnn;
    const btnAi = $('modal-image-btn-ai');
    const btnRaw = $('modal-image-btn-raw');
    const activeCls = 'px-gutter-sm py-gutter-xs rounded-xs font-label text-label-sm bg-light-surface-container-lowest text-light-on-surface border border-light-outline-variant';
    const idleCls = 'px-gutter-sm py-gutter-xs rounded-xs font-label text-label-sm text-light-on-surface-variant';
    if (btnAi) btnAi.className = useAnn ? activeCls : idleCls;
    if (btnRaw) btnRaw.className = !useAnn ? activeCls : idleCls;
  }

  function modalImageList() {
    return state.tab === 'gallery' ? filteredGalleryImages() : state.images;
  }

  function stepImageModal(delta) {
    const list = modalImageList();
    if (!list.length || !state.currentImageId) return;
    const idx = list.findIndex((x) => x.id === state.currentImageId);
    if (idx < 0) return;
    const nextIdx = idx + delta;
    if (nextIdx >= 0 && nextIdx < list.length) {
      openImageModal(list[nextIdx].id);
    }
  }

  function openImageModal(id) {
    const list = modalImageList();
    const img = list.find((x) => x.id === id) || state.images.find((x) => x.id === id);
    const idx = list.findIndex((x) => x.id === id);
    state.currentImageId = id;
    state.modalAnnotated = state.galleryAnnotated;
    const posEl = $('modal-image-pos');
    const prevBtn = $('modal-image-prev');
    const nextBtn = $('modal-image-next');
    if (posEl) posEl.textContent = idx >= 0 ? `${idx + 1} / ${list.length}` : '—';
    if (prevBtn) prevBtn.disabled = idx <= 0;
    if (nextBtn) nextBtn.disabled = idx < 0 || idx >= list.length - 1;
    if (img) {
      updateImageModalPreview(img);
      $('modal-image-caption').textContent = `${img.image_id || id} · ${imageResolutionText(img)} · ${formatBytes(img.size_bytes)} · ${fmtTime(imageCaptureTs(img))} · 检测 ${img.detection_count || 0}`;
    } else {
      $('modal-image-preview').src = `/api/images/${id}/file?annotated=0&t=${Date.now()}`;
      $('modal-image-caption').textContent = id;
    }
    const redraw = $('modal-image-redraw');
    if (redraw) redraw.hidden = !(img && img.ai_json);
    renderImageModalDetails(img);
    showModal('modal-image');
  }

  async function redrawImage(btn) {
    if (!state.currentImageId) return;
    await runAction('img-redraw', async () => {
      try {
        await api(`/api/images/${state.currentImageId}/redraw`, { method: 'POST' });
        notify('AI 检测框已重新绘制', { variant: 'success' });
        await loadImages();
        openImageModal(state.currentImageId);
        if (state.tab === 'overview') renderWorkspace();
      } catch (e) {
        notify(e.message, { variant: 'error' });
      }
    }, { button: btn });
  }

  function pushEvent(evt) {
    state.events.unshift({
      ...evt,
      created_at: evt.created_at || evt.ts,
    });
    if (state.events.length > 80) state.events.length = 80;

    const refreshKinds = ['presence', 'status', 'image', 'cmd_report', 'cmd_sent', 'cmd_queued', 'cmd_cancelled', 'retain_cleared'];
    if (refreshKinds.includes(evt.kind)) {
      refreshDevices(true);
      if (evt.kind === 'retain_cleared' && state.tab === 'overview') {
        loadCommands().then(() => renderWorkspace());
      }
      if (evt.kind === 'image') {
        loadImages().then(() => {
          if (state.tab === 'overview' || state.tab === 'gallery') renderWorkspace();
          else renderWorkspaceHeader();
        });
      }
      if (evt.kind === 'cmd_report') {
        loadCommands().then(() => {
          const p = evt.payload || {};
          if ((p.cmd === 'config_report' || p.cmd === 'config_get') && (p.config || p.data?.config) && state.tab === 'config') {
            syncConfigEditor();
          }
          if ((p.cmd === 'config_update' || p.cmd === 'config_set') && p.phase === 'done' && p.success !== false && evt.device_id === state.selected) {
            const rr = p.reboot_required ?? p.data?.reboot_required;
            const rb = Boolean(p.rebooting ?? p.data?.rebooting);
            const deferred = Boolean(p.deferred_to_next_wake ?? p.data?.deferred_to_next_wake);
            const reasons = Array.isArray(p.data?.reboot_reasons) ? p.data.reboot_reasons : [];
            const banner = $('config-reboot-banner');
            const bmsg = $('config-reboot-msg');
            if (rb) {
              notify('配置已保存，设备正在清除唤醒标志并重启进入全速模式', { variant: 'info' });
              if (banner) banner.classList.add('hidden');
            } else if (deferred) {
              notify('配置已保存（低功耗模式），设备下次唤醒自动生效', { variant: 'info' });
              if (banner) banner.classList.add('hidden');
            } else if (rr) {
              const txt = `配置已保存，以下变更需重启生效：${reasons.join(', ') || '系统参数'}`;
              notify(txt, { variant: 'warning', durationMs: 0 });
              if (banner && bmsg) {
                bmsg.textContent = txt;
                banner.classList.remove('hidden');
              }
            } else {
              const applied = Array.isArray(p.data?.applied_live) ? p.data.applied_live : [];
              notify(applied.length ? `配置已热加载生效（${applied.join(', ')}）` : '配置未变化', { variant: 'success' });
              if (banner) banner.classList.add('hidden');
            }
          }
          if (state.tab === 'overview') renderWorkspace();
          else if (state.tab === 'ota') updateOtaBannerInPlace();
        });
      }
    }

    if (state.tab === 'overview' && currentDevice()) {
      const list = $('sse-event-list');
      if (list) {
        const li = document.createElement('li');
        li.className = 'p-gutter-sm rounded-xs bg-light-surface-container-low border border-light-outline-variant flex items-start justify-between gap-gutter-sm';
        li.innerHTML = `
          <div class="flex flex-col gap-0.5 min-w-0">
            <span class="font-label text-label-md text-light-on-surface">${escapeHtml(EVENT_LABELS[evt.kind] || evt.kind || '事件')}</span>
            <span class="font-body text-body-sm text-light-on-surface-variant break-words">${escapeHtml(evt.summary || '')}</span>
          </div>
          <span class="font-mono text-mono-sm text-light-on-surface-variant tabular-nums shrink-0">${fmtTimeShort(evt.created_at || evt.ts)}</span>`;
        list.prepend(li);
        while (list.children.length > 12) list.removeChild(list.lastChild);
      }
    }
  }

  function updateSseBadgeInPlace() {
    const dot = $('sse-status-dot');
    const txt = $('sse-status-text');
    const live = state.sseStatus === 'live';
    if (dot) dot.className = `w-2 h-2 rounded-full ${live ? 'bg-success' : 'bg-warning'}`;
    if (txt) txt.textContent = live ? 'SSE 订阅中' : 'SSE 重连中…';
  }

  function connectSSE() {
    const es = new EventSource('/api/events/stream');
    es.onopen = () => {
      state.sseStatus = 'live';
      updateSseBadgeInPlace();
    };
    es.onmessage = (ev) => {
      try {
        const data = JSON.parse(ev.data);
        if (data.kind === 'hello') {
          state.sseStatus = 'live';
          updateSseBadgeInPlace();
          return;
        }
        pushEvent(data);
      } catch { /* ignore */ }
    };
    es.onerror = () => {
      state.sseStatus = 'reconnecting';
      updateSseBadgeInPlace();
      es.close();
      setTimeout(connectSSE, 3000);
    };
  }

  function bindEvents() {
    $('mobile-drawer-toggle')?.addEventListener('click', () => {
      const sidebar = $('device-sidebar');
      if (sidebar?.classList.contains('hidden')) openDrawer();
      else closeDrawer();
    });
    $('drawer-backdrop')?.addEventListener('click', closeDrawer);

    $('btn-add-device')?.addEventListener('click', () => openDeviceModal('add'));
    $('btn-settings')?.addEventListener('click', () => openSettingsModal());

    $('modal-device-form')?.addEventListener('submit', submitDeviceForm);

    $('modal-image-redraw')?.addEventListener('click', (ev) => {
      redrawImage(ev.currentTarget);
    });
    $('modal-image-prev')?.addEventListener('click', () => stepImageModal(-1));
    $('modal-image-next')?.addEventListener('click', () => stepImageModal(1));
    $('modal-image-btn-ai')?.addEventListener('click', () => {
      state.modalAnnotated = true;
      updateImageModalPreview(state.images.find((x) => x.id === state.currentImageId));
    });
    $('modal-image-btn-raw')?.addEventListener('click', () => {
      state.modalAnnotated = false;
      updateImageModalPreview(state.images.find((x) => x.id === state.currentImageId));
    });

    // Click modal backdrop to close
    ['modal-image', 'modal-device', 'modal-settings'].forEach((mid) => {
      $(mid)?.addEventListener('click', (ev) => {
        if (ev.target === $(mid)) hideModal(mid);
      });
    });

    // Global keyboard shortcuts: Esc closes modal; Left/Right browses gallery modal
    document.addEventListener('keydown', (ev) => {
      const imgModalOpen = !$('modal-image')?.classList.contains('hidden');
      if (ev.key === 'Escape') {
        if (imgModalOpen) { hideModal('modal-image'); return; }
        if (!$('modal-device')?.classList.contains('hidden')) { hideModal('modal-device'); return; }
        if (!$('modal-settings')?.classList.contains('hidden')) { hideModal('modal-settings'); return; }
      }
      if (imgModalOpen && ev.key === 'ArrowLeft') {
        ev.preventDefault();
        stepImageModal(-1);
      } else if (imgModalOpen && ev.key === 'ArrowRight') {
        ev.preventDefault();
        stepImageModal(1);
      }
    });

    document.body.addEventListener('keydown', (ev) => {
      if ((ev.key === 'Enter' || ev.key === ' ') && ev.target?.classList?.contains('device-item')) {
        ev.preventDefault();
        selectDevice(ev.target.getAttribute('data-device-id'));
      }
    });

    document.body.addEventListener('click', (ev) => {
      if (ev.target.closest('[data-feedback-dismiss]')) {
        hideNotify();
        return;
      }

      const close = ev.target.closest('[data-modal-close]');
      if (close) hideModal(close.getAttribute('data-modal-close'));

      const saveSettingsBtn = ev.target.closest('#btn-settings-save');
      if (saveSettingsBtn) saveSettings(saveSettingsBtn);

      const delDeviceBtn = ev.target.closest('#btn-device-delete');
      if (delDeviceBtn) deleteDevice(delDeviceBtn);

      const dev = ev.target.closest('[data-device-id]');
      if (dev?.classList.contains('device-item')) {
        selectDevice(dev.getAttribute('data-device-id'));
      }

      const filter = ev.target.closest('[data-filter]');
      if (filter?.classList.contains('filter-chip')) {
        state.deviceFilter = filter.getAttribute('data-filter');
        renderDeviceList();
      }

      const tab = ev.target.closest('[data-tab]');
      if (tab?.getAttribute('role') === 'tab') {
        state.tab = tab.getAttribute('data-tab');
        loadTabData();
      }

      if (ev.target.id === 'toggle-protocol-btn') {
        state.protocolOpen = !state.protocolOpen;
        renderWorkspaceHeader();
      }
      if (ev.target.id === 'btn-edit-device') openDeviceModal('edit');

      const cmdBtn = ev.target.closest('.cmd-trigger');
      if (cmdBtn && !cmdBtn.disabled) {
        const cmd = cmdBtn.getAttribute('data-cmd');
        let params = null;
        try { params = JSON.parse(cmdBtn.getAttribute('data-params') || 'null'); } catch { params = null; }
        if (ev.target.closest('#workspace-tab-panels') || cmdBtn.closest('#workspace-tab-panels')) {
          const sel = $('dispatch-override');
          if (sel) state.sessionDispatch = sel.value;
        }
        sendCommand(cmd, params, cmdBtn);
      }

      const overviewFetch = ev.target.closest('[data-action="config-fetch"]');
      if (overviewFetch) fetchConfigRemote(overviewFetch);

      const capsFetch = ev.target.closest('[data-action="caps-fetch"]');
      if (capsFetch) fetchCapsRemote(capsFetch);

      const copyBtn = ev.target.closest('[data-copy-text]');
      if (copyBtn) {
        copyText(copyBtn.getAttribute('data-copy-text'), copyBtn.getAttribute('data-copy-label') || '内容');
        return;
      }

      const toggleCmdBtn = ev.target.closest('[data-toggle-cmd]');
      if (toggleCmdBtn) {
        const cid = toggleCmdBtn.getAttribute('data-toggle-cmd');
        state.expandedCmdId = state.expandedCmdId === cid ? null : cid;
        renderOverviewPanel();
        return;
      }

      const galleryFilterBtn = ev.target.closest('[data-gallery-filter]');
      if (galleryFilterBtn) {
        state.galleryFilter = galleryFilterBtn.getAttribute('data-gallery-filter') || 'all';
        renderGalleryPanel();
        return;
      }

      const cancelCmdBtn = ev.target.closest('[data-cancel-cmd]');
      if (cancelCmdBtn) cancelCmd(cancelCmdBtn.getAttribute('data-cancel-cmd'), cancelCmdBtn);

      const clearRetainBtn = ev.target.closest('[data-action="clear-retain"]');
      if (clearRetainBtn) clearRetain(clearRetainBtn);

      const rebootBtn = ev.target.closest('[data-action="device-reboot"]');
      if (rebootBtn) {
        if (confirm('确认远程重启当前设备？')) {
          sendCommand('reboot', { delay_seconds: 1 }, rebootBtn);
        }
      }

      const cfgFetch = ev.target.closest('#btn-config-fetch');
      if (cfgFetch) fetchConfigRemote(cfgFetch);
      const cfgPush = ev.target.closest('#btn-config-push');
      if (cfgPush) pushConfigRemote(cfgPush);
      if (ev.target.id === 'btn-config-format') {
        try {
          const ed = $('config-editor');
          ed.value = JSON.stringify(JSON.parse(ed.value), null, 2);
          updateConfigJsonStatus();
          notify('JSON 已格式化', { variant: 'info', durationMs: 2500 });
        } catch {
          notify('JSON 格式错误', { variant: 'error' });
        }
      }
      if (ev.target.id === 'btn-config-copy') {
        copyText($('config-editor')?.value || '', '配置 JSON');
      }
      if (ev.target.id === 'btn-config-reload') syncConfigEditor(true);

      if (ev.target.id === 'btn-preview-ai') { state.previewAnnotated = true; renderOverviewPanel(); }
      if (ev.target.id === 'btn-preview-raw') { state.previewAnnotated = false; renderOverviewPanel(); }

      const jump = ev.target.closest('[data-tab-jump]');
      if (jump) {
        state.tab = jump.getAttribute('data-tab-jump');
        loadTabData();
      }

      if (ev.target.id === 'gallery-annotated-toggle') {
        state.galleryAnnotated = ev.target.checked;
        renderGalleryPanel();
      }
      if (ev.target.id === 'btn-gallery-refresh') loadTabData();

      const imgBtn = ev.target.closest('[data-image-id]');
      if (imgBtn) openImageModal(imgBtn.getAttribute('data-image-id'));

      const fwUpload = ev.target.closest('#btn-fw-upload');
      if (fwUpload) uploadFirmware(fwUpload);
      const otaBtn = ev.target.closest('.ota-send');
      if (otaBtn) otaSend(otaBtn.getAttribute('data-fw-id'), otaBtn.getAttribute('data-fw-type'), otaBtn);
      const delFw = ev.target.closest('.ota-delete');
      if (delFw) deleteFirmware(delFw.getAttribute('data-fw-id'), delFw);
    });

    $('device-search')?.addEventListener('input', (ev) => {
      state.deviceSearch = ev.target.value;
      renderDeviceList();
    });

    document.body.addEventListener('input', (ev) => {
      if (ev.target.id === 'config-editor') {
        state.configDirty = true;
        updateConfigJsonStatus();
      }
    });

    document.body.addEventListener('change', (ev) => {
      if (ev.target.id === 'dispatch-override'
          || ev.target.id === 'dispatch-override-config'
          || ev.target.id === 'dispatch-override-ota-select') {
        state.sessionDispatch = ev.target.value;
        if (ev.target.id === 'dispatch-override' && state.tab === 'overview') {
          renderOverviewPanel();
        }
      } else if (ev.target.id === 'ttl-override') {
        state.sessionTtl = ev.target.value;
      } else if (ev.target.id === 'config-sections-select') {
        state.configSectionPreset = ev.target.value;
      }
    });
  }

  async function init() {
    bindEvents();
    await refreshHealth();
    await refreshDevices();
    await loadEvents();
    if (state.selected) await loadTabData();
    connectSSE();
    setInterval(refreshHealth, 15000);
    // Keep relative timestamps (e.g. "2 分钟前") fresh without touching open editors.
    setInterval(() => {
      if (!state.devices.length) return;
      renderDeviceList();
      if (state.tab === 'overview') renderWorkspace();
    }, 30000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();