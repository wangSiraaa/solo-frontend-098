import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../server/index.js';
import { Store, foldOps } from '../server/store.js';

async function withServer(fn) {
  const store = new Store();
  const server = createServer({ store });
  await new Promise((r) => server.listen(0, r));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    return await fn(base, store);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

const post = (base, path, body) =>
  fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const get = (base, path) => fetch(base + path).then((r) => r.json());

const field = (opId, deviceId, seq, lamport, f, v) => ({ opId, deviceId, seq, lamport, kind: 'field', field: f, value: v });
const item = (opId, deviceId, seq, lamport, k, q) => ({ opId, deviceId, seq, lamport, kind: 'item', equipmentKey: k, qty: q });
const fin = (opId, deviceId, seq, lamport) => ({ opId, deviceId, seq, lamport, kind: 'finalize' });

function buildDoc(alarmKey = 'FIRE-A', extra = []) {
  return [
    field('f1', 'p-l', 1, 1, 'compartmentId', 'LC-101'),
    field('f2', 'p-l', 2, 2, 'burnedArea', 12.5),
    field('f3', 'p-l', 3, 3, 'riskLevel', '二级'),
    item('i1', 'p-r', 1, 4, 'blower', 2),
    item('i2', 'p-r', 2, 5, 'retardant', 6),
    item('i3', 'p-r', 3, 6, 'chainsaw', 1),
    ...extra,
  ];
}

test('重连并发只落一笔：双页重复提交同一批算子，最终单火警单状态', async () => {
  await withServer(async (base) => {
    const ops = buildDoc('FIRE-A');
    // 两页几乎同时提交整批（模拟乐观直传双倍在途）。
    await Promise.all([
      post(base, '/api/alarms/FIRE-A/sync', { deviceId: 'p-l', ops }),
      post(base, '/api/alarms/FIRE-A/sync', { deviceId: 'p-r', ops: [...ops].reverse() }),
    ]);
    // 再补一次定版。
    await post(base, '/api/alarms/FIRE-A/sync', { deviceId: 'p-l', ops: [fin('fin1', 'p-l', 4, 7)] });
    const dbg = await get(base, '/api/debug/state');
    assert.equal(dbg.alarmCount, 1, '只应存在一笔火警');
    const st = dbg.alarms[0];
    assert.deepEqual(st.fields, { compartmentId: 'LC-101', burnedArea: 12.5, riskLevel: '二级' });
    assert.deepEqual(st.items, { blower: 2, retardant: 6, chainsaw: 1 });
    assert.equal(st.revision, 7, '修订次等于算子集合大小，与到达顺序无关');
    assert.equal(st.finalized, true);
  });
});

test('因果有序归并：乱序到达仍按 Lamport/设备序收敛，最后写者胜', async () => {
  await withServer(async (base) => {
    // p-l 先写 burnedArea=10（seq1,lamport1），p-r 后写 burnedArea=99（seq1,lamport2）。
    await post(base, '/api/alarms/FIRE-B/sync', {
      deviceId: 'p-r',
      ops: [field('b2', 'p-r', 1, 2, 'burnedArea', 99)],
    });
    // 迟到的更早算子不应覆盖。
    await post(base, '/api/alarms/FIRE-B/sync', {
      deviceId: 'p-l',
      ops: [field('b1', 'p-l', 1, 1, 'burnedArea', 10)],
    });
    const st = await get(base, '/api/alarms/FIRE-B');
    assert.equal(st.fields.burnedArea, 99);
    // 再发一个更高 lamport 的更新，应覆盖。
    await post(base, '/api/alarms/FIRE-B/sync', {
      deviceId: 'p-l',
      ops: [field('b3', 'p-l', 2, 3, 'burnedArea', 42)],
    });
    const st2 = await get(base, '/api/alarms/FIRE-B');
    assert.equal(st2.fields.burnedArea, 42);
  });
});

test('多轮增删改依序归并：装备新增/改量/删除收敛正确', async () => {
  await withServer(async (base) => {
    await post(base, '/api/alarms/FIRE-C/sync', {
      deviceId: 'p-l',
      ops: [
        item('i-a', 'p-l', 1, 1, 'blower', 3),
        item('i-b', 'p-l', 2, 2, 'retardant', 5),
      ],
    });
    await post(base, '/api/alarms/FIRE-C/sync', {
      deviceId: 'p-r',
      ops: [
        item('i-c', 'p-r', 1, 3, 'blower', 8), // 改量
        { opId: 'i-d', deviceId: 'p-r', seq: 2, lamport: 4, kind: 'item', equipmentKey: 'retardant', qty: 0 }, // 删除
        item('i-e', 'p-r', 3, 5, 'chainsaw', 2), // 新增
      ],
    });
    const st = await get(base, '/api/alarms/FIRE-C');
    assert.deepEqual(st.items, { blower: 8, chainsaw: 2 });
    assert.equal(st.revision, 5);
  });
});

test('配发：定版后可签发，同修订次幂等且旧单不可改', async () => {
  await withServer(async (base) => {
    await post(base, '/api/alarms/FIRE-D/sync', {
      deviceId: 'p-l',
      ops: [...buildDoc('FIRE-D'), fin('finD', 'p-l', 4, 7)],
    });
    const st = await get(base, '/api/alarms/FIRE-D');
    assert.equal(st.finalizedRevision, st.revision);
    const r1 = await (await post(base, '/api/dispatch', {
      alarmKey: 'FIRE-D',
      compartmentId: 'LC-101',
      revision: st.revision,
      items: st.itemList,
    })).json();
    assert.equal(r1.ok, true);
    assert.equal(r1.order.compartmentId, 'LC-101');
    // 同修订次再提交 -> 幂等，返回同一单。
    const r2 = await (await post(base, '/api/dispatch', {
      alarmKey: 'FIRE-D',
      compartmentId: 'LC-101',
      revision: st.revision,
      items: st.itemList,
    })).json();
    assert.equal(r2.ok, true);
    assert.equal(r2.idempotent, true);
    assert.equal(r2.order.id, r1.order.id);
    const orders = await get(base, '/api/dispatch?alarmKey=FIRE-D');
    assert.equal(orders.orders.length, 1);
  });
});

test('配发：改版后可按新清单重开配发单，旧单保持原样', async () => {
  await withServer(async (base) => {
    await post(base, '/api/alarms/FIRE-E/sync', {
      deviceId: 'p-l',
      ops: [...buildDoc('FIRE-E'), fin('finE1', 'p-l', 4, 7)],
    });
    let st = await get(base, '/api/alarms/FIRE-E');
    const first = await (await post(base, '/api/dispatch', {
      alarmKey: 'FIRE-E',
      compartmentId: 'LC-101',
      revision: st.revision,
      items: st.itemList,
    })).json();
    assert.equal(first.ok, true);

    // 改版：新增装备并重新定版（更高 lamport）。
    await post(base, '/api/alarms/FIRE-E/sync', {
      deviceId: 'p-r',
      ops: [
        item('upd1', 'p-r', 1, 20, 'blower', 4),
        fin('finE2', 'p-r', 2, 21),
      ],
    });
    st = await get(base, '/api/alarms/FIRE-E');
    assert.equal(st.finalized, true);
    assert.ok(st.revision > first.order.revision);
    const second = await (await post(base, '/api/dispatch', {
      alarmKey: 'FIRE-E',
      compartmentId: 'LC-101',
      revision: st.revision,
      items: st.itemList,
    })).json();
    assert.equal(second.ok, true);
    assert.notEqual(second.order.id, first.order.id);

    const orders = (await get(base, '/api/dispatch?alarmKey=FIRE-E')).orders;
    assert.equal(orders.length, 2);
    // 首单手原封不动。
    const persistedFirst = orders.find((o) => o.id === first.order.id);
    assert.deepEqual(persistedFirst.items, first.order.items);
    assert.equal(persistedFirst.revision, first.order.revision);
  });
});

test('配发：旧视图断链 -> STALE_REVISION 退单', async () => {
  await withServer(async (base) => {
    await post(base, '/api/alarms/FIRE-F/sync', {
      deviceId: 'p-l',
      ops: [...buildDoc('FIRE-F'), fin('finF1', 'p-l', 4, 7)],
    });
    const stale = await get(base, '/api/alarms/FIRE-F');
    // 改版后，用旧 revision 提交。
    await post(base, '/api/alarms/FIRE-F/sync', {
      deviceId: 'p-r',
      ops: [item('f-upd', 'p-r', 1, 20, 'blower', 5), fin('f-fin2', 'p-r', 2, 21)],
    });
    const res = await post(base, '/api/dispatch', {
      alarmKey: 'FIRE-F',
      compartmentId: 'LC-101',
      revision: stale.revision,
      items: stale.itemList,
    });
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.code, 'STALE_REVISION');
    assert.ok(body.expectedRevision > stale.revision);
  });
});

test('配发：防火令关停退单，邻近林班照常放行', async () => {
  await withServer(async (base) => {
    // LC-103 防火令 closed。
    await post(base, '/api/alarms/FIRE-G/sync', {
      deviceId: 'p-l',
      ops: [
        field('g1', 'p-l', 1, 1, 'compartmentId', 'LC-103'),
        field('g2', 'p-l', 2, 2, 'burnedArea', 4),
        item('g3', 'p-l', 3, 3, 'blower', 1),
        fin('g4', 'p-l', 4, 4),
      ],
    });
    const st = await get(base, '/api/alarms/FIRE-G');
    const closed = await post(base, '/api/dispatch', {
      alarmKey: 'FIRE-G',
      compartmentId: 'LC-103',
      revision: st.revision,
      items: st.itemList,
    });
    assert.equal(closed.status, 422);
    assert.equal((await closed.json()).code, 'FIRE_BAN_CLOSED');

    // LC-104 防火令生效且库存充足 -> 放行。
    await post(base, '/api/alarms/FIRE-H/sync', {
      deviceId: 'p-l',
      ops: [
        field('h1', 'p-l', 1, 1, 'compartmentId', 'LC-104'),
        item('h2', 'p-l', 2, 2, 'blower', 1),
        fin('h3', 'p-l', 3, 3),
      ],
    });
    const stH = await get(base, '/api/alarms/FIRE-H');
    const ok = await (await post(base, '/api/dispatch', {
      alarmKey: 'FIRE-H',
      compartmentId: 'LC-104',
      revision: stH.revision,
      items: stH.itemList,
    })).json();
    assert.equal(ok.ok, true);
    assert.equal(ok.order.compartmentId, 'LC-104');
  });
});

test('配发：保底库存告罄退单', async () => {
  await withServer(async (base) => {
    // LC-106 风力灭火机 stock=6 reserve=6 -> 可用 0。
    await post(base, '/api/alarms/FIRE-I/sync', {
      deviceId: 'p-l',
      ops: [
        field('i1', 'p-l', 1, 1, 'compartmentId', 'LC-106'),
        item('i2', 'p-l', 2, 2, 'blower', 1),
        fin('i3', 'p-l', 3, 3),
      ],
    });
    const st = await get(base, '/api/alarms/FIRE-I');
    const res = await post(base, '/api/dispatch', {
      alarmKey: 'FIRE-I',
      compartmentId: 'LC-106',
      revision: st.revision,
      items: st.itemList,
    });
    assert.equal(res.status, 422);
    const body = await res.json();
    assert.equal(body.code, 'RESERVE_DEPLETED');
    assert.ok(body.shortages.length >= 1);
  });
});

test('配发：未定版退单', async () => {
  await withServer(async (base) => {
    await post(base, '/api/alarms/FIRE-J/sync', {
      deviceId: 'p-l',
      ops: buildDoc('FIRE-J'), // 无 finalize
    });
    const st = await get(base, '/api/alarms/FIRE-J');
    const res = await post(base, '/api/dispatch', {
      alarmKey: 'FIRE-J',
      compartmentId: 'LC-101',
      revision: st.revision,
      items: st.itemList,
    });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).code, 'ALARM_NOT_FINALIZED');
  });
});

test('总表：归并火警并入当日总表', async () => {
  await withServer(async (base, store) => {
    const before = await get(base, '/api/bootstrap');
    const beforeRow = before.rows.find((r) => r.compartmentId === 'LC-101');
    const beforeArea = beforeRow ? beforeRow.burnedArea : 0;
    await post(base, '/api/alarms/FIRE-K/sync', {
      deviceId: 'p-l',
      ops: [
        field('k1', 'p-l', 1, 1, 'compartmentId', 'LC-101'),
        field('k2', 'p-l', 2, 2, 'burnedArea', 7),
        field('k3', 'p-l', 3, 3, 'riskLevel', '一级'),
      ],
    });
    const after = await get(base, '/api/bootstrap');
    const row = after.rows.find((r) => r.compartmentId === 'LC-101');
    assert.ok(row.burnedArea >= beforeArea + 7);
    assert.equal(row.riskLevel, '一级');
  });
});

test('朴素缺陷复现：双页整包直传产生两笔且旧稿回盖', async () => {
  await withServer(async (base) => {
    await post(base, '/api/naive/report', {
      alarmKey: 'N1',
      pageId: 'left',
      doc: { compartmentId: 'LC-101', burnedArea: 5, items: {} },
    });
    await post(base, '/api/naive/report', {
      alarmKey: 'N1',
      pageId: 'right',
      doc: { compartmentId: 'LC-101', burnedArea: 5, items: { blower: 2 } },
    });
    const st = await get(base, '/api/naive/state?alarmKey=N1');
    assert.equal(st.reports.length, 2, '双页各造一笔 -> 重复火警');
    assert.deepEqual(st.slot.items, { blower: 2 });
    // 左页旧稿后到，回盖掉右页装备。
    await post(base, '/api/naive/report', {
      alarmKey: 'N1',
      pageId: 'left',
      doc: { compartmentId: 'LC-101', burnedArea: 5, items: {} },
    });
    const st2 = await get(base, '/api/naive/state?alarmKey=N1');
    assert.equal(st2.reports.length, 3);
    assert.deepEqual(st2.slot.items, {}, '旧稿回盖，装备丢失');
  });
});

test('foldOps 与到达顺序无关：任意排列得同一状态与修订次', () => {
  const ops = buildDoc('FIRE-PERM');
  const base = foldOps(ops);
  // 生成多种排列验证收敛一致。
  const perms = [
    [...ops].reverse(),
    [...ops.slice(3), ...ops.slice(0, 3)],
    [ops[2], ops[5], ops[0], ops[4], ops[1], ops[3]],
  ];
  for (const p of perms) {
    const r = foldOps(p);
    assert.equal(r.revision, base.revision);
    assert.deepEqual(r.fields, base.fields);
    assert.deepEqual(r.items, base.items);
  }
});

test('foldOps 幂等：重复算子去重后修订次不变', () => {
  const ops = buildDoc('FIRE-IDEM');
  const once = foldOps(ops);
  const twice = foldOps([...ops, ...ops]);
  assert.equal(twice.revision, once.revision);
  assert.deepEqual(twice.items, once.items);
});

test('foldOps 因果：更高 Lamport 的改动胜出，迟到的更早算子被忽略', () => {
  const ops = [
    field('x1', 'p-l', 1, 5, 'burnedArea', 20),
    field('x2', 'p-r', 1, 9, 'burnedArea', 3),
    // 更早(lamport 2)但设备序更大，仍不应覆盖 lamport 9。
    field('x3', 'p-z', 1, 2, 'burnedArea', 99),
  ];
  const r = foldOps(ops);
  assert.equal(r.fields.burnedArea, 3);
});
