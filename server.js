/**
 * OCS AI Bridge
 * 将 OpenAI 兼容接口适配为 OCS 网课助手的自定义题库（AnswererWrapper）。
 * 零依赖，Node.js >= 18。
 *
 *   GET  /                 控制台界面
 *   GET  /health           健康检查
 *   GET  /query            题库查询（GET）
 *   POST /query            题库查询（POST，OCS 调用）
 *   GET  /api/config       读取配置（API Key 脱敏）
 *   POST /api/config       保存配置
 *   POST /api/models       拉取上游模型列表（支持未保存草稿）
 *   POST /api/test         测试上游连通性（支持未保存草稿）
 *   POST /api/test-model   测试单个模型（支持未保存草稿）
 *   POST /api/test-query   使用草稿配置试答一题（不写缓存）
 *   POST /api/cache/clear  清空答案缓存
 *   GET  /api/events       控制台连接事件流（用于关闭网页自动停止）
 *   POST /api/shutdown     停止服务
 *   GET  /api/status       运行状态 + 日志
 *
 * 用法：node server.js [--port 8787] [--config ./config.json] [--open] [--background] [--no-auto-stop] [--stop]
 * 环境变量：OCS_AI_KEY / OCS_AI_BASE / OCS_AI_CONFIG / PORT
 */
'use strict';

const NODE_MAJOR = Number(process.versions.node.split('.')[0]);
if (NODE_MAJOR < 18) {
  console.error(`[错误] 需要 Node.js 18 或更高版本（当前 v${process.versions.node}）`);
  process.exit(1);
}

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const { URL } = require('url');

const parser = require('./lib/parser');
const { LOCAL_HOSTS, urlsOf, isLocalBaseUrl, createConfigStore } = require('./lib/config');
const { sleep, createQueue, askModel, fetchModels, pingModel, testUpstream } = require('./lib/upstream');

const VERSION = (() => {
  try {
    return require('./package.json').version;
  } catch (_) {
    return '1.0.0';
  }
})();

// ---------------- 命令行参数 ----------------
const argv = process.argv.slice(2);
const argValue = (name) => {
  const prefix = name + '=';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith(prefix)) return argv[i].slice(prefix.length) || null;
    if (argv[i] === name) {
      const next = argv[i + 1];
      return next && !next.startsWith('-') ? next : null;
    }
  }
  return null;
};
const hasFlag = (...names) => names.some((n) => argv.includes(n));

if (require.main === module && hasFlag('--help', '-h')) {
  console.log(`OCS AI Bridge v${VERSION}

用法：
  node server.js [选项]

选项：
  --port <端口>      监听端口，默认 8787
  --config <路径>    配置文件位置，默认同目录 config.json
  --open             启动后自动用浏览器打开控制台
  --background       在后台运行（不占用终端窗口），日志写入 ocs-ai-bridge.log
  --no-auto-stop     关闭所有控制台网页后不自动停止服务
  --stop             停止正在后台运行的服务
  --help             显示这段帮助

环境变量：
  OCS_AI_KEY         覆盖 API Key（不会被写回配置文件）
  OCS_AI_BASE        覆盖接口地址（不会被写回配置文件）
  OCS_AI_CONFIG      覆盖配置文件路径
  PORT               覆盖端口

启动后打开 http://127.0.0.1:<端口>/ 进行配置。`);
  process.exit(0);
}

const PUBLIC_DIR = path.join(__dirname, 'public');
const STATIC_FILES = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'application/javascript; charset=utf-8' },
};

const QUERY_CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
};

function openBrowser(url) {
  const [cmd, args] =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  execFile(cmd, args, { windowsHide: true }, () => {});
}

async function probeExisting(port) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 1500);
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: ac.signal });
    const d = await r.json();
    return Boolean(d && d.service === 'ocs-ai-bridge');
  } catch (_) {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------- HTTP 通用读写 ----------------
function send(res, code, obj, extraHeaders) {
  if (res.headersSent || res.writableEnded) return;
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    ...(extraHeaders || {}),
  });
  res.end(body);
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        tooBig = true;
        chunks.length = 0;
        if (size > limit * 4) req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (tooBig) return reject(Object.assign(new Error('请求体过大'), { code: 41300, http: 413 }));
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

async function readJson(req) {
  const raw = await readBody(req);
  if (!raw.trim()) return {};
  try {
    const j = JSON.parse(raw);
    return j && typeof j === 'object' ? j : {};
  } catch (_) {
    throw Object.assign(new Error('请求体不是合法 JSON'), { http: 400 });
  }
}

function createBridgeServer(store) {
  const BOOT_ID = crypto.randomBytes(4).toString('hex');
  const PORT = store.runtimePort;

  // ---------------- 日志 ----------------
  const LOGS = [];
  let logSeq = 0;
  function levelOf(text) {
    if (/^\s*✔/.test(text)) return 'ok';
    if (/^\s*✘/.test(text)) return 'err';
    if (/^\s*!/.test(text)) return 'warn';
    if (/^\s*♻/.test(text)) return 'cache';
    return '';
  }
  function log(...args) {
    const t = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    const raw = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
    console.log(`[${t}] ${raw}`);
    const sub = /^\s{2,}/.test(raw);
    const text = sub ? raw.trimStart() : raw;
    LOGS.push({ id: ++logSeq, t, lv: levelOf(raw), sub, text });
    while (LOGS.length > 300) LOGS.shift();
  }

  // ---------------- 队列与缓存 ----------------
  const queue = createQueue(() => store.current.minIntervalMs);
  const cache = new Map();
  const inflight = new Map();
  let hitCount = 0;
  let missCount = 0;
  let failCount = 0;

  function cacheGet(k) {
    if (!cache.has(k)) return null;
    const v = cache.get(k);
    cache.delete(k);
    cache.set(k, v);
    return v;
  }
  function cacheTrim() {
    while (cache.size > store.current.cacheSize) cache.delete(cache.keys().next().value);
  }
  function cacheSet(k, v) {
    if (store.current.cacheSize <= 0) return;
    cache.set(k, v);
    cacheTrim();
  }

  // ---------------- 题库查询核心 ----------------
  function parseQueryInput(input, c) {
    const rawTitle = String(input.title || input.question || '').trim();
    const suggTitle = String(input.suggestion_title || '').trim();
    const title = suggTitle || rawTitle;

    const suggOptions = parser.parseOptions(input.suggestion_options);
    const rawOptions = parser.parseOptions(input.options);
    const options = suggOptions.length ? suggOptions : rawOptions;

    const type = parser.normType(input.type, options);
    let images = parser.parseImages(input.images);
    if (images.length && !c.vision) {
      log(`  · 图片题：图片识别已关闭，仅按文字作答（忽略 ${images.length} 张图）`);
      images = [];
    }

    if (!title) throw Object.assign(new Error('缺少题目内容'), { code: 40001 });
    if (!c.baseUrl) throw Object.assign(new Error('还没有配置接口地址，请先打开控制台填写'), { code: 50002 });
    if (!c.apiKey && !isLocalBaseUrl(c.baseUrl)) {
      throw Object.assign(new Error('还没有配置 API Key，请先打开控制台填写'), { code: 50003 });
    }
    if (!c.models.length) throw Object.assign(new Error('还没有添加模型，请先在控制台获取或添加模型'), { code: 50004 });

    return { question: rawTitle || title, title, options, type, images };
  }

  async function handleQuery(input, overrideCfg = null) {
    const c = overrideCfg || store.current;
    const parsed = parseQueryInput(input, c);
    const { question, title, options, type, images } = parsed;

    // 草稿试答：直接调用上游，不读写缓存也不污染统计
    if (overrideCfg) {
      const r = await askModel({ type, title, options, images }, c, queue, log);
      return { answer: r.answer, model: r.model, question, type, cached: false };
    }

    const imgKey = images.length ? '|' + crypto.createHash('sha1').update(images.join('|')).digest('hex').slice(0, 12) : '';
    const key = `${type}|${title}|${options.join('|')}${imgKey}`;
    const hit = cacheGet(key);
    if (hit) {
      hitCount++;
      log(`♻ 缓存命中 [${type}] ${title.slice(0, 40)} -> ${hit.answer}`);
      return { ...hit, question, cached: true };
    }

    // 同一道题并发请求（OCS 重复搜题）只打一次上游
    if (inflight.has(key)) {
      const r = await inflight.get(key);
      hitCount++;
      return { ...r, question, cached: true };
    }

    missCount++;
    const job = (async () => {
      const t0 = Date.now();
      const r = await askModel({ type, title, options, images }, c, queue, log);
      const imgTag = images.length ? ` [图×${images.length}]` : '';
      log(`✔ [${type}]${imgTag} ${title.slice(0, 40)} -> ${r.answer}  (${r.model}, ${Date.now() - t0}ms)`);
      const out = { answer: r.answer, model: r.model, type };
      cacheSet(key, out);
      return out;
    })();
    inflight.set(key, job);
    try {
      const r = await job;
      return { ...r, question };
    } catch (e) {
      failCount++;
      throw e;
    } finally {
      inflight.delete(key);
    }
  }

  // ---------------- 页面连接跟踪（关闭所有控制台网页后自动停止） ----------------
  const sseClients = new Set();
  let hasHadUiClient = false;
  let autoStopTimer = null;

  function cancelAutoStop() {
    if (autoStopTimer) {
      clearTimeout(autoStopTimer);
      autoStopTimer = null;
    }
  }

  function scheduleAutoStop(delayMs = 3000) {
    cancelAutoStop();
    if (!hasHadUiClient || sseClients.size > 0 || !store.current.autoStopOnClose) return;
    autoStopTimer = setTimeout(() => {
      autoStopTimer = null;
      if (sseClients.size > 0 || !store.current.autoStopOnClose) return;
      if (queue.pending > 0) {
        // 还有正在进行的答题请求，等请求完成后再检查
        scheduleAutoStop(1500);
        return;
      }
      log('⏻ 所有控制台页面已关闭，服务自动停止');
      shutdownGracefully();
    }, delayMs);
  }

  function shutdownGracefully() {
    cancelAutoStop();
    for (const client of sseClients) {
      try {
        client.end();
      } catch (_) {}
    }
    sseClients.clear();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
  }

  // ---------------- 本机校验（防 DNS 重绑定 & 跨站/跨端口调用） ----------------
  function originAllowed(req) {
    const host = String(req.headers.host || '').trim();
    if (host) {
      try {
        const h = new URL('http://' + host);
        if (!LOCAL_HOSTS.has(h.hostname.toLowerCase())) return false;
      } catch (_) {
        return false;
      }
    }
    const origin = req.headers.origin;
    if (!origin) return true; // curl / 同源 GET / --stop 不带 Origin
    if (origin === 'null') return false;
    try {
      const o = new URL(origin);
      const oPort = o.port || (o.protocol === 'https:' ? '443' : '80');
      return LOCAL_HOSTS.has(o.hostname.toLowerCase()) && oPort === String(PORT);
    } catch (_) {
      return false;
    }
  }

  // ---------------- 路由处理 ----------------
  async function handleApi(req, res, p) {
    if (!originAllowed(req)) return send(res, 403, { ok: false, error: 'forbidden origin' });
    const M = req.method;

    if (p === '/api/config' && M === 'GET') {
      return send(res, 200, { ok: true, config: store.publicView(VERSION) });
    }
    if (p === '/api/config' && M === 'POST') {
      const { portChanged, affectsCache, changed } = store.save(await readJson(req));
      if (affectsCache && cache.size) {
        log(`⚙ 模型或接口有变化，已清空 ${cache.size} 条缓存`);
        cache.clear();
      }
      cacheTrim();
      if (!store.current.autoStopOnClose) cancelAutoStop();
      else if (hasHadUiClient && sseClients.size === 0) scheduleAutoStop();

      if (changed.size === 1 && changed.has('autoStopOnClose')) {
        log(`⚙ 关页即停：${store.current.autoStopOnClose ? '已开启' : '已关闭（后台常驻）'}`);
      } else if (changed.size === 1 && changed.has('reasoningEffort')) {
        log(`⚙ 思考强度：${store.current.reasoningEffort || '默认'}`);
      } else if (changed.size > 0) {
        log(`⚙ 配置已保存：${store.current.models.join(' → ') || '（未选模型）'}，间隔 ${store.current.minIntervalMs}ms`);
      }
      return send(res, 200, { ok: true, config: store.publicView(VERSION), portChanged });
    }
    if (p === '/api/models' && (M === 'GET' || M === 'POST')) {
      const c = M === 'POST' ? store.draft(await readJson(req)) : store.current;
      try {
        return send(res, 200, { ok: true, models: await fetchModels(c) });
      } catch (e) {
        return send(res, 200, { ok: false, error: e.message });
      }
    }
    if (p === '/api/test' && M === 'POST') {
      const c = store.draft(await readJson(req));
      return send(res, 200, { ok: true, ...(await testUpstream(c, queue, log)) });
    }
    if (p === '/api/test-model' && M === 'POST') {
      const body = await readJson(req);
      const model = String(body.model || '').trim();
      if (!model) return send(res, 200, { ok: false, error: '缺少 model' });
      const c = store.draft(body);
      if (!c.baseUrl) return send(res, 200, { ok: false, error: '还没有填写接口地址' });
      const r = await pingModel(model, c, queue, log, 2);
      return send(res, 200, { model, ...r });
    }
    if (p === '/api/test-query' && M === 'POST') {
      const body = await readJson(req);
      const c = store.draft(body.config || {});
      try {
        const r = await handleQuery(body.question || {}, c);
        return send(res, 200, { code: 0, data: { question: r.question, answer: r.answer, ai: true, model: r.model, cached: false } });
      } catch (e) {
        return send(res, 200, { code: e.code || 50000, message: e.message || 'unknown error' });
      }
    }
    if (p === '/api/cache/clear' && M === 'POST') {
      const n = cache.size;
      cache.clear();
      log(`⚙ 已手动清空 ${n} 条缓存`);
      return send(res, 200, { ok: true, cleared: n });
    }
    if (p === '/api/events' && M === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(': connected\n\n');
      sseClients.add(res);
      hasHadUiClient = true;
      cancelAutoStop();
      const keepalive = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch (_) {}
      }, 25000);
      keepalive.unref();
      res.on('close', () => {
        clearInterval(keepalive);
        sseClients.delete(res);
        scheduleAutoStop();
      });
      return;
    }
    if (p === '/api/shutdown' && M === 'POST') {
      send(res, 200, { ok: true });
      log('⏻ 收到停止请求，服务已停止');
      setTimeout(shutdownGracefully, 120);
      return;
    }
    if (p === '/api/status' && M === 'GET') {
      return send(res, 200, {
        ok: true,
        bootId: BOOT_ID,
        version: VERSION,
        configVersion: store.configVersion,
        uptime: Math.floor(process.uptime()),
        configured: store.isConfigured(),
        cache: cache.size,
        hits: hitCount,
        misses: missCount,
        fails: failCount,
        pending: queue.pending,
        models: store.current.models,
        interval: store.current.minIntervalMs,
        logs: LOGS.slice(-150),
      });
    }
    return send(res, 404, { ok: false, error: 'not found' });
  }

  async function handleQueryHttp(req, res, u) {
    try {
      let input = {};
      if (req.method === 'POST') {
        // 图片题会上传 base64，最大 6 张 × 3MB，这里给足空间
        const raw = (await readBody(req, 48 * 1024 * 1024)).trim();
        if (raw) {
          try {
            input = JSON.parse(raw);
          } catch (_) {
            input = Object.fromEntries(new URLSearchParams(raw).entries());
          }
          if (!input || typeof input !== 'object') input = {};
        }
      }
      for (const [k, v] of u.searchParams.entries()) if (!(k in input)) input[k] = v;

      const r = await handleQuery(input);
      return send(
        res,
        200,
        { code: 0, data: { question: r.question, answer: r.answer, ai: true, model: r.model, cached: !!r.cached } },
        QUERY_CORS
      );
    } catch (e) {
      log(`✘ 失败：${e.message}`);
      return send(
        res,
        200,
        { code: e.code && typeof e.code === 'number' ? e.code : 50000, message: e.message || 'unknown error' },
        QUERY_CORS
      );
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      // 不信任 Host 头拼 URL：畸形 Host 会让 new URL 抛错
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      const p = u.pathname;

      if (req.method === 'OPTIONS') {
        res.writeHead(204, QUERY_CORS);
        return res.end();
      }

      if (req.method === 'GET' && Object.prototype.hasOwnProperty.call(STATIC_FILES, p)) {
        const asset = STATIC_FILES[p];
        const filePath = path.join(PUBLIC_DIR, asset.file);
        try {
          const content = fs.readFileSync(filePath);
          res.writeHead(200, {
            'Content-Type': asset.type,
            'Cache-Control': 'no-cache',
            'X-Frame-Options': 'SAMEORIGIN',
          });
          return res.end(content);
        } catch (_) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          return res.end('控制台资源文件缺失：' + asset.file);
        }
      }

      if (p === '/favicon.ico') {
        res.writeHead(204);
        return res.end();
      }

      if (p === '/health') {
        return send(
          res,
          200,
          {
            ok: true,
            service: 'ocs-ai-bridge',
            version: VERSION,
            port: PORT,
            configured: store.isConfigured(),
            models: store.current.models,
            cache: cache.size,
          },
          QUERY_CORS
        );
      }

      if (p.startsWith('/api/')) return await handleApi(req, res, p);
      if (p === '/query') return await handleQueryHttp(req, res, u);
      return send(res, 404, { code: 404, message: 'not found' });
    } catch (e) {
      if (!e.http) log(`✘ 内部错误：${e.message}`);
      return send(res, e.http === 400 || e.http === 413 ? e.http : 200, { ok: false, error: e.message || String(e) });
    }
  });

  server.on('error', async (e) => {
    if (e.code === 'EADDRINUSE') {
      if (await probeExisting(PORT)) {
        console.log(`OCS AI Bridge 已在运行：http://127.0.0.1:${PORT}/`);
        if (hasFlag('--open')) openBrowser(`http://127.0.0.1:${PORT}/`);
        setTimeout(() => process.exit(0), 300);
        return;
      }
      console.error(`\n[错误] 端口 ${PORT} 已被其他程序占用。`);
      console.error(`       换个端口启动：node server.js --port ${PORT + 1}`);
      console.error(`       （记得同步修改 OCS 里的题库地址）\n`);
    } else if (e.code === 'EACCES') {
      console.error(`\n[错误] 没有权限监听端口 ${PORT}，换一个 1024 以上的端口。\n`);
    } else {
      console.error('[错误] 服务启动失败：', e.message);
    }
    process.exit(1);
  });

  function start() {
    server.listen(PORT, '127.0.0.1', () => {
      const { endpoint } = urlsOf(store.current);
      const rel = path.relative(process.cwd(), store.cfgPath);
      const cfgDisplay = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : store.cfgPath;
      log(`OCS AI Bridge v${VERSION} 已启动`);
      log(`  控制台：http://127.0.0.1:${PORT}/`);
      log(`  题库地址：http://127.0.0.1:${PORT}/query`);
      log(`  配置文件：${cfgDisplay}`);
      log(`  上游接口：${endpoint || '（未配置）'}`);
      log(`  模型列表：${store.current.models.join(' → ') || '（未配置）'}`);
      if (store.current.reasoningEffort) log(`  思考强度：${store.current.reasoningEffort}`);
      if (store.overridden.length) log(`  环境变量/命令行覆盖：${store.overridden.join(', ')}`);
      if (!store.current.baseUrl) log('  提示：尚未配置接口地址，打开控制台按步骤填写即可');
      if (hasFlag('--open')) openBrowser(`http://127.0.0.1:${PORT}/`);
    });

    process.on('unhandledRejection', (e) => log(`✘ 未处理的异常：${(e && e.message) || e}`));
    const stop = () => {
      log('已停止');
      shutdownGracefully();
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  }

  return { server, start };
}

// ---------------- 后台运行 / 停止 ----------------
async function runBackground(cfgPath, port) {
  const url = `http://127.0.0.1:${port}/`;
  if (await probeExisting(port)) {
    console.log(`OCS AI Bridge 已在运行：${url}`);
    if (hasFlag('--open')) openBrowser(url);
    return;
  }

  const logFile = path.join(path.dirname(cfgPath), 'ocs-ai-bridge.log');
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  try {
    if (fs.statSync(logFile).size > 1024 * 1024) fs.truncateSync(logFile, 0);
  } catch (_) {}

  const fd = fs.openSync(logFile, 'a');
  const args = process.argv.slice(1).filter((a) => a !== '--background' && a !== '--open');
  let child;
  try {
    child = spawn(process.execPath, args, {
      cwd: process.cwd(),
      detached: true,
      windowsHide: true,
      stdio: ['ignore', fd, fd],
      env: process.env,
    });
  } finally {
    fs.closeSync(fd);
  }
  child.unref();

  let exited = null;
  child.on('exit', (code) => {
    exited = code;
  });

  for (let i = 0; i < 40 && exited === null; i++) {
    await sleep(150);
    if (await probeExisting(port)) {
      console.log(`OCS AI Bridge 已在后台启动：${url}`);
      console.log(`日志文件：${logFile}`);
      console.log('默认开启「关页即停」；也可在控制台点「停止服务」或运行 node server.js --stop 停止。');
      if (hasFlag('--open')) openBrowser(url);
      return;
    }
  }

  console.error(`[错误] 后台启动失败，详见日志：${logFile}`);
  try {
    const tail = fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/).slice(-6).join('\n');
    if (tail) console.error(tail);
  } catch (_) {}
  process.exitCode = 1;
}

async function stopRunning(port) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 3000);
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/shutdown`, { method: 'POST', signal: ac.signal });
    const d = await r.json();
    if (!d.ok) throw new Error(d.error || 'unknown');
    console.log(`已停止端口 ${port} 上的 OCS AI Bridge`);
  } catch (_) {
    console.log(`端口 ${port} 上没有正在运行的 OCS AI Bridge`);
  } finally {
    clearTimeout(timer);
  }
}

if (require.main === module) {
  const cfgPath = path.resolve(argValue('--config') || process.env.OCS_AI_CONFIG || path.join(__dirname, 'config.json'));
  let store;
  try {
    store = createConfigStore({
      cfgPath,
      portArg: argValue('--port'),
      noAutoStop: hasFlag('--no-auto-stop'),
    });
  } catch (e) {
    console.error('[致命]', e.message);
    console.error('       修好 JSON 格式，或删掉该文件后重新启动。');
    process.exit(1);
  }

  if (hasFlag('--stop')) stopRunning(store.runtimePort);
  else if (hasFlag('--background')) runBackground(store.cfgPath, store.runtimePort);
  else createBridgeServer(store).start();
}

module.exports = {
  ...parser,
  createConfigStore,
  createBridgeServer,
};
