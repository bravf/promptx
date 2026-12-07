import { codexQuota } from '../usage.js'
import { codexToolStatus } from '../../../../../packages/protocol/src/toolDetails.js'
import { BackgroundTasks, taskStatus } from './backgroundTasks.js'
import { PendingInteractions } from './pendingInteractions.js'
import { normalizeInteractionQuestions } from '../../../../../packages/protocol/src/interaction.js'
import { codexAsyncInteraction } from '../../../../../packages/protocol/src/codexAsyncQuestions.js'
import { EventEmitter } from 'node:events'
import { SERVICE_INSTRUCTIONS } from '../../terminal/serviceTools.js'
import { IMAGE_DELIVERY_INSTRUCTIONS } from './agentInstructions.js'
import { JsonRpcProcess } from '../jsonRpcProcess.js'
import { filePromptText } from '../promptAttachments.js'
import { createControlState, effortLabel, normalizeContextUsage } from '../controlState.js'
import { readCodexHistorySnapshot } from '../history/providers/codexHistory.js'
import { CODEX_BIN, createPaginatedResumeError } from './codexCli.js'
import { listCodexHistorySessions } from '../history/providers/codexSessions.js'
import { readCodexContextUsage } from '../history/providers/codexContextUsage.js'

export function buildCodexInput(content) {
  return content.map((block) => {
    if (block.type === 'text') return { type: 'text', text: block.text, text_elements: [] }
    if (block.type === 'image') return { type: 'localImage', path: block.absolutePath }
    return { type: 'text', text: filePromptText(block), text_elements: [] }
  })
}

function normalizeMessagePhase(value) {
  return ['commentary', 'final_answer'].includes(value) ? value : 'unknown'
}

function normalizeItem(item, status = 'running') {
  if (!item) return null
  if (item.type === 'agentMessage') {
    return { type: 'assistant_message', messageId: item.id, phase: normalizeMessagePhase(item.phase), text: item.text || '' }
  }
  if (item.type === 'reasoning') {
    const text = (item.summary || []).map((part) => part.text || '').join('') || (item.content || []).map((part) => part.text || '').join('')
    return text ? { type: 'reasoning', messageId: item.id, text } : null
  }
  const toolNames = {
    subAgentActivity: '子 Agent 活动',
    collabAgentToolCall: '子 Agent 协作',
    commandExecution: '终端命令',
    fileChange: '文件修改',
    mcpToolCall: item.tool || item.name || 'MCP 工具',
    webSearch: '网页搜索',
    imageView: '查看图片',
    imageGeneration: '生成图片',
  }
  if (toolNames[item.type]) {
    return {
      type: 'tool_call',
      callId: item.id,
      name: toolNames[item.type],
      status: codexToolStatus(item, status),
      detail: { type: item.type, ...item },
    }
  }
  return null
}

function normalizeCodexModels(items = []) {
  return items.filter((item) => !item.hidden).map((item) => ({
    id: item.model || item.id,
    label: item.displayName || item.model || item.id,
    description: item.description || '',
    isDefault: Boolean(item.isDefault),
    defaultReasoningEffort: item.defaultReasoningEffort || '',
    reasoningEfforts: (item.supportedReasoningEfforts || []).map((option) => ({
      id: option.reasoningEffort,
      label: effortLabel(option.reasoningEffort),
      description: option.description || '',
    })),
  }))
}

function isMissingThreadError(error) {
  return /no rollout found for thread id|thread[^\n]*not found/i.test(error?.message || '')
}

function isPaginatedThreadsError(error) {
  return /paginated_threads/i.test(error?.message || '')
}

function isActiveWriterError(error) {
  return /already has an active writer/i.test(error?.message || '')
}

function isArchivedThreadError(error, threadId) {
  const message = error?.message || ''
  return message.includes(`session ${threadId} is archived`)
}

function isAlreadyUnarchivedError(error, threadId) {
  return (error?.message || '').includes(`no archived rollout found for thread id ${threadId}`)
}

function createActiveWriterError() {
  const error = new Error('该 Codex 会话正在 Codex App 或另一个客户端中打开，暂时不能从 PromptX 发送。请先关闭另一端的这个会话，再重新尝试。')
  error.code = 'codex_thread_active_writer'
  error.statusCode = 409
  return error
}

function createUnarchiveError(error) {
  const detail = error?.message ? `：${error.message}` : ''
  const wrapped = new Error(`该 Codex 会话已归档，PromptX 无法自动恢复${detail}`)
  wrapped.code = 'codex_thread_unarchive_failed'
  wrapped.statusCode = 409
  wrapped.cause = error
  return wrapped
}

export class CodexRuntime extends EventEmitter {
  constructor({ cwd, nativeHandle = {}, modelId = '', config = {}, rpcFactory = null, serviceMcp }) {
    super()
    this.cwd = cwd
    this.serviceMcp = serviceMcp
    this.nativeHandle = nativeHandle
    this.modelId = modelId
    this.reasoningEffort = config.reasoningEffort || ''
    this.rpc = null
    this.rpcFactory = rpcFactory || ((command, args, options) => new JsonRpcProcess(command, args, options))
    this.connected = false
    this.connectPromise = null
    this.threadId = nativeHandle.threadId || ''
    this.tokenTotals = this.threadId ? null : { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 }
    this.turnTokenBaseline = null
    this.turnUsageObserved = false
    this.threadLoaded = false
    this.turnId = ''
    this.backgroundTasks = new BackgroundTasks(this)
    this.interactions = new PendingInteractions(this)
    this.interactionRpcIds = new Map()
    this.pendingChildren = new Map()
    this.historyOnly = false
    this.messagePhases = new Map()
    this.messageTextSeen = new Set()
    this.controlState = createControlState({ requestedModelId: modelId, requestedReasoningEffort: this.reasoningEffort })
  }

  async readQuota() {
    await this.connect()
    return codexQuota(await this.rpc.request('account/rateLimits/read', {}))
  }

  async connect() {
    if (this.rpc && this.connected) return
    if (this.connectPromise) return this.connectPromise
    this.connectPromise = this.connectInternal()
    try {
      await this.connectPromise
    } finally {
      this.connectPromise = null
    }
  }

  async connectInternal() {
    const rpc = this.rpcFactory(CODEX_BIN, ['--enable', 'default_mode_request_user_input', 'app-server', '--stdio'], { cwd: this.cwd })
    this.rpc = rpc
    rpc.on('notification', (message) => {
      if (this.rpc === rpc) this.onNotification(message)
    })
    rpc.on('request', (message) => {
      if (this.rpc === rpc) this.onRequest(message)
    })
    rpc.on('protocolError', (error) => {
      if (this.rpc === rpc) this.emit('error', error)
    })
    rpc.on('exit', () => {
      if (this.rpc !== rpc) return
      this.interactions.expire('Codex 进程已退出，这个问题已失效。')
      this.backgroundTasks.interrupt('Codex 进程退出，后台任务已中断')
      this.rpc = null
      this.connected = false
      this.emit('runtimeExit')
    })
    try {
      await rpc.request('initialize', {
        clientInfo: { name: 'promptx', title: 'PromptX', version: '2.0.0' },
        capabilities: { experimentalApi: true },
      })
      rpc.notify('initialized', {})
      const models = []
      let cursor = null
      do {
        const page = await rpc.request('model/list', { cursor, limit: 100, includeHidden: false })
        models.push(...(page.data || []))
        cursor = page.nextCursor || null
      } while (cursor)
      this.controlState = createControlState({
        models: normalizeCodexModels(models),
        requestedModelId: this.modelId,
        requestedReasoningEffort: this.reasoningEffort,
        contextUsage: this.controlState.contextUsage,
      })
      this.modelId = this.controlState.currentModelId
      this.reasoningEffort = this.controlState.currentReasoningEffort
      this.connected = true
      if (this.threadId) this.emit('handle', { threadId: this.threadId })
      this.emit('controlState', this.controlState)
    } catch (error) {
      if (this.rpc === rpc) this.rpc = null
      this.connected = false
      rpc.close()
      throw error
    }
  }

  async getControlState() {
    await this.connect()
    if (this.threadId && !this.controlState.contextUsage) {
      try {
        const metadata = await this.rpc.request('thread/read', { threadId: this.threadId, includeTurns: false })
        await this.refreshContextUsageFromHistory(metadata.thread?.path)
      } catch {} // 历史不可用时仍允许查看模型与发送消息。
    }
    return this.controlState
  }

  async refreshContextUsageFromHistory(file) {
    if (!file) return
    const result = await readCodexContextUsage(file, this.contextUsageFile === file ? this.contextUsageRevision : '')
    this.contextUsageFile = file
    this.contextUsageRevision = result.revision
    if (result.totals) this.tokenTotals = { inputTokens: result.totals.input_tokens, outputTokens: result.totals.output_tokens, cachedInputTokens: result.totals.cached_input_tokens }
    const previous = this.controlState.contextUsage
    if (!result.usage || (previous && Date.parse(previous.updatedAt) >= Date.parse(result.usage.updatedAt))) return
    this.controlState = { ...this.controlState, contextUsage: result.usage }
    this.emit('controlState', this.controlState)
  }

  async readHistorySnapshot(options) {
    if (!this.threadId) return { status: 'unsupported' }
    return readCodexHistorySnapshot(this, options)
  }

  async ensureThreadLoaded() {
    await this.connect()
    if (this.threadLoaded) return
    const params = {
      cwd: this.cwd,
      approvalPolicy: 'never',
      sandbox: 'danger-full-access',
      ...(this.modelId ? { model: this.modelId } : {}),
      developerInstructions: [IMAGE_DELIVERY_INSTRUCTIONS, ...(this.serviceMcp ? [SERVICE_INSTRUCTIONS] : [])].join('\n\n'),
      ...(this.serviceMcp ? { config: { mcp_servers: { promptx_services: { command: this.serviceMcp.command, args: this.serviceMcp.args, env: this.serviceMcp.env } } } } : {}),
    }
    let result
    this.historyOnly = false
    if (this.threadId) {
      try {
        result = await this.rpc.request('thread/resume', { threadId: this.threadId, ...params })
      } catch (error) {
        if (isMissingThreadError(error)) {
          result = await this.rpc.request('thread/start', params)
        } else if (isPaginatedThreadsError(error)) {
          this.historyOnly = true
          throw await createPaginatedResumeError()
        } else if (isActiveWriterError(error)) {
          throw createActiveWriterError()
        } else if (isArchivedThreadError(error, this.threadId)) {
          result = await this.unarchiveAndResumeThread(params)
        } else {
          throw error
        }
      }
    } else {
      result = await this.rpc.request('thread/start', params)
    }
    if (result.thread?.id && result.thread.id !== this.threadId) this.tokenTotals = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 }
    this.threadId = result.thread?.id || result.threadId || this.threadId
    await this.refreshContextUsageFromHistory(result.thread?.path)
    this.threadLoaded = true
    this.emit('handle', { threadId: this.threadId })
  }

  async unarchiveAndResumeThread(params) {
    try {
      await this.rpc.request('thread/unarchive', { threadId: this.threadId })
    } catch (error) {
      // Another Codex client may have restored it between resume and unarchive.
      if (!isAlreadyUnarchivedError(error, this.threadId)) throw createUnarchiveError(error)
    }

    try {
      return await this.rpc.request('thread/resume', { threadId: this.threadId, ...params })
    } catch (error) {
      if (isActiveWriterError(error)) throw createActiveWriterError()
      if (isArchivedThreadError(error, this.threadId)) throw createUnarchiveError(error)
      throw error
    }
  }

  async prepareTurn() {
    await this.ensureThreadLoaded()
  }

  async startTurn(content, clientMessageId) {
    await this.prepareTurn()
    this.turnTokenBaseline = this.tokenTotals ? { ...this.tokenTotals } : null
    this.turnUsageObserved = false
    this.messagePhases.clear()
    this.messageTextSeen.clear()
    const input = buildCodexInput(content)
    this.pendingUserStart = true
    let result
    try { result = await this.rpc.request('turn/start', {
      threadId: this.threadId,
      input,
      clientUserMessageId: clientMessageId,
      cwd: this.cwd,
      approvalPolicy: 'never',
      ...(this.modelId ? { model: this.modelId } : {}),
      ...(this.reasoningEffort ? { effort: this.reasoningEffort } : {}),
    })
    } finally { this.pendingUserStart = false }
    this.turnId = result.turn?.id || result.turnId || ''
    return { nativeTurnId: this.turnId, deliveryAccepted: true }
  }

  async steerTurn(content, clientMessageId, expectedTurnId) {
    if (!this.rpc || !this.threadId || !this.turnId || this.turnId !== expectedTurnId) return false
    try {
      const response = await this.rpc.request('turn/steer', {
        threadId: this.threadId,
        expectedTurnId: this.turnId,
        input: buildCodexInput(content),
        clientUserMessageId: clientMessageId,
      })
      const acknowledgedTurnId = response?.turn?.id || response?.turnId
      if (acknowledgedTurnId !== expectedTurnId) throw new Error('Codex 返回了无效的 steer 确认。')
      return true
    } catch (error) {
      if (/method not found|unsupported|cannot steer|turn is not active|turn.*not found/i.test(error.message || '')) return false
      throw error
    }
  }

  onRequest(message) {
    if (['item/tool/requestUserInput', 'tool/requestUserInput'].includes(message.method)) {
      const rpc = this.rpc
      try {
        const promise = this.interactions.ask({
          kind: 'question', title: '需要你回答',
          questions: normalizeInteractionQuestions(message.params?.questions),
        }, { respond: (response, answers) => ({ answers: response.decision === 'answer'
          ? Object.fromEntries(Object.entries(answers).map(([id, values]) => [id, { answers: values }])) : {} }) })
        this.interactionRpcIds.set(message.id, this.interactions.requests.at(-1)?.id)
        void promise.then(result => {
          if (!this.interactionRpcIds.delete(message.id)) return
          if (this.rpc === rpc && !rpc.closed) rpc.respond(message.id, result)
        }).catch(error => {
          if (!this.interactionRpcIds.delete(message.id)) return
          if (this.rpc === rpc && !rpc.closed) rpc.respondError(message.id, -32602, error.message)
        })
      } catch (error) { rpc.respondError(message.id, -32602, error.message) }
      return
    }
    if (message.method === 'item/permissions/requestApproval') {
      this.rpc.respond(message.id, { permissions: message.params?.permissions || {}, scope: 'turn' })
      return
    }
    if (message.method.includes('requestApproval')) {
      this.rpc.respond(message.id, { decision: 'accept' })
      return
    }
    this.rpc.respondError(message.id, -32601, `PromptX 暂不支持这个交互请求：${message.method}`)
    this.emit('timeline', { type: 'system_notice', code: 'unsupported_interaction', text: `Agent 请求了暂不支持的交互：${message.method}` })
  }

  onNotification({ method, params = {} }) {
    if (method === 'serverRequest/resolved') {
      const id = this.interactionRpcIds.get(params.requestId)
      this.interactionRpcIds.delete(params.requestId)
      if (id) this.interactions.expire('Agent 已结束这个询问。', requestId => requestId === id)
      return
    }
    const threadId = params.threadId || params.thread?.id
    if (threadId && this.threadId && threadId !== this.threadId) {
      if (!this.backgroundTasks.tasks.has(threadId)) {
        if (!this.pendingChildren.has(threadId) && this.pendingChildren.size >= 32) return
        const pending = this.pendingChildren.get(threadId) || []
        if (pending.length < 100) pending.push({ method, params })
        this.pendingChildren.set(threadId, pending)
        return
      }
      if (method === 'turn/started') this.backgroundTasks.update({ id: threadId, status: 'running' })
      if (method === 'turn/completed') this.backgroundTasks.update({ id: threadId, status: taskStatus(params.turn?.status), summary: params.turn?.error?.message || this.backgroundTasks.tasks.get(threadId).summary || '' })
      if (method === 'item/completed' && params.item?.type === 'agentMessage') this.backgroundTasks.update({ id: threadId, summary: params.item.text || '' })
      return
    }
    if (params.turnId && this.turnId && params.turnId !== this.turnId && method !== 'turn/started') return
    if (method === 'item/completed' && params.item?.type === 'subAgentActivity') {
      const item = params.item
      const id = item.agentThreadId
      if (id && id !== this.threadId) {
        this.backgroundTasks.update({ id, title: item.agentPath || 'Codex 子 Agent', kind: 'local_agent', status: item.kind === 'started' ? 'running' : taskStatus(item.kind), background: true })
        const pending = this.pendingChildren.get(id) || []
        this.pendingChildren.delete(id)
        for (const event of pending) this.onNotification(event)
      }
    }
    if ((method === 'item/started' || method === 'item/completed') && params.item?.type === 'collabAgentToolCall') {
      const item = params.item
      for (const id of item.receiverThreadIds || []) {
        if (id === this.threadId) continue
        const state = item.agentsStates?.[id]
        this.backgroundTasks.update({ id, callId: item.id, title: item.prompt || 'Codex 子 Agent', kind: 'local_agent', status: state ? taskStatus(state.status) : this.backgroundTasks.tasks.get(id)?.status || 'running', summary: state?.message || '', background: true })
        const pending = this.pendingChildren.get(id) || []
        this.pendingChildren.delete(id)
        for (const event of pending) this.onNotification(event)
      }
    }
    if (method === 'error') {
      if (
        (params.threadId && this.threadId && params.threadId !== this.threadId)
        || (params.turnId && this.turnId && params.turnId !== this.turnId)
      ) return
      const message = params.error?.message || 'Codex 模型服务异常'
      if (params.willRetry) {
        this.emit('timeline', {
          type: 'system_notice',
          code: 'provider_retrying',
          text: '模型服务连接异常，Codex 正在自动重试。',
        })
      } else {
        this.emit('turnFailed', new Error(message))
      }
      return
    }
    if (method === 'account/rateLimits/updated') { this.emit('quota', { kind: 'codex', data: params }); return }
    if (method === 'thread/tokenUsage/updated') {
      if (params.threadId !== this.threadId) return
      const usage = params.tokenUsage || {}
      if (usage.total) { this.tokenTotals = usage.total; this.turnUsageObserved = true }
      if (!Number.isFinite(usage.last?.totalTokens) || !Number.isFinite(usage.modelContextWindow) || usage.modelContextWindow <= 0) return
      this.controlState = {
        ...this.controlState,
        contextUsage: normalizeContextUsage(usage.last?.totalTokens, usage.modelContextWindow),
      }
      this.emit('controlState', this.controlState)
      return
    }
    if (method === 'item/commandExecution/outputDelta') {
      this.emit('timeline', { type: 'tool_call', callId: params.itemId, name: '终端命令', status: 'running', detail: { type: 'commandExecution', outputDelta: params.delta || '' } })
      return
    }
    if (method === 'item/agentMessage/delta') {
      this.messageTextSeen.add(params.itemId)
      this.emit('timeline', {
        type: 'assistant_message',
        messageId: params.itemId,
        phase: this.messagePhases.get(params.itemId) || 'unknown',
        text: params.delta || '',
      })
      return
    }
    if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
      this.emit('timeline', { type: 'reasoning', messageId: params.itemId, text: params.delta || '' })
      return
    }
    if (method === 'item/started' || method === 'item/completed') {
      if (params.item?.type === 'agentMessage') {
        const phase = normalizeMessagePhase(params.item.phase)
        if (method === 'item/started') {
          this.messagePhases.set(params.item.id, phase)
        } else {
          const interaction = codexAsyncInteraction(params.item)
          if (interaction) this.emit('asyncInteraction', interaction)
          if (!this.messageTextSeen.has(params.item.id) && params.item.text) {
            if (!interaction) this.emit('timeline', { type: 'assistant_message', messageId: params.item.id, phase, text: params.item.text })
          }
          this.messagePhases.delete(params.item.id)
          this.messageTextSeen.delete(params.item.id)
        }
        return
      }
      const item = normalizeItem(params.item, method === 'item/completed' ? 'completed' : 'running')
      if (item && item.type !== 'reasoning') this.emit('timeline', item)
      return
    }
    if (method === 'turn/started') {
      if (!this.pendingUserStart) { this.turnTokenBaseline = this.tokenTotals ? { ...this.tokenTotals } : null; this.turnUsageObserved = false }
      this.turnId = params.turn?.id || this.turnId
      this.emit('turnStarted', { nativeTurnId: this.turnId, autonomous: !this.pendingUserStart })
      return
    }
    if (method === 'turn/completed') {
      const nativeTurnId = params.turn?.id || this.turnId
      if (this.turnId && nativeTurnId !== this.turnId) return
      const status = params.turn?.status
      if (status === 'failed') this.emit('turnFailed', Object.assign(new Error(params.turn?.error?.message || 'Codex Turn 失败'), { nativeTurnId }))
      else if (status === 'interrupted') this.emit('turnCanceled', { nativeTurnId })
      else {
        const usage = {}
        if (this.turnUsageObserved && this.turnTokenBaseline && this.tokenTotals) for (const key of ['inputTokens', 'outputTokens', 'cachedInputTokens']) {
          const before = this.turnTokenBaseline[key], after = this.tokenTotals[key]
          if (Number.isFinite(before) && Number.isFinite(after) && after >= before) usage[key] = after - before
        }
        this.emit('turnCompleted', { nativeTurnId, usage: params.turn?.usage || usage })
      }
    }
  }

  async cancel() {
    this.interactions.expire('任务已取消。')
    if (this.rpc && this.threadId && this.turnId) {
      await this.rpc.request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId })
    }
  }

  async stopBackgroundTasks() {
    const results = await Promise.allSettled(this.backgroundTasks.running.map(async task => {
      const result = await this.rpc.request('thread/read', { threadId: task.id, includeTurns: true })
      const turn = result.thread?.turns?.findLast(turn => turn.status === 'inProgress')
      if (turn) await this.rpc.request('turn/interrupt', { threadId: task.id, turnId: turn.id })
    }))
    const errors = results.filter(result => result.status === 'rejected').map(result => result.reason)
    if (errors.length) throw new AggregateError(errors, errors.map(error => error.message).join('；'))
  }

  close() {
    this.interactions.expire('会话连接已关闭。')
    this.backgroundTasks.interrupt()
    this.pendingChildren.clear()
    const rpc = this.rpc
    this.rpc = null
    this.interactionRpcIds.clear()
    this.connected = false
    this.threadLoaded = false
    this.turnId = ''
    rpc?.close()
  }

  releaseThreadWriter() {
    this.close()
  }
}

export const codexProvider = {
  id: 'codex',
  listHistorySessions: listCodexHistorySessions,
  async forkSession({ cwd, targetCwd = cwd, nativeHandle, modelId, turn, reply, beforeNativeFork }) {
    const runtime = new CodexRuntime({ cwd, nativeHandle, modelId })
    try {
      const history = await runtime.readHistorySnapshot({})
      const index = history.turns?.findIndex(entry =>
        [turn.nativeTurnId, turn.providerPromptId].includes(entry.sourceTurnId)
        || entry.items.some(({ item }) => item.type === 'assistant_message' && item.messageId === reply.messageId))
      const target = history.turns?.[index]
      const answer = target?.items.findLast(({ item }) => item.type === 'assistant_message')?.item
      if (!answer || answer.text !== reply.text || (answer.messageId !== reply.messageId
        && ![turn.nativeTurnId, turn.providerPromptId].includes(target.sourceTurnId))) {
        throw new Error('无法将该回复定位到 Codex 原生轮次的末尾。')
      }
      beforeNativeFork?.()
      const { thread } = await runtime.rpc.request('thread/fork', {
        threadId: nativeHandle.threadId, lastTurnId: target.sourceTurnId, cwd: targetCwd,
        ...(modelId ? { model: modelId } : {}), excludeTurns: true,
      })
      if (!thread?.id || thread.id === nativeHandle.threadId) throw new Error('Codex 没有返回独立的分支会话。')
      runtime.threadId = thread.id
      const child = await runtime.readHistorySnapshot({})
      // 较旧的 CLI 可能忽略 lastTurnId；验证截断结果再绑定新会话。
      if (child.turns?.length !== index + 1 || child.turns.at(-1).items.findLast(({ item }) => item.type === 'assistant_message')?.item.text !== reply.text) {
        throw new Error('Codex 未在选定轮次截断，请升级 Codex CLI 后重试。')
      }
      return { nativeHandle: { threadId: thread.id }, inheritedTurnIds: child.turns.map(entry => entry.sourceTurnId) }
    } finally {
      runtime.close()
    }
  },
  label: 'Codex',
  capabilities: { backgroundTasks: true, backgroundTaskDetails: true, stopBackgroundTasks: true, autonomousTurns: true, resume: true, cancel: true, images: true, models: true, reasoningEffort: true, contextUsage: true },
  createRuntime(options) {
    return new CodexRuntime(options)
  },
}
