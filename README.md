# dsh-plugin-workbuddy-agent

DeepSeek Harness（DSH）插件：把 **WorkBuddy 作为外部子 agent** 接入 DSH，由 DSH 主 agent 负责任务分配与结果汇总，WorkBuddy 负责执行并回传最终结果。

- 官方入口：DSH `@deepseek-ai/dsh-subagent` 的 `SubagentProvider` 注册点 + `@deepseek-ai/dsh-tool-subagent` 的模型工具。
- 云端链路：WorkBuddy OpenAPI（Cloud Task）+ ACP（SSE + JSON-RPC 2.0）。
- 本地链路（默认）：`transport: local`，直接调用本机 WorkBuddy 桌面端内置 CLI（`codebuddy -p`），复用本机登录态，不经过云端 OpenAPI。
- 自定义桥接：`transport: command`，通过一个受信任的桥接可执行文件适配本机 WorkBuddy / CLI。
- 目标 DSH 版本：`>=0.3.0-rc.4 <0.5.0`（已核对 `0.3.0-rc.4` 与 `0.4.0-alpha.2` 的 `SubagentProvider` / `dsh-tool-subagent` 契约一致）；Node.js `>=20`。

> 验证边界：本仓库的 46 个自动化测试全部通过，其中本地链路测试通过注入的模拟子进程验证参数与输出解析，云端测试使用本地 Mock 服务走真实 HTTP/SSE/JSON-RPC。**尚未在真实 WorkBuddy 登录态或完整 DSH 宿主进程中启动验证**。

## 1. 架构与数据流

```text
DSH 主 agent（编排端）
  │  调用 workbuddy 工具：description / prompt / name
  ▼
dsh-tool-subagent ──► ctx.subagents.startActivation(provider: "workbuddy")
  │                       │
  │                       ├─ 生成 dsh-workbuddy/v1 任务信封（显式上下文）
  │                       ├─ cloud：POST /openapi/v2/tasks 创建任务
  │                       │        GET  /openapi/v2/tasks/{id} 取 ACP link/token
  │                       │        SSE GET {link} + POST {link}（initialize → session/load → session/prompt）
  │                       │        轮询任务状态；必要时读取 overview artifact 兜底
  │                       └─ command：启动桥接进程，stdin 传信封，stdout 读 NDJSON
  │
  ├─ ctx.emit('workbuddy/status', snapshot)   状态同步（可选监听）
  └─ SubagentResult { output, diagnostic?, stopReason }
        │
        ▼
DSH 运行时把完成通知交还主 agent → 主 agent 汇总多个子任务结果
```

WorkBuddy 是**一次性外部执行**：每次委派对应一个新的 WorkBuddy 云任务，不能向同一个 WorkBuddy 子任务追加消息；需要后续处理时由 DSH 主 agent 再次委派新任务。

## 2. 快速开始

### 2.1 本地模式（默认）

1. 安装依赖并运行测试（可选）：

   ```bash
   npm install
   npm test
   ```

2. 确认本机已安装并登录 WorkBuddy 桌面端。插件会自动发现其内置 CLI（`codebuddy`），以 `codebuddy -p --output-format json` 执行任务；若自动发现失败，可显式指定 CLI 路径：

   ```yaml
   # profile 的 cordis.patch.yml → subagent-workbuddy.config
   transport: local
   localCommand: /path/to/codebuddy
   ```

   也可设置环境变量 `WORKBUDDY_LOCAL_CLI`。本地模式复用本机登录态，**不需要** `WORKBUDDY_ACCESS_TOKEN`。当本机 WorkBuddy 不可用或调用失败时，插件返回明确错误码（`LOCAL_CLI_NOT_FOUND`、`LOCAL_CLI_START_FAILED`、`LOCAL_CLI_FAILED`、`LOCAL_CLI_PROTOCOL_ERROR`、`TASK_TIMEOUT`），不会抛出原始 stderr 或影响其他插件。

3. 安装 bundle 并启动：

   ```bash
   dsh plugin --profile workbuddy add github:Am0xzR/dsh-plugin-workbuddy
   dsh --profile workbuddy --dump-config   # 应出现 # == dsh-plugin-workbuddy-agent 层
   dsh --profile workbuddy
   ```

   也可以使用本地目录：`dsh plugin --profile workbuddy add /path/to/dsh-plugin-workbuddy`；或先 `npm pack`，再 `dsh plugin add ./dsh-plugin-workbuddy-agent-0.1.0.tgz`。

   > 包名为 `dsh-plugin-workbuddy-agent`。npm 上的 `dsh-plugin-workbuddy` 是别人发布的同名包，它没有声明 `dsh.bundle`；按名字安装会得到 `declares no dsh.bundle`。请按 GitHub 地址或本地路径安装。

   如需切回云端 OpenAPI 模式，在 `config` 中设置 `transport: cloud` 并提供 `WORKBUDDY_ACCESS_TOKEN`（见第 4.2 节）。

安装后 bundle 会插入两行：

| 行 id | 插件 | 作用 |
| --- | --- | --- |
| `subagent-workbuddy` | `dsh-plugin-workbuddy-agent` | 注册名为 `workbuddy` 的 `SubagentProvider` |
| `tool-subagent-workbuddy` | `@deepseek-ai/dsh-tool-subagent` | 暴露模型工具 `workbuddy`，`provider: workbuddy`，`maxDepth: provider-managed` |

主 agent 直接使用工具 `workbuddy`，例如：

```json
{
  "description": "整理季度销售数据",
  "name": "sales-q3",
  "prompt": "自包含地写明数据位置、筛选条件、输出格式和验收标准……"
}
```

工具立即返回子任务名称；WorkBuddy 完成后，DSH 运行时自动把最终结果作为完成通知交还主 agent。

### 2.2 本地命令模式

在 profile 的 `cordis.patch.yml` 中覆盖 `subagent-workbuddy` 行（DSH 的 patch 会替换整行 `config`，未写的字段由 schema 默认值补齐；需要保留的字段请显式写出）：

```yaml
- id: subagent-workbuddy
  name: dsh-plugin-workbuddy-agent
  config:
    providerName: workbuddy
    transport: command
    command: /opt/workbuddy-bridge
    commandArgs: []
    commandEnvPassthrough: [WORKBUDDY_CLI_TOKEN]
    taskTimeoutMs: 900000
```

工具行不需要改动。命令桥接协议见 [docs/command-bridge.md](docs/command-bridge.md)；参考实现（仅测试用）在 `test/fixtures/fake-workbuddy-command.js`。插件不内置官方 WorkBuddy 桌面端 / CLI 的桥接器。

### 2.3 子代理数量与模型选择

在 profile 的 `cordis.patch.yml` 中覆盖 `subagent-workbuddy` 行的 `config`（见第 4.1 节）：

```yaml
- id: subagent-workbuddy
  name: dsh-plugin-workbuddy-agent
  config:
    maxConcurrentRuns: 2      # 同时最多 2 个子代理；0 = 不限
    maxTotalRuns: 10          # 累计最多 10 个；0 = 不限
    queueTimeoutMs: 60000     # 满额排队等待上限；0 = 立即失败
    model: GLM-5.3            # 默认模型；留空由 WorkBuddy 自动选择
    allowedModels: [GLM-5.3, DeepSeek-V4]
```

每次调用也可在 `workbuddy` 工具的 `description` 前加 `[model:模型名]` 覆盖默认模型，例如 `[model:DeepSeek-V4] 整理季度销售数据`；插件会剥离该前缀再把标签写入任务信封。优先顺序：`agentOptions.model` > `[model:...]` 前缀 > 配置 `model`；不在 `allowedModels` 中的模型返回 `MODEL_NOT_ALLOWED`。

> **模型选择的边界**：本地模式（`transport: local`）下 `model` 会作为 `--model` 参数传给本机 WorkBuddy CLI，是**真实模型选择**（如 `glm-5.1`、`deepseek-v3-2-volc`）；模型标识仅限 `[A-Za-z0-9._:/-]` 且通过参数数组传递，不经过 shell。云端模式（`transport: cloud`）下，WorkBuddy 公开 OpenAPI `POST /openapi/v2/tasks` 只接受 `prompt` 与 `name`，**没有 `model` 参数**，因此模型是写入信封与任务指令的**软指定**；`command` 模式则把 `model` 写入 stdin 信封由受信任桥接器处理。插件不会修改账号或计费设置，也不绕过计费。

## 3. 插件入口

`src/index.js` 使用 Cordis 具名导出（不提供默认导出，避免 loader 丢失 `inject`）：

```js
export const name = 'subagent-workbuddy'
export const inject = ['subagents']
export const Config = ConfigSchema          // Schemastery
export function apply(ctx, config) {
  const resolved = resolveConfig(config)     // 直接调用 apply 也会补默认值并校验
  ctx.subagents.registerProvider(createWorkBuddyProvider(ctx, resolved))
}
```

- 注册是 effect 作用域的：插件卸载后不再接受新任务，已经返回给调用方的 run 不会被撤销。
- 额外导出：`WorkBuddyProvider`、`createWorkBuddyProvider`、`WorkBuddyError`、`resolveConfig`、`WORKBUDDY_DEFAULTS`、`WORKBUDDY_STATUS_EVENT`。
- 包清单声明 `dsh.bundle.patch = ./cordis.patch.yml`，因此 `dsh plugin add` 会把它作为 bundle 层安装。

## 4. 配置项

所有字段均可写在 `subagent-workbuddy` 行的 `config` 中。默认值如下（`src/config.js` 与 Schemastery schema 保持一致）。

### 4.1 通用

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `providerName` | `workbuddy` | 注册到 `ctx.subagents` 的名称；需与工具行 `provider` 一致 |
| `maxConcurrentRuns` | `2` | 最大并发子代理数；`0` 表示不限；超出的委派排队等待，收到 `QUEUE_TIMEOUT` 或父信号取消时失败 |
| `maxTotalRuns` | `0` | 本插件实例累计可启动的子代理总数；`0` 表示不限；达到上限后拒绝新委派（`SUBAGENT_LIMIT_REACHED`），启动失败会退还名额 |
| `queueTimeoutMs` | `60000` | 并发满时排队等待空槽的最长毫秒数；`0` 表示立即失败 |
| `model` | `''` | 默认模型名；空字符串表示由 WorkBuddy 自行选择；仅 1–128 个 `[A-Za-z0-9._:/-]` 字符 |
| `allowedModels` | `[]` | 可选模型白名单；非空时 `model` 与每次调用的模型都必须在此列表中 |
| `transport` | `local` | `local`：本机 WorkBuddy CLI（默认）；`cloud`：WorkBuddy Cloud Task + ACP；`command`：自定义本地桥接进程 |
| `localCommand` | `''` | 本地 WorkBuddy CLI 的显式路径；留空时自动发现桌面端内置 CLI 与 PATH，也可用 `WORKBUDDY_LOCAL_CLI` 指定 |
| `localOutputFormat` | `json` | 本地 CLI 输出格式：`json`（默认，解析 `result`/`is_error`/`stop_reason`）或 `text`（纯文本） |
| `permission` | `deny` | 无人值守工具审批策略：`deny` 或 `allow_once`（不会选择 `allow_always`） |
| `maxPromptBytes` | `131072` | 发往 WorkBuddy 的提示/信封字节上限（UTF-8） |
| `maxOutputBytes` | `1048576` | 回传文本的字节上限；超出时截断并附加诊断说明 |
| `taskTimeoutMs` | `900000` | 单个任务总时限；超时后尽力发送 `session/cancel` / 终止进程，结果 `error` (`TASK_TIMEOUT`) |
| `maxRetries` | `3` | 仅用于幂等调用与“确定未执行”的重发，见第 6 节 |
| `retryBaseDelayMs` | `500` | 指数退避基数 |
| `retryMaxDelayMs` | `10000` | 退避上限，同时限制 `Retry-After` 的等待上限 |
| `disposeGraceMs` | `3000` | 释放宽限期：云端取消通知超时上限、命令进程 `SIGKILL` 升级等待 |
| `commandEnvPassthrough` | `[]` | 允许从父进程环境透传给命令桥接进程的变量名白名单 |

校验规则：退避上限必须 ≥ 基数；整数下限见 `LIMITS`；环境变量名必须匹配 `[A-Za-z_][A-Za-z0-9_]*`。

### 4.2 云端（`transport: cloud`，本地模式不使用）

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `apiBaseUrl` | `https://www.workbuddy.cn/openapi/v2` | OpenAPI 根地址；必须 HTTPS 且主机在 `allowedApiHosts` 中；不含查询串/片段 |
| `allowedApiHosts` | `[www.workbuddy.cn, workbuddy.cn]` | OpenAPI 与 OAuth token 接口的主机白名单 |
| `allowedAcpHosts` | `[*.workbuddy.cn, *.agentos-run.net]` | ACP `link` 与 artifact 接口的主机白名单；`*.` 仅匹配严格子域，不匹配裸域 |
| `allowInsecureLoopback` | `false` | 仅开发/测试：允许回环主机（`localhost`、`127.0.0.0/8`、`::1`）使用 HTTP；仍需在白名单内 |
| `accessTokenEnv` | `WORKBUDDY_ACCESS_TOKEN` | 用户访问令牌所在环境变量名 |
| `refreshTokenEnv` | `""` | 刷新令牌环境变量名；与 `clientId` 必须同时设置或同时留空 |
| `clientId` | `""` | OAuth 应用 ID |
| `clientSecretEnv` | `WORKBUDDY_CLIENT_SECRET` | OAuth 应用密钥所在环境变量名 |
| `remoteCwd` | `/workspace` | `session/load` 中的云端工作目录 |
| `taskNamePrefix` | `dsh` | 云任务显示名前缀；任务名为 `<prefix>: <label>`，不含提示正文 |
| `pollIntervalMs` | `3000` | 等待连接就绪与轮询任务状态的间隔 |
| `requestTimeoutMs` | `30000` | 单次 OpenAPI 请求 / ACP POST / ACP 建连的超时 |
| `startupTimeoutMs` | `60000` | 创建任务后等待 `link`/`token` 就绪的上限 |
| `terminalGraceMs` | `1500` | 任务状态先到 `completed` 时，再等 ACP 最终响应的时间；之后读取 overview artifact |
| `maxResponseBytes` | `4194304` | 单个 REST 响应体及单个 SSE 事件帧的字节上限 |

### 4.3 本地命令（`transport: command`）

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `command` | `""` | 必填（命令模式）；受信任的可执行文件。任务数据只走 stdin，不走 argv |
| `commandArgs` | `[]` | 受信任的启动参数 |
| `commandShell` | `false` | 是否通过系统 shell 启动；Windows 的 `.cmd`/`.bat` 桥接需要开启，或显式用 `cmd.exe /d /s /c` |
| `commandMaxStdoutBytes` | `8388608` | 桥接进程 stdout 总字节上限 |

云端相关字段在命令模式下不校验也不使用。

## 5. 协作机制

### 5.1 任务分发

1. DSH 主 agent 调用工具 `workbuddy`，参数为 `description`（显示标签）、`prompt`（自包含任务）和可选 `name`。
2. `dsh-tool-subagent` 通过 `ctx.subagents.startActivation({ provider: 'workbuddy', delivery: 'parent', ... })` 启动外部子任务；深度预算由 WorkBuddy 侧管理（`maxDepth: provider-managed`）。
3. Provider 为每次执行生成新的 `runId`（UUID），作为 DSH 侧的运行标识；它不等同于 WorkBuddy 的 `task_id`。
4. 云端：`POST /tasks` 创建云任务（`prompt` 为带版本化信封的指令，`name` 为安全的任务名）→ 等待/轮询 `GET /tasks/{task_id}` 拿到 `link`、`token` → 返回 `SubagentRun` 句柄 → 后台建立 ACP 连接并发送 `session/prompt`。
5. 本地命令：校验 `cwd` → 启动桥接进程 → 把信封 JSON 写入 stdin → 后台读取 stdout。
6. 主 agent 收到 DSH 运行时投递的完成通知后，负责汇总多个子任务结果并给出最终答案。

`start()` 只在“句柄尚未发布”的阶段拒绝（配置/提示非法、参数任务创建失败、连接信息未就绪、命令无法启动、cwd 无效）。句柄发布后，子任务级失败一律通过 `result` 返回，不 reject。

### 5.2 上下文传递

- WorkBuddy 不继承 DSH 会话历史（`inheritsParentContext = false`）。跨平台只传一个显式、带版本的 JSON 信封 `dsh-workbuddy/v1`：

  ```json
  {
    "protocol": "dsh-workbuddy/v1",
    "taskId": "<dsh runId>",
    "createdAt": "ISO-8601",
    "task": { "label": "...", "prompt": "..." },
    "parent": { "sessionId": "<DSH parent id>", "cwd": "/abs/path" },
    "context": { "mode": "explicit", "inheritedTranscript": false, "note": "..." },
    "policy": { "toolApproval": "deny|allow_once", "followUp": false, "outputFormat": "plain_text" },
    "limits": { "maxOutputBytes": 1048576 }
  }
  ```

- 只提取 DSH `prompt` 中的 `text` 内容块；空提示报 `PROMPT_EMPTY`，非文本块报 `PROMPT_UNSUPPORTED`（不静默丢弃）。
- 不序列化 `parent` 对象的其他字段（如历史、工具输出、配置）；信封不含工作区文件、环境变量、令牌。
- 云端把信封包在固定说明和 `<dsh-workbuddy-task>` 标签中；命令模式 stdin 只写纯信封 JSON。
- 发送前统一检查 `maxPromptBytes`；图片、附件、文件上传不在本版本范围内。

### 5.3 状态同步

Provider 在每次状态变化时通过 `ctx.emit('workbuddy/status', event)` 发出只读快照（监听器异常不影响任务）：

```ts
{
  runId: string
  taskId: string | null          // 云任务 ID；命令模式为 null
  transport: 'cloud' | 'command'
  state: 'creating' | 'connecting' | 'running' | 'recovering'
       | 'collecting' | 'completed' | 'failed' | 'cancelled' | 'timed_out'
  attempt: number                // 已使用的重试次数（首次为 0）
  reason?: string                // 安全原因码，如 TASK_FAILED / CANCELLED / TASK_TIMEOUT
  at: string                     // ISO 时间
}
```

- WorkBuddy 云任务状态：`CREATING`、`idle`、`planning`、`working`、`pending` 视为非终态并继续等待；`completed` 触发收集；`failed`、`archived`、`deleted` 视为终态错误。`pending` 表示等待外部输入，本插件不提供人工审批，超时后结束。
- ACP `session/update` 中只消费 `agent_message_chunk` 的文本块并累计为最终输出；思考、工具调用、计划、私有扩展通知 `_codebuddy.ai/*` 被忽略。分片输出不会实时推给 DSH，只汇总到最终 `SubagentResult.output`。
- 命令模式的 `status` 事件可上报 `running` / `collecting`，最终状态由 `result` 或进程退出决定。
- 最终结果映射到 DSH `SubagentResult`：`completed`、`aborted`、`error`、`max-tokens`、`refusal`；非 `completed` 时 `diagnostic` 为固定安全文本。
- 日志只记录 provider 名称、错误码、阶段和 `stopReason`，不记录提示、响应正文或令牌。

### 5.4 输出与汇总

- 云端正常完成：累计的 `agent_message_chunk` 文本即输出；若累计为空，会尝试读取 overview artifact 作为兜底。任务先变为 `completed` 而 ACP 最终响应未到时，等待 `terminalGraceMs` 后读取最新 overview artifact；仍无结果则返回 `RESULT_UNAVAILABLE`，不会把不完整结果标成成功。
- 失败/取消/超时时可保留已收到的部分文本，并附带安全诊断。
- 输出超过 `maxOutputBytes` 时按 UTF-8 字符边界截断，并附加 `Output truncated` 说明。

## 6. 错误处理与重试

### 6.1 原则

- 指数退避：第 `n` 次重试等待 `min(retryMaxDelayMs, retryBaseDelayMs × 2^(n-1))` 的 50%–100%（抖动），若服务端给出 `Retry-After` 则至少等待该值（仍受 `retryMaxDelayMs` 限制）。
- `maxRetries` 是**整个 run** 的重试预算；`dispose()`、超时或父信号取消会立即中断退避。
- 只重试**幂等**请求或**确定未执行**的请求。WorkBuddy `POST /tasks` 没有幂等键，因此结果不确定的创建请求绝不自动重发。
- 模型可见的 `diagnostic` 只由固定模板生成：`WorkBuddy run failed (code: …; stage: …; http status?: …).`；不包含远端错误正文、提示、stderr、环境变量或令牌。

### 6.2 重试矩阵

| 操作 | 401 | 429 | 5xx | 超时/网络错误 | 说明 |
| --- | --- | --- | --- | --- | --- |
| OpenAPI `POST /tasks` | 有刷新配置则刷新一次后重试；否则 `AUTH_EXPIRED` | 退避重试（确定未创建） | **不重试** → `TASK_CREATE_AMBIGUOUS` | **不重试** → `TASK_CREATE_AMBIGUOUS` | 避免重复创建云端任务；`start()` 拒绝 |
| OpenAPI `GET /tasks/{id}` | 刷新一次 | 重试 | 重试 | 重试 | 幂等；也用于轮询终态与刷新 ACP token |
| OAuth `POST /token` | 不重试 → `AUTH_REFRESH_FAILED` | 不重试 | 不重试 | 不重试 | 由下一次 401 再触发 |
| ACP `initialize` / `session/load` | 断开重连，重新 `GET /tasks/{id}` 取新 ACP token | 重试 | 重试 | 重试 | 每次重连都先 `getFreshConnection` |
| ACP `session/prompt` | 视为**确定拒绝**，刷新 token 后可重发 | 确定拒绝，退避后重发 | **不重发**，按“可能已接受”恢复 | **不重发**，按“可能已接受”恢复 | 防止重复执行任务 |
| ACP SSE 断开 | 重连取新 token | 重连 | 重连 | 重连 | 不重发已接受提示；重连后 `session/load`，等待旧响应回放或任务终态 |
| Artifact `GET /api/session/artifacts` | 通过 `GET /tasks/{id}` 换新 ACP token 后重试一次 | 重试 | 重试 | 重试 | 404 视为“无 overview”，不报错 |
| `command` 运行 | — | — | — | 不重试 | 至多一次；退出码/协议/超时/取消按固定规则结算 |

补充：

- 业务码映射：`AUTH_MISSING`、`AUTH_EXPIRED`、`AUTH_FAILED`、`AUTH_REFRESH_FAILED`、`AUTH_FORBIDDEN`、`URL_NOT_ALLOWED`、`TASK_CREATE_AMBIGUOUS`、`TASK_CREATE_FAILED`、`TASK_NOT_READY`、`TASK_FAILED`、`TASK_ARCHIVED`、`TASK_DELETED`、`TASK_ENDED`、`TASK_TIMEOUT`、`RESULT_UNAVAILABLE`、`ACP_AUTH_EXPIRED`、`ACP_RATE_LIMITED`、`ACP_UPSTREAM_UNAVAILABLE`、`ACP_TRANSPORT_FAILED`、`ACP_RPC_ERROR`、`ACP_CONNECTION_CLOSED`、`ACP_PROTOCOL_ERROR`、`RESPONSE_TOO_LARGE`、`COMMAND_START_FAILED`、`COMMAND_FAILED`、`COMMAND_PROTOCOL_ERROR`、`CWD_INVALID`、`PROMPT_EMPTY`、`PROMPT_UNSUPPORTED`、`PROMPT_TOO_LARGE`、`CONFIG_INVALID`、`SUBAGENT_LIMIT_REACHED`、`QUEUE_TIMEOUT`、`MODEL_INVALID`、`MODEL_NOT_ALLOWED`、`LOCAL_CLI_NOT_FOUND`、`LOCAL_CLI_START_FAILED`、`LOCAL_CLI_FAILED`、`LOCAL_CLI_PROTOCOL_ERROR`、`ABORTED`、`INTERNAL`。
- 取消/释放：`dispose()` 幂等，触发后停止重试与轮询；若 ACP 会话已加载，会尽力用较短超时发送 `session/cancel`，然后关闭 SSE。
- 云端限制：WorkBuddy 公开 OpenAPI 没有“取消/删除云任务”接口。取消或超时后插件立即释放本地资源并返回 `aborted` / `TASK_TIMEOUT`，但云端任务可能继续运行；主 agent 不应把该任务当作已撤销。
- 进程级故障恢复不在范围内：DSH 进程重启后不会自动续跑已接受的外部任务（ACP 未提供可靠的跨进程恢复保证）。

## 7. 权限与安全边界

| 边界 | 措施 |
| --- | --- |
| 工具审批 | 默认 `deny`：对 ACP `session/request_permission` 一律回复 `{outcome:{outcome:'cancelled'}}`。`allow_once` 只在服务端明确提供 `kind: allow_once` 的选项时选择它，绝不选 `allow_always`。不向人类弹出审批 |
| ACP 客户端能力 | `clientCapabilities.fs.readTextFile=false`、`writeTextFile=false`；未实现终端、文件读写等扩展 |
| 其他服务端请求 | 除 `session/request_permission` 外一律返回 JSON-RPC `-32601 Method not found`；未知响应 ID 被忽略 |
| 网络目标 | API 与 ACP/artifact 分别使用主机白名单；只允许 HTTPS，显式拒绝 URL 中的用户名/口令；禁止重定向（`redirect: 'error'`），避免凭证被带到未授权主机。`allowInsecureLoopback` 仅用于本机开发/测试 |
| 凭证管理 | 配置只保存环境变量**名称**；令牌值在运行时读取，仅放在 `Authorization` 头。刷新令牌与访问令牌只保存在进程内存，不落盘、不进事件、不进日志、不进完成通知 |
| 子进程环境 | 命令模式不继承完整环境：仅 OS 基线变量 + `commandEnvPassthrough` 白名单；不传 `NODE_OPTIONS`、`DSH_*` 或 WorkBuddy 令牌，除非显式列出 |
| 输入输出边界 | 只接受文本提示；提示/信封字节上限、输出字节上限、REST/SSE 帧大小上限、stdout 总字节上限；超限即截断或失败 |
| 诊断脱敏 | 模型可见诊断只含固定代码/阶段/HTTP 状态/退出码；命令 stderr 不采集；远端 RPC 错误文本与 HTTP 响应正文不进入诊断 |
| 注入面 | 任务数据只走 stdin 或 JSON 字段，不拼进命令行；`commandShell` 默认关闭；`command`/`commandArgs` 属于受信任部署配置 |
| 信任边界 | WorkBuddy 云任务在 WorkBuddy 自己的沙箱中执行，插件不把 DSH 本地文件或工具权限交给它。命令桥接进程与 DSH 同机、同用户运行，部署者必须信任该可执行文件 |

## 8. 跨平台差异的屏蔽

- **云端模式与操作系统无关**：HTTP、SSE、JSON-RPC 和字节/UTF-8 处理均使用 Node.js 标准 API；路径、shell、进程组差异不进入业务层。
- **命令模式**：
  - stdin 传任务、stdout NDJSON、同时接受 LF 与 CRLF，并处理任意分片边界；
  - 工作目录直接使用 DSH 提供的绝对路径；无手写路径分隔符；
  - 环境变量按平台基线重建（Windows 使用 `Path`、`SystemRoot`、`ComSpec` 等，POSIX 使用 `PATH`、`HOME` 等）；
  - 终止进程树：POSIX 使用独立进程组（`SIGTERM` → 宽限后 `SIGKILL`）；Windows 使用 `taskkill /pid <pid> /T /F`；
  - 默认 `shell: false`；Windows 下 `.cmd`/`.bat` 可通过 `commandShell: true` 或显式 `cmd.exe /d /s /c` 启动。
- 开发测试环境为 Linux；Windows 分支未在真实 Windows 主机上执行验证。

## 9. 测试

```bash
npm install
npm test
```

当前结果：**46 个测试，46 通过，0 失败**（Node.js v24.22.1，`node --test`）。

| 测试文件 | 覆盖内容 |
| --- | --- |
| `test/cloud.test.js` | 通过本地 Mock WorkBuddy 服务走真实 HTTP/SSE/JSON-RPC：正常委派与默认拒绝权限、`allow_once`、ACP 401 刷新 token 后仅重发被拒提示、SSE 断开后不重发提示并通过任务状态 + overview 恢复、远端失败安全诊断、创建任务 502 不重试、OAuth 刷新且事件不泄露令牌、取消与 `dispose` 幂等 |
| `test/command.test.js` | stdout NDJSON 最终结果、stdin 信封、CRLF/分片、环境变量白名单、非零退出与 stderr 不泄露、非法 JSON、拒绝、进程树终止、超时、启动前拒绝 |
| `test/config.test.js` | 默认值、Schemastery 与 `resolveConfig` 一致性、范围/枚举/环境变量名/刷新配对校验、主机白名单与 URL 安全 |
| `test/core.test.js` | 插件入口与 `apply`、bundle patch 行、信封结构与上下文隔离、SSE 解析与大小限制、退避与重试策略、UTF-8 截断 |
| `test/limits.test.js` | 并发槽位排队与释放、排队超时/取消、总数上限与失败退还名额、模型优先级/label 前缀/白名单 |
| `test/local.test.js` | 本地 CLI 发现与缺失提示、`-p` 参数与 stdin 信封、JSON 输出映射、非零退出/非法输出/脱敏、超时与释放、跨平台 spawn 形式 |
| `test/helpers/mock-workbuddy.js` | Mock 服务实现：`/openapi/v2/tasks`、`/openapi/v2/tasks/{id}`、`/openapi/v2/token`、`/acp`（SSE + JSON-RPC）、`/api/session/artifacts` |
| `test/fixtures/fake-workbuddy-command.js` | 仅测试用的命令桥接参考实现 |

测试**未覆盖**：真实 WorkBuddy 账号与云端、真实 DSH 宿主 / `dsh plugin add` 加载链路、真实本地 WorkBuddy 客户端、Windows 进程终止、凭证轮换后的长时间运行、真实 OAuth 授权码流程。

## 10. 已知限制

- 外部子任务一次性执行，不支持向同一 WorkBuddy 任务追问；后续任务由 DSH 主 agent 再次委派。
- 不下载媒体 artifact，不读取计划/任务列表 artifact；只消费最终文本与 overview 摘要兜底。
- 不提供人工审批通道；`pending` 等人工输入会一直等到任务超时。
- 云端没有取消任务 API，取消/超时只保证本地及时结算与释放，不保证远端停止。
- ACP 断线恢复依赖服务端允许重新 `session/load`、能回放旧响应或提供 overview artifact；三者都不可用时返回 `RESULT_UNAVAILABLE`。
- 进程内状态与 OAuth 令牌不持久化；DSH 重启后不续跑外部任务。
- 插件实现按 DSH `0.3.0-rc.4` ～ `0.4.0-alpha.2` 的 provider 契约编写（两者 `registerProvider`、`SubagentProvider.start`、`dsh-tool-subagent` 的 `provider`/`toolName`/`maxDepth: provider-managed` 配置均一致；0.3.x 的 `SubagentCapabilities` 额外含 `outputSchema`，本插件不请求该能力，缺省等价于 `false`）。安装时 `engines.dsh` 会拒绝范围外的版本。升级 DSH 后请先运行测试并核对 `SubagentProvider` 契约。
- 本地模式（`transport: local`）依赖本机 WorkBuddy 桌面端已安装、已登录且其内置 CLI 可用；CLI 版本或参数变动时可通过 `localCommand` 指向兼容版本或切回 `cloud` / `command` 模式。
- `command` 模式需要自行提供并信任本机桥接程序；插件只包含测试用假实现。

## 参考

- DeepSeek Harness 子 agent 契约：`packages/subagent/subagent/README.md`、`packages/subagent/tool-subagent/README.md`、`docs/subsystems/subagent.md`
- DeepSeek Harness 插件打包：<https://deepseek-harness.github.io/deepseek-harness/en/develop/basic/publish>
- WorkBuddy OpenAPI（Cloud Task、ACP、Artifacts）：<https://open.workbuddy.cn/en/docs/openapi>
- 本地命令桥接协议：[docs/command-bridge.md](docs/command-bridge.md)
