/**
 * OCS AI Bridge
 * 将 OpenAI 兼容接口适配为 OCS 网课助手的自定义题库（AnswererWrapper）。
 * 零依赖，Node.js >= 18。
 *
 *   GET  /                 控制台界面
 *   GET  /health           健康检查
 *   GET  /query            题库查询（GET）
 *   POST /query            题库查询（POST，OCS 用这个）
 *   GET  /api/config       读取配置（API Key 脱敏）
 *   POST /api/config       保存配置
 *   POST /api/models       拉取上游模型列表（可带未保存的草稿配置）
 *   POST /api/test         测试上游连通性（可带草稿配置）
 *   POST /api/test-model   测试单个模型（可带草稿配置）
 *   POST /api/cache/clear  清空答案缓存
 *   GET  /api/events       控制台连接事件流（用于关闭网页自动停止）
 *   POST /api/shutdown     停止服务
 *   GET  /api/status       运行状态 + 日志
 *
 * 用法：node server.js [--port 8787] [--config ./config.json] [--open]
 * 环境变量：OCS_AI_KEY / OCS_AI_BASE / OCS_AI_CONFIG / PORT
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { URL } = require('url');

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
  const i = argv.indexOf(name);
  return i > -1 ? argv[i + 1] : null;
};
const hasFlag = (...names) => names.some((n) => argv.includes(n));

if (hasFlag('--help', '-h')) {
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

const CFG_PATH = path.resolve(argValue('--config') || process.env.OCS_AI_CONFIG || path.join(__dirname, 'config.json'));
const UI_PATH = path.join(__dirname, 'public', 'index.html');
const BOOT_ID = crypto.randomBytes(4).toString('hex');

const DEFAULTS = {
  port: 8787,
  baseUrl: '',
  apiKey: '',
  models: [],
  temperature: 0.2,
  maxTokens: 2048,
  timeoutMs: 90000,
  minIntervalMs: 3000,
  retriesPerModel: 2,
  cacheSize: 600,
  // 图片题：把 OCS 传过来的图片交给多模态模型
  vision: true,
  // 关闭所有控制台网页后自动停止服务
  autoStopOnClose: true,
  // 高级：适配非标准网关（Azure OpenAI、自建代理等）
  authHeader: 'Authorization',
  authPrefix: 'Bearer ',
  chatPath: '/chat/completions',
  modelsPath: '/models',
  promptAppend: '',
};

// 数值字段的合法范围：[最小, 最大, 是否取整]
const NUM_RULES = {
  port: [1, 65535, true],
  temperature: [0, 2, false],
  maxTokens: [16, 131072, true],
  timeoutMs: [3000, 600000, true],
  minIntervalMs: [0, 120000, true],
  retriesPerModel: [0, 10, true],
  cacheSize: [0, 100000, true],
};
const STR_FIELDS = ['authHeader', 'authPrefix', 'chatPath', 'modelsPath', 'promptAppend'];

let cfg = { ...DEFAULTS };
// 文件里的原始值：环境变量 / 命令行覆盖的字段，保存时要写回原值，避免把临时值（尤其是 Key）落盘
let fileCfg = {};
let firstRun = false;
const overridden = new Set();

const clamp = (n, [lo, hi, int]) => {
  let v = Math.min(hi, Math.max(lo, n));
  if (int) v = Math.round(v);
  return v;
};

function cleanModels(v) {
  const arr = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[\n,]/) : [];
  return [...new Set(arr.map((s) => String(s).trim()).filter(Boolean))];
}

// 把任意来源的配置对象整理成合法配置
function sanitize(c) {
  const out = { ...DEFAULTS, ...c };
  for (const [f, rule] of Object.entries(NUM_RULES)) {
    const n = Number(out[f]);
    out[f] = Number.isFinite(n) ? clamp(n, rule) : DEFAULTS[f];
  }
  out.models = cleanModels(out.models);
  out.baseUrl = String(out.baseUrl || '').trim().replace(/\/+$/, '');
  out.apiKey = String(out.apiKey || '').trim();
  for (const f of STR_FIELDS) out[f] = typeof out[f] === 'string' ? out[f] : DEFAULTS[f];
  if (!out.authHeader.trim()) out.authHeader = DEFAULTS.authHeader;
  if (!out.chatPath.trim()) out.chatPath = DEFAULTS.chatPath;
  if (!out.modelsPath.trim()) out.modelsPath = DEFAULTS.modelsPath;
  out.vision = out.vision !== false && out.vision !== 'false';
  out.autoStopOnClose = out.autoStopOnClose !== false && out.autoStopOnClose !== 'false';
  return out;
}

function urlsOf(c) {
  const base = String(c.baseUrl || '').replace(/\/+$/, '');
  const join = (p) => base + (p.startsWith('/') ? p : '/' + p);
  return {
    endpoint: base ? join(c.chatPath || DEFAULTS.chatPath) : '',
    modelsUrl: base ? join(c.modelsPath || DEFAULTS.modelsPath) : '',
  };
}

function loadConfig() {
  try {
    fileCfg = JSON.parse(fs.readFileSync(CFG_PATH, 'utf8'));
    if (!fileCfg || typeof fileCfg !== 'object' || Array.isArray(fileCfg)) throw new Error('配置文件内容不是 JSON 对象');
  } catch (e) {
    if (e.code === 'ENOENT') {
      // 没有配置文件就从空白开始，界面上只给提示
      firstRun = true;
      fileCfg = {};
    } else {
      console.error('[致命] 读取配置文件失败：', CFG_PATH, e.message);
      console.error('       修好 JSON 格式，或删掉该文件后重新启动。');
      process.exit(1);
    }
  }
  const merged = { ...fileCfg };
  if (process.env.OCS_AI_KEY) {
    merged.apiKey = process.env.OCS_AI_KEY;
    overridden.add('apiKey');
  }
  if (process.env.OCS_AI_BASE) {
    merged.baseUrl = process.env.OCS_AI_BASE;
    overridden.add('baseUrl');
  }
  if (hasFlag('--no-auto-stop')) {
    merged.autoStopOnClose = false;
    overridden.add('autoStopOnClose');
  }
  cfg = sanitize(merged);
}
loadConfig();

const PORT_RAW = argValue('--port') || process.env.PORT;
const PORT = PORT_RAW ? clamp(Number(PORT_RAW) || DEFAULTS.port, NUM_RULES.port) : cfg.port;
if (PORT !== cfg.port) overridden.add('port');
// 以实际监听端口为准，避免界面里生成的题库地址和真实端口对不上
cfg.port = PORT;

// ---------------- 日志（控制台 + 环形缓冲给页面） ----------------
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
  const text = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  console.log(`[${t}] ${text}`);
  LOGS.push({ id: ++logSeq, t, lv: levelOf(text), text });
  while (LOGS.length > 300) LOGS.shift();
}

// ---------------- 工具 ----------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LABELS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

function maskKey(k) {
  if (!k) return '';
  if (k.length <= 12) return '****';
  return k.slice(0, 5) + '****' + k.slice(-4);
}

function parseOptions(v) {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  if (v === undefined || v === null) return [];
  const s = String(v).trim();
  if (!s || s === '[]' || s === 'undefined' || s === 'null') return [];
  if (s.startsWith('[')) {
    try {
      const j = JSON.parse(s);
      if (Array.isArray(j)) return j.map((x) => String(x).trim()).filter(Boolean);
    } catch (_) {}
  }
  let arr = s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  if (arr.length < 2) {
    arr = s.split(/\s{2,}|[|｜]/).map((x) => x.trim()).filter(Boolean);
  }
  if (arr.length < 2) {
    const marks = s.match(/(^|[\s,，;；])([A-H])[.、,，:：)）]/g);
    if (marks && marks.length > 1) {
      arr = s
        .split(/(?=(?:^|[\s,，;；])[A-H][.、,，:：)）])/)
        .map((x) => x.replace(/^[\s,，;；]+/, '').trim())
        .filter(Boolean);
    }
  }
  return arr.map((x) => x.replace(/^[A-Za-z][.、,，:：)）\]]\s*/, '').trim()).filter(Boolean);
}

// OCS 5.1+ 图片题：images 是 data:image/...;base64 数组（最多 6 张，单张 ≤3MB）
function normalizeImage(u) {
  const s = String(u || '').trim();
  if (!s) return '';
  if (/^data:image\//i.test(s)) return s;
  if (/^https?:\/\//i.test(s)) return s;
  // 裸 base64：补上 data URL 头
  if (s.length > 100 && /^[A-Za-z0-9+/=\s]+$/.test(s)) {
    return 'data:image/png;base64,' + s.replace(/\s/g, '');
  }
  return '';
}

function parseImages(v) {
  let arr = [];
  if (Array.isArray(v)) arr = v;
  else if (typeof v === 'string' && v.trim()) {
    const s = v.trim();
    if (s.startsWith('[')) {
      try {
        const j = JSON.parse(s);
        if (Array.isArray(j)) arr = j;
      } catch (_) {}
    }
    if (!arr.length) arr = [s];
  }
  return arr.map(normalizeImage).filter(Boolean).slice(0, 6);
}

function normType(t, options) {
  const s = String(t || '').toLowerCase();
  if (/multi|多选/.test(s)) return 'multiple';
  if (/judge|judgement|judgment|truefalse|\btf\b|判断/.test(s)) return 'judgement';
  if (/complet|fill|blank|填空|简答/.test(s)) return 'completion';
  if (/single|单选|choice/.test(s)) return 'single';
  return options.length ? 'single' : 'completion';
}

// 去掉推理模型的思考过程
function stripThink(text) {
  return String(text || '')
    .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '')
    .replace(/^[\s\S]*<\/think(?:ing)?>/i, '')
    .trim();
}

function extractJson(text) {
  if (!text) return null;
  let t = stripThink(text);
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) t = fence[1].trim();
  const tryParse = (s) => {
    try {
      const j = JSON.parse(s);
      return j && typeof j === 'object' ? j : null;
    } catch (_) {
      return null;
    }
  };
  let j = tryParse(t);
  if (j) return j;
  // 从后往前找含 answer 的扁平对象，避免推理文字里的花括号干扰
  const flat = t.match(/\{[^{}]*\}/g) || [];
  for (let i = flat.length - 1; i >= 0; i--) {
    j = tryParse(flat[i]);
    if (j && ('answer' in j || 'answers' in j || 'result' in j)) return j;
  }
  const s = t.indexOf('{');
  const e = t.lastIndexOf('}');
  if (s > -1 && e > s) return tryParse(t.slice(s, e + 1));
  return null;
}

// 从模型原始回复中取出答案字段；拿不到 JSON 时尽量兜底
function pickAnswer(rawText) {
  const obj = extractJson(rawText);
  if (obj) {
    const a = obj.answer ?? obj.answers ?? obj.result;
    if (a !== undefined && a !== null && a !== '') return a;
  }
  const t = stripThink(rawText);
  const m = t.match(/["']?answer["']?\s*[:：]\s*["“]?([^"”\n}]+)/i);
  if (m && m[1].trim()) return m[1].trim();
  // 很短的纯文本回复（例如直接回了 "A" 或 "正确"）也接受
  if (t && t.length <= 120 && !/[{}]/.test(t)) return t;
  return null;
}

const normText = (x) => String(x).replace(/[\s。．.，,；;：:、"'“”‘’()（）【】\[\]]/g, '').toLowerCase();

function lettersToAnswer(letters, type, n) {
  const limit = n || 8;
  const uniq = [...new Set(letters)].filter((c) => LABELS.indexOf(c) > -1 && LABELS.indexOf(c) < limit);
  if (!uniq.length) return null;
  if (type === 'single') return uniq[0];
  return uniq.sort().join('#');
}

function normalizeChoice(raw, type, options) {
  const n = options.length;
  let s = String(raw).trim().replace(/^(?:答案|答|answer)\s*(?:是|为)?\s*[:：]?\s*/i, '');
  const up = s.toUpperCase();

  // 1) 纯字母：A / A#C / A,C / AC / A、C / A C
  if (/^[A-Z](?:\s*[#,，、;；/|和与及\s]?\s*[A-Z])*[.。]?$/.test(up)) {
    const r = lettersToAnswer(up.match(/[A-Z]/g), type, n);
    if (r) return r;
  }

  // 2) 与选项原文完全一致（逐段比较）
  if (n) {
    const normOpts = options.map(normText);
    const parts = type === 'multiple' ? s.split(/[#\n;；|]/) : [s];
    const hits = [];
    for (const p of parts) {
      const np = normText(p);
      const i = np ? normOpts.indexOf(np) : -1;
      if (i > -1) hits.push(LABELS[i]);
    }
    if (hits.length === parts.length && hits.length) return lettersToAnswer(hits, type, n);
  }

  // 3) 独立出现的选项字母，如 "选 A 和 C"、"A. xxx"（不会误伤 TCP 这类英文单词）
  const iso = up.match(/(?<![A-Z])[A-Z](?![A-Z])/g);
  if (iso) {
    const r = lettersToAnswer(iso, type, n);
    if (r) return r;
  }

  // 4) 回复里包含某个选项原文
  if (n) {
    const ns = normText(s);
    const hits = [];
    options.forEach((o, i) => {
      const no = normText(o);
      if (no && no.length >= 2 && ns.includes(no)) hits.push({ i, len: no.length });
    });
    if (hits.length) {
      if (type === 'single') return LABELS[hits.sort((a, b) => b.len - a.len)[0].i];
      return lettersToAnswer(hits.map((h) => LABELS[h.i]), type, n);
    }
  }

  // 5) 用数字表示选项：1 / 第2项
  const num = s.match(/(?:^|[^\d])([1-9])(?:[^\d]|$)/);
  if (num && (!n || Number(num[1]) <= n)) return LABELS[Number(num[1]) - 1];

  return String(raw).trim();
}

function normalizeJudgement(raw, options) {
  let s = String(raw).trim().replace(/^(?:答案|答)\s*[:：]\s*/, '').replace(/[。.!！]$/, '');
  // 回的是选项字母且有选项：先换成选项原文
  if (/^[A-Za-z]$/.test(s) && options.length) {
    const i = LABELS.indexOf(s.toUpperCase());
    if (i > -1 && i < options.length) s = options[i];
  }
  if (/^(对|正确|是|√|✓|✔|true|t|yes|y|a|right|correct)$/i.test(s)) return '正确';
  if (/^(错|错误|否|×|✗|✘|x|false|f|no|n|b|wrong|incorrect)$/i.test(s)) return '错误';
  if (/错误|不对|不正确|不成立|false/i.test(s)) return '错误';
  if (/正确|对的|成立|true/i.test(s)) return '正确';
  return s;
}

function normalizeAnswer(raw, type, options) {
  if (Array.isArray(raw)) {
    if (type === 'single' || type === 'multiple') {
      const parts = raw.map((x) => normalizeChoice(x, 'single', options));
      if (type === 'single') return parts[0] || '';
      if (parts.every((p) => /^[A-Z]$/.test(p))) return [...new Set(parts)].sort().join('#');
      return parts.join('#');
    }
    if (type === 'judgement') return normalizeJudgement(raw[0] ?? '', options);
    return raw.map((x) => String(x).trim()).join('#');
  }
  if (type === 'judgement') return normalizeJudgement(raw, options);
  if (type === 'single' || type === 'multiple') return normalizeChoice(raw, type, options);

  let s = String(raw).trim();
  s = s.replace(/^["'“”]+|["'“”]+$/g, '');
  const m = s.match(/(?:答案|答)\s*[:：]\s*(.+)$/s);
  if (m) s = m[1].trim();
  return s;
}

// ---------------- 请求节流 ----------------
let chain = Promise.resolve();
let lastCallAt = 0;
let pending = 0;
function enqueue(task) {
  pending++;
  const run = chain.then(async () => {
    const wait = Math.max(0, lastCallAt + cfg.minIntervalMs - Date.now());
    if (wait) await sleep(wait);
    try {
      return await task();
    } finally {
      // 以请求结束时间计算间隔，慢模型也不会被连打
      lastCallAt = Date.now();
    }
  });
  const done = () => {
    pending--;
  };
  chain = run.then(done, done);
  return run;
}

// 鉴权头按配置拼，适配 Azure（api-key）等非标准网关
function authHeaders(c) {
  const h = { 'Content-Type': 'application/json' };
  if (c.apiKey) h[c.authHeader || 'Authorization'] = (c.authPrefix || '') + c.apiKey;
  return h;
}

// 把图片拼进最后一条 user 消息（OpenAI 多模态格式）
function attachImages(messages, images) {
  const out = messages.map((m) => ({ ...m }));
  const last = out[out.length - 1];
  if (!last || last.role !== 'user') return out;
  const text = typeof last.content === 'string' ? last.content : '';
  last.content = [{ type: 'text', text }, ...images.map((url) => ({ type: 'image_url', image_url: { url } }))];
  return out;
}

// 把 fetch 抛出的底层错误翻译成人能看懂的话
function netError(e, timeout) {
  if (e && e.name === 'AbortError') {
    return Object.assign(new Error(`请求超时（${Math.round(timeout / 1000)}s 无响应）`), { retryable: true });
  }
  const code = e && e.cause && (e.cause.code || e.cause.message);
  const map = {
    ECONNREFUSED: '连接被拒绝，检查地址和端口',
    ENOTFOUND: '域名解析失败，检查接口地址',
    ECONNRESET: '连接被重置',
    ETIMEDOUT: '连接超时',
    CERT_HAS_EXPIRED: 'HTTPS 证书已过期',
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'HTTPS 证书无法验证',
  };
  const msg = code ? `网络错误：${map[code] || code}` : `网络错误：${(e && e.message) || e}`;
  return Object.assign(new Error(msg), { retryable: true });
}

function httpErrMsg(status, data, text) {
  let msg = '';
  if (data && data.error) msg = typeof data.error === 'string' ? data.error : data.error.message || JSON.stringify(data.error);
  else if (data && data.message) msg = data.message;
  else msg = String(text || '').replace(/\s+/g, ' ').slice(0, 200);
  const hint = { 401: '（Key 无效或未填写）', 403: '（无权限）', 404: '（地址或模型名不对）' }[status] || '';
  return `HTTP ${status}${hint}: ${msg}`.trim();
}

async function callOnce(model, messages, opts = {}, c = cfg) {
  const { endpoint } = urlsOf(c);
  if (!endpoint) throw Object.assign(new Error('还没有填写接口地址'), { retryable: false });
  const timeout = opts.timeoutMs || c.timeoutMs;
  const images = Array.isArray(opts.images) ? opts.images : [];
  let useTemp = true;
  let useImages = images.length > 0;

  // 最多 3 轮：temperature 被拒 / 模型不支持图片 时各自降级一次
  for (let round = 0; round < 3; round++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeout);
    try {
      const body = {
        model,
        messages: useImages ? attachImages(messages, images) : messages,
        max_tokens: opts.maxTokens ?? c.maxTokens,
        stream: false,
      };
      if (useTemp) body.temperature = opts.temperature ?? c.temperature;

      let resp;
      let text;
      try {
        resp = await fetch(endpoint, {
          method: 'POST',
          headers: authHeaders(c),
          body: JSON.stringify(body),
          signal: ac.signal,
        });
        text = await resp.text();
      } catch (e) {
        throw netError(e, timeout);
      }
      let data = null;
      try {
        data = JSON.parse(text);
      } catch (_) {}
      if (!resp.ok) {
        const msg = httpErrMsg(resp.status, data, text);
        if (resp.status === 400 || resp.status === 422) {
          if (useTemp && /temperature/i.test(msg)) {
            useTemp = false;
            continue;
          }
          if (useImages && /image|vision|multimodal|media|base64|content.*type/i.test(msg)) {
            useImages = false;
            log('  ! 该模型不接受图片，已改为纯文本重试');
            continue;
          }
        }
        throw Object.assign(new Error(msg), {
          status: resp.status,
          retryable: resp.status === 429 || resp.status >= 500 || resp.status === 408,
        });
      }
      if (!data) throw Object.assign(new Error('返回的不是 JSON：' + String(text).slice(0, 80)), { retryable: true });
      const ch = data.choices && data.choices[0] && data.choices[0].message;
      if (!ch) {
        const why = data.error ? httpErrMsg(200, data, '') : '返回体没有 choices';
        throw Object.assign(new Error(why), { retryable: true });
      }
      let content = ch.content;
      if (Array.isArray(content)) content = content.map((p) => (p && (p.text || p.content)) || '').join('');
      const replyText = String(content || '').trim() || ch.reasoning_content || ch.reasoning || '';
      if (!String(replyText).trim()) {
        throw Object.assign(new Error('上游返回空内容（可能被思维链耗尽 max_tokens，调大试试）'), { retryable: true });
      }
      return String(replyText);
    } finally {
      clearTimeout(timer);
    }
  }
  throw Object.assign(new Error('模型拒绝了请求参数'), { retryable: false });
}

const SYS_PROMPT_BASE =
  '你是严谨的答题助手。只输出一个 JSON 对象，不要解释、不要 markdown。\n' +
  '格式：{"answer":"A"}\n' +
  '- 单选题：输出一个选项字母，如 A\n' +
  '- 多选题：输出全部正确选项字母，用 # 连接，如 "A#C"\n' +
  '- 判断题：只输出 "正确" 或 "错误"\n' +
  '- 填空题：只输出要填的内容，多个空用 # 连接\n' +
  '不确定时也要给出你最可能的一个答案。';

function sysPrompt() {
  const extra = String(cfg.promptAppend || '').trim();
  return extra ? SYS_PROMPT_BASE + '\n补充要求：' + extra : SYS_PROMPT_BASE;
}

const TYPE_CN = { single: '单选题', multiple: '多选题', judgement: '判断题', completion: '填空题' };

async function askModel(payload) {
  const { type, title, options, images = [] } = payload;
  const labelList = options.map((o, i) => `${LABELS[i]}. ${o}`).join('\n');
  const imgNote = images.length ? `\n【图片】题干/选项附带 ${images.length} 张图片，请结合图片内容作答。` : '';
  const userMsg =
    `【题型】${TYPE_CN[type] || type}\n【题目】${title}\n` + (options.length ? `【选项】\n${labelList}` : '') + imgNote;
  const messages = [
    { role: 'system', content: sysPrompt() },
    { role: 'user', content: userMsg },
  ];
  const callOpts = images.length ? { images } : {};
  const models = cfg.models.slice();

  let lastErr = null;
  for (let mi = 0; mi < models.length; mi++) {
    const model = models[mi];
    for (let attempt = 0; attempt <= cfg.retriesPerModel; attempt++) {
      try {
        const rawText = await enqueue(() => callOnce(model, messages, callOpts));
        const answerRaw = pickAnswer(rawText);
        if (answerRaw === null) {
          throw Object.assign(new Error('无法从回答中解析答案: ' + stripThink(rawText).slice(0, 80)), { retryable: true });
        }
        const answer = normalizeAnswer(answerRaw, type, options);
        if (!String(answer).trim()) throw Object.assign(new Error('模型给出了空答案'), { retryable: true });
        return { answer, model };
      } catch (e) {
        lastErr = e;
        log(`  ! ${model} 失败(${attempt + 1}/${cfg.retriesPerModel + 1})：${e.message}`);
        if (e.retryable === false) break;
        if (attempt < cfg.retriesPerModel) await sleep(e.status === 429 ? 2500 * (attempt + 1) : 800 * (attempt + 1));
      }
    }
    if (mi < models.length - 1) log('  → 切换到下一个模型');
  }
  throw lastErr || new Error('所有模型均不可用');
}

// ---------------- 缓存 ----------------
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
  while (cache.size > cfg.cacheSize) cache.delete(cache.keys().next().value);
}
function cacheSet(k, v) {
  if (cfg.cacheSize <= 0) return;
  cache.set(k, v);
  cacheTrim();
}

async function handleQuery(input) {
  const rawTitle = String(input.title || input.question || '').trim();
  const suggTitle = String(input.suggestion_title || '').trim();
  const title = suggTitle || rawTitle;

  const suggOptions = parseOptions(input.suggestion_options);
  const rawOptions = parseOptions(input.options);
  const options = suggOptions.length ? suggOptions : rawOptions;

  const type = normType(input.type, options);
  let images = parseImages(input.images);
  if (images.length && !cfg.vision) {
    log(`  · 图片题：图片识别已关闭，仅按文字作答（忽略 ${images.length} 张图）`);
    images = [];
  }

  if (!title) throw Object.assign(new Error('缺少 title'), { code: 40001 });
  if (!cfg.baseUrl) throw Object.assign(new Error('还没有配置接口地址，请先打开控制台填写'), { code: 50002 });
  if (!cfg.apiKey) throw Object.assign(new Error('还没有配置 API Key，请先打开控制台填写'), { code: 50003 });
  if (!cfg.models.length) throw Object.assign(new Error('还没有添加模型，请先在控制台检测或添加模型'), { code: 50004 });

  const imgKey = images.length ? '|' + crypto.createHash('sha1').update(images.join('|')).digest('hex').slice(0, 12) : '';
  const key = `${type}|${title}|${options.join('|')}${imgKey}`;
  const question = rawTitle || title;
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
    const r = await askModel({ type, title, options, images });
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

// ---------------- HTTP ----------------
function send(res, code, obj, extraHeaders) {
  if (res.headersSent) return;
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

function openBrowser(url) {
  const [cmd, args] =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  execFile(cmd, args, { windowsHide: true }, () => {});
}

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

// 只允许本机页面访问 /api/*：校验 Host 防 DNS 重绑定，校验 Origin 防跨站调用
function originAllowed(req) {
  const host = String(req.headers.host || '').toLowerCase();
  const hostname = host.replace(/:\d+$/, '');
  if (host && !LOCAL_HOSTS.has(hostname)) return false;
  const origin = req.headers.origin;
  if (!origin || origin === 'null') return !origin; // curl / 同源 GET 不带 Origin
  try {
    return LOCAL_HOSTS.has(new URL(origin).hostname);
  } catch (_) {
    return false;
  }
}

function isConfigured(c = cfg) {
  return !!(c.baseUrl && c.apiKey && c.models.length);
}

function publicConfig() {
  const { endpoint, modelsUrl } = urlsOf(cfg);
  return {
    ...cfg,
    apiKey: undefined,
    apiKeyMasked: maskKey(cfg.apiKey),
    apiKeySet: !!cfg.apiKey,
    configured: isConfigured(),
    endpoint,
    modelsUrl,
    runtimePort: PORT,
    version: VERSION,
    configPath: CFG_PATH,
    firstRun,
    overridden: [...overridden],
  };
}

// 把前端提交的字段合并到 base 上，返回新配置和被修改过的字段
function mergeConfig(base, next) {
  const merged = { ...base };
  const changed = new Set();
  const bad = (msg) => Object.assign(new Error(msg), { http: 422 });
  const set = (f, v) => {
    if (JSON.stringify(merged[f]) !== JSON.stringify(v)) changed.add(f);
    merged[f] = v;
  };
  for (const f of Object.keys(NUM_RULES)) {
    if (next[f] !== undefined && next[f] !== null && next[f] !== '') {
      const n = Number(next[f]);
      if (!Number.isFinite(n)) throw bad(`「${f}」必须是数字`);
      set(f, clamp(n, NUM_RULES[f]));
    }
  }
  if (typeof next.baseUrl === 'string' && next.baseUrl.trim()) {
    const v = next.baseUrl.trim().replace(/\/+$/, '');
    if (!/^https?:\/\/[^\s/]+/i.test(v)) throw bad('接口地址必须以 http:// 或 https:// 开头');
    if (/\/chat\/completions$/i.test(v)) throw bad('接口地址不要带 /chat/completions，填到 /v1 即可');
    set('baseUrl', v);
  }
  if (next.models !== undefined) set('models', cleanModels(next.models));
  // key 为空或是脱敏值 -> 保持不变
  if (typeof next.apiKey === 'string' && next.apiKey.trim() && !next.apiKey.includes('****')) {
    set('apiKey', next.apiKey.trim());
  }
  for (const f of STR_FIELDS) if (typeof next[f] === 'string') set(f, next[f]);
  if (typeof next.vision === 'boolean') set('vision', next.vision);
  else if (next.vision === 'true' || next.vision === 'false') set('vision', next.vision === 'true');
  if (typeof next.autoStopOnClose === 'boolean') set('autoStopOnClose', next.autoStopOnClose);
  else if (next.autoStopOnClose === 'true' || next.autoStopOnClose === 'false') {
    set('autoStopOnClose', next.autoStopOnClose === 'true');
  }
  return { merged: sanitize(merged), changed };
}

// 检测 / 测试时使用：在当前配置上叠加页面里还没保存的草稿
function draftConfig(next) {
  return mergeConfig(cfg, next || {}).merged;
}

function saveConfig(next) {
  const { merged, changed } = mergeConfig(cfg, next);
  const portChanged = merged.port !== PORT;

  // 落盘内容：被环境变量 / 命令行临时覆盖、且这次没被改动的字段，写回文件里原来的值
  const persist = { ...merged };
  for (const f of overridden) {
    if (!changed.has(f)) {
      if (f in fileCfg) persist[f] = fileCfg[f];
      else delete persist[f];
    } else overridden.delete(f);
  }
  fs.mkdirSync(path.dirname(CFG_PATH), { recursive: true });
  const tmp = CFG_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(persist, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, CFG_PATH);
  fileCfg = persist;
  firstRun = false;

  // 换了模型 / 接口 / 提示词，旧缓存答案可能不再适用
  const affects = ['baseUrl', 'models', 'promptAppend', 'chatPath'].some((f) => changed.has(f));
  cfg = merged;
  if (affects && cache.size) {
    log(`⚙ 模型或接口有变化，已清空 ${cache.size} 条缓存`);
    cache.clear();
  }
  cacheTrim();
  if (!cfg.autoStopOnClose) cancelAutoStop();
  else if (hasHadUiClient && sseClients.size === 0) scheduleAutoStop();
  log(`⚙ 配置已保存：${cfg.models.join(' → ') || '（未选模型）'}，间隔 ${cfg.minIntervalMs}ms`);
  return { portChanged };
}

async function fetchModels(c = cfg) {
  const { modelsUrl } = urlsOf(c);
  if (!modelsUrl) throw new Error('还没有填写接口地址');
  const ac = new AbortController();
  const timeout = 20000;
  const timer = setTimeout(() => ac.abort(), timeout);
  try {
    let r;
    let text;
    try {
      r = await fetch(modelsUrl, { headers: authHeaders(c), signal: ac.signal });
      text = await r.text();
    } catch (e) {
      throw netError(e, timeout);
    }
    let data = null;
    try {
      data = JSON.parse(text);
    } catch (_) {}
    if (!r.ok) throw new Error(httpErrMsg(r.status, data, text));
    const list = Array.isArray(data) ? data : (data && (data.data || data.models)) || [];
    if (!Array.isArray(list)) throw new Error('模型列表格式无法识别');
    return [...new Set(list.map((m) => (typeof m === 'string' ? m : m && (m.id || m.name))).filter(Boolean).map(String))].sort();
  } finally {
    clearTimeout(timer);
  }
}

const PING = [{ role: 'user', content: '只回复两个字：收到' }];

// 测试单个模型；上游经常 429，测试也重试几次，否则会误判成不可用
async function pingModel(model, c, maxAttempts = 2) {
  let lastErr = null;
  let callMs = 0;
  for (let i = 1; i <= maxAttempts; i++) {
    try {
      const reply = await enqueue(async () => {
        const s = Date.now();
        try {
          return await callOnce(model, PING, { maxTokens: 64, timeoutMs: Math.min(c.timeoutMs, 30000) }, c);
        } finally {
          callMs = Date.now() - s;
        }
      });
      return { ok: true, reply: stripThink(reply).slice(0, 40), latencyMs: callMs, attempts: i };
    } catch (e) {
      lastErr = e;
      if ((e.status === 429 || /429|rate.?limit|quota/i.test(e.message)) && i < maxAttempts) {
        await sleep(2500);
        continue;
      }
      break;
    }
  }
  return { ok: false, error: lastErr ? lastErr.message : '未知错误', latencyMs: callMs };
}

async function testUpstream(c) {
  const out = { models: [], modelsError: null, chat: null, chatError: null, latencyMs: null, attempts: 0, model: null };
  try {
    out.models = await fetchModels(c);
  } catch (e) {
    out.modelsError = e.message;
  }
  if (c.models.length) {
    out.model = c.models[0];
    const r = await pingModel(c.models[0], c, 3);
    out.latencyMs = r.latencyMs;
    out.attempts = r.attempts || 0;
    if (r.ok) out.chat = r.reply;
    else out.chatError = r.error;
  }
  return out;
}

const QUERY_CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
};

// ---------------- 页面连接跟踪（关闭所有网页后自动停止） ----------------
const sseClients = new Set();
let hasHadUiClient = false;
let autoStopTimer = null;

function cancelAutoStop() {
  if (autoStopTimer) {
    clearTimeout(autoStopTimer);
    autoStopTimer = null;
  }
}

function scheduleAutoStop() {
  cancelAutoStop();
  if (!hasHadUiClient || sseClients.size > 0 || !cfg.autoStopOnClose) return;
  autoStopTimer = setTimeout(() => {
    autoStopTimer = null;
    if (sseClients.size > 0 || !cfg.autoStopOnClose) return;
    log('⏻ 所有控制台页面已关闭，服务自动停止');
    process.exit(0);
  }, 3000);
}

async function handleApi(req, res, p) {
  if (!originAllowed(req)) return send(res, 403, { ok: false, error: 'forbidden origin' });
  const M = req.method;

  if (p === '/api/config' && M === 'GET') return send(res, 200, { ok: true, config: publicConfig() });
  if (p === '/api/config' && M === 'POST') {
    const r = saveConfig(await readJson(req));
    return send(res, 200, { ok: true, config: publicConfig(), portChanged: r.portChanged });
  }
  if (p === '/api/models' && (M === 'GET' || M === 'POST')) {
    const c = M === 'POST' ? draftConfig(await readJson(req)) : cfg;
    try {
      return send(res, 200, { ok: true, models: await fetchModels(c) });
    } catch (e) {
      return send(res, 200, { ok: false, error: e.message });
    }
  }
  if (p === '/api/test' && M === 'POST') {
    const c = draftConfig(await readJson(req));
    return send(res, 200, { ok: true, ...(await testUpstream(c)) });
  }
  if (p === '/api/test-model' && M === 'POST') {
    const body = await readJson(req);
    const model = String(body.model || '').trim();
    if (!model) return send(res, 200, { ok: false, error: '缺少 model' });
    const c = draftConfig(body);
    if (!c.baseUrl) return send(res, 200, { ok: false, error: '还没有填写接口地址' });
    const r = await pingModel(model, c, 2);
    return send(res, 200, { model, ...r });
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
    setTimeout(() => process.exit(0), 150);
    return;
  }
  if (p === '/api/status' && M === 'GET') {
    return send(res, 200, {
      ok: true,
      bootId: BOOT_ID,
      version: VERSION,
      uptime: Math.floor(process.uptime()),
      configured: isConfigured(),
      cache: cache.size,
      hits: hitCount,
      misses: missCount,
      fails: failCount,
      pending,
      models: cfg.models,
      interval: cfg.minIntervalMs,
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
    return send(res, 200, { code: e.code && typeof e.code === 'number' ? e.code : 50000, message: e.message || 'unknown error' }, QUERY_CORS);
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

    if (p === '/' || p === '/index.html') {
      try {
        const html = fs.readFileSync(UI_PATH);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
          'X-Frame-Options': 'SAMEORIGIN',
        });
        return res.end(html);
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('管理界面文件缺失：' + UI_PATH);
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
          configured: isConfigured(),
          models: cfg.models,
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

// 端口上是否已经跑着一个 OCS AI Bridge
async function probeExisting(port) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 1500);
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: ac.signal });
    const d = await r.json();
    return d && d.service === 'ocs-ai-bridge';
  } catch (_) {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

server.on('error', async (e) => {
  if (e.code === 'EADDRINUSE') {
    if (await probeExisting(PORT)) {
      // 重复启动：不报错，直接打开已有的控制台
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
    const { endpoint } = urlsOf(cfg);
    log(`OCS AI Bridge v${VERSION} 已启动`);
    log(`  控制台  : http://127.0.0.1:${PORT}/`);
    log(`  题库地址: http://127.0.0.1:${PORT}/query`);
    const rel = path.relative(process.cwd(), CFG_PATH);
    log(`  配置文件: ${rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : CFG_PATH}`);
    log(`  上游接口: ${endpoint || '（未配置）'}`);
    log(`  模型列表: ${cfg.models.join(' -> ') || '（未配置）'}`);
    if (overridden.size) log(`  环境变量/命令行覆盖: ${[...overridden].join(', ')}`);
    if (!cfg.baseUrl) log('  [提示] 还没配置接口地址，打开控制台按提示填写即可');
    if (hasFlag('--open')) openBrowser(`http://127.0.0.1:${PORT}/`);
  });

  process.on('unhandledRejection', (e) => log(`✘ 未处理的异常：${(e && e.message) || e}`));
  const stop = () => {
    log('已停止');
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

// ---------------- 后台运行 / 停止 ----------------
const LOG_FILE = path.join(path.dirname(CFG_PATH), 'ocs-ai-bridge.log');

async function runBackground() {
  const url = `http://127.0.0.1:${PORT}/`;
  if (await probeExisting(PORT)) {
    console.log(`OCS AI Bridge 已在运行：${url}`);
    if (hasFlag('--open')) openBrowser(url);
    return;
  }
  // 日志超过 1MB 就从头写，避免无限增长
  try {
    if (fs.statSync(LOG_FILE).size > 1024 * 1024) fs.truncateSync(LOG_FILE, 0);
  } catch (_) {}
  const fd = fs.openSync(LOG_FILE, 'a');
  const args = process.argv.slice(1).filter((a) => a !== '--background' && a !== '--open');
  const { spawn } = require('child_process');
  const child = spawn(process.execPath, args, {
    cwd: process.cwd(),
    detached: true,
    windowsHide: true,
    stdio: ['ignore', fd, fd],
    env: process.env,
  });
  child.unref();
  let exited = null;
  child.on('exit', (code) => {
    exited = code;
  });
  for (let i = 0; i < 40 && exited === null; i++) {
    await sleep(150);
    if (await probeExisting(PORT)) {
      console.log(`OCS AI Bridge 已在后台启动：${url}`);
      console.log(`日志文件：${LOG_FILE}`);
      console.log('在控制台右上角点「停止服务」，或运行 node server.js --stop 停止。');
      if (hasFlag('--open')) openBrowser(url);
      return;
    }
  }
  console.error(`[错误] 后台启动失败，详见日志：${LOG_FILE}`);
  try {
    const tail = fs.readFileSync(LOG_FILE, 'utf8').trim().split(/\r?\n/).slice(-6).join('\n');
    if (tail) console.error(tail);
  } catch (_) {}
  process.exitCode = 1;
}

async function stopRunning() {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/api/shutdown`, { method: 'POST' });
    const d = await r.json();
    if (!d.ok) throw new Error(d.error || 'unknown');
    console.log(`已停止端口 ${PORT} 上的 OCS AI Bridge`);
  } catch (_) {
    console.log(`端口 ${PORT} 上没有正在运行的 OCS AI Bridge`);
  }
}

if (require.main === module) {
  if (hasFlag('--stop')) stopRunning();
  else if (hasFlag('--background')) runBackground();
  else start();
}

// 方便单元测试：require 时不启动服务
module.exports = { parseOptions, normalizeAnswer, extractJson, pickAnswer, normType, stripThink };
