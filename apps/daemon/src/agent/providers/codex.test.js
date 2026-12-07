import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { CodexRuntime } from './codex.js'

class FakeRpc extends EventEmitter {
  constructor(handler) {
    super()
    this.handler = handler
    this.calls = []
    this.closed = false
  }

  request(method, params) {
    this.calls.push({ method, params })
    return this.handler(method, params)
  }

  notify() {}
  respond() {}
  close() { this.closed = true }
}

function createRuntime(handler) {
  let rpc
  const runtime = new CodexRuntime({
    cwd: process.cwd(),
    nativeHandle: { threadId: 'thread-1' },
    rpcFactory: () => {
      rpc = new FakeRpc(handler)
      return rpc
    },
  })
  return { runtime, getRpc: () => rpc }
}

test('Codex 账户额度走原生 RPC，不加载或创建会话', async () => {
  const { runtime, getRpc } = createRuntime(async method => {
    if (method === 'initialize') return {}
    if (method === 'model/list') return { data: [] }
    if (method === 'account/rateLimits/read') return { rateLimits: { primary: { usedPercent: 15, windowDurationMins: 300 } } }
    assert.fail(`不应调用 ${method}`)
  })
  try {
    assert.equal((await runtime.readQuota()).windows[0].usedPercent, 15)
    assert.deepEqual(getRpc().calls.map(call => call.method), ['initialize', 'model/list', 'account/rateLimits/read'])
  } finally { runtime.close() }
})

test('Codex 将 steer 发给指定的原生 Turn', async () => {
  const runtime = new CodexRuntime({ cwd: process.cwd(), nativeHandle: { threadId: 'thread-1' } })
  const calls = []
  runtime.turnId = 'turn-active'
  runtime.rpc = { request: async (method, params) => {
    calls.push({ method, params })
    return { turn: { id: params.expectedTurnId } }
  }, close() {} }
  try {
    assert.equal(await runtime.steerTurn([{ type: 'text', text: '追加指令' }], 'message-2', 'turn-active'), true)
    assert.equal(calls[0].method, 'turn/steer')
    assert.equal(calls[0].params.expectedTurnId, 'turn-active')
    assert.equal(calls[0].params.clientUserMessageId, 'message-2')
  } finally { runtime.close() }
})

test('Codex 单轮 tokens 按累计差值计算，不混入旧会话和子任务用量', () => {
  const runtime = new CodexRuntime({ cwd: '/tmp', nativeHandle: { threadId: 'main' } })
  const results = []
  runtime.on('turnCompleted', event => results.push(event.usage))
  runtime.tokenTotals = { inputTokens: 100, outputTokens: 20, cachedInputTokens: 30 }
  runtime.onNotification({ method: 'turn/started', params: { threadId: 'main', turn: { id: 'turn' } } })
  runtime.onNotification({ method: 'thread/tokenUsage/updated', params: { threadId: 'child', tokenUsage: { total: { inputTokens: 9999, outputTokens: 9999 } } } })
  runtime.onNotification({ method: 'thread/tokenUsage/updated', params: { threadId: 'main', tokenUsage: {
    total: { inputTokens: 160, outputTokens: 50, cachedInputTokens: 40 }, last: { totalTokens: 200 }, modelContextWindow: 1000,
  } } })
  runtime.onNotification({ method: 'turn/completed', params: { threadId: 'main', turn: { id: 'turn', status: 'completed' } } })
  assert.deepEqual(results, [{ inputTokens: 60, outputTokens: 30, cachedInputTokens: 10 }])
  runtime.onNotification({ method: 'turn/started', params: { threadId: 'main', turn: { id: 'empty' } } })
  runtime.onNotification({ method: 'turn/completed', params: { threadId: 'main', turn: { id: 'empty', status: 'completed' } } })
  assert.deepEqual(results[1], {})
  runtime.close()
})

test('读取 Codex 控制状态不会抢占 thread writer', async () => {
  const { runtime, getRpc } = createRuntime(async (method) => {
    if (method === 'initialize') return {}
    if (method === 'model/list') return { data: [], nextCursor: null }
    if (method === 'thread/read') return { thread: { id: 'thread-1' } }
    assert.fail(`不应调用 ${method}`)
  })

  await runtime.getControlState()
  assert.deepEqual(getRpc().calls.map((call) => call.method), ['initialize', 'model/list', 'thread/read'])
  assert.equal(getRpc().calls.at(-1).params.includeTurns, false)
  runtime.close()
})

test('发送前将 Codex active writer 冲突转换为结构化中文错误', async () => {
  const { runtime } = createRuntime(async (method) => {
    if (method === 'initialize') return {}
    if (method === 'model/list') return { data: [], nextCursor: null }
    if (method === 'thread/resume') throw new Error('thread thread-1 already has an active writer')
    assert.fail(`未处理的方法：${method}`)
  })

  await assert.rejects(runtime.prepareTurn(), (error) => {
    assert.equal(error.code, 'codex_thread_active_writer')
    assert.equal(error.statusCode, 409)
    assert.match(error.message, /另一个客户端/)
    return true
  })
  runtime.close()
})

test('Codex 仅在发送前 resume，并可在 Turn 结束后释放 writer', async () => {
  const { runtime, getRpc } = createRuntime(async (method) => {
    if (method === 'initialize') return {}
    if (method === 'model/list') return { data: [], nextCursor: null }
    if (method === 'thread/resume') return { thread: { id: 'thread-1' } }
    assert.fail(`未处理的方法：${method}`)
  })

  await runtime.prepareTurn()
  assert.equal(getRpc().calls.filter((call) => call.method === 'thread/resume').length, 1)
  const rpc = getRpc()
  runtime.releaseThreadWriter()
  assert.equal(rpc.closed, true)
  assert.equal(runtime.connected, false)
  assert.equal(runtime.threadLoaded, false)
})

test('发送已归档 Codex 会话时自动解归档并重试 resume', async () => {
  let resumeCount = 0
  const { runtime, getRpc } = createRuntime(async (method) => {
    if (method === 'initialize') return {}
    if (method === 'model/list') return { data: [], nextCursor: null }
    if (method === 'thread/resume') {
      resumeCount += 1
      if (resumeCount === 1) {
        throw new Error('session thread-1 is archived. Run `codex unarchive thread-1` to unarchive it first.')
      }
      return { thread: { id: 'thread-1' } }
    }
    if (method === 'thread/unarchive') return {}
    assert.fail(`未处理的方法：${method}`)
  })

  await runtime.prepareTurn()
  assert.deepEqual(getRpc().calls.map((call) => call.method), [
    'initialize',
    'model/list',
    'thread/resume',
    'thread/unarchive',
    'thread/resume',
  ])
  assert.equal(runtime.threadLoaded, true)
  runtime.close()
})

test('Codex 会话已被另一客户端解归档时继续 resume', async () => {
  let resumeCount = 0
  const { runtime } = createRuntime(async (method) => {
    if (method === 'initialize') return {}
    if (method === 'model/list') return { data: [], nextCursor: null }
    if (method === 'thread/resume') {
      resumeCount += 1
      if (resumeCount === 1) throw new Error('session thread-1 is archived. Run `codex unarchive thread-1` to unarchive it first.')
      return { thread: { id: 'thread-1' } }
    }
    if (method === 'thread/unarchive') throw new Error('no archived rollout found for thread id thread-1')
    assert.fail(`未处理的方法：${method}`)
  })

  await runtime.prepareTurn()
  assert.equal(runtime.threadLoaded, true)
  runtime.close()
})

test('Codex 会话解归档后的 writer 冲突仍转换为结构化中文错误', async () => {
  let resumeCount = 0
  const { runtime } = createRuntime(async (method) => {
    if (method === 'initialize') return {}
    if (method === 'model/list') return { data: [], nextCursor: null }
    if (method === 'thread/resume') {
      resumeCount += 1
      if (resumeCount === 1) throw new Error('session thread-1 is archived. Run `codex unarchive thread-1` to unarchive it first.')
      throw new Error('thread thread-1 already has an active writer')
    }
    if (method === 'thread/unarchive') return {}
    assert.fail(`未处理的方法：${method}`)
  })

  await assert.rejects(runtime.prepareTurn(), (error) => {
    assert.equal(error.code, 'codex_thread_active_writer')
    assert.equal(error.statusCode, 409)
    return true
  })
  runtime.close()
})

test('Codex 转发命令输出增量并保留失败或取消终态', () => {
  const { runtime } = createRuntime(() => ({}))
  const items = []
  runtime.on('timeline', item => items.push(item))
  runtime.onNotification({ method: 'item/commandExecution/outputDelta', params: { itemId: 'shell', delta: 'test output' } })
  runtime.onNotification({ method: 'item/completed', params: { item: { type: 'commandExecution', id: 'shell', exitCode: 1, status: 'completed' } } })
  runtime.onNotification({ method: 'item/completed', params: { item: { type: 'commandExecution', id: 'denied', status: 'declined' } } })
  assert.equal(items[0].detail.outputDelta, 'test output')
  assert.equal(items[1].status, 'failed')
  assert.equal(items[2].status, 'canceled')
})
