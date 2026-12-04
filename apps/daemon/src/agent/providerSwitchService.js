import { randomUUID } from 'node:crypto'
import { withTimeout } from '../runtime/processControl.js'
import { buildProviderContext } from './providerContext.js'

const conflict = message => Object.assign(new Error(message), { statusCode: 409 })

export class ProviderSwitchService {
  constructor({ repository, agentManager, messageQueue, eventHub }) {
    Object.assign(this, { repository, agentManager, messageQueue, eventHub })
  }

  preview(taskId) {
    const task = this.repository.getTask(taskId)
    if (!task) throw Object.assign(new Error('会话不存在。'), { statusCode: 404 })
    const rows = this.repository.listTimelineWindow(taskId, { direction: 'tail', limit: 1000 })
    const context = buildProviderContext(rows, { title: task.title, hasOlder: rows[0]?.seq > 1 })
    return { summary: context.summary, text: '请接续当前会话，先核对当前进展，再继续处理尚未完成的事项。', context: context.text, partial: context.summary.truncated }
  }

  async switch(taskId, input) {
    const source = this.messageQueue.context(taskId)
    const saved = this.repository.getProviderSwitch(taskId, input.clientMessageId)
    if (saved) {
      if (JSON.stringify(saved.request) !== JSON.stringify(input)) throw conflict('相同切换 ID 对应的请求不一致。')
      return this.result(taskId, saved.to_session_id)
    }
    if (source.providerId === input.providerId) throw conflict('当前已经使用这个 Agent。')
    if (this.repository.getTurnByClientMessage(taskId, input.clientMessageId)) throw conflict('此消息 ID 已被其他轮次使用。')
    const provider = this.agentManager.providerRegistry.get(input.providerId)
    const task = this.repository.getTask(taskId)
    const environment = this.repository.getEnvironment(task.environmentId)
    if (!environment || ['missing', 'removed', 'unavailable'].includes(environment.status)) throw conflict('当前执行目录不可用。')
    let switched
    await this.agentManager.runExclusive(source.id, async () => {
      if (this.agentManager.getPendingInteractions(source.id).length) throw conflict('请先处理当前 Agent 的待回答问题。')
      if (this.messageQueue.snapshot(taskId).messages.length) throw conflict('请先处理待发消息，再切换 Agent。')
      await this.agentManager.timelineSync.operations.get(source.id)?.promise
      let handle = {}
      let capabilities = provider.capabilities
      const serviceMcp = this.agentManager.serviceTools?.connect(taskId)
      let runtime
      let committed = false
      let runtimeFailure
      try {
        runtime = provider.createRuntime({ cwd: environment.cwd, nativeHandle: {}, config: {}, serviceMcp })
        const onHandle = value => { handle = value }
        const onCapabilities = value => { capabilities = value }
        const onExit = () => { runtimeFailure = new Error('目标 Agent 初始化时退出。') }
        const onError = error => { runtimeFailure = error }
        runtime.on('handle', onHandle)
        runtime.on('capabilities', onCapabilities)
        runtime.on('runtimeExit', onExit)
        runtime.on('error', onError)
        const control = await withTimeout(async () => {
          await runtime.prepareTurn?.()
          return await runtime.getControlState?.()
        }, 90000, '初始化目标 Agent')
        if (this.agentManager.closed) throw new Error('Daemon 正在停止。')
        if (runtimeFailure) throw runtimeFailure
        if (this.agentManager.activeTurns.has(source.id) || this.agentManager.preparingTurns.has(source.id) || this.agentManager.hasBackgroundTasks(source.id) || this.agentManager.stoppingAgents.has(source.id)) throw conflict('原 Agent 在切换准备期间开始了新任务，请完成后重试。')
        if (this.agentManager.getPendingInteractions(source.id).length) throw conflict('原 Agent 有新的待回答问题，请处理后重试。')
        if (!handle.threadId && !handle.sessionId) handle = runtime.threadId ? { threadId: runtime.threadId } : runtime.sessionId ? { sessionId: runtime.sessionId } : {}
        const current = this.repository.getAgent(source.id)
        if (current.providerSessionId !== source.providerSessionId) throw conflict('当前 Agent 已变化，请重试。')
        const rows = this.repository.listTimelineWindow(taskId, { direction: 'tail', limit: 1000 })
        const context = buildProviderContext(rows, { title: task.title, hasOlder: rows[0]?.seq > 1 })
        const id = randomUUID()
        // 切换记录、活跃 Session、Timeline 标记和首条待发消息必须同时提交。
        switched = this.repository.transaction(() => {
          const result = this.repository.commitProviderSwitch(source.id, { id, fromSessionId: source.providerSessionId,
            providerId: input.providerId, clientMessageId: input.clientMessageId, request: input, context,
            nativeHandle: handle, capabilities, modelId: control?.currentModelId || '', config: { reasoningEffort: control?.currentReasoningEffort || '' } })
          this.messageQueue.enqueue(taskId, { clientMessageId: input.clientMessageId, content: [{ type: 'text', text: input.text }] }, { reserved: true })
          return result
        })
        committed = true
        const old = this.agentManager.runtimes.get(source.id)
        this.agentManager.runtimes.delete(source.id)
        this.agentManager.controlStates.delete(source.id)
        try { old?.close() } catch {}
        runtime.off('handle', onHandle)
        runtime.off('capabilities', onCapabilities)
        runtime.off('runtimeExit', onExit)
        runtime.off('error', onError)
        for (const key of this.agentManager.toolOwners.keys()) {
          if (key.startsWith(`${source.id}:`)) this.agentManager.toolOwners.delete(key)
        }
        this.agentManager.toolOwnerSessions.delete(source.id)
        this.agentManager.attachRuntime(switched.agent, runtime, serviceMcp)
        this.agentManager.timelineSync.lastSyncAt.delete(source.id)
        if (control) this.agentManager.rememberControlState(source.id, control)
      } finally {
        if (!committed) { try { runtime?.close() } finally { serviceMcp?.release() } }
      }
    })
    const state = this.repository.getTimelineState(taskId)
    this.eventHub.publish(source.id, { type: 'timeline', epoch: state.epoch, row: switched.marker })
    this.eventHub.publish(source.id, { type: 'agent', agent: this.repository.getAgent(source.id) })
    this.eventHub.publish(source.id, { type: 'control', control: this.agentManager.controlStates.get(source.id) || null })
    this.messageQueue.pause(taskId, false)
    return this.result(taskId, switched.agent.providerSessionId)
  }

  result(taskId, sessionId) {
    const task = this.repository.getTask(taskId)
    return { task, environment: this.repository.getEnvironment(task.environmentId), agent: this.repository.getTaskAgent(taskId),
      switch: { providerSessionId: sessionId, committed: true } }
  }
}
