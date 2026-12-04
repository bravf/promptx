import { createHash } from 'node:crypto'
import { withTimeout } from '../runtime/processControl.js'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const number = (...values) => values.find(value => typeof value === 'number' && Number.isFinite(value) && value >= 0) ?? null

export function normalizeUsage(usage = {}, providerId) {
  const details = usage.input_tokens_details || usage.inputTokensDetails || {}
  return {
    inputTokens: number(usage.input_tokens, usage.inputTokens, usage.input),
    outputTokens: number(usage.output_tokens, usage.outputTokens, usage.output),
    cacheReadTokens: number(usage.cache_read_input_tokens, usage.cachedInputTokens, usage.cacheRead, details.cached_tokens, details.cachedTokens),
    cacheWriteTokens: number(usage.cache_creation_input_tokens, usage.cacheWrite),
    costUsd: number(usage.turnCostUsd, providerId === 'claude' ? undefined : usage.total_cost_usd, usage.cost?.total),
  }
}

export function summarizeUsage(turns) {
  const metrics = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'costUsd']
  const records = turns.map(turn => ({ id: turn.id, providerId: turn.providerId, status: turn.status, createdAt: turn.createdAt,
    durationMs: turn.startedAt && turn.finishedAt ? Math.max(0, Date.parse(turn.finishedAt) - Date.parse(turn.startedAt)) : null,
    ...normalizeUsage(turn.usage, turn.providerId) }))
  const totals = Object.fromEntries(metrics.map(key => {
    const values = records.map(record => record[key]).filter(value => value !== null)
    return [key, values.length ? values.reduce((a, b) => a + b, 0) : null]
  }))
  const coverage = Object.fromEntries(metrics.map(key => [key, records.filter(record => record[key] !== null).length]))
  return { totals, coverage, turnCount: turns.length, reportedTurns: records.filter(record => metrics.some(key => record[key] !== null)).length,
    turns: records.slice(0, 50) }
}

export function codexQuota(response) {
  const snapshots = response.rateLimitsByLimitId && Object.keys(response.rateLimitsByLimitId).length
    ? Object.values(response.rateLimitsByLimitId) : [response.rateLimits]
  const windows = snapshots.flatMap(snapshot => ['primary', 'secondary'].flatMap(key => {
    const window = snapshot?.[key]
    if (number(window?.usedPercent) === null) return []
    const reset = number(window.resetsAt)
    return [{ id: `${snapshot.limitId || 'codex'}:${key}`, label: `${snapshot.limitName || snapshot.limitId || 'Codex'} · ${window.windowDurationMins ? `${window.windowDurationMins} 分钟` : key === 'primary' ? '短期额度' : '长期额度'}`,
      usedPercent: Math.min(100, window.usedPercent), resetsAt: reset !== null && reset < 8.64e12 ? new Date(reset * 1000).toISOString() : null }]
  }))
  const credits = snapshots.find(snapshot => snapshot?.credits)?.credits
  return { status: windows.length || credits ? 'available' : 'unavailable', windows,
    ...(credits ? { credits: { unlimited: credits.unlimited === true, balance: String(credits.balance ?? '') } } : {}) }
}

export function claudeQuota(response) {
  const labels = { five_hour: '5 小时额度', seven_day: '每周额度', seven_day_opus: 'Opus 每周额度', seven_day_sonnet: 'Sonnet 每周额度' }
  const windows = Object.entries(labels).flatMap(([key, label]) => {
    const window = response[key]
    return number(window?.utilization) === null ? [] : [{ id: key, label, usedPercent: Math.min(100, window.utilization),
      resetsAt: window.resets_at && Number.isFinite(Date.parse(window.resets_at)) ? new Date(window.resets_at).toISOString() : null }]
  })
  return { status: windows.length ? 'available' : 'unavailable', windows }
}

// 只读 CLI 已有登录，不刷新或改写凭证；错误和返回值均不携带凭证或原始响应。
export async function readClaudeQuota({ home = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), fetchApi = fetch, env = process.env } = {}) {
  if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || (env.ANTHROPIC_BASE_URL && env.ANTHROPIC_BASE_URL.replace(/\/+$/, '') !== 'https://api.anthropic.com')) {
    return { status: 'unavailable', windows: [], message: '当前使用 API Key 或自定义服务，不查询其他订阅账户的额度。' }
  }
  let credentials
  try { credentials = JSON.parse(await fs.readFile(path.join(home, '.credentials.json'), 'utf8')) } catch {}
  if (!credentials?.claudeAiOauth?.accessToken && process.platform === 'darwin') {
    try {
      const result = await promisify(execFile)('security', ['find-generic-password', '-w', '-s', 'Claude Code-credentials'], { timeout: 2000, maxBuffer: 1024 * 1024 })
      credentials = JSON.parse(result.stdout)
    } catch {}
  }
  const token = env.CLAUDE_CODE_OAUTH_TOKEN || credentials?.claudeAiOauth?.accessToken
  if (!token) return { status: 'unavailable', windows: [], message: '未找到 Claude 订阅登录；API Key 或第三方平台账户暂不提供额度。' }
  const response = await fetchApi('https://api.anthropic.com/api/oauth/usage', {
    headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20' },
    signal: AbortSignal.timeout(10000), redirect: 'error',
  })
  if (!response.ok) return { status: 'unavailable', windows: [], message: response.status === 401 || response.status === 403 ? '登录已过期或账户不支持额度查询，请在 Claude CLI 检查登录。' : '额度服务暂不可用。' }
  return claudeQuota(await response.json())
}

export class UsageService {
  constructor({ repository, agentManager, readClaude = readClaudeQuota }) {
    Object.assign(this, { repository, agentManager, readClaude })
    this.cache = new Map()
    this.pending = new Map()
    this.observed = new Map()
    this.failures = new Map()
    this.eventHub = agentManager.eventHub
  }

  accountKey(providerId) {
    this.accountLookups ||= new Map()
    if (this.accountLookups.has(providerId)) return this.accountLookups.get(providerId)
    const pending = this.readAccountKey(providerId).finally(() => this.accountLookups.delete(providerId))
    this.accountLookups.set(providerId, pending)
    return pending
  }

  async readAccountKey(providerId) {
    const home = providerId === 'codex' ? process.env.CODEX_HOME || path.join(os.homedir(), '.codex') : process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')
    let identity = ''
    try {
      const credential = JSON.parse(await fs.readFile(path.join(home, providerId === 'codex' ? 'auth.json' : '.credentials.json'), 'utf8'))
      identity = providerId === 'codex' ? credential.tokens?.account_id || credential.OPENAI_API_KEY || credential.tokens?.access_token || '' : credential.claudeAiOauth?.accessToken || ''
    } catch {}
    return createHash('sha256').update(JSON.stringify([providerId, home, identity,
      process.env.CLAUDE_CODE_OAUTH_TOKEN || '', process.env.ANTHROPIC_API_KEY || '', process.env.ANTHROPIC_AUTH_TOKEN || '', process.env.ANTHROPIC_BASE_URL || ''])).digest('hex')
  }

  mergeObserved(value, observed) {
    if (!observed) return value
    const windows = new Map((value.windows || []).map(window => [window.id || window.label, window]))
    for (const window of observed.value.windows || []) windows.set(window.id || window.label, window)
    return { ...value, ...observed.value, status: windows.size ? 'available' : value.status, windows: [...windows.values()],
      observedAt: observed.at, updatedAt: observed.at }
  }

  async observe(agent, event) {
    if (!agent) return
    let value
    if (event.kind === 'codex') value = codexQuota(event.data.rateLimitsByLimitId ? event.data : { rateLimits: event.data.rateLimits || event.data })
    if (event.kind === 'claude') {
      const info = event.data || {}, reported = { ...info.unifiedWindows }
      if (info.rateLimitType && !reported[info.rateLimitType]) reported[info.rateLimitType] = info
      const response = Object.fromEntries(Object.entries(reported).map(([key, window]) => [key, {
        utilization: typeof window?.utilization === 'number' ? window.utilization * 100 : undefined,
        resets_at: Number.isFinite(window?.resetsAt) && window.resetsAt > 0 && window.resetsAt < 8.64e12 ? new Date(window.resetsAt * 1000).toISOString() : null,
      }]))
      value = claudeQuota(response)
    }
    if (!value || value.status !== 'available') return
    const key = await this.accountKey(agent.providerId)
    const cached = this.cache.get(key)
    const observation = { at: new Date().toISOString(), value }
    this.observed.set(key, observation)
    const next = this.mergeObserved(cached?.value || { status: 'available', windows: [] }, observation)
    this.cache.set(key, { at: cached?.at || Date.now(), staleAt: cached?.staleAt || Date.now() + 60000, value: next })
    this.eventHub?.publish(agent.id, { type: 'usage', quota: next })
  }

  async quota(agent, { forceRefresh = false } = {}) {
    const key = await this.accountKey(agent.providerId)
    const observationAtStart = this.observed.get(key)
    const cached = this.cache.get(key)
    if (!forceRefresh && cached && Date.now() < cached.staleAt) return cached.value
    if (this.pending.has(key)) return this.pending.get(key)
    const operation = (async () => {
      let value
      try {
        if (agent.providerId === 'codex') {
          const task = this.repository.getTask(agent.taskId)
          const environment = this.repository.getEnvironment(task.environmentId)
          const runtime = this.agentManager.providerRegistry.get('codex').createRuntime({ cwd: environment.cwd, nativeHandle: {}, config: {} })
          runtime.on('error', () => {})
          try { value = await withTimeout(() => runtime.readQuota(), 15000, '读取账户额度') }
          finally { runtime.close() }
        } else if (agent.providerId === 'claude') value = await this.readClaude()
        else value = { status: 'unsupported', windows: [], message: '此 Provider 暂未接入账户额度查询。' }
      } catch (error) { value = { status: 'unavailable', windows: [], message: /chatgpt authentication required/i.test(error.message) ? '额度查询需要 Codex CLI 的 ChatGPT 账户登录；API Key 模式不提供订阅额度。' : '暂时无法读取额度，请检查 CLI 登录状态或稍后重试。' } }
      value = { ...value, updatedAt: new Date().toISOString() }
      const latest = this.observed.get(key)
      if (latest && latest !== observationAtStart) value = this.mergeObserved(value, latest)
      if (value.status !== 'available') {
        this.failures.set(key, (this.failures.get(key) || 0) + 1)
        if (cached?.value.status === 'available') value = { ...cached.value, stale: true, message: value.message, refreshError: true }
      } else this.failures.delete(key)
      const retry = this.failures.has(key) ? Math.min(60000, 10000 * 2 ** Math.min(3, this.failures.get(key) - 1)) : 60000
      this.cache.set(key, { at: Date.now(), staleAt: Date.now() + retry, value })
      return value
    })().finally(() => this.pending.delete(key))
    this.pending.set(key, operation)
    return operation
  }

  async read(agent, options = {}) {
    return { providerId: agent.providerId, ...summarizeUsage(this.repository.listAllTaskTurns(agent.taskId)),
      context: this.agentManager.controlStates.get(agent.id)?.contextUsage || this.repository.getAgentContextUsage(agent.id)?.usage || null,
      quota: await this.quota(agent, options) }
  }
}
