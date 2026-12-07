import { getApiBase, request } from './request.js'
import { transportObjectUrl } from './transport.js'
import { createAudioSource, createVideoSource } from './videoSource.js'

export const v2Api = {
  getWorkbench: () => request('/api/v2/workbench', { cache: 'no-store' }),
  listProjects: () => request('/api/v2/projects', { cache: 'no-store' }),
  listArchivedProjects: (query = '') => request(`/api/v2/projects/archived?${new URLSearchParams({ q: query })}`, { cache: 'no-store' }),
  createProject: (input) => request('/api/v2/projects', { method: 'POST', body: JSON.stringify(input) }),
  getProject: (projectId) => request(`/api/v2/projects/${encodeURIComponent(projectId)}`, { cache: 'no-store' }),
  updateProject: (projectId, input) => request(`/api/v2/projects/${encodeURIComponent(projectId)}`, { method: 'PATCH', body: JSON.stringify(input) }),
  setProjectPinned: (projectId, pinned) => request(`/api/v2/projects/${encodeURIComponent(projectId)}/pin`, { method: 'POST', body: JSON.stringify({ pinned }) }),
  deleteProject: (projectId) => request(`/api/v2/projects/${encodeURIComponent(projectId)}`, { method: 'DELETE' }),
  archiveProject: (projectId) => request(`/api/v2/projects/${encodeURIComponent(projectId)}/archive`, { method: 'POST' }),
  restoreProject: (projectId) => request(`/api/v2/projects/${encodeURIComponent(projectId)}/restore`, { method: 'POST' }),
  listProjectTasks: (projectId) => request(`/api/v2/projects/${encodeURIComponent(projectId)}/tasks`, { cache: 'no-store' }),
  createTask: (projectId, input) => request(`/api/v2/projects/${encodeURIComponent(projectId)}/tasks`, { method: 'POST', body: JSON.stringify(input) }),
  getTask: (taskId) => request(`/api/v2/tasks/${encodeURIComponent(taskId)}`, { cache: 'no-store' }),
  updateTask: (taskId, input) => request(`/api/v2/tasks/${encodeURIComponent(taskId)}`, { method: 'PATCH', body: JSON.stringify(input) }),
  setTaskPinned: (taskId, pinned) => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/pin`, { method: 'POST', body: JSON.stringify({ pinned }) }),
  getTaskEnvironment: (taskId) => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/environment`, { cache: 'no-store' }),
  getTaskAgent: (taskId) => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/agent`, { cache: 'no-store' }),
  getTaskControl: (taskId) => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/control`, { cache: 'no-store' }),
  updateTaskSettings: (taskId, input) => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/settings`, { method: 'PATCH', body: JSON.stringify(input) }),
  listTaskTurns: (taskId, limit = 300) => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/turns?limit=${encodeURIComponent(limit)}`, { cache: 'no-store' }),
  startTaskTurn: (taskId, content, clientMessageId) => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/turns`, { method: 'POST', body: JSON.stringify({ clientMessageId, input: { content } }) }),
  getTaskQueue: taskId => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/queue`, { cache: 'no-store' }),
  enqueueMessage: (taskId, content, clientMessageId, behavior = 'queue') => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/queue`, { method: 'POST', body: JSON.stringify({ content, clientMessageId, behavior }) }),
  pauseQueue: (taskId, paused) => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/queue`, { method: 'PATCH', body: JSON.stringify({ paused }) }),
  editQueuedMessage: (taskId, messageId, content, revision) => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/queue/${encodeURIComponent(messageId)}`, { method: 'PATCH', body: JSON.stringify({ content, revision }) }),
  removeQueuedMessage: (taskId, messageId) => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/queue/${encodeURIComponent(messageId)}`, { method: 'DELETE' }),
  forkTask: (taskId, input) => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/fork`, { method: 'POST', body: JSON.stringify(input) }),
  getTaskUsage: (taskId, { forceRefresh = false } = {}) => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/usage${forceRefresh ? '?refresh=1' : ''}`, { cache: 'no-store' }),
  getHandoff: taskId => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/provider-switch`, { cache: 'no-store' }),
  handoffTask: (taskId, input) => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/provider-switch`, { method: 'POST', body: JSON.stringify(input) }),
  cancelTask: (taskId, all = false) => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/cancel`, { method: 'POST', body: JSON.stringify({ all }) }),
  getTaskInteractions: (taskId) => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/interactions`, { cache: 'no-store' }),
  getTaskServices: (taskId) => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/services`, { cache: 'no-store' }),
  respondToInteraction: (taskId, requestId, input) => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/interactions/${encodeURIComponent(requestId)}/respond`, { method: 'POST', body: JSON.stringify(input) }),
  clearTaskAttention: (taskId) => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/attention/clear`, { method: 'POST' }),
  getTaskTimeline: (taskId, options = {}) => {
    const query = new URLSearchParams({ direction: options.direction || 'tail', limit: String(options.limit || 300) })
    if (options.cursor) query.set('cursor', options.cursor)
    if (options.mode) query.set('mode', options.mode)
    if (options.maxBytes) query.set('maxBytes', String(options.maxBytes))
    return request(`/api/v2/tasks/${encodeURIComponent(taskId)}/timeline?${query}`)
  },
  syncTaskTimeline: (taskId) => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/timeline/sync`, { method: 'POST' }),
  listTaskFiles: (taskId, filePath = '') => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/files?${new URLSearchParams({ path: filePath })}`, { cache: 'no-store' }),
  readTaskFile: (taskId, filePath) => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/file?${new URLSearchParams({ path: filePath })}`, { cache: 'no-store' }),
  readTaskVisualization: (taskId, filePath, options = {}) => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/visualization?${new URLSearchParams({ path: filePath })}`, { cache: 'no-store', signal: options.signal }),
  taskVideoSource: (taskId, filePath, options = {}) => {
    const url = `${getApiBase()}/api/v2/tasks/${encodeURIComponent(taskId)}/file/content?${new URLSearchParams({ path: filePath })}`
    return options.kind === 'audio' ? createAudioSource(url, options) : createVideoSource(url, options)
  },
  taskFileObjectUrl: (taskId, filePath, options = {}) => transportObjectUrl(`${getApiBase()}/api/v2/tasks/${encodeURIComponent(taskId)}/file/content?${new URLSearchParams({ path: filePath })}`, options),
  taskLocalImageObjectUrl: (taskId, filePath, options = {}) => transportObjectUrl(`${getApiBase()}/api/v2/tasks/${encodeURIComponent(taskId)}/local-image/content?${new URLSearchParams({ path: filePath })}`, options),
  getTaskGitStatus: (taskId) => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/git/status`, { cache: 'no-store' }),
  getTaskGitDiff: (taskId, filePath = '') => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/git/diff?${new URLSearchParams({ path: filePath })}`, { cache: 'no-store' }),
  getTaskTurnFileDiff: (taskId, turnId, filePath = '') => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/turns/${encodeURIComponent(turnId)}/file-diff?${new URLSearchParams({ path: filePath })}`, { cache: 'no-store' }),
  getTaskTurnFileChanges: (taskId, turnId) => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/turns/${encodeURIComponent(turnId)}/file-diffs`, { cache: 'no-store' }),
  getTaskCommits: (taskId, limit = 50) => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/git/commits?limit=${encodeURIComponent(limit)}`, { cache: 'no-store' }),
  commitTask: (taskId, message) => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/git/commit`, { method: 'POST', body: JSON.stringify({ message }) }),
  pushTask: (taskId) => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/git/push`, { method: 'POST' }),
  mergeTask: (taskId, input = {}) => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/git/merge`, { method: 'POST', body: JSON.stringify(input) }),
  uploadTaskAsset: (taskId, file, options = {}) => {
    const body = new FormData()
    body.append('file', file)
    return request(`/api/v2/tasks/${encodeURIComponent(taskId)}/assets`, { method: 'POST', body, signal: options.signal })
  },
  archiveTask: (taskId) => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/archive`, { method: 'POST' }),
  listArchivedTasks: (query = '') => request(`/api/v2/tasks/archived?${new URLSearchParams({ q: query })}`, { cache: 'no-store' }),
  restoreTask: (taskId) => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/restore`, { method: 'POST' }),
  removeTaskWorktree: (taskId, force = false) => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/environment/remove-worktree`, { method: 'POST', body: JSON.stringify({ force }) }),
  reconcileTaskEnvironment: (taskId) => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/environment/reconcile`, { method: 'POST' }),
  rebindTaskEnvironment: (taskId, input) => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/environment/rebind`, { method: 'POST', body: JSON.stringify(input) }),
  copyTask: (taskId, input = {}) => request(`/api/v2/tasks/${encodeURIComponent(taskId)}/copy`, { method: 'POST', body: JSON.stringify(input) }),
  deleteTask: (taskId, input = undefined) => request(`/api/v2/tasks/${encodeURIComponent(taskId)}`, {
    method: 'DELETE',
    ...(input ? { body: JSON.stringify(input) } : {}),
  }),
  listProviders: () => request('/api/v2/providers'),
  listImportableSessions: (options = {}) => {
    const query = new URLSearchParams()
    if (options.providerId) query.set('providerId', options.providerId)
    if (options.query) query.set('q', options.query)
    if (options.limit) query.set('limit', String(options.limit))
    return request(`/api/v2/import/sessions?${query}`, { cache: 'no-store', signal: options.signal })
  },
  importSession: (input) => request('/api/v2/import/sessions', { method: 'POST', body: JSON.stringify(input) }),
  searchDirectories: (query = '', options = {}) => request(`/api/v2/directories/search?${new URLSearchParams({
    q: query,
    limit: String(options.limit || 20),
  })}`, { cache: 'no-store', signal: options.signal }),
  pickDirectory: (initialPath = '') => request('/api/v2/directories/pick', {
    method: 'POST',
    body: JSON.stringify({ initialPath }),
  }),
  assetObjectUrl: (assetId, options = {}) => transportObjectUrl(`${getApiBase()}/api/v2/assets/${encodeURIComponent(assetId)}/content`, options),
  getRelayPairing: () => request('/api/v2/relay/pairing', { method: 'POST' }),
  getRelayConfig: () => request('/api/v2/relay/config', { cache: 'no-store' }),
  updateRelayConfig: (input) => request('/api/v2/relay/config', { method: 'PUT', body: JSON.stringify(input) }),
  reconnectRelay: () => request('/api/v2/relay/reconnect', { method: 'POST' }),
  resetRelayIdentity: () => request('/api/v2/relay/identity/reset', { method: 'POST' }),
}

export function taskEventsUrl(taskId, cursor = '') {
  const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''
  return `${getApiBase()}/api/v2/tasks/${encodeURIComponent(taskId)}/events${query}`
}

export function globalEventsUrl() {
  return `${getApiBase()}/api/v2/events`
}
