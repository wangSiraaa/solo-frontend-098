// 归并编辑视图（懒加载）。左右两页可各自编辑林班信息与装备清单。
// 所有修改以算子形式进入共享 IndexedDB 队列，经因果折叠后显示。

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

const FIELD_LABELS = {
  compartmentId: '林班编号',
  burnedArea: '过火面积(亩)',
  riskLevel: '火险级别',
};

export function mountMerge({ root, sync, getServerState, getPending, catalog, riskLevels, compartments, onChange }) {
  root.innerHTML = '';

  let lastMerged = null;

  // ---- 左卡：林班信息 ----
  const compartmentSelect = h('select', { class: 'input' });
  for (const c of compartments || []) {
    compartmentSelect.appendChild(h('option', { value: c.code, text: `${c.code} · ${c.name}` }));
  }

  const burnedInput = h('input', { type: 'number', step: '0.1', min: '0', placeholder: '亩' });
  const riskSelect = h('select', {});
  for (const r of riskLevels || ['一级', '二级', '三级', '四级']) {
    riskSelect.appendChild(h('option', { value: r, text: r }));
  }

  const fieldCard = h('div', { class: 'card' }, [
    h('h3', { text: '左页 · 林班信息' }),
    h('div', { class: 'field' }, [h('label', { text: FIELD_LABELS.compartmentId }), compartmentSelect]),
    h('div', { class: 'field' }, [
      h('label', { text: FIELD_LABELS.burnedArea }),
      burnedInput,
      h('button', {
        class: 'btn btn--small',
        type: 'button',
        text: '记入',
        onclick: () => {
          const v = Number(burnedInput.value);
          if (!Number.isFinite(v) || v < 0) return;
          sync.commitEdit({ kind: 'field', field: 'burnedArea', value: v });
          burnedInput.value = '';
        },
      }),
    ]),
    h('div', { class: 'field' }, [
      h('label', { text: FIELD_LABELS.riskLevel }),
      riskSelect,
      h('button', {
        class: 'btn btn--small',
        type: 'button',
        text: '记入',
        onclick: () => {
          sync.commitEdit({ kind: 'field', field: 'riskLevel', value: riskSelect.value });
        },
      }),
    ]),
  ]);
  compartmentSelect.addEventListener('change', () => {
    sync.commitEdit({ kind: 'field', field: 'compartmentId', value: compartmentSelect.value });
  });

  // ---- 右卡：装备清单 ----
  const itemInputs = {};
  const itemsCard = h('div', { class: 'card' }, [h('h3', { text: '右页 · 装备清单' })]);
  const itemsWrap = h('div', { class: 'items' });
  for (const [key, meta] of Object.entries(catalog || {})) {
    const input = h('input', { class: 'qty', type: 'number', min: '0', placeholder: '0' });
    itemInputs[key] = input;
    const row = h('div', { class: 'item-row' }, [
      h('span', { class: 'name', text: `${meta.name}（${meta.unit}）` }),
      input,
      h('button', {
        class: 'btn btn--small',
        type: 'button',
        text: '记入',
        onclick: () => {
          const qty = Number(input.value);
          if (!Number.isFinite(qty) || qty < 0) return;
          sync.commitEdit({ kind: 'item', equipmentKey: key, qty });
          input.value = '';
        },
      }),
    ]);
    itemsWrap.appendChild(row);
  }
  itemsCard.appendChild(itemsWrap);

  const finalizeBtn = h('button', {
    class: 'btn btn--primary',
    type: 'button',
    text: '定版并申请配发',
    onclick: async () => {
      // finalizeAndDispatch 内部负责提交定版算子并刷新配发面板，避免重复定版。
      if (window.__ff?.finalizeAndDispatch) await window.__ff.finalizeAndDispatch();
      else await sync.commitEdit({ kind: 'finalize' });
    },
  });
  itemsCard.appendChild(h('div', { class: 'item-row', style: 'margin-top:12px;grid-template-columns:1fr auto' }, [
    h('span', { class: 'name', text: '定版后即可按当前修订次申请装备配发' }),
    finalizeBtn,
  ]));

  // ---- 合并视图 ----
  const view = h('div', { class: 'merge-view' }, [
    h('h3', { text: '双页归并预览（服务端确认态 + 本地待传叠加）', style: 'margin-bottom:8px' }),
    h('div', { class: 'kv', id: 'merged-kv' }),
    h('div', { class: 'meta', id: 'merged-meta', style: 'margin-top:8px;color:var(--muted);font-size:12px' }),
  ]);

  root.appendChild(fieldCard);
  root.appendChild(itemsCard);
  root.appendChild(view);

  function renderMerged(merged) {
    lastMerged = merged;
    const kv = view.querySelector('#merged-kv');
    const items = Object.entries(merged.items || {})
      .map(([k, q]) => `${catalog?.[k]?.name || k}×${q}`)
      .join('、');
    kv.innerHTML = '';
    kv.appendChild(h('div', {}, [h('span', { text: '林班' }), h('strong', { text: merged.fields.compartmentId || '—' })]));
    kv.appendChild(h('div', {}, [h('span', { text: '过火面积(亩)' }), h('strong', { text: merged.fields.burnedArea ?? '—' })]));
    kv.appendChild(h('div', {}, [h('span', { text: '火险级别' }), h('strong', { text: merged.fields.riskLevel || '—' })]));
    kv.appendChild(h('div', {}, [h('span', { text: '装备清单' }), h('strong', { text: items || '—' })]));
    kv.appendChild(h('div', {}, [h('span', { text: '修订次' }), h('strong', { text: String(merged.revision) })]));
    const meta = view.querySelector('#merged-meta');
    meta.textContent = merged.finalized
      ? `已定版 · 修订次 ${merged.finalizedRevision}`
      : `未定版 · 当前修订次 ${merged.revision}${merged.hasPending ? ' · 有本地待传' : ''}`;
  }

  return { renderMerged, get lastMerged() { return lastMerged; } };
}
