# Paseo 0.19.1 源码对照

本次对照固定使用 GitHub `v0.19.1` 标签源码，下载到本机临时目录阅读，没有改动用户的 Paseo 仓库，也没有运行其服务或测试。代码阅读包含主流程和相关测试，但不等同于实际运行验证。

本文前半部分记录源码对照时的首版差异；文末“改造落实”记录后续已完成的调整。

上一轮是功能适配首版：发布说明、部分 Provider 和额度代码提供了参考，队列和交接主要按 PromptX 自有模型实现。不能说三项都已经按 Paseo 最新源码完整实现。尤其跨 Provider 当前是**新会话交接**，与 Paseo 的**同一会话切换**有实质差异。

## 1. 持久化消息队列

Paseo 的实现入口：

- [store.ts](https://github.com/getpaseo/paseo/blob/v0.19.1/packages/server/src/server/agent/agent-messages/store.ts)：队列持久化接口，包含排队、发送中、挂起、提升、撤回等操作。
- [sqlite-store.ts](https://github.com/getpaseo/paseo/blob/v0.19.1/packages/server/src/server/agent/agent-messages/internal/sqlite-store.ts)：SQLite 持久化与事务，按接收方维护单调递增序号。
- [delivery.ts](https://github.com/getpaseo/paseo/blob/v0.19.1/packages/server/src/server/agent/agent-messages/delivery.ts)：投递、运行中补充、暂停、启动恢复和完成确认。
- [durability.test.ts](https://github.com/getpaseo/paseo/blob/v0.19.1/packages/server/src/server/agent/agent-messages/durability.test.ts)：重启、崩溃、重复请求、开始轮次被拒绝和撤回等案例。

其关键流程为：先持久化，投递前标记 `dispatching`；Provider 接纳后先记录已投递，再移除队列记录。相同 ID 的请求还比较内容指纹，内容不同会拒绝。相同接收方的操作串行执行。

临时错误、超时或启动被拒绝时，消息返回原队列位置并挂起，等待用户后续操作。恢复发送中的消息时，读取历史确认实际是否送达；历史无法确认时，它倾向再次发送，优先避免丢消息。因此也不能把其崩溃恢复描述成无条件的“恰好执行一次”。

其投递器还区分 `queue / steer / interrupt`，可提升队列前缀、按边界批量合并消息；切换 Provider 的消息和部分命令单独投递。运行态变化会触发调度，不只靠周期扫描。

PromptX 现状与差异：

| 项目 | PromptX 当前处理 |
| --- | --- |
| Daemon 持久化、FIFO、发送中禁止编辑 | 已有 |
| 重复 ID 的内容冲突 | 本次补齐：复用 ID 但内容不同返回 409；编辑过的消息按现存内容校验 |
| 初始化失败保留队首 | 已有，暂停后手动继续 |
| 崩溃恢复 | 用本地 Turn 身份对账，不是查询 Provider 原生历史确认接收；创建过 Turn 的不确定投递不自动重放 |
| 调度 | 当前仍有每秒扫描；后续可改为事件触发为主、定时扫描兜底 |
| steer、提升、批量合并 | 尚未提供通用能力 |

最需要继续借鉴的是“本地创建轮次”和“Provider 确认接收”的区分；不能只凭本地有 Turn 就推断 Provider 已收到消息。

## 2. 用量和账户额度

Paseo 最新实现分成三层：

1. 轮次指标：Provider 将每次模型请求映射为 step，统一计算 tokens、缓存、费用、首字延迟、模型耗时和工具耗时等；关键统计缺项时避免把局部合计当成完整总数。
2. 账户额度来源：内置的 Usage Source 插件负责登录发现、账户识别、额度 API 和供应商字段映射。
3. 报告服务：按账户与登录输入缓存，合并并发查询；手动刷新可绕过缓存。运行时观察到的额度事件可合并进报告；查询失败可保留上次成功结果并退避重试。

源码：

- [turn-metrics.ts](https://github.com/getpaseo/paseo/blob/v0.19.1/packages/server/src/server/agent/providers/turn-metrics.ts)
- [usage-sources/index.ts](https://github.com/getpaseo/paseo/blob/v0.19.1/packages/server/src/server/plugins/usage-sources/index.ts)
- [Codex Usage Source](https://github.com/getpaseo/paseo/tree/v0.19.1/plugins/codex-usage-source)
- [Claude Usage Source](https://github.com/getpaseo/paseo/tree/v0.19.1/plugins/claude-usage-source)
- [Codex 运行时额度映射](https://github.com/getpaseo/paseo/blob/v0.19.1/packages/server/src/server/agent/providers/codex/rate-limit-usage.ts)
- [Claude 运行时额度映射](https://github.com/getpaseo/paseo/blob/v0.19.1/packages/server/src/server/agent/providers/claude/rate-limit-usage.ts)

Paseo 的 Codex 主动查询使用已有登录访问额度来源，并支持不同运行工具共享同一个 Codex 账户；同时接收 Codex 原生额度通知。Claude 也有登录来源识别、模型级额度、额外支出与实时额度事件处理。它不是只在弹窗里调用一次额度接口。

PromptX 当前采用独立 Codex Runtime 的原生额度 RPC，以及 Claude OAuth 查询。这个选择可以保留，不必为了相同界面复制整个插件系统。但目前按 Provider 缓存，没有完整账户维度、实时额度事件合并和上次成功结果展示；会话统计是“已上报数据小计”，不代表完整账单。

本次补齐了手动强制刷新：`GET /usage?refresh=1` 绕过 60 秒缓存，并保留并发合并；自动读取继续使用缓存。后续优先完善账户来源、实时事件和数据完整性，再扩展额度供应商。

## 3. 跨 Provider

Paseo 的实现入口：

- [agent-manager.ts](https://github.com/getpaseo/paseo/blob/v0.19.1/packages/server/src/server/agent/agent-manager.ts) 的 `switchAgentProviderUnlocked`。
- [provider-switch-turn.ts](https://github.com/getpaseo/paseo/blob/v0.19.1/packages/server/src/server/agent/provider-switch-turn.ts)：把切换与目标 Provider 的第一轮投递衔接，也支持排队的切换请求。
- [handoff-context.ts](https://github.com/getpaseo/paseo/blob/v0.19.1/packages/server/src/server/agent/provider-switch/handoff-context.ts)：有界交接上下文，结构化摘要和截断信息。
- [provider-switch.integration.test.ts](https://github.com/getpaseo/paseo/blob/v0.19.1/packages/server/src/server/agent/provider-switch/provider-switch.integration.test.ts)：启动失败、重启恢复、切换后第一轮失败、回退历史和并发保护等案例。

其流程是：

1. 校验目标 Provider 并创建目标原生会话，保留原会话到此步成功。
2. 再次确认空闲，取得独占切换预留，读取准确的当前历史。
3. 持久化切换意图，关闭旧连接，提交 `provider_switch` Timeline 标记。
4. 在同一个用户会话 ID 下注册目标原生会话，并保存之前的原生会话身份。
5. 把整理后的历史作为 `chat_history` 文本附件注入目标第一轮，用户消息的显示正文仍保持干净。
6. 区分“切换未提交”和“切换已提交但第一轮失败”，分别处理清理和恢复；已提交后的发送失败不会假装切回原 Provider。

交接上下文默认限制最近 80 条投影记录，再按字符预算从最近记录向前选择；超长的单条消息保留首尾并标注截断。它会选择性保留工具活动摘要和之前的切换记录，不是把原始全部工具输出直接拼进去。

PromptX 目前创建另一条 Task，由用户编辑的文本承担上下文传递。要做到 Paseo 同样的体验，需要继续调整：

- Task 保持稳定，但能关联多个按顺序使用的 Provider Session，并明确当前活跃 Session。
- Turn、原生历史身份与对账状态按 Provider Session 隔离；旧 Provider 的同步不能覆盖其他 Provider 的记录。
- Timeline 增加切换标记，持久化切换意图和恢复状态。
- 目标初始化成功后再提交切换；切换后的首轮发送与队列接纳边界协调。
- 交接上下文与用户本轮指令分离，支持预算、截断说明和失败后再次注入。

这属于会话管理层改造，不能仅修改 `provider_id` 或替换下拉框来完成。本次源码对照没有把现有交接接口伪装成同会话切换，也没有修改这一数据模型。

## 本次落实

- 修复队列重复 ID 的内容冲突校验，并加入相关回归断言。
- 修复手动刷新额度仍读取缓存的问题，增加缓存绕过与并发刷新测试。
- 保留此前修复的弹窗高度与内容滚动约束。
- 明确当前跨 Provider 是交接首版，完整同会话切换仍未实现。

## 改造落实

后续已按上述流程实施：稳定会话下记录多个 Provider Session；切换标记、活跃身份、上下文和首条消息原子提交；初始化失败保留原连接；已提交后的首轮失败保留目标状态。历史对账和子任务按 Session 隔离，旧连接事件受当前运行时身份检查约束。

队列新增 Provider 接纳状态，恢复时按来源匹配的完整原生历史核实，不确定则保留挂起；使用状态事件调度和低频周期兜底。额度接入实时窗口合并、登录输入隔离、失败保留上次结果、逐指标数据覆盖率。

这些是按 PromptX 现有模型实现的对应能力，没有引入 Paseo 插件系统，也未加入通用 steer、队列批量合并或跨 Provider 排队切换。详细当前行为以 [会话连续性说明](session-continuity.md) 为准。
