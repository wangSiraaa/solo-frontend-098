// 应用主控（首屏即加载，保持精简以满足首载 128KB 预算）。
// 首屏只渲染当日林班火警总表；离线草稿栏展开时才动态 import 归并模块。

import { overlayState } from './lib/overlay.js';

const $ = (sel) => document.querySelector(sel);
const params = new URLSearchParams(location.search);

const state = {
  deviceId: null,
  incident: params.get('incident') || 'FIRE-LC101-0001',
  bootstrap: null,
  serverState: null, // 服务端确认态
  pending: [],
  sync: null, // 懒加载
  merge: null, // 懒加载
  dispatch: null, // 懒加载
  legacy: null, // 懒加载
  netSim: false,
  channel: null,
  unsubs: [],
};

// ---------- 设备身份（每页一个，持久于 sessionStorage 区分左右页） ----------
function ensureDeviceId() {
  let id = sessionStorage.getItem('ff-device');
  if (!id) {
    id = `${params.get('role') || 'p'}-${Math.random().toString(36).slice(2, 8)}`;
    sessionStorage.setItem('ff-device', id);
  }
  return id;
}

// ---------- 在线状态 ----------
function isOnline() {
  return navigator.onLine && !state.netSim;
}

function renderNetBadge() {
  const badge = $('#net-badge');
  const online = isOnline();
  badge.textContent = online ? '在线' : '离线';
  badge.className = `badge ${online ? 'badge--online' : 'badge--offline'}`;
  $('#net-sim').checked = state.netSim;
}

// ---------- 总表 ----------
async function loadSummary() {
  try {
    const res = await fetch('/api/bootstrap');
    if (!res.ok) throw new Error('bootstrap failed');
    state.bootstrap = await res.json();
  } catch {
    // 离线：沿用缓存。
    if (!state.bootstrap) {
      const cached = localStorage.getItem('ff-summary');
      if (cached) state.bootstrap = JSON.parse(cached);
    }
  }
  if (state.bootstrap) localStorage.setItem('ff-summary', JSON.stringify(state.bootstrap));
  renderSummary();
  await renderDispatch();
}

function renderSummary() {
  const b = state.bootstrap;
  if (!b) return;
  $('#summary-day').textContent = b.day || '';
  const body = $('#summary-body');
  const rows = b.rows || [];
  if (!rows.length) {
    body.innerHTML = `<tr><td colspan="5" class="empty">暂无火警记录</td></tr>`;
    return;
  }
  body.innerHTML = rows
    .map(
      (r) => `<tr>
        <td class="mono">${r.compartmentId}</td>
        <td>${r.name || ''}</td>
        <td>${Number(r.burnedArea).toFixed(1)}</td>
        <td><span class="risk risk--${r.riskLevel}">${r.riskLevel || '—'}</span></td>
        <td class="mono">${(r.updatedAt || '').slice(11, 19)}</td>
      </tr>`
    )
    .join('');
  const total = rows.reduce((s, r) => s + (Number(r.burnedArea) || 0), 0);
  $('#summary-foot').textContent = `共 ${rows.length} 个林班 · 累计过火 ${total.toFixed(1)} 亩`;
}

// ---------- 待传计数 ----------
function renderPending(count) {
  const pill = $('#pending-pill');
  pill.hidden = false;
  pill.textContent = count > 0 ? `待传 ${count}` : '待传 0';
  pill.dataset.zero = count === 0 ? 'true' : 'false';
}

// ---------- 懒加载归并模块 ----------
async function ensureMergeModule() {
  if (state.sync) return state.sync;
  const [{ createSyncEngine }, { mountMerge }] = await Promise.all([
    import('./lib/sync.js'),
    import('./lib/merge-view.js'),
  ]);
  state.sync = createSyncEngine({
    incident: state.incident,
    deviceId: state.deviceId,
    channel: state.channel,
    canReachServer: () => isOnline(),
    log: (...a) => console.debug('[sync]', ...a),
    onEdit: () => {
      // 视图叠加在 refreshView 中统一刷新。
      refreshView();
    },
    onPending: (count) => {
      state.pending = [];
      renderPending(count);
      refreshView();
    },
    onServerState: (serverState) => {
      state.serverState = serverState;
      state.pending = [];
      refreshView();
    },
  });
  state.merge = mountMerge({
    root: $('#merge-root'),
    sync: state.sync,
    getServerState: () => state.serverState,
    getPending: () => state.pending,
    catalog: state.bootstrap?.equipmentCatalog,
    riskLevels: state.bootstrap?.riskLevels,
    compartments: state.bootstrap?.compartments,
    onChange: () => refreshView(),
  });
  $('#sync-status').textContent = '归并模块已加载';
  await refreshView();
  await state.sync.notifyPending();
  return state.sync;
}

// 重新计算「服务端态 + 待传叠加」并刷新所有视图。
async function refreshView() {
  if (!state.sync) return;
  const pending = await state.sync.pendingOps();
  state.pending = pending;
  const merged = overlayState(state.serverState, pending);
  state.merge?.renderMerged(merged, state.serverState);
  renderPending(pending.length);
  await renderDispatch(merged);
}

// ---------- 旧实现缺陷演示（懒加载） ----------
async function ensureLegacyDemo() {
  if (state.legacy) return state.legacy;
  const { mountLegacyDemo } = await import('./lib/legacy-demo.js');
  state.legacy = mountLegacyDemo({ root: $('#legacy-root'), toast });
  return state.legacy;
}

// ---------- 装备配发（独立便捷模块，也在展开后按需加载） ----------
async function ensureDispatchModule() {
  if (state.dispatch) return state.dispatch;
  const { mountDispatch } = await import('./lib/dispatch-view.js');
  state.dispatch = mountDispatch({
    root: $('#dispatch-root'),
    badge: $('#dispatch-badge'),
    getAlarmKey: () => state.incident,
    catalog: state.bootstrap?.equipmentCatalog,
    toast,
  });
  return state.dispatch;
}

async function loadDispatch() {
  state._dispatchRequested = true;
  $('#dispatch-panel').hidden = false;
  await ensureDispatchModule();
  await renderDispatch();
}

async function renderDispatch(merged) {
  // 首屏不加载配发模块以守住包体预算；用户点击或定版后才加载。
  if (!state.dispatch && !state._dispatchRequested) return;
  const mod = await ensureDispatchModule();
  mod.update({ merged: merged || state.serverState, serverState: state.serverState });
}

// ---------- 重连 ----------
async function onReconnect() {
  if (!isOnline()) return;
  if (!state.sync) return; // 归并模块未展开则无需处理
  await state.sync.flush({ reason: 'reconnect' });
  await loadSummary();
  await refreshView();
}

// ---------- 广播通道 ----------
function setupChannel() {
  if (typeof BroadcastChannel === 'undefined') return;
  state.channel = new BroadcastChannel('ff-sync');
  state.channel.onmessage = async (ev) => {
    const msg = ev.data || {};
    if (msg.type === 'server' && msg.state) {
      state.serverState = msg.state;
      await refreshView();
    } else if (msg.type === 'changed' || msg.type === 'drain') {
      if (state.sync) await refreshView();
    }
  };
}

// ---------- 定版 / 配发联动 ----------
async function finalizeAndDispatch() {
  if (!state.sync) return;
  await state.sync.commitEdit({ kind: 'finalize' });
  await state.sync.flush({ reason: 'finalize' });
  const res = await fetch(`/api/alarms/${encodeURIComponent(state.incident)}`);
  if (res.ok) {
    state.serverState = await res.json();
    await refreshView();
  }
  // 打开配发面板并加载模块。
  await loadDispatch();
  document.getElementById('dispatch-root').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function toast(msg, kind = 'info') {
  let el = document.querySelector('.toast');
  if (!el) {
    el = document.createElement('div');
    el.className = 'toast';
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('show'), 2200);
}

// ---------- 服务端确认态拉取 ----------
async function fetchServerState() {
  try {
    const res = await fetch(`/api/alarms/${encodeURIComponent(state.incident)}`);
    if (res.ok) {
      state.serverState = await res.json();
    } else {
      state.serverState = null;
    }
  } catch {
    /* 离线：保留本地叠加预览 */
  }
  return state.serverState;
}

// ---------- 事件接线 ----------
async function bind() {
  $('#incident-id').value = state.incident;
  $('#incident-id').addEventListener('change', async (e) => {
    state.incident = e.target.value.trim() || state.incident;
    location.hash = '';
    state.serverState = null;
    // 重建引擎以切换标识。
    state.sync = null;
    state.merge = null;
    $('#merge-root').innerHTML = '';
    await ensureMergeModule();
    await fetchServerState();
    await refreshView();
    await state.sync.notifyPending();
  });

  $('#drafts-details').addEventListener('toggle', async (e) => {
    if (e.target.open) {
      await ensureMergeModule();
      await ensureLegacyDemo();
      await refreshView();
    }
  });

  $('#btn-flush').addEventListener('click', async () => {
    if (!state.sync) await ensureMergeModule();
    if (!isOnline()) {
      toast('当前离线，改动暂存本机，联网后自动重传');
      return;
    }
    await state.sync.flush({ reason: 'manual' });
    await refreshView();
    await loadSummary();
    toast('已重连重传');
  });

  $('#net-sim').addEventListener('change', async (e) => {
    state.netSim = e.target.checked;
    renderNetBadge();
    if (isOnline()) {
      toast('已恢复联网，开始重传');
      await onReconnect();
    } else {
      toast('已模拟断网，改动将暂存本机');
    }
  });

  window.addEventListener('online', () => {
    renderNetBadge();
    toast('网络恢复，自动重连');
    onReconnect();
  });
  window.addEventListener('offline', () => {
    renderNetBadge();
    toast('网络断开，转入离线暂存');
  });

  $('#btn-load-dispatch')?.addEventListener('click', async () => {
    await loadDispatch();
  });

  $('#btn-toggle-dispatch').addEventListener('click', async () => {
    await loadDispatch();
    $('#dispatch-panel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });

  // 提供截图/测试用的便捷钩子。
  window.__ff = {
    state,
    ensureMergeModule,
    ensureDispatchModule,
    ensureLegacyDemo,
    refreshView,
    onReconnect,
    finalizeAndDispatch,
    loadDispatch,
    loadSummary,
    setIncident: async (id) => {
      state.incident = id;
      $('#incident-id').value = id;
      state.serverState = null;
      state.sync = null;
      state.merge = null;
      $('#merge-root').innerHTML = '';
      await ensureMergeModule();
      await fetchServerState();
      await refreshView();
      await state.sync.notifyPending();
    },
  };
}

// ---------- 启动 ----------
async function boot() {
  state.deviceId = ensureDeviceId();
  $('#device-badge').textContent = `页面 ${state.deviceId}`;
  setupChannel();
  renderNetBadge();
  await bind();
  await loadSummary();
  // 尝试读取服务端确认态（若该火警已存在）。
  await fetchServerState();
  // 配发面板：若已展示过则加载。
  await renderDispatch();

  // 注册 Service Worker，保证刷新/断网下页面壳可续。
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  // 待传计数在归并模块未加载前也可从 IndexedDB 快速读出。
  try {
    const { getAllOps } = await import('./lib/idb.js');
    const ops = (await getAllOps(state.incident)).filter((o) => !o.synced);
    renderPending(ops.length);
  } catch {
    /* ignore */
  }
}

boot();
