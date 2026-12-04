import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { claudeQuota, codexQuota, normalizeUsage, readClaudeQuota, summarizeUsage, UsageService } from './usage.js'

test('额度自动读取使用缓存，手动刷新绕过缓存，并合并同时发起的刷新', async () => {
  let calls = 0
  let release
  let started
  const refreshing = new Promise(resolve => { started = resolve })
  const service = new UsageService({ repository: {}, agentManager: {}, readClaude: async () => {
    calls++
    if (calls === 2) await new Promise(resolve => { release = resolve; started() })
    return { status: 'available', windows: [{ label: '5 小时额度', usedPercent: calls * 10 }] }
  } })
  const agent = { providerId: 'claude' }
  assert.equal((await service.quota(agent)).windows[0].usedPercent, 10)
  assert.equal((await service.quota(agent)).windows[0].usedPercent, 10)
  assert.equal(calls, 1)
  const first = service.quota(agent, { forceRefresh: true })
  const second = service.quota(agent, { forceRefresh: true })
  await refreshing
  release()
  const results = await Promise.all([first, second])
  assert.equal(calls, 2)
  assert.equal(results[0].windows[0].usedPercent, 20)
  assert.deepEqual(results[0], results[1])
})

test('用量归一化兼容 Claude、Codex 和 Pi，缺失不能当成零', () => {
  assert.deepEqual(normalizeUsage({ inputTokens: 20, outputTokens: 5, cachedInputTokens: 4 }), {
    inputTokens: 20, outputTokens: 5, cacheReadTokens: 4, cacheWriteTokens: null, costUsd: null,
  })
  assert.equal(normalizeUsage({ input_tokens: 0 }).inputTokens, 0)
  assert.equal(normalizeUsage({ input_tokens: '123' }).inputTokens, null)
  assert.equal(normalizeUsage({ input: 8, output: 3, cacheRead: 4, cost: { total: 0.1 } }).costUsd, 0.1)
  const summary = summarizeUsage([{ id: 'empty', usage: {} }, { id: 'known', usage: { input_tokens: 10 } }])
  assert.equal(summary.totals.inputTokens, 10)
  assert.equal(summary.totals.costUsd, null)
  assert.equal(summary.reportedTurns, 1)
})

test('Codex 额度窗口、模型分组与点数保留真实信息，跳过残缺窗口', () => {
  const result = codexQuota({ rateLimitsByLimitId: {
    codex: { limitName: 'Codex', primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1800000000 }, secondary: { usedPercent: 67 }, credits: { unlimited: false, balance: '12.5' } },
    unknown: { primary: { resetsAt: 1800000000 } },
  } })
  assert.equal(result.status, 'available')
  assert.equal(result.windows.length, 2)
  assert.equal(result.windows[0].usedPercent, 0)
  assert.equal(result.windows[0].resetsAt, new Date(1800000000000).toISOString())
  assert.equal(result.credits.balance, '12.5')
  assert.equal(codexQuota({}).status, 'unavailable')
})

test('Claude 额度只暴露使用率和重置时间，不返回认证或原始响应', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'promptx-quota-test-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const credentials = JSON.stringify({ claudeAiOauth: { accessToken: 'test-secret', refreshToken: 'test-refresh' } })
  fs.writeFileSync(path.join(home, '.credentials.json'), credentials)
  const result = await readClaudeQuota({ home, env: {}, fetchApi: async (url, options) => {
    assert.equal(url, 'https://api.anthropic.com/api/oauth/usage')
    assert.equal(options.headers.Authorization, 'Bearer test-secret')
    assert.equal(options.redirect, 'error')
    return { ok: true, json: async () => ({ five_hour: { utilization: 23, resets_at: '2026-12-04T10:00:00Z' }, secret: 'test-secret' }) }
  } })
  assert.equal(result.windows[0].usedPercent, 23)
  assert.doesNotMatch(JSON.stringify(result), /secret|refresh/)
  assert.equal(fs.readFileSync(path.join(home, '.credentials.json'), 'utf8'), credentials)
  assert.equal(claudeQuota({ five_hour: null }).status, 'unavailable')
})

test('实时额度合并更新而不丢失其他窗口，刷新失败保留上次成功数据', async () => {
  let fail = false
  const events = []
  const service = new UsageService({ repository: {}, agentManager: { eventHub: { publish: (...event) => events.push(event) } }, readClaude: async () => {
    if (fail) throw new Error('network down')
    return { status: 'available', windows: [{ id: 'five_hour', label: '5 小时额度', usedPercent: 10 }, { id: 'seven_day', label: '每周额度', usedPercent: 20 }] }
  } })
  const agent = { id: 'agent', providerId: 'claude' }
  await service.quota(agent)
  await service.observe(agent, { kind: 'claude', data: { rateLimitType: 'five_hour', utilization: 0.35, resetsAt: 1800000000 } })
  const updated = await service.quota(agent)
  assert.equal(updated.windows.find(window => window.id === 'five_hour').usedPercent, 35)
  assert.equal(updated.windows.find(window => window.id === 'seven_day').usedPercent, 20)
  assert.equal(events[0][1].type, 'usage')
  fail = true
  const stale = await service.quota(agent, { forceRefresh: true })
  assert.equal(stale.stale, true)
  assert.equal(stale.windows.find(window => window.id === 'five_hour').usedPercent, 35)
})

test('账户输入变化后不复用旧账户缓存，缓存键不暴露令牌', async () => {
  const service = new UsageService({ repository: {}, agentManager: {}, readClaude: async () => ({ status: 'available', windows: [] }) })
  const before = process.env.CLAUDE_CODE_OAUTH_TOKEN
  try {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'test-account-one'
    const one = await service.accountKey('claude')
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'test-account-two'
    const two = await service.accountKey('claude')
    assert.notEqual(one, two)
    assert.doesNotMatch(one, /test-account/)
  } finally {
    if (before === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN
    else process.env.CLAUDE_CODE_OAUTH_TOKEN = before
  }
})
