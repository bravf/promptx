# PromptX V2 架构基线

状态：当前实现基线
技术栈：JavaScript、Node.js、Fastify、Vue 3、SQLite

## 1. 产品与边界

V2 是独立版本，不读取或迁移 V1 的任务、文档、Run 和数据库，也不保留旧 Server/Runner 双进程架构。

```text
Project（工作区）
  -> Task（会话）
    -> Execution Environment
    -> Agent Session
    -> Turn
    -> Timeline Row
```

- Project 对应一个规范化的项目根目录。
- 同一 Project 可包含多个 Task；每个 Task 绑定一个 Execution Environment 和稳定的 Agent 控制记录，可按时间顺序包含多个 Provider Session，任一时刻只有一个活跃。
- Turn 表示一次用户提交。
- Timeline 和附件归属于 Task，是跨 Provider 的规范化历史与实时事件视图。

V2 当前不包含账号、团队权限、任务自动化、公开分享、Raw 导出或交互式 Provider 权限确认。

## 2. 进程结构

```text
本机 Web / 远程 H5
        |
        | REST + SSE
        v
PromptX Daemon
  |- AgentManager
  |- ProviderRegistry
  |- TimelineStore / SyncCoordinator
  |- Workspace inspection
  |- SQLite
  `- RelayService
        |
        | WSS + E2EE
        v
公共 Relay Server
```

Daemon 是执行环境文件、Provider Runtime、Turn 并发和 SQLite 的唯一所有者。Relay Server 位于 `packages/relay/src/server.js`，只负责静态 Web 和密文 WebSocket 转发，不保存 Provider 状态，不解析业务请求。

## 3. 代码所有权

- `apps/daemon/src/agent`：Provider、Runtime、会话导入和历史对账。
- `apps/daemon/src/db`：SQLite Schema 与 Repository。
- `apps/daemon/src/timeline`：Timeline 写入和窗口分页。
- `apps/daemon/src/workspaces`：目录搜索、文件读取和 Git 检查。
- `apps/daemon/src/api`：REST 与 SSE。
- `apps/daemon/src/relay`：Daemon 端 E2EE 隧道。
- `apps/web`：Vue 工作台、移动端 History 和本地内存缓存。
- `packages/protocol`：Zod Schema 与 Timeline 投影。
- `packages/relay`：配对、加密、重放保护和公网 Relay Server。
- `packages/shared`：跨进程日志工具。

## 4. 数据模型

SQLite 默认位于 `~/.promptx/data/promptx-v2.sqlite`，启用 foreign keys、WAL 和 5 秒 busy timeout。

核心表：

- `projects`：项目根目录、显示名称、默认分支与最近打开时间。
- `execution_environments`：Task 的执行目录、Worktree、分支、归属和可用状态。
- `tasks`：会话标题、生命周期、Timeline epoch 和递增序号。
- `agent_sessions`：当前 Provider、原生句柄、生命周期和模型配置，每个 Task 只能有一个稳定控制记录。
- `provider_sessions`：保存历次原生 Session、配置、上下文和历史对账状态，由 `active_provider_session_id` 选择当前项。
- `provider_switches`：切换请求去重、原生 Session 关系与第一轮指令。
- `task_assets`：Task 附件元数据与受控存储路径。
- `agent_turns`：Task 内的客户端幂等 ID、原生 Turn ID、状态、用量和时间。
- `agent_timeline_rows`：Task 内递增 seq、标准 item 和可选 Provider message ID。
- `agent_timeline_sync_state`：Task 的 Provider source、revision manifest 和最近同步时间。

同一 Task 通过 SQLite 唯一索引最多保留一个 `queued` 或 `running` Turn，待发消息独立保存在 `pending_messages`。删除 Project 或 Task 时由外键级联清理业务数据。数据库使用 `user_version` 检查模型版本，当前 v16 支持 v7 起的已有增量迁移；更早或不兼容模型仍需手动处理。

## 5. Provider

当前 Provider：

- Codex：Codex app-server。
- Claude：Claude Agent SDK 与本地历史 JSONL。
- Kimi：通用 ACP Runtime，命令为 `kimi acp`，历史来自本地 wire JSONL。
- Grok：同一套 ACP Runtime，命令为 `grok agent --always-approve --no-leader stdio`，历史来自 `~/.grok/sessions/**/updates.jsonl`。

ACP Provider 通过 `createAcpProvider()` 注册命令、参数、明确的能力声明、历史适配器和可选扩展通知转换函数。Runtime 负责连接与会话生命周期，`acpEvents.js` 的纯函数统一实时与历史的标准工具事件转换。Grok 的扩展通知仅识别 `_x.ai/session/update`；其日志轮次边界和 prompt 元数据由 `grokHistorySnapshot.js` 解释，不作为通用 ACP 存储格式。

ACP 可选能力默认关闭。恢复与图片输入还需通过初始化握手确认；模型和思考选项以本次会话返回为准，不沿用上次连接的能力列表。协商后的能力写入 Agent Session。四个 Provider 均通过 `listHistorySessions` 提供扫描入口，导入服务只负责缓存、筛选和导入流程。

`native_handle_json` 只保存恢复原生会话所需的最小句柄。`native_source_id` 用于同一 Provider 原生会话的导入去重。SDK 对象、子进程、AbortController、密钥和认证信息不得持久化。

会话导入先扫描 Provider 本地历史，使用 5 秒快照缓存并合并并发扫描。列表按最近活动时间排序，标题、目录、Session ID 和消息预览均参与搜索。首次导入会创建 Project、Task、Execution Environment 和 Agent Session；若 Session 创建或历史同步失败，整组新记录会回滚。

## 6. Turn 与 Timeline

Turn 状态：

```text
queued -> running -> completed
                  -> failed
                  -> canceled
```

客户端生成 `clientMessageId`，重复提交复用原 Turn。输入框通过持久化队列提交消息，Agent 正在运行或等待后台任务时保留待发消息，空闲后串行创建 Turn。失败、取消和重启中断的运行会暂停队列。详见[会话连续性说明](session-continuity.md)。

Timeline Row 使用 Task 内严格递增的 `seq`。`item.type` 由 `packages/protocol/src/timeline.js` 定义，包括用户消息、思考、助手消息、工具、Todo、系统提示和错误。

读取策略：

- `tail`：首次进入只读末尾窗口。
- `before`：向前加载历史，不触发 Provider 同步。
- `after`：SSE 重连后补齐增量。
- epoch 失效或出现序列缺口时返回 `reset=true` 和最新尾页。

前端为最近访问的 Task 保存固定数量的内存 Timeline 快照。首次进入显示骨架；切回缓存 Task 时立即展示旧内容并后台同步；局部操作使用局部 loading。草稿只存在当前页面内存中，不写 storage，也不同步多端。

## 7. 历史对账

`TimelineSyncCoordinator` 合并同一 Task 的并发同步请求；同步进行中再次触发时最多补跑一次。

`HistoryReconciler` 根据 Provider revision、原生 Turn ID、客户端消息 ID 和规范化用户文本进行匹配：

- 仅尾部新增时 append。
- 中间插入、Provider rewind 或顺序变化时 rebuild 并切换 epoch。
- 保留本地已有的丰富实时工具过程，避免被稀疏历史快照覆盖。
- 事务写入使用 `expectedNextSeq` 校验；读取期间 Timeline 变化时丢弃旧计划并重试。

Provider 历史中的“未结束 Turn”可能来自客户端异常退出，不能单独用作跨客户端全局运行锁。当前运行态以本 Daemon 管理的 Runtime 和持久 Agent 生命周期为准。

## 8. 文件与 Diff

- 所有路径先按 Task 的 Execution Environment 执行目录解析，并拒绝 `..` 与越界符号链接。
- 文件预览区分文本、图片、二进制和超大文件。
- Git Diff 使用子进程流式读取，staged 与 unstaged 并行执行。
- 单个 Diff 最多保留 2 MiB 或 8000 行，超过限制立即终止 Git 子进程并返回 `truncated=true`。

## 9. API

公共前缀为 `/api/v2`。当前主要接口：

```text
GET    /health
GET    /providers
GET    /directories/search
GET    /import/sessions
POST   /import/sessions

GET    /projects
POST   /projects
GET    /projects/:projectId
PATCH  /projects/:projectId
DELETE /projects/:projectId
GET    /projects/:projectId/tasks
POST   /projects/:projectId/tasks

GET    /tasks/:taskId
DELETE /tasks/:taskId
GET    /tasks/:taskId/environment
GET    /tasks/:taskId/agent
GET    /tasks/:taskId/control
PATCH  /tasks/:taskId/settings
GET    /tasks/:taskId/turns
POST   /tasks/:taskId/turns
POST   /tasks/:taskId/cancel
POST   /tasks/:taskId/archive
POST   /tasks/:taskId/attention/clear
GET    /tasks/:taskId/timeline
POST   /tasks/:taskId/timeline/sync
GET    /tasks/:taskId/files
GET    /tasks/:taskId/file
GET    /tasks/:taskId/file/content
GET    /tasks/:taskId/git/status
GET    /tasks/:taskId/git/diff
GET    /tasks/:taskId/git/commits
POST   /tasks/:taskId/git/commit
POST   /tasks/:taskId/git/push
POST   /tasks/:taskId/git/merge
POST   /tasks/:taskId/assets
POST   /tasks/:taskId/environment/reconcile
POST   /tasks/:taskId/environment/rebind
POST   /tasks/:taskId/copy
GET    /tasks/:taskId/events
GET    /assets/:assetId/content
GET    /events

GET    /relay/config
PUT    /relay/config
GET    /relay/status
POST   /relay/reconnect
POST   /relay/identity/reset
```

SSE 每 15 秒发送 heartbeat。断开 SSE 不会取消正在执行的 Turn。

## 10. 安全基线

- Daemon 默认监听 `127.0.0.1:4001`。
- API 拒绝未授权浏览器 Origin；默认允许正式本机地址和 Vite 5173/5174，可通过 `PROMPTX_ALLOWED_ORIGINS` 增加明确 Origin。
- Relay 内部转发剥离浏览器 Origin、Cookie 和 Authorization，再添加内部标识头。
- Relay 使用 Curve25519 + NaCl 建立每连接共享密钥，并使用固定容量 nonce 窗口拒绝重放。
- Relay 身份私钥保存在权限为 `0600` 的本机文件中；完整配对链接视同凭证。
- 公网 Relay 设置帧大小、连接数、等待缓冲、握手、心跳、空闲和频率限制。

## 11. 验证基线

提交前至少执行：

```bash
pnpm test
pnpm build
pnpm test:e2e
pnpm release:check
```

移动端回归至少覆盖进入 Timeline、无横向溢出、浏览器返回工作区列表，以及设置全屏弹层的打开与返回。
