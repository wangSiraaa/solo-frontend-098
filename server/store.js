// 领域状态：火警归并（幂等 + 因果有序）与扑火装备配发。
// 关键点：服务端对每个火警保存全部算子，每次按「因果全序」重新折叠，
// 因此结果与到达顺序无关；双页并发重放同一批算子必然收敛到同一状态。

import { createSeed, EQUIPMENT_CATALOG } from './data.js';

let orderSeq = 0;

function nowIso() {
  return new Date().toISOString();
}

function clampText(value, max = 256) {
  return String(value ?? '').slice(0, max);
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

const VALID_FIELDS = new Set(['compartmentId', 'burnedArea', 'riskLevel']);
const SEVERITY = { 一级: 4, 二级: 3, 三级: 2, 四级: 1 };

// 因果序：先比 Lamport 逻辑时钟，再比设备号与设备内序号，
// 构成全序且与到达顺序无关。
export function compareOrder(a, b) {
  if (a.lamport !== b.lamport) return a.lamport - b.lamport;
  if (a.deviceId !== b.deviceId) return a.deviceId < b.deviceId ? -1 : 1;
  return a.seq - b.seq;
}

function opOrder(op) {
  return { lamport: Number(op.lamport) || 0, deviceId: String(op.deviceId || ''), seq: Number(op.seq) || 0 };
}

function greaterOrder(a, b) {
  return !b || compareOrder(a, b) > 0;
}

// 对算子集合做确定性折叠。客户端使用完全相同的算法。
export function foldOps(opsIterable) {
  const seen = new Set();
  const ops = [];
  for (const op of opsIterable) {
    if (!op || typeof op.opId !== 'string' || seen.has(op.opId)) continue;
    seen.add(op.opId);
    ops.push(op);
  }
  ops.sort((a, b) => {
    const c = compareOrder(opOrder(a), opOrder(b));
    return c !== 0 ? c : a.opId < b.opId ? -1 : 1;
  });

  const fieldRegs = {};
  const itemRegs = {};
  let count = 0;
  let finalized = false;
  let finalizedRevision = 0;

  for (const op of ops) {
    count += 1;
    if (op.kind === 'finalize') {
      finalized = true;
      finalizedRevision = count;
      continue;
    }
    // 任何在定版之后（因果序）的实质改动都会解除定版，需要重新定版。
    finalized = false;
    const ord = opOrder(op);
    if (op.kind === 'field' && VALID_FIELDS.has(op.field)) {
      const cur = fieldRegs[op.field];
      if (!greaterOrder(ord, cur?.order)) continue;
      const value = op.field === 'burnedArea' ? Number(op.value) : clampText(op.value);
      if (op.field === 'burnedArea' && !isFiniteNumber(value)) continue;
      fieldRegs[op.field] = { order: ord, value };
    } else if (op.kind === 'item') {
      const key = clampText(op.equipmentKey, 64);
      if (!EQUIPMENT_CATALOG[key]) continue;
      const qty = Number(op.qty);
      if (!isFiniteNumber(qty) || qty < 0) continue;
      const cur = itemRegs[key];
      if (!greaterOrder(ord, cur?.order)) continue;
      itemRegs[key] = { order: ord, qty, removed: qty === 0 };
    }
  }

  const fields = { compartmentId: null, burnedArea: null, riskLevel: null };
  const present = {};
  const orders = { fields: {}, items: {} };
  for (const [field, reg] of Object.entries(fieldRegs)) {
    fields[field] = reg.value;
    present[field] = true;
    orders.fields[field] = reg.order;
  }
  const items = {};
  const itemList = [];
  for (const [key, reg] of Object.entries(itemRegs)) {
    orders.items[key] = reg.order;
    if (reg.removed || reg.qty <= 0) continue;
    items[key] = reg.qty;
    itemList.push({ equipmentKey: key, qty: reg.qty });
  }
  itemList.sort((a, b) => a.equipmentKey.localeCompare(b.equipmentKey));

  return {
    fields,
    present,
    orders,
    items,
    itemList,
    revision: count,
    finalized,
    finalizedRevision,
    opCount: count,
  };
}

export class Store {
  constructor({ clock = nowIso } = {}) {
    this.clock = clock;
    this.reset();
  }

  reset() {
    const seed = createSeed(new Date());
    this.seed = seed;
    this.compartments = new Map(seed.compartments.map((c) => [c.code, c]));
    this.inventory = {};
    for (const [code, equip] of Object.entries(seed.inventory)) {
      this.inventory[code] = {};
      for (const [k, v] of Object.entries(equip)) {
        this.inventory[code][k] = { stock: v.stock, reserve: v.reserve };
      }
    }
    this.alarms = new Map(); // alarmKey -> { ops: Map<opId,op>, createdAt, updatedAt }
    this.dispatchOrders = [];
    this.dispatchIndex = new Map(); // `${alarmKey}::${revision}` -> order
    this.naiveReports = [];
    this.naiveSlot = new Map();
    orderSeq = 0;
  }

  // ---------- 火警归并 ----------

  _ensureAlarm(alarmKey, deviceId) {
    let alarm = this.alarms.get(alarmKey);
    if (!alarm) {
      alarm = { alarmKey, deviceId: deviceId || null, ops: new Map(), createdAt: this.clock(), updatedAt: this.clock() };
      this.alarms.set(alarmKey, alarm);
    }
    return alarm;
  }

  alarmState(alarm) {
    const folded = foldOps(alarm.ops.values());
    return {
      alarmKey: alarm.alarmKey,
      deviceId: alarm.deviceId,
      fields: folded.fields,
      present: folded.present,
      orders: folded.orders,
      items: folded.items,
      itemList: folded.itemList,
      revision: folded.revision,
      finalized: folded.finalized,
      finalizedRevision: folded.finalizedRevision,
      updatedAt: alarm.updatedAt,
    };
  }

  getAlarm(alarmKey) {
    const alarm = this.alarms.get(alarmKey);
    return alarm ? this.alarmState(alarm) : null;
  }

  applyOps({ alarmKey, deviceId, ops }) {
    if (!alarmKey || typeof alarmKey !== 'string') {
      return { ok: false, status: 400, code: 'BAD_ALARM_KEY', message: '缺少 alarmKey' };
    }
    if (!Array.isArray(ops)) {
      return { ok: false, status: 400, code: 'BAD_OPS', message: 'ops 必须为数组' };
    }
    for (const op of ops) {
      if (!op || typeof op.opId !== 'string' || !Number.isFinite(op.seq) || !Number.isFinite(op.lamport)) {
        return { ok: false, status: 400, code: 'BAD_OP', message: '算子缺少 opId/seq/lamport' };
      }
    }
    const alarm = this._ensureAlarm(alarmKey, deviceId);
    const ackedOpIds = [];
    for (const op of ops) {
      ackedOpIds.push(op.opId);
      // 幂等：同一算子重复到达只保留一份。
      if (!alarm.ops.has(op.opId)) {
        alarm.ops.set(op.opId, {
          opId: op.opId,
          kind: op.kind,
          field: op.field,
          value: op.value,
          equipmentKey: op.equipmentKey,
          qty: op.qty,
          deviceId: op.deviceId || deviceId || '',
          seq: op.seq,
          lamport: op.lamport,
        });
      }
    }
    if (deviceId && !alarm.deviceId) alarm.deviceId = deviceId;
    alarm.updatedAt = this.clock();
    const state = this.alarmState(alarm);
    return { ok: true, ackedOpIds, ...state, state };
  }

  // ---------- 扑火装备配发 ----------

  dispatch({ alarmKey, compartmentId, revision, items }) {
    const alarm = this.alarms.get(alarmKey);
    if (!alarm) {
      return { ok: false, status: 404, code: 'ALARM_NOT_FOUND', message: '火警不存在' };
    }
    const state = this.alarmState(alarm);
    const currentRevision = state.revision;

    if (!state.finalized || state.finalizedRevision !== currentRevision) {
      return { ok: false, status: 409, code: 'ALARM_NOT_FINALIZED', message: '火警尚未定版' };
    }
    // 旧视图断链：修订次必须与当前定版一致。
    if (typeof revision !== 'number' || revision !== currentRevision) {
      return {
        ok: false,
        status: 409,
        code: 'STALE_REVISION',
        message: '视图已过期：修订次与定版不一致',
        expectedRevision: currentRevision,
      };
    }

    const compartmentCode = state.fields.compartmentId;
    if (compartmentId && compartmentId !== compartmentCode) {
      return { ok: false, status: 409, code: 'STALE_VIEW', message: '林班编号与定版不符' };
    }
    const compartment = this.compartments.get(compartmentCode);
    if (!compartment) {
      return { ok: false, status: 422, code: 'UNKNOWN_COMPARTMENT', message: '未知林班' };
    }

    // 同一火警同一修订次幂等：返回既有单据，终身不可修改。
    const idemKey = `${alarmKey}::${revision}`;
    if (this.dispatchIndex.has(idemKey)) {
      return { ok: true, order: this.dispatchIndex.get(idemKey), idempotent: true };
    }

    // 审核应急防火令。
    if (compartment.banStatus === 'closed') {
      return {
        ok: false,
        status: 422,
        code: 'FIRE_BAN_CLOSED',
        message: `林区应急防火令已关停林班 ${compartmentCode}`,
      };
    }

    // 待配发清单以请求为准（改版后可按新清单重开），但必须合法。
    const requested = Array.isArray(items) && items.length ? items : state.itemList;
    const normalized = [];
    for (const entry of requested) {
      const equipmentKey = clampText(entry?.equipmentKey, 64);
      const qty = Number(entry?.qty);
      if (!EQUIPMENT_CATALOG[equipmentKey]) {
        return { ok: false, status: 422, code: 'UNKNOWN_EQUIPMENT', message: `未知装备 ${equipmentKey}` };
      }
      if (!isFiniteNumber(qty) || qty <= 0) {
        return { ok: false, status: 422, code: 'BAD_QTY', message: '装备数量非法' };
      }
      normalized.push({ equipmentKey, qty });
    }
    if (normalized.length === 0) {
      return { ok: false, status: 422, code: 'EMPTY_ITEMS', message: '装备清单为空' };
    }

    // 审核分库保底库存：发料后不得跌破保底。
    const inventory = this.inventory[compartmentCode] || {};
    const shortages = [];
    for (const { equipmentKey, qty } of normalized) {
      const bin = inventory[equipmentKey];
      if (!bin) {
        shortages.push({ equipmentKey, requested: qty, available: 0 });
        continue;
      }
      const available = bin.stock - bin.reserve;
      if (qty > available) {
        shortages.push({ equipmentKey, requested: qty, available, reserve: bin.reserve, stock: bin.stock });
      }
    }
    if (shortages.length) {
      return {
        ok: false,
        status: 422,
        code: 'RESERVE_DEPLETED',
        message: '分库保底库存告罄，退单',
        shortages,
      };
    }

    // 发料：扣减库存；订单签发后终身不可修改。
    const ledger = [];
    for (const { equipmentKey, qty } of normalized) {
      const bin = inventory[equipmentKey];
      bin.stock -= qty;
      ledger.push({ equipmentKey, qty, stockAfter: bin.stock, reserve: bin.reserve });
    }
    orderSeq += 1;
    const order = deepFreeze({
      id: `FFD-${String(orderSeq).padStart(4, '0')}`,
      alarmKey,
      compartmentId: compartmentCode,
      revision,
      items: normalized.map((x) => ({ ...x })),
      ledger: ledger.map((x) => ({ ...x })),
      status: 'issued',
      issuedAt: this.clock(),
    });
    this.dispatchOrders.push(order);
    this.dispatchIndex.set(idemKey, order);
    return { ok: true, order, idempotent: false };
  }

  listOrders(alarmKey) {
    return alarmKey ? this.dispatchOrders.filter((o) => o.alarmKey === alarmKey) : [...this.dispatchOrders];
  }

  inventorySnapshot(compartmentCode) {
    if (compartmentCode) return { [compartmentCode]: this.inventory[compartmentCode] || {} };
    return this.inventory;
  }

  // ---------- 朴素实现（仅用于缺陷复现） ----------

  naiveReport({ alarmKey, pageId, doc }) {
    if (!alarmKey) return { ok: false, status: 400, code: 'BAD_ALARM_KEY' };
    const record = {
      id: `naive-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      alarmKey,
      pageId: pageId || 'page',
      doc: doc || {},
      at: this.clock(),
    };
    this.naiveReports.push(record);
    // 旧实现：整包覆盖，后到者把先到者冲掉。
    this.naiveSlot.set(alarmKey, record.doc);
    return { ok: true, record };
  }

  naiveState(alarmKey) {
    return {
      reports: this.naiveReports.filter((r) => r.alarmKey === alarmKey),
      slot: this.naiveSlot.get(alarmKey) || null,
    };
  }

  // ---------- 当日林班火警总表 ----------

  todaySummary() {
    const day = new Date().toISOString().slice(0, 10);
    const byCompartment = new Map();
    const merge = (code, burnedArea, riskLevel, updatedAt, source) => {
      const prev = byCompartment.get(code);
      if (!prev) {
        byCompartment.set(code, {
          compartmentId: code,
          name: this.compartments.get(code)?.name || code,
          burnedArea: Number(burnedArea) || 0,
          riskLevel,
          updatedAt,
          sources: [source],
        });
        return;
      }
      prev.burnedArea += Number(burnedArea) || 0;
      if ((SEVERITY[riskLevel] || 0) > (SEVERITY[prev.riskLevel] || 0)) prev.riskLevel = riskLevel;
      if (updatedAt > prev.updatedAt) prev.updatedAt = updatedAt;
      prev.sources.push(source);
    };

    for (const row of this.seed.todayAlarms) {
      merge(row.fields.compartmentId, row.fields.burnedArea, row.fields.riskLevel, row.updatedAt, row.id);
    }
    for (const alarm of this.alarms.values()) {
      const st = this.alarmState(alarm);
      if (!st.fields.compartmentId) continue;
      merge(st.fields.compartmentId, st.fields.burnedArea, st.fields.riskLevel, alarm.updatedAt, alarm.alarmKey);
    }

    const rows = [...byCompartment.values()].sort((a, b) => a.compartmentId.localeCompare(b.compartmentId));
    return {
      day,
      generatedAt: this.clock(),
      compartments: [...this.compartments.values()],
      equipmentCatalog: EQUIPMENT_CATALOG,
      riskLevels: this.seed.riskLevels,
      rows,
    };
  }
}

function deepFreeze(obj) {
  for (const v of Object.values(obj)) {
    if (v && typeof v === 'object') deepFreeze(v);
  }
  return Object.freeze(obj);
}
