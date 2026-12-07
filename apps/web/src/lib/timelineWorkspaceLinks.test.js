import assert from 'node:assert/strict'
import test from 'node:test'
import { workspaceLinkForHref, workspaceLinksForTool } from './timelineWorkspaceLinks.js'

test('将 Timeline Markdown 中的工作区文件链接转换为抽屉目标', () => {
  assert.deepEqual(workspaceLinkForHref('/code/demo/src/App.vue#L12', '/code/demo'), {
    path: 'src/App.vue',
    intent: 'file',
    line: 12,
  })
  assert.deepEqual(workspaceLinkForHref('docs/My%20File.md', '/code/demo'), {
    path: 'docs/My File.md',
    intent: 'file',
    line: null,
  })
  assert.deepEqual(workspaceLinkForHref('/code/demo/src/App.vue:1065', '/code/demo'), {
    path: 'src/App.vue',
    intent: 'file',
    line: 1065,
  })
  assert.deepEqual(workspaceLinkForHref('src/App.vue:27:4', '/code/demo'), {
    path: 'src/App.vue',
    intent: 'file',
    line: 27,
  })
  assert.deepEqual(workspaceLinkForHref('docs/README.md:2', '/code/demo'), {
    path: 'docs/README.md',
    intent: 'file',
    line: 2,
  })
  assert.deepEqual(workspaceLinkForHref('/Users/bravf/code/plane-shooter/art/player-plane-preview.png', '/Users/bravf/code/plane-shooter'), {
    path: 'art/player-plane-preview.png',
    intent: 'file',
    line: null,
  })
  assert.deepEqual(workspaceLinkForHref('/Users/bravf/code/dongdong/outputs/english-audio/account-up.m4a', '/Users/bravf/code/dongdong'), {
    path: 'outputs/english-audio/account-up.m4a',
    intent: 'file',
    line: null,
  })
})

test('Timeline Markdown 外链和工作区外路径不进入抽屉', () => {
  assert.equal(workspaceLinkForHref('https://example.com/docs', '/code/demo'), null)
  assert.equal(workspaceLinkForHref('/api/health', '/code/demo'), null)
  assert.equal(workspaceLinkForHref('../secret.txt', '/code/demo'), null)
})

test('提取 Codex fileChange 的多个文件路径并标记为 Diff', () => {
  const links = workspaceLinksForTool({
    type: 'tool_call',
    name: '文件修改',
    detail: { type: 'fileChange', changes: [{ path: 'src/App.vue' }, { path: 'src/api.js' }] },
  })
  assert.deepEqual(links, [
    { path: 'src/App.vue', intent: 'diff', line: null },
    { path: 'src/api.js', intent: 'diff', line: null },
  ])
})

test('提取 Claude input 和行号并标记为文件预览', () => {
  const links = workspaceLinksForTool({
    type: 'tool_call',
    name: 'Read',
    detail: { type: 'claude_tool', input: { file_path: 'src/index.js', start_line: 12 } },
  })
  assert.deepEqual(links, [{ path: 'src/index.js', intent: 'file', line: 12 }])
})

test('解析 ACP JSON rawInput 并将工作区绝对路径转为相对路径', () => {
  const links = workspaceLinksForTool({
    type: 'tool_call',
    name: 'edit_file',
    detail: { type: 'acp_tool', rawInput: '{"filePath":"/code/demo/README.md"}' },
  }, '/code/demo')
  assert.deepEqual(links, [{ path: 'README.md', intent: 'diff', line: null }])
})

test('将 Windows 工具绝对路径按工作区转换为相对路径', () => {
  const links = workspaceLinksForTool({
    type: 'tool_call',
    name: '文件修改',
    detail: { type: 'fileChange', changes: [{ path: 'D:/code/promptx/apps/web/src/App.vue' }] },
  }, 'd:\\code\\promptx')

  assert.deepEqual(links, [{ path: 'apps/web/src/App.vue', intent: 'diff', line: null }])
})

test('将 Windows Markdown 绝对路径转换为工作区文件链接', () => {
  assert.deepEqual(workspaceLinkForHref('D:\\code\\promptx\\README.md:18', 'd:/code/promptx'), {
    path: 'README.md',
    intent: 'file',
    line: 18,
  })
})

test('识别带前导斜杠的 Windows 报告链接及编码和行号', () => {
  for (const name of ['test-plan-2026-09-06.md', 'qa-report-2026-09-06.md']) {
    assert.deepEqual(workspaceLinkForHref(`/D:/code/promptx/docs/${name}`, 'D:\\code\\promptx'), {
      path: `docs/${name}`, intent: 'file', line: null,
    })
  }
  assert.deepEqual(workspaceLinkForHref('/d%3A/code/promptx/docs/My%20File.md:12', 'D:/code/promptx'), {
    path: 'docs/My File.md', intent: 'file', line: 12,
  })
  assert.deepEqual(workspaceLinkForHref('/D:/code/promptx/README.md#L8', '/d:/code/promptx'), {
    path: 'README.md', intent: 'file', line: 8,
  })
})

test('带前导斜杠的 Windows 路径仍拒绝工作区之外的文件', () => {
  for (const href of ['/E:/code/promptx/secret.md', '/D:/code/promptx-other/secret.md', '/D:/other/secret.md']) {
    assert.equal(workspaceLinkForHref(href, 'D:/code/promptx'), null)
  }
})

test('拒绝其他 Windows 目录和盘符中的工具路径', () => {
  const item = {
    type: 'tool_call',
    name: '文件修改',
    detail: { type: 'fileChange', changes: [
      { path: 'D:/code/another/file.js' },
      { path: 'F:/code/promptx/file.js' },
    ] },
  }

  assert.deepEqual(workspaceLinksForTool(item, 'D:\\code\\promptx'), [])
})

test('不从命令文本猜测文件，并拒绝工作区外路径', () => {
  assert.deepEqual(workspaceLinksForTool({
    type: 'tool_call',
    name: 'shell',
    detail: { type: 'commandExecution', command: 'cat src/secret.txt', path: '/outside/secret.txt' },
  }, '/code/demo'), [])
})
