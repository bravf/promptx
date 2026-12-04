import { withTimeout } from '../runtime/processControl.js'
import { randomUUID } from 'node:crypto'

const failure = (message, statusCode = 409) => Object.assign(new Error(message), { statusCode })
const mapMessage = row => row && ({ id: row.id, taskId: row.task_id, clientMessageId: row.client_message_id,
  content: JSON.parse(row.content_json), status: row.status, error: row.error_message, revision: row.revision,
  createdAt: row.created_at, updatedAt: row.updated_at })

export class MessageQueue {
  constructor({ db, repository, agentManager, eventHub }) {
    Object.assign(this, { db, repository, agentManager, eventHub })
    this.operations = new Map()
    this.closed = false
    // 只有保存过 Provider 接收确认的消息才可直接出队；其他发送中消息需对照原生历史。
    db.prepare(`UPDATE pending_messages SET status = 'sent' WHERE status = 'dispatching' AND EXISTS (
      SELECT 1 FROM agent_turns t WHERE t.task_id = pending_messages.task_id
      AND t.client_message_id = pending_messages.client_message_id AND t.delivery_state = 'accepted')`).run()
    db.prepare(`INSERT INTO message_queue_state (task_id, paused)
      SELECT DISTINCT task_id, 1 FROM agent_turns WHERE status IN ('queued', 'running')
      ON CONFLICT(task_id) DO UPDATE SET paused = 1`).run()
    this.unsubscribe = eventHub.subscribeAll(event => {
      if (event.type === 'turn' && ['failed', 'canceled'].includes(event.turn.status)) this.pause(event.turn.taskId, true)
      const taskId = event.turn?.taskId || event.agent?.taskId
      if (taskId && ['turn', 'agent'].includes(event.type)) queueMicrotask(() => { if (!this.closed) void this.drain(taskId) })
    })
  }

  context(taskId, { reserved = false } = {}) {
    const task = this.repository.getTask(taskId)
    const project = task && this.repository.getProject(task.projectId)
    if (!task) throw failure('会话不存在。', 404)
    if (task.lifecycle !== 'active' || project?.lifecycle !== 'active') throw failure('请先恢复工作区和会话。')
    const agent = this.repository.getTaskAgent(taskId)
    if (!agent || (!reserved && this.agentManager.exclusiveOperations.has(agent.id))) throw failure('会话正在执行其他操作。')
    return agent
  }

  snapshot(taskId) {
    return { paused: Boolean(this.db.prepare('SELECT paused FROM message_queue_state WHERE task_id = ?').get(taskId)?.paused),
      messages: this.db.prepare("SELECT * FROM pending_messages WHERE task_id = ? AND status != 'sent' ORDER BY sequence").all(taskId).map(mapMessage) }
  }

  publish(taskId) {
    const agent = this.repository.getTaskAgent(taskId)
    if (agent) this.eventHub.publish(agent.id, { type: 'queue', queue: this.snapshot(taskId) })
  }

  validateContent(taskId, content) {
    if (!content.some(block => block.type !== 'text' || block.text.trim())) throw failure('消息不能为空。', 400)
    if (Buffer.byteLength(JSON.stringify(content)) > 512 * 1024) throw failure('消息过长。', 400)
    for (const block of content) {
      if (block.type === 'text') continue
      const asset = this.repository.getAsset(block.assetId)
      if (!asset || asset.taskId !== taskId) throw failure('附件不存在或不属于当前会话。', 400)
      if (block.type === 'image' && !asset.mimeType.startsWith('image/')) throw failure('附件不是图片。', 400)
    }
  }

  enqueue(taskId, { clientMessageId, content }, { reserved = false } = {}) {
    this.context(taskId, { reserved })
    const existing = this.db.prepare('SELECT * FROM pending_messages WHERE task_id = ? AND client_message_id = ?').get(taskId, clientMessageId)
    if (existing) {
      if (JSON.stringify(JSON.parse(existing.content_json)) !== JSON.stringify(content)) {
        throw failure('相同消息 ID 对应的内容不一致，请刷新队列后重试。')
      }
      return mapMessage(existing)
    }
    this.validateContent(taskId, content)
    if (this.snapshot(taskId).messages.length >= 50) throw failure('待发消息最多保留 50 条，请先处理队列。')
    const id = randomUUID(), now = new Date().toISOString()
    this.db.prepare(`INSERT INTO pending_messages (id, task_id, client_message_id, content_json, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'queued', ?, ?)`).run(id, taskId, clientMessageId, JSON.stringify(content), now, now)
    if (!reserved) this.publish(taskId)
    const message = mapMessage(this.db.prepare('SELECT * FROM pending_messages WHERE id = ?').get(id))
    if (!reserved) void this.drain(taskId)
    return message
  }

  edit(taskId, id, { revision, content }) {
    this.context(taskId)
    const saved = this.db.prepare('SELECT client_message_id FROM pending_messages WHERE task_id = ? AND id = ?').get(taskId, id)
    if (saved && this.repository.getTurnByClientMessage(taskId, saved.client_message_id)) {
      throw failure('此消息已有投递尝试，请先确认结果；可删除队列记录后以新消息重新发送。')
    }
    this.validateContent(taskId, content)
    const result = this.db.prepare(`UPDATE pending_messages SET content_json = ?, status = 'queued', error_message = '',
      revision = revision + 1, updated_at = ? WHERE task_id = ? AND id = ? AND revision = ? AND status IN ('queued', 'failed')`)
      .run(JSON.stringify(content), new Date().toISOString(), taskId, id, revision)
    if (!result.changes) throw failure('消息已变化或正在发送，请刷新后重试。')
    this.publish(taskId)
    return this.snapshot(taskId)
  }

  remove(taskId, id) {
    this.context(taskId)
    const result = this.db.prepare("DELETE FROM pending_messages WHERE task_id = ? AND id = ? AND status IN ('queued', 'failed')").run(taskId, id)
    if (!result.changes) throw failure('消息已变化或正在发送。')
    this.publish(taskId)
    return this.snapshot(taskId)
  }

  pause(taskId, paused) {
    if (!this.repository.getTask(taskId)) return
    this.db.prepare('INSERT INTO message_queue_state (task_id, paused) VALUES (?, ?) ON CONFLICT(task_id) DO UPDATE SET paused = excluded.paused').run(taskId, paused ? 1 : 0)
    if (!paused) this.db.prepare("UPDATE pending_messages SET status = 'queued', error_message = '' WHERE task_id = ? AND status = 'failed'").run(taskId)
    this.publish(taskId)
    if (!paused) void this.drain(taskId)
    return this.snapshot(taskId)
  }

  start() {
    this.timer = setInterval(() => this.sweep(), 10000)
    this.timer.unref()
    this.sweep()
  }

  sweep() {
    for (const row of this.db.prepare("SELECT DISTINCT task_id FROM pending_messages WHERE status IN ('queued', 'dispatching')").all()) void this.drain(row.task_id)
  }

  drain(taskId) {
    if (this.closed || this.operations.has(taskId)) return this.operations.get(taskId)
    const operation = this.dispatch(taskId).catch(() => {}).finally(() => {
      this.operations.delete(taskId)
      if (this.closed) return
      const agent = this.repository.getTaskAgent(taskId)
      const state = this.snapshot(taskId)
      if (agent && this.repository.getTask(taskId)?.lifecycle === 'active' && this.repository.getProject(agent.projectId)?.lifecycle === 'active' && !state.paused && state.messages[0]?.status === 'queued' && !this.agentManager.isBusy(agent.id)) {
        setTimeout(() => { if (!this.closed) void this.drain(taskId) }, 25).unref()
      }
    })
    this.operations.set(taskId, operation)
    return operation
  }

  async reconcile(row, agent) {
    const turn = this.repository.getTurnByClientMessage(row.taskId, row.clientMessageId)
    if (!turn) return 'retry'
    if (turn.deliveryState === 'accepted') return 'received'
    if (turn.deliveryState === 'rejected') {
      this.repository.resetUnacceptedTurn(turn.id)
      return 'retry'
    }
    if (turn.providerSessionId !== agent.providerSessionId) return 'unknown'
    return this.agentManager.runExclusive(agent.id, async () => {
      const runtime = this.agentManager.getRuntime(agent)
      if (!runtime.readHistorySnapshot) return 'unknown'
      let snapshot
      try { snapshot = await withTimeout(() => runtime.readHistorySnapshot({ knownRevision: '', cursor: 0 }), 20000, '核对消息投递') }
      catch { return 'unknown' }
      if (!snapshot?.turns || !snapshot.sourceId) return 'unknown'
      const current = this.repository.getAgent(agent.id)
      const sources = [current.nativeHandle?.threadId, current.nativeHandle?.sessionId, runtime.threadId, runtime.sessionId].filter(Boolean)
      if (!sources.includes(snapshot.sourceId)) return 'unknown'
      const received = snapshot.turns.find(item => (turn.nativeTurnId && item.runtimeTurnId === turn.nativeTurnId)
        || item.items.some(entry => entry.item.type === 'user_message' && entry.item.clientMessageId === row.clientMessageId))
      if (received) {
        this.repository.confirmTurnDelivery(turn)
        return 'received'
      }
      // 原生历史可能延迟落盘，且部分 Provider 不保存客户端消息 ID。
      return 'unknown'
    })
  }

  async dispatch(taskId) {
    const agent = this.context(taskId)
    if (this.agentManager.isBusy(agent.id)) return
    const state = this.snapshot(taskId)
    const row = state.messages[0]
    if (!row || (state.paused && row.status !== 'dispatching')) return
    const existing = this.repository.getTurnByClientMessage(taskId, row.clientMessageId)
    if (existing || row.status === 'dispatching') {
      const disposition = await this.reconcile(row, agent)
      if (this.closed) return
      if (disposition === 'received') {
        this.db.prepare("UPDATE pending_messages SET status = 'sent' WHERE id = ?").run(row.id)
        this.publish(taskId)
        void this.agentManager.syncTimeline(agent.id).catch(() => {})
        return
      }
      if (disposition === 'unknown') {
        this.db.prepare("UPDATE pending_messages SET status = 'failed', error_message = '投递结果尚无法确认，已暂停。请检查原生会话后再处理此消息，避免重复执行。' WHERE id = ?").run(row.id)
        this.pause(taskId, true)
        return
      }
      this.db.prepare("UPDATE pending_messages SET status = 'queued' WHERE id = ?").run(row.id)
      const timeline = this.agentManager.timelineStore.fetch(taskId, { direction: 'tail', limit: 300 })
      this.eventHub.publish(agent.id, { type: 'reset', timeline })
      if (this.snapshot(taskId).paused) { this.publish(taskId); return }
    }
    if (row.status === 'failed') return
    this.db.prepare("UPDATE pending_messages SET status = 'dispatching', revision = revision + 1 WHERE id = ?").run(row.id)
    this.publish(taskId)
    try {
      await this.agentManager.startTurn(agent.id, { clientMessageId: row.clientMessageId, input: { content: row.content } })
      if (this.closed) return
    } catch (error) {
      if (this.closed) return
      const turn = this.repository.getTurnByClientMessage(taskId, row.clientMessageId)
      this.db.prepare('UPDATE pending_messages SET status = ?, error_message = ? WHERE id = ?')
        .run(turn?.deliveryState === 'accepted' ? 'sent' : 'failed', error.message, row.id)
      this.pause(taskId, true)
    }
    this.publish(taskId)
  }

  async close() {
    this.closed = true
    clearInterval(this.timer)
    this.unsubscribe()
    // Runtime 的停止由 AgentManager.shutdown 负责，不能在这里等待尚未结束的 Provider 启动。
  }
}
