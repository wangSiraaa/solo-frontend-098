// 客户端同步引擎（按需懒加载）。
// 设计：
// - 未发算子先写同源 IndexedDB（双页共享），断网/重载/关页都不丢。
// - Lamport 逻辑时钟与设备内 seq 在 IndexedDB 事务内原子取号，跨页获得与实时一致的全序。
// - 重连时乐观直传：双页各自并发提交同一批共享队列，后端按 opId 幂等 + 因果折叠，
//   只落一单；确认后删除已同步算子，待传队列清零、内存有界。
// - 展示以「服务端确认态 + 本地待传算子上叠加」为准，避免清队列后视图丢失。

import { getAllOps, markSynced, deleteOps, getMeta, openDb } from './idb.js';

const UUID = () =>
  (crypto.randomUUID && crypto.randomUUID()) ||
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

export function compareOrder(a, b) {
  if (a.lamport !== b.lamport) return a.lamport - b.lamport;
  if (a.deviceId !== b.deviceId) return a.deviceId < b.deviceId ? -1 : 1;
  return (a.seq || 0) - (b.seq || 0);
}

// 在单个 IndexedDB 事务内原子取号并落算子。
async function commitOp(alarmKey, deviceId, payload) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(['ops', 'meta'], 'readwrite');
    const meta = t.objectStore('meta');
    const opStore = t.objectStore('ops');

    const lamportReq = meta.get('lamport');
    lamportReq.onsuccess = () => {
      const lamport = (lamportReq.result?.value || 0) + 1;
      meta.put({ key: 'lamport', value: lamport });
      const seqReq = meta.get(`seq:${deviceId}`);
      seqReq.onsuccess = () => {
        const seq = (seqReq.result?.value || 0) + 1;
        meta.put({ key: `seq:${deviceId}`, value: seq });
        const op = {
          opId: UUID(),
          alarmKey,
          deviceId,
          seq,
          lamport,
          createdAt: Date.now(),
          synced: false,
          ...payload,
        };
        opStore.put(op);
        t.oncomplete = () => resolve(op);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error || new Error('aborted'));
      };
      seqReq.onerror = () => reject(seqReq.error);
    };
    lamportReq.onerror = () => reject(lamportReq.error);
  });
}

export function createSyncEngine({ incident, deviceId, channel, log, onServerState, onPending, onEdit, canReachServer }) {
  let flushing = null;
  let queued = false;
  let metrics = []; // 每轮重连收敛耗时(ms)
  const online = typeof canReachServer === 'function' ? canReachServer : () => navigator.onLine;

  async function pendingOps() {
    const all = await getAllOps(incident);
    return all.filter((o) => !o.synced).sort(compareOrder);
  }

  async function notifyPending() {
    const ops = await pendingOps();
    onPending?.(ops.length, ops);
    return ops.length;
  }

  async function edit(payload) {
    const op = await commitOp(incident, deviceId, payload);
    log?.('op', { ...payload, lamport: op.lamport, seq: op.seq });
    onEdit?.(op);
    channel?.postMessage({ type: 'changed' });
    await notifyPending();
    return op;
  }

  async function commitEdit(payload) {
    const op = await edit(payload);
    if (online()) await flush({ reason: 'edit' });
    return op;
  }

  async function flush({ reason = 'manual' } = {}) {
    if (flushing) {
      queued = true;
      return flushing;
    }
    flushing = (async () => {
      const t0 = performance.now();
      let sent = 0;
      try {
        do {
          queued = false;
          const ops = await pendingOps();
          if (!ops.length) break;
          sent += ops.length;
          let res;
          try {
            res = await fetch(`/api/alarms/${encodeURIComponent(incident)}/sync`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ deviceId, ops }),
            });
          } catch {
            break; // 仍离线，保留队列。
          }
          if (!res.ok) break;
          const data = await res.json();
          await markSynced(data.ackedOpIds || ops.map((o) => o.opId));
          await deleteOps(ops.map((o) => o.opId));
          onServerState?.(data.state, data);
          channel?.postMessage({ type: 'server', state: data.state });
        } while (queued);

        if (sent === 0) {
          // 重连但无待传：仍拉取一次服务端确认态以便对齐视图。
          try {
            const res = await fetch(`/api/alarms/${encodeURIComponent(incident)}`);
            if (res.ok) {
              const state = await res.json();
              onServerState?.(state);
              channel?.postMessage({ type: 'server', state });
            }
          } catch {
            /* 忽略 */
          }
        }
      } finally {
        flushing = null;
        const remaining = await notifyPending();
        const dt = performance.now() - t0;
        if (reason === 'reconnect') {
          metrics.push(dt);
          window.__ffMetrics = { convergence: metrics.slice() };
        }
        log?.('flush', { sent, remaining, elapsed: Math.round(dt * 100) / 100, reason });
      }
    })();
    return flushing;
  }

  async function stats() {
    const ops = await pendingOps();
    return { pending: ops.length, lastLamport: (await getMeta('lamport')) || 0 };
  }

  return { edit, commitEdit, flush, pendingOps, notifyPending, stats };
}
