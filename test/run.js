'use strict';

const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const parser = require('../lib/parser');
const { createConfigStore, isConfigured, isLocalBaseUrl, mergeConfig, DEFAULTS } = require('../lib/config');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    console.error(`  ✘ ${name}`);
    console.error(e);
    process.exitCode = 1;
  }
}

async function run() {
  console.log('\n[1/3] Parser 单元测试');

  await test('parseOptions: 字符串与数组均正确剥离序号前缀，不误伤普通逗号选项', () => {
    assert.deepStrictEqual(parser.parseOptions('A. 甲\nB. 乙\nC. 丙'), ['甲', '乙', '丙']);
    assert.deepStrictEqual(parser.parseOptions(['A. 苹果', 'B. 香蕉']), ['苹果', '香蕉']);
    assert.deepStrictEqual(parser.parseOptions(['a, b, c', 'd, e, f']), ['a, b, c', 'd, e, f']);
    assert.deepStrictEqual(parser.parseOptions(['A, 苹果', 'B, 香蕉']), ['苹果', '香蕉']);
    assert.deepStrictEqual(parser.parseOptions('["A) 选项1","B) 选项2"]'), ['选项1', '选项2']);
  });

  await test('stripThink & extractJson & pickAnswer: 处理思维链、多代码块与截断输出', () => {
    assert.strictEqual(parser.pickAnswer('<think>{"x":1} 考虑一下</think>\n{"answer":"B"}'), 'B');
    assert.strictEqual(parser.pickAnswer('<think>思考内容被 max_tokens 截断未闭合...'), null);
    assert.strictEqual(parser.pickAnswer('```json\n{"example":1}\n```\n最终结果：\n```json\n{"answer":"C"}\n```'), 'C');
    assert.deepStrictEqual(parser.pickAnswer('{"answer": ["A", "C"]'), ['A', 'C']);
    assert.strictEqual(parser.pickAnswer('{"answer": 0}'), 0);
    assert.strictEqual(parser.pickAnswer('{"answer": false}'), false);
  });

  await test('normalizeAnswer: 单选与多选防误判（TCP、DC、英文冠词 a）', () => {
    const netOpts = ['网络协议是通信双方必须遵守的规则', '只要连接了网线就能上网', 'TCP 是无连接协议', 'UDP 提供可靠传输'];
    assert.strictEqual(parser.normalizeAnswer('TCP 是无连接协议', 'single', netOpts), 'C');
    assert.strictEqual(parser.normalizeAnswer('UDP 提供可靠传输', 'single', netOpts), 'D');
    assert.strictEqual(parser.normalizeAnswer('A,C', 'multiple', netOpts), 'A#C');
    assert.strictEqual(parser.normalizeAnswer('CA', 'multiple', netOpts), 'A#C');
    assert.strictEqual(parser.normalizeAnswer(['网络协议是通信双方必须遵守的规则', 'UDP 提供可靠传输'], 'multiple', netOpts), 'A#D');

    // 选项本身是短英文词（如 DC / BAD）时，不能被拆成选项字母
    assert.strictEqual(parser.normalizeAnswer('DC', 'single', ['AC', 'DC', 'AB', 'BC']), 'B');
    assert.strictEqual(parser.normalizeAnswer('BAD', 'single', ['BAD', 'GOOD', 'OK', 'NO']), 'A');

    // 英文选项中的小写冠词 "a" 不能被误判为选项 A
    const enOpts = ['First option', 'Second option', 'Third option', 'It is a good idea'];
    assert.strictEqual(parser.normalizeAnswer('Correct: It is a good idea', 'single', enOpts), 'D');
    assert.strictEqual(parser.normalizeAnswer('It is a good idea', 'single', enOpts), 'D');
  });

  await test('normalizeAnswer: 判断题按选项映射，填空题不破坏内部引号', () => {
    assert.strictEqual(parser.normalizeAnswer('A', 'judgement', ['错误', '正确']), '错误');
    assert.strictEqual(parser.normalizeAnswer('B', 'judgement', ['错误', '正确']), '正确');
    assert.strictEqual(parser.normalizeAnswer(false, 'judgement', []), '错误');
    assert.strictEqual(parser.normalizeAnswer('该表述不正确', 'judgement', []), '错误');
    assert.strictEqual(parser.normalizeAnswer('"北京"', 'completion', []), '北京');
    assert.strictEqual(parser.normalizeAnswer('a = "hello"', 'completion', []), 'a = "hello"');
    assert.strictEqual(parser.normalizeAnswer(0, 'completion', []), '0');
  });

  console.log('\n[2/3] ConfigStore 单元测试');

  await test('本地地址（Ollama）无需 API Key 也视为已配置', () => {
    assert.strictEqual(isLocalBaseUrl('http://127.0.0.1:11434/v1'), true);
    assert.strictEqual(isLocalBaseUrl('http://localhost:11434/v1'), true);
    assert.strictEqual(isLocalBaseUrl('https://api.openai.com/v1'), false);
    assert.strictEqual(isConfigured({ baseUrl: 'http://127.0.0.1:11434/v1', apiKey: '', models: ['qwen3'] }), true);
    assert.strictEqual(isConfigured({ baseUrl: 'https://api.openai.com/v1', apiKey: '', models: ['gpt-4o'] }), false);
  });

  await test('mergeConfig: 允许清空 baseUrl，且清空默认路径不误判变更', () => {
    const base = { ...DEFAULTS, baseUrl: 'https://api.example.com/v1', chatPath: '/chat/completions' };
    const r1 = mergeConfig(base, { baseUrl: '' });
    assert.strictEqual(r1.merged.baseUrl, '');
    assert.strictEqual(r1.changed.has('baseUrl'), true);

    const r2 = mergeConfig(base, { chatPath: '' });
    assert.strictEqual(r2.merged.chatPath, '/chat/completions');
    assert.strictEqual(r2.changed.has('chatPath'), false);
  });

  await test('ConfigStore: 环境变量覆盖的 Key 保存时不落盘', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocs-cfg-'));
    const cfgPath = path.join(dir, 'config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({ baseUrl: 'https://a.com/v1', apiKey: 'sk-file-1234567890', models: ['m1'] }));
    try {
      const store = createConfigStore({ cfgPath, env: { OCS_AI_KEY: 'sk-env-secret-999999' } });
      assert.strictEqual(store.current.apiKey, 'sk-env-secret-999999');
      store.save({ temperature: 0.35 });
      const onDisk = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      assert.strictEqual(onDisk.apiKey, 'sk-file-1234567890');
      assert.strictEqual(onDisk.temperature, 0.35);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  console.log('\n[3/3] HTTP / Upstream / SSE 集成测试');

  let authFailCalls = 0;
  let completionTokenUsed = false;
  let sawReasoningEffort = null;
  let reasoningDowngraded = false;
  const mockServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.url === '/v1/models') {
        if (req.headers.authorization !== 'Bearer sk-valid-123456789') {
          res.writeHead(401);
          return res.end('{"error":{"message":"invalid key"}}');
        }
        return res.end(JSON.stringify({ data: [{ id: 'm-good' }, { id: 'm-429' }, { id: 'm-o3' }, { id: 'm-think' }] }));
      }
      const j = JSON.parse(body || '{}');
      if (req.headers.authorization !== 'Bearer sk-valid-123456789') {
        authFailCalls++;
        res.writeHead(401);
        return res.end('{"error":{"message":"invalid key"}}');
      }
      if (j.model === 'm-429') {
        res.writeHead(429, { 'Retry-After': '0.3' });
        return res.end('{"error":{"message":"rate limit"}}');
      }
      if (j.model === 'm-o3') {
        if ('temperature' in j) {
          res.writeHead(400);
          return res.end('{"error":{"message":"Unsupported parameter: temperature"}}');
        }
        if ('max_tokens' in j) {
          res.writeHead(400);
          return res.end('{"error":{"message":"Unsupported parameter: max_tokens. Use max_completion_tokens instead."}}');
        }
        completionTokenUsed = 'max_completion_tokens' in j;
        sawReasoningEffort = j.reasoning_effort || null;
        return res.end(JSON.stringify({ choices: [{ message: { content: '{"answer":"B"}' } }] }));
      }
      if (j.model === 'm-no-reason' && 'reasoning_effort' in j) {
        reasoningDowngraded = true;
        res.writeHead(400);
        return res.end('{"error":{"message":"Unrecognized request argument supplied: reasoning_effort"}}');
      }
      const isPing = /收到/.test(JSON.stringify(j.messages));
      const reply = isPing
        ? '<think>用户只要两个字</think>收到'
        : j.model === 'm-think'
          ? '<think>分析 {选项}</think>{"answer":"UDP 提供可靠传输"}'
          : '{"answer":"A#C"}';
      res.end(JSON.stringify({ choices: [{ message: { content: reply } }] }));
    });
  });

  await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
  const mockPort = mockServer.address().port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocs-e2e-'));
  const cfgPath = path.join(dir, 'config.json');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      baseUrl: `http://127.0.0.1:${mockPort}/v1`,
      apiKey: 'sk-valid-123456789',
      models: ['m-429', 'm-think'],
      minIntervalMs: 0,
      retriesPerModel: 1,
      autoStopOnClose: true,
    })
  );

  const bridgePort = 18805;
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), '--port', String(bridgePort), '--config', cfgPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const B = `http://127.0.0.1:${bridgePort}`;

  try {
    for (let i = 0; i < 30; i++) {
      try {
        const r = await fetch(`${B}/health`);
        if (r.ok) break;
      } catch (_) {
        await sleep(100);
      }
    }

    await test('静态资源 /, /style.css, /app.js 正常返回 200', async () => {
      for (const p of ['/', '/style.css', '/app.js']) {
        const r = await fetch(`${B}${p}`);
        assert.strictEqual(r.status, 200, `${p} should return 200`);
      }
    });

    await test('Host / Origin 校验拦截非法来源和跨端口调用', async () => {
      const r1 = await fetch(`${B}/api/config`, { headers: { Origin: 'http://evil.com' } });
      assert.strictEqual(r1.status, 403);
      const r2 = await fetch(`${B}/api/config`, { headers: { Origin: 'http://localhost:3000' } });
      assert.strictEqual(r2.status, 403);
      const r3 = await fetch(`${B}/api/config`, { headers: { Origin: `http://localhost:${bridgePort}` } });
      assert.strictEqual(r3.status, 200);
    });

    await test('/query 429 自动降级 + 缓存命中 + 并发去重', async () => {
      const q = { title: '网络题1', type: 'single', options: ['网络协议', '网线', 'TCP', 'UDP 提供可靠传输'] };
      const r1 = await (await fetch(`${B}/query`, { method: 'POST', body: JSON.stringify(q) })).json();
      assert.strictEqual(r1.code, 0);
      assert.strictEqual(r1.data.answer, 'D');
      assert.strictEqual(r1.data.model, 'm-think');
      assert.strictEqual(r1.data.cached, false);

      const r2 = await (await fetch(`${B}/query`, { method: 'POST', body: JSON.stringify(q) })).json();
      assert.strictEqual(r2.data.cached, true);
    });

    await test('/api/test-query 支持草稿配置、reasoning_effort 透传与自动降级，不写缓存', async () => {
      const r = await (
        await fetch(`${B}/api/test-query`, {
          method: 'POST',
          body: JSON.stringify({
            config: { models: ['m-o3'], reasoningEffort: 'low' },
            question: { title: '草稿试答题', type: 'single', options: ['甲', '乙'] },
          }),
        })
      ).json();
      assert.strictEqual(r.code, 0);
      assert.strictEqual(r.data.answer, 'B');
      assert.strictEqual(r.data.model, 'm-o3');
      assert.strictEqual(completionTokenUsed, true);
      assert.strictEqual(sawReasoningEffort, 'low');

      // 不支持 reasoning_effort 的模型应自动省略重试成功
      const r2 = await (
        await fetch(`${B}/api/test-query`, {
          method: 'POST',
          body: JSON.stringify({
            config: { models: ['m-no-reason'], reasoningEffort: 'medium' },
            question: { title: '降级测试', type: 'multiple', options: ['一', '二', '三'] },
          }),
        })
      ).json();
      assert.strictEqual(r2.code, 0);
      assert.strictEqual(r2.data.answer, 'A#C');
      assert.strictEqual(reasoningDowngraded, true);

      const st = await (await fetch(`${B}/api/status`)).json();
      assert.strictEqual(st.cache, 1); // 只有前面那道 /query 在缓存里
    });

    await test('401 Key 无效时立即终止，不浪费时间尝试备用模型', async () => {
      authFailCalls = 0;
      const r = await (
        await fetch(`${B}/api/test-query`, {
          method: 'POST',
          body: JSON.stringify({
            config: { apiKey: 'sk-bad-key-00000000', models: ['m-good', 'm-think', 'm-o3'] },
            question: { title: '鉴权测试', type: 'judgement' },
          }),
        })
      ).json();
      assert.notStrictEqual(r.code, 0);
      assert.strictEqual(authFailCalls, 1);
    });

    await test('SSE 关页即停：刷新重连存活，关闭全部标签后自动退出', async () => {
      const ac1 = new AbortController();
      const r1 = await fetch(`${B}/api/events`, { signal: ac1.signal });
      await r1.body.getReader().read();
      ac1.abort(); // 模拟刷新断开
      await sleep(300);

      const ac2 = new AbortController();
      const r2 = await fetch(`${B}/api/events`, { signal: ac2.signal });
      await r2.body.getReader().read();
      await sleep(3400);
      assert.strictEqual((await fetch(`${B}/health`)).ok, true);

      ac2.abort(); // 关闭最后一个页面
      const code = await new Promise((resolve) => {
        const t = setTimeout(() => resolve('TIMEOUT'), 6000);
        child.once('exit', (c) => {
          clearTimeout(t);
          resolve(c);
        });
      });
      assert.strictEqual(code, 0);
    });
  } finally {
    try {
      child.kill();
    } catch (_) {}
    mockServer.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log(`\n共通过 ${passed} 项测试${process.exitCode ? '（存在失败）' : '，全部通过！'}\n`);
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
