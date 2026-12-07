import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import { DATABASE_VERSION, openDatabase } from './database.js'

test('V14 数据库增量创建聊天分支记录，重开不重复建表', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'promptx-v14-forks-'))
  const file = path.join(root, 'data.sqlite')
  const db = openDatabase(file)
  db.exec("DROP TABLE task_forks; CREATE TABLE fork_migration_fixture (value TEXT); INSERT INTO fork_migration_fixture VALUES ('保留')")
  db.pragma('user_version = 14')
  db.close()
  try {
    const upgraded = openDatabase(file)
    try {
      assert.equal(upgraded.pragma('user_version', { simple: true }), DATABASE_VERSION)
      assert.equal(upgraded.prepare('SELECT value FROM fork_migration_fixture').get().value, '保留')
      assert.ok(upgraded.prepare("SELECT 1 FROM sqlite_master WHERE name = 'task_forks'").get())
    } finally { upgraded.close() }
    openDatabase(file).close()
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('V17 数据库为暂停队列增加暂停原因并保留原状态', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'promptx-v17-queue-'))
  const file = path.join(root, 'data.sqlite')
  const db = openDatabase(file)
  db.exec(`INSERT INTO projects VALUES ('p','/tmp','/tmp','p','','active','now','now','now',NULL,NULL);
    INSERT INTO execution_environments VALUES ('e','local','/tmp','/tmp','','','',NULL,'/tmp','external','ready','now','now');
    INSERT INTO tasks VALUES ('t','p','e','会话','active','epoch',1,'now','now','now',NULL,NULL);
    INSERT INTO message_queue_state (task_id, paused) VALUES ('t', 1);
    ALTER TABLE message_queue_state DROP COLUMN pause_reason;`)
  db.pragma('user_version = 17')
  db.close()
  try {
    const upgraded = openDatabase(file)
    try {
      assert.equal(upgraded.pragma('user_version', { simple: true }), DATABASE_VERSION)
      assert.deepEqual(upgraded.prepare('SELECT paused, pause_reason FROM message_queue_state WHERE task_id = ?').get('t'), { paused: 1, pause_reason: 'manual' })
    } finally { upgraded.close() }
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('已经标记为 v13 但缺少 delivery_state 的已有数据库可升级且保留记录', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'promptx-v13-delivery-'))
  const file = path.join(root, 'data.sqlite')
  const db = openDatabase(file)
  db.exec(`INSERT INTO projects VALUES ('p','/tmp','/tmp','p','','active','now','now','now',NULL,NULL);
    INSERT INTO execution_environments VALUES ('e','local','/tmp','/tmp','','','',NULL,'/tmp','external','ready','now','now');
    INSERT INTO tasks VALUES ('t','p','e','原会话','active','epoch',1,'now','now','now',NULL,NULL);
    INSERT INTO agent_sessions (id,task_id,provider_id,lifecycle,created_at,updated_at)
      VALUES ('a','t','codex','ready','now','now');
    INSERT INTO agent_turns (id,task_id,agent_session_id,client_message_id,status,usage_json,created_at)
      VALUES ('done','t','a','done','completed','{"inputTokens":42}','now'),
      ('inflight','t','a','inflight','running','{}','now');
    INSERT INTO pending_messages (id,task_id,client_message_id,content_json,status,created_at,updated_at)
      VALUES ('message','t','inflight','[{"type":"text","text":"继续工作"}]','dispatching','now','now');
    ALTER TABLE agent_turns DROP COLUMN delivery_state;`)
  db.pragma('user_version = 13')
  db.close()
  try {
    const upgraded = openDatabase(file)
    try {
      assert.equal(upgraded.pragma('user_version', { simple: true }), DATABASE_VERSION)
      assert.equal(upgraded.prepare('SELECT delivery_state FROM agent_turns WHERE id = ?').get('done').delivery_state, 'accepted')
      assert.equal(upgraded.prepare('SELECT delivery_state FROM agent_turns WHERE id = ?').get('inflight').delivery_state, 'uncertain')
      assert.equal(JSON.parse(upgraded.prepare('SELECT usage_json FROM agent_turns WHERE id = ?').get('done').usage_json).inputTokens, 42)
      assert.equal(upgraded.prepare('SELECT title FROM tasks WHERE id = ?').get('t').title, '原会话')
      assert.equal(upgraded.prepare('SELECT COUNT(*) AS count FROM pending_messages').get().count, 1)
      assert.equal(upgraded.pragma('quick_check', { simple: true }), 'ok')
    } finally { upgraded.close() }
    const reopened = openDatabase(file)
    reopened.close()
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('V12 增量升级保留原生会话身份和历史用量，创建初始 Provider Session', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'promptx-v12-upgrade-'))
  const file = path.join(root, 'data.sqlite')
  const db = openDatabase(file)
  db.exec(`INSERT INTO projects VALUES ('p','/tmp','/tmp','p','','active','now','now','now',NULL,NULL);
    INSERT INTO execution_environments VALUES ('e','local','/tmp','/tmp','','','',NULL,'/tmp','external','ready','now','now');
    INSERT INTO tasks VALUES ('t','p','e','会话','active','epoch',1,'now','now','now',NULL,NULL);
    INSERT INTO agent_sessions (id,task_id,provider_id,lifecycle,native_handle_json,native_source_id,created_at,updated_at)
      VALUES ('a','t','codex','ready','{"threadId":"native-old"}','native-old','now','now');
    INSERT INTO agent_turns (id,task_id,agent_session_id,client_message_id,status,usage_json,created_at)
      VALUES ('turn','t','a','msg','completed','{"inputTokens":42}','now');
    DROP TABLE provider_switches; DROP TABLE provider_sessions;
    ALTER TABLE agent_sessions DROP COLUMN active_provider_session_id;
    DROP INDEX idx_turns_provider_prompt; DROP INDEX idx_turns_provider_session;
    ALTER TABLE agent_turns DROP COLUMN provider_session_id;
    ALTER TABLE agent_turns DROP COLUMN provider_id;
    ALTER TABLE agent_turns DROP COLUMN delivery_state;
    CREATE UNIQUE INDEX idx_turns_provider_prompt ON agent_turns(task_id,provider_prompt_id) WHERE provider_prompt_id != '';`)
  db.pragma('user_version = 12')
  db.close()
  try {
    const upgraded = openDatabase(file)
    try {
      assert.equal(upgraded.pragma('user_version', { simple: true }), DATABASE_VERSION)
      const session = upgraded.prepare('SELECT * FROM provider_sessions WHERE id = ?').get('a')
      assert.equal(session.native_source_id, 'native-old')
      assert.equal(JSON.parse(session.data_json).nativeHandle.threadId, 'native-old')
      const turn = upgraded.prepare('SELECT * FROM agent_turns WHERE id = ?').get('turn')
      assert.equal(turn.provider_session_id, 'a')
      assert.equal(turn.provider_id, 'codex')
      assert.equal(JSON.parse(turn.usage_json).inputTokens, 42)
      assert.equal(turn.delivery_state, 'accepted')
    } finally { upgraded.close() }
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('V11 增量升级新增队列与交接记录，不改动原会话数据', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'promptx-v11-upgrade-'))
  const file = path.join(root, 'data.sqlite')
  const db = openDatabase(file)
  db.exec(`CREATE TABLE migration_fixture (value TEXT);
    INSERT INTO migration_fixture VALUES ('keep');
    DROP TABLE provider_handoffs; DROP TABLE pending_messages; DROP TABLE message_queue_state;`)
  db.pragma('user_version = 11')
  db.close()
  try {
    const upgraded = openDatabase(file)
    try {
      assert.equal(upgraded.pragma('user_version', { simple: true }), DATABASE_VERSION)
      assert.equal(upgraded.prepare('SELECT value FROM migration_fixture').get().value, 'keep')
      assert.ok(upgraded.prepare("SELECT 1 FROM sqlite_master WHERE name = 'pending_messages'").get())
      assert.ok(upgraded.prepare("SELECT 1 FROM sqlite_master WHERE name = 'provider_handoffs'").get())
    } finally { upgraded.close() }
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('新数据库使用当前模型版本且不包含旧工作区表', () => {
  const db = openDatabase(':memory:')
  try {
    assert.equal(db.pragma('user_version', { simple: true }), DATABASE_VERSION)
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name)
    assert.equal(tables.includes('workspaces'), false)
    assert.equal(tables.includes('workspace_assets'), false)
    assert.equal(tables.includes('projects'), true)
    assert.equal(tables.includes('tasks'), true)
  } finally {
    db.close()
  }
})

test('有业务表的旧版本数据库会拒绝启动', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptx-database-'))
  const databasePath = path.join(tempDir, 'legacy.sqlite')
  const legacyDb = new Database(databasePath)
  legacyDb.exec('CREATE TABLE workspaces (id TEXT PRIMARY KEY)')
  legacyDb.pragma(`user_version = ${DATABASE_VERSION - 1}`)
  legacyDb.close()

  try {
    assert.throws(
      () => openDatabase(databasePath),
      (error) => error.code === 'DATABASE_VERSION_MISMATCH' && error.message.includes('pnpm data:reset'),
    )
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
})

test('V7 增量升级保留现有业务记录', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'promptx-v7-upgrade-'))
  const file = path.join(root, 'data.sqlite')
  const db = openDatabase(file)
  db.exec("CREATE TABLE migration_fixture (value TEXT); INSERT INTO migration_fixture VALUES ('keep'); DROP TABLE provider_tasks; ALTER TABLE agent_sessions DROP COLUMN context_usage_json")
  db.pragma('user_version = 7')
  db.close()
  try {
    const upgraded = openDatabase(file)
    assert.equal(upgraded.prepare('SELECT value FROM migration_fixture').get().value, 'keep')
    assert.equal(upgraded.pragma('user_version', { simple: true }), DATABASE_VERSION)
    assert.equal(upgraded.prepare('SELECT count(*) AS n FROM provider_tasks').get().n, 0)
    upgraded.close()
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('V8 增量升级增加用量存储并保留业务表', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'promptx-v8-upgrade-'))
  const file = path.join(root, 'data.sqlite')
  const db = openDatabase(file)
  db.exec("CREATE TABLE migration_fixture (value TEXT); INSERT INTO migration_fixture VALUES ('keep'); ALTER TABLE agent_sessions DROP COLUMN context_usage_json")
  db.pragma('user_version = 8')
  db.close()
  try {
    const upgraded = openDatabase(file)
    try {
      assert.equal(upgraded.prepare('SELECT value FROM migration_fixture').get().value, 'keep')
      assert.equal(upgraded.pragma('user_version', { simple: true }), DATABASE_VERSION)
      assert.ok(upgraded.pragma('table_info(agent_sessions)').some(column => column.name === 'context_usage_json'))
    } finally { upgraded.close() }
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('V9 增量升级增加可恢复的托管服务表', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'promptx-v9-upgrade-'))
  const file = path.join(root, 'data.sqlite')
  const db = openDatabase(file)
  db.pragma('user_version = 9')
  db.close()
  try {
    const upgraded = openDatabase(file)
    try {
      assert.equal(upgraded.pragma('user_version', { simple: true }), DATABASE_VERSION)
      assert.ok(upgraded.pragma('table_info(managed_services)').some(column => column.name === 'auto_start'))
      assert.ok(upgraded.pragma('table_info(managed_services)').some(column => column.name === 'process_pid'))
    } finally { upgraded.close() }
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('V10 增量升级增加托管服务进程身份字段', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'promptx-v10-upgrade-'))
  const file = path.join(root, 'data.sqlite')
  const db = openDatabase(file)
  db.exec('ALTER TABLE managed_services DROP COLUMN process_pid; ALTER TABLE managed_services DROP COLUMN process_identity')
  db.pragma('user_version = 10')
  db.close()
  try {
    const upgraded = openDatabase(file)
    try {
      assert.equal(upgraded.pragma('user_version', { simple: true }), DATABASE_VERSION)
      const columns = upgraded.pragma('table_info(managed_services)').map(column => column.name)
      assert.ok(columns.includes('process_pid'))
      assert.ok(columns.includes('process_identity'))
    } finally { upgraded.close() }
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
