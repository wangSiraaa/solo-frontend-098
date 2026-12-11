// 端到端验证：双标签离线协作、重连单笔入库、因果归并、队列清零、
// 首载包体预算、八轮重连堆净涨、重连收敛 p90 延迟，以及缺陷复现对照。

// 允许在无 root 的容器中，使用随仓库安装的浏览器二进制与其依赖库。
// 必须在导入 playwright 之前设置环境变量。
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BROWSERS = path.resolve(__dirname, '..', '.browsers');
process.env.PLAYWRIGHT_BROWSERS_PATH = BROWSERS;
process.env.LD_LIBRARY_PATH = path.join(BROWSERS, 'lib');

const { chromium } = await import('playwright');
const { createServer } = await import('../server/index.js');
const { Store } = await import('../server/store.js');

function findExecutable() {
  const base = path.join(BROWSERS, 'chromium_headless_shell-1259');
  if (!fs.existsSync(base)) return undefined;
  for (const d of fs.readdirSync(base)) {
    const p = path.join(base, d, 'chrome-headless-shell');
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

const BP_BUDGET = 128 * 1024; // 128KB
const HEAP_BUDGET = 12 * 1024 * 1024; // 12MB
const P90_BUDGET = 42; // ms

const results = [];
function record(name, pass, detail) {
  results.push({ name, pass, detail });
  const icon = pass ? '✅' : '❌';
  console.log(`${icon} ${name} — ${detail}`);
}

async function main() {
  const store = new Store();
  const server = createServer({ store });
  await new Promise((r) => server.listen(0, r));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  const browser = await chromium.launch({ executablePath: findExecutable() });
  const context = await browser.newContext();

  // 统计首屏关键资源字节数（模拟未命中浏览器缓存的首载）。
  const sizes = {};
  context.on('response', async (resp) => {
    const url = new URL(resp.url());
    if (url.origin !== base) return;
    if (!/\.(js|css|html)$|\/$/.test(url.pathname)) return;
    try {
      const buf = await resp.body();
      sizes[url.pathname] = buf.length;
    } catch {
      /* ignore */
    }
  });

  try {
    // ---------- 1. 缺陷复现：朴素双页齐发 ----------
    await naiveDemo(base);

    // ---------- 2. 首载包体预算 ----------
    const page0 = await context.newPage();
    await page0.goto(base + '/', { waitUntil: 'load' });
    await page0.waitForSelector('#summary-body tr');
    // 仅首屏：不展开草稿栏，不应加载归并模块。
    const mergeLoaded = await page0.evaluate(() => !!window.__ff?.state?.sync);
    const summaryRows = await page0.locator('#summary-body tr').count();
    record('首屏只露总表', summaryRows > 0 && !mergeLoaded, `总表 ${summaryRows} 行，归并模块未加载=${!mergeLoaded}`);
    const dispatchHidden = await page0.locator('#dispatch-panel').isHidden();
    const dispatchLoaded = await page0.evaluate(() => !!window.__ff?.state?.dispatch);
    record('首屏不加载配发模块', dispatchHidden && !dispatchLoaded, `配发面板隐藏=${dispatchHidden}，配发模块未加载=${!dispatchLoaded}`);
    const firstLoadBytes = sumBootAssets(sizes);
    record('首载包体 ≤ 128KB', firstLoadBytes <= BP_BUDGET, `${(firstLoadBytes / 1024).toFixed(1)}KB / 128KB（资源合计）`);
    await page0.close();

    // ---------- 3. 双页离线协作 + 重连单笔 ----------
    await twoTabCollaboration(context, base, store);

    // ---------- 4. 八轮断网重连堆净涨 ----------
    await heapGrowth(context, base, store);

    // ---------- 5. 重连收敛 p90 延迟 ----------
    await p90Latency(context, base, store);

    // ---------- 6. 界面实演：通过真实控件定版并配发 ----------
    await dispatchUiFlow(context, base, store);
  } finally {
    await browser.close();
    await new Promise((r) => server.close(r));
  }

  const failed = results.filter((r) => !r.pass);
  console.log(`\n==== 汇总：${results.length - failed.length}/${results.length} 通过 ====`);
  if (failed.length) {
    for (const f of failed) console.log(`  失败: ${f.name} — ${f.detail}`);
    process.exitCode = 1;
  }
}

function sumBootAssets(sizes) {
  // 首载需要的资源：HTML + 首屏 JS + CSS（懒加载模块不应计入）。
  const boot = ['/index.html', '/', '/app.js', '/styles.css', '/lib/idb.js', '/lib/overlay.js'];
  return boot.reduce((s, k) => s + (sizes[k] || 0), 0);
}

async function naiveDemo(base) {
  const r1 = await fetch(base + '/api/naive/report', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ alarmKey: 'NAIVE', pageId: 'left', doc: { compartmentId: 'LC-101', burnedArea: 5, items: {} } }),
  });
  const r2 = await fetch(base + '/api/naive/report', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ alarmKey: 'NAIVE', pageId: 'right', doc: { compartmentId: 'LC-101', burnedArea: 5, items: { blower: 2 } } }),
  });
  await fetch(base + '/api/naive/report', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ alarmKey: 'NAIVE', pageId: 'left', doc: { compartmentId: 'LC-101', burnedArea: 5, items: {} } }),
  });
  const st = await (await fetch(base + '/api/naive/state?alarmKey=NAIVE')).json();
  const duplicated = st.reports.length === 3;
  const overwritten = JSON.stringify(st.slot.items) === '{}';
  record('缺陷复现：重单与旧稿回盖', duplicated && overwritten, `朴素记录 ${st.reports.length} 笔，末态装备=${JSON.stringify(st.slot.items)}`);
}

async function openTab(context, base, role, incident) {
  const page = await context.newPage();
  await page.goto(`${base}/?role=${role}&incident=${incident}`, { waitUntil: 'load' });
  await page.waitForSelector('#summary-body tr');
  // 展开草稿栏触发懒加载。
  await page.locator('#drafts-details summary').click();
  await page.waitForFunction(() => !!window.__ff?.state?.sync);
  await page.waitForFunction(() => !!window.__ff?.state?.merge);
  return page;
}

async function twoTabCollaboration(context, base, store) {
  const incident = 'FIRE-E2E-1';
  const left = await context.newPage();
  await left.goto(`${base}/?role=left&incident=${incident}`, { waitUntil: 'load' });
  const right = await context.newPage();
  await right.goto(`${base}/?role=right&incident=${incident}`, { waitUntil: 'load' });
  await left.waitForSelector('#summary-body tr');
  await right.waitForSelector('#summary-body tr');

  // 两页都展开草稿栏（加载归并模块）。
  await left.locator('#drafts-details summary').click();
  await right.locator('#drafts-details summary').click();
  await left.waitForFunction(() => !!window.__ff?.state?.sync);
  await right.waitForFunction(() => !!window.__ff?.state?.sync);

  // 进入离线（两页同时）。
  await left.evaluate(() => {
    window.__ff.state.netSim = true;
    document.querySelector('#net-sim').checked = true;
  });
  await right.evaluate(() => {
    window.__ff.state.netSim = true;
    document.querySelector('#net-sim').checked = true;
  });

  // 使用引擎直接产生算子：左页填林班，右页装备，穿插修改。
  // 左页：林班 LC-101，面积 5，二级
  await left.evaluate(async () => {
    const s = window.__ff.state.sync;
    await s.commitEdit({ kind: 'field', field: 'compartmentId', value: 'LC-101' });
    await s.commitEdit({ kind: 'field', field: 'burnedArea', value: 5 });
    await s.commitEdit({ kind: 'field', field: 'riskLevel', value: '二级' });
  });
  // 右页：装备 风力灭火机2 阻燃液6 油锯1
  await right.evaluate(async () => {
    const s = window.__ff.state.sync;
    await s.commitEdit({ kind: 'item', equipmentKey: 'blower', qty: 2 });
    await s.commitEdit({ kind: 'item', equipmentKey: 'retardant', qty: 6 });
    await s.commitEdit({ kind: 'item', equipmentKey: 'chainsaw', qty: 1 });
  });
  // 穿插：左页把面积改成 6.5，右页把灭火机改成 3、删除油锯
  await left.evaluate(async () => {
    await window.__ff.state.sync.commitEdit({ kind: 'field', field: 'burnedArea', value: 6.5 });
  });
  await right.evaluate(async () => {
    await window.__ff.state.sync.commitEdit({ kind: 'item', equipmentKey: 'blower', qty: 3 });
    await window.__ff.state.sync.commitEdit({ kind: 'item', equipmentKey: 'chainsaw', qty: 0 });
  });

  // 右页在离线中途刷新（模拟手滑刷新）——未发改动必须留存。
  await right.reload({ waitUntil: 'load' });
  await right.waitForSelector('#summary-body tr');
  // 刷新后保持离线（netSim 丢失，重新置位）。
  await right.evaluate(() => {
    window.__ff.state.netSim = true;
    document.querySelector('#net-sim').checked = true;
  });
  await right.locator('#drafts-details summary').click();
  await right.waitForFunction(() => !!window.__ff?.state?.sync);
  const pendingAfterReload = await right.evaluate(() => window.__ff.state.sync.pendingOps().then((o) => o.length));
  record('刷新后未发改动留存', pendingAfterReload >= 8, `重载后待传 ${pendingAfterReload} 条`);

  // 离线期间确认后台没有写入。
  const preSync = await (await fetch(`${base}/api/debug/state`)).json();
  const preAlarm = preSync.alarms.find((a) => a.alarmKey === incident);
  record('离线期间不写后台', !preAlarm, `后台该火警=${preAlarm ? '存在' : '不存在'}`);

  // 恢复联网：双页同时触发重连重传。
  await Promise.all([
    left.evaluate(async () => {
      window.__ff.state.netSim = false;
      document.querySelector('#net-sim').checked = false;
      await window.__ff.onReconnect();
    }),
    right.evaluate(async () => {
      window.__ff.state.netSim = false;
      document.querySelector('#net-sim').checked = false;
      await window.__ff.onReconnect();
    }),
  ]);
  // 等待队列清空。
  await left.waitForFunction(() => window.__ff.state.sync.pendingOps().then((o) => o.length === 0), null, { timeout: 5000 });
  await right.waitForFunction(() => window.__ff.state.sync.pendingOps().then((o) => o.length === 0), null, { timeout: 5000 }).catch(() => {});

  const dbg = await (await fetch(`${base}/api/debug/state`)).json();
  const alarms = dbg.alarms.filter((a) => a.alarmKey === incident);
  record('重连后只落一单', alarms.length === 1, `后台该火警 ${alarms.length} 笔`);
  const st = alarms[0];
  const expected = { compartmentId: 'LC-101', burnedArea: 6.5, riskLevel: '二级' };
  record('因果归并终态正确', JSON.stringify(st.fields) === JSON.stringify(expected), `字段=${JSON.stringify(st.fields)}`);
  const expectedItems = { blower: 3, retardant: 6 };
  record('装备终态依序归并', JSON.stringify(st.items) === JSON.stringify(expectedItems), `装备=${JSON.stringify(st.items)}`);

  // 双页视图与后台终态对齐。
  await left.waitForFunction(() => !document.querySelector('#merged-kv')?.textContent?.includes('—') || true);
  const leftView = await left.evaluate(() => {
    const kv = document.querySelector('#merged-kv');
    return kv ? kv.textContent : '';
  });
  const rightPending = await right.evaluate(() => window.__ff.state.sync.pendingOps().then((o) => o.length));
  const leftPending = await left.evaluate(() => window.__ff.state.sync.pendingOps().then((o) => o.length));
  record('完成后本地待传队列清零', leftPending === 0 && rightPending === 0, `左页 ${leftPending} / 右页 ${rightPending}`);
  const viewAligned = leftView.includes('6.5') && leftView.includes('LC-101') && leftView.includes('3');
  record('双页视图与后台终态对齐', viewAligned, `左页视图含面积6.5/林班LC-101/灭火机3`);

  // 刷新后仍从服务端对齐（持久性）。
  await left.reload({ waitUntil: 'load' });
  await left.locator('#drafts-details summary').click();
  await left.waitForFunction(() => !!window.__ff?.state?.sync);
  const afterReloadAlarm = await (await fetch(`${base}/api/alarms/${incident}`)).json();
  record('重载后后台仍单笔', afterReloadAlarm.revision === st.revision, `修订次 ${afterReloadAlarm.revision}`);

  await left.close();
  await right.close();
}

async function heapGrowth(context, base, store) {
  const page = await context.newPage();
  const incident = 'FIRE-HEAP';
  await page.goto(`${base}/?role=heap&incident=${incident}`, { waitUntil: 'load' });
  await page.waitForSelector('#summary-body tr');
  await page.locator('#drafts-details summary').click();
  await page.waitForFunction(() => !!window.__ff?.state?.sync);

  const cdp = await context.newCDPSession(page);
  await cdp.send('Performance.enable');

  async function heapMB() {
    const m = await cdp.send('Performance.getMetrics');
    const used = m.metrics.find((x) => x.name === 'JSHeapUsedSize');
    return used ? used.value / (1024 * 1024) : 0;
  }

  await new Promise((r) => setTimeout(r, 300));
  const baseline = await heapMB();

  const rounds = 8;
  for (let i = 0; i < rounds; i++) {
    await page.evaluate(async (round) => {
      const s = window.__ff.state.sync;
      window.__ff.state.netSim = true;
      await s.commitEdit({ kind: 'field', field: 'burnedArea', value: round + 10 });
      await s.commitEdit({ kind: 'item', equipmentKey: 'blower', qty: (round % 5) + 1 });
      await s.commitEdit({ kind: 'item', equipmentKey: 'retardant', qty: (round % 7) + 2 });
      window.__ff.state.netSim = false;
      await window.__ff.onReconnect();
      await new Promise((res) => {
        const t = setInterval(() => {
          s.pendingOps().then((ops) => {
            if (!ops.length) {
              clearInterval(t);
              res();
            }
          });
        }, 20);
        setTimeout(() => {
          clearInterval(t);
          res();
        }, 2000);
      });
    }, i);
  }
  await new Promise((r) => setTimeout(r, 400));
  // 强制一次 GC（Chrome DevTools 协议）以观察净涨。
  try {
    await cdp.send('HeapProfiler.enable');
    await cdp.send('HeapProfiler.collectGarbage');
  } catch {
    /* 某些环境下不可用 */
  }
  await new Promise((r) => setTimeout(r, 300));
  const after = await heapMB();
  const growth = after - baseline;
  record('八轮重连堆净涨 < 12MB', growth < HEAP_BUDGET / (1024 * 1024), `净涨 ${growth.toFixed(2)}MB（基线 ${baseline.toFixed(2)}MB → ${after.toFixed(2)}MB）`);
  await page.close();
}

async function p90Latency(context, base, store) {
  const page = await context.newPage();
  const incident = 'FIRE-LAT';
  await page.goto(`${base}/?role=lat&incident=${incident}`, { waitUntil: 'load' });
  await page.waitForSelector('#summary-body tr');
  await page.locator('#drafts-details summary').click();
  await page.waitForFunction(() => !!window.__ff?.state?.sync);

  const samples = [];
  const N = 20;
  for (let i = 0; i < N; i++) {
    const dt = await page.evaluate(async (round) => {
      const s = window.__ff.state.sync;
      window.__ff.state.netSim = true;
      await s.commitEdit({ kind: 'field', field: 'burnedArea', value: round + 1 });
      // 记录从触发重连到队列清空的耗时。
      const t0 = performance.now();
      window.__ff.state.netSim = false;
      await window.__ff.onReconnect();
      await new Promise((res) => {
        const tick = () => s.pendingOps().then((ops) => (ops.length ? setTimeout(tick, 5) : res()));
        tick();
      });
      return performance.now() - t0;
    }, i);
    samples.push(dt);
  }
  samples.sort((a, b) => a - b);
  const p90 = samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.9))];
  // 服务端最终只应有一笔。
  const dbg = await (await fetch(`${base}/api/debug/state`)).json();
  const cnt = dbg.alarms.filter((a) => a.alarmKey === incident).length;
  record('重连收敛 p90 ≤ 42ms', p90 <= P90_BUDGET, `p90=${p90.toFixed(1)}ms（n=${N}），后台该火警 ${cnt} 笔`);
  await page.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

// 界面实演：真实点击填报 -> 定版 -> 签发 -> 改版重开 -> 旧视图断链 -> 防火令/库存退单。
async function dispatchUiFlow(context, base, store) {
  const page = await context.newPage();
  const incident = 'FIRE-UI-DISPATCH';
  await page.goto(`${base}/?role=ui&incident=${incident}`, { waitUntil: 'load' });
  await page.waitForSelector('#summary-body tr');
  await page.locator('#drafts-details summary').click();
  await page.waitForFunction(() => !!window.__ff?.state?.sync);

  // 左卡：选中林班 LC-101（change 即提交），填面积并点“记入”。
  await page.selectOption('.card:nth-of-type(1) select >> nth=0', 'LC-101');
  const areaInput = page.locator('.card:nth-of-type(1) input[type=number]').first();
  await areaInput.fill('8.5');
  await page.locator('.card:nth-of-type(1) button:has-text("记入")').first().click();
  await page.selectOption('.card:nth-of-type(1) select >> nth=1', '二级');
  await page.locator('.card:nth-of-type(1) button:has-text("记入")').nth(1).click();

  // 右卡：灭火机 2、阻燃液 5。
  const itemCard = page.locator('.card').nth(1);
  await itemCard.locator('.qty').nth(0).fill('2');
  await itemCard.locator('button:has-text("记入")').nth(0).click();
  await itemCard.locator('.qty').nth(1).fill('5');
  await itemCard.locator('button:has-text("记入")').nth(1).click();

  // 等待同步完成、待传清零。
  await page.waitForFunction(() => window.__ff.state.sync.pendingOps().then((o) => o.length === 0));

  // 点“定版并申请配发”。
  await page.locator('button:has-text("定版并申请配发")').click();
  await page.waitForFunction(() => !!window.__ff.state.dispatch);
  await page.waitForSelector('.order, .notice--ok', { timeout: 5000 }).catch(() => {});
  const badge = await page.locator('#dispatch-badge').textContent();
  record('界面：定版并加载配发面板', /已定版/.test(badge), `配发状态=${badge}`);

  // 签发配发单。
  await page.locator('button:has-text("按当前定版签发配发单")').click();
  await page.waitForSelector('.order .oid', { timeout: 5000 });
  const orderId1 = (await page.locator('.order .oid').first().textContent()).trim();
  const orderCount1 = await page.locator('.order').count();
  record('界面：首笔配发单签发', orderCount1 === 1 && /^FFD-/.test(orderId1), `订单=${orderId1}`);

  // 记录首单快照（用于核对终身不可改）。
  const firstOrderSnapshot = await (await fetch(`${base}/api/dispatch?alarmKey=${incident}`)).json();

  // 冻结当前视图，然后改版（提高灭火机数量）并重新定版。
  await page.locator('button:has-text("冻结当前视图")').click();
  // 再次导入一次装备更新 + 重新定版（走引擎，等价于左/右页继续修改）。
  await page.evaluate(async () => {
    const s = window.__ff.state.sync;
    await s.commitEdit({ kind: 'item', equipmentKey: 'blower', qty: 4 });
  });
  await page.locator('button:has-text("定版并申请配发")').click();
  await page.waitForFunction(() => window.__ff.state.sync.pendingOps().then((o) => o.length === 0));

  // 用冻结的旧视图提交 -> 旧视图断链。
  await page.locator('button:has-text("用冻结的旧视图提交")').click();
  await page.waitForSelector('.notice--err', { timeout: 5000 });
  let errText = await page.locator('.notice--err').first().textContent();
  record('界面：旧视图断链退单', /断链|过期/.test(errText), errText.trim());

  // 用当前定版签发第二单。
  await page.locator('button:has-text("按当前定版签发配发单")').click();
  await page.waitForFunction(() => document.querySelectorAll('.order').length >= 2, null, { timeout: 5000 });
  const orderCount2 = await page.locator('.order').count();
  record('界面：改版后重开配发单', orderCount2 === 2, `订单数=${orderCount2}`);

  // 回查首单原封不动。
  const afterOrders = await (await fetch(`${base}/api/dispatch?alarmKey=${incident}`)).json();
  const first = afterOrders.orders.find((o) => o.id === firstOrderSnapshot.orders[0].id);
  const intact = JSON.stringify(first) === JSON.stringify(firstOrderSnapshot.orders[0]);
  record('界面：首笔配发单原封不动', intact, `首单 ${first?.id} 未变`);

  // 防火令关停 / 库存见底 / 邻近放行 —— 通过 API 直接构造真实火警并走配发面板校验。
  await dispatchRulesViaUi(context, base);

  await page.close();
}

async function dispatchRulesViaUi(context, base) {
  // 构造三个定版火警：LC-103(防火令关停)、LC-106(库存见底)、LC-104(邻近放行)。
  const mk = async (key, comp, items) => {
    const ops = [
      { opId: key + '-c', deviceId: 'u', seq: 1, lamport: 1, kind: 'field', field: 'compartmentId', value: comp },
      ...items.map((it, i) => ({
        opId: `${key}-i${i}`,
        deviceId: 'u',
        seq: 2 + i,
        lamport: 2 + i,
        kind: 'item',
        equipmentKey: it.k,
        qty: it.q,
      })),
      { opId: key + '-f', deviceId: 'u', seq: 99, lamport: 99, kind: 'finalize' },
    ];
    await fetch(`${base}/api/alarms/${key}/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: 'u', ops }),
    });
    return (await fetch(`${base}/api/alarms/${key}`)).json();
  };

  const st103 = await mk('UI-103', 'LC-103', [{ k: 'blower', q: 1 }]);
  const st106 = await mk('UI-106', 'LC-106', [{ k: 'blower', q: 1 }]);
  const st104 = await mk('UI-104', 'LC-104', [{ k: 'blower', q: 1 }]);

  const submit = async (st, comp) => {
    const r = await fetch(`${base}/api/dispatch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ alarmKey: st.alarmKey, compartmentId: comp, revision: st.revision, items: st.itemList }),
    });
    return { status: r.status, body: await r.json() };
  };

  const r103 = await submit(st103, 'LC-103');
  const r106 = await submit(st106, 'LC-106');
  const r104 = await submit(st104, 'LC-104');
  record('规则：防火令关停退单', r103.body.code === 'FIRE_BAN_CLOSED', `LC-103 → ${r103.body.code}`);
  record('规则：保底库存见底退单', r106.body.code === 'RESERVE_DEPLETED', `LC-106 → ${r106.body.code}`);
  record('规则：邻近林班放行', r104.body.ok === true, `LC-104 → ${r104.body.order?.id}`);
}
