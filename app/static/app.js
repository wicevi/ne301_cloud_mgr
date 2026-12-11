(function () {
  'use strict';

  const DISPATCH_LABELS = {
    immediate: '立即发送',
    after_image: '等设备下次上报后再发',
    retain: 'Broker 保留消息',
  };

  const CMD_LABELS = {
    capture: '拍照抓拍',
    config_report: '拉取最新配置',
    config_update: '下发配置更新',
    ota_update: '固件 OTA',
    sleep: '休眠',
    task_completed: '任务完成',
  };

  const EVENT_LABELS = {
    hello: 'SSE 已连接',
    status: '设备状态',
    image: '图片归档',
    cmd_sent: '指令已发送',
    cmd_queued: '指令已入队',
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
    images: [],
    firmware: [],
    commands: [],
    events: [],
    imageCount: 0,
    galleryAnnotated: true,
    previewAnnotated: true,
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
    try {
      const meta = img.metadata_json
        ? (typeof img.metadata_json === 'string' ? JSON.parse(img.metadata_json) : img.metadata_json)
        : null;
      const t = Number(meta?.timestamp);
      if (t > 0) return t;
    } catch { /* ignore */ }
    return Number(img.created_at) || 0;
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

  /** full-power ≈ 全速（外电）；battery / 其它视为非全速，禁用「立即发送」。 */
  function isFullSpeedDevice(d) {
    const t = String(d?.power_supply_type || '').toLowerCase();
    return t === 'full-power' || t.includes('full');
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

  function statusBadgeClass(online) {
    return online
      ? 'bg-success-container text-on-success-container'
      : 'bg-light-error-container text-light-on-error-container';
  }

  function statusDotClass(online) {
    return online ? 'bg-success' : 'bg-light-error';
  }

  function statusText(online) {
    return online ? '在线' : '离线';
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
    const online = state.devices.filter((d) => d.online).length;
    const offline = all - online;
    const chips = [
      ['all', `全部 ${all}`],
      ['online', `在线 ${online}`],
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
      const hay = `${d.name} ${d.mac_suffix} ${d.mac_address || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    if (state.deviceFilter === 'online') return !!d.online;
    if (state.deviceFilter === 'offline') return !d.online;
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
      const pwr = d.power_supply_type
        ? `${d.power_supply_type}${d.battery_percent != null ? '' : ''}`
        : (d.battery_percent != null ? `电量 ${d.battery_percent}%` : '电量 —');
      const sub = d.battery_percent != null && d.power_supply_type
        ? `${d.power_supply_type} · ${d.battery_percent}% · ${fmtRelative(d.last_seen_at)}`
        : `${pwr} · ${fmtRelative(d.last_seen_at)}`;
      return `
        <div role="button" tabindex="0" class="device-item p-gutter-md rounded-sm bg-light-surface-container-lowest ${border} cursor-pointer transition-colors duration-state-change" data-device-id="${escapeHtml(d.id)}">
          <header class="flex items-center justify-between gap-gutter-sm mb-gutter-xs">
            <h3 class="font-body text-title-md text-light-on-surface truncate">${escapeHtml(d.name)}</h3>
            <span role="status" class="inline-flex items-center gap-gutter-xs px-gutter-sm py-0.5 rounded-xs ${statusBadgeClass(d.online)} shrink-0">
              <span class="w-1.5 h-1.5 rounded-full ${statusDotClass(d.online)}" aria-hidden="true"></span>
              <span class="font-label text-label-sm">${statusText(d.online)}</span>
            </span>
          </header>
          <div class="flex items-center justify-between text-light-on-surface-variant mb-gutter-xs">
            <span class="font-mono text-mono-sm tabular-nums">${escapeHtml(formatFullMac(d))}</span>
            <span class="font-mono text-mono-sm tabular-nums">${escapeHtml(d.software_version || '—')}</span>
          </div>
          <div class="flex items-center justify-between text-light-on-surface-variant">
            <span class="font-body text-body-sm tabular-nums">${escapeHtml(sub)}</span>
            <span class="font-label text-label-sm ${d.dispatch_mode === 'immediate' ? 'text-light-secondary' : 'text-light-on-surface-variant'}">${escapeHtml(dispatchLabel(d.dispatch_mode))}</span>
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

  function renderWorkspaceHeader() {
    const d = currentDevice();
    const header = $('workspace-device-header');
    if (!d || !header) return;

    const note = d.notes
      ? `${d.notes} · 默认策略：${dispatchLabel(d.dispatch_mode)}`
      : `默认策略：${dispatchLabel(d.dispatch_mode)}`;

    header.innerHTML = `
      <div class="flex flex-wrap items-start justify-between gap-gutter-md">
        <div class="flex flex-col gap-gutter-xs min-w-0">
          <div class="flex flex-wrap items-center gap-gutter-sm">
            <h1 class="font-headline text-headline-lg text-light-on-surface">${escapeHtml(d.name)}</h1>
            <span class="inline-flex items-center gap-gutter-xs px-gutter-sm py-gutter-xs rounded-xs ${statusBadgeClass(d.online)}">
              <span class="w-1.5 h-1.5 rounded-full ${statusDotClass(d.online)}"></span>
              <span class="font-label text-label-sm">${statusText(d.online)}</span>
            </span>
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
      <div id="protocol-details-panel" class="${state.protocolOpen ? '' : 'hidden'} pt-gutter-md border-t border-light-outline-variant grid grid-cols-1 md:grid-cols-3 gap-gutter-md">
        <div class="p-gutter-sm rounded-xs bg-light-surface-container-low border border-light-outline-variant">
          <span class="font-label text-label-sm text-light-on-surface-variant block mb-1">控制下行主题</span>
          <span class="font-mono text-mono-sm text-light-on-surface break-all">${escapeHtml(d.control_topic)}</span>
        </div>
        <div class="p-gutter-sm rounded-xs bg-light-surface-container-low border border-light-outline-variant">
          <span class="font-label text-label-sm text-light-on-surface-variant block mb-1">上报主题</span>
          <span class="font-mono text-mono-sm text-light-on-surface break-all">${escapeHtml(d.report_topic)}</span>
        </div>
        <div class="p-gutter-sm rounded-xs bg-light-surface-container-low border border-light-outline-variant">
          <span class="font-label text-label-sm text-light-on-surface-variant block mb-1">MQTT QoS / 默认策略</span>
          <span class="font-mono text-mono-sm text-light-on-surface">QoS ${escapeHtml(String(d.qos ?? 1))} · ${escapeHtml(dispatchLabel(d.dispatch_mode))}</span>
        </div>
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
    } else if (s === 'superseded' || s === 'cancelled') {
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
    if (phase === 'boot_confirmed' || phase === 'done') percent = 100;
    return {
      phase,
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

    const bat = d.battery_percent != null ? `${d.battery_percent}%` : '—';
    const pwr = [d.power_supply_type, d.battery_percent != null ? `${d.battery_percent}%` : null].filter(Boolean).join(' · ') || '—';
    const net = d.communication_type || '—';
    const latestImg = state.images[0];
    const imgUrl = latestImg
      ? `/api/images/${latestImg.id}/file?annotated=${state.previewAnnotated && latestImg.annotated_path ? '1' : '0'}&t=${Date.now()}`
      : '';
    const imgMeta = latestImg
      ? `${latestImg.image_id || latestImg.id} · ${latestImg.width || '?'}×${latestImg.height || '?'} · ${fmtTimeShort(imageCaptureTs(latestImg))}`
      : '暂无上报图片';

    const cmdRows = state.commands.slice(0, 20).map((r) => {
      let statusCell = cmdStatusBadge(r.status);
      if (r.cmd === 'ota_update') {
        const ack = parseAckJson(r.ack_json);
        const data = ack && typeof ack.data === 'object' ? ack.data : null;
        let pct = data && data.percent != null ? Number(data.percent) : null;
        if (pct != null && Number.isFinite(pct)) {
          statusCell += ` <span class="font-mono text-mono-sm text-light-on-surface-variant">${Math.round(pct)}%</span>`;
        }
      }
      return `
      <tr>
        <td class="py-gutter-sm pr-gutter-md font-mono text-mono-sm text-light-on-surface-variant tabular-nums">${fmtTimeShort(r.created_at)}</td>
        <td class="py-gutter-sm pr-gutter-md font-body text-body-md text-light-on-surface">${escapeHtml(CMD_LABELS[r.cmd] || r.cmd)}</td>
        <td class="py-gutter-sm pr-gutter-md font-body text-body-sm text-light-on-surface-variant">${escapeHtml(dispatchLabel(r.dispatch_mode))}${r.retain ? ' *' : ''}</td>
        <td class="py-gutter-sm pr-gutter-md">${statusCell}</td>
        <td class="py-gutter-sm font-mono text-mono-sm text-light-on-surface-variant tabular-nums break-all">${escapeHtml(r.request_id || '—')}</td>
      </tr>`;
    }).join('');

    const deviceEvents = state.events
      .filter((e) => !e.device_id || e.device_id === d.id)
      .slice(0, 12);

  const eventItems = deviceEvents.length
      ? deviceEvents.map((e) => `
        <li class="p-gutter-sm rounded-xs bg-light-surface-container-low border border-light-outline-variant flex items-start justify-between gap-gutter-sm">
          <div class="flex flex-col gap-0.5 min-w-0">
            <span class="font-label text-label-md text-light-on-surface">${escapeHtml(EVENT_LABELS[e.kind] || e.kind || '事件')}</span>
            <span class="font-body text-body-sm text-light-on-surface-variant break-words">${escapeHtml(e.summary || '')}</span>
          </div>
          <span class="font-mono text-mono-sm text-light-on-surface-variant tabular-nums shrink-0">${fmtTimeShort(e.created_at || e.ts)}</span>
        </li>`).join('')
      : '<li class="font-body text-body-sm text-light-on-surface-variant text-center py-gutter-md">暂无事件</li>';

    clampSessionDispatch(d);
    const dispatchOptions = buildDispatchOptionsHtml(d, state.sessionDispatch);

    panel.innerHTML = `
      <section aria-label="设备关键遥测" class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-gutter-md items-stretch">
        ${telemetryCard('固件与硬件版本', 'memory', escapeHtml(d.software_version || '—'), escapeHtml(d.hardware_version || '—'))}
        ${telemetryCard('电量与供电方式', 'battery_charging_full', escapeHtml(bat), escapeHtml(pwr))}
        ${telemetryCard('通信链路', 'wifi', escapeHtml(net), escapeHtml(fmtRelative(d.last_seen_at)))}
        ${telemetryCard('最近上报', 'schedule', escapeHtml(fmtRelative(d.last_seen_at)), escapeHtml(fmtTime(d.last_seen_at)))}
      </section>
      <div class="grid grid-cols-1 lg:grid-cols-12 gap-gutter-lg items-start mt-gutter-lg">
        <div class="lg:col-span-7 flex flex-col gap-gutter-lg">
          <article class="p-gutter-lg rounded-sm bg-light-surface-container-lowest border border-light-outline-variant flex flex-col gap-gutter-md">
            <header class="flex flex-wrap items-center justify-between gap-gutter-sm border-b border-light-outline-variant pb-gutter-sm">
              <div>
                <h2 class="font-headline text-title-lg text-light-on-surface">远程控制与下发策略</h2>
                <p class="font-body text-body-sm text-light-on-surface-variant">选择本次操作的策略覆盖，再执行快捷指令</p>
              </div>
              <div class="flex flex-wrap items-center gap-gutter-sm">
                <label class="flex items-center gap-gutter-sm font-label text-label-sm text-light-on-surface-variant">
                  本次策略
                  <select id="dispatch-override" class="dispatch-select rounded-xs border border-light-outline-variant bg-light-surface text-body-sm">${dispatchOptions}</select>
                </label>
                <button type="button" data-action="clear-retain" title="清除 Broker 上该设备控制主题的 Retain 消息" class="inline-flex items-center gap-gutter-xs px-gutter-sm py-1 rounded-xs bg-transparent text-light-on-surface-variant border border-light-outline-variant hover:border-light-error hover:text-light-error font-label text-label-sm">
                  <span class="material-symbols-outlined text-body-lg">delete_sweep</span>
                  清除保留
                </button>
              </div>
            </header>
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
            </div>
            ${isFullSpeedDevice(d) ? '' : '<p class="font-body text-body-sm text-light-on-surface-variant border-t border-light-outline-variant pt-gutter-sm">非全速时不可「立即发送」；默认用 Broker 保留消息，设备下次订阅后执行。</p>'}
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
              ${latestImg ? `<img src="${imgUrl}" alt="最新抓拍" class="w-full max-h-56 object-contain block">` : '<p class="font-body text-body-sm text-light-on-surface-variant p-gutter-lg">尚无图片上报</p>'}
            </div>
            ${latestImg ? `<button type="button" data-tab-jump="gallery" class="self-end font-label text-label-md text-light-primary hover:underline">进入图库查看 →</button>` : ''}
          </section>
          <section class="p-gutter-lg rounded-sm bg-light-surface-container-lowest border border-light-outline-variant flex flex-col gap-gutter-md">
            <header class="flex items-center justify-between gap-gutter-sm border-b border-light-outline-variant pb-gutter-sm">
              <div class="flex items-center gap-gutter-sm">
                <span class="w-2 h-2 rounded-full ${state.sseStatus === 'live' ? 'bg-success' : 'bg-warning'}"></span>
                <h2 class="font-headline text-title-lg text-light-on-surface">实时事件流</h2>
              </div>
              <span class="font-mono text-mono-sm text-light-on-surface-variant">${state.sseStatus === 'live' ? 'SSE 订阅中' : 'SSE 重连中…'}</span>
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
            <label class="flex items-center gap-gutter-sm font-label text-label-sm text-light-on-surface-variant">
              本次策略
              <select id="dispatch-override-config" class="dispatch-select rounded-xs border border-light-outline-variant bg-light-surface text-body-sm">${dispatchSelectOptions(d)}</select>
            </label>
            <button type="button" id="btn-config-fetch" class="inline-flex items-center gap-gutter-xs px-gutter-md py-gutter-sm rounded-xs bg-light-primary text-light-on-primary border border-light-primary font-label text-label-lg">从设备拉取</button>
            <button type="button" id="btn-config-push" class="inline-flex items-center gap-gutter-xs px-gutter-md py-gutter-sm rounded-xs border border-light-outline-variant bg-light-surface-container-low font-label text-label-lg">下发当前编辑</button>
          </div>
        </header>
        <div class="flex flex-wrap gap-gutter-sm">
          <button type="button" id="btn-config-format" class="px-gutter-md py-gutter-xs rounded-xs border border-light-outline-variant font-label text-label-md">格式化 JSON</button>
          <button type="button" id="btn-config-copy" class="px-gutter-md py-gutter-xs rounded-xs border border-light-outline-variant font-label text-label-md">复制</button>
          <button type="button" id="btn-config-reload" class="px-gutter-md py-gutter-xs rounded-xs border border-light-outline-variant font-label text-label-md">重新加载缓存</button>
        </div>
        <textarea id="config-editor" spellcheck="false" placeholder="尚无缓存配置。点击「从设备拉取」等待设备上报 config_report。" class="w-full min-h-[420px] font-mono text-mono-sm rounded-xs border border-light-outline-variant bg-light-surface p-gutter-md text-light-on-surface focus:border-light-primary focus:ring-0"></textarea>
        <p class="font-body text-body-sm text-light-on-surface-variant">下发前请确认 JSON 正确；错误配置可能导致设备通信异常。</p>
      </section>`;
    const cfgDispatch = $('dispatch-override-config');
    if (cfgDispatch) cfgDispatch.value = state.sessionDispatch;
    syncConfigEditor();
  }

  /** Non-full-speed default / remap target: Broker retain (device picks up on subscribe). */
  const NON_FULL_DEFAULT_DISPATCH = 'retain';

  function clampSessionDispatch(d) {
    if (!d || isFullSpeedDevice(d)) return;
    const effective = state.sessionDispatch || d.dispatch_mode || '';
    if (effective === 'immediate') {
      state.sessionDispatch = NON_FULL_DEFAULT_DISPATCH;
    }
  }

  function buildDispatchOptionsHtml(d, selectedValue) {
    const full = isFullSpeedDevice(d);
    const cur = selectedValue == null ? '' : selectedValue;
    return ['', 'retain', 'after_image', 'immediate'].map((v) => {
      let label = v === '' ? `默认 · ${dispatchLabel(d.dispatch_mode)}` : dispatchLabel(v);
      const disableImmediate = !full && (v === 'immediate' || (v === '' && d.dispatch_mode === 'immediate'));
      if (disableImmediate && v === 'immediate') {
        label = `${label}（不可用）`;
      }
      if (disableImmediate && v === '') {
        label = '默认 · 保留消息';
      }
      const disabled = disableImmediate && v === 'immediate' ? ' disabled' : '';
      const sel = cur === v ? ' selected' : '';
      return `<option value="${v}"${sel}${disabled}>${escapeHtml(label)}</option>`;
    }).join('');
  }

  function dispatchSelectOptions(d) {
    clampSessionDispatch(d);
    return buildDispatchOptionsHtml(d, state.sessionDispatch);
  }

  /** Resolve dispatch_mode for API calls; never return immediate on non-full-speed. */
  function resolveDispatchMode(d, selectEl) {
    let mode = (selectEl && selectEl.value) || state.sessionDispatch || undefined;
    if (mode === '') mode = undefined;
    const effective = mode || d?.dispatch_mode || NON_FULL_DEFAULT_DISPATCH;
    if (!isFullSpeedDevice(d) && effective === 'immediate') {
      return NON_FULL_DEFAULT_DISPATCH;
    }
    return mode;
  }

  function renderGalleryPanel() {
    const panel = $('workspace-tab-panels');
    if (!panel) return;
    const grid = state.images.length
      ? state.images.map((img) => {
        const ann = state.galleryAnnotated && img.annotated_path;
        const url = `/api/images/${img.id}/file?annotated=${ann ? '1' : '0'}`;
        return `
          <button type="button" class="text-left rounded-sm border border-light-outline-variant overflow-hidden bg-light-surface-container-lowest hover:border-light-outline transition-colors" data-image-id="${escapeHtml(img.id)}">
            <img src="${url}" alt="" loading="lazy" class="w-full h-32 object-cover bg-light-surface-container block">
            <div class="p-gutter-sm font-body text-body-sm text-light-on-surface-variant">
              ${fmtTimeShort(imageCaptureTs(img))} · ${escapeHtml(img.trigger_type || '?')} · AI ${img.detection_count || 0}
            </div>
          </button>`;
      }).join('')
      : '<p class="col-span-full font-body text-body-sm text-light-on-surface-variant text-center py-gutter-xl border border-dashed border-light-outline-variant rounded-sm">暂无图片记录</p>';

    panel.innerHTML = `
      <section class="p-gutter-lg rounded-sm bg-light-surface-container-lowest border border-light-outline-variant flex flex-col gap-gutter-md">
        <header class="flex flex-wrap items-center justify-between gap-gutter-sm">
          <h2 class="font-headline text-title-lg text-light-on-surface">图库与 AI 标注</h2>
          <div class="flex items-center gap-gutter-md flex-wrap">
            <label class="inline-flex items-center gap-gutter-xs font-body text-body-sm text-light-on-surface cursor-pointer" title="切换缩略图是否叠加 AI 检测框（非按 AI 结果筛选）">
              <input type="checkbox" id="gallery-annotated-toggle" class="rounded-xs border-light-outline-variant text-light-primary focus:ring-light-primary" ${state.galleryAnnotated ? 'checked' : ''}>
              显示 AI 标注框
            </label>
            <button type="button" id="btn-gallery-refresh" class="px-gutter-md py-gutter-xs rounded-xs border border-light-outline-variant font-label text-label-md">刷新</button>
          </div>
        </header>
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

    const pctLabel = percent != null ? `${percent}%` : '—';
    const barWidth = percent != null ? `${percent}%` : '0%';
    const showBanner = !!(phase || percent != null);
    panel.innerHTML = `
      <section class="p-gutter-md rounded-sm border border-light-outline-variant bg-info-container mb-gutter-lg ${showBanner ? '' : 'hidden'}" id="ota-phase-banner">
        <div class="flex flex-wrap items-center justify-between gap-gutter-sm mb-gutter-sm">
          <p class="font-label text-label-md text-on-info-container">当前 OTA：<span id="ota-phase-text">${escapeHtml(String(phase || '—'))}</span></p>
          <p class="font-mono text-mono-sm text-on-info-container tabular-nums" id="ota-percent-text">${escapeHtml(pctLabel)}</p>
        </div>
        <div class="h-2 rounded-xs bg-light-surface-container overflow-hidden border border-light-outline-variant/40">
          <div id="ota-percent-bar" class="h-full bg-light-primary transition-all duration-state-change" style="width:${barWidth}"></div>
        </div>
        ${otaProg?.message ? `<p class="font-body text-body-sm text-on-info-container mt-gutter-sm">${escapeHtml(otaProg.message)}</p>` : ''}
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

  async function refreshDevices() {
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
      renderWorkspace();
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
    state.selected = id;
    state.protocolOpen = false;
    closeDrawer();
    renderDeviceList();
    await loadTabData();
  }

  async function syncConfigEditor() {
    if (!state.selected || state.tab !== 'config') return;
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
        await loadCommands();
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
        <label class="font-label text-label-sm text-light-on-surface-variant">默认下发策略
          <select name="dispatch_mode" class="mt-1 w-full rounded-xs border border-light-outline-variant bg-light-surface py-2 px-2 text-body-sm">
            ${(() => {
              let cur = d?.dispatch_mode || 'retain';
              if (d && !isFullSpeedDevice(d) && cur === 'immediate') cur = 'retain';
              return ['retain', 'after_image', 'immediate'].map((m) => {
                const disableImm = m === 'immediate' && d && !isFullSpeedDevice(d);
                const label = disableImm ? `${dispatchLabel(m)}（非全速不可用）` : dispatchLabel(m);
                return `<option value="${m}" ${cur === m ? 'selected' : ''}${disableImm ? ' disabled' : ''}>${escapeHtml(label)}</option>`;
              }).join('');
            })()}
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
      dispatch_mode: String(fd.get('dispatch_mode') || 'retain'),
      qos: Number(fd.get('qos') || 1),
      notes: String(fd.get('notes') || ''),
    };
    const ct = String(fd.get('control_topic') || '').trim();
    const rt = String(fd.get('report_topic') || '').trim();
    if (ct) payload.control_topic = ct;
    if (rt) payload.report_topic = rt;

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
        <label class="font-label text-label-sm text-light-on-surface-variant">离线判定（分钟）
          <input id="settings-offline-min" type="number" min="1" value="${escapeHtml(String(s.offline_timeout_min ?? 10))}" class="mt-1 w-full rounded-xs border border-light-outline-variant py-2 px-2">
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
    await runAction('settings-save', async () => {
      try {
        await api('/api/settings', { method: 'PUT', body: { offline_timeout_min: offline } });
        notify('离线判定已保存', { variant: 'success' });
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

  function openImageModal(id) {
    const img = state.images.find((x) => x.id === id);
    state.currentImageId = id;
    const useAnn = state.galleryAnnotated && img?.annotated_path;
    $('modal-image-preview').src = `/api/images/${id}/file?annotated=${useAnn ? '1' : '0'}&t=${Date.now()}`;
    $('modal-image-caption').textContent = img
      ? `${img.image_id || id} · ${img.width || '?'}×${img.height || '?'} · ${fmtTimeShort(imageCaptureTs(img))} · 检测 ${img.detection_count || 0}`
      : id;
    const redraw = $('modal-image-redraw');
    if (redraw) redraw.hidden = !(img && img.ai_json);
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

    const refreshKinds = ['status', 'image', 'cmd_report', 'cmd_sent', 'cmd_queued'];
    if (refreshKinds.includes(evt.kind)) {
      refreshDevices();
      if (evt.kind === 'image') {
        loadImages().then(() => {
          if (state.tab === 'overview' || state.tab === 'gallery') renderWorkspace();
        });
      }
      if (evt.kind === 'cmd_report') {
        loadCommands().then(() => {
          if (evt.summary && String(evt.summary).toLowerCase().includes('config') && state.tab === 'config') {
            syncConfigEditor();
          }
          if (state.tab === 'overview' || state.tab === 'ota') renderWorkspace();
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

  function connectSSE() {
    const es = new EventSource('/api/events/stream');
    es.onopen = () => { state.sseStatus = 'live'; };
    es.onmessage = (ev) => {
      try {
        const data = JSON.parse(ev.data);
        if (data.kind === 'hello') {
          state.sseStatus = 'live';
          return;
        }
        pushEvent(data);
      } catch { /* ignore */ }
    };
    es.onerror = () => {
      state.sseStatus = 'reconnecting';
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
      if (cmdBtn) {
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

      const clearRetainBtn = ev.target.closest('[data-action="clear-retain"]');
      if (clearRetainBtn) clearRetain(clearRetainBtn);

      const cfgFetch = ev.target.closest('#btn-config-fetch');
      if (cfgFetch) fetchConfigRemote(cfgFetch);
      const cfgPush = ev.target.closest('#btn-config-push');
      if (cfgPush) pushConfigRemote(cfgPush);
      if (ev.target.id === 'btn-config-format') {
        try {
          const ed = $('config-editor');
          ed.value = JSON.stringify(JSON.parse(ed.value), null, 2);
          notify('JSON 已格式化', { variant: 'info', durationMs: 2500 });
        } catch {
          notify('JSON 格式错误', { variant: 'error' });
        }
      }
      if (ev.target.id === 'btn-config-copy') {
        navigator.clipboard.writeText($('config-editor')?.value || '')
          .then(() => notify('已复制到剪贴板', { variant: 'info', durationMs: 2500 }))
          .catch(() => notify('复制失败', { variant: 'error' }));
      }
      if (ev.target.id === 'btn-config-reload') syncConfigEditor();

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

    document.body.addEventListener('change', (ev) => {
      if (ev.target.id === 'dispatch-override'
          || ev.target.id === 'dispatch-override-config'
          || ev.target.id === 'dispatch-override-ota-select') {
        const d = currentDevice();
        if (!isFullSpeedDevice(d) && ev.target.value === 'immediate') {
          ev.target.value = 'retain';
          notify('非全速不可用「立即发送」，已改为 Broker 保留消息', { variant: 'warning' });
        }
        state.sessionDispatch = ev.target.value;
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
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();