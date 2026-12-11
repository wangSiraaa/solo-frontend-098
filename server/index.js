// 单机版林场火警登记 + 扑火装备配发服务。
// 仅用 Node 标准库；静态资源带 brotli/gzip 与正确的 content-type。

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { Store } from './store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
  });
  res.end(body);
}

async function readJson(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('payload too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(Object.assign(new Error('invalid json'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, urlPath, { compress = true } = {}) {
  // 防目录穿越。
  const rel = path.normalize(decodeURIComponent(urlPath)).replace(/^(\.\.[/\\])+/, '');
  let filePath = path.join(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    sendJson(res, 403, { error: 'forbidden' });
    return;
  }
  let stat;
  try {
    stat = fs.statSync(filePath);
    if (stat.isDirectory()) filePath = path.join(filePath, 'index.html'), (stat = fs.statSync(filePath));
  } catch {
    sendJson(res, 404, { error: 'not found' });
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const type = MIME[ext] || 'application/octet-stream';
  const raw = fs.readFileSync(filePath);
  const accepts = req.headers['accept-encoding'] || '';
  const headers = {
    'content-type': type,
    'cache-control': 'no-cache',
    vary: 'accept-encoding',
  };

  if (compress && raw.length > 512) {
    if (/br/.test(accepts)) {
      const body = zlib.brotliCompressSync(raw, {
        params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 },
      });
      headers['content-encoding'] = 'br';
      headers['content-length'] = body.length;
      res.writeHead(200, headers);
      res.end(body);
      return;
    }
    if (/gzip/.test(accepts)) {
      const body = zlib.gzipSync(raw, { level: 9 });
      headers['content-encoding'] = 'gzip';
      headers['content-length'] = body.length;
      res.writeHead(200, headers);
      res.end(body);
      return;
    }
  }
  headers['content-length'] = raw.length;
  res.writeHead(200, headers);
  res.end(raw);
}

export function createServer({ store = new Store(), logger = () => {} } = {}) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const { pathname } = url;
    const method = req.method || 'GET';

    try {
      // ---- API ----
      if (pathname === '/api/bootstrap' && method === 'GET') {
        return sendJson(res, 200, store.todaySummary());
      }
      if (pathname === '/api/inventory' && method === 'GET') {
        const code = url.searchParams.get('compartmentId');
        return sendJson(res, 200, { inventory: store.inventorySnapshot(code || undefined) });
      }
      if (pathname === '/api/dispatch' && method === 'GET') {
        const alarmKey = url.searchParams.get('alarmKey') || undefined;
        return sendJson(res, 200, { orders: store.listOrders(alarmKey) });
      }
      if (pathname === '/api/dispatch' && method === 'POST') {
        const body = await readJson(req);
        const result = store.dispatch(body);
        logger('dispatch', { alarmKey: body.alarmKey, ok: result.ok, code: result.code });
        const status = result.ok ? 200 : result.status || 400;
        return sendJson(res, status, result);
      }

      const syncMatch = pathname.match(/^\/api\/alarms\/([^/]+)\/sync$/);
      if (syncMatch && method === 'POST') {
        const alarmKey = decodeURIComponent(syncMatch[1]);
        const body = await readJson(req);
        const result = store.applyOps({ alarmKey, ...body });
        logger('sync', { alarmKey, ops: body.ops?.length, ok: result.ok });
        const status = result.ok ? 200 : result.status || 400;
        return sendJson(res, status, result);
      }

      const alarmMatch = pathname.match(/^\/api\/alarms\/([^/]+)$/);
      if (alarmMatch && method === 'GET') {
        const alarmKey = decodeURIComponent(alarmMatch[1]);
        const state = store.getAlarm(alarmKey);
        if (!state) return sendJson(res, 404, { error: 'alarm not found' });
        return sendJson(res, 200, state);
      }

      // 测试用：重置内存状态。
      if (pathname === '/api/__reset' && method === 'POST') {
        store.reset();
        return sendJson(res, 200, { ok: true });
      }

      // 缺陷复现：朴素整包直传（后到覆盖先到、每页各造一单）。
      if (pathname === '/api/naive/report' && method === 'POST') {
        const body = await readJson(req);
        const result = store.naiveReport(body);
        return sendJson(res, 200, result);
      }
      if (pathname === '/api/naive/state' && method === 'GET') {
        const alarmKey = url.searchParams.get('alarmKey') || '';
        return sendJson(res, 200, store.naiveState(alarmKey));
      }
      if (pathname === '/api/naive/reset' && method === 'POST') {
        store.naiveReports = [];
        store.naiveSlot.clear();
        return sendJson(res, 200, { ok: true });
      }

      // 调试/校验：暴露内存中的火警集合，便于确认「只落一笔」。
      if (pathname === '/api/debug/state' && method === 'GET') {
        const alarms = [...store.alarms.values()].map((a) => store.alarmState(a));
        return sendJson(res, 200, {
          alarmCount: alarms.length,
          alarms,
          dispatchOrders: store.listOrders(),
        });
      }

      // ---- 静态资源 ----
      if (method === 'GET' || method === 'HEAD') {
        if (pathname === '/') return serveStatic(req, res, '/index.html');
        // 明确对 /lib/ 下按需加载的模块禁用长缓存以便观察懒加载。
        return serveStatic(req, res, pathname);
      }

      sendJson(res, 405, { error: 'method not allowed' });
    } catch (err) {
      const status = err.status || 500;
      if (status >= 500) logger('error', { message: err.message, stack: err.stack });
      sendJson(res, status, { error: err.message || 'internal error' });
    }
  });
  server.store = store;
  return server;
}

// 作为进程入口时启动。
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT || 3000);
  const server = createServer({ logger: (k, d) => console.log(`[${k}]`, JSON.stringify(d)) });
  server.listen(port, () => {
    console.log(`林场火警登记服务已启动: http://localhost:${port}`);
  });
}
