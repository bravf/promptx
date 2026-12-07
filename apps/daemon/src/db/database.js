import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'

export const DATABASE_VERSION = 19

export function resolveDaemonPaths() {
  const homeDir = path.resolve(process.env.PROMPTX_HOME || path.join(os.homedir(), '.promptx'))
  const dataDir = path.resolve(process.env.PROMPTX_DATA_DIR || path.join(homeDir, 'data'))
  return {
    homeDir,
    dataDir,
    assetsDir: path.resolve(process.env.PROMPTX_UPLOADS_DIR || path.join(homeDir, 'uploads-v2')),
    databasePath: path.join(dataDir, 'promptx-v2.sqlite'),
  }
}

export function openDatabase(databasePath = resolveDaemonPaths().databasePath) {
  if (databasePath !== ':memory:') fs.mkdirSync(path.dirname(databasePath), { recursive: true })
  const db = new Database(databasePath)
  try {
    let version = db.pragma('user_version', { simple: true })
    const hasTables = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").get()
    // V7 -> V8 为增量升级，保留现有会话与历史。
    if (hasTables && version === 7 && db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'agent_sessions'").get()) db.transaction(() => {
      db.exec(`CREATE TABLE provider_tasks (
        agent_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
        native_id TEXT NOT NULL, data_json TEXT NOT NULL,
        PRIMARY KEY(agent_id, native_id)
      )`)
      db.pragma('user_version = 8')
      version = 8
    })()
    if (hasTables && version === 8 && db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'agent_sessions'").get()) db.transaction(() => {
      db.exec("ALTER TABLE agent_sessions ADD COLUMN context_usage_json TEXT NOT NULL DEFAULT 'null'")
      db.pragma('user_version = 9')
      version = 9
    })()
    if (hasTables && version === 9 && db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'agent_sessions'").get()) db.transaction(() => {
      db.exec(`CREATE TABLE IF NOT EXISTS managed_services (
        terminal_id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        name TEXT NOT NULL, cwd TEXT NOT NULL, command TEXT NOT NULL, service_json TEXT NOT NULL,
        auto_start INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL
      ); CREATE INDEX IF NOT EXISTS idx_managed_services_task ON managed_services(task_id)`)
      db.pragma('user_version = 10')
      version = 10
    })()
    if (hasTables && version === 10 && db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'agent_sessions'").get()) db.transaction(() => {
      const columns = new Set(db.pragma('table_info(managed_services)').map(column => column.name))
      if (!columns.has('process_pid')) db.exec('ALTER TABLE managed_services ADD COLUMN process_pid INTEGER')
      if (!columns.has('process_identity')) db.exec("ALTER TABLE managed_services ADD COLUMN process_identity TEXT NOT NULL DEFAULT ''")
      db.pragma('user_version = 11')
      version = 11
    })()
    if (hasTables && version === 11 && db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'agent_sessions'").get()) db.transaction(() => {
      createMessageQueue(db)
      db.pragma('user_version = 12')
      version = 12
    })()
    if (hasTables && version === 12 && db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'agent_sessions'").get()) db.transaction(() => {
      createProviderSessions(db)
      db.pragma('user_version = 13')
      version = 13
    })()
    // 部分开发中的 v13 已落库，但尚无投递确认字段；必须使用新的版本显式升级。
    if (hasTables && version === 13 && db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'agent_sessions'").get()) db.transaction(() => {
      migrateDeliveryState(db)
      db.pragma('user_version = 14')
      version = 14
    })()
    if (hasTables && version === 14 && db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'tasks'").get()) db.transaction(() => {
      createTaskForks(db)
      db.pragma('user_version = 15')
      version = 15
    })()
    if (hasTables && version === 15 && db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'task_forks'").get()) db.transaction(() => {
      createForkReceipts(db)
      db.pragma('user_version = 16')
      version = 16
    })()
    if (hasTables && version === 16 && db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'task_forks'").get()) db.transaction(() => {
      if (!db.pragma('table_info(task_forks)').some(column => column.name === 'execution_kind')) {
        db.exec("ALTER TABLE task_forks ADD COLUMN execution_kind TEXT NOT NULL DEFAULT 'local'")
      }
      db.pragma('user_version = 17')
      version = 17
    })()
    if (hasTables && version === 17 && db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'message_queue_state'").get()) db.transaction(() => {
      if (!db.pragma('table_info(message_queue_state)').some(column => column.name === 'pause_reason')) {
        db.exec("ALTER TABLE message_queue_state ADD COLUMN pause_reason TEXT NOT NULL DEFAULT 'manual'")
      }
      db.pragma('user_version = 18')
      version = 18
    })()
    if (hasTables && version === 18 && db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'pending_messages'").get()) db.transaction(() => {
      if (!db.pragma('table_info(pending_messages)').some(column => column.name === 'steer_attempt')) {
        db.exec('ALTER TABLE pending_messages ADD COLUMN steer_attempt INTEGER NOT NULL DEFAULT 0')
      }
      db.pragma('user_version = 19')
      version = 19
    })()
    if (hasTables && version !== DATABASE_VERSION) {
      const error = new Error('数据库模型已更新，不支持旧数据。请停止服务后运行 pnpm data:reset，再重新启动。')
      error.code = 'DATABASE_VERSION_MISMATCH'
      throw error
    }
    db.pragma('foreign_keys = ON')
    db.pragma('journal_mode = WAL')
    db.pragma('busy_timeout = 5000')
    if (!hasTables) db.transaction(() => {
      db.exec(`
        CREATE TABLE projects (
          id TEXT PRIMARY KEY, repository_root TEXT NOT NULL, path_key TEXT NOT NULL UNIQUE,
          display_name TEXT NOT NULL, default_branch TEXT NOT NULL DEFAULT '',
          lifecycle TEXT NOT NULL CHECK(lifecycle IN ('active', 'archived')),
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_opened_at TEXT NOT NULL,
          archived_at TEXT, pinned_at TEXT
        );
        CREATE TABLE execution_environments (
          id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('local', 'worktree')),
          cwd TEXT NOT NULL, repository_root TEXT NOT NULL, branch_name TEXT NOT NULL DEFAULT '',
          base_ref TEXT NOT NULL DEFAULT '', base_commit TEXT NOT NULL DEFAULT '', worktree_path TEXT, path_key TEXT NOT NULL,
          ownership TEXT NOT NULL CHECK(ownership IN ('promptx', 'external')),
          status TEXT NOT NULL CHECK(status IN ('ready', 'dirty', 'clean', 'missing', 'removed', 'unavailable')),
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE UNIQUE INDEX idx_managed_worktree_path ON execution_environments(path_key)
          WHERE kind = 'worktree' AND ownership = 'promptx';
        CREATE TABLE tasks (
          id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          environment_id TEXT NOT NULL UNIQUE REFERENCES execution_environments(id), title TEXT NOT NULL,
          lifecycle TEXT NOT NULL CHECK(lifecycle IN ('active', 'archived')),
          timeline_epoch TEXT NOT NULL, timeline_next_seq INTEGER NOT NULL DEFAULT 1 CHECK(timeline_next_seq > 0),
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_active_at TEXT NOT NULL,
          archived_at TEXT, pinned_at TEXT
        );
        CREATE INDEX idx_projects_activity ON projects(lifecycle, pinned_at DESC, last_opened_at DESC);
        CREATE INDEX idx_tasks_project_activity ON tasks(project_id, archived_at, pinned_at DESC, last_active_at DESC);
        CREATE TABLE agent_sessions (
          id TEXT PRIMARY KEY, task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
          provider_id TEXT NOT NULL, lifecycle TEXT NOT NULL,
          model_id TEXT NOT NULL DEFAULT '', mode_id TEXT NOT NULL DEFAULT '',
          config_json TEXT NOT NULL DEFAULT '{}', capabilities_json TEXT NOT NULL DEFAULT '{}',
          context_usage_json TEXT NOT NULL DEFAULT 'null',
          native_handle_json TEXT NOT NULL DEFAULT '{}', native_source_id TEXT,
          last_error TEXT NOT NULL DEFAULT '', requires_attention INTEGER NOT NULL DEFAULT 0,
          attention_reason TEXT, attention_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
          UNIQUE(provider_id, native_source_id), UNIQUE(id, task_id)
        );
        CREATE TABLE provider_tasks (
          agent_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
          native_id TEXT NOT NULL, data_json TEXT NOT NULL,
          PRIMARY KEY(agent_id, native_id)
        );
        CREATE TABLE task_assets (
          id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          file_name TEXT NOT NULL, mime_type TEXT NOT NULL, byte_size INTEGER NOT NULL,
          sha256 TEXT NOT NULL, storage_path TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL
        );
        CREATE TABLE managed_services (
          terminal_id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          name TEXT NOT NULL, cwd TEXT NOT NULL, command TEXT NOT NULL, service_json TEXT NOT NULL,
          auto_start INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL,
          process_pid INTEGER, process_identity TEXT NOT NULL DEFAULT ''
        );
        CREATE INDEX idx_managed_services_task ON managed_services(task_id);
        CREATE INDEX idx_task_assets_created ON task_assets(task_id, created_at DESC);
        CREATE TABLE agent_turns (
          id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          agent_session_id TEXT NOT NULL, client_message_id TEXT NOT NULL,
          provider_prompt_id TEXT NOT NULL DEFAULT '', native_turn_id TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL CHECK(status IN ('queued', 'running', 'completed', 'failed', 'canceled')),
          history_state TEXT NOT NULL DEFAULT 'pending' CHECK(history_state IN ('pending', 'confirmed', 'unavailable', 'conflict')),
          history_confirmed_at TEXT, history_last_checked_at TEXT,
          error_message TEXT NOT NULL DEFAULT '', usage_json TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT,
          FOREIGN KEY(agent_session_id, task_id) REFERENCES agent_sessions(id, task_id) ON DELETE CASCADE,
          UNIQUE(task_id, client_message_id), UNIQUE(id, task_id)
        );
        CREATE UNIQUE INDEX idx_turns_one_active ON agent_turns(task_id) WHERE status IN ('queued', 'running');
        CREATE UNIQUE INDEX idx_turns_provider_prompt ON agent_turns(task_id, provider_prompt_id)
          WHERE provider_prompt_id != '';
        CREATE INDEX idx_turns_task_created ON agent_turns(task_id, created_at DESC);
        CREATE TABLE agent_timeline_rows (
          id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          seq INTEGER NOT NULL CHECK(seq > 0), timestamp TEXT NOT NULL, turn_id TEXT,
          source TEXT NOT NULL DEFAULT 'local' CHECK(source IN ('local', 'provider')),
          provider_message_id TEXT, item_type TEXT NOT NULL, item_json TEXT NOT NULL,
          FOREIGN KEY(turn_id, task_id) REFERENCES agent_turns(id, task_id), UNIQUE(task_id, seq)
        );
        CREATE UNIQUE INDEX idx_timeline_provider_item
          ON agent_timeline_rows(task_id, turn_id, provider_message_id)
          WHERE source = 'provider' AND provider_message_id IS NOT NULL;
        CREATE TABLE agent_timeline_sync_state (
          task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
          provider_id TEXT NOT NULL, source_id TEXT NOT NULL, manifest_json TEXT NOT NULL DEFAULT '{}', synced_at TEXT NOT NULL
        );
      `)
      createMessageQueue(db)
      createProviderSessions(db)
      createTaskForks(db)
      createForkReceipts(db)
      db.pragma(`user_version = ${DATABASE_VERSION}`)
    })()
    db.exec(`CREATE INDEX IF NOT EXISTS idx_timeline_tool_call
      ON agent_timeline_rows(task_id, turn_id, json_extract(item_json, '$.callId'), seq)
      WHERE item_type = 'tool_call'`)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function createMessageQueue(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS provider_handoffs (
    source_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    client_message_id TEXT NOT NULL,
    target_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    PRIMARY KEY(source_task_id, client_message_id)
  );
  CREATE TABLE IF NOT EXISTS message_queue_state (
    task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    paused INTEGER NOT NULL DEFAULT 0,
    pause_reason TEXT NOT NULL DEFAULT 'manual'
  );
  CREATE TABLE IF NOT EXISTS pending_messages (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    client_message_id TEXT NOT NULL, content_json TEXT NOT NULL,
    steer_attempt INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL CHECK(status IN ('queued', 'dispatching', 'failed', 'sent')),
    error_message TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE(task_id, client_message_id)
  );
  CREATE INDEX IF NOT EXISTS idx_pending_messages_task ON pending_messages(task_id, sequence) WHERE status != 'sent';
  CREATE INDEX IF NOT EXISTS idx_pending_messages_dispatch ON pending_messages(task_id) WHERE status = 'queued';`)
}

function createProviderSessions(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS provider_sessions (
    id TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
    provider_id TEXT NOT NULL, native_source_id TEXT, data_json TEXT NOT NULL DEFAULT '{}',
    sync_state_json TEXT, pending_context_json TEXT, start_seq INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL, ended_at TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_provider_session_source ON provider_sessions(provider_id, native_source_id) WHERE native_source_id IS NOT NULL;
  CREATE TABLE IF NOT EXISTS provider_switches (
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, client_message_id TEXT NOT NULL,
    from_session_id TEXT NOT NULL REFERENCES provider_sessions(id), to_session_id TEXT NOT NULL REFERENCES provider_sessions(id),
    request_json TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(task_id, client_message_id)
  );`)
  const agentColumns = new Set(db.pragma('table_info(agent_sessions)').map(column => column.name))
  if (!agentColumns.has('active_provider_session_id')) db.exec("ALTER TABLE agent_sessions ADD COLUMN active_provider_session_id TEXT NOT NULL DEFAULT ''")
  const turnColumns = new Set(db.pragma('table_info(agent_turns)').map(column => column.name))
  if (!turnColumns.has('provider_session_id')) db.exec("ALTER TABLE agent_turns ADD COLUMN provider_session_id TEXT NOT NULL DEFAULT ''")
  migrateDeliveryState(db)
  if (!turnColumns.has('provider_id')) db.exec("ALTER TABLE agent_turns ADD COLUMN provider_id TEXT NOT NULL DEFAULT ''")
  db.exec(`UPDATE agent_sessions SET active_provider_session_id = id WHERE active_provider_session_id = '';
    INSERT OR IGNORE INTO provider_sessions (id, agent_id, provider_id, native_source_id, data_json, sync_state_json, created_at)
    SELECT a.active_provider_session_id, a.id, a.provider_id, a.native_source_id,
      json_object('nativeHandle', json(a.native_handle_json), 'modelId', a.model_id, 'config', json(a.config_json), 'contextUsage', json(a.context_usage_json)),
      (SELECT json_object('providerId', s.provider_id, 'sourceId', s.source_id, 'manifest', json(s.manifest_json), 'syncedAt', s.synced_at)
        FROM agent_timeline_sync_state s WHERE s.task_id = a.task_id), a.created_at FROM agent_sessions a;
    UPDATE agent_turns SET provider_session_id = agent_session_id WHERE provider_session_id = '';
    UPDATE agent_turns SET provider_id = (SELECT provider_id FROM agent_sessions WHERE id = agent_session_id) WHERE provider_id = '';
    DROP INDEX IF EXISTS idx_turns_provider_prompt;
    CREATE UNIQUE INDEX idx_turns_provider_prompt ON agent_turns(task_id, provider_session_id, provider_prompt_id) WHERE provider_prompt_id != '';
    CREATE INDEX IF NOT EXISTS idx_turns_provider_session ON agent_turns(task_id, provider_session_id);`)
}

function migrateDeliveryState(db) {
  const columns = new Set(db.pragma('table_info(agent_turns)').map(column => column.name))
  if (columns.has('delivery_state')) return
  db.exec("ALTER TABLE agent_turns ADD COLUMN delivery_state TEXT NOT NULL DEFAULT 'accepted'")
  // 旧模型没有 Provider 接收确认；执行中及投递中记录不能猜成已接收。
  db.exec(`UPDATE agent_turns SET delivery_state = 'uncertain' WHERE status IN ('queued', 'running')
    OR EXISTS (SELECT 1 FROM pending_messages q WHERE q.task_id = agent_turns.task_id
      AND q.client_message_id = agent_turns.client_message_id AND q.status = 'dispatching')`)
}

function createTaskForks(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS task_forks (
    source_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
    client_request_id TEXT NOT NULL,
    target_task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
    source_epoch TEXT NOT NULL, source_seq INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    execution_kind TEXT NOT NULL DEFAULT 'local',
    UNIQUE(source_task_id, client_request_id)
  )`)
}

function createForkReceipts(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS native_fork_receipts (
    source_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    client_request_id TEXT NOT NULL, source_epoch TEXT NOT NULL, source_seq INTEGER NOT NULL,
    result_json TEXT NOT NULL, PRIMARY KEY(source_task_id, client_request_id)
  )`)
}
