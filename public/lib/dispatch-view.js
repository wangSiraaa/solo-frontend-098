// 扑火装备配发视图（懒加载）。审核防火令与保底库存，签发后终身不可改。

function h(tag, attrs = {}, children = []) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null) el.setAttribute(k, v);
  }
  for (const c of [].concat(children)) {
    if (c == null) continue;
    el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
  }
  return el;
}

export function mountDispatch({ root, badge, getAlarmKey, catalog, toast }) {
  root.innerHTML = '';
  let lastKey = '';
  let busy = false;

  // 本地快照：签发时的定版视图，用于「旧视图断链」演练。
  let frozen = null; // { revision, compartmentId, items, alarmKey }

  const noticeBox = h('div', {});
  const listBox = h('div', { class: 'dispatch-root' });

  const freezeBtn = h('button', {
    class: 'btn btn--small btn--ghost',
    type: 'button',
    text: '冻结当前视图（演练旧视图）',
    onclick: () => {
      const merged = current.merged;
      if (!merged) return;
      frozen = {
        alarmKey: getAlarmKey(),
        revision: merged.revision,
        compartmentId: merged.fields.compartmentId,
        items: (merged.itemList || []).map((x) => ({ ...x })),
      };
      toast('已冻结当前视图，之后改版再提交将触发断链');
      renderNotice({ kind: 'info', text: `已冻结视图：修订次 ${frozen.revision}${frozen.compartmentId ? ` · ${frozen.compartmentId}` : ''}` });
    },
  });

  const issueBtn = h('button', {
    class: 'btn btn--primary btn--small',
    type: 'button',
    text: '按当前定版签发配发单',
    onclick: () => submit({ useFrozen: false }),
  });

  const issueFrozenBtn = h('button', {
    class: 'btn btn--small',
    type: 'button',
    text: '用冻结的旧视图提交',
    onclick: () => submit({ useFrozen: true }),
  });

  const actions = h('div', { class: 'toolbar' }, [issueBtn, issueFrozenBtn, freezeBtn]);
  root.appendChild(noticeBox);
  root.appendChild(actions);
  root.appendChild(listBox);

  const current = { merged: null, serverState: null };

  function renderNotice(n) {
    if (!n) {
      noticeBox.innerHTML = '';
      return;
    }
    const cls = n.kind === 'err' ? 'notice notice--err' : n.kind === 'ok' ? 'notice notice--ok' : 'notice notice--info';
    noticeBox.innerHTML = '';
    noticeBox.appendChild(h('div', { class: cls, text: n.text }));
  }

  function update({ merged, serverState }) {
    current.merged = merged;
    current.serverState = serverState;
    const key = getAlarmKey();
    if (key !== lastKey) {
      lastKey = key;
      frozen = null;
      renderNotice(null);
    }
    const finalized = merged && merged.finalized && merged.finalizedRevision === merged.revision;
    badge.textContent = finalized ? `已定版 · r${merged.revision}` : merged ? `未定版 · r${merged.revision}` : '待定版';
    badge.className = `badge ${finalized ? 'badge--online' : 'badge--muted'}`;
    issueBtn.disabled = !finalized;
    refreshOrders();
  }

  async function refreshOrders() {
    try {
      const res = await fetch(`/api/dispatch?alarmKey=${encodeURIComponent(getAlarmKey())}`);
      if (!res.ok) return;
      const { orders } = await res.json();
      const signature = JSON.stringify(orders);
      if (listBox._sig === signature) return;
      listBox._sig = signature;
      listBox.innerHTML = '';
      if (!orders.length) {
        listBox.appendChild(h('p', { class: 'empty', text: '尚无配发单' }));
      }
      for (const o of orders) {
        listBox.appendChild(renderOrder(o));
      }
    } catch {
      /* 离线：保留已有单据显示 */
    }
  }

  function renderOrder(o) {
    return h('div', { class: 'order' }, [
      h('div', { class: 'order-head' }, [
        h('span', { class: 'oid', text: o.id }),
        h('span', { class: 'meta', text: `林班 ${o.compartmentId} · 修订 r${o.revision} · ${o.status}` }),
      ]),
      h(
        'ul',
        { class: 'lines' },
        (o.items || []).map((it) =>
          h('li', { text: `${catalog?.[it.equipmentKey]?.name || it.equipmentKey} × ${it.qty}` })
        )
      ),
      h('div', { class: 'meta', text: `签发于 ${o.issuedAt}` }),
    ]);
  }

  async function submit({ useFrozen }) {
    if (busy) return;
    const view = useFrozen ? frozen : current.merged;
    if (!view) {
      toast('无可提交视图');
      return;
    }
    if (useFrozen && view.alarmKey !== getAlarmKey()) {
      toast('冻结视图属于其他火警');
      return;
    }
    busy = true;
    try {
      const payload = {
        alarmKey: getAlarmKey(),
        compartmentId: view.compartmentId,
        revision: view.revision,
        items: view.items,
      };
      const res = await fetch('/api/dispatch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (data.ok) {
        const verb = data.idempotent ? '幂等返回既有单据' : '签发成功';
        toast(`${verb}：${data.order.id}`);
        renderNotice({ kind: 'ok', text: `${verb} ${data.order.id} · 林班 ${data.order.compartmentId} · 修订 r${data.order.revision}` });
        listBox._sig = null;
        await refreshOrders();
      } else {
        const reasonMap = {
          FIRE_BAN_CLOSED: '林区应急防火令已关停该林班，退单',
          RESERVE_DEPLETED: '分库保底库存告罄，退单',
          STALE_REVISION: '旧视图断链：修订次已过期，退单',
          STALE_VIEW: '旧视图断链：林班已变更，退单',
          ALARM_NOT_FINALIZED: '火警尚未定版',
          ALARM_NOT_FOUND: '火警不存在',
        };
        let text = reasonMap[data.code] || `退单：${data.code || '未知原因'}`;
        if (data.shortages?.length) {
          text += '（' + data.shortages.map((s) => `${s.equipmentKey} 需 ${s.requested}/余 ${s.available}`).join('；') + '）';
        }
        if (data.code === 'STALE_REVISION' && data.expectedRevision != null) {
          text += `（当前 r${data.expectedRevision}）`;
        }
        toast(text);
        renderNotice({ kind: 'err', text });
      }
    } catch {
      toast('配发服务不可达（离线），请联网后重试');
      renderNotice({ kind: 'err', text: '配发服务不可达（离线），请联网后重试' });
    } finally {
      busy = false;
    }
  }

  // 初始单据拉取。
  refreshOrders();

  return { update, submit, refreshOrders, renderOrder, get frozen() { return frozen; } };
}
