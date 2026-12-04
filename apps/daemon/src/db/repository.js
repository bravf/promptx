import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { DEFAULT_AGENT_TITLE } from '../agent/sessionTitle.js'
import { canonicalPath, canonicalPathKey, resolveExistingDirectory } from '../paths/canonicalPath.js'
import { splitVisualizationContent } from '../../../../packages/protocol/src/visualization.js'

function parseJson(value, fallback = {}) {
  try {
    return JSON.parse(String(value || ''))
  } catch {
    return fallback
  }
}

function nowIso() {
  return new Date().toISOString()
}

function mapAgent(row) {
  if (!row) return null
  return {
    id: row.id,
    taskId: row.task_id,
    projectId: row.project_id,
    providerId: row.provider_id,
    providerSessionId: row.active_provider_session_id || row.provider_session_id || row.id,
    title: row.title,
    lifecycle: row.lifecycle,
    modelId: row.model_id,
    modeId: row.mode_id,
    config: parseJson(row.config_json),
    backgroundTasks: parseJson(row.background_tasks_json, []),
    capabilities: parseJson(row.capabilities_json),
    nativeHandle: parseJson(row.native_handle_json),
    timelineEpoch: row.timeline_epoch,
    timelineNextSeq: row.timeline_next_seq,
    lastError: row.last_error,
    requiresAttention: Boolean(row.requires_attention),
    attentionReason: row.attention_reason,
    attentionAt: row.attention_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastActiveAt: row.last_active_at,
    archivedAt: row.archived_at,
  }
}

function mapTurn(row) {
  if (!row) return null
  return {
    id: row.id,
    agentSessionId: row.agent_session_id,
    providerSessionId: row.provider_session_id || row.agent_session_id,
    providerId: row.provider_id || '',
    taskId: row.task_id,
    clientMessageId: row.client_message_id,
    deliveryState: row.delivery_state || 'accepted',
    providerPromptId: row.provider_prompt_id,
    nativeTurnId: row.native_turn_id,
    historyState: row.history_state,
    historyConfirmedAt: row.history_confirmed_at,
    historyLastCheckedAt: row.history_last_checked_at,
    status: row.status,
    errorMessage: row.error_message,
    usage: parseJson(row.usage_json),
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  }
}

function mapAsset(row) {
  if (!row) return null
  return {
    id: row.id,
    taskId: row.task_id,
    name: row.file_name,
    mimeType: row.mime_type,
    size: row.byte_size,
    sha256: row.sha256,
    storagePath: row.storage_path,
    createdAt: row.created_at,
  }
}

function mapTimelineRow(row) {
  if (!row) return null
  return {
    seq: row.seq,
    timestamp: row.timestamp,
    ...(row.turn_id ? { turnId: row.turn_id } : {}),
    source: row.source || 'local',
    ...(row.provider_message_id ? { providerMessageId: row.provider_message_id } : {}),
    item: parseJson(row.item_json, { type: 'error', code: 'invalid_timeline_item', message: 'Timeline 数据损坏。' }),
  }
}

export function normalizeDirectory(input) {
  const normalized = resolveExistingDirectory(input)
  return {
    cwd: normalized,
    pathKey: canonicalPathKey(normalized),
  }
}


export function directoryKey(value) {
  return canonicalPathKey(value)
}

const AGENT_SELECT = `SELECT a.*, t.project_id, t.title, t.last_active_at, t.archived_at,
  t.timeline_epoch, t.timeline_next_seq,
  (SELECT json_group_array(json(data_json)) FROM provider_tasks WHERE agent_id = a.id) AS background_tasks_json FROM agent_sessions a JOIN tasks t ON t.id = a.task_id`

function mapProject(row) {
  return row ? { id: row.id, repositoryRoot: row.repository_root, displayName: row.display_name,
    defaultBranch: row.default_branch, lifecycle: row.lifecycle, createdAt: row.created_at, updatedAt: row.updated_at,
    lastOpenedAt: row.last_opened_at, archivedAt: row.archived_at, pinnedAt: row.pinned_at } : null
}

function mapEnvironment(row) {
  return row ? { id: row.id, kind: row.kind, cwd: row.cwd, repositoryRoot: row.repository_root,
    branchName: row.branch_name, baseRef: row.base_ref, baseCommit: row.base_commit, worktreePath: row.worktree_path,
    ownership: row.ownership, status: row.status, createdAt: row.created_at, updatedAt: row.updated_at } : null
}

function mapTask(row) {
  return row ? { id: row.id, projectId: row.project_id, title: row.title, lifecycle: row.lifecycle,
    providerId: row.provider_id || '',
    environmentId: row.environment_id, createdAt: row.created_at, updatedAt: row.updated_at,
    lastActiveAt: row.last_active_at, archivedAt: row.archived_at, pinnedAt: row.pinned_at } : null
}

export function createRepository(db) {
  const insertTimeline = db.transaction((taskId, turnId, item, options = {}) => {
    const task = db.prepare('SELECT timeline_next_seq FROM tasks WHERE id = ?').get(taskId)
    if (!task) throw new Error('会话不存在。')
    const seq = Number(task.timeline_next_seq)
    const timestamp = options.timestamp || nowIso()
    db.prepare(`INSERT INTO agent_timeline_rows
      (task_id, seq, timestamp, turn_id, source, provider_message_id, item_type, item_json)
      VALUES (?, ?, ?, ?, 'local', ?, ?, ?)`)
      .run(taskId, seq, timestamp, turnId || null, options.providerMessageId || null, item.type, JSON.stringify(item))
    db.prepare('UPDATE tasks SET timeline_next_seq = ?, updated_at = ?, last_active_at = ? WHERE id = ?')
      .run(seq + 1, timestamp, timestamp, taskId)
    return { seq, timestamp, ...(turnId ? { turnId } : {}), ...(options.providerMessageId ? { providerMessageId: options.providerMessageId } : {}), item }
  })
  const applyTimelineSync = db.transaction((taskId, input) => {
    const agent = db.prepare('SELECT timeline_epoch, timeline_next_seq FROM tasks WHERE id = ?').get(taskId)
    if (!agent) throw new Error('Agent 不存在。')
    if (input.expectedNextSeq !== undefined && Number(agent.timeline_next_seq) !== input.expectedNextSeq) {
      const error = new Error('Timeline 在同步期间发生变化，需要重新对账。')
      error.code = 'TIMELINE_SYNC_STALE'
      throw error
    }
    const currentProvider = db.prepare('SELECT active_provider_session_id FROM agent_sessions WHERE task_id = ?').get(taskId)
    const providerSessionId = input.providerSessionId || currentProvider.active_provider_session_id
    if (currentProvider.active_provider_session_id !== providerSessionId) throw Object.assign(new Error('Provider 已切换，丢弃旧历史。'), { code: 'HISTORY_SESSION_STALE' })
    const providerSession = db.prepare('SELECT start_seq FROM provider_sessions WHERE id = ?').get(providerSessionId)
    const startSeq = providerSession?.start_seq || 1
    const turnIds = new Map()
    let updatedTurns = 0
    if (input.mode === 'rebuild') {
      for (const turnId of input.supersededTurnIds || []) {
        // 在同一事务内释放旧导入轮次的唯一身份，随后交给实际 SDK 轮次。
        db.prepare(`UPDATE agent_turns SET provider_prompt_id = '' WHERE id = ? AND task_id = ?
          AND status IN ('completed', 'failed', 'canceled')`).run(turnId, taskId)
      }
    }
    const checkedTurnIds = new Set(input.checkedTurnIds || [])
    for (const turn of input.turns || []) {
      let current = turn.localTurnId
        ? mapTurn(db.prepare('SELECT * FROM agent_turns WHERE id = ? AND task_id = ?').get(turn.localTurnId, taskId))
        : null
      if (!current) current = mapTurn(db.prepare(
        'SELECT * FROM agent_turns WHERE task_id = ? AND provider_session_id = ? AND provider_prompt_id = ?',
      ).get(taskId, providerSessionId, turn.providerPromptId || turn.sourceTurnId))
      if (!current && turn.runtimeTurnId) current = mapTurn(db.prepare(
        'SELECT * FROM agent_turns WHERE task_id = ? AND provider_session_id = ? AND native_turn_id = ?',
      ).get(taskId, providerSessionId, turn.runtimeTurnId))
      if (!current && turn.clientMessageId) {
        current = mapTurn(db.prepare(
          'SELECT * FROM agent_turns WHERE task_id = ? AND provider_session_id = ? AND client_message_id = ?',
        ).get(taskId, providerSessionId, turn.clientMessageId))
      }
      if (!current) {
        const id = randomUUID()
        db.prepare(`INSERT INTO agent_turns
          (id, task_id, agent_session_id, client_message_id, provider_prompt_id, native_turn_id,
           status, history_state, history_confirmed_at, history_last_checked_at, error_message,
           usage_json, created_at, started_at, finished_at)
          VALUES (?, ?, (SELECT id FROM agent_sessions WHERE task_id = ?), ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, ?)`).run(
          id,
          taskId,
          taskId,
          turn.clientMessageId && !db.prepare('SELECT 1 FROM agent_turns WHERE task_id = ? AND client_message_id = ?').get(taskId, turn.clientMessageId) ? turn.clientMessageId : `provider:${providerSessionId}:${turn.sourceTurnId}`,
          turn.providerPromptId || turn.sourceTurnId,
          turn.runtimeTurnId || '',
          turn.status || 'completed',
          turn.historyState || 'confirmed',
          turn.historyConfirmedAt || nowIso(),
          nowIso(),
          turn.errorMessage || '',
          turn.startedAt || turn.finishedAt || nowIso(),
          turn.startedAt || null,
          turn.finishedAt || null,
        )
        db.prepare('UPDATE agent_turns SET provider_session_id = ?, provider_id = ? WHERE id = ?').run(providerSessionId, input.providerId, id)
        current = mapTurn(db.prepare('SELECT * FROM agent_turns WHERE id = ?').get(id))
      } else {
        const terminalStatus = ['completed', 'failed', 'canceled'].includes(turn.status) ? turn.status : current.status
        const providerPromptId = turn.providerPromptId || turn.sourceTurnId || current.providerPromptId
        const runtimeTurnId = turn.runtimeTurnId || current.nativeTurnId
        const historyState = turn.historyState || current.historyState
        const confirming = historyState === 'confirmed' && current.historyState !== 'confirmed'
        const confirmedAt = confirming ? (turn.historyConfirmedAt || nowIso()) : current.historyConfirmedAt
        const historyLastCheckedAt = checkedTurnIds.has(current.id) || confirming ? nowIso() : current.historyLastCheckedAt
        const errorMessage = turn.errorMessage || ''
        const shouldUpdate = providerPromptId !== current.providerPromptId
          || runtimeTurnId !== current.nativeTurnId
          || terminalStatus !== current.status
          || historyState !== current.historyState
          || errorMessage !== current.errorMessage
          || (!current.startedAt && turn.startedAt)
          || (!current.finishedAt && turn.finishedAt)
        if (shouldUpdate) {
          db.prepare(`UPDATE agent_turns SET provider_prompt_id = ?, native_turn_id = ?, status = ?,
            history_state = ?, history_confirmed_at = ?, history_last_checked_at = ?, error_message = ?,
            started_at = COALESCE(?, started_at), finished_at = COALESCE(?, finished_at)
            WHERE id = ?`).run(
            providerPromptId,
            runtimeTurnId,
            terminalStatus,
            historyState,
            confirmedAt,
            historyLastCheckedAt,
            errorMessage,
            turn.startedAt || null,
            turn.finishedAt || null,
            current.id,
          )
          updatedTurns += 1
        }
      }
      turnIds.set(turn.sourceTurnId, current.id)
    }

    let epoch = agent.timeline_epoch
    let nextSeq = Number(agent.timeline_next_seq)
    if (input.mode === 'rebuild') {
      db.prepare('DELETE FROM agent_timeline_rows WHERE task_id = ? AND seq >= ?').run(taskId, startSeq)
      epoch = randomUUID()
      nextSeq = startSeq
    }

    const inserted = []
    let updatedRows = 0
    for (const entry of input.rows || []) {
      const turnId = entry.localTurnId || turnIds.get(entry.sourceTurnId) || null
      const source = entry.source === 'local' ? 'local' : 'provider'
      if (source === 'provider' && entry.providerMessageId) {
        const existing = db.prepare(`SELECT * FROM agent_timeline_rows
          WHERE task_id = ? AND turn_id IS ? AND provider_message_id = ? AND source = 'provider'`)
          .get(taskId, turnId, entry.providerMessageId)
        if (existing) {
          const itemJson = JSON.stringify(entry.item)
          if (existing.item_json !== itemJson || existing.timestamp !== (entry.timestamp || existing.timestamp)) {
            db.prepare(`UPDATE agent_timeline_rows SET timestamp = ?, item_type = ?, item_json = ? WHERE id = ?`)
              .run(entry.timestamp || existing.timestamp, entry.item.type, itemJson, existing.id)
            updatedRows += 1
          }
          continue
        }
      }
      const timestamp = entry.timestamp || nowIso()
      db.prepare(`INSERT INTO agent_timeline_rows
        (task_id, seq, timestamp, turn_id, source, provider_message_id, item_type, item_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
        taskId,
        nextSeq,
        timestamp,
        turnId,
        source,
        entry.providerMessageId || null,
        entry.item.type,
        JSON.stringify(entry.item),
      )
      inserted.push({
        seq: nextSeq,
        timestamp,
        ...(turnId ? { turnId } : {}),
        source,
        ...(entry.providerMessageId ? { providerMessageId: entry.providerMessageId } : {}),
        item: entry.item,
      })
      nextSeq += 1
    }

    // 仅在重建已移除重复历史行之后清理旧轮次，不能删除仍有内容的轮次。
    if (input.mode === 'rebuild') {
      for (const turnId of input.supersededTurnIds || []) {
        db.prepare(`DELETE FROM agent_turns WHERE id = ? AND task_id = ?
          AND status IN ('completed', 'failed', 'canceled')
          AND NOT EXISTS (SELECT 1 FROM agent_timeline_rows WHERE turn_id = ?)`).run(turnId, taskId, turnId)
      }
    }

    for (const turnId of checkedTurnIds) {
      if ((input.turns || []).some((turn) => turn.localTurnId === turnId && turn.historyState === 'confirmed')) continue
      db.prepare(`UPDATE agent_turns SET history_state = 'pending', history_last_checked_at = ?
        WHERE id = ? AND task_id = ? AND history_state != 'confirmed'`).run(nowIso(), turnId, taskId)
    }

    // 原地纠正历史行也必须换 epoch，使工具详情和已展示的旧版本同时失效。
    if (updatedRows > 0 && input.mode !== 'rebuild') epoch = randomUUID()
    const syncedAt = nowIso()
    db.prepare(`INSERT INTO agent_timeline_sync_state
      (task_id, provider_id, source_id, manifest_json, synced_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(task_id) DO UPDATE SET provider_id = excluded.provider_id,
        source_id = excluded.source_id, manifest_json = excluded.manifest_json,
        synced_at = excluded.synced_at`).run(
      taskId,
      input.providerId,
      input.sourceId,
      JSON.stringify(input.manifest || {}),
      syncedAt,
    )
    db.prepare('UPDATE provider_sessions SET sync_state_json = ? WHERE id = ?').run(JSON.stringify({ providerId: input.providerId, sourceId: input.sourceId, manifest: input.manifest || {}, syncedAt }), providerSessionId)
    // 对账发生时间不是会话活动时间；只使用 Provider 明确提供的业务时间。
    const activityTimes = [
      ...(input.turns || []).flatMap(turn => [turn.startedAt, turn.finishedAt]),
      ...(input.rows || []).map(row => row.timestamp),
    ].map(value => Date.parse(value || '')).filter(Number.isFinite)
    const lastActiveAt = activityTimes.length ? new Date(Math.max(...activityTimes)).toISOString() : null
    db.prepare(`UPDATE tasks SET timeline_epoch = ?, timeline_next_seq = ?,
      updated_at = ?, last_active_at = MAX(last_active_at, COALESCE(?, last_active_at)) WHERE id = ?`)
      .run(epoch, nextSeq, syncedAt, lastActiveAt, taskId)
    return { mode: input.mode, epoch, rows: inserted, updatedRows, updatedTurns, syncedAt }
  })

  return {
    transaction(callback) { return db.transaction(callback)() },
    listProjects(includeArchived = false) {
      return db.prepare(`SELECT * FROM projects ${includeArchived ? '' : "WHERE lifecycle = 'active'"}
        ORDER BY pinned_at IS NULL, pinned_at DESC, last_opened_at DESC`).all().map(mapProject)
    },
    listArchivedProjects(query = '') {
      const pattern = `%${String(query || '').trim().toLowerCase()}%`
      return db.prepare(`SELECT p.*,
        (SELECT COUNT(*) FROM tasks t WHERE t.project_id = p.id AND t.lifecycle = 'active') AS active_task_count,
        (SELECT COUNT(*) FROM tasks t WHERE t.project_id = p.id AND t.lifecycle = 'archived') AS archived_task_count
        FROM projects p
        WHERE p.lifecycle = 'archived' AND (? = '%%' OR lower(p.display_name) LIKE ? OR lower(p.repository_root) LIKE ?)
        ORDER BY p.archived_at DESC, p.last_opened_at DESC`).all(pattern, pattern, pattern).map((row) => ({
          ...mapProject(row),
          activeTaskCount: Number(row.active_task_count || 0),
          archivedTaskCount: Number(row.archived_task_count || 0),
        }))
    },
    getProject(id) { return mapProject(db.prepare('SELECT * FROM projects WHERE id = ?').get(id)) },
    getProjectByRoot(root) { return mapProject(db.prepare('SELECT * FROM projects WHERE path_key = ?').get(directoryKey(root))) },
    createProject(input) {
      const id = randomUUID()
      const now = nowIso()
      const root = canonicalPath(input.repositoryRoot)
      db.prepare(`INSERT INTO projects
        (id, repository_root, path_key, display_name, default_branch, lifecycle, created_at, updated_at, last_opened_at)
        VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)
        ON CONFLICT(path_key) DO UPDATE SET lifecycle = 'active', archived_at = NULL,
          updated_at = excluded.updated_at, last_opened_at = excluded.last_opened_at`)
        .run(id, root, directoryKey(root), input.displayName || path.basename(root) || root, input.defaultBranch || '', now, now, now)
      return this.getProjectByRoot(root)
    },
    updateProject(id, input = {}) {
      const current = this.getProject(id)
      if (!current) return null
      const now = nowIso()
      db.prepare('UPDATE projects SET display_name = ?, default_branch = ?, updated_at = ?, last_opened_at = ? WHERE id = ?')
        .run(input.displayName ?? current.displayName, input.defaultBranch ?? current.defaultBranch, now, now, id)
      return this.getProject(id)
    },
    setProjectPinned(id, pinned) {
      const now = nowIso()
      db.prepare('UPDATE projects SET pinned_at = ?, updated_at = ? WHERE id = ? AND lifecycle = ?')
        .run(pinned ? now : null, now, id, 'active')
      return this.getProject(id)
    },
    deleteProject(id) { return db.prepare('DELETE FROM projects WHERE id = ?').run(id).changes > 0 },
    archiveProject(id) {
      const now = nowIso()
      db.prepare("UPDATE projects SET lifecycle = 'archived', archived_at = ?, pinned_at = NULL, updated_at = ? WHERE id = ?").run(now, now, id)
      return this.getProject(id)
    },
    restoreProject(id) {
      const now = nowIso()
      db.prepare("UPDATE projects SET lifecycle = 'active', archived_at = NULL, updated_at = ?, last_opened_at = ? WHERE id = ?").run(now, now, id)
      return this.getProject(id)
    },
    createEnvironment(input) {
      const id = input.id || randomUUID()
      const now = nowIso()
      db.prepare(`INSERT INTO execution_environments
        (id, kind, cwd, path_key, repository_root, branch_name, base_ref, base_commit, worktree_path, ownership, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, input.kind || 'local', canonicalPath(input.cwd), directoryKey(input.cwd), canonicalPath(input.repositoryRoot),
          input.branchName || '', input.baseRef || '', input.baseCommit || '', input.worktreePath ? canonicalPath(input.worktreePath) : null, input.ownership || 'external', input.status || 'ready', now, now)
      return this.getEnvironment(id)
    },
    getEnvironment(id) { return mapEnvironment(db.prepare('SELECT * FROM execution_environments WHERE id = ?').get(id)) },
    listEnvironments() { return db.prepare('SELECT * FROM execution_environments').all().map(mapEnvironment) },
    updateEnvironment(id, patch = {}) {
      const current = this.getEnvironment(id)
      if (!current) return null
      db.prepare(`UPDATE execution_environments SET status = ?, branch_name = ?, base_ref = ?, base_commit = ?,
        updated_at = ? WHERE id = ?`)
        .run(patch.status ?? current.status, patch.branchName ?? current.branchName, patch.baseRef ?? current.baseRef,
          patch.baseCommit ?? current.baseCommit, nowIso(), id)
      return this.getEnvironment(id)
    },
    rebindEnvironment(id, input) {
      const current = this.getEnvironment(id)
      if (!current) return null
      db.prepare(`UPDATE execution_environments SET cwd = ?, path_key = ?, repository_root = ?, kind = ?,
        worktree_path = ?, branch_name = ?, base_ref = ?, base_commit = ?, ownership = ?, status = ?, updated_at = ? WHERE id = ?`)
        .run(canonicalPath(input.cwd), directoryKey(input.cwd), canonicalPath(input.repositoryRoot || current.repositoryRoot), input.kind || 'local',
          input.worktreePath ? canonicalPath(input.worktreePath) : null, input.branchName || '', input.baseRef || '', input.baseCommit || '', input.ownership || 'external', input.status || 'ready', nowIso(), id)
      return this.getEnvironment(id)
    },
    deleteEnvironment(id) { return db.prepare('DELETE FROM execution_environments WHERE id = ?').run(id).changes > 0 },
    createTask(input) {
      const id = input.id || randomUUID()
      const now = nowIso()
      db.prepare(`INSERT INTO tasks
        (id, project_id, environment_id, title, lifecycle, timeline_epoch, created_at, updated_at, last_active_at)
        VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?)`)
        .run(id, input.projectId, input.environmentId, input.title || DEFAULT_AGENT_TITLE, randomUUID(), now, now, now)
      return this.getTask(id)
    },
    getTask(id) {
      return mapTask(db.prepare(`SELECT t.*, a.provider_id FROM tasks t
        LEFT JOIN agent_sessions a ON a.task_id = t.id WHERE t.id = ?`).get(id))
    },
    listTasks(projectId, includeArchived = false) {
      return db.prepare(`SELECT t.*, a.provider_id FROM tasks t LEFT JOIN agent_sessions a ON a.task_id = t.id
        WHERE t.project_id = ? ${includeArchived ? '' : "AND t.lifecycle = 'active'"}
        ORDER BY t.pinned_at IS NULL, t.pinned_at DESC, t.last_active_at DESC`).all(projectId).map(mapTask)
    },
    listArchivedTasks(query = '') {
      const pattern = `%${String(query || '').trim().toLowerCase()}%`
      return db.prepare(`SELECT t.*, a.provider_id FROM tasks t
        LEFT JOIN agent_sessions a ON a.task_id = t.id
        JOIN projects p ON p.id = t.project_id
        JOIN execution_environments e ON e.id = t.environment_id
        WHERE t.lifecycle = 'archived' AND (? = '%%' OR lower(t.title) LIKE ? OR lower(p.display_name) LIKE ?
          OR lower(a.provider_id) LIKE ? OR lower(e.branch_name) LIKE ?)
        ORDER BY t.archived_at DESC, t.last_active_at DESC`).all(pattern, pattern, pattern, pattern, pattern).map(mapTask)
    },
    updateTask(id, patch = {}) {
      const task = this.getTask(id)
      if (!task) return null
      db.prepare('UPDATE tasks SET title = ?, last_active_at = ?, updated_at = ? WHERE id = ?')
        .run(patch.title ?? task.title, patch.lastActiveAt ?? task.lastActiveAt, nowIso(), id)
      return this.getTask(id)
    },
    setTaskPinned(id, pinned) {
      const now = nowIso()
      db.prepare('UPDATE tasks SET pinned_at = ?, updated_at = ? WHERE id = ? AND lifecycle = ?')
        .run(pinned ? now : null, now, id, 'active')
      return this.getTask(id)
    },
    archiveTask(id) {
      const now = nowIso()
      db.prepare("UPDATE tasks SET lifecycle = 'archived', archived_at = ?, pinned_at = NULL, updated_at = ? WHERE id = ?").run(now, now, id)
      return this.getTask(id)
    },
    restoreTask(id) {
      const task = this.getTask(id)
      if (!task) return null
      const now = nowIso()
      db.prepare("UPDATE tasks SET lifecycle = 'active', archived_at = NULL, updated_at = ?, last_active_at = ? WHERE id = ?").run(now, now, id)
      return this.getTask(id)
    },
    deleteTask(id) { return db.prepare('DELETE FROM tasks WHERE id = ?').run(id).changes > 0 },
    saveManagedService(input) {
      db.prepare(`INSERT INTO managed_services (terminal_id, task_id, name, cwd, command, service_json, auto_start, created_at, process_pid, process_identity)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(terminal_id) DO UPDATE SET
        task_id = excluded.task_id, name = excluded.name, cwd = excluded.cwd, command = excluded.command,
        service_json = excluded.service_json, auto_start = excluded.auto_start,
        process_pid = excluded.process_pid, process_identity = excluded.process_identity`)
        .run(input.terminalId, input.taskId, input.name, input.cwd, input.command, JSON.stringify(input.service), input.autoStart === false ? 0 : 1,
          input.createdAt || nowIso(), input.processPid || null, input.processIdentity || '')
    },
    setManagedServiceAutoStart(terminalId, autoStart) {
      db.prepare('UPDATE managed_services SET auto_start = ? WHERE terminal_id = ?').run(autoStart ? 1 : 0, terminalId)
    },
    renameManagedService(terminalId, name) {
      db.prepare('UPDATE managed_services SET name = ? WHERE terminal_id = ?').run(name, terminalId)
    },
    deleteManagedService(terminalId) { db.prepare('DELETE FROM managed_services WHERE terminal_id = ?').run(terminalId) },
    listManagedServices(autoStartOnly = false) {
      return db.prepare(`SELECT * FROM managed_services ${autoStartOnly ? 'WHERE auto_start = 1' : ''} ORDER BY created_at`)
        .all().map(row => ({ terminalId: row.terminal_id, taskId: row.task_id, name: row.name, cwd: row.cwd,
          command: row.command, service: parseJson(row.service_json), autoStart: Boolean(row.auto_start), createdAt: row.created_at,
          processPid: row.process_pid, processIdentity: row.process_identity || '' }))
    },
    createAsset(taskId, input) {
      const id = input.id || randomUUID()
      db.prepare(`INSERT INTO task_assets (id, task_id, file_name, mime_type, byte_size, sha256, storage_path, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, taskId, input.name, input.mimeType, input.size, input.sha256, input.storagePath, input.createdAt || nowIso())
      return this.getAsset(id)
    },
    getAsset(id) { return mapAsset(db.prepare('SELECT * FROM task_assets WHERE id = ?').get(id)) },
    listTaskAssets(taskId) {
      return db.prepare('SELECT * FROM task_assets WHERE task_id = ? ORDER BY created_at DESC').all(taskId).map(mapAsset)
    },
    listAllAgents(includeArchived = false) {
      return db.prepare(`${AGENT_SELECT} ${includeArchived ? '' : 'WHERE t.archived_at IS NULL'} ORDER BY t.last_active_at DESC`).all().map(mapAgent)
    },
    getAgent(id) { return mapAgent(db.prepare(`${AGENT_SELECT} WHERE a.id = ?`).get(id)) },
    getTaskAgent(taskId) { return mapAgent(db.prepare(`${AGENT_SELECT} WHERE a.task_id = ?`).get(taskId)) },
    createAgent(taskId, input, capabilities = {}) {
      const id = randomUUID()
      const now = nowIso()
      const handle = input.nativeHandle || {}
      db.prepare(`INSERT INTO agent_sessions
        (id, task_id, provider_id, lifecycle, model_id, mode_id, config_json, capabilities_json,
         native_handle_json, native_source_id, created_at, updated_at)
        VALUES (?, ?, ?, 'ready', ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, taskId, input.providerId, input.modelId || '', input.modeId || '', JSON.stringify(input.providerConfig || {}),
          JSON.stringify(capabilities), JSON.stringify(handle), handle.threadId || handle.sessionId || null, now, now)
      db.prepare('UPDATE agent_sessions SET active_provider_session_id = ? WHERE id = ?').run(id, id)
      db.prepare('INSERT INTO provider_sessions (id, agent_id, provider_id, created_at) VALUES (?, ?, ?, ?)').run(id, id, input.providerId, now)
      this.updateAgent(id)
      return this.getAgent(id)
    },
    findAgentByProviderHandle(providerId, handle = {}) {
      const source = providerId === 'codex' ? handle.threadId : handle.sessionId
      return source ? mapAgent(db.prepare(`${AGENT_SELECT} WHERE a.id IN (SELECT agent_id FROM provider_sessions WHERE provider_id = ? AND native_source_id = ?)`).get(providerId, source)) : null
    },
    getAgentContextUsage(id) {
      return parseJson(db.prepare('SELECT context_usage_json FROM agent_sessions WHERE id = ?').get(id)?.context_usage_json, null)
    },
    saveAgentContextUsage(id, value) {
      db.prepare('UPDATE agent_sessions SET context_usage_json = ? WHERE id = ?').run(JSON.stringify(value), id)
    },
    updateAgent(id, patch = {}) {
      const current = this.getAgent(id)
      if (!current) return null
      const next = { ...current, ...patch, updatedAt: nowIso() }
      db.prepare(`UPDATE agent_sessions SET provider_id = ?, active_provider_session_id = ?, lifecycle = ?, model_id = ?, mode_id = ?, config_json = ?,
        capabilities_json = ?, native_handle_json = ?, native_source_id = ?, last_error = ?, updated_at = ?,
        requires_attention = ?, attention_reason = ?, attention_at = ? WHERE id = ?`)
        .run(next.providerId, next.providerSessionId, next.lifecycle, next.modelId, next.modeId, JSON.stringify(next.config || {}), JSON.stringify(next.capabilities || {}),
          JSON.stringify(next.nativeHandle || {}), next.nativeHandle?.threadId || next.nativeHandle?.sessionId || null,
          next.lastError || '', next.updatedAt, next.requiresAttention ? 1 : 0, next.attentionReason || null, next.attentionAt || null, id)
      db.prepare("UPDATE provider_sessions SET provider_id = ?, native_source_id = ?, data_json = json_set(?, '$.forkTurnIds', json_extract(data_json, '$.forkTurnIds')) WHERE id = ?")
        .run(next.providerId, next.nativeHandle?.threadId || next.nativeHandle?.sessionId || null,
          JSON.stringify({ nativeHandle: next.nativeHandle, modelId: next.modelId, modeId: next.modeId, config: next.config, capabilities: next.capabilities,
            contextUsage: this.getAgentContextUsage(id) }), next.providerSessionId)
      return this.getAgent(id)
    },
    clearAgentAttention(id) {
      return this.updateAgent(id, { requiresAttention: false, attentionReason: null, attentionAt: null })
    },
    upsertProviderTask(agentId, task) {
      const previous = db.prepare('SELECT data_json FROM provider_tasks WHERE agent_id = ? AND native_id = ?').get(agentId, task.id)
      const next = { ...parseJson(previous?.data_json), providerSessionId: this.getAgent(agentId)?.providerSessionId, ...task, updatedAt: nowIso() }
      db.prepare('INSERT INTO provider_tasks (agent_id, native_id, data_json) VALUES (?, ?, ?) ON CONFLICT(agent_id, native_id) DO UPDATE SET data_json = excluded.data_json')
        .run(agentId, task.id, JSON.stringify(next))
      return next
    },
    getTurn(id) { return mapTurn(db.prepare('SELECT * FROM agent_turns WHERE id = ?').get(id)) },
    getTurnByClientMessage(taskId, clientMessageId) {
      return mapTurn(db.prepare('SELECT * FROM agent_turns WHERE task_id = ? AND client_message_id = ?').get(taskId, clientMessageId))
    },
    hasTurns(taskId) { return Boolean(db.prepare('SELECT 1 FROM agent_turns WHERE task_id = ? LIMIT 1').get(taskId)) },
    getProviderSession(id) {
      const row = db.prepare('SELECT * FROM provider_sessions WHERE id = ?').get(id)
      return row ? { id: row.id, agentId: row.agent_id, providerId: row.provider_id, nativeSourceId: row.native_source_id,
        data: parseJson(row.data_json), pendingContext: parseJson(row.pending_context_json, null), startSeq: row.start_seq,
        createdAt: row.created_at, endedAt: row.ended_at } : null
    },
    listProviderSessions(agentId) {
      return db.prepare('SELECT id FROM provider_sessions WHERE agent_id = ? ORDER BY rowid').all(agentId).map(row => this.getProviderSession(row.id))
    },
    getProviderSwitch(taskId, clientMessageId) {
      const row = db.prepare('SELECT * FROM provider_switches WHERE task_id = ? AND client_message_id = ?').get(taskId, clientMessageId)
      return row ? { ...row, request: parseJson(row.request_json) } : null
    },
    commitProviderSwitch(agentId, input) {
      return db.transaction(() => {
        const agent = this.getAgent(agentId)
        if (agent.providerSessionId !== input.fromSessionId) throw Object.assign(new Error('当前 Provider 已变化。'), { statusCode: 409 })
        const now = nowIso()
        const marker = insertTimeline(agent.taskId, null, { type: 'provider_switch', fromProvider: agent.providerId,
          toProvider: input.providerId, fromSessionId: agent.providerSessionId, toSessionId: input.id, text: `已从 ${agent.providerId} 切换到 ${input.providerId}`, context: input.context.summary })
        db.prepare('UPDATE provider_sessions SET ended_at = ? WHERE id = ?').run(now, agent.providerSessionId)
        db.prepare(`INSERT INTO provider_sessions (id, agent_id, provider_id, pending_context_json, start_seq, created_at)
          VALUES (?, ?, ?, ?, ?, ?)`).run(input.id, agentId, input.providerId, JSON.stringify(input.context), marker.seq + 1, now)
        db.prepare(`INSERT INTO provider_switches VALUES (?, ?, ?, ?, ?, ?)`).run(agent.taskId, input.clientMessageId, agent.providerSessionId, input.id, JSON.stringify(input.request), now)
        this.saveAgentContextUsage(agentId, null)
        const next = this.updateAgent(agentId, { providerId: input.providerId, providerSessionId: input.id, nativeHandle: input.nativeHandle,
          modelId: input.modelId || '', modeId: '', config: input.config || {}, capabilities: input.capabilities || {}, lifecycle: 'ready',
          lastError: '', requiresAttention: false, attentionReason: null, attentionAt: null })
        return { agent: next, marker }
      })()
    },
    confirmTurnDelivery(turn) {
      return db.transaction(() => {
        const updated = this.updateTurn(turn.id, { deliveryState: 'accepted' })
        this.markProviderContextDelivered(turn.providerSessionId)
        db.prepare("UPDATE pending_messages SET status = 'sent', error_message = '' WHERE task_id = ? AND client_message_id = ? AND status != 'sent'").run(turn.taskId, turn.clientMessageId)
        return updated
      })()
    },
    markProviderContextDelivered(sessionId) {
      db.prepare("UPDATE provider_sessions SET pending_context_json = json_set(pending_context_json, '$.delivered', json('true')) WHERE id = ? AND pending_context_json IS NOT NULL").run(sessionId)
    },
    resetUnacceptedTurn(turnId) {
      db.transaction(() => {
        const turn = this.getTurn(turnId)
        if (!turn || turn.historyState === 'confirmed') throw new Error('不能重置已确认的轮次。')
        db.prepare('DELETE FROM agent_timeline_rows WHERE task_id = ? AND turn_id = ?').run(turn.taskId, turn.id)
        db.prepare('DELETE FROM agent_turns WHERE id = ?').run(turn.id)
        db.prepare('UPDATE tasks SET timeline_epoch = ? WHERE id = ?').run(randomUUID(), turn.taskId)
      })()
    },
    getForkReceipt(taskId, requestId) {
      const row = db.prepare('SELECT * FROM native_fork_receipts WHERE source_task_id = ? AND client_request_id = ?').get(taskId, requestId)
      return row && { epoch: row.source_epoch, seq: row.source_seq, ...JSON.parse(row.result_json) }
    },
    beginNativeFork(taskId, input) {
      db.prepare('INSERT INTO native_fork_receipts VALUES (?, ?, ?, ?, ?)').run(taskId, input.clientRequestId, input.epoch, input.seq, JSON.stringify({ executionKind: input.executionKind }))
    },
    deleteForkReceipt(taskId, requestId) {
      db.prepare('DELETE FROM native_fork_receipts WHERE source_task_id = ? AND client_request_id = ?').run(taskId, requestId)
    },
    recordForkReceipt(taskId, input, receipt) {
      db.prepare('INSERT INTO native_fork_receipts VALUES (?, ?, ?, ?, ?) ON CONFLICT(source_task_id, client_request_id) DO UPDATE SET result_json = excluded.result_json').run(taskId, input.clientRequestId, input.epoch, input.seq, JSON.stringify(receipt))
    },
    findTaskFork(sourceTaskId, clientRequestId) {
      return db.prepare('SELECT * FROM task_forks WHERE source_task_id = ? AND client_request_id = ?').get(sourceTaskId, clientRequestId) || null
    },
    saveTaskFork(sourceTaskId, input, targetTaskId) {
      db.prepare('INSERT INTO task_forks VALUES (?, ?, ?, ?, ?, ?, ?)').run(sourceTaskId, input.clientRequestId, targetTaskId, input.epoch, input.seq, nowIso(), input.executionKind)
      db.prepare('DELETE FROM native_fork_receipts WHERE source_task_id = ? AND client_request_id = ?').run(sourceTaskId, input.clientRequestId)
    },
    copyForkHistory(taskId, { rows, turns, inheritedTurnIds, sourceTitle }) {
      const agent = this.getTaskAgent(taskId)
      const byId = new Map(turns.map(turn => [turn.id, turn]))
      const copiedTurns = new Map()
      const inheritedSessions = new Map()
      for (const row of rows) {
        if (row.turnId && !copiedTurns.has(row.turnId)) {
          const source = byId.get(row.turnId)
          if (!source) throw new Error('分支历史的轮次不存在。')
          const sourceSessionKey = source.providerSessionId || source.agentSessionId
          if (!inheritedSessions.has(sourceSessionKey)) {
            const id = randomUUID()
            const original = this.getProviderSession(sourceSessionKey)
            const now = nowIso()
            db.prepare(`INSERT INTO provider_sessions (id, agent_id, provider_id, data_json, created_at, ended_at)
              VALUES (?, ?, ?, ?, ?, ?)`).run(id, agent.id, source.providerId || agent.providerId,
                JSON.stringify({ inherited: true, nativeHandle: original?.data.nativeHandle, modelId: original?.data.modelId || '', config: original?.data.config || {} }), now, now)
            inheritedSessions.set(sourceSessionKey, id)
          }
          const copied = this.createTurn(taskId, `fork:${source.id}`)
          this.updateTurn(copied.id, { status: ['completed', 'failed', 'canceled'].includes(source.status) ? source.status : 'completed',
            nativeTurnId: source.nativeTurnId, providerPromptId: source.providerPromptId, startedAt: source.startedAt, finishedAt: source.finishedAt || row.timestamp, deliveryState: 'accepted', historyState: 'confirmed' })
          db.prepare('UPDATE agent_turns SET provider_id = ?, provider_session_id = ? WHERE id = ?').run(source.providerId || agent.providerId, inheritedSessions.get(sourceSessionKey), copied.id)
          copiedTurns.set(row.turnId, copied)
        }
        const turn = row.turnId ? copiedTurns.get(row.turnId) : null
        const item = structuredClone(row.item)
        if (item.type === 'user_message' && turn) item.clientMessageId = turn.clientMessageId
        if (item.type === 'interaction_request' && item.status === 'pending') { item.status = 'expired'; item.message = '这是原会话的问题，不能在分支中继续回答。' }
        insertTimeline(taskId, turn?.id, item, { timestamp: row.timestamp })
      }
      const marker = insertTimeline(taskId, null, { type: 'system_notice', code: 'conversation_fork', text: `从“${sourceTitle}”的选定回复分支到此会话` })
      db.prepare("UPDATE provider_sessions SET start_seq = ?, data_json = json_set(data_json, '$.forkTurnIds', json(?)) WHERE id = ?")
        .run(marker.seq + 1, JSON.stringify(inheritedTurnIds), agent.providerSessionId)
    },
    findHandoff(taskId, clientMessageId) {
      const row = db.prepare('SELECT target_task_id FROM provider_handoffs WHERE source_task_id = ? AND client_message_id = ?').get(taskId, clientMessageId)
      const task = row && this.getTask(row.target_task_id)
      return task ? { task, environment: this.getEnvironment(task.environmentId), agent: this.getTaskAgent(task.id) } : null
    },
    saveHandoff(taskId, clientMessageId, targetTaskId) {
      db.prepare('INSERT INTO provider_handoffs VALUES (?, ?, ?)').run(taskId, clientMessageId, targetTaskId)
    },
    listAllTaskTurns(taskId) {
      return db.prepare('SELECT * FROM agent_turns WHERE task_id = ? ORDER BY created_at DESC, rowid DESC').all(taskId).map(mapTurn)
    },
    listTurns(taskId, limit = 100) {
      return db.prepare('SELECT * FROM agent_turns WHERE task_id = ? ORDER BY created_at DESC LIMIT ?').all(taskId, limit).map(mapTurn)
    },
    createTurn(taskId, clientMessageId) {
      const existing = this.getTurnByClientMessage(taskId, clientMessageId)
      if (existing) return existing
      const id = randomUUID()
      db.prepare(`INSERT INTO agent_turns (id, task_id, agent_session_id, client_message_id, status, created_at)
        VALUES (?, ?, (SELECT id FROM agent_sessions WHERE task_id = ?), ?, 'queued', ?)`)
        .run(id, taskId, taskId, clientMessageId, nowIso())
      const agent = this.getTaskAgent(taskId)
      db.prepare("UPDATE agent_turns SET provider_session_id = ?, provider_id = ?, delivery_state = 'pending' WHERE id = ?").run(agent.providerSessionId, agent.providerId, id)
      return this.getTurn(id)
    },
    updateTurn(id, patch = {}) {
      const current = this.getTurn(id)
      if (!current) return null
      const next = { ...current, ...patch }
      db.prepare(`UPDATE agent_turns SET delivery_state = ?, provider_prompt_id = ?, native_turn_id = ?, status = ?,
        history_state = ?, history_confirmed_at = ?, history_last_checked_at = ?, error_message = ?,
        usage_json = ?, started_at = ?, finished_at = ? WHERE id = ?`)
        .run(next.deliveryState, next.providerPromptId || '', next.nativeTurnId || '', next.status, next.historyState || 'pending',
          next.historyConfirmedAt || null, next.historyLastCheckedAt || null, next.errorMessage || '',
          JSON.stringify(next.usage || {}), next.startedAt || null, next.finishedAt || null, id)
      return this.getTurn(id)
    },
    updateTurnHistoryState(id, historyState) {
      const checkedAt = nowIso()
      const confirmedAt = historyState === 'confirmed' ? checkedAt : null
      db.prepare(`UPDATE agent_turns SET history_state = ?, history_confirmed_at = COALESCE(?, history_confirmed_at),
        history_last_checked_at = ? WHERE id = ?`).run(historyState, confirmedAt, checkedAt, id)
      return this.getTurn(id)
    },
    failActiveTurnsOnStartup() {
      const now = nowIso()
      db.prepare(`UPDATE agent_timeline_rows SET item_json = json_set(item_json, '$.status', 'expired', '$.message', '服务已重启，这个问题已失效。')
        WHERE item_type = 'interaction_request' AND json_extract(item_json, '$.status') = 'pending'
        AND COALESCE(json_extract(item_json, '$.delivery'), 'blocking') != 'async'`).run()
      db.prepare(`UPDATE agent_sessions SET requires_attention = 1, attention_reason = 'error', attention_at = ? WHERE attention_reason = 'permission'`).run(now)
      db.prepare(`UPDATE agent_sessions SET requires_attention = 1, attention_reason = 'error', attention_at = ? WHERE id IN (SELECT agent_id FROM provider_tasks WHERE json_extract(data_json, '$.status') IN ('running', 'pending'))`).run(now)
      db.prepare(`UPDATE provider_tasks SET data_json = json_set(data_json, '$.status', 'interrupted', '$.summary', '服务已重启，后台任务状态需要核实') WHERE json_extract(data_json, '$.status') IN ('running', 'pending')`).run()
      db.prepare(`UPDATE agent_sessions SET lifecycle = 'ready', updated_at = ?, requires_attention = 1,
        attention_reason = 'error', attention_at = ? WHERE task_id IN
        (SELECT task_id FROM agent_turns WHERE status IN ('queued', 'running')) OR lifecycle IN ('running', 'stopping')`).run(now, now)
      db.prepare(`UPDATE agent_turns SET status = 'failed', error_message = 'daemon_restarted', finished_at = ?
        WHERE status IN ('queued', 'running')`).run(now)
    },
    appendTimeline(taskId, turnId, item, options) { return insertTimeline(taskId, turnId, item, options) },
    listInteractionRows(taskId) {
      return db.prepare("SELECT * FROM agent_timeline_rows WHERE task_id = ? AND item_type = 'interaction_request' ORDER BY seq").all(taskId).map(mapTimelineRow)
    },
    getTimelineSyncState(taskId) {
      const active = this.getTaskAgent(taskId)
      const saved = active && db.prepare('SELECT sync_state_json FROM provider_sessions WHERE id = ?').get(active.providerSessionId)
      if (saved?.sync_state_json) return parseJson(saved.sync_state_json, null)
      if (active?.providerSessionId !== active?.id) return null
      const row = db.prepare('SELECT * FROM agent_timeline_sync_state WHERE task_id = ?').get(taskId)
      return row ? { providerId: row.provider_id, sourceId: row.source_id, manifest: parseJson(row.manifest_json), syncedAt: row.synced_at } : null
    },
    applyTimelineSync(taskId, input) { return applyTimelineSync(taskId, input) },
    getTimelineState(taskId) {
      const row = db.prepare('SELECT timeline_epoch, timeline_next_seq FROM tasks WHERE id = ?').get(taskId)
      return row ? { epoch: row.timeline_epoch, nextSeq: row.timeline_next_seq } : null
    },
    getTimelineBounds(taskId) {
      const row = db.prepare(`SELECT COUNT(*) AS row_count, MIN(seq) AS min_seq, MAX(seq) AS max_seq
        FROM agent_timeline_rows WHERE task_id = ?`).get(taskId)
      return { count: Number(row.row_count), minSeq: Number(row.min_seq || 0), maxSeq: Number(row.max_seq || 0) }
    },
    listTimelineWindow(taskId, { direction = 'tail', seq = 0, limit = 200 } = {}) {
      const safeLimit = Math.max(1, Number(limit) || 200)
      if (direction === 'after') {
        return db.prepare('SELECT * FROM agent_timeline_rows WHERE task_id = ? AND seq > ? ORDER BY seq LIMIT ?')
          .all(taskId, seq, safeLimit).map(mapTimelineRow)
      }
      const rows = direction === 'before'
        ? db.prepare('SELECT * FROM agent_timeline_rows WHERE task_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?').all(taskId, seq, safeLimit)
        : db.prepare('SELECT * FROM agent_timeline_rows WHERE task_id = ? ORDER BY seq DESC LIMIT ?').all(taskId, safeLimit)
      return rows.reverse().map(mapTimelineRow)
    },
    getToolRevision(taskId, turnId, callId) {
      return db.prepare(`SELECT MAX(seq) AS revision FROM agent_timeline_rows
        WHERE task_id = ? AND turn_id IS ? AND json_extract(item_json, '$.callId') = ? AND item_type = 'tool_call'`)
        .get(taskId, turnId || null, callId)?.revision || 0
    },
    listToolRows(taskId, turnId, callId, after = 0) {
      return db.prepare(`SELECT * FROM agent_timeline_rows
        WHERE task_id = ? AND turn_id IS ? AND json_extract(item_json, '$.callId') = ? AND item_type = 'tool_call'
        AND seq > ? ORDER BY seq`).all(taskId, turnId || null, callId, after).map(mapTimelineRow)
    },
    listTimelineRows(taskId) {
      return db.prepare('SELECT * FROM agent_timeline_rows WHERE task_id = ? ORDER BY seq').all(taskId).map(mapTimelineRow)
    },
    hasVisualizationReference(taskId, filePath) {
      const rows = db.prepare("SELECT json_extract(item_json, '$.text') AS text FROM agent_timeline_rows WHERE task_id = ? AND item_type = 'assistant_message' AND instr(json_extract(item_json, '$.text'), ?) > 0").iterate(taskId, '\ue200visualize\ue202')
      for (const row of rows) {
        if (splitVisualizationContent(row.text).some(part => part.type === 'visualization' && part.path === filePath)) return true
      }
      return false
    },
  }
}
