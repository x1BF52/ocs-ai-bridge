'use strict';

const fs = require('fs');
const path = require('path');
const { URL } = require('url');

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
  vision: true,
  autoStopOnClose: true,
  reasoningEffort: '',
  authHeader: 'Authorization',
  authPrefix: 'Bearer ',
  chatPath: '/chat/completions',
  modelsPath: '/models',
  promptAppend: '',
};

// 数值字段合法范围：[最小, 最大, 是否取整]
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
const NON_EMPTY_STR = new Set(['authHeader', 'chatPath', 'modelsPath']);
const BOOL_FIELDS = ['vision', 'autoStopOnClose'];
const REASONING_LEVELS = new Set(['', 'none', 'minimal', 'low', 'medium', 'high']);
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

const clamp = (n, [lo, hi, int]) => {
  const v = Math.min(hi, Math.max(lo, n));
  return int ? Math.round(v) : v;
};

function cleanModels(v) {
  const arr = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[\n,]/) : [];
  return [...new Set(arr.map((s) => String(s).trim()).filter(Boolean))];
}

function maskKey(k) {
  if (!k) return '';
  if (k.length <= 12) return '****';
  return k.slice(0, 5) + '****' + k.slice(-4);
}

function isLocalBaseUrl(baseUrl) {
  if (!baseUrl) return false;
  try {
    return LOCAL_HOSTS.has(new URL(baseUrl).hostname.toLowerCase());
  } catch (_) {
    return false;
  }
}

function isConfigured(c) {
  return !!(c && c.baseUrl && (c.apiKey || isLocalBaseUrl(c.baseUrl)) && c.models && c.models.length);
}

function urlsOf(c) {
  const base = String((c && c.baseUrl) || '').replace(/\/+$/, '');
  const join = (p) => base + (p.startsWith('/') ? p : '/' + p);
  return {
    endpoint: base ? join((c && c.chatPath) || DEFAULTS.chatPath) : '',
    modelsUrl: base ? join((c && c.modelsPath) || DEFAULTS.modelsPath) : '',
  };
}

function sanitize(c) {
  const out = { ...DEFAULTS, ...c };
  for (const [f, rule] of Object.entries(NUM_RULES)) {
    const n = Number(out[f]);
    out[f] = Number.isFinite(n) ? clamp(n, rule) : DEFAULTS[f];
  }
  out.models = cleanModels(out.models);
  out.baseUrl = String(out.baseUrl || '').trim().replace(/\/+$/, '');
  out.apiKey = String(out.apiKey || '').trim();
  for (const f of STR_FIELDS) {
    out[f] = typeof out[f] === 'string' ? out[f] : DEFAULTS[f];
    if (NON_EMPTY_STR.has(f) && !out[f].trim()) out[f] = DEFAULTS[f];
  }
  for (const f of BOOL_FIELDS) {
    out[f] = out[f] !== false && out[f] !== 'false';
  }
  const re = String(out.reasoningEffort || '').trim().toLowerCase();
  out.reasoningEffort = REASONING_LEVELS.has(re) ? re : '';
  return out;
}

function mergeConfig(base, next = {}) {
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

  if (typeof next.baseUrl === 'string') {
    const v = next.baseUrl.trim().replace(/\/+$/, '');
    if (v) {
      if (!/^https?:\/\/[^\s/]+/i.test(v)) throw bad('接口地址必须以 http:// 或 https:// 开头');
      if (/\/chat\/completions$/i.test(v)) throw bad('接口地址不要带 /chat/completions，填到 /v1 即可');
    }
    set('baseUrl', v);
  }

  if (next.models !== undefined) set('models', cleanModels(next.models));

  // key 为空或含脱敏标记 -> 保持原 Key 不变
  if (typeof next.apiKey === 'string' && next.apiKey.trim() && !next.apiKey.includes('****')) {
    set('apiKey', next.apiKey.trim());
  }

  for (const f of STR_FIELDS) {
    if (typeof next[f] === 'string') {
      const v = NON_EMPTY_STR.has(f) && !next[f].trim() ? DEFAULTS[f] : next[f];
      set(f, v);
    }
  }

  for (const f of BOOL_FIELDS) {
    if (typeof next[f] === 'boolean') set(f, next[f]);
    else if (next[f] === 'true' || next[f] === 'false') set(f, next[f] === 'true');
  }

  if (typeof next.reasoningEffort === 'string') {
    const re = next.reasoningEffort.trim().toLowerCase();
    if (!REASONING_LEVELS.has(re)) throw bad('思考强度值不合法');
    set('reasoningEffort', re);
  }

  return { merged: sanitize(merged), changed };
}

function createConfigStore({ cfgPath, env = process.env, portArg = null, noAutoStop = false }) {
  let fileCfg = {};
  let firstRun = false;
  const overridden = new Set();

  try {
    fileCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    if (!fileCfg || typeof fileCfg !== 'object' || Array.isArray(fileCfg)) {
      throw new Error('配置文件内容不是 JSON 对象');
    }
  } catch (e) {
    if (e.code === 'ENOENT') {
      firstRun = true;
      fileCfg = {};
    } else {
      throw Object.assign(new Error(`读取配置文件失败：${cfgPath} (${e.message})`), { fatal: true });
    }
  }

  const initial = { ...fileCfg };
  if (env.OCS_AI_KEY) {
    initial.apiKey = env.OCS_AI_KEY;
    overridden.add('apiKey');
  }
  if (env.OCS_AI_BASE) {
    initial.baseUrl = env.OCS_AI_BASE;
    overridden.add('baseUrl');
  }
  if (noAutoStop) {
    initial.autoStopOnClose = false;
    overridden.add('autoStopOnClose');
  }

  let cfg = sanitize(initial);
  const portRaw = portArg || env.PORT;
  const runtimePort = portRaw ? clamp(Number(portRaw) || DEFAULTS.port, NUM_RULES.port) : cfg.port;
  if (runtimePort !== cfg.port) overridden.add('port');
  cfg.port = runtimePort;

  let configVersion = 1;

  return {
    cfgPath,
    runtimePort,
    get current() {
      return cfg;
    },
    get overridden() {
      return [...overridden];
    },
    get configVersion() {
      return configVersion;
    },
    isConfigured(c = cfg) {
      return isConfigured(c);
    },
    draft(next) {
      return mergeConfig(cfg, next || {}).merged;
    },
    save(next) {
      const { merged, changed } = mergeConfig(cfg, next || {});
      const portChanged = merged.port !== runtimePort;

      // 被环境变量 / 命令行临时覆盖且本次未修改的字段，写回文件原值，避免临时 Key 落盘
      const persist = { ...merged };
      for (const f of overridden) {
        if (!changed.has(f)) {
          if (f in fileCfg) persist[f] = fileCfg[f];
          else delete persist[f];
        } else {
          overridden.delete(f);
        }
      }

      fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
      const tmp = cfgPath + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(persist, null, 2) + '\n', 'utf8');
      fs.renameSync(tmp, cfgPath);

      fileCfg = persist;
      firstRun = false;
      cfg = merged;
      configVersion++;

      const affectsCache = ['baseUrl', 'models', 'promptAppend', 'chatPath', 'reasoningEffort'].some((f) => changed.has(f));
      return { portChanged, affectsCache, changed };
    },
    publicView(appVersion) {
      const { endpoint, modelsUrl } = urlsOf(cfg);
      return {
        ...cfg,
        apiKey: undefined,
        apiKeyMasked: maskKey(cfg.apiKey),
        apiKeySet: !!cfg.apiKey,
        localNoKey: isLocalBaseUrl(cfg.baseUrl),
        configured: isConfigured(cfg),
        endpoint,
        modelsUrl,
        runtimePort,
        version: appVersion,
        configVersion,
        configPath: cfgPath,
        firstRun,
        overridden: [...overridden],
      };
    },
  };
}

module.exports = {
  DEFAULTS,
  NUM_RULES,
  LOCAL_HOSTS,
  clamp,
  maskKey,
  isLocalBaseUrl,
  isConfigured,
  urlsOf,
  sanitize,
  mergeConfig,
  createConfigStore,
};
