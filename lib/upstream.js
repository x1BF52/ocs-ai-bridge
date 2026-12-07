'use strict';

const { urlsOf } = require('./config');
const { LABELS, stripThink, pickAnswer, normalizeAnswer } = require('./parser');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SYS_PROMPT_BASE =
  '你是严谨的答题助手。只输出一个 JSON 对象，不要解释、不要 markdown。\n' +
  '格式：{"answer":"A"}\n' +
  '- 单选题：输出一个选项字母，如 A\n' +
  '- 多选题：输出全部正确选项字母，用 # 连接，如 "A#C"\n' +
  '- 判断题：只输出 "正确" 或 "错误"\n' +
  '- 填空题：只输出要填的内容，多个空用 # 连接\n' +
  '不确定时也要给出你最可能的一个答案。';

const TYPE_CN = { single: '单选题', multiple: '多选题', judgement: '判断题', completion: '填空题' };
const PING_MESSAGES = [{ role: 'user', content: '只回复两个字：收到' }];

function createQueue(getIntervalMs) {
  let chain = Promise.resolve();
  let lastCallAt = 0;
  let pending = 0;

  return {
    get pending() {
      return pending;
    },
    enqueue(task, intervalOverride) {
      pending++;
      const run = chain.then(async () => {
        const minInterval = intervalOverride !== undefined ? intervalOverride : getIntervalMs();
        const wait = Math.max(0, lastCallAt + minInterval - Date.now());
        if (wait) await sleep(wait);
        try {
          return await task();
        } finally {
          // 按上一次请求结束时间算间隔，慢模型不会被连续打满
          lastCallAt = Date.now();
        }
      });
      const done = () => {
        pending--;
      };
      chain = run.then(done, done);
      return run;
    },
  };
}

function authHeaders(c) {
  const h = { 'Content-Type': 'application/json' };
  if (c.apiKey) h[c.authHeader || 'Authorization'] = (c.authPrefix || '') + c.apiKey;
  return h;
}

function attachImages(messages, images) {
  const out = messages.map((m) => ({ ...m }));
  const last = out[out.length - 1];
  if (!last || last.role !== 'user') return out;
  const text = typeof last.content === 'string' ? last.content : '';
  last.content = [{ type: 'text', text }, ...images.map((url) => ({ type: 'image_url', image_url: { url } }))];
  return out;
}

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

function parseRetryAfter(val) {
  if (!val) return 0;
  const s = String(val).trim();
  const sec = Number(s);
  if (Number.isFinite(sec) && sec > 0) return Math.min(15000, Math.max(300, Math.round(sec * 1000)));
  const ts = Date.parse(s);
  if (Number.isFinite(ts)) {
    const ms = ts - Date.now();
    if (ms > 0) return Math.min(15000, Math.max(300, ms));
  }
  return 0;
}

function httpErrMsg(status, data, text) {
  let msg = '';
  if (data && data.error) {
    msg = typeof data.error === 'string' ? data.error : data.error.message || JSON.stringify(data.error);
  } else if (data && data.message) {
    msg = data.message;
  } else {
    msg = String(text || '').replace(/\s+/g, ' ').slice(0, 200);
  }
  const hint = { 401: '（Key 无效或未填写）', 403: '（无权限）', 404: '（地址或模型名不对）' }[status] || '';
  return `HTTP ${status}${hint}: ${msg}`.trim();
}

async function callOnce(model, messages, opts, c, log) {
  const { endpoint } = urlsOf(c);
  if (!endpoint) throw Object.assign(new Error('还没有填写接口地址'), { retryable: false });
  const timeout = opts.timeoutMs || c.timeoutMs;
  const images = Array.isArray(opts.images) ? opts.images : [];
  let useTemp = true;
  let useCompletionTokens = false;
  let useImages = images.length > 0;
  let reasoningEffort = opts.reasoningEffort !== undefined ? opts.reasoningEffort : c.reasoningEffort || '';

  // 最多 5 轮：temperature / max_tokens / reasoning_effort / image 各自最多降级一次
  for (let round = 0; round < 5; round++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeout);
    try {
      const maxTok = opts.maxTokens ?? c.maxTokens;
      const body = {
        model,
        messages: useImages ? attachImages(messages, images) : messages,
        stream: false,
      };
      if (useCompletionTokens) body.max_completion_tokens = maxTok;
      else body.max_tokens = maxTok;
      if (useTemp) body.temperature = opts.temperature ?? c.temperature;
      if (reasoningEffort) body.reasoning_effort = reasoningEffort;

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
          if (!useCompletionTokens && /max_completion_tokens/i.test(msg)) {
            useCompletionTokens = true;
            continue;
          }
          if (reasoningEffort && (/reasoning/i.test(msg) || /unrecognized|unknown field|extra_forbidden/i.test(msg))) {
            reasoningEffort = '';
            if (log) log('  ! 该模型不支持 reasoning_effort，已自动省略重试');
            continue;
          }
          if (useImages && /image|vision|multimodal|media|base64|content.*type/i.test(msg)) {
            useImages = false;
            if (log) log('  ! 该模型不接受图片，已改为纯文本重试');
            continue;
          }
        }
        throw Object.assign(new Error(msg), {
          status: resp.status,
          retryAfterMs: resp.status === 429 ? parseRetryAfter(resp.headers.get('retry-after')) : 0,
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

function buildSysPrompt(c) {
  const extra = String((c && c.promptAppend) || '').trim();
  return extra ? SYS_PROMPT_BASE + '\n补充要求：' + extra : SYS_PROMPT_BASE;
}

async function askModel(payload, c, queue, log) {
  const { type, title, options, images = [] } = payload;
  const labelList = options.map((o, i) => `${LABELS[i] || i + 1}. ${o}`).join('\n');
  const imgNote = images.length ? `\n【图片】题干/选项附带 ${images.length} 张图片，请结合图片内容作答。` : '';
  const userMsg =
    `【题型】${TYPE_CN[type] || type}\n【题目】${title}\n` + (options.length ? `【选项】\n${labelList}` : '') + imgNote;
  const messages = [
    { role: 'system', content: buildSysPrompt(c) },
    { role: 'user', content: userMsg },
  ];
  const callOpts = images.length ? { images } : {};
  const models = (c.models || []).slice();

  let lastErr = null;
  for (let mi = 0; mi < models.length; mi++) {
    const model = models[mi];
    for (let attempt = 0; attempt <= c.retriesPerModel; attempt++) {
      try {
        const rawText = await queue.enqueue(() => callOnce(model, messages, callOpts, c, log), c.minIntervalMs);
        const answerRaw = pickAnswer(rawText);
        if (answerRaw === null) {
          const cleaned = stripThink(rawText);
          const reason =
            !cleaned && /<think/i.test(rawText)
              ? '模型思考过程被截断，未输出答案（可调大 max_tokens）'
              : '无法从回答中解析答案: ' + cleaned.slice(0, 80);
          throw Object.assign(new Error(reason), { retryable: true });
        }
        const answer = normalizeAnswer(answerRaw, type, options);
        if (!String(answer).trim()) throw Object.assign(new Error('模型给出了空答案'), { retryable: true });
        return { answer, model };
      } catch (e) {
        lastErr = e;
        if (log) log(`  ! ${model} 失败(${attempt + 1}/${c.retriesPerModel + 1})：${e.message}`);
        if (e.status === 401) throw e; // Key 无效直接终止，不再白白尝试备用模型
        if (e.retryable === false) break;
        if (attempt < c.retriesPerModel) {
          const delay = e.status === 429 ? e.retryAfterMs || 1500 * (attempt + 1) : 600 * (attempt + 1);
          await sleep(delay);
        }
      }
    }
    if (mi < models.length - 1 && log) log('  → 切换到下一个模型');
  }
  throw lastErr || new Error('所有模型均不可用');
}

async function fetchModels(c) {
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

// 测试单个模型：给足 tokens 避免推理模型思考被截断；遇 429 重试
async function pingModel(model, c, queue, log, maxAttempts = 2) {
  let lastErr = null;
  let callMs = 0;
  const pingTokens = Math.min(Math.max(c.maxTokens || 256, 256), 512);
  for (let i = 1; i <= maxAttempts; i++) {
    try {
      const reply = await queue.enqueue(async () => {
        const s = Date.now();
        try {
          return await callOnce(
            model,
            PING_MESSAGES,
            { maxTokens: pingTokens, timeoutMs: Math.min(c.timeoutMs, 30000), reasoningEffort: '' },
            c,
            log
          );
        } finally {
          callMs = Date.now() - s;
        }
      }, c.minIntervalMs);
      const clean = stripThink(reply) || reply.trim();
      return { ok: true, reply: clean.slice(0, 40), latencyMs: callMs, attempts: i };
    } catch (e) {
      lastErr = e;
      if ((e.status === 429 || /429|rate.?limit|quota/i.test(e.message)) && i < maxAttempts) {
        await sleep(e.retryAfterMs || 1500);
        continue;
      }
      break;
    }
  }
  return { ok: false, error: lastErr ? lastErr.message : '未知错误', latencyMs: callMs };
}

async function testUpstream(c, queue, log) {
  const out = { models: [], modelsError: null, chat: null, chatError: null, latencyMs: null, attempts: 0, model: null };
  if (!c.baseUrl) {
    out.modelsError = '还没有填写接口地址';
    return out;
  }
  try {
    out.models = await fetchModels(c);
  } catch (e) {
    out.modelsError = e.message;
  }
  if (c.models.length) {
    out.model = c.models[0];
    const r = await pingModel(c.models[0], c, queue, log, 2);
    out.latencyMs = r.latencyMs;
    out.attempts = r.attempts || 0;
    if (r.ok) out.chat = r.reply;
    else out.chatError = r.error;
  }
  return out;
}

module.exports = {
  sleep,
  createQueue,
  callOnce,
  askModel,
  fetchModels,
  pingModel,
  testUpstream,
};
