// 启服时「现算铺出」的林班台账、分库装备库存与应急防火令。
// 全部为内存种子数据，不落盘、不读取任何预置文件，保证工程从空白可复现。

export const RISK_LEVELS = ['一级', '二级', '三级', '四级'];
// 数值越大越危险，用于总表取「最严重」火险级别。
export const RISK_SEVERITY = { 一级: 4, 二级: 3, 三级: 2, 四级: 1 };

export const EQUIPMENT_CATALOG = {
  blower: { key: 'blower', name: '风力灭火机', unit: '台' },
  retardant: { key: 'retardant', name: '阻燃液', unit: '桶' },
  chainsaw: { key: 'chainsaw', name: '油锯', unit: '台' },
};

// 林班台账：代码 / 名称 / 面积(亩) / 坡度 / 主要树种
const COMPARTMENT_ROWS = [
  ['LC-101', '老虎沟', 1860, '缓坡', '落叶松'],
  ['LC-102', '青松岭', 2240, '陡坡', '油松'],
  ['LC-103', '白桦坡', 1520, '缓坡', '白桦'],
  ['LC-104', '石门涧', 1980, '中坡', '柞树'],
  ['LC-105', '落叶松洼', 2450, '缓坡', '落叶松'],
  ['LC-106', '鹰嘴崖', 1730, '陡坡', '油松'],
  ['LC-107', '冷杉坪', 2110, '中坡', '冷杉'],
  ['LC-108', '榛子沟', 1640, '缓坡', '榛子'],
];

// 应急防火令：active=生效(放行)，closed=关停(退单)
const BAN_STATUS = {
  'LC-101': 'active',
  'LC-102': 'active',
  'LC-103': 'closed',
  'LC-104': 'active',
  'LC-105': 'active',
  'LC-106': 'active',
  'LC-107': 'active',
  'LC-108': 'active',
};

// 分库保底库存：库存 stock 与保底 reserve。发料后不得低于 reserve。
const STOCK_ROWS = {
  'LC-101': { blower: [24, 6], retardant: [180, 40], chainsaw: [12, 3] },
  'LC-102': { blower: [18, 5], retardant: [120, 30], chainsaw: [9, 3] },
  'LC-103': { blower: [8, 4], retardant: [60, 20], chainsaw: [5, 2] },
  'LC-104': { blower: [15, 5], retardant: [140, 35], chainsaw: [7, 2] },
  'LC-105': { blower: [30, 8], retardant: [220, 50], chainsaw: [14, 4] },
  'LC-106': { blower: [6, 6], retardant: [45, 15], chainsaw: [4, 2] }, // 风力灭火机正好见底
  'LC-107': { blower: [20, 6], retardant: [160, 40], chainsaw: [10, 3] },
  'LC-108': { blower: [11, 4], retardant: [90, 25], chainsaw: [6, 2] },
};

function buildCompartments() {
  return COMPARTMENT_ROWS.map(([code, name, area, slope, species]) => ({
    code,
    name,
    area,
    slope,
    species,
    banStatus: BAN_STATUS[code],
  }));
}

function buildInventory() {
  const inventory = {};
  for (const code of Object.keys(STOCK_ROWS)) {
    inventory[code] = {};
    for (const [equip, [stock, reserve]] of Object.entries(STOCK_ROWS[code])) {
      inventory[code][equip] = { stock, reserve };
    }
  }
  return inventory;
}

// 当日既有火警总表种子：仅用于首页表格在尚无同步数据时也有内容。
function buildTodayAlarms(now) {
  const day = now.toISOString().slice(0, 10);
  const rows = [
    ['LC-102', 12.5, '二级', '09:12'],
    ['LC-104', 3.2, '三级', '10:40'],
    ['LC-105', 27.8, '一级', '11:05'],
    ['LC-107', 6.4, '三级', '13:26'],
    ['LC-101', 1.1, '四级', '15:02'],
  ];
  return rows.map(([compartmentId, burnedArea, riskLevel, hhmm], i) => ({
    id: `seed-${day}-${i + 1}`,
    alarmId: `seed-${day}-${i + 1}`,
    seed: true,
    fields: { compartmentId, burnedArea, riskLevel },
    items: [],
    revision: 0,
    createdAt: `${day}T${hhmm}:00.000Z`,
    updatedAt: `${day}T${hhmm}:00.000Z`,
  }));
}

export function createSeed(now = new Date()) {
  return {
    generatedAt: now.toISOString(),
    day: now.toISOString().slice(0, 10),
    compartments: buildCompartments(),
    inventory: buildInventory(),
    equipmentCatalog: EQUIPMENT_CATALOG,
    riskLevels: RISK_LEVELS,
    todayAlarms: buildTodayAlarms(now),
  };
}
