// 旧实现缺陷现场复现（懒加载，不进首屏包体）。
// 还原「无协作双页齐发」：两页各自整包直传，后端冒出两条重复火警，
// 后到的左页旧稿把右页装备冲掉。对照组随后用归并引擎跑到同一场景以证差异。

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

const post = (path, body) =>
  fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());

export function mountLegacyDemo({ root, toast }) {
  root.innerHTML = '';
  const out = h('div', { class: 'kv' });
  const status = h('p', { class: 'foot-note', text: '尚未运行。' });

  const runBtn = h('button', {
    class: 'btn btn--small btn--primary',
    type: 'button',
    text: '复现：双页齐发（旧实现）',
    onclick: () => run(),
  });

  root.appendChild(
    h('div', { class: 'card' }, [
      h('h3', { text: '旧实现缺陷现场（对照用）' }),
      h('p', { class: 'foot-note', text: '左页草稿仅含林班信息、右页补录装备；两页离线各自存内存，联网同时整包直传。' }),
      h('div', { class: 'toolbar' }, [runBtn]),
      out,
      status,
    ])
  );

  async function run() {
    try {
      await post('/api/naive/reset', {});
      const key = 'LEGACY-DEMO';
      // 左页先发（只含林班信息）。
      await post('/api/naive/report', { alarmKey: key, pageId: 'left', doc: { compartmentId: 'LC-101', burnedArea: 5, items: {} } });
      // 右页随后发（含装备）。
      await post('/api/naive/report', { alarmKey: key, pageId: 'right', doc: { compartmentId: 'LC-101', burnedArea: 5, items: { blower: 2, retardant: 6 } } });
      // 左页迟到的旧稿回盖。
      await post('/api/naive/report', { alarmKey: key, pageId: 'left', doc: { compartmentId: 'LC-101', burnedArea: 5, items: {} } });
      const st = await fetch(`/api/naive/state?alarmKey=${key}`).then((r) => r.json());
      renderNaive(st);
      toast('旧实现：重复火警且装备被旧稿回盖');
    } catch {
      toast('离线状态下无法复现（需后端在线）');
    }
  }

  function renderNaive(st) {
    out.innerHTML = '';
    out.appendChild(h('div', {}, [h('span', { text: '后台火警条数' }), h('strong', { text: String(st.reports.length) })]));
    out.appendChild(h('div', {}, [h('span', { text: '左页提交次数' }), h('strong', { text: String(st.reports.filter((r) => r.pageId === 'left').length) })]));
    out.appendChild(h('div', {}, [h('span', { text: '右页提交次数' }), h('strong', { text: String(st.reports.filter((r) => r.pageId === 'right').length) })]));
    out.appendChild(h('div', {}, [h('span', { text: '末态装备槽' }), h('strong', { text: JSON.stringify(st.slot?.items ?? null) })]));
    status.textContent =
      st.reports.length > 1
        ? `缺陷复现：${st.reports.length} 笔重复火警；末态装备 ${JSON.stringify(st.slot?.items)}（右页补录的装备已被左页旧稿冲掉）。`
        : '未产生重复。';
    status.className = st.reports.length > 1 ? 'notice notice--err' : 'foot-note';
  }

  return { run };
}
