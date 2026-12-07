import path from 'node:path'
import { codexChangeLineCounts } from '../../../../packages/protocol/src/toolDetails.js'

function workspacePath(cwd, value) {
  if (typeof value !== 'string' || !value.trim()) return null
  const root = path.resolve(cwd)
  const absolute = path.resolve(root, value)
  const relative = path.relative(root, absolute)
  if (!relative || relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) return null
  return relative.split(path.sep).join('/')
}

export function calculateFileChangeStats(rows, cwd, targetTurnIds) {
  const byTurn = {}
  for (const row of rows) {
    if (!targetTurnIds.has(row.turnId) || row.item?.type !== 'tool_call') continue
    const detail = row.item.detail
    if (detail?.type !== 'fileChange' || !Array.isArray(detail.changes)) continue

    for (const change of detail.changes) {
      if (!change || typeof change !== 'object') continue
      const filePath = workspacePath(cwd, change.path)
      const counts = codexChangeLineCounts(change)
      if (!filePath || !counts) continue
      const fileChanges = byTurn[row.turnId] ||= {}
      const total = fileChanges[filePath] ||= { additions: 0, deletions: 0 }
      total.additions += counts.additions
      total.deletions += counts.deletions
    }
  }

  return { byTurn, completeTurnIds: [...targetTurnIds] }
}

export function codexTurnFileChanges(rows, cwd, turnId) {
  const changesByPath = new Map()
  for (const row of rows) {
    if (row.turnId !== turnId || row.item?.type !== 'tool_call') continue
    const detail = row.item.detail
    if (detail?.type !== 'fileChange' || !Array.isArray(detail.changes)) continue
    for (const change of detail.changes) {
      if (!change || typeof change !== 'object') continue
      const filePath = workspacePath(cwd, change.path)
      if (!filePath || typeof change.diff !== 'string') continue
      const counts = codexChangeLineCounts(change)
      const file = changesByPath.get(filePath) || { path: filePath, patches: [], additions: 0, deletions: 0 }
      file.patches.push(change.diff)
      if (counts) {
        file.additions += counts.additions
        file.deletions += counts.deletions
      }
      changesByPath.set(filePath, file)
    }
  }
  return [...changesByPath.values()].map(({ patches, ...file }) => ({ ...file, diff: patches.join('\n') }))
}

export function codexTurnFileDiff(rows, cwd, turnId, requestedPath) {
  const targetPath = workspacePath(cwd, requestedPath)
  if (!targetPath) return null
  return codexTurnFileChanges(rows, cwd, turnId).find(file => file.path === targetPath) || null
}
