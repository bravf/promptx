import assert from 'node:assert/strict'
import test from 'node:test'
import { calculateFileChangeStats, codexTurnFileChanges, codexTurnFileDiff } from './fileChangeStats.js'

function fileChangeRow(seq, turnId, changes) {
  return {
    seq,
    turnId,
    item: {
      type: 'tool_call',
      detail: { type: 'fileChange', changes },
    },
  }
}

test('按 Codex 原生 fileChange diff 汇总本 Turn 每个文件的增删行数', () => {
  const rows = [
    fileChangeRow(1, 'turn-a', [{
      path: '/workspace/src/tooDetails.js',
      kind: { type: 'update' },
      diff: '@@ -2,3 +2,2 @@\n 保留一\n-删除一\n-删除二\n+新增一',
    }]),
    fileChangeRow(2, 'turn-a', [{
      path: 'src/tooDetails.js',
      kind: { type: 'update' },
      diff: '@@ -20,1 +20,6 @@\n-旧行\n+新行一\n+新行二\n+新行三\n+新行四\n+新行五\n+新行六',
    }]),
    fileChangeRow(3, 'turn-b', [{
      path: 'src/tooDetails.js',
      kind: { type: 'update' },
      diff: '@@ -1 +1 @@\n-另一个 Turn\n+另一个 Turn',
    }]),
    fileChangeRow(4, 'turn-a', [{
      path: '/outside/secret.js',
      kind: { type: 'update' },
      diff: '@@ -1 +1 @@\n-旧\n+新',
    }]),
  ]

  const result = calculateFileChangeStats(rows, '/workspace', new Set(['turn-a']))
  assert.deepEqual(result.byTurn['turn-a']['src/tooDetails.js'], { additions: 7, deletions: 3 })
  assert.deepEqual(result.completeTurnIds, ['turn-a'])
})

test('新增和删除文件也按 Codex 原生 diff 计算行数', () => {
  const rows = [
    fileChangeRow(1, 'turn-a', [{
      path: 'created.txt', kind: { type: 'add' }, diff: '第一行\n第二行\n',
    }]),
    fileChangeRow(2, 'turn-a', [{
      path: 'removed.txt', kind: { type: 'delete' }, diff: '删除一\n删除二\n',
    }]),
  ]

  const result = calculateFileChangeStats(rows, '/workspace', new Set(['turn-a']))
  assert.deepEqual(result.byTurn['turn-a'], {
    'created.txt': { additions: 2, deletions: 0 },
    'removed.txt': { additions: 0, deletions: 2 },
  })
})

test('忽略格式异常的 Codex 文件变更项，不影响有效文件统计和补丁读取', () => {
  const rows = [fileChangeRow(1, 'turn-a', [
    null,
    'unexpected value',
    { path: 'src/valid.js', kind: { type: 'update' }, diff: '@@ -1 +1 @@\n-old\n+new' },
  ])]

  const stats = calculateFileChangeStats(rows, '/workspace', new Set(['turn-a']))
  assert.deepEqual(stats.byTurn['turn-a']['src/valid.js'], { additions: 1, deletions: 1 })
  assert.deepEqual(codexTurnFileChanges(rows, '/workspace', 'turn-a'), [{
    path: 'src/valid.js', additions: 1, deletions: 1, diff: '@@ -1 +1 @@\n-old\n+new',
  }])
})

test('打开文件时只返回指定 Turn 的原生 diff，不混入本地其他变更或其他 Turn', () => {
  const rows = [
    fileChangeRow(1, 'turn-a', [{
      path: '/workspace/src/sample.js', kind: { type: 'update' }, diff: '@@ -1 +1 @@\n-旧\n+本次改动',
    }]),
    fileChangeRow(2, 'turn-b', [{
      path: 'src/sample.js', kind: { type: 'update' }, diff: '@@ -1 +1 @@\n-本次改动\n+后续改动',
    }]),
  ]

  assert.deepEqual(codexTurnFileDiff(rows, '/workspace', 'turn-a', 'src/sample.js'), {
    path: 'src/sample.js',
    additions: 1,
    deletions: 1,
    diff: '@@ -1 +1 @@\n-旧\n+本次改动',
  })
  assert.deepEqual(codexTurnFileChanges(rows, '/workspace', 'turn-a'), [{
    path: 'src/sample.js', additions: 1, deletions: 1, diff: '@@ -1 +1 @@\n-旧\n+本次改动',
  }])
  assert.equal(codexTurnFileDiff(rows, '/workspace', 'turn-a', '../outside.js'), null)
})
