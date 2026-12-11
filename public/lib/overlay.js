// 视图叠加：在「服务端确认态」之上叠加本地待传算子，保证乐观预览与服务端终态对齐。
// 只有本地算子的因果序严格大于服务端该字段/装备的序时，才覆盖显示。
// 自包含 compareOrder，避免连带加载归并引擎，保证首屏包体最小。

function compareOrder(a, b) {
  if (a.lamport !== b.lamport) return a.lamport - b.lamport;
  if (a.deviceId !== b.deviceId) return a.deviceId < b.deviceId ? -1 : 1;
  return (a.seq || 0) - (b.seq || 0);
}

export function overlayState(serverState, pendingOps) {
  const base = {
    fields: { compartmentId: null, burnedArea: null, riskLevel: null, ...(serverState?.fields || {}) },
    present: { ...(serverState?.present || {}) },
    orders: {
      fields: { ...(serverState?.orders?.fields || {}) },
      items: { ...(serverState?.orders?.items || {}) },
    },
    items: { ...(serverState?.items || {}) },
    revision: serverState?.revision || 0,
    finalized: serverState?.finalized || false,
    finalizedRevision: serverState?.finalizedRevision || 0,
  };

  let extra = 0;
  const pending = [...pendingOps].sort(compareOrder);
  for (const op of pending) {
    const ord = { lamport: op.lamport, deviceId: op.deviceId, seq: op.seq };
    if (op.kind === 'field') {
      const cur = base.orders.fields[op.field];
      if (cur && compareOrder(ord, cur) <= 0) continue;
      base.fields[op.field] = op.field === 'burnedArea' ? Number(op.value) : String(op.value ?? '');
      base.present[op.field] = true;
      base.orders.fields[op.field] = ord;
      extra += 1;
    } else if (op.kind === 'item') {
      const cur = base.orders.items[op.equipmentKey];
      if (cur && compareOrder(ord, cur) <= 0) continue;
      if (Number(op.qty) > 0) base.items[op.equipmentKey] = Number(op.qty);
      else delete base.items[op.equipmentKey];
      base.orders.items[op.equipmentKey] = ord;
      extra += 1;
    }
  }

  const itemList = Object.entries(base.items)
    .filter(([, q]) => q > 0)
    .map(([equipmentKey, qty]) => ({ equipmentKey, qty }))
    .sort((a, b) => a.equipmentKey.localeCompare(b.equipmentKey));

  return {
    ...base,
    itemList,
    revision: base.revision + extra,
    finalized: base.finalized && extra === 0,
    hasPending: extra > 0,
  };
}
