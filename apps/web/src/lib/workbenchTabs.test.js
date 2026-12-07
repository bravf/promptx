import assert from 'node:assert/strict'
import test from 'node:test'
import { closeEmptyGroup, closeTab, createLayout, findNode, groups, layoutRects, moveTab, openTab, restoreWorkbenchLayout, rightNeighborGroupId, splitGroup } from './workbenchTabs.js'

test('同一会话的文件共用浏览标签，并保留最新路径和行号', () => {
  const layout = createLayout()
  const first = openTab(layout, { type: 'files', taskId: 'a', path: 'src/a.js', line: 1 })
  openTab(layout, { type: 'files', taskId: 'a', path: 'src/b.js', line: 20 })
  assert.equal(layout.root.tabs.length, 1)
  assert.equal(layout.root.activeId, first)
  assert.equal(layout.root.tabs[0].line, 20)
  assert.equal(layout.root.tabs[0].path, 'src/b.js')
  openTab(layout, { type: 'files', taskId: 'a' })
  assert.equal(layout.root.tabs[0].path, 'src/b.js')
})

test('本次 Diff 使用独立标签，按 Turn 隔离并在刷新布局后保留标识', () => {
  const layout = createLayout()
  const workspaceDiff = openTab(layout, { type: 'diff', taskId: 'a' })
  const first = openTab(layout, { type: 'turn-diff', taskId: 'a', turnId: 'turn-1', path: 'src/a.js' })
  openTab(layout, { type: 'turn-diff', taskId: 'a', turnId: 'turn-1', path: 'src/b.js' })
  assert.equal(layout.root.tabs.find(tab => tab.id === first).path, 'src/b.js')
  const second = openTab(layout, { type: 'turn-diff', taskId: 'a', turnId: 'turn-2', path: 'src/a.js' })
  assert.notEqual(first, second)
  assert.notEqual(first, workspaceDiff)
  assert.equal(layout.root.tabs.length, 3)

  const restored = restoreWorkbenchLayout({ version: 2, layout }, [{ id: 'a' }])
  assert.equal(restored.root.tabs.find(tab => tab.id === first).turnId, 'turn-1')
  assert.equal(restored.root.tabs.find(tab => tab.id === second).turnId, 'turn-2')
})

test('查找 Timeline 右侧紧邻分区，并优先复用重叠最大或当前聚焦的右侧分区', () => {
  const layout = createLayout()
  const left = layout.root.id
  assert.equal(rightNeighborGroupId(layout, left), '')

  const right = splitGroup(layout, left, 'right')
  assert.equal(rightNeighborGroupId(layout, left), right)

  const lowerRight = splitGroup(layout, right, 'bottom')
  assert.equal(rightNeighborGroupId(layout, left), lowerRight)
  assert.equal(rightNeighborGroupId(layout, right), '')
})

test('图表按会话和路径去重，切源码及跨区移动保留同一标签', () => {
  const layout = createLayout()
  openTab(layout, { type: 'session', taskId: 'a' })
  const chart = openTab(layout, { type: 'visualization', taskId: 'a', path: '/chart.html', title: '趋势', mode: 'preview', html: '不应保存' })
  const otherGroup = splitGroup(layout, layout.root.id, 'right')
  assert.equal(openTab(layout, { type: 'visualization', taskId: 'a', path: '/chart.html', title: '趋势源码', mode: 'source' }), chart)
  assert.notEqual(layout.focusedId, otherGroup)
  moveTab(layout, chart, otherGroup)
  const current = findNode(layout.root, otherGroup).tabs[0]
  assert.equal(current.mode, 'source')
  assert.equal(current.title, '趋势源码')
  assert.equal(current.html, undefined)
  openTab(layout, { type: 'visualization', taskId: 'a', path: '/chart.html' })
  assert.equal(current.mode, 'source')
  openTab(layout, { type: 'visualization', taskId: 'a', path: '/other.html' })
  openTab(layout, { type: 'visualization', taskId: 'b', path: '/chart.html' })
  assert.equal(groups(layout.root).flatMap(group => group.tabs).filter(tab => tab.type === 'visualization').length, 3)
})

test('恢复图表标签仅保留有效视图信息，不保留 HTML 和无效路径', () => {
  const layout = createLayout()
  const id = openTab(layout, { type: 'visualization', taskId: 'a', path: '/chart.html', title: '图表', mode: 'source' })
  Object.assign(layout.root.tabs[0], { html: '<script>private</script>', token: 'secret' })
  openTab(layout, { type: 'visualization', taskId: 'a', path: '' })
  openTab(layout, { type: 'visualization', taskId: 'deleted', path: '/chart.html' })
  const restored = restoreWorkbenchLayout({ version: 2, layout }, [{ id: 'a' }])
  assert.deepEqual(restored.root.tabs, [{ type: 'visualization', taskId: 'a', path: '/chart.html', title: '图表', mode: 'source', id }])
  const invalid = restoreWorkbenchLayout({ version: 2, layout: { root: { id: 'g', type: 'group', tabs: [{ type: 'visualization', taskId: 'a', path: '/chart.html', title: '长'.repeat(300), mode: 'invalid' }] } } }, [{ id: 'a' }])
  assert.equal(invalid.root.tabs[0].title.length, 200)
  assert.equal(invalid.root.tabs[0].mode, undefined)
})

test('混合拆分、跨区移动和关闭标签保持树完整且不丢失其他标签', () => {
  const layout = createLayout()
  const a = openTab(layout, { type: 'session', taskId: 'a' })
  const b = openTab(layout, { type: 'session', taskId: 'b' })
  const origin = layout.root.id
  moveTab(layout, b, origin, 'right')
  const right = layout.focusedId
  const settings = openTab(layout, { type: 'settings' })
  moveTab(layout, settings, right, 'bottom')
  assert.equal(groups(layout.root).length, 3)
  const geometry = layoutRects(layout.root)
  assert.equal(geometry.leaves.reduce((area, rect) => area + rect.w * rect.h, 0), 10000)
  moveTab(layout, a, right)
  assert.equal(groups(layout.root).length, 2)
  assert.equal(findNode(layout.root, right).tabs.length, 2)
  closeTab(layout, settings)
  assert.equal(layout.root.type, 'group')
  assert.equal(layout.focusedId, right)
  closeTab(layout, a)
  assert.equal(layout.root.activeId, b)
  closeTab(layout, b)
  assert.equal(layout.root.tabs.length, 0)
})

test('同组重排、单标签拆分和空分区关闭', () => {
  const layout = createLayout()
  const a = openTab(layout, { type: 'session', taskId: 'a' })
  moveTab(layout, a, layout.root.id, 'top')
  assert.equal(groups(layout.root).length, 1)
  const b = openTab(layout, { type: 'session', taskId: 'b' })
  moveTab(layout, b, layout.root.id, '', a)
  assert.deepEqual(layout.root.tabs.map(tab => tab.id), [b, a])
  const empty = splitGroup(layout, layout.root.id, 'left')
  assert.equal(groups(layout.root).length, 2)
  closeEmptyGroup(layout, empty)
  assert.equal(groups(layout.root).length, 1)
})

test('全局布局恢复保留跨工作区会话、分区比例并清理过期会话', () => {
  const layout = createLayout()
  openTab(layout, { type: 'session', taskId: 'a' })
  splitGroup(layout, layout.root.id, 'bottom')
  openTab(layout, { type: 'session', taskId: 'deleted' })
  openTab(layout, { type: 'session', taskId: 'other' })
  openTab(layout, { type: 'settings', content: '不应持久化的内容' })
  layout.root.ratio = 0.67
  const restored = restoreWorkbenchLayout({ version: 2, layout }, [{ id: 'a', projectId: 'p' }, { id: 'other', projectId: 'q' }])
  assert.equal(restored.root.ratio, 0.67)
  const tabs = groups(restored.root).flatMap(group => group.tabs)
  assert.equal(tabs.length, 3)
  assert.equal(tabs[1].taskId, 'other')
  assert.equal(tabs[2].content, undefined)
  assert.equal(restoreWorkbenchLayout('{', []), null)
})

test('迁移旧布局保留当前分屏、合并其他工作区标签及独立文件预览', () => {
  const first = createLayout(), second = createLayout()
  openTab(first, { type: 'session', taskId: 'a' })
  const fileGroupId = splitGroup(first, first.root.id, 'right')
  const fileGroup = findNode(first.root, fileGroupId)
  fileGroup.tabs = [
    { id: 'files-list', type: 'files', taskId: 'a', path: '' },
    { id: 'preview-a', type: 'files', taskId: 'a', path: 'a.js' },
    { id: 'preview-b', type: 'files', taskId: 'a', path: 'b.js', line: 7 },
  ]
  fileGroup.activeId = 'preview-b'
  openTab(second, { type: 'session', taskId: 'b' })
  openTab(second, { type: 'settings' })
  const restored = restoreWorkbenchLayout({ version: 1, activeWorkspaceId: 'p', layouts: { q: second, p: first } }, [{ id: 'a', projectId: 'p' }, { id: 'b', projectId: 'q' }])
  assert.equal(restored.root.type, 'split')
  assert.equal(restored.focusedId, first.focusedId)
  const tabs = groups(restored.root).flatMap(group => group.tabs)
  assert.equal(tabs.length, 4)
  assert.equal(tabs.filter(tab => tab.type === 'files').length, 1)
  assert.equal(tabs.find(tab => tab.type === 'files').path, 'b.js')
  assert.equal(tabs.find(tab => tab.type === 'files').line, 7)
  assert.ok(tabs.some(tab => tab.taskId === 'b'))
})


test('旧文件预览位于另一分区时，在原聚焦分区恢复浏览器和选中文件', () => {
  const layout = createLayout()
  openTab(layout, { type: 'files', taskId: 'a' })
  const selectedGroupId = splitGroup(layout, layout.root.id, 'right')
  const selectedGroup = findNode(layout.root, selectedGroupId)
  selectedGroup.tabs = [{ id: 'old-preview', type: 'files', taskId: 'a', path: 'src/a.js' }]
  selectedGroup.activeId = 'old-preview'
  const restored = restoreWorkbenchLayout({ version: 1, activeWorkspaceId: 'p', layouts: { p: layout } }, [{ id: 'a', projectId: 'p' }])
  const focused = findNode(restored.root, restored.focusedId)
  assert.equal(focused.id, selectedGroupId)
  assert.equal(focused.tabs.length, 1)
  assert.equal(focused.tabs[0].path, 'src/a.js')
  assert.equal(focused.activeId, focused.tabs[0].id)
  assert.equal(groups(restored.root).flatMap(group => group.tabs).length, 1)
})
