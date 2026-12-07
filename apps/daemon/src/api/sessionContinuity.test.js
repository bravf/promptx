import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { createApp } from '../app.js'
import { ProviderRegistry } from '../agent/providerRegistry.js'
import { openDatabase } from '../db/database.js'

async function fixture(t, options = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'promptx-continuity-')))
  const runtimes = [], deliveries = [], steers = [], forks = []
  let rejectNext = false
  let failTargetSend = false
  let targetGate
  const registry = new ProviderRegistry(['codex', 'claude', 'grok', 'pi'].map(id => ({
    id, label: id, capabilities: {}, async forkSession({ nativeHandle, reply, beforeNativeFork }) {
      beforeNativeFork()
      forks.push(reply.messageId)
      assert.deepEqual(nativeHandle, { threadId: 'source' })
      if (reply.messageId === 'first-answer') assert.equal(reply.text, '第一条回复')
      return { nativeHandle: { threadId: 'child-' + reply.messageId }, inheritedTurnIds: ['first-native'] }
    }, createRuntime({ nativeHandle }) {
      const runtime = new EventEmitter()
      runtime.sessionId = `native-${id}-${runtimes.length}`
      if (id === 'codex') runtime.threadId = nativeHandle?.threadId || runtime.sessionId
      runtime.getControlState = async () => ({ models: [], reasoningEfforts: [], currentModelId: '', currentReasoningEffort: '', contextUsage: null })
      runtime.readHistorySnapshot = async () => ({ status: 'unsupported' })
      runtime.prepareTurn = async () => { if (targetGate && id !== 'codex') await targetGate; if (rejectNext) { rejectNext = false; throw new Error('临时断线') }; runtime.emit('handle', id === 'codex' ? { threadId: runtime.threadId } : { sessionId: runtime.sessionId }) }
      runtime.startTurn = async (content, runId) => { if (failTargetSend && id === 'claude') throw new Error('目标发送失败'); deliveries.push({ id, content, runId }); runtime.runId = runId; return { deliveryAccepted: true } }
      if (id !== 'grok') runtime.steerTurn = async (content, clientMessageId, expectedTurnId) => {
        if (runtime.runId !== expectedTurnId) return false
        steers.push({ id, content, clientMessageId, expectedTurnId })
        return true
      }
      runtime.readQuota = async () => ({ status: 'available', windows: [{ label: '5 小时', usedPercent: 42, resetsAt: null }] })
      runtime.cancel = async () => runtime.emit('turnCanceled', { runId: runtime.runId })
      runtime.close = () => { runtime.closed = true }
      runtimes.push(runtime)
      return runtime
    },
  })))
  const databasePath = path.join(root, 'test.sqlite')
  const appOptions = { databasePath, assetsDir: path.join(root, 'uploads'), providerRegistry: registry,
    logger: false, webRoot: false, relay: false, ...options,
    relayOptions: { configPath: path.join(root, 'relay.json'), identityPath: path.join(root, 'identity.json') } }
  let app = await createApp(appOptions)
  t.after(async () => { await app.close(); fs.rmSync(root, { recursive: true, force: true }) })
  const repo = app.sqliteRepository
  const project = repo.createProject({ repositoryRoot: root })
  function createTask(providerId = 'codex') {
    const environment = repo.createEnvironment({ cwd: root, repositoryRoot: root, kind: 'local' })
    const task = repo.createTask({ projectId: project.id, environmentId: environment.id, title: '原会话' })
    repo.createAgent(task.id, { providerId })
    return task
  }
  const task = createTask()
  const request = (method, suffix, payload, taskId = task.id) => app.inject({ method, url: `/api/v2/tasks/${taskId}/${suffix}`, ...(payload === undefined ? {} : { payload }) })
  const enqueue = (id, text = id) => request('POST', 'queue', { clientMessageId: id, content: [{ type: 'text', text }] })
  const settle = () => new Promise(resolve => setTimeout(resolve, 20))
  return { root, task, repo, runtimes, deliveries, steers, forks, createTask, request, enqueue, settle,
    get app() { return app }, holdTarget() { let release; targetGate = new Promise(resolve => { release = resolve }); return release }, failTarget() { failTargetSend = true }, reject() { rejectNext = true },
    async restart() { await app.close(); app = await createApp(appOptions); return app },
    async sweep() { app.messageQueue.sweep(); await settle() }, databasePath }
}

test('队列按顺序投递，重复提交幂等；编辑冲突和删除发送中消息被拒绝', async t => {
  const f = await fixture(t)
  assert.equal((await f.enqueue('first')).statusCode, 202)
  await f.settle()
  await f.enqueue('first')
  assert.equal((await f.enqueue('first', '不同内容')).statusCode, 409)
  await f.enqueue('second')
  await f.enqueue('third')
  assert.equal(f.deliveries.length, 1)
  const queue = (await f.request('GET', 'queue')).json().queue
  assert.equal(queue.messages.length, 2)
  const second = queue.messages[0]
  assert.equal((await f.request('PATCH', `queue/${second.id}`, { revision: second.revision, content: [{ type: 'text', text: '编辑后的内容' }] })).statusCode, 200)
  assert.equal((await f.request('PATCH', `queue/${second.id}`, { revision: second.revision, content: [{ type: 'text', text: '旧内容' }] })).statusCode, 409)
  const third = queue.messages[1]
  assert.equal((await f.request('DELETE', `queue/${third.id}`)).statusCode, 200)
  f.runtimes[0].emit('turnCompleted', { runId: 'first', usage: { input_tokens: 10 } })
  await f.sweep()
  assert.deepEqual(f.deliveries.map(delivery => delivery.runId), ['first', 'second'])
  assert.equal(f.deliveries[1].content[0].text, '编辑后的内容')
  assert.equal((await f.enqueue('second', '编辑后的内容')).json().message.status, 'sent')
})

test('队列刷新与 Daemon 重启后保留，暂停状态和附件仍在', async t => {
  const f = await fixture(t)
  await f.request('PATCH', 'queue', { paused: true })
  const asset = f.repo.createAsset(f.task.id, { name: 'note.txt', mimeType: 'text/plain', size: 4, sha256: 'hash', storagePath: path.join(f.root, 'note.txt') })
  fs.writeFileSync(asset.storagePath, 'note')
  await f.request('POST', 'queue', { clientMessageId: 'persist', content: [{ type: 'text', text: '带附件继续' }, { type: 'file', assetId: asset.id, name: asset.name, mimeType: asset.mimeType, size: asset.size }] })
  const before = (await f.request('GET', 'queue')).json()
  await f.restart()
  assert.deepEqual((await f.request('GET', 'queue')).json(), before)
  assert.equal(f.deliveries.length, 0)
  await f.request('PATCH', 'queue', { paused: false })
  await f.settle()
  assert.equal(f.deliveries.length, 1)
  assert.equal(f.deliveries[0].content[1].absolutePath, asset.storagePath)
})

test('取消暂停后续消息；初始化失败保留队首，手动继续后重试', async t => {
  const f = await fixture(t)
  f.reject()
  await f.enqueue('retry')
  await f.settle()
  let queue = (await f.request('GET', 'queue')).json().queue
  assert.equal(queue.paused, true)
  assert.equal(queue.messages[0].status, 'failed')
  await f.request('PATCH', 'queue', { paused: false })
  await f.settle()
  await f.enqueue('later')
  await f.request('POST', 'cancel')
  await f.sweep()
  queue = (await f.request('GET', 'queue')).json().queue
  assert.equal(queue.paused, true)
  assert.equal(queue.messages.length, 1)
  assert.deepEqual(f.deliveries.map(delivery => delivery.runId), ['retry'])
})

test('暂停当前 Turn 后直接发送续接消息会立即启动，已有队列保持在后面', async t => {
  const f = await fixture(t)
  await f.enqueue('before-stop', '先停下来')
  await f.settle()
  await f.enqueue('pending-before-stop', '稍后再发')
  await f.request('POST', 'cancel')
  await f.settle()
  assert.equal((await f.request('GET', 'queue')).json().queue.paused, true)

  await f.request('POST', 'queue', { clientMessageId: 'continue', content: [{ type: 'text', text: '继续' }], behavior: 'steer' })
  await f.settle()

  assert.deepEqual(f.deliveries.map(delivery => delivery.runId), ['before-stop', 'continue'])
  assert.equal((await f.request('GET', 'queue')).json().queue.paused, false)
  assert.equal((await f.request('GET', 'queue')).json().queue.messages[0].clientMessageId, 'pending-before-stop')
})

test('Codex、Claude 和 Pi 的 steer 输入加入当前 Turn，Grok ACP 默认转为打断重开', async t => {
  const f = await fixture(t)
  await f.enqueue('codex-running')
  await f.settle()
  const asset = f.repo.createAsset(f.task.id, { name: 'note.txt', mimeType: 'text/plain', size: 1, sha256: 'hash', storagePath: path.join(f.root, 'note.txt') })
  const steerInput = { clientMessageId: 'codex-steer', content: [{ type: 'file', assetId: asset.id, name: asset.name, mimeType: asset.mimeType, size: asset.size }], behavior: 'steer' }
  assert.equal((await f.request('POST', 'queue', steerInput)).statusCode, 202)
  assert.equal(f.deliveries.length, 1)
  assert.equal(f.steers[0].content[0].absolutePath, asset.storagePath)
  assert.equal(f.steers[0].expectedTurnId, 'codex-running')
  assert.equal(f.repo.listTurns(f.task.id).length, 1)

  for (const providerId of ['claude', 'pi']) {
    const task = f.createTask(providerId)
    await f.request('POST', 'queue', { clientMessageId: `${providerId}-running`, content: [{ type: 'text', text: '当前任务' }] }, task.id)
    await f.settle()
    const response = await f.request('POST', 'queue', {
      clientMessageId: `${providerId}-steer`, content: [{ type: 'text', text: `补充 ${providerId} 指令` }], behavior: 'steer',
    }, task.id)
    assert.equal(response.statusCode, 202)
    assert.equal(f.repo.listTurns(task.id).length, 1)
  }

  const grokTask = f.createTask('grok')
  await f.request('POST', 'queue', { clientMessageId: 'grok-running', content: [{ type: 'text', text: '当前任务' }] }, grokTask.id)
  await f.settle()
  const grokResponse = await f.request('POST', 'queue', {
    clientMessageId: 'grok-steer', content: [{ type: 'text', text: '补充 Grok 指令' }], behavior: 'steer',
  }, grokTask.id)
  assert.equal(grokResponse.statusCode, 202)
  const grokTurns = f.repo.listTurns(grokTask.id)
  assert.equal(grokTurns.length, 2)
  assert.equal(grokTurns.find(turn => turn.clientMessageId === 'grok-running').status, 'canceled')
  assert.equal(grokTurns.find(turn => turn.clientMessageId === 'grok-steer').status, 'running')
})

test('运行中的显式 interrupt 立即替换当前 Turn，保留已排队消息到新 Turn 后', async t => {
  const f = await fixture(t)
  await f.enqueue('running', '当前任务')
  await f.settle()
  await f.enqueue('waiting', '排队任务')
  f.runtimes[0].cancel = async () => {
    setTimeout(() => f.runtimes[0].emit('turnCanceled', { runId: 'running' }), 20)
  }
  const response = await f.request('POST', 'queue', {
    clientMessageId: 'replacement', content: [{ type: 'text', text: '打断并重开' }], behavior: 'interrupt',
  })
  assert.equal(response.statusCode, 202)
  assert.deepEqual(f.deliveries.map(delivery => delivery.runId), ['running', 'replacement'])
  assert.equal((await f.request('GET', 'queue')).json().queue.messages[0].clientMessageId, 'waiting')
  f.runtimes[0].emit('turnCompleted', { runId: 'replacement' })
  await f.sweep()
  assert.deepEqual(f.deliveries.map(delivery => delivery.runId), ['running', 'replacement', 'waiting'])
})

test('拒绝跨会话附件、空消息、无效输入和归档会话入队', async t => {
  const f = await fixture(t)
  const other = f.createTask()
  const asset = f.repo.createAsset(other.id, { name: 'private.png', mimeType: 'image/png', size: 1, sha256: 'hash', storagePath: path.join(f.root, 'private.png') })
  const response = await f.request('POST', 'queue', { clientMessageId: 'bad', content: [{ type: 'image', assetId: asset.id, name: asset.name, mimeType: asset.mimeType, size: 1 }] })
  assert.equal(response.statusCode, 400)
  assert.equal((await f.enqueue('empty', '  ')).statusCode, 400)
  assert.equal((await f.request('PATCH', 'queue', { paused: 'false' })).statusCode, 400)
  f.repo.archiveTask(f.task.id)
  assert.equal((await f.enqueue('archived')).statusCode, 409)
})

test('同一会话切换 Provider，保留历史及目录，交接上下文独立于用户正文，重复请求幂等', async t => {
  const f = await fixture(t)
  f.repo.appendTimeline(f.task.id, null, { type: 'user_message', content: [{ type: 'text', text: '修复登录' }] })
  f.repo.appendTimeline(f.task.id, null, { type: 'assistant_message', messageId: 'answer', text: '方案：调整回调。', phase: 'final_answer' })
  f.repo.appendTimeline(f.task.id, null, { type: 'reasoning', text: '内部推理不要交接' })
  const preview = (await f.request('GET', 'provider-switch')).json()
  assert.equal(preview.summary.includedItems, 2)
  assert.match(preview.text, /接续当前会话/)
  assert.match(preview.context, /方案：调整回调/)
  assert.doesNotMatch(preview.context, /内部推理/)
  const original = f.repo.getTaskAgent(f.task.id)
  const manager = f.app.messageQueue.agentManager
  const otherId = f.repo.getTaskAgent(f.createTask().id).id
  manager.toolOwners.set(otherId + ':early-call', 'previous-turn')
  const input = { providerId: 'claude', clientMessageId: 'switch-once', text: '按方案实现' }
  const response = await f.request('POST', 'provider-switch', input)
  assert.equal(response.statusCode, 202, response.body)
  const result = response.json()
  assert.equal(result.task.id, f.task.id)
  assert.equal(result.agent.id, original.id)
  assert.equal(manager.toolOwners.get(otherId + ':early-call'), 'previous-turn')
  assert.notEqual(result.agent.providerSessionId, original.providerSessionId)
  assert.equal(result.agent.providerId, 'claude')
  assert.equal(result.environment.cwd, f.root)
  assert.equal(f.repo.listTasks(f.task.projectId).length, 2)
  assert.equal((await f.request('POST', 'provider-switch', input)).json().task.id, f.task.id)
  assert.equal((await f.request('POST', 'provider-switch', { ...input, text: '更改内容' })).statusCode, 409)
  await f.sweep()
  const delivery = f.deliveries.find(item => item.id === 'claude')
  assert.match(delivery.content[0].text, /方案：调整回调/)
  assert.doesNotMatch(delivery.content[0].text, /内部推理/)
  assert.equal(delivery.content[1].text, '按方案实现')
  const rows = f.repo.listTimelineRows(f.task.id)
  assert.equal(rows.filter(row => row.item.type === 'provider_switch').length, 1)
  assert.equal(rows.filter(row => row.item.type === 'user_message').at(-1).item.content[0].text, '按方案实现')
  assert.equal(f.repo.listProviderSessions(original.id).length, 2)
})

test('运行中和仍有待发消息时拒绝交接；不支持的 Provider 不创建孤立记录', async t => {
  const f = await fixture(t)
  const input = { providerId: 'claude', clientMessageId: 'handoff', text: '继续工作' }
  await f.enqueue('running')
  await f.settle()
  assert.equal((await f.request('POST', 'handoff', input)).statusCode, 409)
  f.runtimes[0].emit('turnCompleted', { runId: 'running' })
  await f.request('PATCH', 'queue', { paused: true })
  await f.enqueue('pending')
  assert.equal((await f.request('POST', 'handoff', input)).statusCode, 409)
  const queue = (await f.request('GET', 'queue')).json().queue
  await f.request('DELETE', `queue/${queue.messages[0].id}`)
  assert.equal((await f.request('POST', 'handoff', { ...input, providerId: 'unknown' })).statusCode, 400)
  assert.equal(f.repo.listTasks(f.task.projectId).length, 1)
})

test('用量汇总保留缺失值与真实零值，额度缓存不覆盖调用统计', async t => {
  const f = await fixture(t)
  await f.enqueue('usage')
  await f.settle()
  f.runtimes[0].emit('turnCompleted', { runId: 'usage', usage: { input_tokens: 100, output_tokens: 0, total_cost_usd: 0.02 } })
  const response = await f.request('GET', 'usage')
  assert.equal(response.statusCode, 200, response.body)
  const usage = response.json().usage
  assert.equal(usage.totals.inputTokens, 100)
  assert.equal(usage.totals.outputTokens, 0)
  assert.equal(usage.totals.cacheReadTokens, null)
  assert.equal(usage.totals.costUsd, 0.02)
  assert.equal(usage.quota.windows[0].usedPercent, 42)
  const other = f.createTask('pi')
  assert.equal((await f.request('GET', 'usage', undefined, other.id)).json().usage.quota.status, 'unsupported')
})

test('投递中崩溃的消息按 Turn 幂等身份恢复，已接受的轮次不会重放', async t => {
  const f = await fixture(t)
  await f.request('PATCH', 'queue', { paused: true })
  const response = await f.enqueue('crash')
  const message = response.json().message
  const accepted = f.repo.createTurn(f.task.id, 'crash')
  f.repo.updateTurn(accepted.id, { deliveryState: 'accepted' })
  const db = openDatabase(f.databasePath)
  db.prepare("UPDATE pending_messages SET status = 'dispatching' WHERE id = ?").run(message.id)
  db.close()
  await f.restart()
  assert.equal((await f.request('GET', 'queue')).json().queue.messages.length, 0)
  assert.equal(f.deliveries.length, 0)
  assert.equal((await f.request('GET', 'queue')).json().queue.paused, true)
})

test('重启后已记录的追加消息出队，投递结果未知的追加消息等待人工处理', async t => {
  const f = await fixture(t)
  await f.request('PATCH', 'queue', { paused: true })
  await f.enqueue('recorded')
  await f.enqueue('uncertain')
  f.repo.appendTimeline(f.task.id, null, { type: 'user_message', clientMessageId: 'recorded', content: [{ type: 'text', text: 'recorded' }] })
  const db = openDatabase(f.databasePath)
  db.prepare("UPDATE pending_messages SET status = 'dispatching', steer_attempt = 1").run()
  db.close()
  await f.restart()
  await f.request('PATCH', 'queue', { paused: false })
  await f.sweep()
  const messages = (await f.request('GET', 'queue')).json().queue.messages
  assert.deepEqual(messages.map(message => [message.clientMessageId, message.status]), [['uncertain', 'failed']])
  assert.equal(f.deliveries.length, 0)
})

test('交接仍引用托管 Worktree 时拒绝清理，即使强制清理也不能删除目录', async t => {
  const f = await fixture(t)
  const other = f.createTask('claude')
  f.repo.rebindEnvironment(f.task.environmentId, { cwd: f.root, repositoryRoot: f.root, kind: 'worktree', ownership: 'promptx', worktreePath: f.root })
  f.repo.archiveTask(f.task.id)
  const result = await f.request('POST', 'environment/remove-worktree', { force: true })
  assert.equal(result.statusCode, 409, result.body)
  assert.equal(result.json().error, 'worktree_in_use')
  assert.equal(fs.existsSync(f.root), true)
  assert.equal(f.repo.getTask(other.id).lifecycle, 'active')
})

test('目标初始化失败保留原 Provider 与连接，不留下切换标记和孤立 Session', async t => {
  const f = await fixture(t)
  await f.enqueue('source')
  await f.settle()
  const runtime = f.runtimes[0]
  runtime.emit('turnCompleted', { runId: 'source' })
  const before = f.repo.getTaskAgent(f.task.id)
  f.reject()
  const response = await f.request('POST', 'provider-switch', { providerId: 'claude', clientMessageId: 'bad-switch', text: '继续' })
  assert.equal(response.statusCode, 500)
  assert.equal(f.repo.getTaskAgent(f.task.id).providerSessionId, before.providerSessionId)
  assert.equal(runtime.closed, undefined)
  assert.equal(f.runtimes.at(-1).closed, true)
  assert.equal(f.repo.listProviderSessions(before.id).length, 1)
  assert.equal(f.repo.listTimelineRows(f.task.id).some(row => row.item.type === 'provider_switch'), false)
  assert.equal((await f.enqueue('source-again')).statusCode, 202)
  await f.settle()
  assert.equal(f.deliveries.at(-1).id, 'codex')
})

test('切换后原生历史重建只修改当前 Session，保留之前的回复、切换标记和干净用户正文', async t => {
  const f = await fixture(t)
  await f.enqueue('old', '旧需求')
  await f.settle()
  const oldRuntime = f.runtimes[0]
  oldRuntime.emit('timeline', { type: 'assistant_message', messageId: 'same-id', phase: 'final_answer', text: '原 Provider 回复' })
  oldRuntime.emit('turnCompleted', { runId: 'old' })
  const oldAgent = f.repo.getTaskAgent(f.task.id)
  const response = await f.request('POST', 'provider-switch', { providerId: 'claude', clientMessageId: 'new', text: '新指令' })
  assert.equal(response.statusCode, 202, response.body)
  await f.sweep()
  const target = f.runtimes.at(-1)
  target.emit('timeline', { type: 'assistant_message', messageId: 'same-id', phase: 'final_answer', text: '实时新回复' })
  target.emit('turnCompleted', { runId: 'new' })
  const context = f.repo.getProviderSession(f.repo.getTaskAgent(f.task.id).providerSessionId).pendingContext
  target.readHistorySnapshot = async () => ({ sourceId: target.sessionId, revision: 'history-v1', completeness: 'full', turns: [{
    sourceTurnId: 'native-turn-1', status: 'completed', startedAt: new Date().toISOString(), items: [
      { providerMessageId: 'native-user', item: { type: 'user_message', clientMessageId: 'new', content: [{ type: 'text', text: context.text + '\n\n新指令' }] } },
      { providerMessageId: 'same-id', item: { type: 'assistant_message', messageId: 'same-id', phase: 'final_answer', text: '实时新回复' } },
    ],
  }] })
  let sync = await f.request('POST', 'timeline/sync')
  assert.equal(sync.statusCode, 200, sync.body)
  const firstRows = f.repo.listTimelineRows(f.task.id)
  assert.equal(firstRows.some(row => row.item.text === '原 Provider 回复'), true)
  assert.equal(firstRows.some(row => row.item.type === 'provider_switch'), true)
  assert.equal(firstRows.filter(row => row.item.type === 'user_message').every(row => !JSON.stringify(row.item).includes('promptx-chat-history')), true)
  const previousSnapshot = target.readHistorySnapshot
  target.readHistorySnapshot = async () => {
    const snapshot = await previousSnapshot()
    snapshot.revision = 'history-v2'
    snapshot.turns[0].items[1].item.text = '修订后的历史回复'
    return snapshot
  }
  sync = await f.request('POST', 'timeline/sync')
  assert.equal(sync.statusCode, 200, sync.body)
  assert.equal(f.repo.listTimelineRows(f.task.id).some(row => row.item.text === '原 Provider 回复'), true)
  // 已分离的旧运行时不能覆盖新 Provider 的句柄、模型或 Timeline。
  oldRuntime.emit('handle', { threadId: 'stale-thread' })
  oldRuntime.emit('providerConfig', { reasoningEffort: 'stale' })
  oldRuntime.emit('timeline', { type: 'assistant_message', text: '迟到旧消息', phase: 'final_answer' })
  assert.equal(f.repo.getTaskAgent(f.task.id).nativeHandle.sessionId, target.sessionId)
  assert.equal(f.repo.listTimelineRows(f.task.id).some(row => row.item.text === '迟到旧消息'), false)
  assert.equal(f.repo.listAllTaskTurns(f.task.id).find(turn => turn.clientMessageId === 'old').providerSessionId, oldAgent.providerSessionId)
  const back = await f.request('POST', 'provider-switch', { providerId: 'codex', clientMessageId: 'back', text: '回到 Codex 继续' })
  assert.equal(back.statusCode, 202, back.body)
  assert.equal(back.json().task.id, f.task.id)
  assert.equal(f.repo.listProviderSessions(oldAgent.id).length, 3)
})

test('投递结果不确定时保留队首，即使完整历史暂无匹配也不重放', async t => {
  const f = await fixture(t)
  await f.request('GET', 'control')
  const runtime = f.runtimes[0]
  runtime.startTurn = async () => { throw new Error('发送时断开') }
  await f.enqueue('uncertain')
  await f.settle()
  assert.equal((await f.request('GET', 'queue')).json().queue.messages[0].status, 'failed')
  assert.equal(f.repo.getTurnByClientMessage(f.task.id, 'uncertain').deliveryState, 'uncertain')
  await f.request('PATCH', 'queue', { paused: false })
  await f.settle()
  assert.equal((await f.request('GET', 'queue')).json().queue.paused, true)
  runtime.readHistorySnapshot = async () => ({ sourceId: runtime.threadId, revision: 'empty', completeness: 'full', turns: [] })
  runtime.startTurn = async (content, runId) => { f.deliveries.push({ content, runId }); return {} }
  await f.request('PATCH', 'queue', { paused: false })
  await f.settle()
  assert.equal(f.deliveries.length, 0)
  assert.equal((await f.request('GET', 'queue')).json().queue.paused, true)
})

test('原生历史确认已收到的不确定消息不重复发送', async t => {
  const f = await fixture(t)
  await f.request('GET', 'control')
  const runtime = f.runtimes[0]
  runtime.startTurn = async () => { throw new Error('确认包丢失') }
  await f.enqueue('received')
  await f.settle()
  runtime.readHistorySnapshot = async () => ({ sourceId: runtime.threadId, revision: 'received', completeness: 'full', turns: [{
    sourceTurnId: 'native-received', status: 'completed', items: [{ providerMessageId: 'receipt', item: {
      type: 'user_message', clientMessageId: 'received', content: [{ type: 'text', text: 'received' }],
    } }],
  }] })
  await f.request('PATCH', 'queue', { paused: false })
  await f.settle()
  assert.equal(f.deliveries.length, 0)
  assert.equal((await f.request('GET', 'queue')).json().queue.messages.length, 0)
  assert.equal(f.repo.getTurnByClientMessage(f.task.id, 'received').deliveryState, 'accepted')
})

test('切换已提交但首轮发送失败时不切回，重启后仍保留首轮上下文与待发消息', async t => {
  const f = await fixture(t)
  await f.request('PATCH', 'queue', { paused: true })
  f.failTarget()
  const response = await f.request('POST', 'provider-switch', { providerId: 'claude', clientMessageId: 'first-target', text: '开始实现' })
  assert.equal(response.statusCode, 202, response.body)
  const runtime = f.runtimes.at(-1)
  runtime.startTurn = async () => { throw new Error('目标发送失败') }
  await f.sweep()
  assert.equal(f.repo.getTaskAgent(f.task.id).providerId, 'claude')
  const sessionId = f.repo.getTaskAgent(f.task.id).providerSessionId
  assert.equal(f.repo.getProviderSession(sessionId).pendingContext.delivered, false)
  await f.restart()
  assert.equal(f.app.sqliteRepository.getTaskAgent(f.task.id).providerId, 'claude')
  assert.equal(f.app.sqliteRepository.getProviderSession(sessionId).pendingContext.delivered, false)
  assert.equal((await f.request('GET', 'queue')).json().queue.messages[0].clientMessageId, 'first-target')
})

test('切换前后的原生子任务 ID 相同也独立保留，切换后刷新不会把旧任务归到新轮次', async t => {
  const f = await fixture(t)
  await f.enqueue('before')
  await f.settle()
  const source = f.runtimes[0]
  source.emit('backgroundTask', { id: 'child-1', title: '原子任务', status: 'completed', summary: '旧结果' })
  source.emit('turnCompleted', { runId: 'before' })
  const response = await f.request('POST', 'provider-switch', { providerId: 'claude', clientMessageId: 'after', text: '继续' })
  assert.equal(response.statusCode, 202, response.body)
  await f.sweep()
  const target = f.runtimes.at(-1)
  target.emit('backgroundTask', { id: 'child-1', title: '新子任务', status: 'completed', summary: '新结果' })
  target.emit('turnCompleted', { runId: 'after' })
  const tasks = f.repo.getTaskAgent(f.task.id).backgroundTasks
  assert.equal(tasks.length, 2)
  assert.notEqual(tasks[0].id, tasks[1].id)
  assert.notEqual(tasks[0].originTurnId, tasks[1].originTurnId)
  assert.deepEqual(tasks.map(task => task.summary).sort(), ['旧结果', '新结果'].sort())
})

test('目标准备期间原 Provider 自动续跑时拒绝提交切换，保留新启动的原任务', async t => {
  const f = await fixture(t)
  await f.enqueue('initial')
  await f.settle()
  const source = f.runtimes[0]
  source.emit('turnCompleted', { runId: 'initial' })
  const release = f.holdTarget()
  const switching = f.request('POST', 'provider-switch', { providerId: 'claude', clientMessageId: 'race-switch', text: '继续' })
  await f.settle()
  source.emit('turnStarted', { nativeTurnId: 'autonomous-during-switch', autonomous: true })
  release()
  const response = await switching
  assert.equal(response.statusCode, 409, response.body)
  assert.equal(f.repo.getTaskAgent(f.task.id).providerId, 'codex')
  assert.equal(f.repo.getTaskAgent(f.task.id).lifecycle, 'running')
  assert.equal(f.repo.listTimelineRows(f.task.id).some(row => row.item.type === 'provider_switch'), false)
})

test('从选定回复分支，历史止于选定位置，附件独立复制，第一轮只发送新消息', async t => {
  const f = await fixture(t)
  const asset = f.repo.createAsset(f.task.id, { name: 'note.txt', mimeType: 'text/plain', size: 4, sha256: 'hash', storagePath: path.join(f.root, 'fork-note.txt') })
  fs.writeFileSync(asset.storagePath, 'note')
  f.repo.updateAgent(f.repo.getTaskAgent(f.task.id).id, { nativeHandle: { threadId: 'source' } })
  const first = f.repo.createTurn(f.task.id, 'old-question')
  f.repo.updateTurn(first.id, { status: 'completed', deliveryState: 'accepted', finishedAt: new Date().toISOString() })
  f.repo.appendTimeline(f.task.id, first.id, { type: 'user_message', clientMessageId: first.clientMessageId,
    content: [{ type: 'text', text: '请保留编号 ' + asset.id }, { type: 'file', assetId: asset.id, name: asset.name, mimeType: asset.mimeType, size: 4 }] })
  f.repo.appendTimeline(f.task.id, first.id, { type: 'assistant_message', messageId: 'first-answer', phase: 'final_answer', text: '第一条' })
  const answer = f.repo.appendTimeline(f.task.id, first.id, { type: 'assistant_message', messageId: 'first-answer', phase: 'final_answer', text: '回复' })
  const second = f.repo.createTurn(f.task.id, 'later-question')
  f.repo.updateTurn(second.id, { status: 'completed', deliveryState: 'accepted' })
  f.repo.appendTimeline(f.task.id, second.id, { type: 'assistant_message', messageId: 'second-answer', phase: 'final_answer', text: '选定位置之后的回复' })
  const before = f.repo.listTimelineRows(f.task.id)
  const input = { seq: answer.seq, epoch: f.repo.getTimelineState(f.task.id).epoch, clientRequestId: 'fork-once' }
  const response = await f.request('POST', 'fork', input)
  assert.equal(response.statusCode, 201, response.body)
  const branch = response.json()
  assert.notEqual(branch.task.id, f.task.id)
  assert.equal(branch.environment.cwd, f.root)
  assert.deepEqual(branch.agent.nativeHandle, { threadId: 'child-first-answer' })
  assert.equal(branch.agent.providerId, 'codex')
  assert.equal(f.deliveries.length, 0)
  assert.notEqual(f.repo.listAllTaskTurns(branch.task.id)[0].providerSessionId, branch.agent.providerSessionId)
  const rows = f.repo.listTimelineRows(branch.task.id)
  assert.equal(rows.some(row => row.item.text === '第一条'), true)
  assert.equal(rows.some(row => row.item.text === '选定位置之后的回复'), false)
  assert.equal(rows.some(row => row.item.code === 'conversation_fork'), true)
  const copiedAsset = f.repo.listTaskAssets(branch.task.id)[0]
  assert.equal(rows.find(row => row.item.type === 'user_message').item.content[0].text, '请保留编号 ' + asset.id)
  assert.notEqual(copiedAsset.id, asset.id)
  assert.equal(fs.readFileSync(copiedAsset.storagePath, 'utf8'), 'note')
  assert.equal(rows.find(row => row.item.type === 'user_message').item.content[1].assetId, copiedAsset.id)
  assert.deepEqual(f.repo.listTimelineRows(f.task.id), before)
  assert.equal((await f.request('POST', 'fork', input)).json().task.id, branch.task.id)
  assert.equal((await f.request('POST', 'fork', { ...input, seq: answer.seq + 1 })).statusCode, 409)
  assert.equal(f.repo.listTasks(f.task.projectId).length, 2)
  await f.request('POST', 'queue', { clientMessageId: 'branch-next', content: [{ type: 'text', text: '探索另一个方案' }] }, branch.task.id)
  await f.settle()
  assert.deepEqual(f.deliveries[0].content, [{ type: 'text', text: '探索另一个方案' }])
  const branchRuntime = f.runtimes.at(-1)
  branchRuntime.emit('turnCompleted', { runId: 'branch-next' })
  branchRuntime.readHistorySnapshot = async () => ({ sourceId: branchRuntime.threadId, revision: 'fork-v1', completeness: 'full', turns: [{ sourceTurnId: 'first-native', status: 'completed', items: [{ providerMessageId: 'first-answer', item: answer.item }] }] })
  assert.equal((await f.request('POST', 'timeline/sync', undefined, branch.task.id)).statusCode, 200)
  branchRuntime.readHistorySnapshot = async () => ({ sourceId: branchRuntime.threadId, revision: 'fork-v2', completeness: 'full', turns: [{
    sourceTurnId: 'fork-native', status: 'completed', items: [{ providerMessageId: 'fork-user', item: { type: 'user_message', clientMessageId: 'branch-next', content: [{ type: 'text', text: '探索另一个方案' }] } }],
  }] })
  assert.equal((await f.request('POST', 'timeline/sync', undefined, branch.task.id)).statusCode, 200)
  assert.equal(f.repo.listTimelineRows(branch.task.id).some(row => row.item.text === '第一条'), true)
  assert.equal(f.repo.listTimelineRows(branch.task.id).filter(row => row.item.text === '第一条').length, 1)
  await f.request('POST', 'archive')
  const deleted = await f.app.inject({ method: 'DELETE', url: `/api/v2/tasks/${f.task.id}` })
  assert.equal(deleted.statusCode, 204, deleted.body)
  assert.equal(fs.existsSync(copiedAsset.storagePath), true)
  assert.equal(f.repo.getTask(branch.task.id).lifecycle, 'active')
})

test('分支拒绝过期历史位置、进行中的回复和用户消息；并发相同请求只创建一条会话', async t => {
  const f = await fixture(t)
  f.repo.updateAgent(f.repo.getTaskAgent(f.task.id).id, { nativeHandle: { threadId: 'source' } })
  const turn = f.repo.createTurn(f.task.id, 'fork-running')
  const prompt = f.repo.appendTimeline(f.task.id, turn.id, { type: 'user_message', clientMessageId: 'fork-running', content: [{ type: 'text', text: '问题' }] })
  const answer = f.repo.appendTimeline(f.task.id, turn.id, { type: 'assistant_message', messageId: 'running', phase: 'final_answer', text: '回复' })
  const input = { seq: answer.seq, epoch: f.repo.getTimelineState(f.task.id).epoch, clientRequestId: 'concurrent-fork' }
  assert.equal((await f.request('POST', 'fork', input)).statusCode, 409)
  f.repo.updateTurn(turn.id, { status: 'completed' })
  assert.equal((await f.request('POST', 'fork', { ...input, seq: prompt.seq })).statusCode, 409)
  assert.equal((await f.request('POST', 'fork', { ...input, epoch: 'stale' })).statusCode, 409)
  const responses = await Promise.all([f.request('POST', 'fork', input), f.request('POST', 'fork', input)])
  assert.equal(responses[0].statusCode, 201, responses[0].body)
  assert.equal(responses[0].json().task.id, responses[1].json().task.id)
  assert.equal(f.repo.listTasks(f.task.projectId).length, 2)
})


test('本地提交后保持投递中，Provider 回复才确认并出队', async t => {
  const f = await fixture(t)
  await f.request('GET', 'control')
  const runtime = f.runtimes[0]
  runtime.startTurn = async () => ({})
  await f.enqueue('no-ack')
  await f.settle()
  assert.equal((await f.request('GET', 'queue')).json().queue.messages[0].status, 'dispatching')
  assert.notEqual(f.repo.getTurnByClientMessage(f.task.id, 'no-ack').deliveryState, 'accepted')
  runtime.emit('timeline', { type: 'assistant_message', messageId: 'reply', phase: 'final_answer', text: '完成' })
  assert.equal(f.repo.getTurnByClientMessage(f.task.id, 'no-ack').deliveryState, 'accepted')
  assert.equal((await f.request('GET', 'queue')).json().queue.messages.length, 0)
})

test('分支落库失败后重启，复用原生分支与已选历史', async t => {
  const f = await fixture(t)
  const worktrees = fs.mkdtempSync(path.join(os.tmpdir(), 'promptx-retry-worktrees-'))
  const previous = process.env.PROMPTX_WORKTREES_DIR
  process.env.PROMPTX_WORKTREES_DIR = worktrees
  t.after(() => {
    if (previous === undefined) delete process.env.PROMPTX_WORKTREES_DIR
    else process.env.PROMPTX_WORKTREES_DIR = previous
    fs.rmSync(worktrees, { recursive: true, force: true })
  })
  execFileSync('git', ['-C', f.root, 'init', '-q'])
  execFileSync('git', ['-C', f.root, '-c', 'user.name=PromptX', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', '初始提交'])
  f.repo.updateAgent(f.repo.getTaskAgent(f.task.id).id, { nativeHandle: { threadId: 'source' } })
  const turn = f.repo.createTurn(f.task.id, 'question')
  f.repo.updateTurn(turn.id, { status: 'completed' })
  const row = f.repo.appendTimeline(f.task.id, turn.id, { type: 'assistant_message', messageId: 'answer', text: '已完成' })
  const input = { clientRequestId: 'retry-fork', executionKind: 'worktree', epoch: f.repo.getTimelineState(f.task.id).epoch, seq: row.seq }
  f.repo.saveTaskFork = () => { throw new Error('模拟事务写入失败') }
  assert.equal((await f.request('POST', 'fork', input)).statusCode, 500)
  assert.equal(f.repo.listTasks(f.task.projectId).length, 1)
  const target = f.repo.getForkReceipt(f.task.id, input.clientRequestId).targetEnvironment
  assert.notEqual(target.cwd, f.root)
  await f.restart()
  assert.equal((await f.request('POST', 'fork', { ...input, executionKind: 'local' })).statusCode, 409)
  const response = await f.request('POST', 'fork', input)
  assert.equal(response.statusCode, 201)
  assert.equal(response.json().environment.cwd, target.cwd)
  assert.equal((await f.request('POST', 'fork', { ...input, executionKind: 'local' })).statusCode, 409)
  assert.deepEqual(f.forks, ['answer'])
  assert.equal(f.app.sqliteRepository.getForkReceipt(f.task.id, input.clientRequestId), undefined)
})
