<div align="center">

# OCS AI Bridge

将任意 OpenAI 兼容接口适配为 [OCS 网课助手](https://docs.ocsjs.com/) 的 AI 题库。

[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A518-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![License](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](#)

零依赖 · 开箱即用 · 自带 Web 控制台 · 支持图片题

</div>

![控制台](docs/screenshot.png)

## 简介

OCS 通过「题库配置」（AnswererWrapper）向外部 HTTP 接口查询答案，期望返回 `[题目, 答案]`；大模型接口（`/v1/chat/completions`）返回的则是自然语言。OCS AI Bridge 运行在本机，负责两者之间的协议转换：

```
OCS ──POST /query──▶ OCS AI Bridge ──▶ OpenAI 兼容接口
 ▲                        │
 └──── [题目, 答案] ◀─────┘  题型归一化 · 答案解析 · 重试与降级 · 缓存
```

## 特性

- **兼容主流服务**：OpenAI、DeepSeek、Kimi、智谱、阿里云百炼、硅基流动、火山方舟、OpenRouter、Ollama 及各类中转服务；可自定义认证头与路径以适配 Azure OpenAI 等网关
- **完整题型支持**：单选、多选（`A#C`）、判断（`正确` / `错误`）、填空
- **稳健的答案解析**：兼容 JSON、代码块、`<think>` 推理输出、选项原文、数组等多种回复形式
- **图片题**：支持 OCS 5.1+ 多模态协议，模型不支持视觉时自动降级为纯文本
- **限流友好**：串行队列 + 可调请求间隔 + 429 智能退避（支持 `Retry-After`）+ 多模型自动切换
- **答案缓存**：相同题目只请求一次，并发重复请求自动合并
- **Web 控制台**：配置、模型检测、连通性测试、试答、实时日志集中在一个页面
- **按需生命周期**：默认「关页即停」，关闭所有控制台网页 3 秒后自动退出（刷新页面不受影响）；取消勾选即可后台常驻，也支持一键停止或 `--stop` 命令
- **安全默认值**：仅监听 `127.0.0.1`；API Key 不回传浏览器；管理接口校验 Host 与 Origin

## 快速开始

**环境要求**：Node.js 18 或更高版本。无需 `npm install`。

```bash
git clone https://github.com/x1BF52/ocs-ai-bridge.git
cd ocs-ai-bridge
```

| 平台 | 启动方式 |
| --- | --- |
| Windows | 双击 `start.bat` |
| macOS / Linux | `./start.sh` |
| 任意平台（前台运行，终端显示日志） | `node server.js` |

启动脚本会在后台运行服务并自动打开控制台 <http://127.0.0.1:8787/>。之后按页面上的三个步骤操作：

1. **连接接口**：选择服务商或填写接口地址，填写 API Key
2. **选择模型**：点击「获取模型列表」，点选要使用的模型（可逐个测试，并按需调节「思考强度」）
3. **接入 OCS**：点击「复制题库配置」，粘贴到 OCS

> 所有配置修改都会**自动保存**（也可按 `Ctrl+S` 立即保存），无需手动点击保存按钮。

默认开启「**关页即停**」：只要关闭所有控制台网页，后台服务会在 3 秒后自动退出（刷新网页不会误关）。如果希望关掉网页后继续在后台运行，取消勾选右上角「关页即停」即可；也可以随时点「停止服务」或执行 `node server.js --stop`。

## 接入 OCS

在网课页面打开 OCS 面板 → **设置** → **题库配置**（部分版本称「自定义题库」），粘贴控制台生成的配置。生成的内容如下（端口随配置变化）：

```json
[
  {
    "name": "AI 题库",
    "homepage": "http://127.0.0.1:8787/",
    "url": "http://127.0.0.1:8787/query",
    "method": "post",
    "type": "GM_xmlhttpRequest",
    "contentType": "json",
    "headers": { "Content-Type": "application/json" },
    "data": {
      "v": "2",
      "title": "${title}",
      "type": "${type}",
      "options": "${options}",
      "images": { "handler": "return (env) => env.images || []" },
      "suggestion_title": "${suggestion_title}",
      "suggestion_options": "${suggestion_options}"
    },
    "handler": "return (res)=> (res && res.code===0 && res.data && res.data.answer) ? [res.data.question, res.data.answer] : undefined"
  }
]
```

注意事项：

- `type` 必须为 `GM_xmlhttpRequest`。使用 `fetch` 会被网课站点的 CSP 拦截（表现为 `Failed to fetch`）。
- 服务监听在本机，OCS 所在浏览器与服务需运行在同一台电脑上。
- 请保留 `v` 与 `images` 字段，OCS 依据它们判断题库是否支持图片题。

## 图片题

满足以下条件时，OCS 会将题目中的图片随请求一起发送（最多 6 张，单张不超过 3 MB）：

1. OCS 版本 ≥ 5.1，并开启「图片题优化」
2. 题库配置包含 `v: "2"` 与 `images` 字段
3. 控制台「高级设置」中开启「图片题」，且所选模型支持视觉输入

若模型返回与图片相关的 400 错误，服务会自动去掉图片重试一次。以图片形式出现的公式同样通过该通道处理。

## 配置

配置保存在 `config.json`（已加入 `.gitignore`），通常通过控制台修改即可。字段说明：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `port` | `8787` | 监听端口，修改后需重启 |
| `baseUrl` | — | 接口地址，通常以 `/v1` 结尾 |
| `apiKey` | — | API Key |
| `models` | `[]` | 模型列表，按顺序调用，失败时切换下一个 |
| `reasoningEffort` | — | 推理模型思考强度（`""` / `none` / `low` / `medium` / `high`），不支持时自动忽略 |
| `temperature` | `0.2` | 建议 0.1–0.3 |
| `maxTokens` | `2048` | 推理模型返回空内容时调大 |
| `timeoutMs` | `90000` | 单次请求超时 |
| `minIntervalMs` | `500` | 相邻请求的最小间隔（毫秒）；本地模型可设为 `0`，低并发渠道可适当调大 |
| `retriesPerModel` | `2` | 单个模型的重试次数 |
| `cacheSize` | `600` | 缓存条数，`0` 表示关闭 |
| `vision` | `true` | 是否将图片发送给模型 |
| `autoStopOnClose` | `true` | 关闭所有控制台网页后自动停止服务 |
| `authHeader` | `Authorization` | 认证头名称（Azure 为 `api-key`） |
| `authPrefix` | `Bearer ` | 认证前缀（Azure 留空） |
| `chatPath` | `/chat/completions` | 对话接口路径 |
| `modelsPath` | `/models` | 模型列表路径 |
| `promptAppend` | — | 追加到系统提示词末尾的内容 |

### 命令行

```
node server.js [选项]

  --port <端口>      监听端口，默认 8787
  --config <路径>    配置文件路径，默认为程序目录下的 config.json
  --open             启动后打开控制台
  --background       后台运行，日志写入配置文件同目录的 ocs-ai-bridge.log
  --no-auto-stop     关闭所有控制台网页后不自动停止服务
  --stop             停止后台运行的服务
  --help             显示帮助
```

### 环境变量

| 变量 | 说明 |
| --- | --- |
| `OCS_AI_KEY` | 覆盖 API Key |
| `OCS_AI_BASE` | 覆盖接口地址 |
| `OCS_AI_CONFIG` | 配置文件路径 |
| `PORT` | 监听端口 |

通过环境变量提供的值仅在运行时生效，不会被写入配置文件，适合 Docker、systemd 等部署场景。

## HTTP 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `POST` / `GET` | `/query` | 题库查询（OCS 调用） |
| `GET` | `/health` | 健康检查 |
| `GET` / `POST` | `/api/config` | 读取 / 保存配置（仅限本机页面） |
| `GET` | `/api/status` | 运行状态与日志 |

`/query` 请求示例：

```bash
curl -s http://127.0.0.1:8787/query \
  -H 'Content-Type: application/json' \
  -d '{"title":"TCP 是面向连接的协议","type":"judgement"}'
# {"code":0,"data":{"question":"TCP 是面向连接的协议","answer":"正确","ai":true,"model":"...","cached":false}}
```

## 常见问题

<details>
<summary><b>频繁出现 429 / insufficient_quota</b></summary>

上游限流或额度不足（常见于免费或低并发渠道）。可将「请求间隔」调大到 2000–4000 ms，并在模型列表中添加备用模型；服务也会自动遵循上游返回的 `Retry-After` 头进行退避重试。
</details>

<details>
<summary><b>模型返回空内容</b></summary>

推理模型的输出额度被思考过程耗尽。将「最大输出 tokens」调到 2048 以上。服务也会在 `content` 为空时尝试读取 `reasoning_content`。
</details>

<details>
<summary><b>报错 400 temperature invalid</b></summary>

部分模型只接受固定的 temperature。服务会自动去掉该参数重试，无需处理。
</details>

<details>
<summary><b>OCS 搜不到答案，日志中也没有请求</b></summary>

依次确认：服务正在运行 → OCS 配置中的端口与控制台一致 → `type` 为 `GM_xmlhttpRequest`。如果使用 Clash、v2ray 等代理软件，请将 `127.0.0.1` 和 `localhost` 加入直连规则。
</details>

<details>
<summary><b>OCS 提示「当前题库配置暂不支持图片、公式等题目处理」</b></summary>

题库配置缺少 `v` 或 `images` 字段。在控制台重新复制配置并覆盖粘贴，同时确认 OCS 版本 ≥ 5.1 且已开启「图片题优化」。
</details>

<details>
<summary><b>端口被占用</b></summary>

使用 `node server.js --port 8788` 启动，或在控制台修改端口后重启，并同步更新 OCS 中的题库配置。若占用端口的是另一个 OCS AI Bridge 实例，启动脚本会直接打开已有的控制台。
</details>

## 项目结构

```
ocs-ai-bridge/
├── server.js            入口、HTTP 路由、缓存与生命周期管理（零依赖）
├── lib/
│   ├── config.js        配置校验、持久化与环境变量覆盖保护
│   ├── parser.js        题型归一化、选项/图片解析与答案提取
│   └── upstream.js      请求串行队列、OpenAI 兼容调用与自动降级
├── public/
│   ├── index.html       Web 控制台页面
│   ├── style.css        控制台样式（自适应浅色 / 深色模式）
│   └── app.js           控制台交互逻辑
├── test/run.js          零依赖自动化测试（npm test）
├── config.example.json  配置模板
├── ocs-answerer.json    默认端口下的题库配置示例
├── start.bat            Windows 启动脚本
├── start.sh             macOS / Linux 启动脚本
└── docs/                文档资源
```

## 更新日志

### 1.4.0

- 代码模块化重构：服务端拆分为 `server.js` + `lib/{config,parser,upstream}.js`，前端拆分为 `public/{index.html,style.css,app.js}`，新增零依赖自动化测试套件（`npm test`）
- 新增可配置「思考强度」（`reasoningEffort`：默认 / 关闭 / 低 / 中 / 高），不支持该参数的模型会自动省略重试
- 配置改为自动保存：移除底部手动保存条，改为防抖自动保存 + 顶栏同步状态（API Key 在失焦 / 回车 / 粘贴时保存，不打断输入），保留 `Ctrl+S` 立即保存
- 日志与布局优化：子日志改用 CSS 缩进与左侧引导线，折行后不再丢失缩进；新增日志「清屏」；平衡左右两栏高度（常见问题移至右栏底部）
- 答案解析修复：修复短英文选项（如 `DC`/`BAD`）被拆成字母、英文选项中的小写冠词 `a` 被误判为选项 `A`、数组选项未剥离 `A. ` 前缀、截断的 `<think>` 泄露为答案、填空题末尾引号被误删、截断 JSON 数组返回 `[` 等边界问题
- 上游调用改进：新增 `max_tokens` → `max_completion_tokens` 自动降级（适配 o1/o3/gpt-5 等模型）；401 无效 Key 立即终止不再白白轮询备用模型；单模型测试提高 token 上限避免推理模型误判；本地地址（Ollama / LM Studio）无需填写假 Key
- 前端交互与 Bug 修复：试答支持未保存草稿配置（`/api/test-query`，不污染缓存）；修复清空数值输入时被静默存成 `0`/`1`；修复多模型并发测试时加载状态被重绘冲掉；修复「答题」日志筛选遗漏缓存命中；切换服务商/地址自动清理过期测试状态；支持多标签页配置同步与切回即刷新
- 生命周期与安全加固：关页即停遇到正在进行的答题请求时自动等待完成后再退出；管理接口 `Origin` 校验精确匹配当前端口；CLI 支持 `--port=8788` 写法与 Node.js 版本检查

### 1.3.0

- 控制台改为单页双栏布局：左侧配置，右侧运行状态、日志与测试
- 新增「关页即停」：基于 SSE 连接跟踪，关闭所有控制台网页 3 秒后自动停止服务（支持开关切换与 `--no-auto-stop`）
- 新增后台运行模式（`--background`）与停止命令（`--stop`），启动脚本不再占用终端窗口
- 控制台新增「停止服务」；重复启动时直接打开已运行的实例
- 移除系统剪贴板读取接口，减少本地攻击面
- 文案与文档整理

### 1.2.0

- 检测模型、连通性检查、单模型测试支持未保存的草稿配置
- 答案解析增强：支持 `<think>` 输出、选项原文、数组答案、`A,C` / `AC` 等写法；判断题按选项映射字母
- 修复选择题将英文单词（如 `TCP`）中的字母误判为选项
- 修复环境变量提供的 Key / 地址在保存配置时被写入文件
- 修复畸形 `Host` 头导致请求异常、请求体过大时连接被直接断开、非法数值写入配置
- 并发重复请求合并；切换模型或接口后自动清空缓存
- 管理接口增加 Host 校验以防御 DNS 重绑定
- 请求间隔改为从上一次请求结束时计算
- 网络错误与 401 / 404 给出可读提示

## 免责声明

本项目仅供学习与技术交流，不提供任何模型服务。使用者应自行确认其使用方式符合所在平台的服务条款与学术规范，并对使用结果负责。AI 生成的答案不保证正确。

## 许可证

[MIT](LICENSE)
