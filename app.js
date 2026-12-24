(() => {
  'use strict';

  const REFRESH_MS = 5000;
  const HOSTS_KEY = 'litepanel.hosts.v1';
  const ACTIVE_HOST_KEY = 'litepanel.activeHost.v1';
  const TOKENS_KEY = 'litepanel.tokens.v1';
  const TAB_KEY = 'litepanel.tab.v1';
  const LEGACY_TOKEN_KEY = 'vps-panel-token';
  const DEFAULT_HOST = { id: 'local', name: '本机（当前地址）', base: '' };
  const TABS = ['overview', 'environment', 'files', 'backups', 'services', 'docker', 'sites', 'templates', 'audit', 'settings'];
  const $ = (id) => document.getElementById(id);

  class UnauthorizedError extends Error {}

  const state = {
    hosts: [],
    activeHostId: 'local',
    tokens: {},
    paused: false,
    timer: null,
    statsSeq: 0,
    statsBusy: false,
    online: false,
    toastTimer: null,
    epoch: 0,
    meta: null,
    tab: 'overview',
    fileDir: '',
    fileEntries: [],
    fileSelected: new Set(),
    trash: null,
    fleet: null,
    lastStats: null,
    sseAbort: null,
    sseRetry: null,
    sseActive: false,
    auditOffset: 0,
    auditHasMore: false,
    auditEntries: [],
    auditChain: null,
    backups: null,
    services: null,
    docker: null,
    caddy: null,
    waf: null,
    compose: null,
    staticSites: null,
    templates: null,
    settings: null,
    alerts: null,
    notifications: null,
    report: null,
    svcLogUnit: null,
    dockerLogName: null,
    dockerDiagName: null,
    session: null,
    loginMode: 'token',
    serverAuthMode: 'token',
  };

  // ---------- 通用工具 ----------
  function safeParse(text, fallback) {
    try {
      const value = JSON.parse(text);
      return value ?? fallback;
    } catch {
      return fallback;
    }
  }
  function h(tag, props = {}, ...children) {
    const element = document.createElement(tag);
    let deferredValue;
    for (const [key, value] of Object.entries(props || {})) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') element.className = value;
      else if (key === 'text') element.textContent = value;
      else if (key === 'dataset') Object.assign(element.dataset, value);
      else if (key === 'value') deferredValue = value;
      else if (key.startsWith('on') && typeof value === 'function') element.addEventListener(key.slice(2).toLowerCase(), value);
      else if (value === true) element.setAttribute(key, '');
      else element.setAttribute(key, String(value));
    }
    for (const child of children.flat(Infinity)) {
      if (child === null || child === undefined || child === false) continue;
      element.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    if (deferredValue !== undefined) element.value = deferredValue;
    return element;
  }
  function setText(id, value) {
    const element = $(id);
    if (element) element.textContent = value;
  }
  function clamp(value) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.min(100, Math.max(0, number)) : 0;
  }
  function toneColor(value) {
    return value >= 90 ? '#d63c53' : value >= 70 ? '#d79115' : '#0aa482';
  }
  function fmtBytes(value) {
    const number = Number(value);
    if (!Number.isFinite(number) || number < 0) return '—';
    if (number < 1024) return `${Math.round(number)} B`;
    const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
    let amount = number / 1024;
    let index = 0;
    while (amount >= 1024 && index < units.length - 1) {
      amount /= 1024;
      index += 1;
    }
    const digits = amount >= 100 ? 0 : amount >= 10 ? 1 : 2;
    return `${amount.toFixed(digits)} ${units[index]}`;
  }
  function fmtDuration(value) {
    const total = Math.max(0, Math.floor(Number(value) || 0));
    const days = Math.floor(total / 86400);
    const hours = Math.floor((total % 86400) / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    if (days > 0) return `${days} 天 ${hours} 小时`;
    if (hours > 0) return `${hours} 小时 ${minutes} 分`;
    if (minutes > 0) return `${minutes} 分 ${seconds} 秒`;
    return `${seconds} 秒`;
  }
  function fmtLoad(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number.toFixed(2) : '—';
  }
  function fmtTime(timestamp) {
    const date = new Date(Number(timestamp));
    if (Number.isNaN(date.getTime())) return '—';
    return date.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }
  function fmtDateTime(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '—';
    return date.toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }
  function platformLabel(platform) {
    return { linux: 'Linux', win32: 'Windows', darwin: 'macOS', freebsd: 'FreeBSD' }[platform] || platform || '未知';
  }

  // ---------- 主机配置（浏览器本地） ----------
  function isLoopbackBase(base) {
    try {
      const url = new URL(base);
      return url.protocol === 'http:'
        && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
        && url.port !== ''
        && url.origin === base;
    } catch {
      return false;
    }
  }
  function loadHosts() {
    const raw = safeParse(localStorage.getItem(HOSTS_KEY), []);
    const list = [DEFAULT_HOST];
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (!item || typeof item.id !== 'string' || typeof item.name !== 'string' || typeof item.base !== 'string') continue;
        if (item.id === 'local' || list.some((host) => host.id === item.id)) continue;
        if (!isLoopbackBase(item.base)) continue;
        list.push({ id: item.id, name: item.name.slice(0, 30) || '未命名主机', base: item.base });
      }
    }
    return list;
  }
  function saveHosts() {
    try {
      localStorage.setItem(HOSTS_KEY, JSON.stringify(state.hosts.filter((host) => host.id !== 'local')));
    } catch { /* 本地存储不可用时仅本次会话有效 */ }
  }
  function loadTokens() {
    const raw = safeParse(sessionStorage.getItem(TOKENS_KEY), {});
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const tokens = {};
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === 'string' && value) tokens[key] = value;
    }
    return tokens;
  }
  function saveTokens() {
    try { sessionStorage.setItem(TOKENS_KEY, JSON.stringify(state.tokens)); } catch { /* 忽略 */ }
  }
  function getToken(hostId) {
    return typeof state.tokens[hostId] === 'string' ? state.tokens[hostId] : '';
  }
  function activeHost() {
    return state.hosts.find((host) => host.id === state.activeHostId) || state.hosts[0] || DEFAULT_HOST;
  }
  function hostById(hostId) {
    return state.hosts.find((host) => host.id === hostId) || null;
  }
  function hasSessionFor(hostId) {
    const host = hostById(hostId);
    return Boolean(state.session) && Boolean(host) && !host.base;
  }
  function hasAuthFor(hostId) {
    return Boolean(getToken(hostId)) || hasSessionFor(hostId);
  }
  function hostLabel(host) {
    return host.base ? `${host.name}（${host.base}）` : host.name;
  }
  function renderHostSelect() {
    const select = $('hostSelect');
    const active = activeHost();
    select.replaceChildren(
      ...state.hosts.map((host) => h('option', { value: host.id }, host.base ? `${host.name} · ${host.base.replace(/^https?:\/\//, '')}` : host.name)),
      h('option', { value: '__manage__' }, '＋ 管理主机…'),
    );
    select.value = active.id;
  }
  function handleUnauthorized(hostId) {
    delete state.tokens[hostId];
    saveTokens();
    if (hostId === state.activeHostId) showGate('令牌无效或已失效，请重新输入。');
  }
  function joinBase(base, path) {
    return base ? `${base}${path}` : path;
  }

  // ---------- API ----------
  async function api(path, opts = {}) {
    const profile = activeHost();
    const useSession = hasSessionFor(profile.id);
    const token = getToken(profile.id);
    if (!useSession && !token) {
      showGate(profile.base ? '请先输入该主机的访问令牌。' : '请先输入访问令牌或登录。');
      throw new UnauthorizedError('需要访问令牌或登录');
    }
    const method = String(opts.method || 'GET').toUpperCase();
    const headers = { Accept: 'application/json' };
    if (useSession) {
      if (!['GET', 'HEAD'].includes(method)) headers['X-CSRF-Token'] = state.session.csrfToken || '';
    } else {
      headers.Authorization = `Bearer ${token}`;
    }
    if (opts.confirm) headers['X-Panel-Confirm'] = opts.confirm;
    let body;
    if (opts.body !== undefined) {
      if (opts.raw) {
        body = opts.body;
        headers['Content-Type'] = 'application/octet-stream';
      } else {
        body = JSON.stringify(opts.body);
        headers['Content-Type'] = 'application/json';
      }
    }
    let response;
    try {
      response = await fetch(joinBase(profile.base, path), {
        method,
        headers,
        body,
        cache: 'no-store',
        credentials: useSession ? 'same-origin' : 'omit',
        mode: useSession ? 'same-origin' : 'cors',
      });
    } catch {
      throw new Error('网络错误：无法连接目标面板（跨主机时请检查 SSH 隧道、地址及对端 PANEL_ALLOWED_ORIGINS）');
    }
    if (response.status === 401) {
      if (useSession) {
        if (profile.id === state.activeHostId) {
          state.session = null;
          showGate('会话已失效，请重新登录或输入令牌。');
        }
      } else if (profile.id === state.activeHostId) {
        handleUnauthorized(profile.id);
      }
      throw new UnauthorizedError('未授权或令牌已失效');
    }
    let data = null;
    const contentType = response.headers.get('content-type') || '';
    if (contentType.includes('application/json')) data = await response.json().catch(() => null);
    if (!response.ok) {
      const message = data && data.error
        ? `${data.error}${data.detail ? `：${data.detail}` : ''}`
        : `请求失败（HTTP ${response.status}）`;
      const error = new Error(message);
      error.status = response.status;
      error.code = data?.code;
      throw error;
    }
    return data;
  }

  // ---------- 提示、确认框、表单框 ----------
  function toast(message, isError = false) {
    const element = $('toast');
    element.textContent = message;
    element.classList.toggle('error', Boolean(isError));
    element.classList.add('show');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => element.classList.remove('show'), isError ? 5600 : 3400);
  }
  function errorToast(error) {
    if (error instanceof UnauthorizedError) return;
    toast(error?.message || '操作失败', true);
  }

  function askConfirm({ title, summary, extra = '', okLabel = '确认执行' }) {
    return new Promise((resolve) => {
      const modal = $('modal');
      $('modalTitle').textContent = title || '确认操作';
      $('modalSummary').textContent = summary || '';
      const extraEl = $('modalExtra');
      if (extra) {
        extraEl.textContent = extra;
        extraEl.hidden = false;
      } else {
        extraEl.hidden = true;
        extraEl.textContent = '';
      }
      $('modalOk').textContent = okLabel;
      modal.hidden = false;
      const cleanup = (result) => {
        modal.hidden = true;
        $('modalOk').removeEventListener('click', onOk);
        $('modalCancel').removeEventListener('click', onCancel);
        modal.removeEventListener('click', onBackdrop);
        document.removeEventListener('keydown', onKey);
        resolve(result);
      };
      const onOk = () => cleanup(true);
      const onCancel = () => cleanup(false);
      const onBackdrop = (event) => { if (event.target === modal) cleanup(false); };
      const onKey = (event) => { if (event.key === 'Escape') cleanup(false); };
      $('modalOk').addEventListener('click', onOk);
      $('modalCancel').addEventListener('click', onCancel);
      modal.addEventListener('click', onBackdrop);
      document.addEventListener('keydown', onKey);
      setTimeout(() => { try { $('modalCancel').focus(); } catch { /* 忽略 */ } }, 30);
    });
  }

  function askForm({ title, secret=false, hint = '', multiline = false, value = '', placeholder = '', okLabel = '确定' }) {
    return new Promise((resolve) => {
      const modal = $('formModal');
      const text = $('formModalText');
      const input = $('formModalInput');
      $('formModalTitle').textContent = title || '输入';
      $('formModalHint').textContent = hint || '';
      $('formModalHint').hidden = !hint;
      $('formModalError').textContent = '';
      $('formModalOk').textContent = okLabel;
      text.hidden = !multiline;
      input.hidden = multiline;
      input.type=secret?'password':'text';
      input.autocomplete=secret?'new-password':'off';
      if (multiline) {
        text.value = value;
        text.placeholder = placeholder || '';
      } else {
        input.value = value;
        input.placeholder = placeholder || '';
      }
      modal.hidden = false;
      const cleanup = (result) => {
        modal.hidden = true;
        input.value='';text.value='';
        $('formModalOk').removeEventListener('click', onOk);
        $('formModalCancel').removeEventListener('click', onCancel);
        $('formModalClose').removeEventListener('click', onCancel);
        modal.removeEventListener('click', onBackdrop);
        document.removeEventListener('keydown', onKey);
        resolve(result);
      };
      const submit = () => cleanup(multiline ? text.value : input.value);
      const onOk = () => submit();
      const onCancel = () => cleanup(null);
      const onBackdrop = (event) => { if (event.target === modal) cleanup(null); };
      const onKey = (event) => {
        if (event.key === 'Escape') { event.preventDefault(); cleanup(null); }
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey || !multiline)) { event.preventDefault(); submit(); }
      };
      $('formModalOk').addEventListener('click', onOk);
      $('formModalCancel').addEventListener('click', onCancel);
      $('formModalClose').addEventListener('click', onCancel);
      modal.addEventListener('click', onBackdrop);
      document.addEventListener('keydown', onKey);
      setTimeout(() => { try { (multiline ? text : input).focus(); } catch { /* 忽略 */ } }, 30);
    });
  }

  // 向服务端申请一次性确认令牌并弹出确认框；取消或失败返回 null。
  async function confirmAction(action, payload, opts = {}) {
    let issued;
    try {
      issued = await api('/api/confirm', { method: 'POST', body: { action, payload } });
    } catch (error) {
      errorToast(error);
      return null;
    }
    const approved = await askConfirm({
      title: opts.title || '确认敏感操作',
      summary: issued.summary,
      extra: opts.extra || '',
      okLabel: opts.okLabel || '确认执行',
    });
    if (!approved) {
      toast('已取消操作');
      return null;
    }
    return issued.token;
  }

  // 确认 → 执行写操作 → 成功/失败提示 → 可选回调。
  async function runMutation({ action, payload, path, method = 'POST', body, confirmPayload, extra = '', title, okLabel, onDone }) {
    const token = await confirmAction(action, confirmPayload ?? payload, { title, extra, okLabel });
    if (!token) return null;
    try {
      const result = await api(path, { method, body: body ?? payload, confirm: token });
      toast(result?.message || '操作成功');
      if (onDone) await onDone(result);
      return result;
    } catch (error) {
      if (!(error instanceof UnauthorizedError)) toast(error.message || '操作失败', true);
      if (onDone) { try { await onDone(null, error); } catch { /* 忽略刷新失败 */ } }
      return null;
    }
  }

  // ---------- 监控概览 ----------
  function setLive(online) {
    state.online = online;
    const badge = $('liveBadge');
    badge.classList.toggle('on', online && !state.paused);
    badge.classList.toggle('off', !online && !state.paused);
    badge.classList.toggle('paused', state.paused && online);
    $('liveText').textContent = state.paused ? '已暂停' : online ? '实时' : '离线';
  }
  function setBusy(busy) {
    const button = $('refreshBtn');
    button.classList.toggle('spinning', busy);
    button.disabled = busy;
  }
  function setTextSafe(id, value) { setText(id, value); }
  function setBar(id, value) {
    const bar = $(id);
    const percentage = clamp(value);
    bar.style.width = `${percentage}%`;
    const track = bar.parentElement;
    if (track) {
      track.classList.toggle('warn', percentage >= 70 && percentage < 90);
      track.classList.toggle('danger', percentage >= 90);
    }
  }
  function renderChart(history) {
    const width = 600;
    const top = 10;
    const bottom = 190;
    const cpuLine = $('cpuLine');
    const memLine = $('memLine');
    const cpuArea = $('cpuArea');
    const points = (Array.isArray(history) ? history : [])
      .filter((point) => point && Number.isFinite(Number(point.t)))
      .map((point) => ({
        t: Number(point.t),
        x: 0,
        cpu: bottom - (clamp(point.cpu) / 100) * (bottom - top),
        mem: bottom - (clamp(point.mem) / 100) * (bottom - top),
      }));
    if (!points.length) {
      cpuLine.setAttribute('points', '');
      memLine.setAttribute('points', '');
      cpuArea.setAttribute('d', '');
      setText('chartStart', '—');
      return;
    }
    points.forEach((point, index) => {
      point.x = points.length <= 1 ? width / 2 : (index / (points.length - 1)) * width;
    });
    cpuLine.setAttribute('points', points.map((point) => `${point.x.toFixed(1)},${point.cpu.toFixed(1)}`).join(' '));
    memLine.setAttribute('points', points.map((point) => `${point.x.toFixed(1)},${point.mem.toFixed(1)}`).join(' '));
    if (points.length >= 2) {
      const area = [`M ${points[0].x.toFixed(1)} ${bottom}`];
      for (const point of points) area.push(`L ${point.x.toFixed(1)} ${point.cpu.toFixed(1)}`);
      area.push(`L ${points[points.length - 1].x.toFixed(1)} ${bottom}`, 'Z');
      cpuArea.setAttribute('d', area.join(' '));
    } else {
      cpuArea.setAttribute('d', '');
    }
    setText('chartStart', fmtTime(points[0].t));
  }
  function renderStats(data) {
    if (!data || typeof data !== 'object') return;
    state.lastStats = data;
    const cpu = data.cpu || {};
    const memory = data.memory || {};
    const load = data.load || {};
    const disk = data.disk;
    const cpuPercentage = clamp(cpu.usage);
    const memoryPercentage = clamp(memory.usage);
    const diskPercentage = disk ? clamp(disk.usage) : 0;

    setText('cpuValue', cpuPercentage.toFixed(1));
    const gauge = $('cpuGauge');
    gauge.style.setProperty('--value', cpuPercentage.toFixed(1));
    gauge.style.setProperty('--gauge-color', toneColor(cpuPercentage));
    setText('cpuCores', `${cpu.cores || '—'} 核`);
    setText('cpuModel', cpu.model || '处理器型号未知');

    setText('memValue', memoryPercentage.toFixed(1));
    setText('memTotal', fmtBytes(memory.total));
    setText('memDetail', `${fmtBytes(memory.used)} 已用 · ${fmtBytes(memory.free)} 可用`);
    setBar('memBar', memoryPercentage);

    if (disk) {
      setText('diskValue', diskPercentage.toFixed(1));
      setText('diskTotal', fmtBytes(disk.total));
      setText('diskDetail', `${fmtBytes(disk.used)} 已用 · ${disk.path || '—'}`);
      setBar('diskBar', diskPercentage);
    } else {
      setText('diskValue', '—');
      setText('diskTotal', '不可用');
      setText('diskDetail', '当前平台或文件系统不支持读取磁盘信息');
      setBar('diskBar', 0);
    }

    setText('uptimeValue', fmtDuration(data.uptime));
    setText('processUptime', `面板 ${fmtDuration(data.processUptime)}`);
    if (load.available) {
      setText('load1', fmtLoad(load.one));
      setText('load5', fmtLoad(load.five));
      setText('load15', fmtLoad(load.fifteen));
      setText('loadNote', `1 / 5 / 15 分钟负载 · ${cpu.cores || '—'} 核`);
    } else {
      setText('load1', '—');
      setText('load5', '—');
      setText('load15', '—');
      setText('loadNote', '当前平台不提供 loadavg（Windows 兼容模式）');
    }

    setText('hostName', data.host || '—');
    setText('platformLine', `${platformLabel(data.platform)}${data.arch ? ` ${data.arch}` : ''}`);
    setText('nodeVersion', `Node ${data.node || '—'}`);
    setText('infoHost', data.host || '—');
    setText('infoPlatform', platformLabel(data.platform));
    setText('infoArch', data.arch || '—');
    setText('infoCpu', `${cpu.cores || '—'} 核`);
    setText('infoProcess', fmtDuration(data.processUptime));
    setText('legendCpu', `${cpuPercentage.toFixed(1)}%`);
    setText('legendMem', `${memoryPercentage.toFixed(1)}%`);
    const trendRange = $('trendRange');
    if (!trendRange || trendRange.value === 'live') renderChart(data.history);
  }

  function activeLabel(value) {
    return {
      active: '运行中', inactive: '已停止', failed: '失败', activating: '启动中', deactivating: '停止中',
      reloading: '重载中', maintenance: '维护中', unknown: '未知',
    }[value] || value || '未知';
  }
  function statusTone(value) {
    if (value === 'active') return 'active';
    if (value === 'failed') return 'failed';
    if (['activating', 'deactivating', 'reloading', 'maintenance'].includes(value)) return 'warn';
    return '';
  }
  function enabledLabel(value) {
    return {
      enabled: '开机自启', disabled: '未启用', static: '静态', masked: '已屏蔽', generated: '生成',
      transient: '临时', indirect: '间接', alias: '别名',
    }[value] || value;
  }
  function serviceBadges(service) {
    const badges = h('div', { class: 'service-badges' });
    const status = h('span', { class: 'status' });
    if (service.ok) {
      status.textContent = activeLabel(service.active);
      const tone = statusTone(service.active);
      if (tone) status.classList.add(tone);
      if (service.sub) status.title = service.sub;
      badges.append(status);
      if (service.enabled) badges.append(h('span', { class: 'status' }, enabledLabel(service.enabled)));
    } else {
      status.classList.add('failed');
      status.textContent = '读取失败';
      if (service.error) status.title = service.error;
      badges.append(status);
    }
    return badges;
  }
  function renderServicesOverview(data) {
    const card = $('servicesCard');
    const list = $('servicesList');
    const services = data && Array.isArray(data.services) ? data.services : [];
    if (!data || !data.supported || !data.configured || services.length === 0) {
      card.hidden = true;
      list.replaceChildren();
      setText('servicesCount', '—');
      return;
    }
    card.hidden = false;
    setText('servicesCount', `${services.length} 个`);
    list.replaceChildren(...services.map((service) => h('div', { class: 'service' },
      h('div', { class: 'service-info' },
        h('div', { class: 'service-name' }, service.name || service.unit || '未知服务'),
        h('p', { class: 'service-desc' }, service.error || service.description || service.unit || '无描述'),
      ),
      serviceBadges(service),
    )));
  }
  async function loadOverviewServices() {
    try {
      const data = await api('/api/services');
      if (state.tab === 'services') {
        state.services = data;
        renderServicesManage(data);
      }
      renderServicesOverview(data);
    } catch (error) {
      if (!(error instanceof UnauthorizedError)) { /* 概览服务状态失败不打断监控刷新 */ }
    }
  }
  async function loadAlertsBanner() {
    try {
      const data = await api('/api/alerts');
      state.alerts = data;
      const banner = $('alertBanner');
      if (data.enabled && data.active.length) {
        banner.hidden = false;
        banner.replaceChildren(
          h('strong', {}, `本地告警（${data.active.length} 项）：`),
          h('span', {}, data.active.map((item) => `${item.label || item.metric} ${Number(item.value).toFixed(1)}% ≥ 阈值 ${item.threshold}%`).join('；')),
        );
      } else {
        banner.hidden = true;
        banner.replaceChildren();
      }
    } catch (error) {
      if (!(error instanceof UnauthorizedError)) { /* 忽略告警横幅失败 */ }
    }
  }
  function renderReport(data) {
    const summary = $('reportSummary');
    const findingsEl = $('reportFindings');
    if (!data || !data.period) {
      summary.replaceChildren(h('div', { class: 'empty' }, '暂无周报数据。'));
      findingsEl.replaceChildren();
      return;
    }
    setText('reportPeriod', `统计周期：${data.period.label}（最近 7 天 · 每 5 秒监控采样）`);
    const avail = data.availability || {};
    const sec = data.security || {};
    const auditStats = sec.audit || {};
    const certs = sec.certificates || {};
    const bk = data.backups || {};
    const rows = [];
    const addRow = (title, detail, tone = '') => {
      rows.push(h('div', { class: 'row' },
        h('div', { class: 'row-info' },
          h('div', { class: 'row-title' }, title),
          h('p', { class: 'row-sub' }, detail),
        ),
        tone ? h('span', { class: `status ${tone}` }, tone === 'active' ? '正常' : tone === 'warn' ? '注意' : '风险') : '',
      ));
    };
    const pct = avail.availabilityPercent === null || avail.availabilityPercent === undefined ? '暂无采样' : `${avail.availabilityPercent}%`;
    addRow('可用率（面板监控采样）',
      `健康采样 ${avail.healthySamples || 0} / ${avail.samples || 0} · 告警采样 ${avail.alertSamples || 0} · 覆盖 ${avail.observedDays || 0}/7 天（${avail.coveragePercent ?? 0}%）· ${avail.note || ''}`,
      avail.samples ? (avail.availabilityPercent >= 99 ? 'active' : avail.availabilityPercent >= 95 ? 'warn' : 'failed') : '');
    const alertsStats = data.alerts?.events || {};
    addRow('告警事件（窗口内）',
      `触发 ${alertsStats.fired || 0} · 持续提醒 ${alertsStats.reminder || 0} · 恢复 ${alertsStats.resolved || 0} · 当前活动告警 ${alertsStats.activeNow || 0}（历史仅保留最近记录）`,
      alertsStats.activeNow ? 'warn' : 'active');
    addRow('安全审计（窗口内）',
      `扫描最近 ${auditStats.scanned || 0} 条 · 窗口内 ${auditStats.inWindow || 0} 条 · 失败操作 ${auditStats.failed || 0} · 登录失败 ${auditStats.authFailures || 0} · 备份失败 ${auditStats.backupFailures || 0}${auditStats.recentFailures?.length ? ` · 最近失败：${auditStats.recentFailures.map((item) => `${item.action}${item.target ? `(${item.target})` : ''}`).join('、')}` : ''}`,
      auditStats.failed ? 'warn' : 'active');
    addRow('备份与恢复演练',
      `共 ${bk.total || 0} 份备份（加密 ${bk.encrypted || 0} · 已同步异地 ${bk.remoteSynced || 0}）· 最新：${bk.latestAt ? `${bk.latestAt}（${bk.latestAgeHours} 小时前${bk.rpoOk ? '，RPO 达标' : '，超过 24 小时'}）` : '无'} · 最近演练：${bk.lastDrill ? `${bk.lastDrill.at} ${bk.lastDrill.ok ? '成功' : `失败（${bk.lastDrill.error}）`}` : '无'} · 加密密钥：${bk.encryptionConfigured ? '已配置' : '未配置'} · 异地目录：${bk.remoteConfigured ? '已配置' : '未配置'}`,
      bk.total ? (bk.rpoOk ? 'active' : 'warn') : 'failed');
    addRow('TLS 证书',
      certs.enabled ? `共 ${certs.total || 0} 张 · 已过期 ${certs.expired || 0} · 14 天内到期 ${certs.expiringSoon || 0}${certs.items?.length ? ` · 关注：${certs.items.map((item) => `${item.name}（${item.expired ? '已过期' : `${item.daysLeft} 天`}）`).join('、')}` : ''}` : '未配置证书目录（PANEL_CADDY_CERT_DIR）',
      certs.expired ? 'failed' : certs.expiringSoon ? 'warn' : 'active');
    summary.replaceChildren(...rows);
    const findings = Array.isArray(data.findings) ? data.findings : [];
    findingsEl.replaceChildren();
    if (!findings.length) findingsEl.append(h('div', { class: 'empty' }, '暂无风险提示。'));
    for (const item of findings) {
      const tone = item.level === 'risk' ? 'failed' : item.level === 'warn' ? 'warn' : 'active';
      findingsEl.append(h('div', { class: 'row' },
        h('div', { class: 'row-info' }, h('p', { class: 'row-sub' }, item.text)),
        h('span', { class: `status ${tone}` }, item.level === 'ok' ? '良好' : item.level === 'risk' ? '风险' : '注意'),
      ));
    }
  }
  async function loadReport() {
    try {
      const data = await api('/api/reports/weekly?offset=0');
      state.report = data;
      renderReport(data);
    } catch (error) {
      if (!(error instanceof UnauthorizedError)) {
        const summary = $('reportSummary');
        summary.replaceChildren(h('div', { class: 'empty' }, `周报读取失败：${error.message || '网络错误'}`));
      }
    }
  }
  async function refreshStats() {
    const hostId = state.activeHostId;
    if (!hasAuthFor(hostId) || state.statsBusy) return;
    const seq = ++state.statsSeq;
    state.statsBusy = true;
    setBusy(true);
    try {
      const stats = await api('/api/stats');
      if (seq !== state.statsSeq || hostId !== state.activeHostId) return;
      renderStats(stats);
      setLive(true);
      setText('lastUpdated', `更新于 ${fmtTime(stats.now)}`);
    } catch (error) {
      if (seq !== state.statsSeq || hostId !== state.activeHostId) return;
      if (error instanceof UnauthorizedError) { setLive(false); return; }
      setLive(false);
      toast(`刷新失败：${error.message || '网络错误'}`, true);
    } finally {
      if (seq === state.statsSeq) {
        state.statsBusy = false;
        setBusy(false);
      }
    }
  }
  // ---------- SSE 实时指标（Bearer/会话均走 fetch 流；失败自动回退 5 秒轮询并重连） ----------
  function stopStatsStream() {
    state.sseActive = false;
    if (state.sseRetry) { clearTimeout(state.sseRetry); state.sseRetry = null; }
    if (state.sseAbort) {
      try { state.sseAbort.abort(); } catch { /* 忽略 */ }
      state.sseAbort = null;
    }
  }
  function scheduleStreamReconnect(hostId, epoch) {
    if (state.sseRetry) clearTimeout(state.sseRetry);
    state.sseRetry = setTimeout(() => {
      state.sseRetry = null;
      if (hostId === state.activeHostId && epoch === state.epoch && hasAuthFor(hostId)) startStatsStream();
    }, 4000);
  }
  async function startStatsStream() {
    if (state.sseAbort || !hasAuthFor(state.activeHostId)) return;
    const profile = activeHost();
    const hostId = profile.id;
    const epoch = state.epoch;
    const useSession = hasSessionFor(hostId);
    const token = getToken(hostId);
    const headers = { Accept: 'text/event-stream' };
    if (!useSession) headers.Authorization = `Bearer ${token}`;
    const controller = new AbortController();
    state.sseAbort = controller;
    let connected = false;
    try {
      const response = await fetch(joinBase(profile.base, '/api/stats/stream'), {
        headers, cache: 'no-store', credentials: useSession ? 'same-origin' : 'omit', mode: 'cors', signal: controller.signal,
      });
      if (response.status === 401) {
        if (!useSession) handleUnauthorized(hostId);
        throw new Error('未授权');
      }
      if (!response.ok || !response.body) throw new Error(`SSE HTTP ${response.status}`);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      connected = true;
      state.sseActive = true;
      setText('trendNote', '最近 60 秒 · SSE 实时推送（断线自动重连；连接失败时回退 5 秒轮询）');
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (hostId !== state.activeHostId || epoch !== state.epoch) return;
        buffer += decoder.decode(value, { stream: true });
        let sep;
        while ((sep = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          let event = 'message';
          const dataLines = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (event !== 'stats' || !dataLines.length) continue;
          const payload = safeParse(dataLines.join('\n'), null);
          if (!payload) continue;
          renderStats(payload);
          setLive(true);
          setText('lastUpdated', `更新于 ${fmtTime(payload.now)}`);
        }
      }
      if (!controller.signal.aborted) throw new Error('SSE 连接已关闭');
    } catch { /* 统一在 finally 中回退与重连 */ } finally {
      if (state.sseAbort === controller) state.sseAbort = null;
      if (hostId === state.activeHostId && epoch === state.epoch) {
        state.sseActive = false;
        const note = $('trendNote');
        if (note && $('trendRange').value === 'live') {
          note.textContent = connected
            ? '最近 60 秒 · 实时连接已断开，已回退 5 秒轮询（自动重连中）'
            : '最近 60 秒 · 实时连接不可用，已回退 5 秒轮询（自动重连中）';
        }
        scheduleStreamReconnect(hostId, epoch);
      }
    }
  }
  async function loadHistory() {
    const range = $('trendRange').value;
    const note = $('trendNote');
    if (range === 'live') {
      if (state.lastStats) renderChart(state.lastStats.history);
      note.textContent = state.sseActive ? '最近 60 秒 · SSE 实时推送' : '最近 60 秒 · 5 秒轮询（SSE 重连中）';
      return;
    }
    try {
      const data = await api(`/api/stats/history?hours=${encodeURIComponent(range)}`);
      renderChart(data.points);
      note.textContent = `最近 ${data.hours} 小时 · 持久化采样 ${data.rawPoints} 点（降采样 ${data.points.length} 点 · ${data.files} 个按天文件 · 保留 ${data.retentionDays} 天${data.persisted ? '' : ' · 持久化未开启'}）`;
    } catch (error) { errorToast(error); }
  }

  // ---------- 多机聚合（Fleet，只读） ----------
  async function loadFleet(refresh = false) {
    const hostId = state.activeHostId;
    try {
      if (refresh) {
        setText('fleetNote', '正在聚合节点状态…');
        await api('/api/fleet/refresh', { method: 'POST', body: {} });
      }
      const data = await api('/api/fleet');
      if (hostId !== state.activeHostId) return;
      state.fleet = data;
      renderFleet(data);
    } catch (error) {
      if (!(error instanceof UnauthorizedError)) setText('fleetNote', `Fleet 读取失败：${error.message || '网络错误'}`);
    }
  }
  function renderFleet(data) {
    const list = $('fleetList');
    list.replaceChildren();
    const note = $('fleetNote');
    if (!data || !Array.isArray(data.nodes)) { setText('fleetSummary', '—'); return; }
    const s = data.summary || {};
    setText('fleetSummary', `${s.total || 0} 节点 · 在线 ${s.online || 0}${s.offline ? ` · 离线 ${s.offline}` : ''}${s.warningNodes ? ` · 异常 ${s.warningNodes}` : ''}`);
    if (!data.enabled) {
      note.textContent = '未配置 Fleet 节点：可接入其他 LitePanel 节点的只读地址与独立令牌；中心仅聚合健康摘要，不保存写权限。';
      note.className = 'metric-note';
    } else if (s.offline) {
      note.textContent = `存在离线节点（${s.offline} 个）${data.lastPollAt ? ` · 最近聚合 ${fmtDateTime(data.lastPollAt)}` : ''} · 其余节点状态不受影响。`;
      note.className = 'metric-note error';
    } else if (s.warningNodes) {
      note.textContent = `节点存在版本/备份/证书/告警异常（${s.warningNodes} 个）${data.lastPollAt ? ` · 最近聚合 ${fmtDateTime(data.lastPollAt)}` : ''}`;
      note.className = 'metric-note warn';
    } else {
      note.textContent = s.total
        ? `全部节点在线且无异常 · 最近聚合 ${data.lastPollAt ? fmtDateTime(data.lastPollAt) : '—'} · 中心只读，写操作请前往源站。`
        : '未配置 Fleet 节点。';
      note.className = 'metric-note';
    }
    if (!data.nodes.length) {
      list.append(h('div', { class: 'empty' }, '尚未接入 Fleet 节点。'));
      return;
    }
    for (const node of data.nodes) {
      const issues = [...(Array.isArray(node.issues) ? node.issues : []), ...(Array.isArray(node.warnings) ? node.warnings : [])];
      const statusText = node.online === true ? (issues.length ? '异常' : '在线') : node.online === false ? '离线' : '待聚合';
      const tone = node.online === true ? (issues.length ? 'warn' : 'active') : node.online === false ? 'failed' : '';
      let detail;
      if (node.online === true) {
        detail = `CPU ${node.stats?.cpu ?? '—'}% · 内存 ${node.stats?.memory ?? '—'}% · 磁盘 ${node.stats?.disk ?? '—'}% · 版本 ${node.version || '未知'} · 延迟 ${node.latencyMs} ms${node.lastSeenAt ? ` · 最近在线 ${fmtDateTime(node.lastSeenAt)}` : ''}`;
      } else if (node.online === false) {
        detail = `离线：${node.error || '无法连接'}${node.lastSeenAt ? ` · 最近在线 ${fmtDateTime(node.lastSeenAt)}` : ''}`;
      } else {
        detail = `地址 ${node.url} · 尚未聚合`;
      }
      const info = h('div', { class: 'row-info' },
        h('div', { class: 'row-title' }, node.name || node.id, node.versionMismatch ? h('span', { class: 'status warn' }, '版本偏差') : ''),
        h('p', { class: 'row-sub' }, `${node.url} · ${detail}`),
      );
      for (const issue of issues) info.append(h('p', { class: 'row-sub' }, `• ${issue}`));
      const actions = h('div', { class: 'row-actions' });
      actions.append(h('span', { class: `status ${tone}` }, statusText));
      if (node.sourceUrl) actions.append(h('a', { class: 'btn small', href: node.sourceUrl, target: '_blank', rel: 'noopener noreferrer' }, '打开源站'));
      if (state.meta && state.meta.writeEnabled) {
        actions.append(h('button', { class: 'btn small', type: 'button', onClick: () => rotateFleetToken(node) }, '更新令牌'));
        actions.append(h('button', { class: 'btn small danger', type: 'button', onClick: () => removeFleetNode(node) }, '移除'));
      }
      list.append(h('div', { class: 'row' }, info, actions));
    }
  }
  async function addFleetNode(event) {
    event.preventDefault();
    const name = $('fleetNameInput').value.trim();
    const url = $('fleetUrlInput').value.trim();
    const token = $('fleetTokenInput').value.trim();
    if (!name || !url || !token) { toast('请填写节点名称、只读地址与令牌', true); return; }
    const payload = { op: 'add', name, url, token };
    await runMutation({
      action: 'fleet.add', payload, path: '/api/fleet/node', body: payload,
      title: '确认接入 Fleet 节点',
      extra: `节点：${name}\n地址：${url}\n令牌将加密封存，仅用于只读拉取 /api/meta、/api/stats、/api/alerts、/api/caddy、/api/backups；中心不保存该节点写权限。`,
      okLabel: '确认接入',
      onDone: async (result) => { if (result) { $('fleetForm').reset(); await loadFleet(true); } },
    });
  }
  async function rotateFleetToken(node) {
    const raw = await askForm({
      title: `更新节点令牌：${node.name}`,
      hint: '粘贴该节点新的只读访问令牌（仅更新中心保存的加密令牌，不修改节点自身配置）。',
      placeholder: '新令牌', okLabel: '下一步',
    });
    if (raw === null) return;
    const token = String(raw).trim();
    if (!token) { toast('令牌不能为空', true); return; }
    const payload = { op: 'update', id: node.id, token };
    await runMutation({
      action: 'fleet.update', payload, path: '/api/fleet/node', body: payload,
      title: '确认更新 Fleet 节点令牌', extra: `节点：${node.name}（${node.url}）`, okLabel: '确认更新',
      onDone: async (result) => { if (result) await loadFleet(true); },
    });
  }
  async function removeFleetNode(node) {
    const payload = { op: 'remove', id: node.id };
    await runMutation({
      action: 'fleet.remove', payload, path: '/api/fleet/node', body: payload,
      title: '确认移除 Fleet 节点',
      extra: `节点：${node.name}（${node.url}）\n仅删除中心保存的地址与加密令牌，不影响该节点自身运行。`,
      okLabel: '确认移除',
      onDone: async (result) => { if (result) await loadFleet(false); },
    });
  }
  async function refreshOverviewAll() {
    if (!state.sseActive) await refreshStats();
    if (!hasAuthFor(state.activeHostId)) return;
    await Promise.allSettled([loadAlertsBanner(), loadOverviewServices(), loadFleet(false)]);
  }
  function startTimer() {
    clearInterval(state.timer);
    state.timer = setInterval(() => {
      if (!state.paused && hasAuthFor(state.activeHostId)) refreshOverviewAll();
    }, REFRESH_MS);
  }
  function updatePauseButton() {
    const button = $('pauseBtn');
    button.textContent = state.paused ? '继续刷新' : '暂停刷新';
    button.setAttribute('aria-pressed', String(state.paused));
  }
  function setPaused(paused) {
    state.paused = paused;
    updatePauseButton();
    setLive(state.online);
    if (paused) {
      clearInterval(state.timer);
      state.timer = null;
      stopStatsStream();
      if ($('trendRange').value === 'live') setText('trendNote', '最近 60 秒 · 已暂停实时推送');
      toast('自动刷新已暂停（其他页签操作不受影响）');
    } else {
      toast('自动刷新已恢复');
      if (hasAuthFor(state.activeHostId)) {
        refreshOverviewAll();
        startStatsStream();
        startTimer();
      }
    }
  }
  function updateClock() {
    setText('clock', new Date().toLocaleTimeString('zh-CN', { hour12: false }));
  }

  // ---------- 页签切换 ----------
  // 应用与 Docker 共用同一份商店数据。切换主机后，旧主机的响应一律丢弃。
  let storeData=null, storeFilter='全部', storeQuery='', storeJob='', storeSeq=0;
  const storePorts=new Map();
  const glyphs={
    kuma:'M2 12h5l3-8 4 16 3-8h5',
    homepage:'M3 11l9-8 9 8v10h-6v-7H9v7H3z',
    'it-tools':'M7 7l-5 5 5 5M17 7l5 5-5 5M14 4l-4 16',
    vaultwarden:'M12 2l8 3v6q0 7-8 11-8-4-8-11V5zM9 11l2 2 4-4',
    memos:'M4 3h16v13l-5 5H4zM8 8h8M8 12h6M15 21v-5h5',
    freshrss:'M4 4a16 16 0 0 1 16 16M4 10a10 10 0 0 1 10 10M6 20a2 2 0 1 0 0-4 2 2 0 1 0 0 4',
    stirling:'M6 2h8l5 5v15H6zM14 2v6h5M9 13h7M9 17h5',
    nginx:'M3 4h18v16H3zM3 9h18M8 17v-5l8 5v-5',
    postgres:'M4 6a8 3.5 0 1 1 16 0 8 3.5 0 1 1-16 0v12a8 3.5 0 0 0 16 0V6M4 12a8 3.5 0 0 0 16 0',
    redis:'M2 7l10-5 10 5-10 5z M2 12l10 5 10-5 M2 17l10 5 10-5',
    kanboard:'M3 4h18v16H3z M8 4v16M15 4v16',
    opengist:'M8 6l-6 6 6 6M16 6l6 6-6 6M14 4l-4 16',
    changedetection:'M2 12q10-16 20 0-10 16-20 0 M9 12a3 3 0 1 0 6 0 3 3 0 1 0-6 0',
    actual:'M4 4v16h17M9 16v-5m5 5V5m5 11V9'
  };
  function shopIcon(id) {
    const ns='http://www.w3.org/2000/svg', svg=document.createElementNS(ns,'svg'), path=document.createElementNS(ns,'path');
    svg.setAttribute('viewBox','0 0 24 24'); svg.setAttribute('aria-hidden','true');
    path.setAttribute('d',glyphs[id] || glyphs.memos); svg.append(path);
    return h('span',{class:'shop-icon',dataset:{icon:id}},svg);
  }
  function shopView(docker) {
    const root=$(docker?'dockerShop':'appShop');
    const toolbar=h('div',{class:'shop-bar'});
    const search=h('input',{type:'search',class:'text-input',placeholder:'搜索名称、用途或仓库', 'aria-label':'搜索应用',value:storeQuery});
    const list=h('div',{class:docker?'shop-list shop-images':'shop-list'});
    const filters=h('div',{class:'shop-filters'});
    const note=h('p',{class:'shop-note',role:'status'});
    const check=h('button',{class:'btn',type:'button',onclick:()=>loadShop('all')},'检查 GitHub 版本');
    const retry=h('button',{class:'btn ghost',type:'button',onclick:()=>loadShop()},'刷新状态');
    const head=h('div',{class:'shop-head'},h('div',{},h('span',{class:'eyebrow'},docker?'CONTAINER IMAGES':'APPLICATIONS'),h('h2',{},docker?'Docker 商店':'应用商店')),h('div',{class:'shop-actions'},retry,check));
    const setup=h('div',{class:'shop-help'},h('span',{},'启用独立商店引擎后，即可安装和管理应用。'),h('button',{type:'button',class:'btn primary-sm',onclick:()=>setTab('environment')},'配置运行环境 →'));
    toolbar.append(filters,search);
    root.replaceChildren(head,toolbar,note,setup,list);
    function render() {
      if(!storeData){note.textContent=storeJob || '正在读取应用清单…';list.replaceChildren();return;}
      const {apps,ready,reason,writeEnabled,containers={},busy,arch}=storeData;
      const count=Object.keys(containers).length;
      check.disabled=retry.disabled=Boolean(storeJob);
      setup.hidden=Boolean(ready && writeEnabled);
      const status=ready?(writeEnabled?'可安装':'当前只读')+' · '+arch+' · 已安装 '+count+' 款':reason;
      note.textContent=storeJob || status+(busy?' · 正在操作 '+busy:'')+' · 版本核验结果缓存 1 小时';
      filters.replaceChildren(...['全部','必备','推荐','已安装',...new Set(apps.map(a=>a.category))].map(label=>h('button',{class:'btn '+(label===storeFilter?'on':''),type:'button','aria-pressed':String(label===storeFilter),onclick:()=>{storeFilter=label;render();}},label)));
      const rows=apps.filter(app=>(storeFilter==='全部'||storeFilter===app.group||storeFilter===app.category||(storeFilter==='已安装'&&containers[app.id])) &&
        [app.id,app.name,app.category,app.description,app.repo,app.image].join(' ').toLowerCase().includes(storeQuery.trim().toLowerCase()));
      list.replaceChildren(...rows.map(app=>{
        const row=containers[app.id], running=row?.state==='running';
        const port=row?.port ?? storePorts.get(app.id) ?? app.port;
        const supported=!arch || app.arches.includes(arch);
        const disabled=Boolean(storeJob||busy||!writeEnabled||!ready||(!row&&!supported));
        const portInput=h('input',{value:port,type:'number',min:18000,max:18999,'aria-label':app.name+' 本机端口',disabled:!!row||!!storeJob,
          oninput:e=>storePorts.set(app.id,e.target.value)});
        const title=h('div',{class:'shop-title'},shopIcon(app.id),h('div',{},h('strong',{},app.name),h('small',{},app.category+' · '+app.group)),
          h('span',{class:'shop-state'},row?(running?'运行中':row.state==='exited'?'已停止':row.state):app.tag));
        const detail=h('details',{class:'shop-info'},h('summary',{},'安装详情'),
          h('p',{},app.hint),h('p',{},app.arches.join(' / ')+' · '+(app.live?'在线核验':'内置清单')+' '+app.checked.slice(0,10)),
          h('code',{},app.image+':'+app.tag+'\n'+app.digest),
          h('p',{},app.mounts.length?'持久卷挂载到 '+app.mounts.join('、'):'无持久卷'),
          app.hub?h('a',{href:'https://hub.docker.com/_/'+app.id,target:'_blank',rel:'noopener noreferrer'},'Docker 官方镜像 ↗'):h('a',{href:'https://github.com/'+app.repo+'/releases/tag/'+encodeURIComponent(app.release),target:'_blank',rel:'noopener noreferrer'},'查看 GitHub 发布说明 ↗'));
        const control=h('button',{type:'button',class:'btn '+(row?'':'primary-sm'),disabled,
          onclick:()=>operateShop(app,row,Number(portInput.value))},row?(running?'停止':'启动'):supported?'一键安装':'架构不支持');
        const line=h('div',{class:'shop-foot'},h('label',{},'端口 ',portInput),control);
        const report=h('p',{class:'service-test',role:'status'});
        if(running)line.append(action('检测服务',async e=>{
          const button=e.currentTarget;button.disabled=true;report.textContent='正在检测…';
          try{
            const result=await api('/api/shop/health?id='+encodeURIComponent(app.id));
            report.textContent=result.message;
            report.className=result.reachable?'service-test':'service-test hint warn';
          }catch(err){report.textContent=err.message;}
          finally{button.disabled=false;}
        }));
        if(app.id==='nginx'&&running)line.append(action('发布首页',()=>publishHome(row),false,disabled));
        if(row && !running)line.append(h('button',{type:'button',class:'btn danger',disabled,onclick:()=>operateShop(app,row,port,true)},'移除'));
        return h('article',{class:'shop-item',dataset:{app:app.id}},title,
          h('div',{class:'shop-body'},docker?h('code',{},app.image+':'+app.tag):h('p',{},app.description),
          docker?h('p',{},'127.0.0.1 → '+app.target+'/tcp · '+app.mounts.length+' 个持久卷'):null,
          row?h('p',{},'已装 '+row.tag+(row.digest!==app.digest?' · 可用版本 '+app.tag:'')):null,
          row?h('p',{},'在服务器执行 ',h('code',{},'litepanel forward '+row.port),' 获取隧道命令'):null,
          running?report:null,
          app.warning?h('p',{class:'hint warn'},app.warning):null,detail),line);
      }));
      if (!rows.length)list.append(h('p',{class:'hint'},storeQuery?'未找到匹配的应用。':ready?'暂无商店安装记录。':'连接商店服务后可查看安装记录。'));
    }
    search.addEventListener('input',()=>{storeQuery=search.value;render();});
    return ()=>{search.value=storeQuery;render();};
  }
  const renderAppShop=shopView(false),renderDockerShop=shopView(true);
  function paintShop(){renderAppShop();renderDockerShop();}
  async function loadShop(id) {
    if(storeJob)return;
    const seq=++storeSeq;
    storeJob=id?'正在核对 GitHub 正式版和 GHCR 镜像摘要…':'正在读取商店状态…';
    paintShop();
    try{
      const next=id?await api('/api/shop/check',{method:'POST',body:{id}}):await api('/api/shop');
      if(seq!==storeSeq)return;
      storeData=next;
      if(id)toast(next.apps.some(app=>app.warning)?'部分应用保留了上次核验的版本，请查看提示。':'版本与镜像摘要已核验');
    }catch(e){if(seq===storeSeq){storeData={apps:[],reason:e.message};errorToast(e);}}
    finally{if(seq===storeSeq){storeJob='';paintShop();}}
  }
  async function publishHome(row){
    const seq=storeSeq;
    const html=await askForm({title:'发布 Nginx 首页',hint:'粘贴完整 HTML，最多 32 KiB。确认后覆盖原首页，请事先保存副本。',multiline:true,placeholder:'<!doctype html>…',okLabel:'下一步'});
    if(html===null||seq!==storeSeq)return;
    const payload={id:'nginx',container:row.container,html};
    const confirm=await confirmAction('shop.publish',payload,{title:'发布到 127.0.0.1:'+row.port,okLabel:'覆盖首页'});
    if(!confirm||seq!==storeSeq)return;
    try{const r=await api('/api/shop/action',{method:'POST',body:{op:'publish',payload},confirm});toast(r.message);}
    catch(e){errorToast(e);}
  }
  async function operateShop(app,row,port,remove=false) {
    if(storeJob)return;
    if(!row&&(!Number.isInteger(port)||port<18000||port>18999)){toast('本机端口范围为 18000–18999',true);return;}
    const seq=++storeSeq, id=app.id,op=remove?'remove':!row?'install':row.state==='running'?'stop':'start';
    const verb={start:'启动',stop:'停止',install:'安装',remove:'移除容器并保留数据卷'}[op];
    let submitted=false;
    try{
      storeJob='准备'+verb+' '+app.name+'…';paintShop();
      if(!row){
        const res=await api('/api/shop/check',{method:'POST',body:{id}});
        if(seq!==storeSeq)return;
        storeData=res;
        if(!res.ready||!res.writeEnabled||res.containers?.[id]) throw new Error('商店状态已变化，请刷新。');
        app=res.apps.find(a=>a.id===id);
      }
      const payload=row?{id,container:row.container}:{id,port,tag:app.tag,digest:app.digest};
      if(!row && app.secret){
        payload.password=await askForm({title:'设置 '+app.name+' 密码',secret:true,hint:app.hint+' 请保存密码。使用 16–96 位字母、数字或 _.!@%+=-。',okLabel:'下一步'});
        if(payload.password===null||seq!==storeSeq)return;
      }
      const extra=row?'容器 '+row.container.slice(0,12):[app.warning,app.hint,'仅本机访问，远程使用 SSH 隧道。',
        app.mounts.length?'数据卷路径 '+app.mounts.join('、'):'无持久卷'].filter(Boolean).join('\n');
      const confirm=await confirmAction('shop.'+op,payload,{title:'确认'+verb+' '+app.name,extra,okLabel:'确认'+verb});
      if(!confirm||seq!==storeSeq)return;
      storeJob='正在'+verb+' '+app.name+(row?'…':'，首次拉取镜像可能需要几分钟…');paintShop();
      submitted=true;
      const res=await api('/api/shop/action',{method:'POST',body:{op,payload},confirm});
      if(seq===storeSeq)toast(res.message);
    }catch(e){if(seq===storeSeq)errorToast(e);}
    finally{if(seq===storeSeq){storeJob='';paintShop();if(submitted){await loadShop();refreshRuntime();}}}
  }
  function resetShop(){
    clearTimeout(runtimeTimer);runtimeSeq++;$('runtimeView').replaceChildren();$('engineStatus').replaceChildren();$('summaryStatus').textContent='正在检测应用环境';
    storeSeq++;storeData=null;storeJob='';storeQuery='';storeFilter='全部';storePorts.clear();paintShop();
  }
  $('dockerMarketBtn').addEventListener('click',()=>{
    const visible=$('dockerShop').hidden;
    $('dockerShop').hidden=!visible;
    $('dockerMarketBtn').setAttribute('aria-expanded',String(visible));
    $('dockerMarketBtn').textContent=visible?'收起 Docker 商店':'Docker 商店';
    if(visible)loadShop();
  });

  let runtimeTimer, runtimeSeq=0;
  const icons={
    overview:'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
    environment:'M5 5h14v14H5z M9 9h6v6H9z M9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3',
    templates:'M4 10v10h16V10 M2 10l3-6h14l3 6q-2 4-5 1-2 3-5 0-3 3-5 0-3 3-5-1M10 20v-5h4v5',
    docker:'M12 2 3 7v10l9 5 9-5V7z M3 7l9 5 9-5M12 12v10M7.5 4.5l9 5',
    files:'M2 6a2 2 0 0 1 2-2h6l2 3h8a2 2 0 0 1 2 2v10H2z M2 10h20',
    backups:'M4 10a8 8 0 1 1 1 7M4 5v5h5M12 7v6l4 2',
    sites:'M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0M3 12h18M12 3q-8 9 0 18 8-9 0-18',
    services:'M3 3h18v7H3zM3 14h18v7H3zM7 6.5h2M7 17.5h2',
    audit:'M5 3h14v18H5zM9 8h6M9 12h6M9 16h4',
    settings:'M3 6h4m4 0h10M3 12h11m4 0h3M3 18h4m4 0h10M7 4h4v4H7zM14 10h4v4h-4zM7 16h4v4H7z'
  };
  function icon(d){
    const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg'),p=document.createElementNS(ns,'path');
    svg.setAttribute('viewBox','0 0 24 24'); svg.setAttribute('aria-hidden','true');
    p.setAttribute('d',d); svg.append(p); return svg;
  }
  document.querySelectorAll('#tabs .tab').forEach(t=>t.prepend(icon(icons[t.dataset.tab])));
  document.querySelectorAll('[data-open]').forEach(t=>t.onclick=()=>setTab(t.dataset.open));
  const goShop=(installed=false)=>{
    storeFilter=installed?'已安装':'全部';storeQuery='';paintShop();setTab('templates');
  };
  function action(text,onclick,primary=false,disabled=false){
    return h('button',{type:'button',class:'btn '+(primary?'primary-sm':''),onclick,disabled},text);
  }
  async function provision(){
    const epoch=state.epoch;
    const body={engine:'rootless'};
    const confirm=await confirmAction('environment.install',body,{title:'安装商店运行环境',extra:'仅用于 Debian 13。将下载经摘要校验的 Docker 和 RootlessKit，通过 APT 补齐依赖，创建 litepanel-shop 用户并配置开机启动。容器只绑定回环地址。',okLabel:'开始安装'});
    if(!confirm || epoch!==state.epoch)return;
    try{
      await api('/api/environment',{method:'POST',body,confirm});
      if(epoch===state.epoch){ toast('任务已提交，可离开此页');refreshRuntime(); }
    }catch(e){if(epoch===state.epoch)errorToast(e);}
  }
  async function refreshRuntime(){
    clearTimeout(runtimeTimer);
    const seq=++runtimeSeq;
    const view=$('runtimeView');
    if(!view.childElementCount)view.textContent='正在检查主机和运行环境…';
    try{
      const [env,shop]=await Promise.all([api('/api/environment'),api('/api/shop')]);
      if(seq!==runtimeSeq)return;
      const rows=Object.entries(shop.containers||{});
      const ready=shop.ready, working=env.status==='running'&&!ready;
      const apps=shop.apps||[], installed=rows.length, running=rows.filter(([,v])=>v.state==='running').length;
      const status=ready?'已连接':working?'安装中':env.status==='failed'?'安装失败':env.status==='done'?'连接异常':env.available?'待安装':'未连接';
      const detail=ready?'已安装 '+installed+' 个应用，运行中 '+running+' 个':working?env.detail:
        !env.compatible?'自动配置支持 Debian 13 的 x64 和 ARM64 主机。其他系统可手动连接商店服务。':
        !env.enabled?'请使用一键脚本的 --enable-shop 参数启用独立商店权限。':
        !env.available?'检查 litepanel-setup.path 是否启动，确认运行目录权限。':
        env.status==='failed'?'失败阶段 · '+env.detail:env.status==='done'?shop.reason:'独立用户运行，保留系统已有 Docker 和容器。';
      $('summaryStatus').textContent='商店引擎'+status+'  ·  '+apps.length+' 款应用'+(ready?'  ·  '+running+' 个运行中':'');
      const jump=()=>ready?goShop(true):setTab('environment');
      const mainAction=ready?action('打开应用商店',()=>goShop(),true):
        action(working?'正在安装…':env.status==='failed'||env.status==='done'?'重试安装':'安装 Docker',provision,true,working||!env.available);
      const unit=(name,key,desc,tag,button)=>h('article',{class:'runtime-unit'},
        icon(icons[key]),h('div',{},h('strong',{},name),h('p',{},desc)),h('span',{class:'state-tag'},tag),button);
      const help=env.status==='failed'||env.status==='done'?'journalctl -u litepanel-setup.service -u litepanel-shop.service -n 60 --no-pager':
        !env.enabled&&env.compatible?'bash <(curl -fsSL https://raw.githubusercontent.com/yunshancangcang/LitePanel/main/install.sh) --enable-shop':'';
      view.replaceChildren(h('section',{class:'card runtime-card'},
        h('div',{class:'card-head'},h('h2',{},env.os+' · '+env.arch),action('重新检测',refreshRuntime)),
        unit('面板运行时','environment','Node.js '+env.node,'运行中'),
        unit('Rootless Docker','docker',detail,status,mainAction),
          unit('应用商店','templates',apps.length+' 个应用 · 版本与镜像摘要核验',ready&&shop.writeEnabled?'可安装':'可浏览',action('浏览应用',()=>goShop())),
        !ready&&help?h('pre',{class:'setup-hint'},help):null),
        h('section',{class:'card runtime-card'},h('div',{class:'card-head'},h('h2',{},'常用环境')),
          h('div',{class:'stacks'},apps.filter(a=>a.hub).map(a=>h('div',{},shopIcon(a.id),h('strong',{},a.name),h('small',{},a.tag),
            action(shop.containers?.[a.id]?'管理':'去安装',()=>{goShop();storeQuery=a.id;paintShop();},false,!ready))))),
        h('section',{class:'card runtime-card'},h('div',{class:'card-head'},h('h2',{},'商店容器'),action('管理应用',()=>goShop(true))),
          rows.length?rows.map(([id,c])=>unit(apps.find(a=>a.id===id)?.name||id,'services','127.0.0.1:'+c.port+' · '+c.tag,c.state==='running'?'运行中':'已停止',action('管理',()=>{goShop(true);storeQuery=id;paintShop();}))):
            h('p',{class:'hint'},ready?'尚未安装应用。进入应用商店选择服务。':'引擎连接后可以查看容器及端口。')));
      $('engineStatus').replaceChildren(unit('商店引擎 · '+status,'docker',detail,ready?'Rootless':'Docker',action(ready?'已安装应用':'配置运行环境',jump,true)));
      if(working)runtimeTimer=setTimeout(refreshRuntime,3000);
      if(ready && !storeData?.ready && ['templates','docker'].includes(state.tab))loadShop();
    }catch(e){
      if(seq!==runtimeSeq)return;
      $('summaryStatus').textContent='未能获取运行环境';
      view.replaceChildren(h('p',{class:'hint error'},e.message),action('重新检测',refreshRuntime));
    }
  }

  function setTab(tab) {
    if (!TABS.includes(tab)) tab = 'overview';
    state.tab = tab;
    $('pageTitle').textContent=document.querySelector('#tabs [data-tab="'+tab+'"]').textContent;
    window.scrollTo({top:0});
    try { sessionStorage.setItem(TAB_KEY, tab); } catch { /* 忽略 */ }
    document.querySelectorAll('#tabs .tab').forEach((button) => {
      const active = button.dataset.tab === tab;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    document.querySelectorAll('[data-panel]').forEach((panel) => {
      panel.hidden = panel.dataset.panel !== tab;
    });
    if (state.meta && hasAuthFor(state.activeHostId)) loadTab(tab);
  }
  function loadTab(tab) {
    switch (tab) {
      case 'environment': refreshRuntime(); break;
      case 'files': loadFiles(); loadTrash(); break;
      case 'backups': loadBackups(); break;
      case 'services': loadServices(); break;
      case 'docker': refreshRuntime(); loadDocker(); loadCompose(); if(!$('dockerShop').hidden)loadShop(); break;
      case 'sites': loadCaddy(); loadStaticSites(); break;
      case 'templates': refreshRuntime(); loadShop(); loadTemplates(); break;
      case 'audit': loadAudit(true); break;
      case 'settings': loadSettings(); break;
      case 'overview':
      default:
        refreshRuntime();
        loadAlertsBanner();
        loadOverviewServices();
        loadReport();
        if (!state.fleet || !state.fleet.lastPollAt) loadFleet(true);
        else loadFleet(false);
        break;
    }
  }

  // ---------- 文件管理 ----------
  function renderCrumbs(pathValue) {
    $('fileDirChip').textContent = pathValue ? `/${pathValue}` : '根目录';
    $('fileRootBtn').classList.toggle('on', !pathValue);
    const wrap = $('fileCrumbs');
    wrap.replaceChildren();
    if (!pathValue) return;
    const segments = pathValue.split('/');
    let acc = '';
    segments.forEach((segment, index) => {
      acc = acc ? `${acc}/${segment}` : segment;
      const target = acc;
      wrap.append(h('span', { class: 'crumb-sep' }, '/'));
      if (index === segments.length - 1) wrap.append(h('span', { class: 'crumb current' }, segment));
      else wrap.append(h('button', { class: 'crumb', type: 'button', onClick: () => loadFiles(target) }, segment));
    });
  }
  function fileSelectable(entry) {
    return entry.type === 'dir' || entry.type === 'file';
  }
  function updateFileSelection() {
    const selected = [...state.fileSelected];
    setText('fileSelectionChip', `已选 ${selected.length} 项`);
    const selectable = state.fileEntries.filter(fileSelectable);
    const allSelected = selectable.length > 0 && selectable.every((entry) => state.fileSelected.has(entry.path));
    const button = $('fileSelectAllBtn');
    if (button) button.textContent = allSelected ? '取消全选' : '全选';
  }
  function toggleFileSelected(path, checked) {
    if (checked) state.fileSelected.add(path);
    else state.fileSelected.delete(path);
    updateFileSelection();
  }
  function renderFileRow(entry) {
    const isDir = entry.type === 'dir';
    const isFile = entry.type === 'file';
    const selectable = fileSelectable(entry);
    const typeLabel = { dir: '文件夹', file: '文件', link: '符号链接（禁止访问）', other: '特殊文件（不支持）' }[entry.type] || '未知';
    const metaText = `${typeLabel}${isFile ? ` · ${fmtBytes(entry.size)}` : ''}${entry.mtime ? ` · ${fmtDateTime(entry.mtime)}` : ''}`;
    const info = h('div', { class: 'row-info' },
      h('div', { class: 'row-title' }, entry.name),
      h('p', { class: 'row-sub' }, metaText),
    );
    const actions = h('div', { class: 'row-actions' });
    if (isDir) actions.append(h('button', { class: 'btn small', type: 'button', onClick: () => loadFiles(entry.path) }, '打开'));
    if (isFile) {
      actions.append(h('button', { class: 'btn small', type: 'button', onClick: () => downloadFile(entry.path) }, '下载'));
      actions.append(h('button', { class: 'btn small', type: 'button', onClick: () => editFile(entry.path) }, '编辑'));
    }
    if (selectable) {
      actions.append(h('button', { class: 'btn small', type: 'button', onClick: () => renameFileEntry(entry) }, '重命名'));
      if (isFile) actions.append(h('button', { class: 'btn small', type: 'button', onClick: () => copyFileEntry(entry) }, '复制到…'));
      actions.append(h('button', { class: 'btn small', type: 'button', onClick: () => moveFileEntry(entry) }, '移动到…'));
      actions.append(h('button', { class: 'btn small danger', type: 'button', onClick: () => deleteFileEntry(entry) }, '删除'));
    }
    const children = [];
    if (selectable) {
      const box = h('input', { type: 'checkbox', class: 'file-check', 'aria-label': `选择 ${entry.name}` });
      box.checked = state.fileSelected.has(entry.path);
      box.addEventListener('change', () => toggleFileSelected(entry.path, box.checked));
      children.push(box);
    }
    children.push(info, actions);
    const row = h('div', { class: `row${isDir ? ' clickable' : ''}` }, ...children);
    if (isDir) row.addEventListener('dblclick', () => loadFiles(entry.path));
    return row;
  }
  function renderFiles(data) {
    renderCrumbs(data.path);
    updateFileSelection();
    const hint = $('fileHint');
    const readonlyText = state.meta && !state.meta.writeEnabled ? ' 当前为只读模式（PANEL_ENABLE_WRITES 未开启），写入/上传/删除会被服务端拒绝。' : '';
    if (data.entries.length) {
      hint.textContent = `共 ${data.entries.length} 项${data.truncated ? `（仅显示前 ${data.entries.length} 项，共 ${data.total} 项）` : ''}。双击文件夹可进入；勾选后可批量打包下载、移动或删除到回收站。${readonlyText}`;
      hint.classList.toggle('warn', Boolean(data.truncated) || Boolean(readonlyText));
    } else {
      hint.textContent = `此目录为空。${readonlyText}`;
      hint.classList.toggle('warn', Boolean(readonlyText));
    }
    const list = $('fileList');
    list.replaceChildren();
    if (!data.entries.length) {
      list.append(h('div', { class: 'empty' }, '此目录为空，可新建文件 / 文件夹或上传文件。'));
      return;
    }
    for (const entry of data.entries) list.append(renderFileRow(entry));
  }
  async function loadFiles(dirPath = state.fileDir) {
    const hostId = state.activeHostId;
    try {
      const data = await api(`/api/files?path=${encodeURIComponent(dirPath || '')}`);
      if (hostId !== state.activeHostId) return;
      state.fileDir = data.path;
      state.fileEntries = data.entries;
      state.fileSelected = new Set();
      renderFiles(data);
    } catch (error) {
      errorToast(error);
    }
  }
  // 携带当前鉴权方式（会话 Cookie 或 Bearer 令牌）下载二进制响应；也用于审计导出。
  async function downloadApi(path, fallbackName) {
    const profile = activeHost();
    const useSession = hasSessionFor(profile.id);
    const token = getToken(profile.id);
    if (!useSession && !token) { showGate(); return; }
    const headers = { Accept: '*/*' };
    if (!useSession) headers.Authorization = `Bearer ${token}`;
    try {
      const response = await fetch(joinBase(profile.base, path), {
        headers, cache: 'no-store', credentials: useSession ? 'same-origin' : 'omit', mode: useSession ? 'same-origin' : 'cors',
      });
      if (response.status === 401) {
        if (useSession) { state.session = null; showGate('会话已失效，请重新登录或输入令牌。'); }
        else handleUnauthorized(profile.id);
        throw new UnauthorizedError('未授权');
      }
      if (!response.ok) {
        let message = `下载失败（HTTP ${response.status}）`;
        try { const data = await response.json(); if (data?.error) message = data.error; } catch { /* 忽略 */ }
        throw new Error(message);
      }
      const disposition = response.headers.get('content-disposition') || '';
      const matched = /filename="([^"]+)"/.exec(disposition);
      const filename = matched ? matched[1] : fallbackName;
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      toast(`已开始下载：${filename}`);
    } catch (error) {
      if (!(error instanceof UnauthorizedError)) toast(error.message || '下载失败', true);
    }
  }
  async function downloadFile(rel) {
    await downloadApi(`/api/files/download?path=${encodeURIComponent(rel)}`, rel.split('/').pop() || 'download');
  }
  async function editFile(relPath) {
    let data;
    try {
      data = await api(`/api/files/read?path=${encodeURIComponent(relPath)}`);
    } catch (error) { errorToast(error); return; }
    if (data.tooLarge) { toast(`文件超过在线编辑上限（${fmtBytes(data.size)}），请下载后编辑`, true); return; }
    if (data.binary) { toast('二进制文件不支持在线编辑，请下载后处理', true); return; }
    let content = data.content;
    let sha = data.sha256;
    for (;;) {
      const value = await askForm({
        title: `编辑文件：${relPath}`,
        hint: '保存时会要求二次确认；若文件已被其他程序修改会提示冲突，不会静默覆盖。',
        multiline: true, value: content, okLabel: '保存',
      });
      if (value === null) return;
      const token = await confirmAction('files.write', { path: relPath }, { title: '确认保存文件', extra: relPath, okLabel: '确认保存' });
      if (!token) { content = value; continue; }
      try {
        const result = await api('/api/files/write', { method: 'PUT', body: { path: relPath, content: value, sha256: sha }, confirm: token });
        toast(result.message || '已保存');
        await loadFiles(state.fileDir);
        return;
      } catch (error) {
        if (error instanceof UnauthorizedError) return;
        toast(error.message || '保存失败', true);
        if (error.code !== 'CONFLICT') { content = value; continue; }
        const reload = await askConfirm({
          title: '文件已被修改',
          summary: '该文件在编辑期间已被其他程序修改。点击“重新加载”将放弃当前修改并加载最新内容；点击“取消”放弃本次保存。',
          okLabel: '重新加载',
        });
        if (!reload) return;
        try {
          const latest = await api(`/api/files/read?path=${encodeURIComponent(relPath)}`);
          if (latest.binary || latest.tooLarge) { toast('最新文件已无法在线编辑', true); return; }
          content = latest.content;
          sha = latest.sha256;
        } catch (readError) { errorToast(readError); return; }
      }
    }
  }
  function fileNameFromInput(raw) {
    const name = String(raw ?? '').trim();
    if (!name) { toast('名称不能为空', true); return null; }
    if (name.includes('/') || name.includes('\\') || name === '.' || name === '..' || /[\u0000-\u001f\u007f:*?"<>|]/.test(name)) {
      toast('名称包含非法字符（不能包含斜杠、冒号、星号等）', true);
      return null;
    }
    return name;
  }
  async function createFile() {
    const rawName = await askForm({ title: '新建文件', hint: `创建位置：${state.fileDir ? `/${state.fileDir}` : '受限文件根目录'}`, placeholder: '例如 notes.txt', okLabel: '下一步' });
    if (rawName === null) return;
    const name = fileNameFromInput(rawName);
    if (!name) return;
    const relPath = state.fileDir ? `${state.fileDir}/${name}` : name;
    let content = '';
    for (;;) {
      const value = await askForm({ title: `新建文件：${relPath}`, hint: '填写初始内容（可留空）。若同名文件已存在，服务端会拒绝覆盖。', multiline: true, value: content, okLabel: '创建' });
      if (value === null) return;
      const token = await confirmAction('files.write', { path: relPath }, { title: '确认新建文件', extra: relPath, okLabel: '确认创建' });
      if (!token) { content = value; continue; }
      try {
        const result = await api('/api/files/write', { method: 'PUT', body: { path: relPath, content: value, createOnly: true }, confirm: token });
        toast(result.message || '已创建文件');
        await loadFiles(state.fileDir);
        return;
      } catch (error) {
        if (error instanceof UnauthorizedError) return;
        toast(error.message || '创建失败', true);
        if (error.status === 409) return;
        content = value;
      }
    }
  }
  async function createDirectory() {
    const rawName = await askForm({ title: '新建文件夹', hint: `创建位置：${state.fileDir ? `/${state.fileDir}` : '受限文件根目录'}`, placeholder: '例如 assets', okLabel: '下一步' });
    if (rawName === null) return;
    const name = fileNameFromInput(rawName);
    if (!name) return;
    const relPath = state.fileDir ? `${state.fileDir}/${name}` : name;
    await runMutation({
      action: 'files.mkdir', payload: { path: relPath }, path: '/api/files/mkdir', body: { path: relPath },
      title: '确认新建文件夹', extra: relPath, okLabel: '确认创建',
      onDone: async (result) => { if (result) await loadFiles(state.fileDir); },
    });
  }
  // 删除统一移入回收站：文件走 /api/files/delete（兼容旧语义），文件夹走 /api/files/trash（递归）。
  async function deleteFileEntry(entry, { silent = false } = {}) {
    const isDir = entry.type === 'dir';
    const action = isDir ? 'files.trash' : 'files.delete';
    const path = isDir ? '/api/files/trash' : '/api/files/delete';
    const payload = { path: entry.path };
    const result = await runMutation({
      action, payload, path, body: payload,
      title: '确认删除到回收站',
      extra: `${isDir ? '文件夹（含其中全部内容）' : '文件'}：${entry.path}\n删除后移入回收站，可在保留期内恢复；回收站内也可永久删除。`,
      okLabel: '移入回收站',
      onDone: silent ? undefined : async (done) => { if (done) { await loadFiles(state.fileDir); await loadTrash(); } },
    });
    return Boolean(result);
  }
  async function renameFileEntry(entry) {
    const raw = await askForm({
      title: `重命名：${entry.name}`, hint: `所在目录：/${entry.path.split('/').slice(0, -1).join('/') || ''}（不覆盖同目录已有目标）`,
      value: entry.name, okLabel: '下一步',
    });
    if (raw === null) return;
    const name = fileNameFromInput(raw);
    if (!name) return;
    const payload = { path: entry.path, name };
    await runMutation({
      action: 'files.rename', payload, path: '/api/files/rename', body: payload,
      title: '确认重命名', extra: `${entry.path} → ${name}`, okLabel: '确认重命名',
      onDone: async (result) => { if (result) await loadFiles(state.fileDir); },
    });
  }
  async function moveFileEntry(entry) {
    const raw = await askForm({
      title: `移动：${entry.name}`, hint: '填写目标目录（相对受限文件根目录；留空表示根目录）；目标目录必须已存在，且不覆盖已有同名项。',
      value: state.fileDir, placeholder: '例如 archive/2026 或留空', okLabel: '下一步',
    });
    if (raw === null) return;
    const to = String(raw).trim().replace(/^\/+|\/+$/g, '');
    const payload = { path: entry.path, to };
    await runMutation({
      action: 'files.move', payload, path: '/api/files/move', body: payload,
      title: '确认移动', extra: `${entry.path} → 目录 ${to ? `/${to}` : '（根目录）'}`, okLabel: '确认移动',
      onDone: async (result) => { if (result) await loadFiles(state.fileDir); },
    });
  }
  async function copyFileEntry(entry) {
    const raw = await askForm({
      title: `复制：${entry.name}`, hint: '填写目标目录（相对受限文件根目录；留空表示根目录）；目标目录必须已存在，且不覆盖已有同名项。',
      value: state.fileDir, placeholder: '例如 backup 或留空', okLabel: '下一步',
    });
    if (raw === null) return;
    const to = String(raw).trim().replace(/^\/+|\/+$/g, '');
    const payload = { path: entry.path, to };
    await runMutation({
      action: 'files.copy', payload, path: '/api/files/copy', body: payload,
      title: '确认复制', extra: `${entry.path} → 目录 ${to ? `/${to}` : '（根目录）'}`, okLabel: '确认复制',
      onDone: async (result) => { if (result) await loadFiles(state.fileDir); },
    });
  }
  function selectAllFiles() {
    const selectable = state.fileEntries.filter(fileSelectable);
    const allSelected = selectable.length > 0 && selectable.every((entry) => state.fileSelected.has(entry.path));
    state.fileSelected = allSelected ? new Set() : new Set(selectable.map((entry) => entry.path));
    renderFiles({ path: state.fileDir, entries: state.fileEntries, truncated: false, total: state.fileEntries.length });
  }
  async function zipSelectedFiles() {
    const paths = state.fileEntries.filter((entry) => fileSelectable(entry) && state.fileSelected.has(entry.path)).map((entry) => entry.path);
    if (!paths.length) { toast('请先勾选要打包下载的文件或文件夹', true); return; }
    const query = paths.map((item) => `path=${encodeURIComponent(item)}`).join('&');
    await downloadApi(`/api/files/zip?${query}`, 'litepanel-files.zip');
  }
  async function moveSelectedFiles() {
    const entries = state.fileEntries.filter((entry) => fileSelectable(entry) && state.fileSelected.has(entry.path));
    if (!entries.length) { toast('请先勾选要移动的文件或文件夹', true); return; }
    const raw = await askForm({
      title: `批量移动 ${entries.length} 项`, hint: '填写目标目录（相对受限文件根目录；留空表示根目录）；目标目录必须已存在，且不覆盖已有同名项。每一项都会单独确认并记入审计。',
      value: '', placeholder: '例如 archive/2026 或留空', okLabel: '下一步',
    });
    if (raw === null) return;
    const to = String(raw).trim().replace(/^\/+|\/+$/g, '');
    let moved = 0;
    for (const entry of entries) {
      const payload = { path: entry.path, to };
      const result = await runMutation({
        action: 'files.move', payload, path: '/api/files/move', body: payload,
        title: `确认移动（${moved + 1}/${entries.length}）`, extra: `${entry.path} → 目录 ${to ? `/${to}` : '（根目录）'}`, okLabel: '确认移动',
      });
      if (result) moved += 1;
    }
    await loadFiles(state.fileDir);
    if (moved) toast(`已移动 ${moved} 项`);
  }
  async function deleteSelectedFiles() {
    const entries = state.fileEntries.filter((entry) => fileSelectable(entry) && state.fileSelected.has(entry.path));
    if (!entries.length) { toast('请先勾选要删除的文件或文件夹', true); return; }
    const ok = await askConfirm({
      title: `批量删除到回收站（${entries.length} 项）`,
      summary: '将对下列每一项单独执行授权确认并移入回收站（保留期内可恢复）：',
      extra: entries.map((entry) => `/${entry.path}`).join('\n'),
      okLabel: '开始逐项确认',
    });
    if (!ok) { toast('已取消操作'); return; }
    let removed = 0;
    for (const entry of entries) {
      if (await deleteFileEntry(entry, { silent: true })) removed += 1;
    }
    await loadFiles(state.fileDir);
    await loadTrash();
    if (removed) toast(`已移入回收站 ${removed} 项`);
  }
  async function uploadFiles(fileList) {
    const files = [...fileList];
    if (!files.length) return;
    const dir = state.fileDir;
    let uploaded = 0;
    for (const file of files) {
      if (state.meta && file.size > state.meta.limits.maxUploadBytes) {
        toast(`文件超过上传上限（${Math.floor(state.meta.limits.maxUploadBytes / 1024 / 1024)} MB）：${file.name}`, true);
        continue;
      }
      const name = file.name;
      const token = await confirmAction('files.upload', { path: dir, name }, {
        title: '确认上传文件',
        extra: `目标：${dir ? `/${dir}` : '根目录'}/${name}\n大小：${fmtBytes(file.size)}`,
        okLabel: '确认上传',
      });
      if (!token) continue;
      try {
        const buffer = await file.arrayBuffer();
        const query = `path=${encodeURIComponent(dir)}&name=${encodeURIComponent(name)}`;
        const result = await api(`/api/files/upload?${query}`, { method: 'POST', raw: true, body: buffer, confirm: token });
        toast(result.message || `已上传：${name}`);
        uploaded += 1;
      } catch (error) {
        if (error instanceof UnauthorizedError) return;
        toast(error.message || `上传失败：${name}`, true);
      }
    }
    if (uploaded || files.length) await loadFiles(dir);
  }

  // ---------- 回收站 ----------
  function renderTrash(data) {
    const list = $('trashList');
    list.replaceChildren();
    const items = Array.isArray(data?.items) ? data.items : [];
    setText('trashCount', `${data?.count ?? items.length} 项 · ${fmtBytes(data?.usedBytes || 0)} / ${fmtBytes(data?.maxBytes || 0)}`);
    setText('trashNote', `回收站保留 ${data?.retentionDays ?? '—'} 天（上限 ${data?.maxEntries ?? '—'} 项）；过期条目在下次删除或「清理过期」时永久移除；仅普通文件与目录，拒绝符号链接。`);
    if (!items.length) {
      list.append(h('div', { class: 'empty' }, '回收站为空。'));
      return;
    }
    for (const item of items) {
      const info = h('div', { class: 'row-info' },
        h('div', { class: 'row-title' }, `/${item.path}`),
        h('p', { class: 'row-sub' }, `${item.type === 'dir' ? '文件夹' : '文件'} · ${fmtBytes(item.size)}${item.type === 'dir' ? ` · ${item.entries} 项` : ''} · 删除于 ${fmtDateTime(item.deletedAt)} · ${item.expired ? '已过期' : `剩余 ${item.daysLeft} 天`}（到期 ${fmtDateTime(item.expiresAt)}）`),
      );
      const actions = h('div', { class: 'row-actions' });
      if (item.expired) actions.append(h('span', { class: 'status warn' }, '已过期'));
      if (state.meta && state.meta.writeEnabled) {
        actions.append(h('button', { class: 'btn small', type: 'button', onClick: () => restoreTrashItem(item) }, '恢复'));
        actions.append(h('button', { class: 'btn small danger', type: 'button', onClick: () => purgeTrashItem(item) }, '永久删除'));
      }
      list.append(h('div', { class: 'row' }, info, actions));
    }
  }
  async function loadTrash() {
    const hostId = state.activeHostId;
    try {
      const data = await api('/api/trash');
      if (hostId !== state.activeHostId) return;
      state.trash = data;
      renderTrash(data);
    } catch (error) { errorToast(error); }
  }
  async function restoreTrashItem(item) {
    const payload = { id: item.id };
    await runMutation({
      action: 'files.restore', payload, path: '/api/trash/restore', body: payload,
      title: '确认从回收站恢复', extra: `原路径：/${item.path}\n若原路径已存在同名项，恢复会被拒绝而不会覆盖。`, okLabel: '确认恢复',
      onDone: async (result) => { if (result) { await loadTrash(); await loadFiles(state.fileDir); } },
    });
  }
  async function purgeTrashItem(item) {
    const payload = { id: item.id };
    await runMutation({
      action: 'files.purge', payload, path: '/api/trash/purge', body: payload,
      title: '确认永久删除', extra: `/${item.path}（${fmtBytes(item.size)}）\n永久删除后不可恢复。`, okLabel: '永久删除',
      onDone: async (result) => { if (result) await loadTrash(); },
    });
  }
  async function emptyTrash() {
    await runMutation({
      action: 'files.trash.empty', payload: {}, path: '/api/trash/empty', body: {},
      title: '确认清空回收站', extra: '将永久删除回收站中的全部条目，不可恢复。', okLabel: '清空回收站',
      onDone: async (result) => { if (result) await loadTrash(); },
    });
  }
  async function pruneTrash() {
    await runMutation({
      action: 'files.trash.prune', payload: {}, path: '/api/trash/prune', body: {},
      title: '确认清理过期回收站条目', extra: '将永久删除回收站中已超过保留期的条目，未过期条目不受影响。', okLabel: '清理过期',
      onDone: async (result) => { if (result) await loadTrash(); },
    });
  }

  // ---------- 备份与恢复 ----------
  function renderBackups(data) {
    const list = $('backupList');
    list.replaceChildren();
    if (!data.backups.length) {
      list.append(h('div', { class: 'empty' }, '还没有备份。可在上方创建一次备份，或启用下方定时备份计划。'));
    }
    for (const item of data.backups) {
      const kindLabel = item.kind === 'sqlite' ? 'SQLite 数据库' : '文件目录';
      const tags = [h('span', { class: 'status dir' }, kindLabel)];
      if (item.encrypted) tags.push(h('span', { class: 'status active' }, 'AES-256-GCM 加密'));
      if (item.remoteSyncedAt) tags.push(h('span', { class: 'status active' }, '已同步异地'));
      const digest = typeof item.sha256 === 'string' && item.sha256 ? ` · SHA-256 ${item.sha256.slice(0, 12)}…` : '';
      const info = h('div', { class: 'row-info' },
        h('div', { class: 'row-title' }, item.id, ' ', ...tags),
        h('p', { class: 'row-sub' }, `来源：${item.source || '（整个受限目录）'} · ${item.files} 个文件 · 归档 ${fmtBytes(item.bytes)} · ${fmtDateTime(item.createdAt)}${digest}${item.remoteSyncedAt ? ` · 异地校验 ${fmtDateTime(item.remoteSyncedAt)}` : ''}`),
      );
      const actions = h('div', { class: 'row-actions' },
        h('button', { class: 'btn small', type: 'button', onClick: () => drillBackup(item) }, '恢复演练'),
        h('button', { class: 'btn small', type: 'button', onClick: () => restoreBackup(item) }, '恢复'),
        h('button', { class: 'btn small danger', type: 'button', onClick: () => deleteBackup(item) }, '删除'),
      );
      list.append(h('div', { class: 'row' }, info, actions));
    }
    const drills = Array.isArray(data.drills) ? data.drills : [];
    const drillNote = $('drillNote');
    const lastDrill = drills[0];
    drillNote.textContent = lastDrill
      ? `最近演练：${lastDrill.ok ? '成功' : '失败'} · ${fmtDateTime(lastDrill.at)} · 备份 ${lastDrill.id}${lastDrill.error ? `（${lastDrill.error}）` : ''}`
      : '尚无演练记录。建议每周至少对一份备份执行恢复演练。';
    drillNote.className = lastDrill && !lastDrill.ok ? 'hint error' : 'hint';
    const drillList = $('drillList');
    drillList.replaceChildren();
    for (const item of drills) {
      drillList.append(h('div', { class: 'row' },
        h('div', { class: 'row-info' },
          h('div', { class: 'row-title' }, item.id, ' ', h('span', { class: `status ${item.ok ? 'active' : 'failed'}` }, item.ok ? '演练成功' : '演练失败')),
          h('p', { class: 'row-sub' }, `${fmtDateTime(item.at)} · ${item.kind === 'sqlite' ? 'SQLite' : '文件'} · ${item.ok ? `复核 ${item.files} 个文件 · ${fmtBytes(item.bytes)} · ${item.durationMs} ms` : item.error}${item.encrypted ? ' · 加密备份' : ''}`),
        ),
      ));
    }
    const enc = data.encryption || {};
    const remote = data.remote || {};
    const protection = $('backupProtectionNote');
    const protections = [
      enc.configured ? '加密密钥文件已配置（PANEL_BACKUP_KEY_FILE）' : '未配置加密密钥文件（PANEL_BACKUP_KEY_FILE），无法创建加密备份',
      remote.configured
        ? `异地目录已配置（PANEL_BACKUP_REMOTE_DIR），远端 ${Array.isArray(remote.backups) ? remote.backups.length : 0} 份${remote.error ? `，但读取失败：${remote.error}` : ''}`
        : '未配置异地目录（PANEL_BACKUP_REMOTE_DIR）',
    ];
    protection.textContent = `${protections.join('；')}。`;
    protection.className = remote.error ? 'hint error' : 'hint';
    const snapList = $('snapshotList');
    snapList.replaceChildren();
    const snapshots = Array.isArray(data.snapshots) ? data.snapshots : [];
    if (!snapshots.length) {
      snapList.append(h('div', { class: 'empty' }, '暂无恢复前快照。每次恢复前会自动保存目标文件的当前状态，可一键回退。'));
    }
    for (const snap of snapshots) {
      const count = Array.isArray(snap.entries) ? snap.entries.length : 0;
      const existing = Array.isArray(snap.entries) ? snap.entries.filter((entry) => entry.existed).length : 0;
      const info = h('div', { class: 'row-info' },
        h('div', { class: 'row-title' }, snap.id, ' ', h('span', { class: 'status dir' }, snap.reason === 'pre-rollback' ? '回退前安全快照' : '恢复前快照')),
        h('p', { class: 'row-sub' }, `${fmtDateTime(snap.createdAt)} · 记录 ${count} 个路径（原有 ${existing} 个文件） · ${fmtBytes(snap.totalBytes || 0)}${snap.backupId ? ` · 关联备份 ${snap.backupId}` : ''}`),
      );
      const actions = h('div', { class: 'row-actions' },
        h('button', { class: 'btn small', type: 'button', onClick: () => rollbackSnapshot(snap) }, '回退到此快照'),
      );
      snapList.append(h('div', { class: 'row' }, info, actions));
    }
    const schedule = data.schedule;
    $('schedEnabled').checked = Boolean(schedule.enabled);
    $('schedKind').value = schedule.kind;
    $('schedPath').value = schedule.path || '';
    $('schedInterval').value = schedule.intervalHours;
    $('schedRetention').value = schedule.retention;
    $('schedEncrypt').checked = Boolean(schedule.encrypt);
    $('schedRemote').checked = Boolean(schedule.remote);
    $('schedRemoteRetention').value = schedule.remoteRetention ?? 7;
    const st = data.state || {};
    const parts = [];
    if (!schedule.enabled) parts.push('定时备份未启用。');
    else parts.push(`计划：每 ${schedule.intervalHours} 小时执行一次，本地保留最近 ${schedule.retention} 份${schedule.encrypt ? '，启用 AES-256-GCM 加密' : ''}${schedule.remote ? `，上传异地并保留 ${schedule.remoteRetention ?? 7} 份（远端失败不清理本地）` : ''}。`);
    if (st.lastRunAt) parts.push(`上次尝试：${fmtDateTime(st.lastRunAt)}（${st.lastStatus === 'ok' ? `成功：${st.lastId}` : `失败：${st.lastError || '未知错误'}`}）。`);
    else parts.push('尚未执行过定时备份。');
    if (st.lastRemoteAt) parts.push(`上次异地同步：${fmtDateTime(st.lastRemoteAt)}（${st.lastRemoteStatus === 'ok' ? '成功' : `失败：${st.lastRemoteError || '未知错误'}`}）。`);
    if (st.nextRunAt) parts.push(`下次计划：${fmtDateTime(st.nextRunAt)}。`);
    const stateEl = $('schedState');
    stateEl.textContent = parts.join(' ');
    stateEl.classList.toggle('error', st.lastStatus === 'error');
  }
  async function loadBackups() {
    try {
      const data = await api('/api/backups');
      state.backups = data;
      renderBackups(data);
    } catch (error) { errorToast(error); }
  }
  async function restoreBackup(item) {
    let preview;
    try {
      preview = await api('/api/backups/preview', { method: 'POST', body: { id: item.id } });
    } catch (error) {
      errorToast(error);
      return;
    }
    const summary = preview.summary || {};
    const space = preview.space || {};
    const conflicts = (preview.files || []).filter((entry) => entry.action === 'conflict');
    const lines = [
      `备份：${item.id}（${preview.legacy ? '旧版格式，兼容读取' : `format ${preview.format}，完整性校验通过`}）`,
      `类型：${item.kind === 'sqlite' ? 'SQLite 数据库' : '文件目录'}`,
      `恢复位置：${item.source || '（受限文件根目录）'}`,
      `预览：新增 ${summary.create || 0}，覆盖 ${summary.overwrite || 0}，内容相同不变 ${summary.unchanged || 0}，冲突 ${summary.conflict || 0}`,
      `暂存需求：${fmtBytes(space.requiredBytes || 0)}；文件目录可用：${space.freeBytes === null || space.freeBytes === undefined ? '未知' : fmtBytes(space.freeBytes)}`,
      '执行前会自动创建“恢复前快照”，失败自动回退到操作前状态；恢复后可回退该快照。',
    ];
    if (conflicts.length) lines.push(`冲突：${conflicts.slice(0, 3).map((entry) => `${entry.path}（${entry.reason}）`).join('；')}`);
    await runMutation({
      action: 'backup.restore', payload: { id: item.id }, path: '/api/backups/restore', body: { id: item.id },
      title: '确认恢复备份',
      extra: lines.join('\n'),
      okLabel: '确认恢复',
      onDone: async (result) => { if (result) { await loadBackups(); await loadFiles(state.fileDir); } },
    });
  }
  async function rollbackSnapshot(snap) {
    await runMutation({
      action: 'backup.rollback', payload: { id: snap.id }, path: '/api/backups/rollback', body: { id: snap.id },
      title: '确认回退到快照',
      extra: `快照：${snap.id}\n创建时间：${fmtDateTime(snap.createdAt)}\n回退会覆盖快照中记录的原有文件，并删除记录为“原本不存在”的新增文件。\n回退前会自动把当前状态另存为新的安全快照。`,
      okLabel: '确认回退',
      onDone: async (result) => { if (result) { await loadBackups(); await loadFiles(state.fileDir); } },
    });
  }
  async function deleteBackup(item) {
    await runMutation({
      action: 'backup.delete', payload: { id: item.id }, path: '/api/backups/delete', body: { id: item.id },
      title: '确认删除备份', extra: `备份：${item.id}\n归档：${fmtBytes(item.bytes)} · ${fmtDateTime(item.createdAt)}\n删除后不可恢复。`, okLabel: '确认删除',
      onDone: async (result) => { if (result) await loadBackups(); },
    });
  }
  async function createBackup() {
    const payload = {
      kind: $('backupKind').value,
      path: $('backupPath').value.trim(),
      encrypt: $('backupEncrypt').checked,
      remote: $('backupRemote').checked,
    };
    const extraParts = [
      payload.kind === 'sqlite' ? `SQLite 数据库：${payload.path || '（未填写）'}\n将调用 sqlite3 .backup，失败会明确提示原因。` : `文件目录：${payload.path || '（整个受限文件目录）'}\n符号链接与特殊文件会被跳过。`,
      `加密（AES-256-GCM）：${payload.encrypt ? '是（需配置 PANEL_BACKUP_KEY_FILE）' : '否'}`,
      `上传异地并校验：${payload.remote ? '是（需预挂载 PANEL_BACKUP_REMOTE_DIR；远端失败时本地备份保留）' : '否'}`,
    ];
    const result = await runMutation({
      action: 'backup.create', payload, path: '/api/backups/create', body: payload,
      title: '确认创建备份', extra: extraParts.join('\n'), okLabel: '开始备份',
      onDone: async (done) => { if (done) { await loadBackups(); if (state.tab === 'overview') loadReport(); } },
    });
    return result;
  }
  async function drillBackup(item) {
    await runMutation({
      action: 'backup.drill', payload: { id: item.id }, path: '/api/backups/drill', body: { id: item.id },
      title: '确认恢复演练',
      extra: `备份：${item.id}${item.encrypted ? '（AES-256-GCM 加密）' : ''}\n演练会在隔离沙箱中解密/解包并逐文件复核 SHA-256，不会改动现有文件；结果记入演练历史。`,
      okLabel: '开始演练',
      onDone: async (result) => { if (result) { await loadBackups(); if (state.tab === 'overview') loadReport(); } },
    });
  }
  async function saveSchedule() {
    const schedule = {
      enabled: $('schedEnabled').checked,
      kind: $('schedKind').value,
      path: $('schedPath').value.trim(),
      intervalHours: Number($('schedInterval').value),
      retention: Number($('schedRetention').value),
      encrypt: $('schedEncrypt').checked,
      remote: $('schedRemote').checked,
      remoteRetention: Number($('schedRemoteRetention').value),
    };
    const extra = `${schedule.kind === 'sqlite' ? 'SQLite 数据库' : '文件目录'}：${schedule.path || '（整个受限目录）'}\n每 ${schedule.intervalHours} 小时执行，本地保留最近 ${schedule.retention} 份；启用：${schedule.enabled ? '是' : '否'}\nAES-256-GCM 加密：${schedule.encrypt ? '是' : '否'}；上传异地：${schedule.remote ? `是（远端保留 ${schedule.remoteRetention} 份，失败不清理本地）` : '否'}`;
    await runMutation({
      action: 'settings.update', payload: {}, confirmPayload: {}, path: '/api/settings', method: 'PUT',
      body: { settings: { backupSchedule: schedule } },
      title: '确认保存定时备份计划', extra, okLabel: '保存计划',
      onDone: async (result) => { if (result) { await loadBackups(); await loadSettings(); } },
    });
  }

  // ---------- systemd 服务 ----------
  function renderServicesManage(data) {
    const notice = $('svcNotice');
    const list = $('svcList');
    list.replaceChildren();
    if (!data || !data.supported) {
      notice.hidden = false;
      notice.className = 'hint warn';
      notice.textContent = '当前系统不支持 systemd（仅 Linux 可用）。';
      setText('svcCount', '不可用');
      return;
    }
    if (!data.configured) {
      notice.hidden = false;
      notice.className = 'hint warn';
      notice.textContent = '未配置 systemd 服务白名单。请在启动面板前设置环境变量 PANEL_SYSTEMD_SERVICES（例如 nginx,ssh），重启后生效。';
      setText('svcCount', '未配置');
      return;
    }
    notice.hidden = true;
    setText('svcCount', `${data.services.length} 个`);
    for (const service of data.services) {
      const info = h('div', { class: 'row-info' },
        h('div', { class: 'row-title' }, service.unit),
        h('p', { class: 'row-sub' }, service.error || service.description || '无描述'),
      );
      const actions = h('div', { class: 'row-actions' },
        h('button', { class: 'btn small', type: 'button', onClick: () => loadServiceLogs(service.unit) }, '查看日志'),
        h('button', { class: 'btn small danger', type: 'button', onClick: () => restartService(service) }, '重启服务'),
      );
      list.append(h('div', { class: 'row' }, info, h('div', { class: 'row-actions' }, serviceBadges(service), actions)));
    }
  }
  async function loadServices() {
    try {
      const data = await api('/api/services');
      state.services = data;
      renderServicesOverview(data);
      renderServicesManage(data);
    } catch (error) { errorToast(error); }
  }
  async function loadServiceLogs(unit) {
    state.svcLogUnit = unit;
    $('svcLogCard').hidden = false;
    $('svcLogTitle').textContent = `服务：${unit}`;
    $('svcLog').textContent = '正在读取日志…';
    const hint = $('svcLogHint');
    hint.className = 'hint';
    hint.textContent = '日志输出已限制大小并做敏感信息脱敏。';
    try {
      const lines = $('svcLogLines').value;
      const data = await api(`/api/systemd/logs?unit=${encodeURIComponent(unit)}&lines=${encodeURIComponent(lines)}`);
      if (state.svcLogUnit !== unit) return;
      $('svcLog').textContent = data.text || '（日志为空）';
    } catch (error) {
      if (error instanceof UnauthorizedError) return;
      $('svcLog').textContent = `读取失败：${error.message}`;
      hint.className = 'hint error';
      hint.textContent = error.message || '读取日志失败';
    }
  }
  async function restartService(service) {
    await runMutation({
      action: 'systemd.restart', payload: { unit: service.unit }, path: '/api/systemd/restart', body: { unit: service.unit },
      title: '确认重启服务',
      extra: `服务：${service.unit}${service.description ? `\n说明：${service.description}` : ''}\n重启会使该服务短暂中断；非 root 运行的面板可能需要 polkit 授权，失败会显示原因。`,
      okLabel: '确认重启',
      onDone: async (result) => {
        if (!result) return;
        await loadServices();
        if (state.svcLogUnit === service.unit && !$('svcLogCard').hidden) await loadServiceLogs(service.unit);
      },
    });
  }

  // ---------- Docker ----------
  function dockerStateTone(value) {
    if (value === 'running') return 'active';
    if (value === 'exited' || value === 'dead') return 'failed';
    return 'warn';
  }
  function dockerStateLabel(value) {
    return { running: '运行中', exited: '已停止', created: '已创建', paused: '已暂停', restarting: '重启中', removing: '删除中', dead: '异常' }[value] || value || '未知';
  }
  function renderDocker(data) {
    const notice = $('dockerNotice');
    const list = $('dockerList');
    list.replaceChildren();
    if (!data.supported || !data.configured) {
      notice.hidden = false;
      notice.className = 'hint warn';
      notice.textContent = data.error || (!data.supported ? '仅 Linux 支持 Docker 管理。' : '未配置 Docker 容器白名单。');
      if (data.configured === false && data.supported) notice.textContent = '未配置 Docker 容器白名单。请在启动面板前设置环境变量 PANEL_DOCKER_CONTAINERS（例如 web,db），重启后生效。';
      return;
    }
    if (data.error) {
      notice.hidden = false;
      notice.className = 'hint warn';
      notice.textContent = data.error;
    } else {
      notice.hidden = true;
    }
    if (!data.containers.length) {
      list.append(h('div', { class: 'empty' }, data.error ? '容器列表不可用，请查看上方提示。' : '未找到白名单中的容器（docker ps -a 中没有这些名称）。'));
      return;
    }
    for (const container of data.containers) {
      const info = h('div', { class: 'row-info' },
        h('div', { class: 'row-title' }, container.name, ' ', h('span', { class: `status ${dockerStateTone(container.state)}` }, dockerStateLabel(container.state))),
        h('p', { class: 'row-sub' }, `${container.image} · ${container.status || container.state}${container.ports ? ` · ${container.ports}` : ''} · ID ${container.id}`),
      );
      const actions = h('div', { class: 'row-actions' },
        h('button', { class: 'btn small', type: 'button', onClick: () => loadDockerDiag(container.name) }, '诊断'),
        h('button', { class: 'btn small', type: 'button', onClick: () => loadDockerLogs(container.name) }, '日志'),
        h('button', { class: 'btn small', type: 'button', onClick: () => dockerAction(container, 'start') }, '启动'),
        h('button', { class: 'btn small danger', type: 'button', onClick: () => dockerAction(container, 'stop') }, '停止'),
        h('button', { class: 'btn small', type: 'button', onClick: () => dockerAction(container, 'restart') }, '重启'),
      );
      list.append(h('div', { class: 'row' }, info, actions));
    }
  }
  async function loadDocker() {
    try {
      const data = await api('/api/docker');
      state.docker = data;
      renderDocker(data);
    } catch (error) { errorToast(error); }
  }
  async function loadDockerLogs(name) {
    state.dockerLogName = name;
    $('dockerLogCard').hidden = false;
    $('dockerLogTitle').textContent = `容器：${name}`;
    $('dockerLog').textContent = '正在读取日志…';
    const hint = $('dockerLogHint');
    hint.className = 'hint';
    hint.textContent = '日志输出已限制大小并做敏感信息脱敏。';
    try {
      const lines = $('dockerLogLines').value;
      const data = await api(`/api/docker/logs?name=${encodeURIComponent(name)}&lines=${encodeURIComponent(lines)}`);
      if (state.dockerLogName !== name) return;
      $('dockerLog').textContent = data.text || '（日志为空）';
    } catch (error) {
      if (error instanceof UnauthorizedError) return;
      $('dockerLog').textContent = `读取失败：${error.message}`;
      hint.className = 'hint error';
      hint.textContent = error.message || '读取日志失败';
    }
  }
  async function dockerAction(container, action) {
    const verb = { start: '启动', stop: '停止', restart: '重启' }[action];
    await runMutation({
      action: `docker.${action}`, payload: { name: container.name }, path: '/api/docker/action', body: { name: container.name, action },
      title: `确认${verb}容器`, extra: `容器：${container.name}\n镜像：${container.image}\n当前状态：${dockerStateLabel(container.state)}`, okLabel: `确认${verb}`,
      onDone: async (result) => {
        if (!result) return;
        await loadDocker();
        if (state.dockerLogName === container.name && !$('dockerLogCard').hidden) await loadDockerLogs(container.name);
      },
    });
  }
  async function checkDockerDoctor() {
    const note = $('dockerDoctorNote');
    note.className = 'hint preline';
    note.textContent = '正在检查 Docker 套接字权限…';
    try {
      const data = await api('/api/docker/doctor');
      note.textContent = `${data.ok ? '可访问' : '不可访问'}：${data.message}${data.advice ? `\n建议：${data.advice}` : ''}${data.socketPath ? `\n套接字：${data.socketPath}` : ''}`;
      note.className = data.ok ? 'hint preline' : 'hint preline warn';
    } catch (error) {
      if (error instanceof UnauthorizedError) return;
      note.textContent = `权限自检失败：${error.message}`;
      note.className = 'hint preline error';
    }
  }
  async function loadDockerDiag(name) {
    state.dockerDiagName = name;
    $('dockerDiagCard').hidden = false;
    $('dockerDiagTitle').textContent = `容器诊断：${name}`;
    const note = $('dockerDiagNote');
    note.className = 'hint preline';
    note.textContent = '正在读取 inspect / stats / port…';
    const out = $('dockerDiag');
    out.textContent = '读取中…';
    try {
      const [info, stats, ports] = await Promise.all([
        api(`/api/docker/inspect?name=${encodeURIComponent(name)}`),
        api(`/api/docker/stats?name=${encodeURIComponent(name)}`),
        api(`/api/docker/port?name=${encodeURIComponent(name)}`),
      ]);
      if (state.dockerDiagName !== name) return;
      const events = info.eventsAvailable
        ? (info.events.length ? info.events.map((item) => `${item.time} · ${item.action}${item.exitCode !== null && item.exitCode !== '' ? ` · exit ${item.exitCode}` : ''}`).join('\n') : '（最近一小时无事件）')
        : '（事件读取不可用）';
      out.textContent = [
        `状态：${info.status} · 健康：${info.health} · 退出码：${info.exitCode ?? '—'} · 重启次数：${info.restartCount ?? '—'}`,
        `镜像：${info.image} · 镜像 ID/摘要：${info.imageDigest || '—'}`,
        `启动时间：${info.startedAt || '—'} · 结束时间：${info.finishedAt || '—'}`,
        `资源：CPU ${stats.cpuPercent || '—'} · 内存 ${stats.memoryUsage || '—'}（${stats.memoryPercent || '—'}） · 网络 ${stats.netIO || '—'} · 块 IO ${stats.blockIO || '—'} · PIDs ${stats.pids || '—'}`,
        `端口映射：${ports.mappings.length ? ports.mappings.map((item) => `${item.containerPort || '?'} → ${item.host}`).join('；') : '无'}`,
        '最近事件：',
        events,
      ].join('\n');
      note.textContent = info.eventsAvailable ? '诊断输出来自固定 docker 子命令并已脱敏、限制条数。' : '事件读取不可用，其余诊断已完成。';
    } catch (error) {
      if (error instanceof UnauthorizedError) return;
      out.textContent = `读取失败：${error.message}`;
      note.className = 'hint preline error';
      note.textContent = error.message || '读取诊断失败';
    }
  }

  // ---------- 受控 Compose 项目 ----------
  const COMPOSE_ACTIONS = {
    up: { action: 'compose.up', label: '启动项目', verb: '启动', extra: '将执行 docker compose up -d --no-build（不构建镜像）。' },
    pull: { action: 'compose.pull', label: '拉取镜像', verb: '拉取镜像', extra: '将执行 docker compose pull；不会重建容器。' },
    stop: { action: 'compose.stop', label: '停止项目', verb: '停止', extra: '将执行 docker compose stop，服务会中断。' },
    restart: { action: 'compose.restart', label: '重启项目', verb: '重启', extra: '将执行 docker compose restart，服务会短暂中断。' },
  };
  function composeProject() {
    return $('composeSelect').value || '';
  }
  function renderCompose(data) {
    const notice = $('composeNotice');
    const list = $('composeList');
    const select = $('composeSelect');
    const previous = select.value;
    list.replaceChildren();
    notice.className = 'hint preline';
    if (!data.supported) {
      notice.className = 'hint preline warn';
      notice.textContent = '当前系统不支持 Compose 管理（仅 Linux 可用，且面板进程需有受限的 docker 命令执行权限）。';
      select.replaceChildren();
      return;
    }
    if (!data.configured) {
      notice.className = 'hint preline warn';
      notice.textContent = '未配置 Compose 项目白名单。请在启动面板前设置 PANEL_COMPOSE_PROJECTS（格式 name=dir，逗号分隔，例如 demo=/srv/demo），重启后生效。';
      select.replaceChildren();
      return;
    }
    select.replaceChildren(...data.projects.map((project) => h('option', { value: project.name }, `${project.name}${project.valid ? '' : '（不可用）'}`)));
    if (previous && data.projects.some((project) => project.name === previous)) select.value = previous;
    notice.textContent = `已配置 ${data.projects.length} 个受信 Compose 项目；仅允许固定子命令与受控更新/回滚，不执行 build。`;
    for (const project of data.projects) {
      const snapshots = project.snapshots || [];
      const info = h('div', { class: 'row-info' },
        h('div', { class: 'row-title' }, project.name, ' ', h('span', { class: `status ${project.valid ? 'ok' : 'failed'}` }, project.valid ? '可操作' : '不可用')),
        h('p', { class: 'row-sub' }, project.valid
          ? `目录 ${project.dir} · 配置 ${project.composeFile} · 快照 ${snapshots.length} 个${snapshots[0] ? ` · 最新 ${snapshots[0].id}` : ''}`
          : `目录 ${project.dir} · ${project.error || '不可用'}`),
      );
      list.append(h('div', { class: 'row' }, info));
    }
  }
  async function loadCompose() {
    try {
      const data = await api('/api/compose');
      state.compose = data;
      renderCompose(data);
    } catch (error) { errorToast(error); }
  }
  function composeOut(note, output, tone = 'hint') {
    $('composeHint').className = `${tone} preline`;
    $('composeHint').textContent = note;
    $('composeOutput').textContent = output;
  }
  async function loadComposePs() {
    const name = composeProject();
    if (!name) { toast('请先选择受信 Compose 项目', true); return; }
    composeOut('正在读取 Compose 服务状态…', '读取中…');
    try {
      const data = await api(`/api/compose/ps?name=${encodeURIComponent(name)}`);
      if (!data.services.length) composeOut(`项目 ${data.name} 当前没有可解析的服务记录。`, data.text || '（无服务）');
      else composeOut(`项目 ${data.name} · ${data.services.length} 个服务`, data.services.map((item) => `${item.name || '—'} · 服务 ${item.service || '—'} · 状态 ${item.state || '—'}${item.health ? ` · 健康 ${item.health}` : ''}${item.exitCode !== null ? ` · 退出码 ${item.exitCode}` : ''} · 镜像 ${item.image || '—'}`).join('\n'));
    } catch (error) {
      if (error instanceof UnauthorizedError) return;
      composeOut(error.message || '读取服务状态失败', `读取失败：${error.message}`, 'hint error');
    }
  }
  async function loadComposeLogs() {
    const name = composeProject();
    if (!name) { toast('请先选择受信 Compose 项目', true); return; }
    composeOut('正在读取 Compose 日志…', '读取中…');
    try {
      const lines = $('composeLogLines').value;
      const data = await api(`/api/compose/logs?name=${encodeURIComponent(name)}&lines=${encodeURIComponent(lines)}`);
      composeOut(`项目 ${name} 日志（最多 ${data.lines} 行，已脱敏）`, data.text || '（日志为空）');
    } catch (error) {
      if (error instanceof UnauthorizedError) return;
      composeOut(error.message || '读取日志失败', `读取失败：${error.message}`, 'hint error');
    }
  }
  async function composeAction(act) {
    const spec = COMPOSE_ACTIONS[act];
    const name = composeProject();
    if (!spec || !name) { if (!name) toast('请先选择受信 Compose 项目', true); return; }
    await runMutation({
      action: spec.action, payload: { name }, path: '/api/compose/action', body: { name, action: act },
      title: `确认${spec.label}`, extra: `项目：${name}\n${spec.extra}\n仅使用预配目录与显式 -f 文件，拒绝符号链接。`, okLabel: `确认${spec.verb}`,
      onDone: async (result) => { if (result) await loadCompose(); },
    });
  }
  async function composeUpdate() {
    const name = composeProject();
    if (!name) { toast('请先选择受信 Compose 项目', true); return; }
    await runMutation({
      action: 'compose.update', payload: { name }, path: '/api/compose/update', body: { name },
      title: '确认拉取并更新 Compose 项目',
      extra: `项目：${name}\n将先记录 Compose 配置快照与当前容器镜像，再执行 pull 与 up -d --no-build 并检查状态；任一步失败会尝试恢复旧镜像标签与旧配置并自动回滚。`,
      okLabel: '确认更新',
      onDone: async (result) => { if (result) await loadCompose(); },
    });
  }
  async function composeRollback() {
    const name = composeProject();
    if (!name) { toast('请先选择受信 Compose 项目', true); return; }
    await runMutation({
      action: 'compose.rollback', payload: { name }, path: '/api/compose/rollback', body: { name },
      title: '确认回滚 Compose 快照',
      extra: `项目：${name}\n将使用最近一次快照恢复 Compose 配置与镜像标签，并执行 up -d --no-build --force-recreate；服务会短暂中断。`,
      okLabel: '确认回滚',
      onDone: async (result) => { if (result) await loadCompose(); },
    });
  }

  // ---------- 网站反代 Caddy ----------
  const TLS_TEXT = { auto: '自动 HTTPS', internal: '内部自签证书', off: '仅 HTTP' };
  function renderCaddy(data) {
    const note = $('caddyNote');
    const systemText = data.system?.enabled
      ? `系统接入已启用：主配置 ${data.system.file}（reload ${data.system.reloadUnit}）；写入后会备份主配置、校验并 reload。`
      : '未配置 PANEL_CADDY_SYSTEM_FILE：只写托管目录并校验，不会直接修改 /etc/caddy 或自动 reload 系统 Caddy。';
    note.textContent = `托管目录：${data.dir}（主配置 ${data.mainFile}，站点目录 ${data.sitesDir}）。${systemText}` + (state.meta && !state.meta.writeEnabled ? ' 当前为只读模式，不能写入站点配置。' : '');
    const sysLines = [];
    const system = data.system || {};
    if (system.enabled) {
      sysLines.push(`系统接入：${system.file} · reload 单元 ${system.reloadUnit} · 主配置备份 ${system.backupFile}`);
      sysLines.push(`最近 reload：${system.lastReload ? `${system.lastReload.ok ? '成功' : '失败'} · ${fmtDateTime(system.lastReload.at)} · ${system.lastReload.message}` : '尚未执行'}`);
    } else {
      sysLines.push('系统接入：未启用（设置 PANEL_CADDY_SYSTEM_FILE 后才会接入系统主配置并 reload caddy.service）');
    }
    if (system.recentErrors?.length) sysLines.push(`最近错误：${system.recentErrors.map((item) => `${fmtDateTime(item.at)} ${item.message}`).join('；')}`);
    const certData = data.certificates || {};
    if (!certData.enabled) {
      sysLines.push('证书扫描：未启用（设置 PANEL_CADDY_CERT_DIR 后展示证书到期状态）');
    } else {
      sysLines.push(`证书目录：${certData.dir}${certData.warning ? `（${certData.warning}）` : ''}`);
      const certs = certData.certificates || [];
      if (!certs.length) sysLines.push('证书：未发现 .crt/.pem/.cer 证书文件');
      for (const cert of certs.slice(0, 8)) {
        if (cert.error) sysLines.push(`证书 ${cert.file}：${cert.error}`);
        else sysLines.push(`证书 ${cert.file}：${cert.expired ? '已过期' : `剩余 ${cert.daysLeft} 天`} · 到期 ${fmtDateTime(cert.validTo)} · ${cert.subject}`);
      }
      if (certs.length > 8) sysLines.push(`……另有 ${certs.length - 8} 张证书未展示`);
    }
    const systemNote = $('caddySystemNote');
    systemNote.className = 'hint preline';
    systemNote.textContent = sysLines.join('\n');
    const list = $('caddyList');
    list.replaceChildren();
    if (!data.sites.length) {
      list.append(h('div', { class: 'empty' }, '还没有托管站点。填写域名与本地端口后可先预览，再生成并校验。'));
      return;
    }
    for (const site of data.sites) {
      const info = h('div', { class: 'row-info' },
        h('div', { class: 'row-title' }, site.domain, ' ', h('span', { class: 'status dir' }, TLS_TEXT[site.tls] || site.tls)),
        h('p', { class: 'row-sub' }, `→ 127.0.0.1:${site.port ?? '未知端口'} · 更新时间 ${site.updatedAt ? fmtDateTime(site.updatedAt) : '—'}`),
      );
      const actions = h('div', { class: 'row-actions' },
        h('button', { class: 'btn small', type: 'button', onClick: () => {
          $('caddyDomain').value = site.domain;
          if (site.port) $('caddyPort').value = site.port;
          $('caddyTls').value = site.tls;
          $('caddyPreview').hidden = true;
          window.scrollTo({ top: 0, behavior: 'smooth' });
        } }, '填入表单'),
        h('button', { class: 'btn small', type: 'button', onClick: () => previewCaddy() }, '预览'),
        h('button', { class: 'btn small danger', type: 'button', onClick: () => deleteCaddy(site) }, '删除'),
      );
      list.append(h('div', { class: 'row' }, info, actions));
    }
  }
  async function loadCaddy() {
    try {
      const [data, wafData] = await Promise.all([api('/api/caddy'), api('/api/waf')]);
      state.caddy = data;
      state.waf = wafData;
      renderCaddy(data);
      renderWaf(data, wafData);
    } catch (error) { errorToast(error); }
  }
  function caddyForm() {
    return { domain: $('caddyDomain').value.trim(), port: Number($('caddyPort').value), tls: $('caddyTls').value };
  }
  async function previewCaddy() {
    try {
      const data = await api('/api/caddy/preview', { method: 'POST', body: caddyForm() });
      const pre = $('caddyPreview');
      pre.hidden = false;
      pre.textContent = data.config;
      $('caddyPort').value = data.site.port;
    } catch (error) { errorToast(error); }
  }
  async function applyCaddy() {
    const payload = caddyForm();
    const preview = await runMutation({
      action: 'caddy.apply', payload, path: '/api/caddy/apply', body: payload,
      title: '确认写入 Caddy 配置',
      extra: `域名：${payload.domain}\n反代目标：127.0.0.1:${payload.port}\nTLS 模式：${TLS_TEXT[payload.tls] || payload.tls}\n写入后会立即执行 caddy validate，校验失败或缺少 caddy 命令都会自动回滚。`,
      okLabel: '写入并校验',
      onDone: async (result) => {
        if (!result) return;
        $('caddyPreview').hidden = true;
        await loadCaddy();
      },
    });
    return preview;
  }
  async function deleteCaddy(site) {
    await runMutation({
      action: 'caddy.delete', payload: { domain: site.domain }, path: '/api/caddy/delete', body: { domain: site.domain },
      title: '确认删除站点配置', extra: `域名：${site.domain}\n删除后会校验剩余配置，校验失败会自动恢复该文件。`, okLabel: '确认删除',
      onDone: async (result) => { if (result) await loadCaddy(); },
    });
  }
  async function preflightCaddy() {
    const pre = $('caddyPreflight');
    pre.hidden = false;
    pre.textContent = '正在预检 DNS、80/443 占用与后端端口…';
    try {
      const data = await api('/api/caddy/preflight', { method: 'POST', body: caddyForm() });
      const statusLabel = { ok: '通过', warn: '警告', error: '冲突', unknown: '未知' };
      pre.textContent = [
        data.ok ? '预检通过：未发现阻止写入的冲突（DNS 与防火墙仍需人工确认）' : '预检发现冲突：请先处理标记为冲突的项目',
        ...data.checks.map((item) => `[${statusLabel[item.status] || item.status}] ${item.label}：${item.message}`),
      ].join('\n');
    } catch (error) {
      if (error instanceof UnauthorizedError) return;
      pre.textContent = `预检失败：${error.message}`;
    }
  }

  // ---------- Coraza WAF（观察 / 防护 / 撤销） ----------
  function renderWaf(caddyData, wafData) {
    const note = $('wafNote');
    const list = $('wafList');
    list.replaceChildren();
    note.className = 'hint preline';
    if (!wafData.crsConfigured) {
      note.textContent = '未配置 PANEL_WAF_CRS_DIR（Coraza/OWASP CRS 目录，需包含 crs-setup.conf 与 rules/*.conf），暂时无法启用观察/防护模式；' + (wafData.loadWarning ? `状态加载提示：${wafData.loadWarning}` : '');
    } else {
      note.textContent = `CRS 目录：${wafData.crsDir}；托管片段目录：${wafData.snippetDir || '—'}。观察模式写入 SecRuleEngine DetectionOnly，防护模式写入 SecRuleEngine On；每次变更后校验 Caddy 配置，失败自动回滚。${wafData.loadWarning || ''}`;
    }
    const sites = caddyData.sites || [];
    if (!sites.length) {
      list.append(h('div', { class: 'empty' }, '请先创建 Caddy 站点，再为站点启用 Coraza WAF。'));
      return;
    }
    const byDomain = new Map((wafData.sites || []).map((item) => [item.domain, item]));
    for (const site of sites) {
      const record = byDomain.get(site.domain);
      const modeLabel = record ? (record.mode === 'protect' ? '防护（On）' : '观察（DetectionOnly）') : '未启用';
      const info = h('div', { class: 'row-info' },
        h('div', { class: 'row-title' }, site.domain, ' ', h('span', { class: `status ${record ? (record.mode === 'protect' ? 'ok' : 'warn') : ''}` }, modeLabel)),
        h('p', { class: 'row-sub' }, record
          ? `SecRuleEngine ${record.engine} · 更新 ${fmtDateTime(record.updatedAt)} · 片段 ${record.snippetFile} · sha256 ${String(record.sha256 || '').slice(0, 12)}…`
          : '尚未为该站点启用 Coraza WAF。'),
      );
      const actions = h('div', { class: 'row-actions' },
        h('button', { class: 'btn small', type: 'button', disabled: !wafData.crsConfigured, onClick: () => applyWaf(site.domain, 'observe') }, '观察模式'),
        h('button', { class: 'btn small primary-sm', type: 'button', disabled: !wafData.crsConfigured, onClick: () => applyWaf(site.domain, 'protect') }, '启用防护'),
        h('button', { class: 'btn small danger', type: 'button', disabled: !record, onClick: () => revokeWaf(site.domain) }, '撤销 WAF'),
      );
      list.append(h('div', { class: 'row' }, info, actions));
    }
  }
  async function applyWaf(domain, mode) {
    const action = mode === 'observe' ? 'waf.observe' : 'waf.protect';
    const label = mode === 'observe' ? '观察模式（DetectionOnly）' : '防护模式（On）';
    await runMutation({
      action, payload: { domain, mode }, path: '/api/waf/apply', body: { domain, mode },
      title: `确认配置 Coraza WAF：${label}`,
      extra: `站点：${domain}\n模式：${label}\n将写入托管 WAF 片段并更新站点带标记 import；随后校验 Caddy 配置，失败会恢复旧片段与旧站点配置。`,
      okLabel: '确认写入 WAF',
      onDone: async (result) => { if (result) await loadCaddy(); },
    });
  }
  async function revokeWaf(domain) {
    await runMutation({
      action: 'waf.revoke', payload: { domain }, path: '/api/waf/revoke', body: { domain },
      title: '确认撤销 Coraza WAF',
      extra: `站点：${domain}\n将移除站点 WAF import 并删除托管片段；随后校验 Caddy 配置，失败会回滚。`,
      okLabel: '确认撤销',
      onDone: async (result) => { if (result) await loadCaddy(); },
    });
  }

  // ---------- Git 固定提交静态站点 ----------
  function renderStaticSites(data) {
    const note = $('siteNote');
    const select = $('siteProject');
    const list = $('siteList');
    const previews = $('sitePreviewList');
    const previous = select.value;
    list.replaceChildren();
    previews.replaceChildren();
    note.className = 'hint preline';
    if (!data.configured) {
      note.className = 'hint preline warn';
      note.textContent = '未配置 Git 静态站点白名单。请在启动面板前设置 PANEL_GIT_PROJECTS（格式 name=repoDir[|deployDir]，逗号分隔，最多 20 个），并配置 PANEL_SITE_PREVIEW_DIR 与 PANEL_SITE_RELEASE_DIR。';
      select.replaceChildren();
      return;
    }
    select.replaceChildren(...data.projects.map((project) => h('option', { value: project.name }, project.name)));
    if (previous && data.projects.some((project) => project.name === previous)) select.value = previous;
    note.textContent = `已配置 ${data.projects.length} 个受信静态站点项目。${data.note || ''}`;
    if (!data.projects.length) {
      list.append(h('div', { class: 'empty' }, '暂无受信项目。'));
      return;
    }
    for (const project of data.projects) {
      const history = project.history || [];
      const row = h('div', { class: 'row' },
        h('div', { class: 'row-info' },
          h('div', { class: 'row-title' }, project.name, ' ', h('span', { class: `status ${project.current ? 'ok' : ''}` }, project.current ? `当前 ${project.current}` : '未发布')),
          h('p', { class: 'row-sub' }, `仓库 ${project.repoDir} → 发布目录 ${project.deployDir}${project.previous ? ` · 上一版本 ${project.previous}` : ''}${project.warning ? ` · ${project.warning}` : ''}`),
          h('p', { class: 'row-sub' }, history.length ? `历史：${history.slice(0, 5).map((item) => `${item.action || '发布'} ${item.id || ''}${item.commit ? ` @ ${String(item.commit).slice(0, 8)}` : ''}`).join('；')}` : '历史：暂无发布记录'),
        ),
        h('div', { class: 'row-actions' },
          h('button', { class: 'btn small', type: 'button', onClick: () => { select.value = project.name; } }, '选择项目'),
        ),
      );
      list.append(row);
      for (const preview of (project.previews || []).slice(0, 5)) {
        const pInfo = h('div', { class: 'row-info' },
          h('div', { class: 'row-title' }, preview.id, ' ', h('span', { class: 'status dir' }, `${preview.fileCount} 文件`)),
          h('p', { class: 'row-sub' }, `项目 ${project.name} · 提交 ${String(preview.commit || '').slice(0, 12)} · ${fmtBytes(preview.totalBytes)} · 创建 ${fmtDateTime(preview.at)}`),
        );
        const pActions = h('div', { class: 'row-actions' },
          h('button', { class: 'btn small', type: 'button', onClick: () => readStaticPreview(project.name, preview.id) }, '查看 index.html'),
          h('button', { class: 'btn small primary-sm', type: 'button', onClick: () => publishStaticSite(project.name, preview.id) }, '发布'),
        );
        previews.append(h('div', { class: 'row' }, pInfo, pActions));
      }
    }
    if (!previews.children.length) previews.append(h('div', { class: 'empty' }, '暂无隔离预览。选择受信项目并填写完整提交 SHA 后可创建预览。'));
  }
  async function loadStaticSites() {
    try {
      const data = await api('/api/sites');
      state.staticSites = data;
      renderStaticSites(data);
    } catch (error) { errorToast(error); }
  }
  async function previewStaticSite() {
    const project = $('siteProject').value || '';
    const commit = $('siteCommit').value.trim();
    if (!project) { toast('请先选择受信静态站点项目', true); return; }
    if (!/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(commit)) { toast('仅接受完整的 40 或 64 位小写十六进制提交 SHA（不接受分支、标签或短 SHA）', true); return; }
    await runMutation({
      action: 'site.preview', payload: { project, commit }, path: '/api/sites/preview', body: { project, commit },
      title: '确认创建隔离预览',
      extra: `项目：${project}\n固定提交：${commit}\n仅执行 git archive 导出并解包到隔离预览目录；不执行仓库脚本、构建脚本或 Git 钩子，也不会写入发布目录。`,
      okLabel: '创建预览',
      onDone: async (result) => {
        if (!result) return;
        await loadStaticSites();
        const content = $('sitePreviewContent');
        content.hidden = false;
        content.textContent = `${result.message}\n\n预览文件：\n${(result.files || []).map((item) => `${item.path}（${fmtBytes(item.size)}，sha256 ${String(item.sha256 || '').slice(0, 12)}…）`).join('\n')}`;
      },
    });
  }
  async function readStaticPreview(project, previewId) {
    const content = $('sitePreviewContent');
    content.hidden = false;
    content.textContent = '正在读取预览 index.html…';
    try {
      const data = await api(`/api/sites/preview?project=${encodeURIComponent(project)}&previewId=${encodeURIComponent(previewId)}&file=index.html`);
      content.textContent = data.binary
        ? `预览 ${previewId} 的 index.html 为二进制文件，不在页面展示（${fmtBytes(data.size)}）。`
        : data.truncated
          ? `预览 ${previewId} 的 index.html 超过在线读取上限，仅显示元信息（${fmtBytes(data.size)}，sha256 ${data.sha256 || '—'}）。`
          : data.text || '（index.html 为空）';
    } catch (error) {
      if (error instanceof UnauthorizedError) return;
      content.textContent = `读取预览失败：${error.message}`;
    }
  }
  async function publishStaticSite(project, previewId) {
    await runMutation({
      action: 'site.publish', payload: { project, previewId }, path: '/api/sites/publish', body: { project, previewId },
      title: '确认发布静态站点',
      extra: `项目：${project}\n预览：${previewId}\n发布前会重新校验预览文件哈希；通过暂存目录原子切换到发布目录，当前版本保留为可回滚版本。`,
      okLabel: '确认发布',
      onDone: async (result) => { if (result) await loadStaticSites(); },
    });
  }
  async function rollbackStaticSite() {
    const project = $('siteProject').value || '';
    if (!project) { toast('请先选择受信静态站点项目', true); return; }
    await runMutation({
      action: 'site.rollback', payload: { project }, path: '/api/sites/rollback', body: { project },
      title: '确认回滚静态站点',
      extra: `项目：${project}\n将校验上一发布版本文件并原子切换发布目录；当前版本会保留为可再次回滚的版本。`,
      okLabel: '确认回滚',
      onDone: async (result) => { if (result) await loadStaticSites(); },
    });
  }

  // ---------- 应用模板 ----------
  function currentTemplate() {
    const id = $('tplSelect').value;
    return (state.templates || []).find((item) => item.id === id) || null;
  }
  function syncTemplateForm(resetPath = false) {
    const template = currentTemplate();
    $('tplDesc').textContent = template ? `${template.description}${template.note ? ` ${template.note}` : ''}` : '—';
    if (resetPath) {
      delete $('tplPath').dataset.touched;
      $('tplPath').value = template ? `apps/${template.id}` : '';
    }
    $('tplPreview').replaceChildren();
  }
  async function loadTemplates() {
    try {
      const data = await api('/api/templates');
      state.templates = data.templates;
      const select = $('tplSelect');
      const previous = select.value;
      select.replaceChildren(...data.templates.map((item) => h('option', { value: item.id }, item.name)));
      if (previous && data.templates.some((item) => item.id === previous)) select.value = previous;
      syncTemplateForm(!select.dataset.ready);
      select.dataset.ready = '1';
    } catch (error) { errorToast(error); }
  }
  async function previewTemplate() {
    const template = currentTemplate();
    if (!template) return;
    try {
      const data = await api('/api/templates/preview', { method: 'POST', body: { id: template.id } });
      const wrap = $('tplPreview');
      wrap.replaceChildren(...data.files.map((file) => h('div', { class: 'row-info' },
        h('div', { class: 'row-title' }, file.name),
        h('pre', { class: 'logbox' }, file.content),
      )));
    } catch (error) { errorToast(error); }
  }
  async function applyTemplate() {
    const template = currentTemplate();
    if (!template) return;
    const path = $('tplPath').value.trim();
    await runMutation({
      action: 'templates.apply', payload: { id: template.id, path }, path: '/api/templates/apply', body: { id: template.id, path },
      title: '确认应用模板',
      extra: `模板：${template.name}\n目标目录：${path || '（受限文件根目录）'}\n将写入：${template.files.join('、')}\n只创建新文件，不会覆盖已有文件，也不会自动部署。`,
      okLabel: '写入模板文件',
    });
  }

  // ---------- 审计 ----------
  const ACTION_LABELS = {
    'files.mkdir': '新建文件夹', 'files.write': '保存文件', 'files.upload': '上传文件', 'files.delete': '删除到回收站',
    'files.rename': '重命名', 'files.move': '移动文件', 'files.copy': '复制文件', 'files.trash': '删除到回收站',
    'files.restore': '从回收站恢复', 'files.purge': '永久删除回收站条目',
    'files.trash.empty': '清空回收站', 'files.trash.prune': '清理过期回收站条目',
    'fleet.add': '接入 Fleet 节点', 'fleet.update': '更新 Fleet 节点', 'fleet.remove': '移除 Fleet 节点',
    'systemd.restart': '重启服务', 'docker.start': '启动容器', 'docker.stop': '停止容器', 'docker.restart': '重启容器',
    'caddy.apply': '写入 Caddy 配置', 'caddy.delete': '删除站点配置',
    'compose.up': '启动 Compose 项目', 'compose.pull': '拉取 Compose 镜像', 'compose.stop': '停止 Compose 项目', 'compose.restart': '重启 Compose 项目',
    'compose.update': '更新 Compose 项目', 'compose.rollback': '回滚 Compose 快照',
    'waf.observe': 'WAF 观察模式', 'waf.protect': 'WAF 防护模式', 'waf.revoke': '撤销 WAF',
    'site.preview': '创建静态站点预览', 'site.publish': '发布静态站点', 'site.rollback': '回滚静态站点',
    'backup.create': '创建备份', 'backup.drill': '恢复演练', 'alerts.silence': '告警静默', 'notify.test': '测试通知',
    'backup.restore': '恢复备份', 'backup.rollback': '快照回退', 'backup.delete': '删除备份', 'settings.update': '更新设置', 'templates.apply': '应用模板', 'shop.install':'商店安装', 'shop.start':'商店启动', 'shop.stop':'商店停止',
    'backup.scheduled': '定时备份', 'alert.fired': '告警触发', 'alert.reminder': '告警持续', 'alert.resolved': '告警恢复',
    'auth.login': '登录', 'auth.logout': '退出登录',
  };
  const AUDIT_PAGE_SIZE = 100;
  function auditFilterQuery(extra = {}) {
    const params = new URLSearchParams();
    const action = $('auditAction').value.trim();
    const ok = $('auditOk').value;
    const from = $('auditFrom').value;
    const to = $('auditTo').value;
    if (action) params.set('action', action);
    if (ok) params.set('ok', ok);
    if (from) { const date = new Date(from); if (!Number.isNaN(date.getTime())) params.set('from', date.toISOString()); }
    if (to) { const date = new Date(to); if (!Number.isNaN(date.getTime())) params.set('to', date.toISOString()); }
    for (const [key, value] of Object.entries(extra)) {
      if (value !== undefined && value !== null && value !== '') params.set(key, String(value));
    }
    return params.toString();
  }
  function renderAudit(entries) {
    setText('auditCount', `本页 ${entries.length} 条`);
    setText('auditNote', `日志文件：${state.meta?.paths?.auditFile || '—'}（倒序显示；筛选与导出覆盖当前日志及轮转归档）`);
    const chain = state.auditChain || state.meta?.auditChain || null;
    const chainEl = $('auditChainNote');
    if (chainEl) {
      if (!chain) chainEl.textContent = '哈希链状态尚未校验。';
      else if (chain.ok) chainEl.textContent = `哈希链校验通过（已校验 ${chain.total ?? 0} 条记录${chain.legacy ? `，其中旧日志 ${chain.legacy} 条无哈希` : ''}）；每条记录含 prevHash/hash，可检测篡改与断链。`;
      else {
        const at = chain.brokenAt || {};
        chainEl.textContent = `哈希链校验失败：${at.file || '日志'} 第 ${at.line || '?'} 行（${at.time ? fmtDateTime(at.time) : '时间未知'}）${at.reason || '检测到篡改或断链'}；共 ${chain.errors?.length ?? 1} 处异常。`;
      }
      chainEl.className = chain && !chain.ok ? 'hint error' : 'hint';
    }
    $('auditPrevBtn').disabled = state.auditOffset <= 0;
    $('auditNextBtn').disabled = !state.auditHasMore;
    const list = $('auditList');
    list.replaceChildren();
    if (!entries.length) {
      list.append(h('div', { class: 'empty' }, '暂无符合条件的审计记录。'));
      return;
    }
    for (const entry of entries) {
      const label = ACTION_LABELS[entry.action] || entry.action;
      const info = h('div', { class: 'row-info' },
        h('div', { class: 'row-title' }, `${label}${entry.target ? `：${entry.target}` : ''}`),
        h('p', { class: 'row-sub' }, `${fmtDateTime(entry.time)} · ${entry.action} · 来源 ${entry.remote || '未知'}${entry.status ? ` · HTTP ${entry.status}` : ''}${entry.message ? ` · ${entry.message}` : ''}`),
        h('p', { class: 'row-sub mono' }, `${(entry.prevHash || '').slice(0, 12)}… → ${(entry.hash || '').slice(0, 12)}…`),
      );
      const badge = h('span', { class: `status ${entry.ok ? 'active' : 'failed'}` }, entry.ok ? '成功' : `失败${entry.status ? ` ${entry.status}` : ''}`);
      list.append(h('div', { class: 'row' }, info, badge));
    }
  }
  async function loadAudit(resetOffset = false) {
    if (resetOffset === true) state.auditOffset = 0;
    try {
      const query = auditFilterQuery({ limit: AUDIT_PAGE_SIZE, offset: state.auditOffset });
      const data = await api(`/api/audit?${query}`);
      state.auditHasMore = Boolean(data.hasMore);
      state.auditOffset = Math.max(0, Number(data.offset) || 0);
      state.auditChain = data.chain || null;
      state.auditEntries = Array.isArray(data.entries) ? data.entries : [];
      renderAudit(state.auditEntries);
    } catch (error) { errorToast(error); }
  }
  async function verifyAudit() {
    try {
      const result = await api('/api/audit/verify');
      state.auditChain = result;
      const ok = result.ok === true;
      const at = result.brokenAt;
      toast(ok
        ? `哈希链校验通过：共 ${result.total} 条（链式 ${result.chain} 条${result.legacy ? `，旧日志 ${result.legacy} 条` : ''}）`
        : `哈希链校验失败：${at ? `${at.file}:${at.line} ${at.reason}` : '检测到异常'}`, !ok);
      renderAudit(state.auditEntries || []);
    } catch (error) { errorToast(error); }
  }
  async function exportAudit(format) {
    const query = auditFilterQuery({ format });
    await downloadApi(`/api/audit/export?${query}`, format === 'csv' ? 'litepanel-audit.csv' : 'litepanel-audit.json');
  }

  // ---------- 设置与告警 ----------
  function renderCapabilities() {
    const dl = $('capList');
    const meta = state.meta;
    if (!meta) return;
    dl.replaceChildren();
    const add = (key, value) => dl.append(h('div', {}, h('dt', {}, key), h('dd', {}, value)));
    add('版本', `LitePanel ${meta.version}`);
    add('写入模式', meta.writeEnabled ? '已开启（敏感操作仍需二次确认并记入审计）' : '关闭（只读；设置 PANEL_ENABLE_WRITES=1 重启后开启）');
    add('systemd 白名单', meta.systemd.supported ? (meta.systemd.configured ? meta.systemd.units.join('、') : '未配置（PANEL_SYSTEMD_SERVICES）') : '当前系统不支持 systemd');
    add('Docker 白名单', meta.docker.supported ? (meta.docker.configured ? meta.docker.containers.join('、') : '未配置（PANEL_DOCKER_CONTAINERS）') : '当前系统不支持 Docker');
    add('受限文件目录', meta.paths.filesRoot);
    add('面板数据目录', meta.paths.dataDir);
    add('备份目录', meta.paths.backupDir);
    add('备份加密密钥', meta.backupProtection?.encryptionConfigured ? '已配置（PANEL_BACKUP_KEY_FILE）' : '未配置（PANEL_BACKUP_KEY_FILE）');
    add('异地备份目录', meta.backupProtection?.remoteConfigured ? '已配置（PANEL_BACKUP_REMOTE_DIR，管理员预挂载）' : '未配置（PANEL_BACKUP_REMOTE_DIR）');
    add('Caddy 托管目录', meta.paths.caddyDir);
    add('Caddy 系统接入', meta.caddySystem?.configured ? `${meta.caddySystem.file}（reload caddy.service，写入前备份并校验）` : '未配置（PANEL_CADDY_SYSTEM_FILE；仅写托管目录）');
    add('证书目录', meta.caddySystem?.certDir || '未配置（PANEL_CADDY_CERT_DIR）');
    add('WAF CRS', meta.waf?.crsConfigured ? '已配置（PANEL_WAF_CRS_DIR）' : '未配置（PANEL_WAF_CRS_DIR）');
    add('Compose 项目', meta.compose?.configured ? meta.compose.projects.join('、') : '未配置（PANEL_COMPOSE_PROJECTS）');
    add('Git 静态站点', meta.staticSites?.configured ? meta.staticSites.projects.join('、') : '未配置（PANEL_GIT_PROJECTS）');
    add('审计日志', meta.paths.auditFile);
    add('大小限制', `上传 ${fmtBytes(meta.limits.maxUploadBytes)} · 在线编辑 ${fmtBytes(meta.limits.maxEditBytes)} · 单次备份 ${fmtBytes(meta.limits.maxBackupBytes)}`);
    add('跨主机允许来源', meta.allowedOrigins.length ? meta.allowedOrigins.join('、') : '未配置（默认仅同源；跨主机需设置 PANEL_ALLOWED_ORIGINS）');
    if (meta.settingsWarning) add('设置文件提示', meta.settingsWarning);
  }
  function applyMeta() {
    $('accessOrigin').textContent=location.protocol==='https:'?'HTTPS 加密连接':'本机访问';
    $('accessMethod').textContent=hasSessionFor(state.activeHostId)?'管理员会话 · CSRF 校验':'Bearer 鉴权 · 同源校验';
    $('railVersion').textContent=state.meta?.version||'';
    const banner = $('writeBanner');
    if (state.meta && !state.meta.writeEnabled) {
      banner.hidden = false;
      banner.textContent = state.meta.managedShop ? '系统文件和服务只读 · 已启用独立商店权限' : '系统操作只读 · 可在设置中查看主机权限';
    } else {
      banner.hidden = true;
    }
    if (state.tab === 'settings') renderCapabilities();
  }
  function renderSettings(settings, alerts, notifications) {
    const rules = settings.alerts;
    $('alertEnabled').checked = Boolean(rules.enabled);
    $('alertCpu').value = rules.cpu;
    $('alertMem').value = rules.memory;
    $('alertDisk').value = rules.disk;
    $('alertCooldown').value = rules.cooldownMinutes;
    $('alertSustain').value = Number(rules.sustainSeconds) || 0;
    $('alertResumeNotify').checked = rules.resumeNotify !== false;
    const note = $('alertNote');
    const muteText = alerts.muted ? `当前处于静默期（至 ${fmtDateTime(alerts.muteUntil)}），期间仍记录告警历史但不发送外部通知。` : '';
    if (!alerts.enabled) {
      note.textContent = '本地告警已关闭。';
      note.className = 'hint';
    } else if (alerts.active.length) {
      note.textContent = `告警进行中：${alerts.active.map((item) => `${item.label || item.metric} ${Number(item.value).toFixed(1)}%（阈值 ${item.threshold}%）`).join('；')}${muteText ? ` ${muteText}` : ''}`;
      note.className = 'hint error';
    } else {
      note.textContent = `当前无进行中告警；超过阈值的状态变化会记录在下方历史与审计日志中。${muteText || '外部通知默认关闭，可在下方配置受限通道。'}`;
      note.className = 'hint';
    }
    const list = $('alertHistory');
    list.replaceChildren();
    if (!alerts.history.length) list.append(h('div', { class: 'empty' }, '暂无告警历史。'));
    for (const item of alerts.history) {
      const tone = item.level === 'resolved' ? 'active' : item.level === 'reminder' ? 'warn' : 'failed';
      list.append(h('div', { class: 'row' },
        h('div', { class: 'row-info' },
          h('div', { class: 'row-title' }, item.message),
          h('p', { class: 'row-sub' }, `${fmtDateTime(item.time)} · ${item.levelLabel} · 指标 ${item.metric} · 当前 ${item.value}% · 阈值 ${item.threshold}%${item.muted ? ' · 静默期未外发' : ''}`),
        ),
        h('span', { class: `status ${tone}` }, item.levelLabel),
      ));
    }
    renderNotifications(settings.notifications || {}, notifications || null);
    const auditCfg = settings.audit || {};
    $('auditRetentionDays').value = auditCfg.retentionDays ?? 30;
    $('auditMaxMb').value = Math.max(1, Math.round((Number(auditCfg.maxBytes) || 5 * 1024 * 1024) / 1024 / 1024));
    const auditNote = $('auditRetentionNote');
    const chain = state.meta?.auditChain;
    auditNote.textContent = chain
      ? (chain.ok
        ? `启动时哈希链校验通过（共 ${chain.total || 0} 条）；轮转归档超过保留天数会被清理，当前日志始终保留且链头连续。`
        : `启动时哈希链校验失败：${chain.brokenAt ? `${chain.brokenAt.file || '日志'} 第 ${chain.brokenAt.line || '?'} 行 ${chain.brokenAt.reason || ''}` : '检测到篡改或断链'}；可在审计页「校验哈希链」查看详情。`)
      : '保存后立即生效：调整单文件轮转阈值与归档保留天数。';
    auditNote.className = chain && !chain.ok ? 'hint error' : 'hint';
    renderCapabilities();
  }
  function renderNotifications(cfg, summary) {
    const secretsSet = cfg.secretsSet || {};
    $('notifEnabled').checked = Boolean(cfg.enabled);
    $('notifChannel').value = cfg.channel || 'webhook';
    $('notifWebhookUrl').value = '';
    $('notifWebhookUrl').placeholder = secretsSet.webhookUrl ? '已保存 Webhook 地址（留空保持不变）' : 'https://…（仅 https；本机回环可用 http）';
    $('notifTelegramToken').value = '';
    $('notifTelegramToken').placeholder = secretsSet.telegramToken ? '已保存 Token（留空保持不变）' : '123456789:ABC…';
    $('notifTelegramChatId').value = cfg.telegramChatId || '';
    $('notifSmtpHost').value = cfg.smtpHost || '';
    $('notifSmtpPort').value = cfg.smtpPort || 587;
    $('notifSmtpSecure').checked = Boolean(cfg.smtpSecure);
    $('notifSmtpUser').value = cfg.smtpUser || '';
    $('notifSmtpPass').value = '';
    $('notifSmtpPass').placeholder = secretsSet.smtpPass ? '已保存密码（留空保持不变）' : 'SMTP 密码（可选）';
    $('notifSmtpFrom').value = cfg.smtpFrom || '';
    $('notifSmtpTo').value = cfg.smtpTo || '';
    $('notifRetryBase').value = cfg.retryBaseSeconds || 30;
    const note = $('notifNote');
    const historyEl = $('notifHistory');
    historyEl.replaceChildren();
    if (!summary) {
      note.textContent = '通知状态尚未加载。';
      note.className = 'hint';
      return;
    }
    const parts = [
      summary.enabled ? `已启用（通道 ${summary.channel}${summary.target ? ` → ${summary.target}` : ''}）` : '外部通知未启用（仅记录本地告警）。',
      `重试：基础间隔 ${summary.retryBaseSeconds} 秒指数退避，最多 ${summary.maxAttempts} 次；已发送 ${summary.sent} · 待重试 ${summary.retrying} · 最终失败 ${summary.failed}。`,
    ];
    if (summary.configError) parts.push(`配置提示：${summary.configError}`);
    note.textContent = parts.join(' ');
    note.className = summary.configError && summary.enabled ? 'hint error' : 'hint';
    const history = Array.isArray(summary.history) ? summary.history : [];
    if (!history.length) historyEl.append(h('div', { class: 'empty' }, '暂无通知发送记录。'));
    for (const item of history) {
      historyEl.append(h('div', { class: 'row' },
        h('div', { class: 'row-info' },
          h('div', { class: 'row-title' }, item.message),
          h('p', { class: 'row-sub' }, `${fmtDateTime(item.time)} · 通道 ${item.channel || '—'} · 级别 ${item.level === 'test' ? '测试' : item.level}${item.metric ? ` · 指标 ${item.metric}` : ''}${item.attempts ? ` · 第 ${item.attempts} 次尝试` : ''}`),
        ),
        h('span', { class: `status ${item.ok ? 'active' : 'failed'}` }, item.ok ? '成功' : '失败'),
      ));
    }
  }
  async function loadSettings() {
    try {
      const [data, alerts, notifications] = await Promise.all([api('/api/settings'), api('/api/alerts'), api('/api/notifications')]);
      state.settings = data.settings;
      state.alerts = alerts;
      state.notifications = notifications;
      renderSettings(data.settings, alerts, notifications);
    } catch (error) { errorToast(error); }
  }
  async function saveAlertSettings() {
    const patch = {
      enabled: $('alertEnabled').checked,
      cpu: Number($('alertCpu').value),
      memory: Number($('alertMem').value),
      disk: Number($('alertDisk').value),
      cooldownMinutes: Number($('alertCooldown').value),
      sustainSeconds: Number($('alertSustain').value),
      resumeNotify: $('alertResumeNotify').checked,
    };
    const extra = `启用：${patch.enabled ? '是' : '否'}\n阈值：CPU ≥ ${patch.cpu}% · 内存 ≥ ${patch.memory}% · 磁盘 ≥ ${patch.disk}%\n持续提醒冷却：${patch.cooldownMinutes} 分钟；持续满足 ${patch.sustainSeconds} 秒才触发；恢复通知：${patch.resumeNotify ? '是' : '否'}`;
    await runMutation({
      action: 'settings.update', payload: {}, confirmPayload: {}, path: '/api/settings', method: 'PUT',
      body: { settings: { alerts: patch } },
      title: '确认保存告警设置', extra, okLabel: '保存设置',
      onDone: async (result) => { if (result) { await loadSettings(); await loadAlertsBanner(); } },
    });
  }
  async function silenceAlerts() {
    const minutes = Number($('alertSilenceMinutes').value);
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > 10080) {
      toast('静默分钟数必须是 0-10080 的整数（0 表示取消静默）', true);
      return;
    }
    const extra = minutes === 0 ? '将取消当前告警静默，恢复外部通知。' : `将在接下来 ${minutes} 分钟内静默告警外部通知（仍记录告警历史与活动告警，恢复通知也会暂停）。`;
    await runMutation({
      action: 'alerts.silence', payload: { minutes }, path: '/api/alerts/silence', body: { minutes },
      title: '确认告警静默操作', extra, okLabel: minutes === 0 ? '取消静默' : '应用静默',
      onDone: async (result) => { if (result) { await loadSettings(); await loadAlertsBanner(); } },
    });
  }
  async function saveNotificationSettings() {
    const patch = {
      enabled: $('notifEnabled').checked,
      channel: $('notifChannel').value,
      telegramChatId: $('notifTelegramChatId').value.trim(),
      smtpHost: $('notifSmtpHost').value.trim(),
      smtpPort: Number($('notifSmtpPort').value),
      smtpSecure: $('notifSmtpSecure').checked,
      smtpUser: $('notifSmtpUser').value.trim(),
      smtpFrom: $('notifSmtpFrom').value.trim(),
      smtpTo: $('notifSmtpTo').value.trim(),
      retryBaseSeconds: Number($('notifRetryBase').value),
    };
    const webhookUrl = $('notifWebhookUrl').value.trim();
    const telegramToken = $('notifTelegramToken').value.trim();
    const smtpPass = $('notifSmtpPass').value;
    if (webhookUrl) patch.webhookUrl = webhookUrl;
    if (telegramToken) patch.telegramToken = telegramToken;
    if (smtpPass) patch.smtpPass = smtpPass;
    const extra = `外部通知：${patch.enabled ? '启用' : '停用'}；通道：${patch.channel}\nWebhook 仅允许 https（本机回环可用 http）；Telegram 仅调用固定 API；SMTP 远端强制 TLS/STARTTLS。\n敏感字段留空时保持已保存值不变；失败按指数退避重试并去重。`;
    await runMutation({
      action: 'settings.update', payload: {}, confirmPayload: {}, path: '/api/settings', method: 'PUT',
      body: { settings: { notifications: patch } },
      title: '确认保存通知设置', extra, okLabel: '保存设置',
      onDone: async (result) => { if (result) await loadSettings(); },
    });
  }
  async function testNotification() {
    await runMutation({
      action: 'notify.test', payload: {}, path: '/api/notifications/test', body: {},
      title: '确认发送测试通知',
      extra: '将使用已保存的通知通道配置发送一条固定模板测试消息；不会重试，失败会直接提示原因。',
      okLabel: '发送测试',
      onDone: async (result) => { if (result) await loadSettings(); },
    });
  }
  async function saveAuditSettings() {
    const retentionDays = Number($('auditRetentionDays').value);
    const maxMb = Number($('auditMaxMb').value);
    if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) {
      toast('审计归档保留天数必须是 1-3650 的整数', true);
      return;
    }
    if (!Number.isFinite(maxMb) || maxMb < 1 || maxMb > 100) {
      toast('审计单文件最大体积必须是 1-100 MB', true);
      return;
    }
    const patch = { retentionDays, maxBytes: Math.trunc(maxMb * 1024 * 1024) };
    const extra = `归档保留天数：${patch.retentionDays} 天（仅清理已轮转归档，当前日志链不中断）\n单文件轮转阈值：${maxMb} MB（超过后轮转为 audit.log.YYYYMMDD-HHMMSS 归档）`;
    await runMutation({
      action: 'settings.update', payload: {}, confirmPayload: {}, path: '/api/settings', method: 'PUT',
      body: { settings: { audit: patch } },
      title: '确认保存审计保留设置', extra, okLabel: '保存设置',
      onDone: async (result) => { if (result) await loadSettings(); },
    });
  }

  // ---------- 多主机管理 ----------
  function renderHostList() {
    const list = $('hostList');
    list.replaceChildren();
    for (const host of state.hosts) {
      const isLocal = host.id === 'local';
      const active = host.id === state.activeHostId;
      list.append(h('div', { class: 'row' },
        h('div', { class: 'row-info' },
          h('div', { class: 'row-title' }, host.name, ' ', active ? h('span', { class: 'status active' }, '当前') : ''),
          h('p', { class: 'row-sub' }, host.base ? `隧道地址：${host.base}${getToken(host.id) ? ' · 已在本标签页输入令牌' : ' · 尚未输入令牌'}` : '使用当前页面来源（同源）'),
        ),
        isLocal ? h('span', { class: 'status' }, '默认') : h('button', { class: 'btn small danger', type: 'button', onClick: () => removeHost(host.id) }, '移除'),
      ));
    }
  }
  function openHostModal() {
    $('hostError').textContent = '';
    $('hostForm').reset();
    renderHostList();
    $('hostModal').hidden = false;
  }
  function closeHostModal() {
    $('hostModal').hidden = true;
    renderHostSelect();
  }
  function addHost(event) {
    event.preventDefault();
    const name = $('hostNameInput').value.trim().slice(0, 30);
    const base = $('hostBaseInput').value.trim().replace(/\/+$/, '');
    if (!name) { $('hostError').textContent = '请填写显示名称。'; return; }
    if (!isLoopbackBase(base)) {
      $('hostError').textContent = '隧道地址必须是本机回环地址，例如 http://127.0.0.1:18766 或 http://localhost:18766（必须带端口，不要带路径）。';
      return;
    }
    if (state.hosts.some((host) => host.base === base)) { $('hostError').textContent = '该隧道地址已存在。'; return; }
    state.hosts.push({ id: `h-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, name, base });
    saveHosts();
    renderHostSelect();
    $('hostForm').reset();
    $('hostError').textContent = '';
    renderHostList();
    toast(`已添加主机：${name}（${base}）`);
  }
  function removeHost(hostId) {
    const host = state.hosts.find((item) => item.id === hostId);
    if (!host) return;
    state.hosts = state.hosts.filter((item) => item.id !== hostId);
    saveHosts();
    delete state.tokens[hostId];
    saveTokens();
    if (state.activeHostId === hostId) {
      switchHost('local');
      openHostModal();
      return;
    }
    renderHostSelect();
    renderHostList();
    toast(`已移除主机：${host.name}`);
  }

  // ---------- 会话、门禁与初始化 ----------
  function applyGateMode() {
    const host = activeHost();
    const passwordMode = state.loginMode === 'password' && !host.base;
    $('gateTitle').textContent = passwordMode ? '登录管理面板' : '使用令牌登录';
    $('adminRow').hidden=!passwordMode;
    $('username').required=passwordMode;
    $('credentialLabel').textContent=passwordMode?'密码':'访问令牌';
    $('gateAccess').textContent=location.protocol==='https:'?'HTTPS 加密连接':'本机访问';
    $('tokenHelp').hidden=passwordMode;
    $('gateDesc').textContent = passwordMode
      ? '请输入服务器管理员设置的面板账号。'
      : '在服务器终端获取令牌，粘贴到下方。';
    $('gateSubmit').textContent = passwordMode ? '登录' : '进入面板';
    const input = $('tokenInput');
    input.placeholder = passwordMode ? '输入管理员密码' : '粘贴访问令牌';
    input.autocomplete = passwordMode ? 'current-password' : 'off';
    if (!passwordMode) input.type = 'password';
  }
  function showGate(message = '') {
    const host = activeHost();
    state.loginMode = !host.base && state.serverAuthMode === 'password' ? 'password' : 'token';
    applyGateMode();
    $('gate').hidden = false;
    $('gateError').textContent = message;
    $('gateHost').textContent = host.base ? hostLabel(host) : '连接地址 · '+location.host;
    $('tokenInput').value = '';
    document.body.classList.add('locked');
    setTimeout(() => { try { (state.loginMode==='password' ? $('username') : $('tokenInput')).focus(); } catch { /* 忽略 */ } }, 30);
  }
  function hideGate() {
    $('gate').hidden = true;
    $('gateError').textContent = '';
    document.body.classList.remove('locked');
  }
  function resetHostUi() {
    resetShop();
    clearInterval(state.timer);
    state.timer = null;
    state.paused = false;
    stopStatsStream();
    updatePauseButton();
    state.statsSeq += 1;
    state.statsBusy = false;
    state.online = false;
    state.lastStats = null;
    state.fileSelected = new Set();
    state.fleet = null;
    state.trash = null;
    state.auditEntries = [];
    state.auditChain = null;
    state.auditOffset = 0;
    state.auditHasMore = false;
    setBusy(false);
    setLive(false);
    state.meta = null;
    state.svcLogUnit = null;
    state.dockerLogName = null;
    state.dockerDiagName = null;
    $('svcLogCard').hidden = true;
    $('dockerLogCard').hidden = true;
    $('dockerDiagCard').hidden = true;
    $('servicesCard').hidden = true;
    $('alertBanner').hidden = true;
    $('writeBanner').hidden = true;
    for (const id of ['fileList', 'backupList', 'svcList', 'dockerList', 'caddyList', 'tplPreview', 'auditList', 'alertHistory', 'servicesList', 'capList', 'fileCrumbs', 'composeList', 'wafList', 'siteList', 'sitePreviewList', 'trashList', 'fleetList', 'alertBanner']) {
      const element = $(id);
      if (element) element.replaceChildren();
    }
    setText('trashCount', '—');
    setText('trashNote', '回收站：删除的文件/文件夹在保留期内可恢复；仅普通文件与目录，拒绝符号链接');
    setText('fleetSummary', '—');
    setText('fleetNote', '可选多机聚合：中心只读拉取各节点健康、版本、备份与证书摘要；写操作请前往源站确认。');
    $('fleetNote').className = 'metric-note';
    setText('fileSelectionChip', '已选 0 项');
    setText('fileSelectAllBtn', '全选');
    setText('auditChainNote', '—');
    $('auditChainNote').className = 'hint';
    setText('trendNote', '最近 60 秒 · 实时流式推送（失败自动回退 5 秒轮询）');
    $('auditPrevBtn').disabled = true;
    $('auditNextBtn').disabled = true;
    $('fileHint').textContent = '正在加载…';
    $('fileHint').classList.remove('warn');
    $('fileDirChip').textContent = '—';
    $('fileRootBtn').classList.remove('on');
    $('svcNotice').hidden = true;
    $('dockerNotice').hidden = true;
    $('dockerDoctorNote').className = 'hint preline';
    $('dockerDoctorNote').textContent = '尚未检查。若当前进程无权访问 Docker 套接字，请由管理员把运行用户加入 docker 组并重启服务，或改用独立最小权限助手。';
    $('dockerDiagTitle').textContent = '—';
    $('dockerDiagNote').textContent = '—';
    $('dockerDiag').textContent = '尚未读取诊断信息。';
    $('composeNotice').textContent = '正在加载 Compose 项目…';
    $('composeHint').className = 'hint';
    $('composeHint').textContent = '—';
    $('composeOutput').textContent = '尚未读取 Compose 服务或日志。';
    $('composeSelect').replaceChildren();
    $('caddySystemNote').className = 'hint preline';
    $('caddySystemNote').textContent = '系统接入与证书扫描信息加载中…';
    $('caddyPreflight').hidden = true;
    $('caddyPreflight').textContent = '';
    $('wafNote').textContent = '正在加载 WAF 状态…';
    $('siteNote').textContent = '正在加载 Git 静态站点…';
    $('siteHint').textContent = '预览记录仅来自固定提交归档；发布与回滚均需二次确认并记录审计。';
    $('sitePreviewContent').hidden = true;
    $('sitePreviewContent').textContent = '';
    $('siteProject').replaceChildren();
    $('caddyNote').textContent = '站点列表加载中…';
    $('caddyPreview').hidden = true;
    $('svcCount').textContent = '—';
    $('auditCount').textContent = '—';
    $('auditNote').textContent = '—';
    $('lastUpdated').textContent = '尚未更新';
    setText('hostName', '—');
    setText('platformLine', '—');
    setText('cpuValue', '--');
    setText('memValue', '--');
    setText('diskValue', '--');
    setText('servicesCount', '—');
  }
  function switchHost(hostId) {
    if (!state.hosts.some((host) => host.id === hostId)) return;
    state.activeHostId = hostId;
    try { localStorage.setItem(ACTIVE_HOST_KEY, hostId); } catch { /* 忽略 */ }
    state.epoch += 1;
    resetHostUi();
    renderHostSelect();
    if (hasAuthFor(hostId)) {
      hideGate();
      enterActiveHost();
    } else {
      showGate(`请输入 ${hostLabel(activeHost())} 的访问令牌或管理员密码。`);
    }
  }
  async function startSession() {
    const hostId = state.activeHostId;
    state.statsSeq += 1;
    state.statsBusy = false;
    setBusy(false);
    await refreshOverviewAll();
    if (hostId !== state.activeHostId || !hasAuthFor(hostId)) return;
    if (!state.paused) startTimer();
    loadTab(state.tab);
  }
  async function enterActiveHost() {
    const hostId = state.activeHostId;
    if (!hasAuthFor(hostId)) {
      showGate(`请输入 ${hostLabel(activeHost())} 的访问令牌或管理员密码。`);
      return;
    }
    try {
      const meta = await api('/api/meta');
      if (hostId !== state.activeHostId) return;
      state.meta = meta;
      hideGate();
      applyMeta();
      if (!state.paused) startStatsStream();
      await startSession();
    } catch (error) {
      if (hostId !== state.activeHostId) return;
      if (error instanceof UnauthorizedError) {
        $('gateError').textContent = '令牌无效或已失效，请重新输入。';
        return;
      }
      showGate(`无法连接：${error.message || '网络错误'}`);
    }
  }
  async function submitToken(value) {
    const hostId = state.activeHostId;
    state.tokens[hostId] = value;
    try {
      const meta = await api('/api/meta');
      if (hostId !== state.activeHostId) return;
      saveTokens();
      state.tokens[hostId] = value;
      state.meta = meta;
      hideGate();
      $('tokenInput').value = '';
      applyMeta();
      await startSession();
    } catch (error) {
      if (hostId !== state.activeHostId) return;
      delete state.tokens[hostId];
      if (error instanceof UnauthorizedError) {
        $('gateError').textContent = '令牌无效或已失效，请重新输入。';
        return;
      }
      $('gateError').textContent = error.message || '连接失败';
    }
  }
  async function submitPassword(password) {
    let response;
    try {
      response = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ username:$('username').value.trim(),password }),
        cache: 'no-store',
        credentials: 'same-origin',
      });
    } catch {
      $('gateError').textContent = '网络错误：无法连接目标面板。';
      return;
    }
    const data = await response.json().catch(() => null);
    if (!response.ok || !data || !data.authenticated) {
      $('gateError').textContent = data && data.error ? data.error : `登录失败（HTTP ${response.status}）`;
      $('tokenInput').value = '';
      return;
    }
    state.session = {
      authType: data.authType || 'session', csrfToken: data.csrfToken || '', account: data.account || 'admin',
      expiresAt: data.expiresAt, idleExpiresAt: data.idleExpiresAt,
    };
    state.serverAuthMode = data.mode || 'password';
    if (!hasSessionFor(state.activeHostId)) {
      state.activeHostId = 'local';
      renderHostSelect();
    }
    $('tokenInput').value = '';
    $('gateError').textContent = '';
    hideGate();
    await enterActiveHost();
  }
  async function lock(message = '') {
    const session = state.session;
    state.tokens = {};
    saveTokens();
    state.session = null;
    try { sessionStorage.removeItem(LEGACY_TOKEN_KEY); } catch { /* 忽略 */ }
    if (session) {
      try {
        await fetch('/api/auth/logout', {
          method: 'POST',
          headers: { 'X-CSRF-Token': session.csrfToken || '', Accept: 'application/json' },
          cache: 'no-store',
          credentials: 'same-origin',
        });
      } catch { /* 网络失败时仍在本地锁定 */ }
    }
    state.epoch += 1;
    resetHostUi();
    ['svcLog', 'dockerLog'].forEach((id) => { $(id).textContent = '尚未读取日志。'; });
    setText('hostName', '—');
    showGate(message || (session
      ? '已退出登录并锁定面板，请重新输入管理员密码。'
      : '已锁定：已清除所有主机的会话令牌，请重新输入当前主机的令牌。'));
  }

  // ---------- 事件绑定 ----------
  $('pauseBtn').addEventListener('click', () => setPaused(!state.paused));
  $('refreshBtn').addEventListener('click', () => {
    if (!hasAuthFor(state.activeHostId)) return;
    refreshOverviewAll();
    if (state.tab !== 'overview') loadTab(state.tab);
  });
  $('lockBtn').addEventListener('click', () => lock());
  $('gateForm').addEventListener('submit', (event) => {
    event.preventDefault();
    const value = $('tokenInput').value;
    if (!value.trim()) {
      $('gateError').textContent = state.loginMode === 'password' && !activeHost().base ? '请输入管理员密码。' : '请输入令牌。';
      return;
    }
    if (state.loginMode === 'password' && !activeHost().base) submitPassword(value);
    else submitToken(value.trim());
  });
  document.querySelectorAll('#tabs .tab').forEach((button) => {
    button.addEventListener('click', () => setTab(button.dataset.tab));
  });

  $('hostSelect').addEventListener('change', (event) => {
    const value = event.target.value;
    if (value === '__manage__') {
      renderHostSelect();
      openHostModal();
      return;
    }
    switchHost(value);
  });
  $('hostCloseBtn').addEventListener('click', closeHostModal);
  $('hostForm').addEventListener('submit', addHost);
  $('hostModal').addEventListener('click', (event) => { if (event.target === $('hostModal')) closeHostModal(); });

  // 概览：趋势范围与 Fleet
  $('trendRange').addEventListener('change', loadHistory);
  $('fleetRefreshBtn').addEventListener('click', () => loadFleet(true));
  $('fleetForm').addEventListener('submit', addFleetNode);

  // 文件
  $('fileRefreshBtn').addEventListener('click', () => { loadFiles(state.fileDir); loadTrash(); });
  $('fileRootBtn').addEventListener('click', () => loadFiles(''));
  $('fileNewFileBtn').addEventListener('click', createFile);
  $('fileNewDirBtn').addEventListener('click', createDirectory);
  $('fileUploadBtn').addEventListener('click', () => $('fileUploadInput').click());
  $('fileUploadInput').addEventListener('change', (event) => {
    const input = event.target;
    const files = [...(input.files || [])];
    input.value = '';
    if (files.length) uploadFiles(files);
  });
  $('fileSelectAllBtn').addEventListener('click', selectAllFiles);
  $('fileZipBtn').addEventListener('click', zipSelectedFiles);
  $('fileMoveSelectedBtn').addEventListener('click', moveSelectedFiles);
  $('fileDeleteSelectedBtn').addEventListener('click', deleteSelectedFiles);

  // 回收站
  $('trashRefreshBtn').addEventListener('click', loadTrash);
  $('trashEmptyBtn').addEventListener('click', emptyTrash);
  $('trashPruneBtn').addEventListener('click', pruneTrash);

  // 备份
  $('backupRefreshBtn').addEventListener('click', loadBackups);
  $('backupCreateBtn').addEventListener('click', createBackup);
  $('schedSaveBtn').addEventListener('click', saveSchedule);
  $('reportRefreshBtn').addEventListener('click', loadReport);

  // 服务
  $('svcRefreshBtn').addEventListener('click', loadServices);
  $('svcLogRefreshBtn').addEventListener('click', () => { if (state.svcLogUnit) loadServiceLogs(state.svcLogUnit); });
  $('svcLogCloseBtn').addEventListener('click', () => { state.svcLogUnit = null; $('svcLogCard').hidden = true; });
  $('svcLogLines').addEventListener('change', () => { if (state.svcLogUnit) loadServiceLogs(state.svcLogUnit); });

  // Docker
  $('dockerRefreshBtn').addEventListener('click', loadDocker);
  $('dockerRefreshBtn2').addEventListener('click', loadDocker);
  $('dockerDoctorBtn').addEventListener('click', checkDockerDoctor);
  $('dockerDiagCloseBtn').addEventListener('click', () => { state.dockerDiagName = null; $('dockerDiagCard').hidden = true; });
  $('dockerLogRefreshBtn').addEventListener('click', () => { if (state.dockerLogName) loadDockerLogs(state.dockerLogName); });
  $('dockerLogCloseBtn').addEventListener('click', () => { state.dockerLogName = null; $('dockerLogCard').hidden = true; });
  $('dockerLogLines').addEventListener('change', () => { if (state.dockerLogName) loadDockerLogs(state.dockerLogName); });

  // Compose
  $('composeRefreshBtn').addEventListener('click', loadCompose);
  $('composePsBtn').addEventListener('click', loadComposePs);
  $('composeLogsBtn').addEventListener('click', loadComposeLogs);
  for (const [id, act] of [['composeUpBtn', 'up'], ['composePullBtn', 'pull'], ['composeStopBtn', 'stop'], ['composeRestartBtn', 'restart']]) {
    $(id).addEventListener('click', () => composeAction(act));
  }
  $('composeUpdateBtn').addEventListener('click', composeUpdate);
  $('composeRollbackBtn').addEventListener('click', composeRollback);

  // 网站
  $('caddyRefreshBtn').addEventListener('click', () => { loadCaddy(); loadStaticSites(); });
  $('caddyPreviewBtn').addEventListener('click', previewCaddy);
  $('caddyPreflightBtn').addEventListener('click', preflightCaddy);
  $('caddyApplyBtn').addEventListener('click', applyCaddy);
  $('wafRefreshBtn').addEventListener('click', loadCaddy);
  $('siteRefreshBtn').addEventListener('click', loadStaticSites);
  $('sitePreviewBtn').addEventListener('click', previewStaticSite);
  $('siteRollbackBtn').addEventListener('click', rollbackStaticSite);

  // 模板
  $('tplSelect').addEventListener('change', () => { delete $('tplPath').dataset.touched; syncTemplateForm(true); });
  $('tplPath').addEventListener('input', () => { $('tplPath').dataset.touched = '1'; });
  $('tplPreviewBtn').addEventListener('click', previewTemplate);
  $('tplApplyBtn').addEventListener('click', applyTemplate);

  // 审计与设置
  $('auditRefreshBtn').addEventListener('click', () => loadAudit(false));
  $('auditFilterBtn').addEventListener('click', () => loadAudit(true));
  $('auditResetBtn').addEventListener('click', () => {
    $('auditAction').value = '';
    $('auditOk').value = '';
    $('auditFrom').value = '';
    $('auditTo').value = '';
    loadAudit(true);
  });
  $('auditVerifyBtn').addEventListener('click', verifyAudit);
  $('auditExportCsvBtn').addEventListener('click', () => exportAudit('csv'));
  $('auditExportJsonBtn').addEventListener('click', () => exportAudit('json'));
  $('auditPrevBtn').addEventListener('click', () => {
    if (state.auditOffset <= 0) return;
    state.auditOffset = Math.max(0, state.auditOffset - AUDIT_PAGE_SIZE);
    loadAudit(false);
  });
  $('auditNextBtn').addEventListener('click', () => {
    if (!state.auditHasMore) return;
    state.auditOffset += AUDIT_PAGE_SIZE;
    loadAudit(false);
  });
  $('auditSaveBtn').addEventListener('click', saveAuditSettings);
  $('alertSaveBtn').addEventListener('click', saveAlertSettings);
  $('alertSilenceBtn').addEventListener('click', silenceAlerts);
  $('notifSaveBtn').addEventListener('click', saveNotificationSettings);
  $('notifTestBtn').addEventListener('click', testNotification);
  window.addEventListener('beforeunload', stopStatsStream);

  // ---------- 初始化 ----------
  updateClock();
  setInterval(updateClock, 1000);
  state.hosts = loadHosts();
  state.tokens = loadTokens();
  const savedActive = (() => { try { return localStorage.getItem(ACTIVE_HOST_KEY) || ''; } catch { return ''; } })();
  state.activeHostId = state.hosts.some((host) => host.id === savedActive) ? savedActive : 'local';
  try {
    const legacy = sessionStorage.getItem(LEGACY_TOKEN_KEY);
    if (legacy && !state.tokens.local) {
      state.tokens.local = legacy;
      sessionStorage.removeItem(LEGACY_TOKEN_KEY);
      saveTokens();
    }
  } catch { /* 忽略 */ }
  let hashToken = '';
  try { hashToken = new URLSearchParams(location.hash.slice(1)).get('token') || ''; } catch { /* 忽略 */ }
  if (hashToken) {
    state.tokens.local = hashToken;
    saveTokens();
    state.activeHostId = 'local';
    try { history.replaceState(null, '', location.pathname + location.search); } catch { /* 忽略 */ }
  }
  renderHostSelect();
  let savedTab = 'overview';
  try { savedTab = sessionStorage.getItem(TAB_KEY) || 'overview'; } catch { /* 忽略 */ }
  setTab(TABS.includes(savedTab) ? savedTab : 'overview');
  updatePauseButton();
  async function probeSession() {
    try {
      const response = await fetch('/api/auth/session', {
        cache: 'no-store', credentials: 'same-origin', headers: { Accept: 'application/json' },
      });
      const data = await response.json().catch(() => null);
      if (data && data.mode) state.serverAuthMode = data.mode === 'password' ? 'password' : 'token';
      if (response.ok && data && data.authenticated && data.authType === 'session') {
        state.session = {
          authType: 'session', csrfToken: data.csrfToken || '', account: data.account || 'admin',
          expiresAt: data.expiresAt, idleExpiresAt: data.idleExpiresAt,
        };
        return true;
      }
    } catch { /* 目标不可达时按令牌门禁处理 */ }
    return false;
  }
  async function boot() {
    const hadSession = await probeSession();
    if (hadSession && activeHost().base && !getToken(state.activeHostId)) {
      state.activeHostId = 'local';
      renderHostSelect();
    }
    const hostId = state.activeHostId;
    if (hasAuthFor(hostId)) {
      hideGate();
      enterActiveHost();
    } else {
      showGate();
    }
  }
  boot();
})();

