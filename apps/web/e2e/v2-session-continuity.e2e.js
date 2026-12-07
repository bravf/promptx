import { RelayService } from '../../daemon/src/relay/relayService.js'
import { startRelayServer } from '../../../packages/relay/src/server.js'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright'
import { createApp } from '../../daemon/src/app.js'
import { ProviderRegistry } from '../../daemon/src/agent/providerRegistry.js'

function createPdfFixture() {
  const pageContent = 'BT /F1 18 Tf 72 720 Td (PDF preview works) Tj ET'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(pageContent)} >>\nstream\n${pageContent}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let document = '%PDF-1.4\n'
  const offsets = [0]
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(document))
    document += `${index + 1} 0 obj\n${object}\nendobj\n`
  }
  const xrefOffset = Buffer.byteLength(document)
  document += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`
  document += offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')
  document += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  return Buffer.from(document)
}

test('待发消息跨刷新和设备恢复、用量面板与跨 Provider 交接', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'promptx-session-ui-')))
  const runtimes = []
  const registry = new ProviderRegistry(['codex', 'claude'].map(id => ({
    id, label: id === 'codex' ? 'Codex' : 'Claude Code', capabilities: {}, createRuntime() {
      const runtime = new EventEmitter()
      runtime.getControlState = async () => ({ models: [], reasoningEfforts: [], currentModelId: '', currentReasoningEffort: '', contextUsage: null })
      runtime.readHistorySnapshot = async () => ({ status: 'unsupported' })
      runtime.prepareTurn = async () => runtime.emit('handle', { sessionId: `native-${id}-${runtimes.length}` })
      runtime.startTurn = async (content, runId) => { runtime.runId = runId; runtime.content = content; runtime.received ||= []; runtime.received.push(content); return { deliveryAccepted: true } }
      runtime.readQuota = async () => ({ status: 'available', windows: [{ label: '5 小时额度', usedPercent: 32, resetsAt: '2026-12-05T00:00:00Z' }] })
      runtime.cancel = async () => runtime.emit('turnCanceled', { runId: runtime.runId })
      runtime.close = () => {}
      runtimes.push(runtime)
      return runtime
    },
  })))
  const app = await createApp({ databasePath: ':memory:', assetsDir: path.join(root, 'uploads'), providerRegistry: registry,
    logger: false, relay: false, usageOptions: { readClaude: async () => ({ status: 'available', windows: [] }) },
    relayOptions: { configPath: path.join(root, 'relay.json'), identityPath: path.join(root, 'identity.json') } })
  await app.listen({ host: '127.0.0.1', port: 0 })
  const url = `http://127.0.0.1:${app.server.address().port}`
  const repo = app.sqliteRepository
  const project = repo.createProject({ repositoryRoot: root, displayName: '连续会话验证' })
  fs.writeFileSync(path.join(root, 'preview.pdf'), createPdfFixture())
  fs.mkdirSync(path.join(root, 'docs', 'images'), { recursive: true })
  fs.writeFileSync(path.join(root, 'README.md'), '# 根目录说明\n\n目标行')
  fs.writeFileSync(path.join(root, 'docs', 'guide.md'), '# 预览标题\n\n[本节](#预览标题)\n\n**加粗内容**\n\n![示意图](images/diagram.svg)\n\n[根目录说明](../README.md)\n\n[跳到说明行](../README.md:3)')
  fs.writeFileSync(path.join(root, 'docs', 'images', 'diagram.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60"><rect width="120" height="60" fill="#2875ad"/></svg>')
  fs.writeFileSync(path.join(root, '插图.SVG'), '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="80"><rect width="160" height="80" fill="#2875ad"/></svg>')
  const environment = repo.createEnvironment({ kind: 'local', cwd: root, repositoryRoot: root })
  const task = repo.createTask({ projectId: project.id, environmentId: environment.id, title: '队列与交接' })
  repo.createAgent(task.id, { providerId: 'codex' })
  const welcome = repo.createTurn(task.id, 'welcome')
  repo.updateTurn(welcome.id, { status: 'completed', finishedAt: new Date().toISOString() })
  repo.appendTimeline(task.id, welcome.id, { type: 'assistant_message', messageId: 'welcome', phase: 'final_answer', text: '请继续开发' })
  repo.appendTimeline(task.id, welcome.id, { type: 'tool_call', callId: 'welcome-edit', name: '文件修改', status: 'completed', detail: { type: 'fileChange', changes: [
    { path: path.join(root, 'README.md'), kind: { type: 'add' }, diff: '# 根目录说明\n\n目标行' },
    { path: path.join(root, 'docs/guide.md'), kind: { type: 'update' }, diff: '@@ -1 +1 @@\n-# 旧标题\n+# 临时标题' },
  ] } })
  repo.appendTimeline(task.id, welcome.id, { type: 'tool_call', callId: 'welcome-edit-again', name: '文件修改', status: 'completed', detail: { type: 'fileChange', changes: [
    { path: path.join(root, 'docs/guide.md'), kind: { type: 'update' }, diff: '@@ -1 +1 @@\n-# 临时标题\n+# 预览标题' },
  ] } })
  repo.appendTimeline(task.id, welcome.id, { type: 'system_notice', code: 'file_change_summary', text: '', fileChanges: [
    { path: 'README.md', additions: 3, deletions: 0 },
    { path: 'docs/guide.md', additions: 1, deletions: 1 },
  ] })
  for (let index = 0; index < 55; index++) { const turn = repo.createTurn(task.id, `history-${index}`); repo.updateTurn(turn.id, { status: 'completed', finishedAt: new Date().toISOString() }) }
  const browser = await chromium.launch({ headless: true })
  t.after(async () => { await browser.close(); await app.close(); fs.rmSync(root, { recursive: true, force: true }) })
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(url)
  await page.getByText('请继续开发', { exact: true }).waitFor({ timeout: 10000 }).catch(async error => { console.log(await page.locator('body').innerText(), errors); await page.screenshot({ path: '/tmp/promptx-session-ui-failure.png' }); throw error })
  await page.getByText('已编辑 2 个文件', { exact: true }).waitFor()
  await page.getByRole('button', { name: 'README.md +3 -0', exact: true }).waitFor()
  await page.getByRole('button', { name: 'docs/guide.md +1 -1', exact: true }).waitFor()
  const composer = page.locator('.composer-input')
  let dropFirstAcknowledgment = true
  await page.route('**/api/v2/tasks/*/queue', async route => {
    if (route.request().method() === 'POST' && dropFirstAcknowledgment) {
      dropFirstAcknowledgment = false
      await route.fetch()
      await route.abort('failed')
    } else await route.continue()
  })
  await page.evaluate(() => {
    window.__queuePanelShown = false
    window.__queuePanelObserver = new MutationObserver(() => {
      if (document.querySelector('.queue-panel')) window.__queuePanelShown = true
    })
    window.__queuePanelObserver.observe(document.body, { childList: true, subtree: true })
  })
  await composer.fill('先完成第一步')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await page.getByRole('button', { name: '加入待发队列', exact: true }).waitFor()
  await page.waitForFunction(() => document.querySelector('.composer-input')?.value === '先完成第一步')
  await page.getByRole('button', { name: '加入待发队列', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.composer-input')?.value === '')
  await page.waitForTimeout(250)
  assert.equal(await page.evaluate(() => { window.__queuePanelObserver.disconnect(); return window.__queuePanelShown }), false, '普通发送完成时不应闪现待发队列面板')
  assert.equal(repo.listAllTaskTurns(task.id).length, 57, '确认响应丢失后重试不能重复执行')
  await composer.fill('然后完成第二步')
  await page.locator('input[type=file]').setInputFiles({ name: 'queued-note.txt', mimeType: 'text/plain', buffer: Buffer.from('队列附件内容') })
  await page.getByText('queued-note.txt', { exact: true }).waitFor()
  assert.equal(await page.getByRole('button', { name: '加入待发队列', exact: true }).isEnabled(), true, 'Turn 运行中发送按钮仍可用')
  await page.getByRole('button', { name: '加入待发队列', exact: true }).click()
  const queue = page.getByRole('region', { name: '待发消息队列' })
  await queue.getByText('然后完成第二步', { exact: false }).waitFor()
  await queue.getByText('[附件：queued-note.txt]', { exact: false }).waitFor()
  await composer.fill('后续消息保留')
  await page.getByRole('button', { name: '加入待发队列', exact: true }).click()
  await queue.getByText('后续消息保留', { exact: false }).waitFor()
  const queuePanel = await queue.elementHandle()
  assert.equal(runtimes[0].received.length, 1, '当前 Turn 运行时，新消息只入队，不会并发投递')
  await queue.getByRole('button', { name: '暂停队列', exact: true }).click()
  await page.waitForTimeout(250)
  assert.equal(await queuePanel.evaluate(element => element.isConnected), true, '队列暂停状态更新时保留原面板节点')
  assert.equal(await queue.getByRole('button', { name: '编辑', exact: true }).count(), 2, '队列中的每条待发消息都能编辑')
  await page.evaluate(() => {
    window.__revokedObjectUrls = []
    const revokeObjectURL = URL.revokeObjectURL.bind(URL)
    URL.revokeObjectURL = url => { window.__revokedObjectUrls.push(url); revokeObjectURL(url) }
  })
  await composer.fill('被替换的草稿')
  await page.locator('input[type=file]').setInputFiles({ name: 'draft-image.png', mimeType: 'image/png', buffer: Buffer.from('image preview') })
  await page.getByText('draft-image.png', { exact: true }).waitFor()
  await page.locator('.attachment-preview img').waitFor()
  const draftPreviewUrl = await page.locator('.attachment-preview img').getAttribute('src')
  await queue.locator('li').nth(0).getByRole('button', { name: '编辑', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.composer-input')?.value === '然后完成第二步')
  await page.waitForFunction(url => window.__revokedObjectUrls.includes(url), draftPreviewUrl)
  assert.equal(await page.evaluate(() => document.activeElement === document.querySelector('.composer-input')), true, '恢复队列消息后聚焦输入框')
  await page.locator('.attachment-list').getByText('queued-note.txt', { exact: true }).waitFor()
  assert.equal(await queue.getByText('然后完成第二步', { exact: false }).count(), 0, '编辑时从待发队列取出这条消息')
  await queue.getByText('后续消息保留', { exact: false }).waitFor()
  await composer.fill('第二步改成加测试')
  await page.getByRole('button', { name: '加入待发队列', exact: true }).click()
  await queue.getByText('第二步改成加测试', { exact: false }).waitFor()
  await queue.getByText('[附件：queued-note.txt]', { exact: false }).waitFor()
  await queue.locator('li').nth(0).getByRole('button', { name: '删除', exact: true }).click()
  await queue.getByText('后续消息保留', { exact: false }).waitFor({ state: 'detached' })
  await queue.getByText('第二步改成加测试', { exact: false }).waitFor()
  assert.equal(await queue.getByText('后续消息保留', { exact: false }).count(), 0, '删除未编辑的后续消息后继续验证投递')
  await page.waitForTimeout(250)
  assert.equal(await queuePanel.evaluate(element => element.isConnected), true, '编辑后重新入队时保留原面板节点')
  await page.reload()
  await queue.getByText('第二步改成加测试', { exact: false }).waitFor()
  await queue.getByText('[附件：queued-note.txt]', { exact: false }).waitFor()
  await page.getByRole('button', { name: '用量与额度', exact: true }).click()
  await page.getByText('已用 32%', { exact: true }).waitFor()
  await page.getByText('最近轮次明细（最多 50 轮）', { exact: true }).click()
  const pageScroll = await page.getByRole('dialog').evaluate(el => {
    const rect = el.getBoundingClientRect(), body = el.lastElementChild
    body.scrollTop = body.scrollHeight
    return { top: rect.top, bottom: rect.bottom, scrollTop: body.scrollTop, overflow: body.scrollHeight > body.clientHeight }
  })
  assert.ok(pageScroll.top >= 0 && pageScroll.bottom <= 960)
  assert.ok(pageScroll.overflow && pageScroll.scrollTop > 0)

  await page.waitForTimeout(300)
  await page.screenshot({ path: '/tmp/promptx-session-usage-desktop.png' })
  await page.getByRole('button', { name: '关闭', exact: true }).last().click()

  await page.getByRole('button', { name: '浏览文件', exact: true }).click()
  await page.getByRole('button', { name: 'preview.pdf', exact: true }).click()
  const pdfPage = page.locator('canvas[aria-label="第 1 页"]')
  await pdfPage.waitFor()
  await page.waitForFunction(() => {
    const canvas = document.querySelector('canvas[aria-label="第 1 页"]')
    if (!canvas?.width || !canvas?.height) return false
    const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data
    for (let index = 0; index < pixels.length; index += 16) {
      if (pixels[index] < 220 || pixels[index + 1] < 220 || pixels[index + 2] < 220) return true
    }
    return false
  })
  assert.equal(await page.getByText('二进制文件暂不支持预览', { exact: true }).count(), 0)
  await page.getByRole('button', { name: '插图.SVG', exact: true }).click()
  const image = page.getByRole('img', { name: '插图.SVG', exact: true })
  await image.waitFor()
  assert.deepEqual(await image.evaluate(async element => {
    await element.decode()
    return [element.naturalWidth, element.naturalHeight]
  }), [160, 80])
  await page.getByRole('button', { name: 'docs', exact: true }).click()
  await page.getByRole('button', { name: 'guide.md', exact: true }).click()
  await page.getByRole('heading', { name: '预览标题', exact: true }).waitFor()
  await page.getByText('加粗内容', { exact: true }).waitFor()
  const sectionLink = page.getByRole('link', { name: '本节', exact: true })
  assert.equal(await sectionLink.getAttribute('target'), null)
  await sectionLink.click()
  const markdownImage = page.locator('.codex-markdown img[alt="示意图"]')
  await markdownImage.waitFor()
  assert.deepEqual(await markdownImage.evaluate(async element => {
    await element.decode()
    return [element.naturalWidth, element.naturalHeight]
  }), [120, 60])
  assert.equal(await page.getByRole('link', { name: '根目录说明', exact: true }).getAttribute('href'), 'README.md')
  await page.getByRole('link', { name: '跳到说明行', exact: true }).click()
  await page.locator('tr[data-preview-line="3"].is-target-line').waitFor()

  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
  const relay = await startRelayServer({ logger: false, webDistDir: path.resolve('dist'), config: { host: '127.0.0.1', port: 0 } })
  const service = new RelayService({ localBaseUrl: url, logger: false, configPath: path.join(root, 'mobile-relay.json'), identityPath: path.join(root, 'mobile-identity.json') })
  t.after(async () => { service.stop(); await relay.close() })
  service.updateConfig({ enabled: true, relayUrl: `ws://127.0.0.1:${relay.port}/relay/ws`, appUrl: `http://127.0.0.1:${relay.port}` })
  for (let attempt = 0; !service.getStatus().connected && attempt < 100; attempt++) await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(service.getStatus().connected, true)
  await mobile.goto(service.getOffer().url)
  await mobile.getByText('队列与交接', { exact: true }).first().click()
  await mobile.getByRole('region', { name: '待发消息队列' }).getByText('第二步改成加测试', { exact: false }).waitFor()
  await mobile.waitForTimeout(300)
  await mobile.screenshot({ path: '/tmp/promptx-session-queue-mobile.png' })
  await mobile.getByRole('button', { name: '用量与额度', exact: true }).click()
  await mobile.getByText('已用 32%', { exact: true }).waitFor()
  await mobile.getByText('最近轮次明细（最多 50 轮）', { exact: true }).click()
  const mobileScroll = await mobile.getByRole('dialog').evaluate(el => {
    const rect = el.getBoundingClientRect(), body = el.lastElementChild
    body.scrollTop = body.scrollHeight
    return { top: rect.top, bottom: rect.bottom, scrollTop: body.scrollTop, overflow: body.scrollHeight > body.clientHeight }
  })
  assert.ok(mobileScroll.top >= 0 && mobileScroll.bottom <= 844)
  assert.ok(mobileScroll.overflow && mobileScroll.scrollTop > 0)

  await mobile.waitForTimeout(300)
  await mobile.screenshot({ path: '/tmp/promptx-session-usage-mobile.png' })
  await mobile.getByRole('button', { name: '关闭', exact: true }).last().click()
  const bounds = await mobile.getByRole('button', { name: '任务详情', exact: true }).boundingBox()
  assert.ok(bounds.x + bounds.width <= 390, `手机工具栏越界：${JSON.stringify(bounds)}`)
  assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true)
  for (const theme of ['promptx-stone-dark', 'promptx-paper-orange']) {
    await mobile.evaluate(theme => localStorage.setItem('promptx:theme-id', theme), theme)
    await mobile.reload()
    await mobile.getByRole('region', { name: '待发消息队列' }).waitFor()
  }
  await mobile.close()
  const active = runtimes.find(runtime => runtime.runId)
  active.emit('turnCompleted', { runId: active.runId, usage: { inputTokens: 100, outputTokens: 20 } })
  await queue.getByRole('button', { name: '继续发送', exact: true }).click()
  await page.getByText('第二步改成加测试', { exact: true }).first().waitFor()
  assert.equal(active.received.length, 2)
  assert.equal(active.received[1][0].text, '第二步改成加测试')
  assert.equal(active.received[1][1].name, 'queued-note.txt')
  assert.equal(fs.readFileSync(active.received[1][1].absolutePath, 'utf8'), '队列附件内容')
  active.emit('turnCompleted', { runId: active.runId, usage: { inputTokens: 50, outputTokens: 10 } })
  await page.getByRole('button', { name: '切换 Agent', exact: true }).click()
  await page.getByRole('textbox', { name: '切换后的指令' }).waitFor()
  assert.match(await page.getByRole('textbox', { name: '切换后的指令' }).inputValue(), /接续当前会话/)
  assert.equal(await page.getByRole('button', { name: '切换并发送', exact: true }).isEnabled(), true)
  await page.getByText(/^历史上下文预览/).click()
  await page.locator('.context-preview').getByText(/请继续开发/).waitFor()
  await page.getByRole('textbox', { name: '切换后的指令' }).fill('请用 Claude 继续实现测试')
  await page.waitForTimeout(300)
  await page.screenshot({ path: '/tmp/promptx-session-handoff-desktop.png' })
  await page.getByRole('button', { name: '切换并发送', exact: true }).click()
  await page.getByText('请用 Claude 继续实现测试', { exact: true }).first().waitFor()
  assert.equal(repo.listTasks(project.id).length, 1)
  assert.equal(repo.getTaskAgent(task.id).providerId, 'claude')
  await page.getByText('已从 codex 切换到 claude', { exact: true }).waitFor()
  assert.equal(repo.listProviderSessions(repo.getTaskAgent(task.id).id).length, 2)
  const remoteSwitch = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
  await remoteSwitch.goto(service.getOffer().url)
  await remoteSwitch.getByRole('button', { name: '队列与交接', exact: true }).first().click()
  await remoteSwitch.getByText('已从 codex 切换到 claude', { exact: true }).waitFor()
  const targetRuntime = runtimes.find(runtime => runtime.runId && runtime.content?.some(block => block.text === '请用 Claude 继续实现测试'))
  targetRuntime.emit('turnCompleted', { runId: targetRuntime.runId })
  await remoteSwitch.getByRole('button', { name: '切换 Agent', exact: true }).click()
  assert.match(await remoteSwitch.getByRole('textbox', { name: '切换后的指令' }).inputValue(), /接续当前会话/)
  await remoteSwitch.getByRole('textbox', { name: '切换后的指令' }).fill('切回 Codex 接续')
  await remoteSwitch.getByRole('button', { name: '切换并发送', exact: true }).click()
  await remoteSwitch.getByText('已从 claude 切换到 codex', { exact: true }).waitFor()
  assert.equal(repo.getTaskAgent(task.id).providerId, 'codex')
  assert.equal(repo.listTasks(project.id).length, 1)
  await remoteSwitch.getByRole('dialog').waitFor({ state: 'hidden' })
  await remoteSwitch.waitForTimeout(300)
  await remoteSwitch.screenshot({ path: '/tmp/promptx-provider-switch-mobile.png' })
  await remoteSwitch.close()
  assert.deepEqual(errors, [])
})
