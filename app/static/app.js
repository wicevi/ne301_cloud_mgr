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
    retain_cleared: '已清除保留',
    storage: '存储配额清理',
    device: '设备管理',
    settings: '系统设置',
    firmware: '固件管理',
  };

  const DISPATCH_SHORT_LABELS = {
    auto: '智能路由',
    immediate: '立即发送',
    queue_retain: '队列保留',
    retain: '单槽保留',
    after_image: '下次上报',
    after_uplink: '下次上报',
  };

  function dispatchLabelShort(mode) {
    return DISPATCH_SHORT_LABELS[mode] || mode || '—';
  }

  function fmtTimeCompact(ts) {
    if (!ts) return '—';
    const dt = new Date(ts * 1000);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(dt.getMonth() + 1)}-${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())}`;
  }

  function loadDismissedOtaIds() {
    try {
      const raw = localStorage.getItem('ne301_dismissed_ota_ids');
      const arr = raw ? JSON.parse(raw) : [];
      return new Set(Array.isArray(arr) ? arr : []);
    } catch {
      return new Set();
    }
  }

  function dismissOtaBanner(cmdId) {
    if (!cmdId) return;
    const set = loadDismissedOtaIds();
    set.add(cmdId);
    const keep = Array.from(set).slice(-30);
    try { localStorage.setItem('ne301_dismissed_ota_ids', JSON.stringify(keep)); } catch { /* ignore */ }
  }

  const state = {
    devices: [],
    selected: null,
    authEnabled: false,
    authUser: null,
    health: null,
    settingsEditable: false,
    settings: null,
    quickModeTemplates: null,
    tab: 'overview',
    deviceFilter: 'all',
    deviceSearch: '',
    sessionDispatch: '',
    sessionTtl: '',
    galleryFilter: 'all',
    galleryRange: '',
    galleryPage: 1,
    galleryPageSize: 24,
    galleryTotal: 0,
    galleryAiTotal: 0,
    galleryTriggers: [],
    cmdPage: 1,
    cmdPageSize: 20,
    cmdTotal: 0,
    cmdFilterCmd: '',
    cmdFilterStatus: '',
    cmdFilterDispatch: '',
    cmdFilterRange: '',
    cmdFilterQuery: '',
    eventPage: 1,
    eventPageSize: 15,
    eventTotal: 0,
    eventFilterKind: '',
    eventFilterQuery: '',
    expandedCmdId: null,
    configDirty: false,
    configSectionPreset: '',
    images: [],
    latestImage: null,
    firmware: [],
    commands: [],
    latestOtaCmd: null,
    otaUrl: '',
    otaUrlType: 'app',
    otaUrlVersion: '',
    otaUrlProbe: null,
    events: [],
    imageCount: 0,
    galleryAnnotated: true,
    previewAnnotated: true,
    modalAnnotated: true,
    currentImageId: null,
    currentImage: null,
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
    const method = String(opts.method || 'GET').toUpperCase();
    const isForm = opts.body instanceof FormData;
    const timeoutMs = Number(opts.timeoutMs || (isForm ? 180000 : 12000));
    const maxAttempts = method === 'GET' && opts.retry !== false ? 2 : 1;
    let lastErr = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await fetch(path, {
          headers: opts.body && !isForm
            ? { 'Content-Type': 'application/json', ...(opts.headers || {}) }
            : (opts.headers || {}),
          ...opts,
          signal: ctrl.signal,
          body: opts.body && !isForm && typeof opts.body !== 'string'
            ? JSON.stringify(opts.body) : opts.body,
        });
        const text = await res.text();
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch { data = { detail: text }; }
        if (!res.ok) {
          if (res.status === 401 && path !== '/api/auth/login') {
            redirectToLogin();
          }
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
      } catch (e) {
        const isNet = e?.name === 'AbortError'
          || e instanceof TypeError
          || /failed to fetch|networkerror|load failed/i.test(String(e?.message || ''));
        if (isNet && attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, 1200));
          continue;
        }
        if (isNet) {
          const ne = new Error('网络请求超时或暂时中断（如本机网卡切换 / USB 设备重启重连），请稍候重试');
          ne.isNetwork = true;
          lastErr = ne;
        } else {
          lastErr = e;
        }
        throw lastErr;
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastErr;
  }

  function cmdLabel(cmd) {
    return CMD_LABELS[cmd] || cmd || '指令';
  }

  let _confirmResolver = null;

  function resolveConfirmDialog(accepted) {
    const modal = $('modal-confirm');
    if (modal) modal.classList.add('hidden');
    const fn = _confirmResolver;
    _confirmResolver = null;
    if (fn) fn(Boolean(accepted));
  }

  /** Styled async confirmation modal replacing native window.confirm. */
  function confirmDialog(opts = {}) {
    if (_confirmResolver) resolveConfirmDialog(false);
    const modal = $('modal-confirm');
    if (!modal) return Promise.resolve(window.confirm(opts.message || opts.title || '确认继续？'));

    const variant = opts.variant || 'primary'; // primary | warning | danger
    const iconWrap = $('modal-confirm-icon-wrap');
    const iconEl = $('modal-confirm-icon');
    const titleEl = $('modal-confirm-title');
    const msgEl = $('modal-confirm-message');
    const detailWrap = $('modal-confirm-detail');
    const badgesEl = $('modal-confirm-badges');
    const codeEl = $('modal-confirm-code');
    const okBtn = $('modal-confirm-ok');
    const cancelBtn = $('modal-confirm-cancel');

    const iconToneMap = {
      primary: 'bg-info-container text-on-info-container',
      warning: 'bg-warning-container text-on-warning-container',
      danger: 'bg-light-error-container text-light-on-error-container',
    };
    const okToneMap = {
      primary: 'bg-light-primary text-light-on-primary border-light-primary hover:bg-light-primary-container',
      warning: 'bg-warning text-on-warning border-warning hover:opacity-90',
      danger: 'bg-light-error text-light-on-error border-light-error hover:opacity-90',
    };
    const defaultIconMap = {
      primary: 'bolt',
      warning: 'warning',
      danger: 'error',
    };

    if (iconWrap) iconWrap.className = `w-10 h-10 rounded-full flex items-center justify-center shrink-0 ${iconToneMap[variant] || iconToneMap.primary}`;
    if (iconEl) iconEl.textContent = opts.icon || defaultIconMap[variant] || 'help';
    if (titleEl) titleEl.textContent = opts.title || '确认操作';
    if (msgEl) msgEl.textContent = opts.message || '';
    if (okBtn) {
      okBtn.textContent = opts.confirmText || '确认下发';
      okBtn.className = `px-gutter-md py-gutter-xs rounded-xs border font-label text-label-md transition-colors ${okToneMap[variant] || okToneMap.primary}`;
    }
    if (cancelBtn) cancelBtn.textContent = opts.cancelText || '取消';

    const badges = Array.isArray(opts.badges) ? opts.badges.filter(Boolean) : [];
    const codeText = opts.code != null && opts.code !== '' ? String(opts.code) : '';
    const showDetail = badges.length > 0 || Boolean(codeText);
    if (detailWrap) detailWrap.classList.toggle('hidden', !showDetail);
    if (badgesEl) {
      badgesEl.innerHTML = badges
        .map((b) => `<span class="inline-flex items-center px-gutter-sm py-0.5 rounded-xs bg-light-surface-container border border-light-outline-variant font-mono text-mono-sm text-light-on-surface-variant">${escapeHtml(b)}</span>`)
        .join('');
    }
    if (codeEl) {
      codeEl.textContent = codeText;
      codeEl.classList.toggle('hidden', !codeText);
    }

    modal.classList.remove('hidden');
    setTimeout(() => okBtn?.focus(), 0);
    return new Promise((resolve) => {
      _confirmResolver = resolve;
    });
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
        ? `当前仍有未完结的保留指令「${cmdLabel(first.cmd)}」，继续下发将覆盖 Broker 上的保留消息，并把上一条标记为“已覆盖”。`
        : (e.payload.message || '继续将覆盖未完结的保留指令。');
      const ok = await confirmDialog({
        title: '覆盖未完结保留指令',
        message: tip,
        variant: 'warning',
        icon: 'published_with_changes',
        badges: first ? [
          `原指令: ${cmdLabel(first.cmd)}`,
          `状态: ${first.status || '?'}`,
          `ID: ${first.request_id || first.id}`,
        ] : [],
        confirmText: '确认覆盖',
      });
      if (!ok) {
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
    const params = parseJsonSafe(r.params_json);
    const parts = [];
    if ((r.cmd === 'config_set' || r.cmd === 'config_update') && params?.config && typeof params.config === 'object') {
      const pm = params.config.power_mode_config;
      if (pm && typeof pm === 'object' && pm.current_mode !== undefined) {
        parts.push(Number(pm.current_mode) === 1 ? '切全速模式' : '切低功耗模式');
      } else {
        const secs = Object.keys(params.config).slice(0, 3);
        if (secs.length) parts.push(`字段: ${secs.join(', ')}`);
      }
    }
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

  function rangePresetToSince(preset) {
    const now = Math.floor(Date.now() / 1000);
    if (preset === '1h') return now - 3600;
    if (preset === '24h') return now - 86400;
    if (preset === '7d') return now - 7 * 86400;
    return null;
  }

  function quickModeSourceLabel(src, modes) {
    if (src === 'custom' && Array.isArray(modes) && modes.length === 0) return '已禁用';
    if (!src || src === 'none') return '未配置';
    if (src === 'custom') return '设备自定义';
    if (src === 'caps') return '设备能力自声明';
    if (src.startsWith('profile:')) return `内置模板 · ${src.slice(8).toUpperCase()}`;
    return src;
  }

  function renderQuickModesBar(d) {
    const modes = Array.isArray(d.resolved_quick_modes) ? d.resolved_quick_modes : [];
    const isDisabled = d.quick_modes_source === 'custom' && modes.length === 0;
    const srcLabel = quickModeSourceLabel(d.quick_modes_source, modes);
    const buttonsHtml = modes.length
      ? modes.map((m) => {
        const isCurrent = Boolean(m.target_connectivity && d.connectivity === m.target_connectivity);
        const isTargetToggle = Boolean(
          m.target_connectivity
          && d.connectivity !== 'unknown'
          && d.connectivity !== m.target_connectivity
        );
        const cls = isTargetToggle
          ? 'quick-mode-trigger inline-flex items-center gap-gutter-xs px-gutter-md py-gutter-xs rounded-xs bg-info-container text-on-info-container border border-info/40 hover:bg-light-primary hover:text-light-on-primary font-label text-label-md transition-colors'
          : (isCurrent
            ? 'quick-mode-trigger inline-flex items-center gap-gutter-xs px-gutter-md py-gutter-xs rounded-xs bg-light-surface-container-low text-light-on-surface-variant border border-light-outline-variant hover:text-light-on-surface font-label text-label-md transition-colors'
            : 'quick-mode-trigger inline-flex items-center gap-gutter-xs px-gutter-md py-gutter-xs rounded-xs bg-light-surface-container-lowest text-light-on-surface border border-light-outline-variant hover:border-light-primary hover:text-light-primary font-label text-label-md transition-colors');
        const payloadPreview = `${m.cmd} ${JSON.stringify(m.params || {})}`;
        return `
          <button type="button" data-quick-mode-id="${escapeHtml(m.id)}" title="${escapeHtml(payloadPreview)}" class="${cls}">
            <span class="material-symbols-outlined text-title-md">${escapeHtml(m.icon || 'tune')}</span>
            <span>${escapeHtml(m.label)}</span>
            ${isCurrent ? '<span class="px-1 py-0.2 rounded-xs bg-light-surface-container text-label-sm">当前</span>' : ''}
          </button>`;
      }).join('')
      : (isDisabled
        ? '<p class="font-body text-body-sm text-light-on-surface-variant">已禁用该设备的快捷模式按钮。可点击右侧「配置字段 / 值」重新启用或切换为自动匹配。</p>'
        : '<p class="font-body text-body-sm text-light-on-surface-variant">当前设备型号未匹配内置模式模板（不同设备配置字段不同），可点击右侧「配置字段/值」为该设备自定义快捷切换指令，或由设备通过 caps_report 上报 quick_modes。</p>');

    return `
      <div class="pt-gutter-sm border-t border-light-outline-variant flex flex-col gap-gutter-sm">
        <div class="flex flex-wrap items-center justify-between gap-gutter-sm">
          <div class="flex items-center gap-gutter-sm flex-wrap">
            <span class="font-label text-label-md text-light-on-surface">快捷模式切换</span>
            <span class="inline-flex items-center px-gutter-sm py-0.5 rounded-xs bg-light-surface-container text-light-on-surface-variant font-label text-label-sm">${escapeHtml(srcLabel)}</span>
          </div>
          <button type="button" data-action="edit-quick-modes" class="inline-flex items-center gap-1 text-label-sm text-light-primary hover:underline">
            <span class="material-symbols-outlined text-body-md">tune</span>
            配置字段 / 值
          </button>
        </div>
        <div class="flex flex-wrap items-center gap-gutter-sm">${buttonsHtml}</div>
      </div>`;
  }

  function renderCommandsTableInner() {
    const cmdRows = state.commands.map((r) => {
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
        <td title="${escapeHtml(fmtTime(r.created_at))}" class="py-gutter-sm pr-gutter-sm font-mono text-mono-sm text-light-on-surface-variant tabular-nums align-top whitespace-nowrap">${fmtTimeCompact(r.created_at)}</td>
        <td class="py-gutter-sm pr-gutter-sm font-body text-body-md text-light-on-surface align-top whitespace-nowrap">${escapeHtml(CMD_LABELS[r.cmd] || r.cmd)}</td>
        <td title="${escapeHtml(dispatchLabel(r.dispatch_mode))}" class="py-gutter-sm pr-gutter-sm font-body text-body-sm text-light-on-surface-variant align-top whitespace-nowrap">${escapeHtml(dispatchLabelShort(r.dispatch_mode))}${r.retain ? ' <span title="Retain=1" class="text-light-primary font-mono">*</span>' : ''}${r.ttl_s ? ` <span class="font-mono text-label-sm">(${r.ttl_s}s)</span>` : ''}</td>
        <td class="py-gutter-sm pr-gutter-sm align-top min-w-0">
          <div class="flex flex-wrap items-center gap-1">${statusCell}</div>
          ${detailHint ? `<p class="font-mono text-mono-sm ${r.status === 'failed' ? 'text-light-error' : 'text-light-on-surface-variant'} mt-0.5 break-words">${escapeHtml(detailHint)}</p>` : ''}
        </td>
        <td class="py-gutter-sm align-top whitespace-nowrap text-right">
          <div class="inline-flex items-center gap-gutter-sm">
            ${canCancel ? `<button type="button" data-cancel-cmd="${escapeHtml(r.id)}" class="text-label-sm text-light-error hover:underline">取消</button>` : ''}
            <button type="button" data-toggle-cmd="${escapeHtml(r.id)}" title="查看完整参数、回执与 request_id (${escapeHtml(r.request_id || '—')})" class="text-label-sm text-light-primary hover:underline">${expanded ? '收起' : '详情'}</button>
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

    const totalPages = Math.max(1, Math.ceil(state.cmdTotal / state.cmdPageSize));
    const page = Math.min(state.cmdPage, totalPages);
    const startIdx = state.cmdTotal ? (page - 1) * state.cmdPageSize + 1 : 0;
    const endIdx = Math.min(state.cmdTotal, page * state.cmdPageSize);

    return `
      <div class="overflow-x-auto">
        <table class="w-full text-left border-collapse">
          <thead>
            <tr class="border-b border-light-outline-variant text-light-on-surface-variant">
              <th class="py-gutter-sm pr-gutter-sm font-label text-label-md whitespace-nowrap">时间</th>
              <th class="py-gutter-sm pr-gutter-sm font-label text-label-md whitespace-nowrap">指令</th>
              <th class="py-gutter-sm pr-gutter-sm font-label text-label-md whitespace-nowrap">策略</th>
              <th class="py-gutter-sm pr-gutter-sm font-label text-label-md">状态</th>
              <th class="py-gutter-sm font-label text-label-md text-right whitespace-nowrap">操作</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-light-outline-variant">
            ${cmdRows || '<tr><td colspan="5" class="py-gutter-lg text-center font-body text-body-sm text-light-on-surface-variant">当前筛选条件下暂无指令记录</td></tr>'}
          </tbody>
        </table>
      </div>
      <div class="flex flex-wrap items-center justify-between gap-gutter-sm pt-gutter-sm border-t border-light-outline-variant text-body-sm text-light-on-surface-variant">
        <span class="font-mono text-mono-sm tabular-nums">${state.cmdTotal ? `显示 ${startIdx}–${endIdx} / 共 ${state.cmdTotal} 条` : '共 0 条'}</span>
        <div class="flex items-center gap-gutter-sm flex-wrap">
          <label class="inline-flex items-center gap-1 font-label text-label-sm">
            每页
            <select id="cmd-page-size" class="rounded-xs border border-light-outline-variant bg-light-surface text-body-sm py-0.5 pl-2 pr-6">
              ${[10, 20, 50].map((n) => `<option value="${n}"${state.cmdPageSize === n ? ' selected' : ''}>${n}</option>`).join('')}
            </select>
          </label>
          <div class="inline-flex items-center gap-1">
            <button type="button" id="btn-cmd-prev" ${page <= 1 ? 'disabled' : ''} class="px-gutter-sm py-0.5 rounded-xs border border-light-outline-variant bg-light-surface-container-lowest text-light-on-surface font-label text-label-sm hover:bg-light-surface-container-low">上一页</button>
            <span class="font-mono text-mono-sm tabular-nums px-1">${page} / ${totalPages}</span>
            <button type="button" id="btn-cmd-next" ${page >= totalPages ? 'disabled' : ''} class="px-gutter-sm py-0.5 rounded-xs border border-light-outline-variant bg-light-surface-container-lowest text-light-on-surface font-label text-label-sm hover:bg-light-surface-container-low">下一页</button>
          </div>
        </div>
      </div>`;
  }

  function hasActiveCmdFilters() {
    return Boolean(
      state.cmdFilterCmd || state.cmdFilterStatus || state.cmdFilterDispatch
      || state.cmdFilterRange || state.cmdFilterQuery
    );
  }

  function updateCommandsRegion() {
    const region = $('cmd-table-region');
    if (region) region.innerHTML = renderCommandsTableInner();
    const resetBtn = $('btn-cmd-filter-reset');
    if (resetBtn) resetBtn.classList.toggle('hidden', !hasActiveCmdFilters());
  }

  function renderEventsListInner() {
    const eventItems = state.events.length
      ? state.events.map((e) => {
        const imgId = e.kind === 'image' ? (e.payload?.image_id || parseJsonSafe(e.payload_json)?.image_id) : null;
        return `
        <li class="p-gutter-sm rounded-xs bg-light-surface-container-low border border-light-outline-variant flex items-start justify-between gap-gutter-sm">
          <div class="flex flex-col gap-0.5 min-w-0">
            <span class="font-label text-label-md text-light-on-surface">${escapeHtml(EVENT_LABELS[e.kind] || e.kind || '事件')}</span>
            <span class="font-body text-body-sm text-light-on-surface-variant break-words">${escapeHtml(e.summary || '')}</span>
            ${imgId ? `<button type="button" data-image-id="${escapeHtml(imgId)}" class="self-start text-label-sm text-light-primary hover:underline mt-0.5">查看该抓拍 →</button>` : ''}
          </div>
          <span class="font-mono text-mono-sm text-light-on-surface-variant tabular-nums shrink-0">${fmtTime(e.created_at || e.ts)}</span>
        </li>`;
      }).join('')
      : '<li class="font-body text-body-sm text-light-on-surface-variant text-center py-gutter-md">当前筛选条件下暂无事件</li>';

    const totalPages = Math.max(1, Math.ceil(state.eventTotal / state.eventPageSize));
    const page = Math.min(state.eventPage, totalPages);
    return `
      <ul id="sse-event-list" class="flex flex-col gap-gutter-sm max-h-80 overflow-y-auto">${eventItems}</ul>
      <div class="flex flex-wrap items-center justify-between gap-gutter-sm pt-gutter-sm border-t border-light-outline-variant text-body-sm text-light-on-surface-variant">
        <span class="font-mono text-mono-sm tabular-nums">共 ${state.eventTotal} 条</span>
        <div class="inline-flex items-center gap-1">
          <button type="button" id="btn-event-prev" ${page <= 1 ? 'disabled' : ''} class="px-gutter-sm py-0.5 rounded-xs border border-light-outline-variant bg-light-surface-container-lowest text-light-on-surface font-label text-label-sm hover:bg-light-surface-container-low">上一页</button>
          <span class="font-mono text-mono-sm tabular-nums px-1">${page} / ${totalPages}</span>
          <button type="button" id="btn-event-next" ${page >= totalPages ? 'disabled' : ''} class="px-gutter-sm py-0.5 rounded-xs border border-light-outline-variant bg-light-surface-container-lowest text-light-on-surface font-label text-label-sm hover:bg-light-surface-container-low">下一页</button>
        </div>
      </div>`;
  }

  function updateEventsRegion() {
    const region = $('event-list-region');
    if (region) region.innerHTML = renderEventsListInner();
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
    const pool = state.latestOtaCmd ? [state.latestOtaCmd, ...(commands || [])] : (commands || []);
    const row = pool.find((c) => c.cmd === 'ota_update'
      && !['done', 'failed', 'superseded', 'cancelled', 'expired'].includes(String(c.status || '').toLowerCase()));
    const fallback = pool.find((c) => c.cmd === 'ota_update');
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
    const st = String(use.status || '').toLowerCase();
    const failed = st === 'failed' || phase === 'failed' || (ack && ack.success === false);
    const done = !failed && (st === 'done' || phase === 'boot_confirmed' || phase === 'done');
    const cancelled = st === 'cancelled' || st === 'expired' || st === 'superseded';
    const isActive = !failed && !done && !cancelled;
    if (done) percent = 100;
    const finishedAt = Number(use.ack_at || use.created_at || 0);
    const ageSec = finishedAt ? Math.max(0, Date.now() / 1000 - finishedAt) : 999999;
    const dismissed = loadDismissedOtaIds().has(use.id);
    const showBanner = isActive || (!cancelled && !dismissed && ageSec < 600);
    return {
      cmdId: use.id,
      isActive,
      done,
      failed,
      cancelled,
      showBanner,
      finishedAt,
      version: (ack && (ack.running_version || ack.firmware_version)) || parseJsonSafe(use.params_json)?.version || null,
      phase,
      percent,
      message: (ack && ack.message) || use.error || '',
      bytes: data && data.bytes != null ? Number(data.bytes) : null,
      total: data && data.total != null ? Number(data.total) : null,
    };
  }

  function renderLatestImageSectionInner(d) {
    const latestImg = state.latestImage;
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

    return `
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
      ${latestImg ? `<div class="flex items-center justify-between gap-gutter-sm"><button type="button" data-image-id="${escapeHtml(latestImg.id)}" class="font-label text-label-md text-light-on-surface-variant hover:text-light-on-surface hover:underline">查看完整元数据</button><button type="button" data-tab-jump="gallery" class="font-label text-label-md text-light-primary hover:underline">进入图库查看 →</button></div>` : ''}`;
  }

  function updateLatestImageInPlace() {
    const card = $('latest-image-card');
    const d = currentDevice();
    if (card && d) card.innerHTML = renderLatestImageSectionInner(d);
  }

  function renderOverviewPanel() {
    const d = currentDevice();
    const panel = $('workspace-tab-panels');
    if (!d || !panel) return;

    const pwrCard = powerCardDisplay(d);
    const net = d.communication_type || '—';

    clampSessionDispatch(d);
    const dispatchOptions = buildDispatchOptionsHtml(d, state.sessionDispatch);
    const riskHint = dispatchRiskHint(d);
    const sleepBlocked = d.connectivity === 'always_online';
    const hasCmdFilters = hasActiveCmdFilters();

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
                  <select id="ttl-override" class="h-9 rounded-xs border border-light-outline-variant bg-light-surface text-body-sm py-2 px-2">${buildTtlOptionsHtml(state.sessionTtl)}</select>
                </label>
                <button type="button" data-action="clear-retain" title="清除 Broker 上该设备控制主题的 Retain 消息" class="h-9 inline-flex items-center gap-gutter-xs px-gutter-sm rounded-xs bg-transparent text-light-on-surface-variant border border-light-outline-variant hover:border-light-error hover:text-light-error font-label text-label-sm whitespace-nowrap">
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
              <button type="button" data-cmd="sleep" data-params='{"duration_sec":0}' ${sleepBlocked ? 'disabled' : ''} title="${sleepBlocked ? '当前设备为常连/全速模式，不支持远程休眠（请先通过快捷模式或远程配置切换为低功耗模式）' : '按定时配置立即进入低功耗休眠'}" class="cmd-trigger inline-flex items-center gap-gutter-xs px-gutter-md py-gutter-sm rounded-xs bg-light-surface-container-lowest text-light-on-surface-variant border border-light-outline-variant font-label text-label-md ${sleepBlocked ? 'opacity-50 cursor-not-allowed' : 'hover:bg-light-surface-container-low'}">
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
            ${renderQuickModesBar(d)}
            <p class="font-body text-body-sm text-light-on-surface-variant border-t border-light-outline-variant pt-gutter-sm">CT-Remote/1：可自由选择任意下发策略。「智能路由」对常连在线设备直发（retain=0），对深睡/离线设备自动队列并投影队首 Retain（零额外等待）。</p>
          </article>
          <section class="p-gutter-lg rounded-sm bg-light-surface-container-lowest border border-light-outline-variant flex flex-col gap-gutter-md">
            <header class="flex flex-wrap items-center justify-between gap-gutter-sm">
              <div>
                <h2 class="font-headline text-title-lg text-light-on-surface">下发指令历史</h2>
                <p class="font-body text-body-sm text-light-on-surface-variant">完整记录全部远程下发与设备回执，支持多条件筛选与翻页</p>
              </div>
              <button type="button" id="btn-cmd-filter-reset" class="${hasCmdFilters ? '' : 'hidden'} px-gutter-sm py-1 rounded-xs border border-light-outline-variant text-label-sm text-light-primary hover:bg-light-surface-container-low">重置筛选</button>
            </header>
            <div class="flex flex-col gap-gutter-xs">
              <div class="grid grid-cols-2 sm:grid-cols-4 gap-gutter-xs">
                <select id="cmd-filter-cmd" aria-label="按指令筛选" class="rounded-xs border border-light-outline-variant bg-light-surface text-body-sm py-1 px-2">
                  ${[
                    ['', '全部指令'],
                    ['capture', '拍照抓拍'],
                    ['config_set', '下发配置更新'],
                    ['config_get', '拉取配置'],
                    ['ota_update', '固件 OTA'],
                    ['sleep', '休眠放行'],
                    ['task_completed', '任务完成'],
                    ['caps_report', '能力探测'],
                    ['reboot', '重启设备'],
                  ].map(([v, l]) => `<option value="${v}"${state.cmdFilterCmd === v ? ' selected' : ''}>${l}</option>`).join('')}
                </select>
                <select id="cmd-filter-status" aria-label="按状态筛选" class="rounded-xs border border-light-outline-variant bg-light-surface text-body-sm py-1 px-2">
                  ${[
                    ['', '全部状态'],
                    ['queued', '排队中'],
                    ['sent', '已发送'],
                    ['progress', '进行中'],
                    ['done', '完成'],
                    ['failed', '失败'],
                    ['cancelled', '已取消'],
                    ['expired', '已过期'],
                    ['superseded', '已覆盖'],
                  ].map(([v, l]) => `<option value="${v}"${state.cmdFilterStatus === v ? ' selected' : ''}>${l}</option>`).join('')}
                </select>
                <select id="cmd-filter-dispatch" aria-label="按策略筛选" class="rounded-xs border border-light-outline-variant bg-light-surface text-body-sm py-1 px-2">
                  ${[
                    ['', '全部策略'],
                    ['auto', '智能路由'],
                    ['immediate', '立即发送'],
                    ['queue_retain', '队列+队首保留'],
                    ['retain', '单槽保留'],
                    ['after_image', '等下次上报'],
                  ].map(([v, l]) => `<option value="${v}"${state.cmdFilterDispatch === v ? ' selected' : ''}>${l}</option>`).join('')}
                </select>
                <select id="cmd-filter-range" aria-label="按时间筛选" class="rounded-xs border border-light-outline-variant bg-light-surface text-body-sm py-1 px-2">
                  ${[
                    ['', '全部时间'],
                    ['1h', '近 1 小时'],
                    ['24h', '近 24 小时'],
                    ['7d', '近 7 天'],
                  ].map(([v, l]) => `<option value="${v}"${state.cmdFilterRange === v ? ' selected' : ''}>${l}</option>`).join('')}
                </select>
              </div>
              <input id="cmd-filter-q" type="search" value="${escapeHtml(state.cmdFilterQuery)}" placeholder="搜索 request_id / 参数 / 错误关键字…" class="w-full rounded-xs border border-light-outline-variant bg-light-surface text-body-sm py-1.5 px-2.5 placeholder:text-light-on-surface-variant">
            </div>
            <div id="cmd-table-region" class="flex flex-col gap-gutter-sm">${renderCommandsTableInner()}</div>
          </section>
        </div>
        <div class="lg:col-span-5 flex flex-col gap-gutter-lg">
          <section id="latest-image-card" class="p-gutter-lg rounded-sm bg-light-surface-container-lowest border border-light-outline-variant flex flex-col gap-gutter-md">
            ${renderLatestImageSectionInner(d)}
          </section>
          <section class="p-gutter-lg rounded-sm bg-light-surface-container-lowest border border-light-outline-variant flex flex-col gap-gutter-md">
            <header class="flex items-center justify-between gap-gutter-sm border-b border-light-outline-variant pb-gutter-sm">
              <div class="flex items-center gap-gutter-sm">
                <span id="sse-status-dot" class="w-2 h-2 rounded-full ${state.sseStatus === 'live' ? 'bg-success' : 'bg-warning'}"></span>
                <h2 class="font-headline text-title-lg text-light-on-surface">实时事件与操作日志</h2>
              </div>
              <span id="sse-status-text" class="font-mono text-mono-sm text-light-on-surface-variant">${state.sseStatus === 'live' ? 'SSE 订阅中' : 'SSE 重连中…'}</span>
            </header>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-gutter-xs">
              <select id="event-filter-kind" aria-label="按事件类型筛选" class="rounded-xs border border-light-outline-variant bg-light-surface text-body-sm py-1 pl-2 pr-7">
                ${[
                  ['', '全部事件'],
                  ['cmd_sent,cmd_queued,cmd_report,cmd_cancelled,retain_cleared', '指令操作与回执'],
                  ['image', '图片归档'],
                  ['presence,status', '在线状态与遥测'],
                  ['storage', '存储配额清理'],
                  ['device,settings,firmware', '平台管理操作'],
                ].map(([v, l]) => `<option value="${v}"${state.eventFilterKind === v ? ' selected' : ''}>${l}</option>`).join('')}
              </select>
              <input id="event-filter-q" type="search" value="${escapeHtml(state.eventFilterQuery)}" placeholder="搜索事件关键字…" class="rounded-xs border border-light-outline-variant bg-light-surface text-body-sm py-1 px-2 placeholder:text-light-on-surface-variant">
            </div>
            <div id="event-list-region" class="flex flex-col gap-gutter-sm">${renderEventsListInner()}</div>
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
    return state.images;
  }

  function renderGalleryPanel() {
    const d = currentDevice();
    const panel = $('workspace-tab-panels');
    if (!panel) return;
    const triggers = state.galleryTriggers.length
      ? state.galleryTriggers
      : Array.from(new Set(state.images.map((i) => String(i.trigger_type || '').toLowerCase()).filter(Boolean)));
    const allTotal = state.imageCount || state.galleryTotal || state.images.length;
    const aiCount = state.galleryAiTotal;
    const usedBytes = Number(d?.storage_used_bytes || 0);
    const limitMb = Number(d?.effective_storage_limit_mb || state.health?.default_device_storage_mb || 100);
    const limitBytes = Math.max(1, limitMb) * 1024 * 1024;
    const usedPct = Math.min(100, Math.round((usedBytes / limitBytes) * 1000) / 10);
    const barCls = usedPct >= 90 ? 'bg-light-error' : (usedPct >= 75 ? 'bg-warning' : 'bg-light-primary');
    const limitSource = d?.storage_limit_mb ? '单设备自定义' : '全局默认';
    const filterChips = [
      ['all', `全部 ${allTotal}`],
      ['ai', `含 AI 目标 ${aiCount}`],
      ...triggers.map((t) => [t, t]),
    ].map(([key, label]) => {
      const active = state.galleryFilter === key;
      const cls = active
        ? 'px-gutter-sm py-0.5 rounded-xs bg-light-on-surface text-light-surface font-label text-label-sm'
        : 'px-gutter-sm py-0.5 rounded-xs bg-light-surface-container text-light-on-surface-variant border border-light-outline-variant hover:text-light-on-surface font-label text-label-sm';
      return `<button type="button" class="${cls}" data-gallery-filter="${escapeHtml(key)}">${escapeHtml(label)}</button>`;
    }).join('');
    const visible = state.images;
    const total = state.galleryTotal;
    const totalPages = Math.max(1, Math.ceil(total / state.galleryPageSize));
    const page = Math.min(state.galleryPage, totalPages);
    const startIdx = total ? (page - 1) * state.galleryPageSize + 1 : 0;
    const endIdx = Math.min(total, page * state.galleryPageSize);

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
                <span>${fmtTime(imageCaptureTs(img))}</span>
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
            <p class="font-body text-body-sm text-light-on-surface-variant tabular-nums">${total ? `显示第 ${startIdx}–${endIdx} 张，共 ${total} 张（总归档 ${allTotal} 张）` : `当前筛选 0 张（总归档 ${allTotal} 张）`} · 点击卡片查看完整元数据（支持 ← / → 切换本页）</p>
          </div>
          <div class="flex items-center gap-gutter-sm flex-wrap">
            <select id="gallery-range" aria-label="按时间筛选图库" class="rounded-xs border border-light-outline-variant bg-light-surface text-body-sm py-1 px-2">
              ${[
                ['', '全部时间'],
                ['1h', '近 1 小时'],
                ['24h', '近 24 小时'],
                ['7d', '近 7 天'],
              ].map(([v, l]) => `<option value="${v}"${state.galleryRange === v ? ' selected' : ''}>${l}</option>`).join('')}
            </select>
            <label class="inline-flex items-center gap-gutter-xs font-body text-body-sm text-light-on-surface cursor-pointer" title="切换缩略图是否叠加 AI 检测框（非按 AI 结果筛选）">
              <input type="checkbox" id="gallery-annotated-toggle" class="rounded-xs border-light-outline-variant text-light-primary focus:ring-light-primary" ${state.galleryAnnotated ? 'checked' : ''}>
              显示 AI 标注框
            </label>
            <button type="button" id="btn-gallery-export" ${allTotal === 0 ? 'disabled' : ''} class="inline-flex items-center gap-1 px-gutter-md py-gutter-xs rounded-xs bg-light-primary text-light-on-primary border border-light-primary hover:bg-light-primary-container font-label text-label-md">
              <span class="material-symbols-outlined text-title-md">folder_zip</span>
              打包下载
            </button>
            <button type="button" id="btn-gallery-refresh" class="px-gutter-md py-gutter-xs rounded-xs border border-light-outline-variant font-label text-label-md">刷新</button>
          </div>
        </header>
        <div class="p-gutter-sm rounded-xs bg-light-surface-container-low border border-light-outline-variant flex flex-col gap-1.5">
          <div class="flex flex-wrap items-center justify-between gap-gutter-sm text-body-sm">
            <div class="flex flex-wrap items-center gap-gutter-sm">
              <span class="font-label text-label-md text-light-on-surface">照片存储配额</span>
              <span class="font-mono text-mono-sm text-light-on-surface-variant tabular-nums">${formatBytes(usedBytes)} / ${limitMb} MB（${usedPct}% · ${limitSource}）</span>
              <span class="font-body text-body-sm text-light-on-surface-variant">超限时自动删除最旧抓拍</span>
            </div>
            <button type="button" data-action="edit-storage-limit" class="text-label-sm text-light-primary hover:underline">调整上限</button>
          </div>
          <div class="h-1.5 rounded-full bg-light-surface-container overflow-hidden">
            <div class="h-full ${barCls} transition-all duration-state-change" style="width:${usedPct}%"></div>
          </div>
        </div>
        <div class="flex flex-wrap items-center gap-gutter-xs" role="group" aria-label="图库筛选">${filterChips}</div>
        <div class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-gutter-md">${grid}</div>
        <div class="flex flex-wrap items-center justify-between gap-gutter-sm pt-gutter-sm border-t border-light-outline-variant text-body-sm text-light-on-surface-variant">
          <span class="font-mono text-mono-sm tabular-nums">第 ${page} / ${totalPages} 页 · 共 ${total} 张</span>
          <div class="flex items-center gap-gutter-sm flex-wrap">
            <label class="inline-flex items-center gap-1 font-label text-label-sm">
              每页
              <select id="gallery-page-size" class="rounded-xs border border-light-outline-variant bg-light-surface text-body-sm py-0.5 px-2">
                ${[12, 24, 48].map((n) => `<option value="${n}"${state.galleryPageSize === n ? ' selected' : ''}>${n}</option>`).join('')}
              </select>
            </label>
            <div class="inline-flex items-center gap-1">
              <button type="button" id="btn-gallery-prev" ${page <= 1 ? 'disabled' : ''} class="px-gutter-sm py-1 rounded-xs border border-light-outline-variant bg-light-surface-container-lowest text-light-on-surface font-label text-label-sm hover:bg-light-surface-container-low">上一页</button>
              <span class="font-mono text-mono-sm tabular-nums px-1">${page} / ${totalPages}</span>
              <button type="button" id="btn-gallery-next" ${page >= totalPages ? 'disabled' : ''} class="px-gutter-sm py-1 rounded-xs border border-light-outline-variant bg-light-surface-container-lowest text-light-on-surface font-label text-label-sm hover:bg-light-surface-container-low">下一页</button>
            </div>
          </div>
        </div>
      </section>`;
  }

  function renderOtaBannerInner() {
    const otaProg = otaProgressFromCommands(state.commands);
    const phase = otaProg?.phase || null;
    const percent = otaProg?.percent;
    const pctLabel = percent != null
      ? `${percent}%${otaProg?.bytes != null && otaProg?.total ? ` (${(otaProg.bytes / 1024).toFixed(0)}/${(otaProg.total / 1024).toFixed(0)} KB)` : ''}`
      : '—';
    const barWidth = percent != null ? `${percent}%` : '0%';
    const showBanner = Boolean(otaProg && otaProg.showBanner);
    const isFailed = Boolean(otaProg?.failed);
    const isDone = Boolean(otaProg?.done);
    const bannerTitle = otaProg?.isActive
      ? '当前 OTA 进度：'
      : (isFailed
        ? `最近一次 OTA（失败 · ${fmtTimeCompact(otaProg?.finishedAt)}）：`
        : `最近一次 OTA（已完成 · ${fmtTimeCompact(otaProg?.finishedAt)}）：`);
    const bannerTone = isFailed
      ? 'bg-light-error-container text-light-on-error-container border-light-error/40'
      : (isDone
        ? 'bg-success-container text-on-success-container border-success/30'
        : 'bg-info-container text-on-info-container border-light-outline-variant');
    const barTone = isFailed ? 'bg-light-error' : (isDone ? 'bg-success' : 'bg-light-primary');
    const compactLastOta = !showBanner && otaProg && !otaProg.cancelled
      ? `<p class="font-body text-body-sm text-light-on-surface-variant mb-gutter-md px-gutter-sm py-1.5 rounded-xs bg-light-surface-container-low border border-light-outline-variant flex flex-wrap items-center justify-between gap-2">
          <span>上次 OTA 记录：${otaProg.version ? `v${escapeHtml(otaProg.version)} · ` : ''}${escapeHtml(String(phase || '—'))}（${fmtTime(otaProg.finishedAt)}）</span>
          <span class="font-mono text-mono-sm">${isFailed ? '失败' : '已完成'}</span>
        </p>`
      : '';

    return `
      <section class="p-gutter-md rounded-sm border ${bannerTone} mb-gutter-lg ${showBanner ? '' : 'hidden'}" id="ota-phase-banner" data-ota-cmd-id="${escapeHtml(otaProg?.cmdId || '')}">
        <div class="flex flex-wrap items-center justify-between gap-gutter-sm mb-gutter-sm">
          <p class="font-label text-label-md"><span id="ota-banner-prefix">${escapeHtml(bannerTitle)}</span><span id="ota-phase-text">${escapeHtml(String(phase || '—'))}</span></p>
          <div class="flex items-center gap-gutter-sm">
            <p class="font-mono text-mono-sm tabular-nums" id="ota-percent-text">${escapeHtml(pctLabel)}</p>
            ${otaProg && !otaProg.isActive ? '<button type="button" id="btn-ota-banner-dismiss" title="关闭已完成提示" class="inline-flex items-center justify-center w-6 h-6 rounded-xs hover:bg-black/10" aria-label="关闭"><span class="material-symbols-outlined text-body-lg">close</span></button>' : ''}
          </div>
        </div>
        <div class="h-2 rounded-xs bg-light-surface-container overflow-hidden border border-light-outline-variant/40">
          <div id="ota-percent-bar" class="h-full ${barTone} transition-all duration-state-change" style="width:${barWidth}"></div>
        </div>
        <p id="ota-phase-msg" class="font-body text-body-sm mt-gutter-sm ${otaProg?.message ? '' : 'hidden'}">${escapeHtml(otaProg?.message || '')}</p>
      </section>
      ${compactLastOta}`;
  }

  function renderFirmwareListInner() {
    return state.firmware.length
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
  }

  function guessOtaMetaFromUrl(rawUrl) {
    const clean = String(rawUrl || '').trim().split('?')[0].split('#')[0];
    const name = clean.slice(clean.lastIndexOf('/') + 1).toLowerCase();
    let type = null;
    if (name.includes('fsbl')) type = 'fsbl';
    else if (name.includes('wifi')) type = 'wifi';
    else if (name.includes('web')) type = 'web';
    else if (name.includes('model') || name.includes('_ai_') || name.includes('-ai-') || name.includes('ai_model')) type = 'ai';
    else if (name.includes('app')) type = 'app';
    const vm = name.match(/v(\d+\.\d+\.\d+(?:\.\d+)?)/i);
    return { type, version: vm ? vm[1] : null };
  }

  function renderOtaUrlProbeResult() {
    const p = state.otaUrlProbe;
    if (!p) return '';
    if (!p.reachable) {
      return `
        <div class="p-gutter-sm rounded-xs border border-light-error/40 bg-light-error-container text-light-on-error-container text-body-sm">
          <p class="font-label text-label-md">链接探测失败</p>
          <p class="mt-0.5 break-all">${escapeHtml(p.error || '无法访问该链接')}</p>
        </div>`;
    }
    const tone = p.ok
      ? 'border-success/30 bg-success-container text-on-success-container'
      : 'border-warning/40 bg-warning-container text-on-warning-container';
    const badges = [
      p.http_status ? `HTTP ${p.http_status}` : null,
      p.size_bytes != null ? `大小 ${(p.size_bytes / 1024 / 1024).toFixed(2)} MB` : null,
      p.detected_firmware_type ? `包头类型: ${p.detected_firmware_type}` : null,
      p.detected_version ? `包头版本: v${p.detected_version}` : null,
      p.redirect_count ? `重定向 ${p.redirect_count} 次 → ${p.final_host || ''}` : (p.final_host ? `主机: ${p.final_host}` : null),
    ].filter(Boolean);
    const warns = Array.isArray(p.warnings) ? p.warnings : [];
    return `
      <div class="p-gutter-sm rounded-xs border ${tone} text-body-sm flex flex-col gap-1.5">
        <p class="font-label text-label-md">${p.ok ? '免登录直连有效 · 已识别 NE301 OTAU 固件包头' : '链接可达，但未识别到有效 OTAU 包头'}</p>
        <div class="flex flex-wrap gap-1.5">
          ${badges.map((b) => `<span class="px-1.5 py-0.5 rounded-xs bg-black/5 font-mono text-mono-sm">${escapeHtml(b)}</span>`).join('')}
        </div>
        ${warns.length ? `<ul class="list-disc pl-4 space-y-0.5 text-label-sm">${warns.map((w) => `<li>${escapeHtml(w)}</li>`).join('')}</ul>` : ''}
      </div>`;
  }

  function renderOtaPanel() {
    const d = currentDevice();
    const panel = $('workspace-tab-panels');
    if (!d || !panel) return;

    const fwTypeOpts = (selected) => ['app', 'web', 'fsbl', 'wifi', 'ai']
      .map((t) => `<option value="${t}" ${t === selected ? 'selected' : ''}>${t}</option>`).join('');

    panel.innerHTML = `
      <div id="ota-banner-region">${renderOtaBannerInner()}</div>
      <div class="mb-gutter-md px-gutter-md py-gutter-sm rounded-sm bg-light-surface-container-low border border-light-outline-variant flex flex-wrap items-center justify-between gap-gutter-sm">
        <p class="font-body text-body-sm text-light-on-surface-variant">支持<strong>直接下发远程链接（HTTP / HTTPS）</strong>或<strong>上传到云端固件库再下发</strong>，两者共用下方策略</p>
        <label class="flex items-center gap-gutter-sm font-label text-label-sm text-light-on-surface-variant shrink-0">
          本次策略
          <select id="dispatch-override-ota-select" class="dispatch-select rounded-xs border border-light-outline-variant bg-light-surface text-body-sm">${dispatchSelectOptions(d)}</select>
        </label>
      </div>
      <div class="grid grid-cols-1 xl:grid-cols-2 gap-gutter-lg mb-gutter-lg">
        <section class="p-gutter-lg rounded-sm bg-light-surface-container-lowest border border-light-outline-variant flex flex-col gap-gutter-md">
          <div class="flex items-center gap-gutter-sm">
            <span class="material-symbols-outlined text-title-lg text-light-primary" aria-hidden="true">link</span>
            <div>
              <h2 class="font-headline text-title-lg text-light-on-surface">按链接直接 OTA</h2>
              <p class="font-body text-body-sm text-light-on-surface-variant">免上传文件，直接下发 GitHub Releases / CDN / 对象存储下载地址</p>
            </div>
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-gutter-md">
            <label class="flex flex-col gap-1 font-label text-label-sm text-light-on-surface-variant sm:col-span-2">固件下载链接（HTTP / HTTPS）
              <input id="ota-url-input" type="url" value="${escapeHtml(state.otaUrl)}" class="h-9 rounded-xs border border-light-outline-variant bg-light-surface font-mono text-mono-sm py-0 px-2.5" placeholder="https://github.com/.../releases/download/.../firmware_pkg.bin">
            </label>
            <label class="flex flex-col gap-1 font-label text-label-sm text-light-on-surface-variant">固件类型
              <select id="ota-url-type" class="h-9 rounded-xs border border-light-outline-variant bg-light-surface text-body-sm py-2 px-2.5">
                ${fwTypeOpts(state.otaUrlType || 'app')}
              </select>
            </label>
            <label class="flex flex-col gap-1 font-label text-label-sm text-light-on-surface-variant">版本标注
              <input id="ota-url-version" value="${escapeHtml(state.otaUrlVersion)}" class="h-9 rounded-xs border border-light-outline-variant bg-light-surface text-body-sm py-0 px-2.5" placeholder="可选，检测链接可自动读取">
            </label>
          </div>
          <div class="flex flex-wrap items-center gap-gutter-sm">
            <button type="button" id="btn-ota-url-probe" class="inline-flex items-center gap-1 px-gutter-md py-gutter-sm rounded-xs border border-light-outline-variant bg-light-surface-container-low hover:bg-light-surface-container text-light-on-surface font-label text-label-md">
              <span class="material-symbols-outlined text-title-md" aria-hidden="true">travel_explore</span>
              检测链接
            </button>
            <button type="button" id="btn-ota-url-send" class="inline-flex items-center gap-1 px-gutter-md py-gutter-sm rounded-xs bg-light-primary text-light-on-primary border border-light-primary hover:bg-light-primary-container font-label text-label-lg">
              <span class="material-symbols-outlined text-title-md" aria-hidden="true">system_update_alt</span>
              下发链接 OTA
            </button>
          </div>
          <div id="ota-url-probe-region">${renderOtaUrlProbeResult()}</div>
        </section>

        <section class="p-gutter-lg rounded-sm bg-light-surface-container-lowest border border-light-outline-variant flex flex-col gap-gutter-md">
          <div class="flex items-center gap-gutter-sm">
            <span class="material-symbols-outlined text-title-lg text-light-secondary" aria-hidden="true">upload_file</span>
            <div>
              <h2 class="font-headline text-title-lg text-light-on-surface">上传固件包</h2>
              <p class="font-body text-body-sm text-light-on-surface-variant">上传到云端固件库托管，供下方列表随时一键 OTA</p>
            </div>
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-gutter-md">
            <label class="flex flex-col gap-1 font-label text-label-sm text-light-on-surface-variant">类型
              <select id="fw-type" class="h-9 rounded-xs border border-light-outline-variant bg-light-surface text-body-sm py-2 px-2.5">
                ${fwTypeOpts('app')}
              </select>
            </label>
            <label class="flex flex-col gap-1 font-label text-label-sm text-light-on-surface-variant">版本备注
              <input id="fw-version" class="h-9 rounded-xs border border-light-outline-variant bg-light-surface text-body-sm py-0 px-2.5" placeholder="可选">
            </label>
            <label class="flex flex-col gap-1 font-label text-label-sm text-light-on-surface-variant sm:col-span-2">备注
              <input id="fw-notes" class="h-9 rounded-xs border border-light-outline-variant bg-light-surface text-body-sm py-0 px-2.5" placeholder="可选">
            </label>
            <label class="flex flex-col gap-1 font-label text-label-sm text-light-on-surface-variant sm:col-span-2">固件文件
              <input type="file" id="fw-file" class="text-body-sm">
            </label>
          </div>
          <div class="flex flex-wrap items-center gap-gutter-sm">
            <button type="button" id="btn-fw-upload" class="inline-flex items-center px-gutter-md py-gutter-sm rounded-xs bg-light-primary text-light-on-primary border border-light-primary hover:bg-light-primary-container font-label text-label-lg">上传固件</button>
          </div>
          <p class="font-body text-body-sm text-light-on-surface-variant">仅上传到云端固件库，不会自动下发到设备。</p>
        </section>
      </div>
      <section class="flex flex-col gap-gutter-md">
        <header class="flex flex-wrap items-center justify-between gap-gutter-sm">
          <div>
            <h2 class="font-headline text-title-lg text-light-on-surface">云端固件库</h2>
            <p class="font-body text-body-sm text-light-on-surface-variant">已托管在服务器的固件包，点「一键 OTA」向当前设备下发</p>
          </div>
        </header>
        <div id="fw-list-region" class="flex flex-col gap-gutter-md">${renderFirmwareListInner()}</div>
      </section>`;
  }

  function isHttpOtaOpen() {
    return Boolean(window.__httpOtaCenter && window.__httpOtaCenter.isOpen());
  }

  function renderWorkspace() {
    const d = currentDevice();
    const empty = $('empty-workspace');
    const ws = $('device-workspace');
    const hotaOpen = isHttpOtaOpen();
    if (!d) {
      if (empty) empty.classList.toggle('hidden', hotaOpen);
      if (ws) ws.classList.add('hidden');
      return;
    }
    if (empty) empty.classList.add('hidden');
    if (ws) ws.classList.toggle('hidden', hotaOpen);
    renderWorkspaceHeader();
    if (state.tab === 'overview') renderOverviewPanel();
    else if (state.tab === 'config') renderConfigPanel();
    else if (state.tab === 'gallery') renderGalleryPanel();
    else if (state.tab === 'ota') renderOtaPanel();
  }

  function updateOtaBannerInPlace() {
    if (state.tab !== 'ota') return;
    const region = $('ota-banner-region');
    if (region) {
      region.innerHTML = renderOtaBannerInner();
    } else {
      renderOtaPanel();
    }
  }

  function updateFirmwareListInPlace() {
    if (state.tab !== 'ota') return;
    const region = $('fw-list-region');
    if (region) {
      region.innerHTML = renderFirmwareListInner();
    } else {
      renderOtaPanel();
    }
  }

  let _refreshDevicesPromise = null;
  let _refreshPending = false;
  let _refreshPendingPreserve = true;
  let _refreshPendingAutoLoad = true;
  let _tabLoadSeq = 0;
  let _cmdLoadSeq = 0;
  let _imgLoadSeq = 0;
  let _latestImgSeq = 0;
  let _eventLoadSeq = 0;
  let _otaLoadSeq = 0;
  let _modalImgSeq = 0;
  let cmdSearchTimer = null;
  let eventSearchTimer = null;

  function resetSelectedDeviceState() {
    clearTimeout(cmdSearchTimer);
    clearTimeout(eventSearchTimer);
    cmdSearchTimer = null;
    eventSearchTimer = null;
    state.sessionDispatch = '';
    state.sessionTtl = '';
    state.galleryFilter = 'all';
    state.galleryRange = '';
    state.galleryPage = 1;
    state.galleryTotal = 0;
    state.galleryAiTotal = 0;
    state.galleryTriggers = [];
    state.imageCount = 0;
    state.images = [];
    state.latestImage = null;
    state.currentImageId = null;
    state.currentImage = null;
    state.cmdPage = 1;
    state.cmdTotal = 0;
    state.cmdFilterCmd = '';
    state.cmdFilterStatus = '';
    state.cmdFilterDispatch = '';
    state.cmdFilterRange = '';
    state.cmdFilterQuery = '';
    state.commands = [];
    state.latestOtaCmd = null;
    state.expandedCmdId = null;
    state.eventPage = 1;
    state.eventTotal = 0;
    state.eventFilterKind = '';
    state.eventFilterQuery = '';
    state.events = [];
    state.configDirty = false;
  }

  async function refreshDevices(preserveForm = false, autoLoadOnSelect = true) {
    if (_refreshDevicesPromise) {
      _refreshPending = true;
      if (!preserveForm) _refreshPendingPreserve = false;
      if (!autoLoadOnSelect) _refreshPendingAutoLoad = false;
      return _refreshDevicesPromise;
    }
    _refreshDevicesPromise = (async () => {
      try {
        const data = await api('/api/devices');
        state.devices = data.items || [];
        const prevSelected = state.selected;
        if (!state.selected && state.devices.length) {
          state.selected = state.devices[0].id;
        }
        if (state.selected && !state.devices.find((x) => x.id === state.selected)) {
          state.selected = state.devices.length ? state.devices[0].id : null;
        }
        const selectionChanged = state.selected !== prevSelected;
        if (selectionChanged) {
          resetSelectedDeviceState();
        }
        renderDeviceList();
        const activeId = document.activeElement?.id || '';
        const editingOverviewSearch = state.tab === 'overview'
          && (activeId === 'cmd-filter-q' || activeId === 'event-filter-q');
        if (!selectionChanged && preserveForm && (state.tab === 'config' || state.tab === 'ota' || editingOverviewSearch)) {
          renderWorkspaceHeader();
          if (state.tab === 'ota') updateOtaBannerInPlace();
        } else {
          renderWorkspace();
        }
        if (selectionChanged && autoLoadOnSelect && state.selected) {
          await loadTabData();
        }
      } catch (e) {
        if (!preserveForm || !e?.isNetwork) {
          notify(e.message, { variant: 'error' });
        }
      } finally {
        _refreshDevicesPromise = null;
        if (_refreshPending) {
          const nextPreserve = _refreshPendingPreserve;
          const nextAuto = _refreshPendingAutoLoad;
          _refreshPending = false;
          _refreshPendingPreserve = true;
          _refreshPendingAutoLoad = true;
          refreshDevices(nextPreserve, nextAuto);
        }
      }
    })();
    return _refreshDevicesPromise;
  }

  async function loadCommands(pageOverride = null) {
    const targetDevice = state.selected;
    if (!targetDevice) return false;
    const targetPage = Math.max(1, Number(pageOverride ?? state.cmdPage) || 1);
    const seq = ++_cmdLoadSeq;
    const qs = new URLSearchParams();
    qs.set('limit', String(state.cmdPageSize));
    qs.set('offset', String((targetPage - 1) * state.cmdPageSize));
    if (state.cmdFilterCmd) qs.set('cmd', state.cmdFilterCmd);
    if (state.cmdFilterStatus) qs.set('status', state.cmdFilterStatus);
    if (state.cmdFilterDispatch) qs.set('dispatch_mode', state.cmdFilterDispatch);
    if (state.cmdFilterQuery.trim()) qs.set('q', state.cmdFilterQuery.trim());
    const since = rangePresetToSince(state.cmdFilterRange);
    if (since) qs.set('since', String(since));
    const data = await api(`/api/devices/${targetDevice}/commands?${qs.toString()}`);
    if (seq !== _cmdLoadSeq || state.selected !== targetDevice) return false;
    state.commands = data.items || [];
    state.cmdTotal = Number(data.total ?? state.commands.length);
    state.cmdPage = targetPage;
    const maxPage = Math.max(1, Math.ceil(state.cmdTotal / state.cmdPageSize));
    if (targetPage > maxPage) {
      return loadCommands(maxPage);
    }
    return true;
  }

  async function loadLatestOtaCmd() {
    const targetDevice = state.selected;
    if (!targetDevice) return false;
    const seq = ++_otaLoadSeq;
    try {
      const data = await api(`/api/devices/${targetDevice}/commands?cmd=ota_update&limit=1`);
      if (seq !== _otaLoadSeq || state.selected !== targetDevice) return false;
      state.latestOtaCmd = (data.items && data.items[0]) || null;
      return true;
    } catch {
      if (seq === _otaLoadSeq && state.selected === targetDevice) {
        state.latestOtaCmd = null;
      }
      return false;
    }
  }

  async function loadLatestImage() {
    const targetDevice = state.selected;
    if (!targetDevice) return false;
    const seq = ++_latestImgSeq;
    const data = await api(`/api/images?device_id=${targetDevice}&limit=1&offset=0`);
    if (seq !== _latestImgSeq || state.selected !== targetDevice) return false;
    state.latestImage = (data.items && data.items[0]) || null;
    if (data.all_total != null) state.imageCount = Number(data.all_total);
    if (data.ai_total != null) state.galleryAiTotal = Number(data.ai_total);
    if (Array.isArray(data.triggers)) state.galleryTriggers = data.triggers;
    return true;
  }

  async function loadImages(pageOverride = null) {
    const targetDevice = state.selected;
    if (!targetDevice) return false;
    const targetPage = Math.max(1, Number(pageOverride ?? state.galleryPage) || 1);
    const seq = ++_imgLoadSeq;
    const qs = new URLSearchParams();
    qs.set('device_id', targetDevice);
    qs.set('limit', String(state.galleryPageSize));
    qs.set('offset', String((targetPage - 1) * state.galleryPageSize));
    if (state.galleryFilter === 'ai') {
      qs.set('has_ai', 'true');
    } else if (state.galleryFilter && state.galleryFilter !== 'all') {
      qs.set('trigger_type', state.galleryFilter);
    }
    const since = rangePresetToSince(state.galleryRange);
    if (since) qs.set('since', String(since));
    const data = await api(`/api/images?${qs.toString()}`);
    if (seq !== _imgLoadSeq || state.selected !== targetDevice) return false;
    state.images = data.items || [];
    state.galleryTotal = Number(data.total ?? state.images.length);
    state.imageCount = Number(data.all_total ?? state.galleryTotal);
    state.galleryAiTotal = Number(data.ai_total ?? 0);
    state.galleryTriggers = Array.isArray(data.triggers) ? data.triggers : [];
    state.galleryPage = targetPage;
    const maxPage = Math.max(1, Math.ceil(state.galleryTotal / state.galleryPageSize));
    if (targetPage > maxPage) {
      return loadImages(maxPage);
    }
    if (targetPage === 1 && state.galleryFilter === 'all' && !state.galleryRange) {
      state.latestImage = state.images[0] || null;
    } else if (!state.latestImage && state.images[0]) {
      state.latestImage = state.images[0];
    }
    return true;
  }

  async function loadFirmware() {
    const data = await api('/api/firmware');
    state.firmware = data.items || [];
  }

  async function loadEvents(pageOverride = null) {
    const targetDevice = state.selected;
    const targetPage = Math.max(1, Number(pageOverride ?? state.eventPage) || 1);
    const seq = ++_eventLoadSeq;
    try {
      const qs = new URLSearchParams();
      if (targetDevice) qs.set('device_id', targetDevice);
      qs.set('include_global', 'true');
      qs.set('limit', String(state.eventPageSize));
      qs.set('offset', String((targetPage - 1) * state.eventPageSize));
      if (state.eventFilterKind) qs.set('kind', state.eventFilterKind);
      if (state.eventFilterQuery.trim()) qs.set('q', state.eventFilterQuery.trim());
      const data = await api(`/api/events?${qs.toString()}`);
      if (seq !== _eventLoadSeq || state.selected !== targetDevice) return false;
      state.events = data.items || [];
      state.eventTotal = Number(data.total ?? state.events.length);
      state.eventPage = targetPage;
      const maxPage = Math.max(1, Math.ceil(state.eventTotal / state.eventPageSize));
      if (targetPage > maxPage) {
        return loadEvents(maxPage);
      }
      return true;
    } catch {
      if (seq === _eventLoadSeq && state.selected === targetDevice) {
        state.events = [];
        state.eventTotal = 0;
      }
      return false;
    }
  }

  async function loadQuickModeTemplates() {
    if (state.quickModeTemplates) return state.quickModeTemplates;
    try {
      const data = await api('/api/quick-mode-templates');
      state.quickModeTemplates = data.templates || {};
    } catch {
      state.quickModeTemplates = {};
    }
    return state.quickModeTemplates;
  }

  async function loadTabData() {
    if (!state.selected) return;
    const seq = ++_tabLoadSeq;
    const tabAtStart = state.tab;
    try {
      if (tabAtStart === 'overview') {
        await Promise.all([loadCommands(), loadLatestImage(), loadEvents()]);
      } else if (tabAtStart === 'config') {
        await loadCommands();
      } else if (tabAtStart === 'gallery') {
        await loadImages();
      } else if (tabAtStart === 'ota') {
        await Promise.all([loadFirmware(), loadLatestOtaCmd(), loadCommands()]);
      }
      if (seq === _tabLoadSeq && state.tab === tabAtStart) {
        renderWorkspace();
      }
    } catch (e) {
      if (seq === _tabLoadSeq) {
        notify(e.message, { variant: 'error' });
      }
    }
  }

  async function selectDevice(id) {
    if (window.__httpOtaCenter?.isOpen?.()) {
      window.__httpOtaCenter.close(true);
    }
    if (state.selected !== id) {
      resetSelectedDeviceState();
    }
    state.selected = id;
    state.protocolOpen = false;
    closeDrawer();
    renderDeviceList();
    renderWorkspace();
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

  async function executeQuickMode(modeId, btn) {
    const d = currentDevice();
    if (!d) return;
    const modes = Array.isArray(d.resolved_quick_modes) ? d.resolved_quick_modes : [];
    const m = modes.find((x) => x.id === modeId);
    if (!m) return;
    const effMode = readDispatchFromPanel('dispatch-override') || d.dispatch_mode || 'auto';
    const ok = await confirmDialog({
      title: m.label,
      message: m.confirm || `确认向设备「${d.name}」执行快捷模式「${m.label}」？`,
      variant: 'primary',
      icon: m.icon || 'tune',
      badges: [
        `设备: ${d.name}`,
        `指令: ${m.cmd}`,
        `策略: ${dispatchLabel(effMode)}`,
      ],
      code: JSON.stringify(m.params || {}, null, 2),
      confirmText: '确认下发',
    });
    if (!ok) return;
    await sendCommand(m.cmd, m.params || {}, btn, m.label);
  }

  async function sendCommand(cmd, params, btn, customLabel) {
    if (!state.selected) return;
    const mode = readDispatchFromPanel('dispatch-override');
    const body = { cmd, params };
    applyDispatchToBody(body, mode);
    await runAction(`cmd:${cmd}:${customLabel || ''}`, async () => {
      try {
        const row = await withRetainOverwriteConfirm(body, (b) =>
          api(`/api/devices/${state.selected}/commands`, { method: 'POST', body: b }));
        if (!row) {
          await loadCommands();
          if (state.tab === 'overview') updateCommandsRegion();
          return;
        }
        notify(`${customLabel || cmdLabel(cmd)} 已提交（${row.status || 'queued'}），请在指令历史查看设备应答`, {
          variant: 'success',
          durationMs: 5500,
        });
        await Promise.all([loadCommands(1), loadEvents(1)]);
        if (state.tab === 'overview') {
          updateCommandsRegion();
          updateEventsRegion();
        } else if (state.tab === 'ota') {
          await loadLatestOtaCmd();
          updateOtaBannerInPlace();
        } else {
          renderWorkspaceHeader();
        }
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
          if (state.tab === 'overview') updateCommandsRegion();
          return;
        }
        notify(`已请求设备上报配置（${r.command?.status || 'queued'}），完成后编辑器会更新缓存`, {
          variant: 'success',
          durationMs: 5500,
        });
        await Promise.all([loadCommands(1), loadEvents(1)]);
        if (state.tab === 'overview') {
          updateCommandsRegion();
          updateEventsRegion();
        }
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
    const d = currentDevice();
    const mode = readDispatchFromPanel('dispatch-override-config');
    const sections = Object.keys(config || {});
    const ok = await confirmDialog({
      title: '下发配置更新',
      message: '确认将当前编辑的配置 JSON 下发到设备？错误配置可能导致通信异常。',
      variant: 'warning',
      icon: 'tune',
      badges: [
        d ? `设备: ${d.name}` : null,
        `策略: ${dispatchLabel(mode || d?.dispatch_mode || 'auto')}`,
        sections.length ? `模块: ${sections.slice(0, 4).join(', ')}${sections.length > 4 ? ` 等 ${sections.length} 项` : ''}` : null,
      ],
      confirmText: '确认下发',
    });
    if (!ok) return;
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
        await Promise.all([loadCommands(1), loadEvents(1)]);
        if (state.tab === 'overview') {
          updateCommandsRegion();
          updateEventsRegion();
        }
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
        await Promise.all([loadCommands(), loadLatestOtaCmd()]);
        if (state.tab === 'overview') updateCommandsRegion();
        else if (state.tab === 'ota') updateOtaBannerInPlace();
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
        await Promise.all([loadCommands(), loadLatestOtaCmd()]);
        if (state.tab === 'overview') updateCommandsRegion();
        else if (state.tab === 'ota') updateOtaBannerInPlace();
      } catch (e) {
        notify(e.message, { variant: 'error' });
      }
    }, { button: btn });
  }

  function updateQmJsonBadge() {
    const ed = $('qm-json-editor');
    const badge = $('qm-json-status');
    if (!ed || !badge) return;
    try {
      const parsed = JSON.parse(ed.value || '[]');
      if (!Array.isArray(parsed)) throw new Error('必须为 JSON 数组');
      badge.className = 'inline-flex items-center px-gutter-sm py-0.5 rounded-xs bg-success-container text-on-success-container font-label text-label-sm';
      badge.textContent = `JSON 有效 · ${parsed.length} 项`;
    } catch (err) {
      badge.className = 'inline-flex items-center px-gutter-sm py-0.5 rounded-xs bg-light-error-container text-light-on-error-container font-label text-label-sm';
      badge.textContent = `格式错误: ${err?.message || '无效 JSON'}`;
    }
  }

  function syncQmEditorVisibility() {
    const sel = $('qm-mode-select');
    const wrap = $('qm-custom-wrap');
    if (!sel || !wrap) return;
    wrap.classList.toggle('hidden', sel.value !== 'custom');
    if (sel.value === 'custom') updateQmJsonBadge();
  }

  function buildDeviceForm(mode, openQuickModes = false) {
    const d = mode === 'edit' ? currentDevice() : null;
    const hasCustom = d && Array.isArray(d.quick_modes);
    const qmMode = !hasCustom ? 'auto' : (d.quick_modes.length === 0 ? 'disabled' : 'custom');
    const initialQmJson = hasCustom && d.quick_modes.length
      ? JSON.stringify(d.quick_modes, null, 2)
      : (Array.isArray(d?.resolved_quick_modes) && d.resolved_quick_modes.length
        ? JSON.stringify(d.resolved_quick_modes, null, 2)
        : '[]');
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
      <label class="font-label text-label-sm text-light-on-surface-variant">图片存储上限（MB，留空使用全局默认 ${escapeHtml(String(state.health?.default_device_storage_mb ?? 100))} MB）
        <input name="storage_limit_mb" type="number" min="1" max="102400" value="${escapeHtml(d?.storage_limit_mb != null ? String(d.storage_limit_mb) : '')}" placeholder="默认 ${escapeHtml(String(state.health?.default_device_storage_mb ?? 100))} MB（超限时自动删除最旧抓拍）" class="mt-1 w-full rounded-xs border border-light-outline-variant bg-light-surface py-2 px-2 text-body-sm">
        ${d ? `<span class="block mt-1 font-body text-body-sm text-light-on-surface-variant">当前已占用 ${formatBytes(d.storage_used_bytes || 0)}（${d.storage_image_count || 0} 张照片）</span>` : ''}
      </label>
      <label class="font-label text-label-sm text-light-on-surface-variant">备注
        <textarea name="notes" rows="2" class="mt-1 w-full rounded-xs border border-light-outline-variant bg-light-surface py-2 px-2 text-body-sm">${escapeHtml(d?.notes || '')}</textarea>
      </label>
      <details id="qm-config-details" ${openQuickModes || qmMode !== 'auto' ? 'open' : ''} class="p-gutter-sm rounded-xs bg-light-surface-container-low border border-light-outline-variant">
        <summary class="cursor-pointer font-label text-label-md text-light-on-surface select-none">快捷模式切换配置（多设备适配）</summary>
        <div class="mt-gutter-sm flex flex-col gap-gutter-sm">
          <p class="font-body text-body-sm text-light-on-surface-variant">不同设备切换全速/低功耗的指令名、配置字段和取值可能不同。支持自动匹配（优先设备上报的 caps.quick_modes，其次内置型号模板），也可按设备自定义 JSON。</p>
          <label class="font-label text-label-sm text-light-on-surface-variant">来源策略
            <select id="qm-mode-select" name="qm_mode" class="mt-1 w-full rounded-xs border border-light-outline-variant bg-light-surface py-1.5 px-2 text-body-sm">
              <option value="auto"${qmMode === 'auto' ? ' selected' : ''}>自动匹配（设备能力自声明 → 内置型号模板）</option>
              <option value="custom"${qmMode === 'custom' ? ' selected' : ''}>自定义 JSON（按该设备实际字段/值配置）</option>
              <option value="disabled"${qmMode === 'disabled' ? ' selected' : ''}>禁用该设备的快捷模式按钮</option>
            </select>
          </label>
          <div id="qm-custom-wrap" class="${qmMode === 'custom' ? '' : 'hidden'} flex flex-col gap-gutter-xs">
            <div class="flex flex-wrap items-center justify-between gap-gutter-xs">
              <div class="flex flex-wrap items-center gap-gutter-xs">
                <button type="button" data-qm-template="ne301" class="px-2 py-0.5 rounded-xs border border-light-outline-variant bg-light-surface text-label-sm text-light-on-surface hover:border-light-primary">填入 NE301 模板</button>
                <button type="button" data-qm-template="generic_config" class="px-2 py-0.5 rounded-xs border border-light-outline-variant bg-light-surface text-label-sm text-light-on-surface hover:border-light-primary">通用 config_set</button>
                <button type="button" data-qm-template="custom_cmd" class="px-2 py-0.5 rounded-xs border border-light-outline-variant bg-light-surface text-label-sm text-light-on-surface hover:border-light-primary">独立 cmd 模板</button>
              </div>
              <span id="qm-json-status" class="inline-flex items-center px-gutter-sm py-0.5 rounded-xs bg-light-surface-container text-light-on-surface-variant font-label text-label-sm">—</span>
            </div>
            <textarea id="qm-json-editor" name="qm_json" rows="8" spellcheck="false" class="w-full font-mono text-mono-sm rounded-xs border border-light-outline-variant bg-light-surface p-2 text-light-on-surface">${escapeHtml(initialQmJson)}</textarea>
            <p class="font-body text-body-sm text-light-on-surface-variant">每项支持字段：label（按钮名）、cmd（如 config_set 或自定义指令）、params（载荷对象）、target_connectivity（always_online / sleep_wakeup，用于标识当前态）、confirm（确认提示）。</p>
          </div>
        </div>
      </details>`;
  }

  async function openDeviceModal(mode, opts = {}) {
    state.deviceModalMode = mode;
    await loadQuickModeTemplates();
    const title = $('modal-device-title');
    const form = $('modal-device-form');
    const footer = $('modal-device-footer');
    if (title) title.textContent = mode === 'add' ? '添加设备' : '编辑设备';
    if (form) form.innerHTML = buildDeviceForm(mode, Boolean(opts.focusQuickModes));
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
    syncQmEditorVisibility();
    showModal('modal-device');
    if (opts.focusQuickModes) {
      $('qm-config-details')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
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
    const rawStorageLimit = String(fd.get('storage_limit_mb') || '').trim();
    if (rawStorageLimit !== '') {
      const slNum = Number(rawStorageLimit);
      if (!Number.isFinite(slNum) || slNum < 1 || slNum > 102400) {
        notify('图片存储上限需为 1–102400 MB 之间的整数', { variant: 'error' });
        return;
      }
      payload.storage_limit_mb = Math.round(slNum);
    } else if (state.deviceModalMode === 'edit') {
      payload.storage_limit_mb = null;
    }
    const qmMode = String(fd.get('qm_mode') || 'auto');
    if (qmMode === 'auto') {
      if (state.deviceModalMode === 'edit') payload.quick_modes = null;
    } else if (qmMode === 'disabled') {
      payload.quick_modes = [];
    } else if (qmMode === 'custom') {
      try {
        const parsed = JSON.parse(String(fd.get('qm_json') || '[]'));
        if (!Array.isArray(parsed)) throw new Error('快捷模式配置必须为 JSON 数组');
        payload.quick_modes = parsed;
      } catch (err) {
        notify(`快捷模式 JSON 无效：${err.message}`, { variant: 'error' });
        return;
      }
    }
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
          await refreshDevices(false, false);
          await selectDevice(row.id);
        } else {
          const row = await api(`/api/devices/${state.selected}`, { method: 'PATCH', body: payload });
          notify('设备信息已保存', { variant: 'success' });
          hideModal('modal-device');
          state.selected = row.id;
          await refreshDevices(true);
        }
      } catch (e) {
        notify(e.message, { variant: 'error' });
      }
    }, { button: submitBtn });
  }

  async function deleteDevice(btn) {
    if (!state.selected) return;
    const targetId = state.selected;
    let d = currentDevice();
    try {
      const fresh = await api(`/api/devices/${targetId}`);
      if (fresh && fresh.id) {
        d = fresh;
        const idx = state.devices.findIndex((x) => x.id === fresh.id);
        if (idx >= 0) state.devices[idx] = fresh;
      }
    } catch { /* fallback to cached device stats */ }
    const isLastDevice = state.devices.length <= 1;
    const imgCount = Number(d?.storage_image_count || 0);
    const imgBytes = Number(d?.storage_used_bytes || 0);
    const ownedFwCount = Number(d?.owned_firmware_count || 0);
    const ownedFwBytes = Number(d?.owned_firmware_bytes || 0);
    const sharedFwCount = Number(d?.shared_firmware_count || 0);
    const sharedFwBytes = Number(d?.shared_firmware_bytes || 0);
    const willDelFwCount = ownedFwCount + (isLastDevice ? sharedFwCount : 0);
    const willDelFwBytes = ownedFwBytes + (isLastDevice ? sharedFwBytes : 0);

    const step1 = await confirmDialog({
      title: '删除设备与存档（第 1 步 / 共 2 步）',
      message: `删除设备「${d?.name || targetId}」时，将同步清理该设备的照片存档、关联固件包以及全部历史指令与事件记录。请核对将被删除的数据：`,
      variant: 'warning',
      icon: 'warning',
      badges: [
        `照片存档: ${imgCount} 张（${formatBytes(imgBytes)}）`,
        `将被清理固件包: ${willDelFwCount} 个（${formatBytes(willDelFwBytes)}）`,
        '指令历史与事件日志',
      ],
      confirmText: '继续删除（1/2）',
    });
    if (!step1) return;

    const step2 = await confirmDialog({
      title: '最终确认 · 永久删除（第 2 步 / 共 2 步）',
      message: `再次提醒：确认永久删除设备「${d?.name || targetId}」及其 ${imgCount} 张照片存档和 ${willDelFwCount} 个固件包？\n\n此操作不可恢复！如需保留照片，请先点击取消并在「图库与 AI」中「打包下载」备份。`,
      variant: 'danger',
      icon: 'delete_forever',
      confirmText: '彻底删除',
    });
    if (!step2) return;

    await runAction('device-delete', async () => {
      try {
        const res = await api(
          `/api/devices/${targetId}?delete_firmware=true&include_shared_firmware=${isLastDevice ? 'true' : 'false'}`,
          { method: 'DELETE' }
        );
        const skippedNote = res.skipped_firmware
          ? `；已保留 ${res.skipped_firmware} 个其他设备正在 OTA 使用的固件包`
          : '';
        notify(
          `设备已删除（已清理 ${res.deleted_images || 0} 张照片、${res.deleted_firmware || 0} 个固件包${skippedNote}）`,
          { variant: 'success' }
        );
        hideModal('modal-device');
        state.selected = null;
        resetSelectedDeviceState();
        await Promise.all([refreshDevices(false, true), loadFirmware()]);
      } catch (e) {
        notify(e.message, { variant: 'error' });
      }
    }, { button: btn });
  }

  function openExportModal() {
    const d = currentDevice();
    if (!d) return;
    const body = $('modal-export-body');
    if (!body) return;
    const hasFilter = state.galleryFilter !== 'all' || Boolean(state.galleryRange);
    const filteredCount = state.galleryTotal;
    const allCount = state.imageCount || state.galleryTotal;
    const selectFiltered = hasFilter && filteredCount > 0;
    body.innerHTML = `
      <p class="font-body text-body-sm text-light-on-surface-variant">将设备「<strong class="text-light-on-surface">${escapeHtml(d.name)}</strong>」的抓拍图片与元数据清单（manifest.json）打包为 ZIP 下载到本地。</p>
      <div class="flex flex-col gap-gutter-xs">
        <span class="font-label text-label-sm text-light-on-surface-variant">导出范围</span>
        <label class="flex items-center gap-gutter-xs p-gutter-sm rounded-xs border border-light-outline-variant bg-light-surface-container-low cursor-pointer font-body text-body-sm">
          <input type="radio" name="export-scope" value="filtered" ${selectFiltered ? 'checked' : ''} ${filteredCount === 0 ? 'disabled' : ''}>
          <span>当前筛选结果（共 ${filteredCount} 张${hasFilter ? '' : '，当前未筛选'}）</span>
        </label>
        <label class="flex items-center gap-gutter-xs p-gutter-sm rounded-xs border border-light-outline-variant bg-light-surface-container-low cursor-pointer font-body text-body-sm">
          <input type="radio" name="export-scope" value="all" ${!selectFiltered ? 'checked' : ''}>
          <span>该设备全部存档图片（共 ${allCount} 张 · ${formatBytes(d.storage_used_bytes || 0)}）</span>
        </label>
      </div>
      <label class="inline-flex items-center gap-gutter-xs font-body text-body-sm text-light-on-surface cursor-pointer">
        <input type="checkbox" id="export-include-annotated" checked class="rounded-xs border-light-outline-variant text-light-primary">
        同时包含 AI 检测框标注图（annotated/ 目录）
      </label>`;
    showModal('modal-export');
  }

  async function triggerImagesExport(btn) {
    if (!state.selected) return;
    const scope = document.querySelector('input[name="export-scope"]:checked')?.value || 'all';
    const includeAnn = Boolean($('export-include-annotated')?.checked);
    const qs = new URLSearchParams();
    qs.set('include_annotated', includeAnn ? 'true' : 'false');
    if (scope === 'filtered') {
      if (state.galleryFilter === 'ai') qs.set('has_ai', 'true');
      else if (state.galleryFilter && state.galleryFilter !== 'all') qs.set('trigger_type', state.galleryFilter);
      const since = rangePresetToSince(state.galleryRange);
      if (since) qs.set('since', String(since));
    }
    const url = `/api/devices/${state.selected}/images/export?${qs.toString()}`;
    await runAction('images-export', async () => {
      hideModal('modal-export');
      notify('正在服务端打包 ZIP 压缩包，请稍候…', { variant: 'info', durationMs: 0 });
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 180000);
      try {
        const res = await fetch(url, { signal: ctrl.signal });
        if (!res.ok) {
          let errMsg = `导出失败（HTTP ${res.status}）`;
          try {
            const ct = res.headers.get('content-type') || '';
            if (ct.includes('application/json')) {
              const j = await res.json();
              if (j?.detail || j?.message) errMsg = String(j.detail || j.message);
            } else {
              const txt = (await res.text()).trim();
              if (txt) errMsg = txt.slice(0, 200);
            }
          } catch { /* ignore */ }
          notify(errMsg, { variant: 'error' });
          return;
        }
        const blob = await res.blob();
        const disp = res.headers.get('content-disposition') || '';
        const match = disp.match(/filename="([^"]+)"/i) || disp.match(/filename=([^;\s]+)/i);
        const filename = (match && match[1]) ? match[1] : `images_${Date.now()}.zip`;
        const objUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = objUrl;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(objUrl), 15000);
        notify(`已打包下载 ${filename}（${formatBytes(blob.size)}）`, { variant: 'success' });
      } catch (e) {
        const msg = e?.name === 'AbortError' ? '导出 ZIP 超时，请缩小时间范围或稍后重试' : (e?.message || '导出失败');
        notify(msg, { variant: 'error' });
      } finally {
        clearTimeout(timer);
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
        <label class="font-label text-label-sm text-light-on-surface-variant">单设备默认图片存储上限（MB，超限自动清理最旧照片）
          <input id="settings-default-storage-mb" type="number" min="1" max="102400" value="${escapeHtml(String(s.default_device_storage_mb ?? 100))}" class="mt-1 w-full rounded-xs border border-light-outline-variant py-2 px-2">
        </label>
        <p class="font-body text-body-sm text-light-on-surface-variant -mt-gutter-xs">默认 100 MB；单台设备可在「编辑设备」中单独覆盖存储配额。调小后将立即清理超出配额的最旧照片。</p>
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
    const defaultStorageMb = Number($('settings-default-storage-mb')?.value || 100);
    const presenceMode = $('settings-presence-mode')?.value || 'auto';
    const emqxSys = Boolean($('settings-emqx-sys')?.checked);
    await runAction('settings-save', async () => {
      try {
        await api('/api/settings', {
          method: 'PUT',
          body: {
            offline_timeout_min: offline,
            default_device_storage_mb: defaultStorageMb,
            presence_mode: presenceMode,
            emqx_sys_enable: emqxSys,
          },
        });
        notify('系统设置已保存', { variant: 'success' });
        hideModal('modal-settings');
        await refreshHealth();
        await refreshDevices(true);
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
    if (state.selected) fd.append('device_id', state.selected);
    await runAction('fw-upload', async () => {
      try {
        await api('/api/firmware', { method: 'POST', body: fd });
        notify('固件上传成功，可在下方列表一键 OTA', { variant: 'success' });
        await Promise.all([loadFirmware(), refreshDevices(true)]);
        if (state.tab === 'ota') renderOtaPanel();
      } catch (e) {
        notify(e.message, { variant: 'error' });
      }
    }, { button: btn });
  }

  async function probeOtaUrl(btn) {
    const url = ($('ota-url-input')?.value || state.otaUrl || '').trim();
    if (!url) {
      notify('请先输入固件下载链接', { variant: 'error' });
      return;
    }
    state.otaUrl = url;
    await runAction('ota-probe', async () => {
      try {
        const res = await api('/api/ota/probe-url', { method: 'POST', body: { url } });
        state.otaUrlProbe = res;
        if (res.detected_firmware_type) {
          state.otaUrlType = res.detected_firmware_type;
          const sel = $('ota-url-type');
          if (sel) sel.value = res.detected_firmware_type;
        }
        if (res.detected_version) {
          state.otaUrlVersion = res.detected_version;
          const ver = $('ota-url-version');
          if (ver) ver.value = res.detected_version;
        }
        const region = $('ota-url-probe-region');
        if (region) region.innerHTML = renderOtaUrlProbeResult();
        if (res.ok) {
          notify('链接探测通过：可免登录下载且 OTAU 包头有效', { variant: 'success' });
        } else if (res.reachable) {
          notify('链接可访问，但未检测到有效 OTAU 包头，请核对下载地址', { variant: 'warning' });
        } else {
          notify(`链接探测失败：${res.error || '不可达'}`, { variant: 'error' });
        }
      } catch (e) {
        notify(e.message, { variant: 'error' });
      }
    }, { button: btn });
  }

  async function otaSendByUrl(btn) {
    if (!state.selected) {
      notify('请先在左侧选择设备', { variant: 'error' });
      return;
    }
    const url = ($('ota-url-input')?.value || state.otaUrl || '').trim();
    if (!url || (!url.startsWith('http://') && !url.startsWith('https://'))) {
      notify('请输入以 http:// 或 https:// 开头的完整固件下载链接', { variant: 'error' });
      return;
    }
    const fwType = ($('ota-url-type')?.value || state.otaUrlType || 'app').trim();
    const version = ($('ota-url-version')?.value || state.otaUrlVersion || '').trim();
    state.otaUrl = url;
    state.otaUrlType = fwType;
    state.otaUrlVersion = version;

    const d = currentDevice();
    const mode = readDispatchFromPanel('dispatch-override-ota-select');
    const probeWarn = state.otaUrlProbe && !state.otaUrlProbe.ok
      ? '\n\n注意：最近一次链接探测未检测到有效 OTAU 包头，请确认该链接确实指向固件包！'
      : '';
    const ok = await confirmDialog({
      title: '按链接下发固件 OTA',
      message: `确认向设备「${d?.name || state.selected}」直接下发远程链接进行 OTA 升级？设备将直接访问该链接下载并在校验通过后重启。${probeWarn}`,
      variant: 'primary',
      icon: 'system_update_alt',
      badges: [
        `类型: ${fwType}`,
        version ? `版本: ${version}` : null,
        `策略: ${dispatchLabel(mode || d?.dispatch_mode || 'auto')}`,
      ],
      code: url,
      confirmText: '开始 OTA',
    });
    if (!ok) return;

    const body = { url, firmware_type: fwType };
    if (version) body.version = version;
    applyDispatchToBody(body, mode);

    await runAction('ota-url-send', async () => {
      try {
        const r = await withRetainOverwriteConfirm(body, (b) =>
          api(`/api/devices/${state.selected}/ota`, { method: 'POST', body: b }));
        if (!r) {
          await Promise.all([loadCommands(), loadLatestOtaCmd()]);
          if (state.tab === 'ota') updateOtaBannerInPlace();
          else renderWorkspace();
          return;
        }
        notify('链接 OTA 指令已发送。无需重复点击；进度见上方进度条与指令历史', {
          variant: 'success',
          durationMs: 8000,
        });
        await Promise.all([loadCommands(), loadLatestOtaCmd()]);
        if (state.tab === 'ota') updateOtaBannerInPlace();
        else renderWorkspace();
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
    const d = currentDevice();
    const fw = state.firmware.find((x) => x.id === fwId);
    const mode = readDispatchFromPanel('dispatch-override-ota-select');
    const ok = await confirmDialog({
      title: '下发固件 OTA',
      message: `确认向设备「${d?.name || state.selected}」下发固件升级？升级完成后设备将自动重启。`,
      variant: 'primary',
      icon: 'system_update_alt',
      badges: [
        `类型: ${fwType}`,
        fw?.version ? `版本: ${fw.version}` : null,
        fw?.size_bytes ? `大小: ${(fw.size_bytes / 1024 / 1024).toFixed(2)} MB` : null,
        `策略: ${dispatchLabel(mode || d?.dispatch_mode || 'auto')}`,
      ],
      confirmText: '开始 OTA',
    });
    if (!ok) return;
    const body = { firmware_id: fwId, firmware_type: fwType };
    applyDispatchToBody(body, mode);
    await runAction(`ota:${fwId}`, async () => {
      try {
        const r = await withRetainOverwriteConfirm(body, (b) =>
          api(`/api/devices/${state.selected}/ota`, { method: 'POST', body: b }));
        if (!r) {
          await Promise.all([loadCommands(), loadLatestOtaCmd()]);
          if (state.tab === 'ota') updateOtaBannerInPlace();
          else renderWorkspace();
          return;
        }
        notify('OTA 指令已发送。无需重复点击；进度见上方进度条与指令历史', {
          variant: 'success',
          durationMs: 8000,
        });
        await Promise.all([loadCommands(), loadLatestOtaCmd()]);
        if (state.tab === 'ota') updateOtaBannerInPlace();
        else renderWorkspace();
      } catch (e) {
        notify(e.message, { variant: 'error' });
      }
    }, { button: btn });
  }

  async function deleteFirmware(fwId, btn) {
    const fw = state.firmware.find((x) => x.id === fwId);
    const ok = await confirmDialog({
      title: '删除固件包',
      message: `确认从云端固件库删除「${fw?.filename || fwId}」？删除后无法恢复。`,
      variant: 'danger',
      icon: 'delete_forever',
      confirmText: '确认删除',
    });
    if (!ok) return;
    await runAction(`fw-del:${fwId}`, async () => {
      try {
        await api(`/api/firmware/${fwId}`, { method: 'DELETE' });
        notify('固件包已删除', { variant: 'success' });
        await Promise.all([loadFirmware(), refreshDevices(true)]);
        updateFirmwareListInPlace();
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
      const inferMsVal = ai.inference_time_ms != null && ai.inference_time_ms !== ''
        ? ` · ${escapeHtml(String(ai.inference_time_ms))} ms`
        : '';
      aiHtml = `
        <section class="p-gutter-sm rounded-xs bg-light-surface-container-low border border-light-outline-variant flex flex-col gap-gutter-sm">
          <div class="flex flex-wrap items-center justify-between gap-gutter-sm">
            <h3 class="font-label text-label-md text-light-on-surface">AI 推理详情</h3>
            <span class="font-mono text-mono-sm text-light-on-surface-variant">${escapeHtml(ai.model_name || 'AI Model')}${ai.model_version ? ` v${escapeHtml(ai.model_version)}` : ''}${inferMsVal}</span>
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
      dl.download = `${img.image_id || img.id}.${useAnn ? 'jpg' : (img.format === 'png' ? 'png' : 'jpg')}`;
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
    if (state.tab === 'gallery') return state.images;
    const list = state.images.slice();
    if (state.latestImage && !list.some((x) => x.id === state.latestImage.id)) {
      list.unshift(state.latestImage);
    }
    return list;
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

  async function openImageModal(id, prefetchedImg = null) {
    const seq = ++_modalImgSeq;
    const targetDevice = state.selected;
    const list = modalImageList();
    let img = prefetchedImg
      || list.find((x) => x.id === id)
      || (state.latestImage && state.latestImage.id === id ? state.latestImage : null)
      || state.images.find((x) => x.id === id)
      || (state.currentImage && state.currentImage.id === id ? state.currentImage : null);
    if (!img) {
      try { img = await api(`/api/images/${id}`); } catch { img = null; }
      if (seq !== _modalImgSeq || state.selected !== targetDevice) return;
    }
    const idx = list.findIndex((x) => x.id === id);
    state.currentImageId = id;
    state.currentImage = img || null;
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
    const targetImgId = state.currentImageId;
    await runAction('img-redraw', async () => {
      try {
        await api(`/api/images/${targetImgId}/redraw`, { method: 'POST' });
        notify('AI 检测框已重新绘制', { variant: 'success' });
        let freshImg = null;
        try { freshImg = await api(`/api/images/${targetImgId}`); } catch { /* ignore */ }
        if (state.tab === 'gallery') {
          await loadImages();
          renderGalleryPanel();
        } else {
          await loadLatestImage();
          if (state.tab === 'overview') updateLatestImageInPlace();
        }
        await openImageModal(targetImgId, freshImg);
      } catch (e) {
        notify(e.message, { variant: 'error' });
      }
    }, { button: btn });
  }

  function pushEvent(evt) {
    if (evt.kind === 'http_ota' && window.__httpOtaCenter?.isOpen?.()) {
      window.__httpOtaCenter.onSseEvent?.(evt);
    }
    const forSelected = Boolean(state.selected && evt.device_id === state.selected);
    const isGlobalEvt = !evt.device_id;
    const refreshKinds = ['presence', 'status', 'image', 'storage', 'cmd_report', 'cmd_sent', 'cmd_queued', 'cmd_cancelled', 'retain_cleared', 'device', 'settings', 'firmware'];
    if (refreshKinds.includes(evt.kind)) {
      if (['presence', 'status', 'image', 'storage', 'cmd_report', 'device', 'firmware', 'settings'].includes(evt.kind)) {
        refreshDevices(true);
      }
      if (evt.kind === 'firmware') {
        loadFirmware().then(() => {
          if (state.tab === 'ota') updateFirmwareListInPlace();
        }).catch(() => {});
      }
      if (evt.kind === 'image' && forSelected) {
        const p = state.tab === 'gallery'
          ? Promise.all([loadLatestImage(), state.galleryPage === 1 ? loadImages() : Promise.resolve()])
          : loadLatestImage();
        p.then(() => {
          if (state.tab === 'gallery') {
            renderWorkspace();
          } else if (state.tab === 'overview') {
            updateLatestImageInPlace();
            renderWorkspaceHeader();
          } else {
            renderWorkspaceHeader();
          }
        }).catch(() => {});
      }
      if (evt.kind === 'storage' && forSelected) {
        const p = state.tab === 'gallery'
          ? Promise.all([loadLatestImage(), loadImages()])
          : loadLatestImage();
        p.then(() => {
          if (state.tab === 'gallery') {
            renderWorkspace();
          } else if (state.tab === 'overview') {
            updateLatestImageInPlace();
            renderWorkspaceHeader();
          } else {
            renderWorkspaceHeader();
          }
        }).catch(() => {});
      }
      if (['cmd_sent', 'cmd_queued', 'cmd_cancelled', 'retain_cleared'].includes(evt.kind) && forSelected) {
        if (state.tab === 'overview' && state.cmdPage === 1) {
          loadCommands().then((ok) => ok && updateCommandsRegion()).catch(() => {});
        } else if (state.tab === 'ota') {
          loadLatestOtaCmd().then((ok) => ok && updateOtaBannerInPlace()).catch(() => {});
        }
      }
      if (evt.kind === 'cmd_report' && forSelected) {
        Promise.all([loadLatestOtaCmd(), state.cmdPage === 1 ? loadCommands() : Promise.resolve()]).then(() => {
          const p = evt.payload || {};
          if ((p.cmd === 'config_report' || p.cmd === 'config_get') && (p.config || p.data?.config) && state.tab === 'config') {
            syncConfigEditor();
          }
          if ((p.cmd === 'config_update' || p.cmd === 'config_set') && p.phase === 'done' && p.success !== false) {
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
          if (state.tab === 'overview') updateCommandsRegion();
          else if (state.tab === 'ota') updateOtaBannerInPlace();
        }).catch(() => {});
      }
    }

    if (state.tab === 'overview' && currentDevice() && state.eventPage === 1 && (forSelected || isGlobalEvt)) {
      loadEvents().then((ok) => ok && updateEventsRegion()).catch(() => {});
    }
  }

  function updateSseBadgeInPlace() {
    const dot = $('sse-status-dot');
    const txt = $('sse-status-text');
    const live = state.sseStatus === 'live';
    if (dot) dot.className = `w-2 h-2 rounded-full ${live ? 'bg-success' : 'bg-warning'}`;
    if (txt) txt.textContent = live ? 'SSE 订阅中' : 'SSE 重连中…';
  }

  let _redirectingToLogin = false;

  function redirectToLogin() {
    if (_redirectingToLogin) return;
    _redirectingToLogin = true;
    const next = encodeURIComponent(window.location.pathname + window.location.search);
    window.location.replace(`/login?next=${next}`);
  }

  async function loadAuthState() {
    try {
      const res = await fetch('/api/auth/me', { cache: 'no-store' });
      const data = await res.json().catch(() => ({}));
      state.authEnabled = !!data.auth_enabled;
      state.authUser = data.username || null;
      if (state.authEnabled && !data.authenticated) {
        redirectToLogin();
        return false;
      }
      const grp = $('header-auth-group');
      const usr = $('header-auth-user');
      if (grp) grp.classList.toggle('hidden', !state.authEnabled);
      if (usr && state.authUser) {
        usr.textContent = state.authUser;
      }
      return true;
    } catch {
      return true;
    }
  }

  async function performLogout() {
    const ok = await confirmDialog({
      title: '退出管理控制台',
      message: '确认退出当前管理员会话？退出后需要重新输入账号密码登录。',
      confirmText: '退出登录',
      cancelText: '取消',
      variant: 'warning',
      icon: 'logout',
    });
    if (!ok) return;
    try {
      await fetch('/api/auth/logout', { method: 'POST' });
    } catch { /* ignore */ }
    _redirectingToLogin = true;
    window.location.replace('/login');
  }

  let _sseEverOpened = false;

  function connectSSE() {
    if (_redirectingToLogin) return;
    const es = new EventSource('/api/events/stream');
    es.onopen = () => {
      const wasReconnect = _sseEverOpened && state.sseStatus !== 'live';
      _sseEverOpened = true;
      state.sseStatus = 'live';
      updateSseBadgeInPlace();
      if (wasReconnect) {
        refreshHealth();
        refreshDevices(true);
        if (state.selected) {
          if (state.tab === 'overview') {
            Promise.all([loadCommands(), loadLatestImage(), loadEvents()]).then(() => {
              updateCommandsRegion();
              updateLatestImageInPlace();
              updateEventsRegion();
              renderWorkspaceHeader();
            }).catch(() => {});
          } else if (state.tab === 'gallery') {
            loadImages().then((ok) => {
              if (ok) {
                renderGalleryPanel();
                renderWorkspaceHeader();
              }
            }).catch(() => {});
          } else if (state.tab === 'ota') {
            Promise.all([loadFirmware(), loadLatestOtaCmd(), loadCommands()]).then(() => {
              updateOtaBannerInPlace();
              updateFirmwareListInPlace();
            }).catch(() => {});
          } else if (state.tab === 'config') {
            loadCommands().catch(() => {});
          }
        }
      }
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
      if (_redirectingToLogin) return;
      loadAuthState().then((authed) => {
        if (authed && !_redirectingToLogin) {
          setTimeout(connectSSE, 3000);
        }
      });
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
    $('btn-logout')?.addEventListener('click', () => performLogout());

    $('modal-device-form')?.addEventListener('submit', submitDeviceForm);

    $('modal-image-redraw')?.addEventListener('click', (ev) => {
      redrawImage(ev.currentTarget);
    });
    $('modal-image-prev')?.addEventListener('click', () => stepImageModal(-1));
    $('modal-image-next')?.addEventListener('click', () => stepImageModal(1));
    $('modal-image-btn-ai')?.addEventListener('click', () => {
      state.modalAnnotated = true;
      const img = (state.currentImage && state.currentImage.id === state.currentImageId)
        ? state.currentImage
        : modalImageList().find((x) => x.id === state.currentImageId);
      updateImageModalPreview(img);
    });
    $('modal-image-btn-raw')?.addEventListener('click', () => {
      state.modalAnnotated = false;
      const img = (state.currentImage && state.currentImage.id === state.currentImageId)
        ? state.currentImage
        : modalImageList().find((x) => x.id === state.currentImageId);
      updateImageModalPreview(img);
    });

    $('modal-confirm-ok')?.addEventListener('click', () => resolveConfirmDialog(true));
    $('modal-confirm-cancel')?.addEventListener('click', () => resolveConfirmDialog(false));
    $('modal-confirm-close')?.addEventListener('click', () => resolveConfirmDialog(false));
    $('modal-confirm')?.addEventListener('click', (ev) => {
      if (ev.target === $('modal-confirm')) resolveConfirmDialog(false);
    });

    // Click modal backdrop to close
    ['modal-image', 'modal-device', 'modal-settings', 'modal-export'].forEach((mid) => {
      $(mid)?.addEventListener('click', (ev) => {
        if (ev.target === $(mid)) hideModal(mid);
      });
    });

    // Global keyboard shortcuts: Esc closes modal; Left/Right browses gallery modal
    document.addEventListener('keydown', (ev) => {
      if (!$('modal-confirm')?.classList.contains('hidden')) {
        if (ev.key === 'Escape') { ev.preventDefault(); resolveConfirmDialog(false); }
        return;
      }
      const imgModalOpen = !$('modal-image')?.classList.contains('hidden');
      if (ev.key === 'Escape') {
        if (imgModalOpen) { hideModal('modal-image'); return; }
        if (!$('modal-export')?.classList.contains('hidden')) { hideModal('modal-export'); return; }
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

      if (ev.target.closest('#toggle-protocol-btn')) {
        state.protocolOpen = !state.protocolOpen;
        renderWorkspaceHeader();
        return;
      }
      if (ev.target.closest('#btn-edit-device')) {
        openDeviceModal('edit');
        return;
      }

      const qmBtn = ev.target.closest('.quick-mode-trigger');
      if (qmBtn && !qmBtn.disabled) {
        const sel = $('dispatch-override');
        if (sel) state.sessionDispatch = sel.value;
        executeQuickMode(qmBtn.getAttribute('data-quick-mode-id'), qmBtn);
        return;
      }

      const editQmBtn = ev.target.closest('[data-action="edit-quick-modes"]');
      if (editQmBtn) {
        openDeviceModal('edit', { focusQuickModes: true });
        return;
      }

      const editStorageBtn = ev.target.closest('[data-action="edit-storage-limit"]');
      if (editStorageBtn) {
        openDeviceModal('edit');
        return;
      }

      const dismissOtaBtn = ev.target.closest('#btn-ota-banner-dismiss');
      if (dismissOtaBtn) {
        const banner = $('ota-phase-banner');
        const cid = banner?.getAttribute('data-ota-cmd-id');
        dismissOtaBanner(cid);
        updateOtaBannerInPlace();
        return;
      }

      if (ev.target.closest('#btn-gallery-export')) {
        openExportModal();
        return;
      }
      const exportStartBtn = ev.target.closest('#btn-export-start');
      if (exportStartBtn) {
        triggerImagesExport(exportStartBtn);
        return;
      }

      const tplBtn = ev.target.closest('[data-qm-template]');
      if (tplBtn) {
        const key = tplBtn.getAttribute('data-qm-template');
        const tpl = state.quickModeTemplates && state.quickModeTemplates[key];
        const ed = $('qm-json-editor');
        if (tpl && ed) {
          ed.value = JSON.stringify(tpl.modes || [], null, 2);
          updateQmJsonBadge();
          notify(`已填入「${tpl.name}」，可按设备实际协议继续修改后保存`, { variant: 'info', durationMs: 3500 });
        }
        return;
      }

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
        updateCommandsRegion();
        return;
      }

      if (ev.target.closest('#btn-cmd-filter-reset')) {
        state.cmdFilterCmd = '';
        state.cmdFilterStatus = '';
        state.cmdFilterDispatch = '';
        state.cmdFilterRange = '';
        state.cmdFilterQuery = '';
        if ($('cmd-filter-cmd')) $('cmd-filter-cmd').value = '';
        if ($('cmd-filter-status')) $('cmd-filter-status').value = '';
        if ($('cmd-filter-dispatch')) $('cmd-filter-dispatch').value = '';
        if ($('cmd-filter-range')) $('cmd-filter-range').value = '';
        if ($('cmd-filter-q')) $('cmd-filter-q').value = '';
        loadCommands(1).then((ok) => ok && updateCommandsRegion()).catch((e) => notify(e.message, { variant: 'error' }));
        return;
      }
      if (ev.target.closest('#btn-cmd-prev') && state.cmdPage > 1) {
        loadCommands(state.cmdPage - 1).then((ok) => ok && updateCommandsRegion()).catch((e) => notify(e.message, { variant: 'error' }));
        return;
      }
      if (ev.target.closest('#btn-cmd-next')) {
        const maxPage = Math.max(1, Math.ceil(state.cmdTotal / state.cmdPageSize));
        if (state.cmdPage < maxPage) {
          loadCommands(state.cmdPage + 1).then((ok) => ok && updateCommandsRegion()).catch((e) => notify(e.message, { variant: 'error' }));
        }
        return;
      }

      if (ev.target.closest('#btn-event-prev') && state.eventPage > 1) {
        loadEvents(state.eventPage - 1).then((ok) => ok && updateEventsRegion()).catch((e) => notify(e.message, { variant: 'error' }));
        return;
      }
      if (ev.target.closest('#btn-event-next')) {
        const maxPage = Math.max(1, Math.ceil(state.eventTotal / state.eventPageSize));
        if (state.eventPage < maxPage) {
          loadEvents(state.eventPage + 1).then((ok) => ok && updateEventsRegion()).catch((e) => notify(e.message, { variant: 'error' }));
        }
        return;
      }

      const galleryFilterBtn = ev.target.closest('[data-gallery-filter]');
      if (galleryFilterBtn) {
        state.galleryFilter = galleryFilterBtn.getAttribute('data-gallery-filter') || 'all';
        loadImages(1).then((ok) => ok && renderGalleryPanel()).catch((e) => notify(e.message, { variant: 'error' }));
        return;
      }
      if (ev.target.closest('#btn-gallery-prev') && state.galleryPage > 1) {
        loadImages(state.galleryPage - 1).then((ok) => ok && renderGalleryPanel()).catch((e) => notify(e.message, { variant: 'error' }));
        return;
      }
      if (ev.target.closest('#btn-gallery-next')) {
        const maxPage = Math.max(1, Math.ceil(state.galleryTotal / state.galleryPageSize));
        if (state.galleryPage < maxPage) {
          loadImages(state.galleryPage + 1).then((ok) => ok && renderGalleryPanel()).catch((e) => notify(e.message, { variant: 'error' }));
        }
        return;
      }

      const cancelCmdBtn = ev.target.closest('[data-cancel-cmd]');
      if (cancelCmdBtn) cancelCmd(cancelCmdBtn.getAttribute('data-cancel-cmd'), cancelCmdBtn);

      const clearRetainBtn = ev.target.closest('[data-action="clear-retain"]');
      if (clearRetainBtn) clearRetain(clearRetainBtn);

      const rebootBtn = ev.target.closest('[data-action="device-reboot"]');
      if (rebootBtn) {
        const d = currentDevice();
        confirmDialog({
          title: '远程重启设备',
          message: `确认向设备「${d?.name || state.selected}」发送远程复位重启指令？重启期间连接会短暂中断。`,
          variant: 'danger',
          icon: 'restart_alt',
          confirmText: '确认重启',
        }).then((ok) => {
          if (ok) sendCommand('reboot', { delay_seconds: 1 }, rebootBtn);
        });
      }

      const cfgFetch = ev.target.closest('#btn-config-fetch');
      if (cfgFetch) fetchConfigRemote(cfgFetch);
      const cfgPush = ev.target.closest('#btn-config-push');
      if (cfgPush) pushConfigRemote(cfgPush);
      if (ev.target.closest('#btn-config-format')) {
        try {
          const ed = $('config-editor');
          ed.value = JSON.stringify(JSON.parse(ed.value), null, 2);
          updateConfigJsonStatus();
          notify('JSON 已格式化', { variant: 'info', durationMs: 2500 });
        } catch {
          notify('JSON 格式错误', { variant: 'error' });
        }
      }
      if (ev.target.closest('#btn-config-copy')) {
        copyText($('config-editor')?.value || '', '配置 JSON');
      }
      if (ev.target.closest('#btn-config-reload')) syncConfigEditor(true);

      if (ev.target.closest('#btn-preview-ai')) { state.previewAnnotated = true; updateLatestImageInPlace(); }
      if (ev.target.closest('#btn-preview-raw')) { state.previewAnnotated = false; updateLatestImageInPlace(); }

      const jump = ev.target.closest('[data-tab-jump]');
      if (jump) {
        state.tab = jump.getAttribute('data-tab-jump');
        loadTabData();
      }

      if (ev.target.id === 'gallery-annotated-toggle') {
        state.galleryAnnotated = ev.target.checked;
        renderGalleryPanel();
      }
      if (ev.target.closest('#btn-gallery-refresh')) loadTabData();

      const imgBtn = ev.target.closest('[data-image-id]');
      if (imgBtn) openImageModal(imgBtn.getAttribute('data-image-id'));

      const fwUpload = ev.target.closest('#btn-fw-upload');
      if (fwUpload) uploadFirmware(fwUpload);
      const otaProbeBtn = ev.target.closest('#btn-ota-url-probe');
      if (otaProbeBtn) probeOtaUrl(otaProbeBtn);
      const otaUrlSendBtn = ev.target.closest('#btn-ota-url-send');
      if (otaUrlSendBtn) otaSendByUrl(otaUrlSendBtn);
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
      } else if (ev.target.id === 'qm-json-editor') {
        updateQmJsonBadge();
      } else if (ev.target.id === 'cmd-filter-q') {
        state.cmdFilterQuery = ev.target.value;
        const resetBtn = $('btn-cmd-filter-reset');
        if (resetBtn) resetBtn.classList.toggle('hidden', !hasActiveCmdFilters());
        clearTimeout(cmdSearchTimer);
        cmdSearchTimer = setTimeout(() => {
          loadCommands(1).then((ok) => ok && updateCommandsRegion()).catch((e) => notify(e.message, { variant: 'error' }));
        }, 260);
      } else if (ev.target.id === 'ota-url-input') {
        state.otaUrl = ev.target.value;
        state.otaUrlProbe = null;
        const region = $('ota-url-probe-region');
        if (region) region.innerHTML = '';
        const guess = guessOtaMetaFromUrl(ev.target.value);
        if (guess.type) {
          state.otaUrlType = guess.type;
          const sel = $('ota-url-type');
          if (sel) sel.value = guess.type;
        }
        if (guess.version) {
          state.otaUrlVersion = guess.version;
          const ver = $('ota-url-version');
          if (ver) ver.value = guess.version;
        }
      } else if (ev.target.id === 'ota-url-version') {
        state.otaUrlVersion = ev.target.value;
      } else if (ev.target.id === 'event-filter-q') {
        state.eventFilterQuery = ev.target.value;
        clearTimeout(eventSearchTimer);
        eventSearchTimer = setTimeout(() => {
          loadEvents(1).then((ok) => ok && updateEventsRegion()).catch((e) => notify(e.message, { variant: 'error' }));
        }, 260);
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
      } else if (ev.target.id === 'ota-url-type') {
        state.otaUrlType = ev.target.value;
      } else if (ev.target.id === 'config-sections-select') {
        state.configSectionPreset = ev.target.value;
      } else if (ev.target.id === 'qm-mode-select') {
        syncQmEditorVisibility();
      } else if (ev.target.id === 'cmd-filter-cmd') {
        state.cmdFilterCmd = ev.target.value;
        loadCommands(1).then((ok) => ok && updateCommandsRegion()).catch((e) => notify(e.message, { variant: 'error' }));
      } else if (ev.target.id === 'cmd-filter-status') {
        state.cmdFilterStatus = ev.target.value;
        loadCommands(1).then((ok) => ok && updateCommandsRegion()).catch((e) => notify(e.message, { variant: 'error' }));
      } else if (ev.target.id === 'cmd-filter-dispatch') {
        state.cmdFilterDispatch = ev.target.value;
        loadCommands(1).then((ok) => ok && updateCommandsRegion()).catch((e) => notify(e.message, { variant: 'error' }));
      } else if (ev.target.id === 'cmd-filter-range') {
        state.cmdFilterRange = ev.target.value;
        loadCommands(1).then((ok) => ok && updateCommandsRegion()).catch((e) => notify(e.message, { variant: 'error' }));
      } else if (ev.target.id === 'cmd-page-size') {
        state.cmdPageSize = Number(ev.target.value) || 20;
        loadCommands(1).then((ok) => ok && updateCommandsRegion()).catch((e) => notify(e.message, { variant: 'error' }));
      } else if (ev.target.id === 'gallery-range') {
        state.galleryRange = ev.target.value;
        loadImages(1).then((ok) => ok && renderGalleryPanel()).catch((e) => notify(e.message, { variant: 'error' }));
      } else if (ev.target.id === 'gallery-page-size') {
        state.galleryPageSize = Number(ev.target.value) || 24;
        loadImages(1).then((ok) => ok && renderGalleryPanel()).catch((e) => notify(e.message, { variant: 'error' }));
      } else if (ev.target.id === 'event-filter-kind') {
        state.eventFilterKind = ev.target.value;
        loadEvents(1).then((ok) => ok && updateEventsRegion()).catch((e) => notify(e.message, { variant: 'error' }));
      }
    });
  }

  async function init() {
    bindEvents();
    const authed = await loadAuthState();
    if (!authed) return;
    await refreshHealth();
    await refreshDevices(false, false);
    if (state.selected) await loadTabData();
    connectSSE();
    setInterval(refreshHealth, 15000);
    // Keep relative timestamps fresh without interrupting filter search inputs.
    setInterval(() => {
      if (!state.devices.length) return;
      renderDeviceList();
      const activeId = document.activeElement?.id || '';
      if (state.tab === 'overview' && activeId !== 'cmd-filter-q' && activeId !== 'event-filter-q') {
        renderWorkspaceHeader();
      }
    }, 30000);
  }

  window.__cloudMgrWorkspace = {
    renderWorkspace,
    hasSelectedDevice: () => Boolean(currentDevice()),
    notify,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();