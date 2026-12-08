import assert from 'node:assert/strict'
import test from 'node:test'

import { renderCodexMarkdown, renderPlainCodexMarkdown } from './codexMarkdown.js'

test('renderCodexMarkdown renders fenced code blocks and lists', async () => {
  const html = await renderCodexMarkdown([
    '# 标题',
    '',
    '- 一',
    '- 二',
    '',
    '```js',
    'console.log(1)',
    '```',
  ].join('\n'))

  assert.match(html, /<ul>/)
  assert.match(html, /class="codex-code-block codex-code-block--labeled"/)
  assert.match(html, /class="codex-code-block__language">JavaScript</)
  assert.match(html, /class="codex-code-block__copy" data-copy-code="1"/)
  assert.match(html, /<pre><code class="language-js">/)
  assert.match(html, /style="color:[^"]+"/)
  assert.match(html.replace(/<[^>]+>/g, ''), /console\.log\(1\)/)
})

test('renderCodexMarkdown renders react language badge', async () => {
  const html = await renderCodexMarkdown([
    '```react',
    'export default function Hello() {',
    '  return <div>Hello</div>',
    '}',
    '```',
  ].join('\n'))

  assert.match(html, /class="codex-code-block__language">React</)
  assert.match(html, /<pre><code class="language-react">/)
})

test('renderCodexMarkdown renders shell variant language badges', async () => {
  const html = await renderCodexMarkdown([
    '```fish',
    'echo hello',
    '```',
    '',
    '```ps1',
    'Write-Host "hello"',
    '```',
    '',
    '```csh',
    'echo hello',
    '```',
  ].join('\n'))

  assert.match(html, /class="codex-code-block__language">Fish</)
  assert.match(html, /class="codex-code-block__language">PowerShell</)
  assert.match(html, /class="codex-code-block__language">Bash</)
})

test('renderCodexMarkdown renders common config and style language badges', async () => {
  const html = await renderCodexMarkdown([
    '```scss',
    '$color: #0f0;',
    '```',
    '',
    '```toml',
    'title = "PromptX"',
    '```',
    '',
    '```cs',
    'Console.WriteLine("hi");',
    '```',
  ].join('\n'))

  assert.match(html, /class="codex-code-block__language">SCSS</)
  assert.match(html, /class="codex-code-block__language">TOML</)
  assert.match(html, /class="codex-code-block__language">C#</)
})

test('renderCodexMarkdown renders copy button for unlabeled fenced block', async () => {
  const html = await renderCodexMarkdown([
    '```',
    'plain text block',
    '```',
  ].join('\n'), {
    copyLabel: '复制',
    copyAriaLabel: '复制代码',
  })

  assert.match(html, /class="codex-code-block__language-placeholder"/)
  assert.match(html, /class="codex-code-block__copy" data-copy-code="1" aria-label="复制代码">复制</)
})

test('renderCodexMarkdown keeps multiple fenced blocks in order', async () => {
  const html = await renderCodexMarkdown([
    '```ts',
    'const answer: number = 42',
    '```',
    '',
    '| A | B |',
    '| - | - |',
    '| 1 | 2 |',
    '',
    '```sql',
    'SELECT * FROM tasks;',
    '```',
  ].join('\n'))

  const tsIndex = html.indexOf('language-ts')
  const tableIndex = html.indexOf('<div class="codex-table-wrap">')
  const sqlIndex = html.indexOf('language-sql')

  assert.notEqual(tsIndex, -1)
  assert.notEqual(tableIndex, -1)
  assert.notEqual(sqlIndex, -1)
  assert.equal(tsIndex < tableIndex, true)
  assert.equal(tableIndex < sqlIndex, true)
})

test('renderPlainCodexMarkdown keeps fenced code plain', () => {
  const html = renderPlainCodexMarkdown([
    '```js',
    'console.log(1)',
    '```',
  ].join('\n'))

  assert.doesNotMatch(html, /codex-code-block/)
  assert.match(html, /<pre><code class="language-js">/)
  assert.match(html, /console\.log\(1\)/)
})

test('renderCodexMarkdown escapes raw html and hardens links', async () => {
  const html = await renderCodexMarkdown('<script>alert(1)</script>\n\n[link](https://example.com)')

  assert.doesNotMatch(html, /<script>/)
  assert.match(html, /target="_blank"/)
  assert.match(html, /rel="noreferrer noopener"/)
})

test('Markdown 图片路径中的转义点会还原为正常文件路径', async () => {
  const html = await renderCodexMarkdown('![玩家飞机预览](/Users/bravf/code/plane-shooter/art/player-plane-preview\\.png)')

  assert.match(html, /data-workspace-image-path="\/Users\/bravf\/code\/plane-shooter\/art\/player-plane-preview\.png"/)
  assert.match(html, /data-local-image="1"/)
  assert.doesNotMatch(html, /src="\/Users\/bravf/)
  assert.doesNotMatch(html, /preview\\\.png/)
})

test('工作区内的 Markdown 图片首次渲染为加载占位', async () => {
  const markdown = '![玩家飞机预览](/Users/bravf/code/plane-shooter/art/player-plane-preview\\.png)'
  const options = {
    workspaceCwd: '/Users/bravf/code/plane-shooter',
  }
  const html = await renderCodexMarkdown(markdown, options)
  const plainHtml = renderPlainCodexMarkdown(markdown, options)

  for (const rendered of [plainHtml, html]) {
    assert.match(rendered, /data-workspace-image-path="art\/player-plane-preview\.png"/)
    assert.match(rendered, /data-workspace-image-state="loading"/)
    assert.match(rendered, />图片加载中<\/span>/)
    assert.doesNotMatch(rendered, /src="\/Users\/bravf/)
  }
})

test('Markdown 文件预览按当前文件目录解析相对图片和链接', async () => {
  const markdown = '![图](../images/diagram.png)\n\n[说明](../README.md)'
  const options = { workspaceCwd: '/repo', workspaceRelativeBase: 'docs/guide' }
  const html = renderPlainCodexMarkdown(markdown, options)

  assert.match(html, /data-workspace-image-path="docs\/images\/diagram\.png"/)
  assert.match(html, /href="docs\/README\.md"/)
})

test('Markdown 标题生成片段链接可用的锚点，片段链接留在当前文档', () => {
  const html = renderPlainCodexMarkdown('[目录](#usage)\n\n## Usage\n\n## Usage')
  assert.match(html, /<a href="#usage" data-markdown-anchor="1">目录<\/a>/)
  assert.match(html, /<h2 id="usage">Usage<\/h2>/)
  assert.match(html, /<h2 id="usage-1">Usage<\/h2>/)
})

test('文件名不自动变成网址，显式网址和文件链接保持可点击', async () => {
  const input = 'AGENTS.md README.md index.html package.json src/main.js\n\nhttps://example.com/docs http://example.com\n\n[项目说明](AGENTS.md) [网站](https://example.com)'
  for (const render of [renderCodexMarkdown, renderPlainCodexMarkdown]) {
    const html = await render(input)
    assert.doesNotMatch(html, /href="http:\/\/(?:AGENTS|README|index|package|src)/i)
    assert.match(html, /AGENTS\.md README\.md index\.html package\.json src\/main\.js/)
    assert.match(html, /href="https:\/\/example\.com\/docs"/)
    assert.match(html, /href="http:\/\/example\.com"/)
    assert.match(html, /href="AGENTS\.md"/)
    assert.match(html, />项目说明<\/a>/)
    assert.match(html, />网站<\/a>/)
    assert.equal((html.match(/<a /g) || []).length, 4)
  }
})

test('自动链接在中文标点后正确结束', async () => {
  const input = '本地应用运行在 http://127.0.0.1:8787/，PromptX 服务名为“YY Agent 本地应用”。'
  for (const render of [renderCodexMarkdown, renderPlainCodexMarkdown]) {
    const html = await render(input)

    assert.match(html, /<a href="http:\/\/127\.0\.0\.1:8787\/"[^>]*>http:\/\/127\.0\.0\.1:8787\/<\/a>，PromptX/)
    assert.doesNotMatch(html, /href="http:\/\/127\.0\.0\.1:8787\/%EF%BC%8CPromptX/)
  }
})

test('视频链接标记播放目标，普通文件与外链保持原行为', async () => {
  for (const render of [renderCodexMarkdown, renderPlainCodexMarkdown]) {
    const html = await render('[仓鼠](/code/demo/output/仓鼠.mp4) [代码](src/a.js) [外链](https://example.com/a.mp4)', { workspaceCwd: '/code/demo' })
    assert.match(html, /data-workspace-video-path="output\/仓鼠.mp4"/)
    assert.equal((html.match(/data-workspace-video-path=/g) || []).length, 1)
  }
})

test('音频链接识别编码路径、大小写和定位后缀，外链与工作区外路径不进入本机播放器', async () => {
  for (const render of [renderCodexMarkdown, renderPlainCodexMarkdown]) {
    const html = await render('[听发音](audio/%E5%8F%91%E9%9F%B3.WAV?download=1) [配音](/code/demo/audio/voice.m4a#L2) [音乐](audio/song.mp3) [外链](https://example.com/voice.mp3) [越界](/other/voice.wav)', { workspaceCwd: '/code/demo' })
    assert.match(html, /data-workspace-audio-path="audio\/发音.WAV"/)
    assert.match(html, /data-workspace-audio-path="audio\/voice.m4a"/)
    assert.match(html, /data-workspace-audio-path="audio\/song.mp3"/)
    assert.equal((html.match(/data-workspace-audio-path=/g) || []).length, 3)
    assert.equal((html.match(/title="点击播放音频"/g) || []).length, 3)
  }
})

test('代码块中的美元替换符保持原文', async () => {
  const source = "$$ $& $` $' $1"
  const html = await renderCodexMarkdown(`\`\`\`text\n${source}\n\`\`\``)
  const code = html.match(/<pre><code[^>]*>([\s\S]*?)<\/code><\/pre>/)?.[1]
  assert.ok(code)
  assert.equal(code.replace(/<[^>]+>/g, '').replaceAll('&amp;', '&').replaceAll('&#39;', "'").trim(), source)
})
