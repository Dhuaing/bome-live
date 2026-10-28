/**
 * H5 预览/生产同源服务器
 * - 静态托管 dist-h5 构建产物
 * - /api/getUserFollows、/api/toggleFollow 由本地实现（关注列表存 scripts/follows.json）
 * - 其余 /api/* 同源代理到 CloudBase 云函数 HTTP 网关（规避浏览器 CORS 与安全域名限制）
 *
 * 用法：npm run serve:h5
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { normalizeUniqueId, readFollows, writeFollows } = require('./follows-store');
const { resolveRoomUrl } = require('./douyin');
const { CLOUD_GATEWAY_HOST: GATEWAY_HOST } = require('./cloud-env');

const root = path.join(__dirname, '..', process.env.TARO_OUTPUT_DIR || 'dist-h5');
const port = process.env.PORT || 3000;

const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json'
};

/**
 * 本地实现的"云函数"，返回体与云函数保持同一套 { code, message, data } 契约，
 * 前端 services/cloud.ts 无需区分来源。
 */
const LOCAL_HANDLERS = {
  getUserFollows() {
    const list = readFollows();
    return {
      code: 0,
      message: 'success',
      data: { followedIds: list.map((f) => f.uniqueId), streamers: list }
    };
  },

  async toggleFollow(params) {
    const uniqueId = normalizeUniqueId(params.uniqueId);
    const action = params.action;
    if (!uniqueId || (action !== 'follow' && action !== 'unfollow')) {
      return { code: -1, message: '参数不完整', data: null };
    }

    // readFollows 在文件损坏时会抛错（不再静默返回 []），
    // 这样绝不会把损坏当成"空列表"再回写覆盖掉真实数据。
    let list = readFollows();
    if (action === 'follow') {
      const record = {
        id: uniqueId,
        uniqueId,
        name: params.name || uniqueId,
        avatar: params.avatar || '',
        roomUrl: resolveRoomUrl(params.roomUrl, uniqueId),
        platform: 'douyin',
        category: '',
        description: '',
        status: 'offline',
        updatedAt: Date.now()
      };
      const idx = list.findIndex((f) => f.uniqueId === uniqueId);
      if (idx >= 0) list[idx] = { ...list[idx], ...record };
      else list.push({ ...record, createdAt: Date.now() });
    } else {
      list = list.filter((f) => f.uniqueId !== uniqueId);
    }

    await writeFollows(list);
    return {
      code: 0,
      message: action === 'follow' ? '关注成功' : '已取消关注',
      data: { followed: action === 'follow' }
    };
  }
};

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(''));
  });
}

function sendJson(res, payload) {
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
  res.end(JSON.stringify(payload));
}

function proxy(req, res) {
  const gatewayPath = req.url.replace(/^\/api/, '') || '/';
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    const upstream = https.request(
      {
        host: GATEWAY_HOST,
        path: gatewayPath,
        method: req.method,
        headers: Object.assign({}, req.headers, { host: GATEWAY_HOST })
      },
      (up) => {
        res.writeHead(up.statusCode || 502, up.headers);
        up.pipe(res);
      }
    );
    upstream.on('error', (e) => {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: -1, message: 'proxy error: ' + e.message }));
    });
    if (body.length) upstream.write(body);
    upstream.end();
  });
}

http.createServer((req, res) => {
  // decodeURIComponent 对畸形百分号编码会抛 URIError。
  // 必须捕获：否则异常从 http 回调里逃逸，整个服务进程会直接退出。
  let pathname;
  try {
    pathname = decodeURIComponent(req.url.split('?')[0]);
  } catch (e) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('400 Bad Request: 非法的 URL 编码');
    return;
  }

  // 1. 本地实现的云函数（关注列表）
  if (pathname.startsWith('/api/')) {
    const name = pathname.slice('/api/'.length);
    if (Object.prototype.hasOwnProperty.call(LOCAL_HANDLERS, name)) {
      readBody(req).then(async (raw) => {
        let params = {};
        try {
          params = raw ? JSON.parse(raw) : {};
        } catch (e) {
          params = {};
        }
        try {
          sendJson(res, await LOCAL_HANDLERS[name](params));
        } catch (e) {
          // 关注列表损坏等业务错误：如实返回，不吞掉
          console.error(`[serve-h5] ${name} 失败:`, e.message);
          sendJson(res, { code: -1, message: e.message || '本地操作失败', data: null });
        }
      });
      return;
    }
    // 2. 其余转发到云函数网关
    proxy(req, res);
    return;
  }

  // 3. 静态文件（含路径穿越防护）
  let p = pathname;
  if (p === '/') p = '/index.html';

  const rootAbs = path.resolve(root);
  const fp = path.resolve(rootAbs, '.' + p);

  // 必须落在 root 目录内，否则 ../ 可以读到项目里任意文件
  if (fp !== rootAbs && !fp.startsWith(rootAbs + path.sep)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('403 Forbidden');
    return;
  }

  fs.readFile(fp, (e, d) => {
    if (e) {
      // SPA 回退 index.html
      fs.readFile(path.join(rootAbs, 'index.html'), (e2, d2) => {
        if (e2) {
          res.writeHead(404);
          res.end('404');
        } else {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
          res.end(d2);
        }
      });
      return;
    }
    res.writeHead(200, {
      'Content-Type': types[path.extname(fp)] || 'application/octet-stream',
      'Cache-Control': fp.endsWith('.html') ? 'no-cache' : 'public, max-age=3600'
    });
    res.end(d);
  });
}).listen(port, () => {
  console.log(`H5 server running at http://localhost:${port} (root: ${root})`);
  console.log(`API proxy: /api/* -> https://${GATEWAY_HOST}/*  (getUserFollows/toggleFollow 由本地处理)`);
});