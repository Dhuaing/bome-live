// 抖音直播状态获取服务器
// 使用 chrome-aws-lambda + puppeteer-core 无头浏览器
const express = require('express');
const chromium = require('chrome-aws-lambda');
const puppeteer = require('puppeteer-core');

const app = express();
app.use(express.json({ limit: '1mb' }));

let browser = null;
let browserReady = false;

// 启动浏览器
async function launchBrowser() {
  try {
    const executablePath = await chromium.executablePath;
    browser = await puppeteer.launch({
      args: chromium.args,
      defaultViewport: chromium.defaultViewport,
      executablePath,
      headless: chromium.headless,
      ignoreHTTPSErrors: true
    });
    browserReady = true;
    console.log('[sign-server] 浏览器启动成功，路径:', executablePath);
  } catch (err) {
    console.error('[sign-server] 浏览器启动失败:', err.message);
    browserReady = false;
  }
}

// 重启浏览器
async function restartBrowser() {
  if (browser) {
    try { await browser.close(); } catch (e) {}
  }
  browser = null;
  browserReady = false;
  await launchBrowser();
}

// 健康检查
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    browserReady,
    uptime: process.uptime()
  });
});

// 重启浏览器
app.get('/restart', async (req, res) => {
  await restartBrowser();
  res.json({ status: 'ok', message: '浏览器已重启', browserReady });
});

// 获取抖音直播状态
app.post('/live-status', async (req, res) => {
  const { roomId } = req.body;
  if (!roomId) {
    return res.status(400).json({ code: -1, message: '缺少 roomId' });
  }

  if (!browserReady) {
    return res.status(503).json({ code: -1, message: '浏览器未就绪' });
  }

  let page = null;
  try {
    page = await browser.newPage();

    // 设置浏览器指纹
    await page.setUserAgent(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    );

    // 访问抖音直播间
    const url = `https://live.douyin.com/${roomId}`;
    await page.goto(url, {
      waitUntil: 'domcontentloaded',
      timeout: 15000
    });

    // 等待页面渲染
    await new Promise(r => setTimeout(r, 3000));

    // 从页面中提取直播状态
    const result = await page.evaluate(() => {
      let status = 'offline';
      let title = '';
      let viewerCount = 0;

      try {
        const html = document.documentElement.innerHTML;
        // 匹配 status 字段
        const statusMatch = html.match(/"status"\s*:\s*(\d+)/);
        if (statusMatch) {
          const s = parseInt(statusMatch[1]);
          status = s === 2 ? 'living' : 'offline';
        }
        // 匹配 roomStatus
        if (status === 'offline') {
          const roomStatusMatch = html.match(/"roomStatus"\s*:\s*(\d+)/);
          if (roomStatusMatch && parseInt(roomStatusMatch[1]) === 2) {
            status = 'living';
          }
        }
        // 匹配直播中标识
        if (status === 'offline') {
          if (html.includes('"liveStatus":2') || html.includes('"is_living":true')) {
            status = 'living';
          }
        }
        // 匹配标题
        const titleMatch = html.match(/"title"\s*:\s*"([^"]+)"/);
        if (titleMatch) title = titleMatch[1];
        // 匹配观看人数
        const userCountMatch = html.match(/"user_count"\s*:\s*(\d+)/);
        if (userCountMatch) viewerCount = parseInt(userCountMatch[1]);
      } catch (e) {}

      // 尝试从 DOM 元素获取
      try {
        const liveBadge = document.querySelector('[class*="living"], [class*="live-status"]');
        if (liveBadge && status === 'offline') {
          status = 'living';
        }
        if (!title) {
          const titleEl = document.querySelector('[class*="title"], [class*="room-name"]');
          if (titleEl) title = titleEl.textContent.trim();
        }
      } catch (e) {}

      return { status, title, viewerCount };
    });

    await page.close();

    res.json({
      code: 0,
      message: 'success',
      data: {
        roomId,
        status: result.status,
        roomTitle: result.title,
        viewerCount: result.viewerCount,
        liveStartTime: result.status === 'living' ? Date.now() : 0,
        source: 'puppeteer'
      }
    });
  } catch (err) {
    if (page) {
      try { await page.close(); } catch (e) {}
    }
    console.error('[sign-server] 获取直播状态失败:', err.message);
    res.status(500).json({
      code: -1,
      message: err.message || '获取直播状态失败',
      data: { roomId, status: 'offline', roomTitle: '', viewerCount: 0, liveStartTime: 0 }
    });
  }
});

// 启动服务器
const PORT = process.env.PORT || 8080;

async function start() {
  await launchBrowser();
  app.listen(PORT, () => {
    console.log(`[sign-server] 服务启动，端口: ${PORT}`);
  });
}

start();

// 优雅关闭
process.on('SIGTERM', async () => {
  if (browser) {
    try { await browser.close(); } catch (e) {}
  }
  process.exit(0);
});
