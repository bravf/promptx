import { supportsWorktreeFork } from '../../../../packages/protocol/src/task.js'
import { addWorktree, removeWorktree, repositoryContext, runGit } from '../environments/worktreeService.js'
import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { projectTimelineRows } from '../../../../packages/protocol/src/timelineProjection.js'
import { resolveExistingDirectory } from '../paths/canonicalPath.js'

const conflict = message => Object.assign(new Error(message), { statusCode: 409 })

export class ConversationForkService {
  constructor({ repository, providerRegistry, eventHub, assetsDir }) {
    Object.assign(this, { repository, providerRegistry, eventHub, assetsDir })
    this.pending = new Map()
  }

  fork(taskId, input) {
    const key = `${taskId}:${input.clientRequestId}`
    const inFlight = this.pending.get(key)
    if (inFlight) {
      if (inFlight.epoch !== input.epoch || inFlight.seq !== input.seq || inFlight.executionKind !== input.executionKind) throw conflict('相同分支请求 ID 对应的位置或工作区选择不一致。')
      return inFlight.promise
    }
    const promise = this.create(taskId, input).finally(() => this.pending.delete(key))
    this.pending.set(key, { ...input, promise })
    return promise
  }

  result(taskId) {
    const task = this.repository.getTask(taskId)
    return { task, agent: this.repository.getTaskAgent(taskId), environment: this.repository.getEnvironment(task.environmentId) }
  }

  async create(taskId, input) {
    const source = this.repository.getTask(taskId)
    if (!source) throw Object.assign(new Error('原会话不存在。'), { statusCode: 404 })
    const saved = this.repository.findTaskFork(taskId, input.clientRequestId)
    if (saved) {
      if (saved.source_epoch !== input.epoch || saved.source_seq !== input.seq || saved.execution_kind !== input.executionKind) throw conflict('相同分支请求 ID 对应的位置或工作区选择不一致。')
      return this.result(saved.target_task_id)
    }
    const project = this.repository.getProject(source.projectId)
    if (project?.lifecycle !== 'active') throw conflict('请先恢复工作区。')
    const receipt = this.repository.getForkReceipt(taskId, input.clientRequestId)
    if (receipt && (receipt.epoch !== input.epoch || receipt.seq !== input.seq || (receipt.executionKind || 'local') !== input.executionKind)) throw conflict('相同分支请求 ID 对应的位置或工作区选择不一致。')
    if (receipt && !receipt.fork) throw conflict('尚未取得原生分支回执，请先在 Provider 会话列表核对创建结果。')
    const state = this.repository.getTimelineState(taskId)
    if (!receipt && state.epoch !== input.epoch) throw conflict('会话历史已变化，请刷新后重新分支。')
    const rows = receipt?.rows || this.repository.listTimelineRows(taskId).filter(row => row.seq <= input.seq)
    const selected = projectTimelineRows(rows).at(-1)
    if (selected?.seqEnd !== input.seq || selected.item.type !== 'assistant_message' || selected.item.phase === 'commentary') throw conflict('请选择一条已完成的回复。')
    const selectedTurn = receipt?.turns.find(turn => turn.id === selected.turnId) || (selected.turnId && this.repository.getTurn(selected.turnId))
    if (selectedTurn && ['queued', 'running'].includes(selectedTurn.status)) throw conflict('请等待这条回复完成后再分支。')
    const environment = this.repository.getEnvironment(source.environmentId)
    if (!environment || ['missing', 'removed', 'unavailable'].includes(environment.status)) throw conflict('原会话的工作目录不可用。')
    const cwd = resolveExistingDirectory(environment.cwd)
    const sourceAgent = this.repository.getTaskAgent(taskId)
    const providerId = selectedTurn?.providerId || sourceAgent.providerId
    const provider = this.providerRegistry.get(providerId)
    const sourceSession = this.repository.getProviderSession(selectedTurn?.providerSessionId || sourceAgent.providerSessionId)
    if (!provider.forkSession) throw conflict(`${provider.label} 暂未接入按回复位置创建原生分支。`)
    if (input.executionKind === 'worktree' && !supportsWorktreeFork(providerId)) throw conflict(`${provider.label} 暂不支持在新工作树中分支。`)
    const handle = sourceSession?.data.nativeHandle
    if (!selectedTurn || !(handle?.threadId || handle?.sessionId)) throw conflict('这条回复缺少原生会话标识，无法分支。')
    const turnIds = new Set(rows.map(row => row.turnId))
    const turns = receipt?.turns || this.repository.listAllTaskTurns(taskId).filter(turn => turnIds.has(turn.id))
    const assets = new Map()
    // 复制附件文件与身份，原会话删除后分支仍可独立读取。
    const copiedRows = structuredClone(rows)
    for (const { item } of copiedRows) {
      if (item.type !== 'user_message') continue
      for (const block of item.content) {
        if (!['image', 'file'].includes(block.type)) continue
        if (!assets.has(block.assetId)) {
          const asset = this.repository.getAsset(block.assetId)
          if (asset?.taskId !== taskId) throw conflict('原会话的附件已不可用。')
          assets.set(block.assetId, { ...asset, id: randomUUID() })
        }
        block.assetId = assets.get(block.assetId).id
      }
    }
    const id = randomUUID()
    const directory = path.join(this.assetsDir, id)
    let targetEnvironment = receipt?.targetEnvironment
    let preserveWorktree = Boolean(receipt?.fork)
    let result
    try {
      if (assets.size) await fs.mkdir(directory, { recursive: true })
      for (const asset of assets.values()) {
        const destination = path.join(directory, asset.id)
        try { await fs.copyFile(asset.storagePath, destination, fs.constants.COPYFILE_EXCL) }
        catch { throw conflict(`无法复制附件“${asset.name}”，请确认原附件仍可访问。`) }
        asset.storagePath = destination
      }
      if (!targetEnvironment && input.executionKind === 'worktree') {
        const git = await repositoryContext(cwd).catch(() => { throw conflict('当前工作目录不是可用的 Git 仓库。') })
        const baseRef = await runGit(cwd, ['rev-parse', '--verify', 'HEAD^{commit}']).catch(() => { throw conflict('请先在当前仓库中创建一次提交。') })
        const slug = `fork-${id.slice(0, 8)}`
        const tree = await addWorktree({ repositoryRoot: git.repositoryRoot, baseRef, branchName: `codex/${slug}`, slug })
        targetEnvironment = { kind: 'worktree', ownership: 'promptx', cwd: tree.path, worktreePath: tree.path,
          repositoryRoot: git.repositoryRoot, branchName: tree.branchName, baseRef, baseCommit: tree.baseCommit }
      }
      targetEnvironment ||= { cwd, repositoryRoot: environment.repositoryRoot, kind: 'local', ownership: 'external' }
      targetEnvironment.cwd = resolveExistingDirectory(targetEnvironment.cwd)
      let fork = receipt?.fork
      if (!fork) {
        try {
          fork = await provider.forkSession({ cwd, targetCwd: targetEnvironment.cwd, nativeHandle: handle, modelId: sourceSession.data.modelId,
            turn: selectedTurn, reply: selected.item,
            beforeNativeFork: () => this.repository.beginNativeFork(taskId, input) })
        } catch (error) {
          this.repository.deleteForkReceipt(taskId, input.clientRequestId)
          throw conflict(`创建原生分支失败：${error.message}`)
        }
        // 原生服务与 SQLite 无法共用事务；先保存结果与选定前缀，重试只补本地写入。
        this.repository.recordForkReceipt(taskId, input, { fork, rows, turns, cwd, targetEnvironment, executionKind: input.executionKind })
        preserveWorktree = true
      }
      result = this.repository.transaction(() => {
        if (!this.repository.getTask(taskId) || (receipt && receipt.cwd !== cwd)) throw conflict('原会话或工作目录已变化。')
        const currentEnvironment = this.repository.getEnvironment(source.environmentId)
        if (this.repository.getProject(source.projectId)?.lifecycle !== 'active' || currentEnvironment?.cwd !== environment.cwd || ['missing', 'removed', 'unavailable'].includes(currentEnvironment?.status)) throw conflict('原工作区或执行目录已变化，请刷新后重试。')
        resolveExistingDirectory(cwd)
        const env = this.repository.createEnvironment(targetEnvironment)
        const task = this.repository.createTask({ id, projectId: source.projectId, environmentId: env.id, title: `${source.title.slice(0, 112)} · 分支` })
        const agent = this.repository.createAgent(task.id, { providerId, nativeHandle: fork.nativeHandle, modelId: sourceSession?.data.modelId || '', modeId: sourceSession?.data.modeId || '',
          providerConfig: sourceSession?.data.config || {} }, provider.capabilities)
        for (const asset of assets.values()) this.repository.createAsset(task.id, asset)
        this.repository.copyForkHistory(task.id, { rows: copiedRows, turns, inheritedTurnIds: fork.inheritedTurnIds, sourceTitle: source.title })
        this.repository.saveTaskFork(taskId, input, task.id)
        return { task, agent, environment: env }
      })
    } catch (error) {
      if (targetEnvironment?.kind === 'worktree' && !preserveWorktree) {
        await removeWorktree(targetEnvironment.repositoryRoot, targetEnvironment.worktreePath)
        await runGit(targetEnvironment.repositoryRoot, ['update-ref', '-d', `refs/heads/${targetEnvironment.branchName}`, targetEnvironment.baseCommit])
      }
      await fs.rm(directory, { recursive: true, force: true })
      throw error
    }
    this.eventHub.publish(result.agent.id, { type: 'agent', agent: result.agent })
    return result
  }
}
