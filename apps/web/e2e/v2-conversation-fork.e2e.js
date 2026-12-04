import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright'
import { createApp } from '../../daemon/src/app.js'
import { ProviderRegistry } from '../../daemon/src/agent/providerRegistry.js'
import { RelayService } from '../../daemon/src/relay/relayService.js'
import { startRelayServer } from '../../../packages/relay/src/server.js'

test('回复复制按钮旁分支到新聊天，桌面与手机 Relay 自动打开新会话且只带选定历史', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'promptx-fork-ui-')))
  const worktrees = fs.mkdtempSync(path.join(os.tmpdir(), 'promptx-fork-trees-'))
  const previousRoot = process.env.PROMPTX_WORKTREES_DIR
  process.env.PROMPTX_WORKTREES_DIR = worktrees
  t.after(() => {
    if (previousRoot === undefined) delete process.env.PROMPTX_WORKTREES_DIR
    else process.env.PROMPTX_WORKTREES_DIR = previousRoot
    fs.rmSync(worktrees, { recursive: true, force: true })
  })
  const git = (...args) => execFileSync('git', ['-C', root, ...args])
  git('init', '-q')
  git('-c', 'user.name=PromptX', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', '初始提交')
  fs.writeFileSync(path.join(root, 'local-only'), '本地修改')
  let forkDirectory
  const deliveries = []
  const registry = new ProviderRegistry([{ id: 'codex', label: 'Codex', capabilities: {}, async forkSession({ reply, targetCwd }) {
    forkDirectory = targetCwd
    assert.equal(reply.messageId, 'first')
    return { nativeHandle: { threadId: randomUUID() }, inheritedTurnIds: ['first'] }
  }, createRuntime() {
    const runtime = new EventEmitter()
    runtime.getControlState = async () => ({ models: [], reasoningEfforts: [], currentModelId: '', currentReasoningEffort: '', contextUsage: null })
    const nativeTurns = []
    runtime.readHistorySnapshot = async () => runtime.threadId ? { sourceId: runtime.threadId, revision: JSON.stringify(nativeTurns), completeness: 'full', turns: structuredClone(nativeTurns) } : { status: 'unsupported' }
    runtime.startTurn = async (content, runId) => {
      deliveries.push(content)
      runtime.threadId ||= randomUUID()
      runtime.emit('handle', { threadId: runtime.threadId })
      const turn = { sourceTurnId: runId, runtimeTurnId: runId, status: 'running', startedAt: new Date().toISOString(), items: [{ providerMessageId: `user:${runId}`, item: { type: 'user_message', clientMessageId: runId, content } }] }
      nativeTurns.push(turn)
      setTimeout(() => {
        turn.status = 'completed'
        turn.finishedAt = new Date().toISOString()
        turn.items.push({ providerMessageId: `answer:${runId}`, item: { type: 'assistant_message', messageId: runId, phase: 'final_answer', text: '分支任务已完成' } })
        runtime.emit('timeline', { type: 'assistant_message', messageId: runId, phase: 'final_answer', text: '分支任务已完成' })
        runtime.emit('turnCompleted', { runId })
      }, 30)
      return {}
    }
    runtime.close = () => {}
    return runtime
  } }])
  const app = await createApp({ databasePath: ':memory:', assetsDir: path.join(root, 'uploads'), logger: false, relay: false,
    providerRegistry: registry, relayOptions: { configPath: path.join(root, 'relay.json'), identityPath: path.join(root, 'identity.json') } })
  await app.listen({ host: '127.0.0.1', port: 0 })
  const url = `http://127.0.0.1:${app.server.address().port}`
  const repo = app.sqliteRepository
  const project = repo.createProject({ repositoryRoot: root, displayName: '聊天分支验证' })
  const environment = repo.createEnvironment({ kind: 'local', cwd: root, repositoryRoot: root })
  const task = repo.createTask({ projectId: project.id, environmentId: environment.id, title: '原会话' })
  repo.createAgent(task.id, { providerId: 'codex', nativeHandle: { threadId: 'source' } })
  for (const [id, text] of [['first', '第一条回复'], ['later', '后续回复不要分支']]) {
    const turn = repo.createTurn(task.id, id)
    repo.updateTurn(turn.id, { status: 'completed', deliveryState: 'accepted', finishedAt: new Date().toISOString() })
    repo.appendTimeline(task.id, turn.id, { type: 'user_message', clientMessageId: id, content: [{ type: 'text', text: `${id} 问题` }] })
    repo.appendTimeline(task.id, turn.id, { type: 'assistant_message', messageId: id, phase: 'final_answer', text })
  }
  const original = repo.listTimelineRows(task.id)
  const browser = await chromium.launch({ headless: true })
  const relay = await startRelayServer({ logger: false, webDistDir: path.resolve('dist'), config: { host: '127.0.0.1', port: 0 } })
  const service = new RelayService({ localBaseUrl: url, logger: false, configPath: path.join(root, 'phone-relay.json'), identityPath: path.join(root, 'phone-identity.json') })
  t.after(async () => { await browser.close(); service.stop(); await relay.close(); await app.close(); fs.rmSync(root, { recursive: true, force: true }) })
  service.updateConfig({ enabled: true, relayUrl: `ws://127.0.0.1:${relay.port}/relay/ws`, appUrl: `http://127.0.0.1:${relay.port}` })
  for (let attempt = 0; !service.getStatus().connected && attempt < 100; attempt++) await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(service.getStatus().connected, true)
  for (const mobile of [false, true]) {
    const page = await browser.newPage({ viewport: { width: mobile ? 390 : 1440, height: 900 }, isMobile: mobile, hasTouch: mobile })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(mobile ? service.getOffer().url : url)
    if (mobile) await page.getByRole('button', { name: '原会话', exact: true }).click()
    await page.getByText('第一条回复', { exact: true }).filter({ visible: true }).first().waitFor()
    const reply = page.locator('.timeline-message').filter({ has: page.getByText('第一条回复', { exact: true }) }).first()
    if (!mobile) await reply.hover()
    const controls = await reply.locator('.message-meta button').evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-label')))
    assert.deepEqual(controls.slice(0, 2), ['复制消息', '分支到新聊天'])
    await reply.getByRole('button', { name: '分支到新聊天', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: mobile ? /创建新工作树/ : /使用当前工作区/ }).click()
    await page.locator('.pane-title').filter({ hasText: '原会话 · 分支' }).waitFor()
    await page.getByText('第一条回复', { exact: true }).filter({ visible: true }).first().waitFor()
    assert.equal(await page.getByText('后续回复不要分支', { exact: true }).filter({ visible: true }).count(), 0)
    assert.equal(fs.existsSync(path.join(forkDirectory, 'local-only')), !mobile)
    if (mobile) assert.match(execFileSync('git', ['-C', forkDirectory, 'branch', '--show-current'], { encoding: 'utf8' }), /^codex\/fork-/)
    else assert.equal(forkDirectory, root)
    assert.equal(deliveries.length, mobile ? 1 : 0)
    await page.locator('.composer-input:visible').fill(mobile ? '手机分支继续' : '桌面分支继续')
    await page.getByRole('button', { name: '发送', exact: true }).filter({ visible: true }).click()
    await page.getByText('分支任务已完成', { exact: true }).filter({ visible: true }).first().waitFor()
    assert.deepEqual(deliveries.at(-1), [{ type: 'text', text: mobile ? '手机分支继续' : '桌面分支继续' }])
    assert.doesNotMatch(deliveries.at(-1)[0].text, /后续回复不要分支/)
    assert.deepEqual(repo.listTimelineRows(task.id), original)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true)
    await page.screenshot({ path: `/tmp/promptx-conversation-fork-${mobile ? 'mobile' : 'desktop'}.png` })
    assert.equal(await page.locator('.timeline-sync-error:visible').count(), 0)
    assert.deepEqual(errors, [])
    await page.close()
  }
  assert.equal(repo.listTasks(project.id).length, 3)
})
