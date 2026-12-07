(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const esc = (s) =>
    String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const HANDLER =
    'return (res)=> (res && res.code===0 && res.data && res.data.answer) ? [res.data.question, res.data.answer] : undefined';

  const DEFAULTS = {
    temperature: 0.2,
    minIntervalMs: 3000,
    retriesPerModel: 2,
    timeoutSec: 90,
    maxTokens: 2048,
    cacheSize: 600,
    authHeader: 'Authorization',
    authPrefix: 'Bearer ',
    chatPath: '/chat/completions',
    modelsPath: '/models',
    promptAppend: '',
  };

  const NUM_BOUNDS = {
    minIntervalMs: [0, 120000, '请求间隔'],
    retriesPerModel: [0, 10, '重试次数'],
    timeoutSec: [3, 600, '超时时间'],
    maxTokens: [16, 131072, '最大输出 tokens'],
    cacheSize: [0, 100000, '缓存条数'],
    port: [1, 65535, '端口'],
  };

  const PROVIDERS = [
    ['OpenAI', 'https://api.openai.com/v1'],
    ['DeepSeek', 'https://api.deepseek.com/v1'],
    ['Kimi', 'https://api.moonshot.cn/v1'],
    ['智谱', 'https://open.bigmodel.cn/api/paas/v4'],
    ['阿里云百炼', 'https://dashscope.aliyuncs.com/compatible-mode/v1'],
    ['硅基流动', 'https://api.siliconflow.cn/v1'],
    ['火山方舟', 'https://ark.cn-beijing.volces.com/api/v3'],
    ['OpenRouter', 'https://openrouter.ai/api/v1'],
    ['Ollama', 'http://127.0.0.1:11434/v1'],
  ];

  const SAMPLES = {
    single: {
      title: '下列关于计算机网络的说法正确的是（ ）',
      options: '网络协议是通信双方必须遵守的规则\n只要连接了网线就能上网\nTCP 是无连接协议\nUDP 提供可靠传输',
    },
    multiple: {
      title: '以下属于传输层协议的有（ ）',
      options: 'TCP\nHTTP\nUDP\nARP',
    },
    judgement: {
      title: 'TCP 是一种面向连接的、可靠的传输层协议。',
      options: '',
    },
    completion: {
      title: 'HTTPS 协议默认使用的端口号是____。',
      options: '',
    },
  };

  const NAME_KEY = 'ocs-bridge-answerer-name';

  // ---------------- 状态 ----------------
  let saved = null;
  let models = [];
  let reasoningEffort = '';
  let baseline = '';
  let detected = [];
  let mstat = {};
  const testingModels = new Set();

  let saveTimer = null;
  let saving = false;
  let saveQueued = false;
  let badgeResetTimer = null;

  let runtimePort = 8787;
  let bootId = null;
  let lastConfigVer = 0;
  let lastLogId = 0;
  let logRows = [];
  let logFilter = '';
  let stopping = false;
  let inPoll = false;
  let es = null;

  let qType = 'single';
  let qUserEdited = false;

  // ---------------- 工具 ----------------
  function toast(msg, kind) {
    const box = $('toasts');
    while (box.childElementCount >= 3) box.firstChild.remove();
    const el = document.createElement('div');
    el.className = 'toast' + (kind ? ' ' + kind : '');
    el.textContent = msg;
    box.appendChild(el);
    const life = kind === 'err' ? 3500 : 2200;
    setTimeout(() => {
      el.style.transition = 'opacity .25s';
      el.style.opacity = '0';
    }, life);
    setTimeout(() => el.remove(), life + 300);
  }

  async function api(path, body) {
    const opt =
      body === undefined
        ? { cache: 'no-store' }
        : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
    const r = await fetch(path, opt);
    try {
      return await r.json();
    } catch (_) {
      throw new Error('服务返回异常（HTTP ' + r.status + '）');
    }
  }

  function busy(btn, on, text) {
    if (on) {
      btn.dataset.label = btn.innerHTML;
      btn.disabled = true;
      btn.innerHTML = '<span class="spin"></span>' + esc(text || '');
    } else {
      btn.disabled = false;
      if (btn.dataset.label) btn.innerHTML = btn.dataset.label;
    }
  }

  function kv(k, v) {
    return '<div class="kv"><span class="k">' + esc(k) + '</span><span class="v">' + v + '</span></div>';
  }

  function isLocalUrl(u) {
    try {
      const h = new URL(u).hostname.toLowerCase();
      return h === '127.0.0.1' || h === 'localhost' || h === '[::1]' || h === '::1';
    } catch (_) {
      return false;
    }
  }

  function joinUrlPath(base, p) {
    const b = base.replace(/\/+$/, '');
    const s = p || '/chat/completions';
    return b + (s.startsWith('/') ? s : '/' + s);
  }

  function readNum(id) {
    const raw = $(id).value.trim();
    if (raw === '') return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }

  function validateForm() {
    const url = $('baseUrl').value.trim();
    if (url && !/^https?:\/\/[^\s/]+/i.test(url)) {
      return { id: 'baseUrl', msg: '接口地址必须以 http:// 或 https:// 开头' };
    }
    if (/\/chat\/completions\/?$/i.test(url)) {
      return { id: 'baseUrl', msg: '接口地址不要带 /chat/completions，填到 /v1 即可' };
    }
    for (const [id, [lo, hi, label]] of Object.entries(NUM_BOUNDS)) {
      const n = readNum(id);
      if (n === null || n < lo || n > hi) {
        return { id, msg: `${label} 必须是 ${lo}–${hi} 之间的数字` };
      }
    }
    return null;
  }

  // ---------------- 表单 <-> 配置 ----------------
  function payload() {
    const timeoutSec = readNum('timeoutSec');
    return {
      baseUrl: $('baseUrl').value.trim(),
      apiKey: $('apiKey').value.trim(),
      models: models.slice(),
      reasoningEffort,
      temperature: Number($('temperature').value),
      maxTokens: readNum('maxTokens'),
      minIntervalMs: readNum('minIntervalMs'),
      retriesPerModel: readNum('retriesPerModel'),
      timeoutMs: timeoutSec === null ? null : Math.round(timeoutSec * 1000),
      cacheSize: readNum('cacheSize'),
      port: readNum('port'),
      vision: $('vision').checked,
      authHeader: $('authHeader').value.trim(),
      authPrefix: $('authPrefix').value,
      chatPath: $('chatPath').value.trim(),
      modelsPath: $('modelsPath').value.trim(),
      promptAppend: $('promptAppend').value.trim(),
    };
  }

  function isDirty() {
    return !!saved && JSON.stringify(payload()) !== baseline;
  }

  function setSaveBadge(kind, text, revertMs) {
    if (badgeResetTimer) {
      clearTimeout(badgeResetTimer);
      badgeResetTimer = null;
    }
    const el = $('saveBadge');
    el.className = 'save-badge' + (kind ? ' ' + kind : '');
    el.textContent = text;
    if (revertMs) {
      badgeResetTimer = setTimeout(() => {
        if (!saving && !isDirty()) setSaveBadge('', '已同步');
      }, revertMs);
    }
  }

  function syncReasoningEffort() {
    $$('#reasoningEffort button').forEach((b) => b.classList.toggle('on', b.dataset.v === reasoningEffort));
  }

  function fillForm(c) {
    saved = c;
    runtimePort = c.runtimePort || c.port;
    lastConfigVer = c.configVersion || lastConfigVer;
    $('ver').textContent = 'v' + c.version;
    $('addr').textContent = '127.0.0.1:' + runtimePort;
    $('baseUrl').value = c.baseUrl || '';
    $('apiKey').value = '';
    $('apiKey').placeholder = c.apiKeySet ? '已保存，留空则不修改' : c.localNoKey ? '本地服务可留空' : 'sk-...';
    $('temperature').value = c.temperature;
    $('maxTokens').value = c.maxTokens;
    $('minIntervalMs').value = c.minIntervalMs;
    $('retriesPerModel').value = c.retriesPerModel;
    $('timeoutSec').value = Math.round(c.timeoutMs / 1000);
    $('cacheSize').value = c.cacheSize;
    $('port').value = c.port;
    $('vision').checked = c.vision !== false;
    $('authHeader').value = c.authHeader || '';
    $('authPrefix').value = c.authPrefix == null ? 'Bearer ' : c.authPrefix;
    $('chatPath').value = c.chatPath || '';
    $('modelsPath').value = c.modelsPath || '';
    $('promptAppend').value = c.promptAppend || '';
    $('autoStop').checked = c.autoStopOnClose !== false;
    $('cfgPath').innerHTML = '配置文件：<code>' + esc(c.configPath) + '</code>';
    models = (c.models || []).slice();
    reasoningEffort = c.reasoningEffort || '';
    baseline = JSON.stringify(payload());

    syncProviders();
    syncReasoningEffort();
    renderModels();
    syncHints();
    syncJson();
    setSaveBadge('', '已同步');
  }

  function clearEndpointCache() {
    mstat = {};
    detected = [];
    $('picker').hidden = true;
    $('testResult').innerHTML = '';
    renderModels();
  }

  function syncHints() {
    if (!saved) return;
    const dirty = isDirty();
    const url = $('baseUrl').value.trim();
    const badUrl = !!url && (!/^https?:\/\/[^\s/]+/i.test(url) || /\/chat\/completions\/?$/i.test(url));
    const local = !!url && !badUrl && isLocalUrl(url);

    $('baseUrl').classList.toggle('invalid', badUrl);
    const h = $('baseUrlHelp');
    h.className = badUrl ? 'help err' : 'help';
    const envBase = (saved.overridden || []).includes('baseUrl') && url === saved.baseUrl;
    if (badUrl) {
      h.textContent = /\/chat\/completions\/?$/i.test(url)
        ? '不要包含 /chat/completions，填到 /v1 即可'
        : '地址需要以 http:// 或 https:// 开头';
    } else if (!url) {
      h.textContent = '选择上方服务商，或填写服务商 / 中转站提供的地址';
    } else {
      h.innerHTML =
        '请求地址：<code>' +
        esc(joinUrlPath(url, $('chatPath').value.trim())) +
        '</code>' +
        (envBase ? ' · 来自环境变量 <code>OCS_AI_BASE</code>' : '');
    }

    const kh = $('keyHelp');
    const typed = $('apiKey').value.trim();
    const envKey = (saved.overridden || []).includes('apiKey');
    if (typed) kh.textContent = '移出焦点或按回车自动保存新 Key';
    else if (envKey) kh.innerHTML = '使用环境变量 <code>OCS_AI_KEY</code>：' + esc(saved.apiKeyMasked);
    else if (saved.apiKeySet) kh.innerHTML = '已保存：<code>' + esc(saved.apiKeyMasked) + '</code>';
    else if (local) kh.textContent = '本地服务通常无需 Key，可直接留空';
    else kh.textContent = '';

    // 数值字段实时校验标红
    for (const [id, [lo, hi]] of Object.entries(NUM_BOUNDS)) {
      const n = readNum(id);
      $(id).classList.toggle('invalid', n === null || n < lo || n > hi);
    }

    // 三步完成标记
    const s1 = !!url && !badUrl && (local || !!typed || saved.apiKeySet);
    const s2 = models.length > 0;
    const s3 = saved.configured && !dirty;
    [
      ['step1', s1, '1'],
      ['step2', s2, '2'],
      ['step3', s3, '3'],
    ].forEach(([id, done, n]) => {
      $(id).classList.toggle('done', done);
      $(id).textContent = done ? '✓' : n;
    });

    // 端口提示
    const p = readNum('port');
    const validPort = p !== null && p >= 1 && p <= 65535;
    const portDiff = validPort && p !== runtimePort;
    const savedPortDiff = saved.port !== runtimePort && p === saved.port;
    $('portHelp').textContent = !validPort ? '范围 1–65535' : portDiff ? (savedPortDiff ? '重启服务后生效' : '保存并重启后生效') : '修改后需重启';
    $('portHelp').className = !validPort || portDiff ? 'help err' : 'help';
    $('portNotice').hidden = !portDiff;
    if (portDiff) {
      $('portNotice').textContent = savedPortDiff
        ? `已保存新端口 ${p}，当前服务仍运行在 ${runtimePort}。请重启服务，并在 OCS 中更新题库配置。`
        : `端口将改为 ${p}（当前运行在 ${runtimePort}）。保存并重启服务后，OCS 才能连接新端口。`;
    }

    $('temperatureVal').textContent = Number($('temperature').value).toFixed(2);

    const qHint = $('qModeHint');
    qHint.textContent = dirty ? '将使用最新修改（不写缓存）' : '使用当前配置';
    qHint.className = dirty ? 'hint accent grow' : 'hint grow';
  }

  // ---------------- 服务商（只创建一次 DOM） ----------------
  $('providers').innerHTML = PROVIDERS.map(
    ([n, u]) => `<button type="button" class="prov" data-url="${esc(u)}" title="${esc(u)}">${esc(n)}</button>`
  ).join('');

  function syncProviders() {
    const cur = $('baseUrl').value.trim().replace(/\/+$/, '');
    $$('#providers .prov').forEach((b) => b.classList.toggle('on', b.dataset.url === cur));
  }

  $('providers').addEventListener('click', (e) => {
    const b = e.target.closest('.prov');
    if (!b) return;
    if ($('baseUrl').value.trim().replace(/\/+$/, '') !== b.dataset.url) {
      $('baseUrl').value = b.dataset.url;
      clearEndpointCache();
    }
    syncProviders();
    syncHints();
    scheduleAutoSave(250);
    if (!isLocalUrl(b.dataset.url) && !$('apiKey').value && !(saved && saved.apiKeySet)) {
      $('apiKey').focus();
    }
  });

  // ---------------- 模型列表 ----------------
  function renderModels() {
    const box = $('models');
    if (!models.length) {
      box.innerHTML = '<div class="empty">尚未添加模型。点击「获取模型列表」，或在下方手动添加。</div>';
    } else {
      box.innerHTML = models
        .map((m, i) => {
          const st = mstat[m] || {};
          const testing = testingModels.has(m);
          return (
            '<div class="model" data-i="' +
            i +
            '">' +
            '<span class="idx">' +
            (i + 1) +
            '</span>' +
            '<span class="name" title="' +
            esc(m) +
            '">' +
            esc(m) +
            '</span>' +
            (i === 0 ? '<span class="tag">首选</span>' : '') +
            '<span class="mstat ' +
            (st.cls || '') +
            '" title="' +
            esc(st.title || '') +
            '">' +
            esc(st.text || '') +
            '</span>' +
            '<span class="ops">' +
            '<button type="button" class="btn xs ghost" data-act="test"' +
            (testing ? ' disabled><span class="spin"></span>' : '>测试') +
            '</button>' +
            '<button type="button" class="icon" data-act="up" title="上移"' +
            (i === 0 ? ' disabled' : '') +
            '>↑</button>' +
            '<button type="button" class="icon" data-act="down" title="下移"' +
            (i === models.length - 1 ? ' disabled' : '') +
            '>↓</button>' +
            '<button type="button" class="icon del" data-act="del" title="移除">✕</button>' +
            '</span></div>'
          );
        })
        .join('');
    }
    renderPicker();
  }

  $('models').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-act]');
    if (!b || b.disabled) return;
    const i = Number(b.closest('.model').dataset.i);
    const act = b.dataset.act;
    if (act === 'test') return testModel(models[i]);
    if (act === 'up' && i > 0) [models[i - 1], models[i]] = [models[i], models[i - 1]];
    if (act === 'down' && i < models.length - 1) [models[i + 1], models[i]] = [models[i], models[i + 1]];
    if (act === 'del') models.splice(i, 1);
    renderModels();
    syncHints();
    scheduleAutoSave(250);
  });

  function addModel(name) {
    name = String(name || '').trim();
    if (!name) return false;
    if (models.includes(name)) {
      toast('该模型已在列表中');
      return false;
    }
    models.push(name);
    renderModels();
    syncHints();
    scheduleAutoSave(250);
    return true;
  }

  $('reasoningEffort').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    reasoningEffort = b.dataset.v;
    syncReasoningEffort();
    syncHints();
    scheduleAutoSave(150);
  });

  $('addModel').addEventListener('click', () => {
    if (addModel($('newModel').value)) $('newModel').value = '';
  });
  $('newModel').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (addModel($('newModel').value)) $('newModel').value = '';
    }
  });

  async function testModel(name) {
    if (testingModels.has(name)) return;
    const err = validateForm();
    if (err && err.id === 'baseUrl') {
      $(err.id).focus();
      toast(err.msg, 'err');
      return;
    }
    testingModels.add(name);
    renderModels();
    try {
      const d = await api('/api/test-model', Object.assign(payload(), { model: name }));
      if (!d.ok) throw new Error(d.error || '失败');
      mstat[name] = { cls: 'ok', text: '✓ ' + d.latencyMs + 'ms', title: '回复：' + (d.reply || '') };
    } catch (e) {
      mstat[name] = { cls: 'err', text: '✕ ' + e.message, title: e.message };
      toast(name + '：' + e.message, 'err');
    } finally {
      testingModels.delete(name);
      renderModels();
    }
  }

  async function detectModels() {
    const btn = $('detectBtn');
    const url = $('baseUrl').value.trim();
    if (!url) {
      toast('请先填写接口地址', 'err');
      $('baseUrl').focus();
      return;
    }
    busy(btn, true, '获取中');
    try {
      const d = await api('/api/models', payload());
      if (!d.ok) throw new Error(d.error || '获取失败');
      detected = d.models || [];
      $('picker').hidden = false;
      $('pickerFilter').value = '';
      $('pickerFilter').hidden = detected.length <= 8;
      renderPicker();
      if (!detected.length) toast('接口未返回模型，请手动添加');
    } catch (e) {
      toast('获取模型列表失败：' + e.message, 'err');
    } finally {
      busy(btn, false);
    }
  }

  function renderPicker() {
    if ($('picker').hidden) return;
    const q = $('pickerFilter').value.trim().toLowerCase();
    const list = detected.filter((m) => !q || m.toLowerCase().includes(q));
    $('pickerTitle').textContent = '共 ' + detected.length + ' 个，点击添加或移除';
    $('pickerList').innerHTML = list.length
      ? list
          .map((m) => '<button type="button" class="pick' + (models.includes(m) ? ' on' : '') + '" data-m="' + esc(m) + '">' + esc(m) + '</button>')
          .join('')
      : '<div class="empty" style="width:100%">' + (detected.length ? '没有匹配的模型' : '接口未返回任何模型') + '</div>';
  }

  $('pickerList').addEventListener('click', (e) => {
    const b = e.target.closest('.pick');
    if (!b) return;
    const i = models.indexOf(b.dataset.m);
    if (i > -1) models.splice(i, 1);
    else models.push(b.dataset.m);
    renderModels();
    syncHints();
    scheduleAutoSave(250);
  });
  $('pickerFilter').addEventListener('input', renderPicker);
  $('pickerClose').addEventListener('click', () => {
    $('picker').hidden = true;
  });
  $('detectBtn').addEventListener('click', detectModels);

  // ---------------- 题库配置 ----------------
  function buildAnswerer() {
    const p = readNum('port');
    const port = p !== null && p >= 1 && p <= 65535 ? p : runtimePort;
    return [
      {
        name: $('answererName').value.trim() || 'AI 题库',
        homepage: 'http://127.0.0.1:' + port + '/',
        url: 'http://127.0.0.1:' + port + '/query',
        method: 'post',
        type: 'GM_xmlhttpRequest',
        contentType: 'json',
        headers: { 'Content-Type': 'application/json' },
        data: {
          v: '2',
          title: '${title}',
          type: '${type}',
          options: '${options}',
          images: { handler: 'return (env) => env.images || []' },
          suggestion_title: '${suggestion_title}',
          suggestion_options: '${suggestion_options}',
        },
        handler: HANDLER,
      },
    ];
  }
  function jsonText() {
    return JSON.stringify(buildAnswerer(), null, 2);
  }
  function syncJson() {
    $('jsonOut').textContent = jsonText();
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (_) {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      let ok = false;
      try {
        ok = document.execCommand('copy');
      } catch (_) {}
      ta.remove();
      return ok;
    }
  }

  function download(name, text, type) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  $('copyBtn').addEventListener('click', async () => {
    if (await copyText(jsonText())) {
      if (saved && !saved.configured) toast('已复制。注意：接口、Key 或模型尚未配置完整');
      else toast('已复制，粘贴到 OCS 的题库配置中', 'ok');
    } else {
      toast('复制失败，请展开「查看配置内容」手动复制', 'err');
      $('jsonDetails').open = true;
    }
  });
  $('downloadBtn').addEventListener('click', () => download('ocs-answerer.json', jsonText(), 'application/json'));
  try {
    const n = localStorage.getItem(NAME_KEY);
    if (n) $('answererName').value = n;
  } catch (_) {}
  $('answererName').addEventListener('input', () => {
    syncJson();
    try {
      localStorage.setItem(NAME_KEY, $('answererName').value);
    } catch (_) {}
  });

  // ---------------- 读取 / 自动保存 ----------------
  async function loadConfig() {
    try {
      const d = await api('/api/config');
      if (!d.ok) throw new Error(d.error || '读取失败');
      fillForm(d.config);
      return true;
    } catch (_) {
      setConn('err', '无法连接服务');
      setTimeout(loadConfig, 2000);
      return false;
    }
  }

  function scheduleAutoSave(delay = 600) {
    if (!saved) return;
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    if (!isDirty()) {
      if (!saving) setSaveBadge('', '已同步');
      return;
    }
    const err = validateForm();
    if (err) {
      setSaveBadge('warn', '输入待修正');
      return;
    }
    if (!saving) setSaveBadge('saving', '待保存…');
    saveTimer = setTimeout(() => {
      saveTimer = null;
      saveConfig({ silent: true });
    }, delay);
  }

  function applySavedMeta(c, sent) {
    saved = c;
    runtimePort = c.runtimePort || c.port;
    lastConfigVer = c.configVersion || lastConfigVer;
    $('addr').textContent = '127.0.0.1:' + runtimePort;
    $('apiKey').placeholder = c.apiKeySet ? '已保存，留空则不修改' : c.localNoKey ? '本地服务可留空' : 'sk-...';

    // 仅在 Key 已发送且当前不在编辑 Key 时清空输入框，避免打断用户输入
    if (sent.apiKey && $('apiKey').value.trim() === sent.apiKey && document.activeElement !== $('apiKey')) {
      $('apiKey').value = '';
    }
    baseline = JSON.stringify(Object.assign({}, sent, { apiKey: $('apiKey').value.trim() === sent.apiKey ? sent.apiKey : '' }));
    syncHints();
  }

  async function saveConfig(opts = {}) {
    const silent = !!opts.silent;
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    if (!isDirty()) {
      if (!silent) toast('当前已是最新配置');
      return;
    }
    const err = validateForm();
    if (err) {
      setSaveBadge('warn', '输入待修正');
      if (!silent) {
        if (err.id !== 'baseUrl') $('advCard').open = true;
        $(err.id).focus();
        toast(err.msg, 'err');
      }
      return;
    }
    if (saving) {
      saveQueued = true;
      return;
    }
    saving = true;
    setSaveBadge('saving', '保存中…');
    const sent = payload();
    try {
      const d = await api('/api/config', sent);
      if (!d.ok) throw new Error(d.error || '保存失败');
      applySavedMeta(d.config, sent);
      setSaveBadge('ok', '已自动保存', 2200);
      if (d.portChanged) toast('端口已保存，重启服务后生效');
      else if (!silent) toast('已保存', 'ok');
      pollStatus();
    } catch (e) {
      setSaveBadge('err', '保存失败');
      toast('保存失败：' + e.message, 'err');
    } finally {
      saving = false;
      if (saveQueued || isDirty()) {
        saveQueued = false;
        scheduleAutoSave(300);
      }
    }
  }

  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      saveConfig({ silent: false });
    }
  });
  window.addEventListener('beforeunload', (e) => {
    if (isDirty() && !stopping) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  // 按字段精准更新 + 自动保存
  $$('[data-cfg]').forEach((el) => {
    const isKey = el.id === 'apiKey';
    const isInstant = el.type === 'checkbox' || el.type === 'range';
    el.addEventListener(el.type === 'checkbox' ? 'change' : 'input', () => {
      if (el.id === 'baseUrl') {
        syncProviders();
        clearEndpointCache();
      } else if (isKey) {
        mstat = {};
        renderModels();
      } else if (el.id === 'port') {
        syncJson();
      }
      syncHints();
      // API Key 不在打字中途自动清空，改在失焦 / 回车 / 粘贴时保存
      if (!isKey) scheduleAutoSave(isInstant ? 250 : 650);
    });
    if (el.type !== 'checkbox' && el.type !== 'range') {
      el.addEventListener('blur', () => {
        if (el.id === 'baseUrl') {
          const v = $('baseUrl').value.trim();
          const fixed = v.replace(/\/chat\/completions\/?$/i, '').replace(/\/+$/, '');
          if (fixed !== v) {
            $('baseUrl').value = fixed;
            syncProviders();
            syncHints();
            if (/chat\/completions/i.test(v)) toast('已去掉末尾的 /chat/completions');
          }
        }
        if (isDirty()) saveConfig({ silent: true });
      });
    }
  });

  $('apiKey').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      $('apiKey').blur();
    }
  });
  $('apiKey').addEventListener('paste', () => {
    setTimeout(() => {
      if ($('apiKey').value.trim()) saveConfig({ silent: true });
    }, 150);
  });

  $('toggleKey').addEventListener('click', () => {
    const inp = $('apiKey');
    const show = inp.type === 'password';
    inp.type = show ? 'text' : 'password';
    $('toggleKey').textContent = show ? '隐藏' : '显示';
  });

  $('resetParams').addEventListener('click', () => {
    Object.entries(DEFAULTS).forEach(([k, v]) => {
      $(k).value = v;
    });
    $('vision').checked = true;
    reasoningEffort = '';
    syncReasoningEffort();
    syncHints();
    scheduleAutoSave(150);
    toast('已恢复默认值', 'ok');
  });

  // ---------------- 测试 ----------------
  async function testUpstream() {
    const err = validateForm();
    if (err && err.id === 'baseUrl') {
      $(err.id).focus();
      toast(err.msg, 'err');
      return;
    }
    const btn = $('testBtn');
    const box = $('testResult');
    busy(btn, true, '检查中');
    box.innerHTML = '<span class="hint">正在请求上游接口，遇到限流时可能需要十几秒…</span>';
    try {
      const d = await api('/api/test', payload());
      if (!d.ok) throw new Error(d.error || '检查失败');
      let html = '';
      html += d.modelsError
        ? kv('模型列表', '<span class="badge warn">获取失败</span> ' + esc(d.modelsError))
        : kv('模型列表', '<span class="badge ok">' + d.models.length + ' 个</span>');
      if (!d.model) {
        html += kv('对话调用', '<span class="badge warn">跳过</span> 尚未选择模型');
      } else if (d.chatError) {
        html += kv('对话调用', '<span class="badge err">失败</span> ' + esc(d.model) + '：' + esc(d.chatError));
        if (/429|quota|limit/i.test(d.chatError)) {
          html += '<div class="notice warn">上游限流：调大请求间隔或稍后再试，答题时会自动重试并切换模型。</div>';
        }
        if (/401|403/.test(d.chatError)) html += '<div class="notice err">Key 无效或无权限，请检查 API Key。</div>';
        if (/404/.test(d.chatError)) html += '<div class="notice err">地址或模型名称有误，请确认接口地址以 /v1 结尾。</div>';
      } else {
        html += kv(
          '对话调用',
          '<span class="badge ok">正常</span> ' +
            esc(d.model) +
            ' · ' +
            d.latencyMs +
            ' ms' +
            (d.attempts > 1 ? '（重试 ' + (d.attempts - 1) + ' 次）' : '')
        );
      }
      if (!d.modelsError && d.models.length && models.length) {
        const miss = models.filter((m) => !d.models.includes(m));
        if (miss.length) html += '<div class="notice warn">以下模型不在接口返回的列表中：' + esc(miss.join('、')) + '</div>';
      }
      if (isDirty()) html += '<div class="notice info">本次检查使用了未保存的修改。</div>';
      box.innerHTML = html;
    } catch (e) {
      box.innerHTML = '<div class="notice err" style="margin:0">' + esc(e.message) + '</div>';
    } finally {
      busy(btn, false);
    }
  }
  $('testBtn').addEventListener('click', testUpstream);

  $('qTitle').addEventListener('input', () => {
    qUserEdited = true;
  });
  $('qOptions').addEventListener('input', () => {
    qUserEdited = true;
  });

  $('qType').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    qType = b.dataset.v;
    $$('#qType button').forEach((x) => x.classList.toggle('on', x === b));
    $('qOptionsField').hidden = qType === 'completion' || qType === 'judgement';
    if (!qUserEdited && SAMPLES[qType]) {
      $('qTitle').value = SAMPLES[qType].title;
      $('qOptions').value = SAMPLES[qType].options;
    }
  });

  async function testQuestion() {
    const title = $('qTitle').value.trim();
    if (!title) {
      toast('请输入题目');
      $('qTitle').focus();
      return;
    }
    const options = $('qOptionsField').hidden
      ? []
      : $('qOptions')
          .value.split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
    const img = $('qImage').value.trim();
    const useDraft = isDirty();
    if (useDraft) {
      const err = validateForm();
      if (err && err.id === 'baseUrl') {
        $(err.id).focus();
        toast(err.msg, 'err');
        return;
      }
    }

    const btn = $('qBtn');
    const box = $('qResult');
    busy(btn, true, '思考中');
    box.innerHTML = '';
    const t0 = performance.now();
    try {
      const question = { title, type: qType, options, images: img ? [img] : [] };
      const d = useDraft ? await api('/api/test-query', { config: payload(), question }) : await api('/query', question);
      const ms = Math.round(performance.now() - t0);
      if (!d || d.code !== 0) throw new Error((d && (d.message || d.error)) || '返回异常');

      let ans = '<span class="answer-big">' + esc(d.data.answer) + '</span>';
      if (options.length && /^[A-Z](#[A-Z])*$/.test(d.data.answer)) {
        ans +=
          '<div class="hint">' +
          d.data.answer
            .split('#')
            .map((l) => esc(l + '. ' + (options[l.charCodeAt(0) - 65] || '?')))
            .join('<br />') +
          '</div>';
      }
      box.innerHTML =
        kv('答案', ans) +
        kv('模型', esc(d.data.model || '-')) +
        kv('耗时', ms + ' ms' + (d.data.cached ? '（缓存）' : '')) +
        (useDraft ? '<div class="notice info">本次试答使用了未保存的修改（未写入缓存）。</div>' : '');
      pollStatus();
    } catch (e) {
      box.innerHTML = '<div class="notice err" style="margin:0">' + esc(e.message) + '</div>';
    } finally {
      busy(btn, false);
    }
  }
  $('qBtn').addEventListener('click', testQuestion);
  [$('qTitle'), $('qOptions'), $('qImage')].forEach((el) =>
    el.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        testQuestion();
      }
    })
  );

  // ---------------- 状态、日志与生命周期 ----------------
  function setConn(kind, text) {
    $('dot').className = 'dot ' + kind;
    $('stateText').textContent = text;
  }

  function fmtUptime(s) {
    if (s < 60) return s + 's';
    if (s < 3600) return Math.floor(s / 60) + 'm';
    return Math.floor(s / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm';
  }

  function connectEvents() {
    if (stopping || (es && es.readyState !== 2)) return;
    es = new EventSource('/api/events');
  }
  function disconnectEvents() {
    if (es) {
      es.close();
      es = null;
    }
  }

  async function pollStatus() {
    if (inPoll) return;
    inPoll = true;
    try {
      const d = await api('/api/status');
      if (!d.ok) return;
      $('stopped').hidden = true;
      stopping = false;
      connectEvents();

      if (bootId && d.bootId !== bootId) {
        lastLogId = 0;
        logRows = [];
        renderLogs(false);
        if (!isDirty()) loadConfig();
        toast('服务已重新启动');
      } else if (!saved || (d.configVersion && d.configVersion !== lastConfigVer && !isDirty())) {
        loadConfig();
      }
      bootId = d.bootId;

      $('sMiss').textContent = d.misses;
      $('sHit').textContent = d.hits;
      $('sFail').textContent = d.fails;
      $('sFail').classList.toggle('err', d.fails > 0);
      $('sPending').textContent = d.pending;
      $('sUp').textContent = fmtUptime(d.uptime);
      $('cacheInfo').textContent = '缓存 ' + d.cache + ' 条';
      if (d.configured) setConn('ok', d.pending ? '答题中 · 排队 ' + d.pending : '运行中');
      else setConn('warn', '待配置');
      addLogs(d.logs || []);
    } catch (_) {
      setConn('err', '服务未运行');
      if (stopping) $('stopped').hidden = false;
    } finally {
      inPoll = false;
    }
  }

  function addLogs(logs) {
    const fresh = logs.filter((l) => l.id > lastLogId);
    if (!fresh.length) return;
    lastLogId = fresh[fresh.length - 1].id;
    logRows = logRows.concat(fresh).slice(-300);
    renderLogs(true);
  }

  function matchesFilter(l) {
    if (!logFilter) return true;
    if (logFilter === 'ok') return l.lv === 'ok' || l.lv === 'cache';
    if (logFilter === 'err') return l.lv === 'err' || l.lv === 'warn';
    return l.lv === logFilter;
  }

  function renderLogs(keepScroll) {
    const box = $('logs');
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    const rows = logRows.filter(matchesFilter);
    box.innerHTML = rows.length
      ? rows
          .map((l) => {
            const cls = ['log', l.lv || '', l.sub ? 'sub' : ''].filter(Boolean).join(' ');
            return '<div class="' + cls + '"><span class="t">' + esc(l.t) + '</span><span class="m">' + esc(l.text) + '</span></div>';
          })
          .join('')
      : '<div class="empty">' + (logRows.length ? '没有符合条件的日志' : '等待日志…') + '</div>';
    if (atBottom || !keepScroll) box.scrollTop = box.scrollHeight;
  }

  $('logClear').addEventListener('click', () => {
    logRows = [];
    renderLogs(false);
  });

  $('logFilter').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    logFilter = b.dataset.v;
    $$('#logFilter button').forEach((x) => x.classList.toggle('on', x === b));
    renderLogs(false);
  });

  $('logExport').addEventListener('click', () => {
    if (!logRows.length) {
      toast('暂无日志');
      return;
    }
    const head = '# OCS AI Bridge 日志 ' + new Date().toLocaleString('zh-CN') + '\n';
    download('ocs-ai-bridge.log', head + logRows.map((l) => '[' + l.t + '] ' + l.text).join('\n'), 'text/plain;charset=utf-8');
  });

  $('clearCache').addEventListener('click', async () => {
    try {
      const d = await api('/api/cache/clear', {});
      if (!d.ok) throw new Error(d.error);
      toast('已清空 ' + d.cleared + ' 条缓存', 'ok');
      pollStatus();
    } catch (e) {
      toast('清空失败：' + e.message, 'err');
    }
  });

  $('stopBtn').addEventListener('click', async () => {
    if (!confirm('停止后 OCS 将无法获取答案，确定停止服务？')) return;
    stopping = true;
    disconnectEvents();
    try {
      await api('/api/shutdown', {});
    } catch (_) {}
    setTimeout(pollStatus, 500);
  });

  $('reconnectBtn').addEventListener('click', () => {
    stopping = false;
    pollStatus();
  });

  $('autoStop').addEventListener('change', async () => {
    const el = $('autoStop');
    const val = el.checked;
    el.disabled = true;
    try {
      const d = await api('/api/config', { autoStopOnClose: val });
      if (!d.ok) throw new Error(d.error || '设置失败');
      if (saved) {
        saved.autoStopOnClose = d.config.autoStopOnClose;
        lastConfigVer = d.config.configVersion || lastConfigVer;
      }
      toast(val ? '已开启：关闭所有控制台页面后将自动停止服务' : '已改为后台常驻：关闭网页后服务将继续运行', 'ok');
      pollStatus();
    } catch (e) {
      el.checked = !val;
      toast(e.message, 'err');
    } finally {
      el.disabled = false;
    }
  });

  window.addEventListener('pagehide', disconnectEvents);
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) connectEvents();
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) pollStatus();
  });

  // ---------------- 启动 ----------------
  connectEvents();
  loadConfig();
  pollStatus();
  setInterval(() => {
    if (!document.hidden) pollStatus();
  }, 2500);
})();
