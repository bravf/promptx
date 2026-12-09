<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, provide, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { vTouchTap } from '../lib/touchTap.js'
import { PhArchive, PhFolder, PhFolderOpen, PhCircleNotch, PhTerminalWindow, PhPencilSimple, PhPushPin, PhPushPinSlash, PhPlus, PhGear, PhX } from '@phosphor-icons/vue'
import { sessionActivity } from '../lib/backgroundTaskPresentation.js'
import { v2Api, globalEventsUrl } from '../lib/v2Api.js'
import { warmVideoWorker } from '../lib/videoSource.js'
import { readActiveTaskId, writeActiveTaskId } from '../lib/activeTaskStorage.js'
import { createEventSource } from '../lib/eventSource.js'
import { createMobileDialogHistoryState, getMobileDialogHistoryState } from '../lib/mobileDialogHistory.js'
import { createMobileTimelineHistoryState, getMobileTimelineTaskId, hasMobileTimelineHistoryState } from '../lib/mobileTimelineHistory.js'
import { readCollapsedProjectIds, writeCollapsedProjectIds } from '../lib/projectExpansionStorage.js'
import { groupRecentSessions, readSessionListView, writeSessionListView } from '../lib/sessionListView.js'
import { readSplitTimelineState, resolveSplitTimelineState, writeSplitTimelineState } from '../lib/splitTimelineStorage.js'
import { useSidebarResize } from '../composables/useSidebarResize.js'
import ConfirmDialog from './ConfirmDialog.vue'
import AgentProviderIcon from './AgentProviderIcon.vue'
import DirectorySearchInput from './DirectorySearchInput.vue'
import PxActionMenu from './PxActionMenu.vue'
import PxAlert from './PxAlert.vue'
import PxButton from './PxButton.vue'
import PxDialog from './PxDialog.vue'
import PxField from './PxField.vue'
import PxIconButton from './PxIconButton.vue'
import PxSelect from './PxSelect.vue'
import SessionTitleMarquee from './SessionTitleMarquee.vue'
import TaskTimelinePane from './TaskTimelinePane.vue'
import DesktopWorkbench from './DesktopWorkbench.vue'
import V2SettingsDialog from './V2SettingsDialog.vue'
import TimelineVideoPreview from './TimelineVideoPreview.vue'
import TimelineVisualizationPreview from './TimelineVisualizationPreview.vue'

const projects = ref([])
const router = useRouter()
const providers = ref([])
const tasksByProject = ref({})
const expandedProjectIds = ref(new Set())
const sessionListView = ref(readSessionListView())
const listDate = ref(new Date())
const loading = ref(true)
const initialDataReady = ref(false)
const error = ref('')
const shellElement = ref(null)
const sidebarResize = useSidebarResize(shellElement)
const { width: sidebarWidth, maxWidth: sidebarMaxWidth, dragging: sidebarDragging } = sidebarResize
const desktopWorkbench = ref(null)
const desktopProjectId = ref('')
const visibleDesktopTaskIds = ref([])
const primaryTaskId = ref('')
const secondaryTaskId = ref('')
const splitEnabled = ref(false)
const focusedPane = ref('primary')
const mobileView = ref('sidebar')
const mobileTransitions = ref(true)
const isMobile = ref(false)
// 视频独立于响应式会话树，横竖屏切换时保留播放器与全屏状态。
const videoPreview = ref(null)
provide('openVideoPreview', preview => { videoPreview.value = preview })
const visualizationPreview = ref(null)
let visualizationHistoryId = ''
provide('openVisualizationPreview', preview => {
  visualizationPreview.value = preview
  if (isMobile.value && !visualizationHistoryId) {
    visualizationHistoryId = crypto.randomUUID()
    window.history.pushState({ ...window.history.state, promptxVisualization: visualizationHistoryId }, '')
  }
})
function closeVisualizationPreview() {
  if (!visualizationPreview.value) return
  visualizationPreview.value = null
  if (visualizationHistoryId && window.history.state?.promptxVisualization === visualizationHistoryId) window.history.back()
  else visualizationHistoryId = ''
}
function handleVisualizationHistoryPop(event) {
  if (event.state?.promptxVisualization === visualizationHistoryId) return
  visualizationPreview.value = null; visualizationHistoryId = ''
}
provide('openForkSession', async taskId => { await refreshProjects(); await selectTask(taskId, { navigate: true }) })
provide('timelineVisible', computed(() => !isMobile.value || mobileView.value === 'timeline'))
const dialog = ref('')
const importSessions = ref([])
const importSessionList = ref(null)
const importProviderFilter = ref('')
const importQuery = ref('')
const importLoading = ref(false)
const importError = ref('')
const importingId = ref('')
const projectPath = ref('')
const projectPathInput = ref(null)
const directorySuggestions = ref([])
const directorySearchLoading = ref(false)
const directoryPicking = ref(false)
const directorySearchError = ref('')
const directorySuggestionsOpen = ref(false)
const selectedDirectoryIndex = ref(-1)
const taskProvider = ref('codex')
const taskTitle = ref('')
const executionKind = ref('local')
const taskBaseRef = ref('HEAD')
const taskBranchName = ref('')
const taskSlug = ref('')
const creating = ref(false)
const conversationError = ref('')
const renamingTaskId = ref('')
const taskRenameDraft = ref('')
const taskRenameSaving = ref(false)
const confirmation = ref({ open: false, title: '', description: '', confirmText: '', danger: false, resolve: null })

let taskRenameInput = null
let listDateTimer = null
let globalEventSource = null
let mobileMediaQuery = null
let removeHistoryListener = null
let appBackPending = false
let directorySearchTimer = null
let directorySearchController = null
let importSearchTimer = null
let importSearchController = null
let dialogUsesHistory = false
let dialogHistoryClosePromise = null
let resolveDialogHistoryClose = null
const attentionClearPending = new Set()

const providerOptions = computed(() => providers.value.map((provider) => ({ value: provider.id, label: provider.label })))
const executionOptions = [{ value: 'local', label: '当前目录' }, { value: 'worktree', label: '新建 Worktree' }]
const baseRefOptions = [
  { value: 'HEAD', label: 'HEAD（当前提交）' },
  { value: 'origin/main', label: 'origin/main' },
  { value: 'origin/master', label: 'origin/master' },
  { value: 'main', label: 'main' },
  { value: 'master', label: 'master' },
]
const allTasks = computed(() => Object.values(tasksByProject.value).flat())
const recentSessionGroups = computed(() => groupRecentSessions(allTasks.value, listDate.value))
function switchSessionListView(value) {
  if (renamingTaskId.value) return
  sessionListView.value = value
  listDate.value = new Date()
  writeSessionListView(value)
}
const primaryTask = computed(() => taskForId(primaryTaskId.value))
const secondaryTask = computed(() => taskForId(secondaryTaskId.value))
const focusedTaskId = computed(() => splitEnabled.value && focusedPane.value === 'secondary' ? secondaryTaskId.value : primaryTaskId.value)
const activeTask = computed(() => taskForId(focusedTaskId.value))
const activeProject = computed(() => projects.value.find((project) => project.id === (!isMobile.value && desktopProjectId.value ? desktopProjectId.value : activeTask.value?.projectId)))
const viewedTaskIds = computed(() => isMobile.value ? [primaryTaskId.value] : visibleDesktopTaskIds.value)
const activeProjectId = computed(() => activeProject.value?.id || '')

function taskView(task, projectId = task?.projectId) {
  if (!task?.agent) return null
  const existing = tasksByProject.value[projectId]?.find(item => item.id === task.id)
  return { ...task.agent, id: task.id, taskId: task.id, agentSessionId: task.agent.id, projectId, taskLifecycle: task.lifecycle, pinnedAt: task.pinnedAt, environment: task.environment, runningServiceCount: task.runningServiceCount ?? existing?.runningServiceCount ?? 0 }
}

function tasksForProject(projectId) { return tasksByProject.value[projectId] || [] }
function taskForId(taskId) { return allTasks.value.find((task) => task.id === taskId) || null }
function projectForTask(task) { return projects.value.find((project) => project.id === task?.projectId) || null }
function setProjectTasks(projectId, tasks) { tasksByProject.value = { ...tasksByProject.value, [projectId]: tasks } }

function upsertTaskAgent(agent) {
  if (!agent?.taskId || !agent.projectId) return null
  const projectTasks = tasksForProject(agent.projectId)
  const index = projectTasks.findIndex((task) => task.id === agent.taskId)
  const current = index >= 0 ? projectTasks[index] : null
  const nextTask = { ...current, ...agent, id: agent.taskId, taskId: agent.taskId, agentSessionId: agent.id, projectId: agent.projectId }
  const nextTasks = [...projectTasks]
  if (index >= 0) nextTasks[index] = nextTask
  else nextTasks.unshift(nextTask)
  setProjectTasks(agent.projectId, nextTasks)
  return nextTask
}

function updateTaskServiceCount(taskId, runningCount) {
  for (const [projectId, projectTasks] of Object.entries(tasksByProject.value)) {
    const index = projectTasks.findIndex(task => task.id === taskId)
    if (index < 0) continue
    const nextTasks = [...projectTasks]
    nextTasks[index] = { ...nextTasks[index], runningServiceCount: runningCount }
    setProjectTasks(projectId, nextTasks)
    return
  }
}

function persistLayout() {
  const state = { enabled: splitEnabled.value, primaryTaskId: primaryTaskId.value, secondaryTaskId: secondaryTaskId.value, focusedPane: focusedPane.value }
  writeSplitTimelineState(state)
  writeActiveTaskId(focusedTaskId.value || primaryTaskId.value)
}

function applyLayout(state) {
  splitEnabled.value = state.enabled
  primaryTaskId.value = state.primaryTaskId
  secondaryTaskId.value = state.secondaryTaskId
  focusedPane.value = state.focusedPane
  persistLayout()
}

function reconcileLayout(fallbackTaskId = '') {
  applyLayout(resolveSplitTimelineState({ enabled: splitEnabled.value, primaryTaskId: primaryTaskId.value, secondaryTaskId: secondaryTaskId.value, focusedPane: focusedPane.value }, new Set(allTasks.value.map((task) => task.id)), fallbackTaskId))
}

function focusPane(pane) {
  if (pane === 'secondary' && !splitEnabled.value) return
  focusedPane.value = pane
  persistLayout()
}

function openSplit() {
  if (isMobile.value || !primaryTaskId.value) return
  splitEnabled.value = true
  secondaryTaskId.value = ''
  focusedPane.value = 'secondary'
  persistLayout()
}

function closePane(pane) {
  if (!splitEnabled.value) return
  if (pane === 'primary' && secondaryTaskId.value) primaryTaskId.value = secondaryTaskId.value
  secondaryTaskId.value = ''
  splitEnabled.value = false
  focusedPane.value = 'primary'
  persistLayout()
}

function removeTaskFromLayout(taskId) {
  if (primaryTaskId.value === taskId) {
    primaryTaskId.value = secondaryTaskId.value
    secondaryTaskId.value = ''
    focusedPane.value = 'primary'
  } else if (secondaryTaskId.value === taskId) {
    secondaryTaskId.value = ''
    focusedPane.value = 'primary'
  }
  splitEnabled.value = false
  persistLayout()
}

async function selectTask(taskId, { navigate = false } = {}) {
  const task = taskForId(taskId)
  if (!task) return
  setProjectExpanded(task.projectId)
  if (navigate) await enterMobileTimeline(taskId)
  if (!isMobile.value) {
    desktopWorkbench.value?.openSession(task)
    clearViewedTaskAttention(task)
    return
  }
  if (isMobile.value) {
    primaryTaskId.value = taskId
    if (secondaryTaskId.value === taskId) secondaryTaskId.value = ''
    focusedPane.value = 'primary'
  } else if (primaryTaskId.value === taskId) {
    focusedPane.value = 'primary'
  } else if (splitEnabled.value && secondaryTaskId.value === taskId) {
    focusedPane.value = 'secondary'
  } else if (splitEnabled.value && focusedPane.value === 'secondary') {
    secondaryTaskId.value = taskId
  } else {
    primaryTaskId.value = taskId
  }
  persistLayout()
  clearViewedTaskAttention(task)
}

async function selectProject(projectId, { navigate = false } = {}) {
  setProjectExpanded(projectId)
  if (!(projectId in tasksByProject.value)) {
    const result = await v2Api.listProjectTasks(projectId)
    setProjectTasks(projectId, result.tasks.map((task) => taskView(task, projectId)).filter(Boolean))
  }
  const task = tasksForProject(projectId)[0]
  if (task) await selectTask(task.id, { navigate })
}

function setProjectExpanded(projectId, expanded = true) {
  const next = new Set(expandedProjectIds.value)
  if (expanded) next.add(projectId)
  else next.delete(projectId)
  expandedProjectIds.value = next
  writeCollapsedProjectIds(projects.value.map((project) => project.id).filter((id) => !next.has(id)))
}

function restoreProjectExpansion() {
  const ids = new Set(projects.value.map((project) => project.id))
  const collapsed = readCollapsedProjectIds().filter((id) => ids.has(id))
  const collapsedSet = new Set(collapsed)
  expandedProjectIds.value = new Set([...ids].filter((id) => !collapsedSet.has(id)))
  writeCollapsedProjectIds(collapsed)
}

function toggleProject(projectId) { setProjectExpanded(projectId, !expandedProjectIds.value.has(projectId)) }
function providerLabel(providerId) { return providers.value.find((provider) => provider.id === providerId)?.label || providerId }

function projectMenuItems(project) {
  return [{ id: 'new', label: '新建会话', icon: PhPlus }, { id: 'pin', label: project.pinnedAt ? '取消置顶' : '置顶', icon: project.pinnedAt ? PhPushPinSlash : PhPushPin }, { separator: true }, { id: 'archive', label: '归档工作区', icon: PhArchive }]
}

function taskMenuItems(task) {
  return [{ id: 'rename', label: '重命名', icon: PhPencilSimple }, { id: 'pin', label: task.pinnedAt ? '取消置顶' : '置顶', icon: task.pinnedAt ? PhPushPinSlash : PhPushPin }, { separator: true }, { id: 'archive', label: '归档会话', icon: PhArchive }]
}

function focusDesktopTask(taskId, projectId, visibleTaskIds) {
  if (isMobile.value) return
  desktopProjectId.value = projectId
  visibleDesktopTaskIds.value = visibleTaskIds
  // 设置、空分栏没有会话，保留最近查看的会话供窄屏恢复。
  if (taskId) primaryTaskId.value = taskId
  secondaryTaskId.value = ''
  focusedPane.value = 'primary'
  if (taskId) {
    writeActiveTaskId(taskId)
    if (hasMobileTimelineHistoryState(window.history.state)) {
      window.history.replaceState(createMobileTimelineHistoryState(window.history.state, taskId), '')
    }
  }
  visibleTaskIds.forEach(id => clearViewedTaskAttention(taskForId(id)))
}

function agentStatusClass(task) {
  if (task.attentionReason === 'permission') return 'agent-dot-waiting'
  if (viewedTaskIds.value.includes(task.id) || !task.requiresAttention) return ''
  return task.attentionReason === 'error' ? 'agent-dot-failed' : (task.attentionReason === 'finished' ? 'agent-dot-finished' : '')
}

function clearViewedTaskAttention(task) {
  if (task?.attentionReason === 'permission') return
  if (!task || !viewedTaskIds.value.includes(task.id) || !task.requiresAttention || attentionClearPending.has(task.id)) return
  attentionClearPending.add(task.id)
  v2Api.clearTaskAttention(task.id).then(({ agent }) => upsertTaskAgent(agent)).catch((cause) => { error.value = cause.message }).finally(() => attentionClearPending.delete(task.id))
}

async function loadInitial() {
  loading.value = true
  try {
    void v2Api.listProviders().then(result => { providers.value = result.providers }).catch(cause => { error.value = cause.message })
    const result = await v2Api.getWorkbench()
    projects.value = result.projects.map(({ tasks, ...project }) => project)
    tasksByProject.value = Object.fromEntries(result.projects.map(({ id, tasks }) => [id, tasks.map(task => taskView(task, id)).filter(Boolean)]))
    restoreProjectExpansion()
    const stored = readSplitTimelineState()
    const historyTaskId = isMobile.value ? getMobileTimelineTaskId(window.history.state) : ''
    const fallback = historyTaskId || readActiveTaskId() || allTasks.value[0]?.id || ''
    applyLayout(resolveSplitTimelineState(stored, new Set(allTasks.value.map((task) => task.id)), fallback))
    if (isMobile.value && historyTaskId && taskForId(historyTaskId)) primaryTaskId.value = historyTaskId
    initialDataReady.value = true
  } catch (cause) {
    error.value = cause.message
  } finally {
    loading.value = false
  }
}

async function refreshProjects() {
  const result = await v2Api.getWorkbench()
  projects.value = result.projects.map(({ tasks, ...project }) => project)
  tasksByProject.value = Object.fromEntries(result.projects.map(({ id, tasks }) => [id, tasks.map(task => taskView(task, id)).filter(Boolean)]))
  restoreProjectExpansion()
  reconcileLayout(allTasks.value[0]?.id || '')
}

function openGlobalEvents() {
  globalEventSource?.close()
  globalEventSource = createEventSource(globalEventsUrl())
  globalEventSource.addEventListener('task', (event) => {
    const task = upsertTaskAgent(JSON.parse(event.data).agent)
    clearViewedTaskAttention(task)
  })
  globalEventSource.addEventListener('task-services', (event) => {
    const { taskId, runningCount } = JSON.parse(event.data)
    updateTaskServiceCount(taskId, runningCount)
  })
}

function closeGlobalEvents() { globalEventSource?.close(); globalEventSource = null }
function formatImportActivity(value) {
  const timestamp = Date.parse(String(value || ''))
  return Number.isFinite(timestamp) ? `最近更新 ${new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(timestamp)}` : '更新时间未知'
}

function openManagedDialog(dialogId) {
  if (dialogId === 'settings' && !isMobile.value) { desktopWorkbench.value?.openSettings(); return }
  dialog.value = dialogId
  if (!isMobile.value) return
  if (getMobileDialogHistoryState(window.history.state) === dialogId) { dialogUsesHistory = true; return }
  dialogUsesHistory = true
  return router.push({
    query: { ...router.currentRoute.value.query, dialog: dialogId },
    state: createMobileDialogHistoryState(hasMobileTimelineHistoryState(window.history.state)
      ? createMobileTimelineHistoryState({}, getMobileTimelineTaskId(window.history.state)) : {}, dialogId),
  })
}

function restoreDialogFromHistory(dialogId) { dialogUsesHistory = true; dialog.value = dialogId; if (dialogId === 'import') loadImportSessions() }
function finishDialogClose() {
  cancelDirectorySearch(); cancelImportSearch(); directorySuggestionsOpen.value = false; dialog.value = ''; dialogUsesHistory = false
  resolveDialogHistoryClose?.(); dialogHistoryClosePromise = null; resolveDialogHistoryClose = null
}
function closeDialog() {
  if (dialogUsesHistory && getMobileDialogHistoryState(window.history.state) === dialog.value) {
    if (!dialogHistoryClosePromise) { dialogHistoryClosePromise = new Promise((resolve) => { resolveDialogHistoryClose = resolve }); window.history.back() }
    return dialogHistoryClosePromise
  }
  finishDialogClose(); return Promise.resolve()
}

async function openConversationDialog(project = null) {
  projectPath.value = project?.repositoryRoot || ''; taskTitle.value = ''; executionKind.value = 'local'; taskBaseRef.value = 'HEAD'; taskSlug.value = ''; taskBranchName.value = ''; conversationError.value = ''
  taskProvider.value = providers.value.some((provider) => provider.id === 'codex') ? 'codex' : providers.value[0]?.id || ''
  directorySuggestions.value = []; directorySearchError.value = ''; directorySuggestionsOpen.value = false; selectedDirectoryIndex.value = -1
  await openManagedDialog('conversation'); await nextTick(); projectPathInput.value?.focus()
}

async function openImportDialog() { openManagedDialog('import'); importProviderFilter.value = ''; importQuery.value = ''; importError.value = ''; await loadImportSessions() }
function cancelImportSearch() { if (importSearchTimer) clearTimeout(importSearchTimer); importSearchTimer = null; importSearchController?.abort(); importSearchController = null }
async function loadImportSessions() {
  if (importSessionList.value) importSessionList.value.scrollTop = 0
  importLoading.value = true; importError.value = ''; importSearchController?.abort()
  const controller = new AbortController(); importSearchController = controller
  try {
    const result = await v2Api.listImportableSessions({ providerId: importProviderFilter.value, query: importQuery.value, limit: 200, signal: controller.signal })
    if (dialog.value === 'import' && importSearchController === controller) {
      importSessions.value = result.sessions || []
      importError.value = (result.errors || []).map((item) => `${item.providerLabel || item.providerId}：${item.message}`).join('；')
      await nextTick()
      if (importSearchController === controller && importSessionList.value) importSessionList.value.scrollTop = 0
    }
  } catch (cause) { if (cause.name !== 'AbortError' && importSearchController === controller) { importSessions.value = []; importError.value = cause.message } }
  finally { if (importSearchController === controller) { importSearchController = null; importLoading.value = false } }
}
function scheduleImportSearch() { if (importSearchTimer) clearTimeout(importSearchTimer); importSearchTimer = setTimeout(() => { importSearchTimer = null; loadImportSessions() }, 220) }
function clearImportQuery() { importQuery.value = ''; scheduleImportSearch() }
async function selectImportProvider(providerId) { if (importProviderFilter.value === providerId) return; importProviderFilter.value = providerId; await loadImportSessions() }

async function importSession(session) {
  if (importingId.value) return
  importingId.value = session.providerHandleId; importError.value = ''
  try {
    const result = await v2Api.importSession({ providerId: session.providerId, providerHandleId: session.providerHandleId, cwd: session.cwd || activeProject.value?.repositoryRoot || '', title: session.title })
    const project = result.project
    if (project && !projects.value.some((item) => item.id === project.id)) projects.value.push(project)
    const task = taskView({ ...result.task, environment: result.environment, agent: result.agent }, project.id)
    setProjectTasks(project.id, [task, ...tasksForProject(project.id).filter((item) => item.id !== task.id)])
    await closeDialog(); setProjectExpanded(project.id); await selectTask(task.id, { navigate: true })
  } catch (cause) { importError.value = cause.message } finally { importingId.value = '' }
}

function cancelDirectorySearch() { if (directorySearchTimer) clearTimeout(directorySearchTimer); directorySearchTimer = null; directorySearchController?.abort(); directorySearchController = null; directorySearchLoading.value = false }
async function searchDirectorySuggestions(query = projectPath.value) {
  directorySearchController?.abort(); const controller = new AbortController(); directorySearchController = controller; directorySearchLoading.value = true; directorySearchError.value = ''; selectedDirectoryIndex.value = -1
  try {
    const result = await v2Api.searchDirectories(query.trim(), { limit: 20, signal: controller.signal })
    if (directorySearchController !== controller) return
    directorySuggestions.value = result.items || []; directorySuggestionsOpen.value = true
  } catch (cause) { if (cause.name !== 'AbortError' && directorySearchController === controller) { directorySuggestions.value = []; directorySuggestionsOpen.value = true; directorySearchError.value = cause.message } }
  finally { if (directorySearchController === controller) { directorySearchController = null; directorySearchLoading.value = false } }
}
function scheduleDirectorySearch() {
  cancelDirectorySearch()
  if (!projectPath.value.trim()) { directorySuggestions.value = []; directorySearchError.value = ''; directorySuggestionsOpen.value = false; selectedDirectoryIndex.value = -1; return }
  directorySuggestionsOpen.value = true; selectedDirectoryIndex.value = -1; directorySearchTimer = setTimeout(() => { directorySearchTimer = null; searchDirectorySuggestions() }, 250)
}
function selectDirectory(directory) { projectPath.value = directory.path; selectedDirectoryIndex.value = -1; directorySuggestionsOpen.value = false; projectPathInput.value?.focus() }
async function browseDirectory() {
  cancelDirectorySearch(); directorySuggestionsOpen.value = false; directorySearchError.value = ''; conversationError.value = ''; directoryPicking.value = true
  try { const result = await v2Api.pickDirectory(projectPath.value); if (!result.canceled && result.path) projectPath.value = result.path }
  catch (cause) { directorySearchError.value = cause.message }
  finally { directoryPicking.value = false; projectPathInput.value?.focus() }
}
async function revealSelectedDirectory() { await nextTick(); document.getElementById(`directory-suggestion-${selectedDirectoryIndex.value}`)?.scrollIntoView({ block: 'nearest' }) }
function handleDirectoryKeydown(event) {
  if (event.key === 'Escape') { if (directorySuggestionsOpen.value) { event.preventDefault(); directorySuggestionsOpen.value = false }; return }
  if (!['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) return
  if (!directorySuggestionsOpen.value) { if (event.key === 'Enter') return; directorySuggestionsOpen.value = true }
  if (!directorySuggestions.value.length) return
  if (event.key === 'ArrowDown') { event.preventDefault(); selectedDirectoryIndex.value = (selectedDirectoryIndex.value + 1) % directorySuggestions.value.length; revealSelectedDirectory() }
  else if (event.key === 'ArrowUp') { event.preventDefault(); selectedDirectoryIndex.value = selectedDirectoryIndex.value <= 0 ? directorySuggestions.value.length - 1 : selectedDirectoryIndex.value - 1; revealSelectedDirectory() }
  else if (selectedDirectoryIndex.value >= 0) { event.preventDefault(); selectDirectory(directorySuggestions.value[selectedDirectoryIndex.value]) }
}

async function createConversation() {
  if (creating.value) return
  cancelDirectorySearch(); directorySuggestionsOpen.value = false; selectedDirectoryIndex.value = -1; creating.value = true; conversationError.value = ''
  try {
    const project = (await v2Api.createProject({ repositoryRoot: projectPath.value })).project
    const slug = taskSlug.value || taskTitle.value.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'task'
    const result = await v2Api.createTask(project.id, { title: taskTitle.value, providerId: taskProvider.value, executionKind: executionKind.value, baseRef: taskBaseRef.value, branchName: taskBranchName.value || `codex/${slug}`, slug })
    const task = taskView({ ...result.task, environment: result.environment, agent: result.agent }, project.id)
    if (!projects.value.some((item) => item.id === project.id)) projects.value.push(project)
    setProjectTasks(project.id, [task, ...tasksForProject(project.id).filter((item) => item.id !== task.id)])
    projectPath.value = ''; await closeDialog(); setProjectExpanded(project.id); await selectTask(task.id, { navigate: true })
  } catch (cause) { conversationError.value = cause.message } finally { creating.value = false }
}

function requestConfirmation(options = {}) { return new Promise((resolve) => { confirmation.value = { open: true, resolve, ...options } }) }
function cancelConfirmation() { const resolve = confirmation.value.resolve; confirmation.value = { open: false, title: '', description: '', confirmText: '', danger: false, resolve: null }; resolve?.(false) }
function acceptConfirmation() { const resolve = confirmation.value.resolve; confirmation.value = { open: false, title: '', description: '', confirmText: '', danger: false, resolve: null }; resolve?.(true) }

async function handleProjectMenu(action, project) {
  if (action === 'new') return openConversationDialog(project)
  if (action === 'archive') return archiveProject(project)
  if (action === 'pin') { try { await v2Api.setProjectPinned(project.id, !project.pinnedAt); await refreshProjects() } catch (cause) { error.value = cause.message } }
}
function beginTaskRename(task) { renamingTaskId.value = task.id; taskRenameDraft.value = task.title; nextTick(() => taskRenameInput?.select()) }
function cancelTaskRename() { renamingTaskId.value = ''; taskRenameDraft.value = ''; taskRenameInput = null }
async function saveTaskRename(task) {
  if (renamingTaskId.value !== task.id || taskRenameSaving.value) return
  const title = taskRenameDraft.value.trim()
  if (!title) { error.value = '会话名称不能为空。'; nextTick(() => taskRenameInput?.focus()); return }
  if (title === task.title) return cancelTaskRename()
  taskRenameSaving.value = true
  try { const result = await v2Api.updateTask(task.id, { title }); const updated = taskView(result.task, task.projectId); setProjectTasks(task.projectId, tasksForProject(task.projectId).map((item) => item.id === task.id ? updated : item)); cancelTaskRename() }
  catch (cause) { error.value = cause.message; nextTick(() => taskRenameInput?.focus()) }
  finally { taskRenameSaving.value = false }
}
async function handleTaskMenu(action, task) {
  if (action === 'rename') return beginTaskRename(task)
  if (action === 'archive') return archiveTask(task)
  if (action === 'pin') { try { await v2Api.setTaskPinned(task.id, !task.pinnedAt); await refreshProjects() } catch (cause) { error.value = cause.message } }
}
async function archiveTask(task) {
  if (!await requestConfirmation({ title: `归档会话“${task.title}”？`, description: '会话将从左栏隐藏，Timeline 和 Worktree 会继续保留。', confirmText: '归档', danger: false })) return
  try { await v2Api.archiveTask(task.id); setProjectTasks(task.projectId, tasksForProject(task.projectId).filter((item) => item.id !== task.id)); removeTaskFromLayout(task.id); reconcileLayout(allTasks.value[0]?.id || '') }
  catch (cause) { error.value = cause.message }
}
async function archiveProject(project) {
  if (!await requestConfirmation({ title: `归档工作区“${project.displayName}”？`, description: '工作区及其活动会话将从左栏隐藏，可在设置的归档页恢复。', confirmText: '归档', danger: false })) return
  try {
    const removedIds = new Set(tasksForProject(project.id).map((task) => task.id)); await v2Api.archiveProject(project.id)
    projects.value = projects.value.filter((item) => item.id !== project.id); const next = { ...tasksByProject.value }; delete next[project.id]; tasksByProject.value = next
    if (removedIds.has(primaryTaskId.value) || removedIds.has(secondaryTaskId.value)) splitEnabled.value = false
    if (removedIds.has(primaryTaskId.value)) primaryTaskId.value = removedIds.has(secondaryTaskId.value) ? '' : secondaryTaskId.value
    if (removedIds.has(secondaryTaskId.value)) secondaryTaskId.value = ''
    reconcileLayout(allTasks.value[0]?.id || '')
  } catch (cause) { error.value = cause.message }
}

async function enterMobileTimeline(taskId) {
  if (!isMobile.value) return
  mobileTransitions.value = true
  const location = {
    query: { ...router.currentRoute.value.query, task: taskId },
    state: createMobileTimelineHistoryState({}, taskId),
  }
  if (hasMobileTimelineHistoryState(window.history.state)) await router.replace(location)
  else await router.push(location)
  mobileView.value = 'timeline'
}
function showMobileSidebar() {
  mobileTransitions.value = true
  if (isMobile.value && hasMobileTimelineHistoryState(window.history.state)) {
    appBackPending = true
    window.history.back()
  } else mobileView.value = 'sidebar'
}
function handleMobileHistoryPop(event) {
  videoPreview.value = null
  const historyDialog = getMobileDialogHistoryState(event.state)
  if (dialogUsesHistory && historyDialog !== dialog.value) finishDialogClose()
  else if (!dialogUsesHistory && isMobile.value && historyDialog) restoreDialogFromHistory(historyDialog)
  if (!isMobile.value) return
  const historyTaskId = getMobileTimelineTaskId(event.state)
  if (taskForId(historyTaskId)) primaryTaskId.value = historyTaskId
  mobileView.value = hasMobileTimelineHistoryState(event.state) && primaryTaskId.value ? 'timeline' : 'sidebar'
}
function updateMobileState(event) {
  // 先在仍隐藏的桌面布局中定位会话，再让它恢复焦点通知，避免旧标签覆盖手机会话。
  if (isMobile.value && !event.matches && mobileView.value === 'timeline' && initialDataReady.value) {
    desktopWorkbench.value?.openSession(primaryTask.value)
  }
  isMobile.value = event.matches
  mobileView.value = event.matches ? (hasMobileTimelineHistoryState(window.history.state) ? 'timeline' : 'sidebar') : 'timeline'
  if (event.matches && dialog.value && !dialogUsesHistory) openManagedDialog(dialog.value)
}

// 路由完成后恢复页面，避免 popstate 与 Router 的异步导航同时修改视图。
watch(() => router.currentRoute.value.fullPath, () => handleMobileHistoryPop({ state: window.history.state }))

onMounted(async () => {
  window.addEventListener('popstate', handleVisualizationHistoryPop)
  removeHistoryListener = router.options.history.listen(() => {
    // 浏览器原生返回已有交互动画，仅页面内返回使用应用转场。
    mobileTransitions.value = appBackPending
    appBackPending = false
  })
  warmVideoWorker()
  listDateTimer = setInterval(() => { listDate.value = new Date() }, 60_000)
  mobileMediaQuery = window.matchMedia('(max-width: 720px)'); updateMobileState(mobileMediaQuery); mobileMediaQuery.addEventListener('change', updateMobileState)
  await loadInitial()
  const historyDialog = getMobileDialogHistoryState(window.history.state)
  if (isMobile.value && historyDialog) restoreDialogFromHistory(historyDialog)
  openGlobalEvents()
})
onBeforeUnmount(() => {
  window.removeEventListener('popstate', handleVisualizationHistoryPop)
  removeHistoryListener?.()
  clearInterval(listDateTimer)
  mobileMediaQuery?.removeEventListener('change', updateMobileState); closeGlobalEvents(); cancelDirectorySearch(); cancelImportSearch()
})
</script>

<template>
  <div ref="shellElement" class="v2-shell relative grid h-full min-h-0 overflow-hidden" :class="{ 'is-resizing-sidebar': sidebarDragging, 'mobile-native-navigation': !mobileTransitions }" :style="{ '--sidebar-width': `${sidebarWidth}px` }">
    <div v-if="loading" class="v2-loading-skeleton absolute inset-0 z-30 grid grid-cols-[240px_minmax(0,1fr)]" role="status" aria-label="正在加载工作区">
      <div class="border-r p-3"><div class="skeleton-line h-7 w-24" /><div class="skeleton-line mt-5 h-9 w-full" /><div class="skeleton-line mt-3 h-8 w-4/5" /><div class="skeleton-line mt-2 h-8 w-3/5" /></div>
      <div class="p-4"><div class="skeleton-line h-8 w-40" /><div class="mx-auto mt-16 max-w-3xl space-y-3"><div class="skeleton-line h-12 w-3/4" /><div class="skeleton-line h-20 w-5/6" /><div class="skeleton-line h-12 w-2/3" /></div></div>
    </div>

    <aside class="workspace-sidebar panel flex min-h-0 flex-col overflow-hidden" :class="mobileView === 'sidebar' ? 'mobile-panel-active' : 'mobile-panel-hidden'" :inert="isMobile && mobileView !== 'sidebar'" :aria-hidden="isMobile ? mobileView !== 'sidebar' : undefined">
      <header class="flex h-14 shrink-0 items-center border-b px-3">
        <div class="flex min-w-0 items-center gap-2"><svg viewBox="0 0 64 64" aria-hidden="true" class="h-7 w-7 shrink-0"><rect width="64" height="64" rx="15" fill="var(--theme-textPrimary)" /><path fill="var(--theme-appPanel)" fill-rule="evenodd" d="M22 48V16H34C42 16 47 21 47 28S42 40 34 40H28V48H22ZM28 22V34H34C38 34 41 32 41 28S38 22 34 22H28Z" /></svg><span class="text-sm font-semibold">PromptX</span><span class="theme-muted-text text-[10px]">V2</span></div>
      </header>
      <div class="shrink-0 px-2 pb-2 pt-2">
        <PxButton variant="primary" size="sm" class="sidebar-primary-action h-9 w-full justify-start px-2 text-left text-xs" @click="openConversationDialog()"><PhPlus class="h-4 w-4 shrink-0" /><span>新会话</span></PxButton>
        <PxButton variant="ghost" size="sm" class="sidebar-secondary-action mt-1 h-8 w-full justify-start px-2 text-left text-xs" @click="openImportDialog"><PhFolderOpen class="h-3.5 w-3.5 shrink-0" /><span>导入会话</span></PxButton>
      </div>
      <div class="shrink-0 px-2 pb-2">
        <div class="session-list-switch flex w-max items-center py-1" role="group" aria-label="会话列表视图">
          <button v-for="view in [{ id: 'workspace', label: '工作区' }, { id: 'recent', label: '最近' }]" :key="view.id" type="button" class="session-view-button rounded-sm px-3 py-1.5 text-xs" :class="{ 'is-active': sessionListView === view.id }" :aria-pressed="sessionListView === view.id" :disabled="Boolean(renamingTaskId)" @click="switchSessionListView(view.id)">{{ view.label }}</button>
        </div>
      </div>
      <div data-session-scroll class="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        <template v-if="sessionListView === 'workspace'">
        <div v-for="project in projects" :key="project.id" class="workspace-group mb-2">
          <div class="workspace-heading group flex h-9 min-w-0 cursor-pointer items-center rounded-sm" :class="project.id === activeProjectId ? 'workspace-active' : ''" @click="toggleProject(project.id)">
            <PxIconButton class="workspace-toggle h-7 w-7 shrink-0" :label="expandedProjectIds.has(project.id) ? '收起工作区' : '展开工作区'" :aria-expanded="expandedProjectIds.has(project.id)" @click.stop="toggleProject(project.id)"><PhFolderOpen v-if="expandedProjectIds.has(project.id)" class="h-4 w-4" /><PhFolder v-else class="h-4 w-4" /></PxIconButton>
            <button type="button" class="flex min-w-0 flex-1 items-center gap-2 py-1 text-left" :title="project.repositoryRoot" @click.stop="toggleProject(project.id)"><span class="min-w-0 flex-1 truncate text-xs font-medium">{{ project.displayName }}</span><PhPushPin v-if="project.pinnedAt" class="theme-muted-text h-3 w-3 shrink-0" aria-label="已置顶" /></button>
            <PxActionMenu class="workspace-action" :label="`${project.displayName} 的更多操作`" :items="projectMenuItems(project)" @select="handleProjectMenu($event, project)" />
          </div>
          <Transition name="workspace-agents">
            <div v-if="expandedProjectIds.has(project.id)" class="workspace-agents-wrapper">
              <div class="agent-list">
                <div v-for="task in tasksForProject(project.id)" :key="task.id" class="agent-row group flex h-8 min-w-0 items-center overflow-hidden rounded-sm pl-6" :class="task.id === focusedTaskId ? 'row-active' : ''">
                  <input v-if="renamingTaskId === task.id" :ref="(element) => { if (element) taskRenameInput = element }" v-model="taskRenameDraft" class="task-rename-input mx-1 h-8 min-w-0 max-w-full flex-[1_1_0%] rounded-sm border px-2 text-xs outline-none" maxlength="120" :disabled="taskRenameSaving" :aria-label="`重命名 ${task.title}`" @click.stop @blur="saveTaskRename(task)" @keydown.enter.prevent="$event.currentTarget.blur()" @keydown.esc.prevent="cancelTaskRename" />
                  <button v-else v-touch-tap="() => selectTask(task.id, { navigate: true })" type="button" :aria-label="task.title" class="task-navigation flex h-8 min-w-0 flex-1 cursor-pointer items-center gap-2 px-2 text-left" :aria-current="task.id === focusedTaskId ? 'page' : undefined" :title="`${task.title} · ${providerLabel(task.providerId)}`" @click="selectTask(task.id, { navigate: true })">
                    <AgentProviderIcon :provider-id="task.providerId" :label="providerLabel(task.providerId)" />
                    <SessionTitleMarquee class="min-w-0 flex-1 text-sm" :title="task.title" :active="task.id === focusedTaskId" />
                    <span v-if="agentStatusClass(task)" class="agent-dot h-1.5 w-1.5 shrink-0 rounded-full" :class="agentStatusClass(task)" />
                    <PhPushPin v-if="task.pinnedAt" class="theme-muted-text h-3 w-3 shrink-0" aria-label="已置顶" />
                    <span v-if="sessionActivity(task).waiting" class="shrink-0 text-[10px] text-[var(--theme-warningText)]">待回答</span>
                    <PhCircleNotch v-else-if="sessionActivity(task).running" class="theme-muted-text h-3 w-3 shrink-0 animate-spin" />
                    <span v-if="task.runningServiceCount" class="service-running-marker ml-auto flex w-9 shrink-0 items-center gap-0.5 text-[10px]" :title="`${task.runningServiceCount} 个服务运行中`" :aria-label="`${task.runningServiceCount} 个服务运行中`"><PhTerminalWindow class="h-4 w-4 shrink-0" aria-hidden="true" /><span>{{ task.runningServiceCount }}</span></span>
                  </button>
                  <PxActionMenu class="agent-action" :label="`${task.title} 的更多操作`" :items="taskMenuItems(task)" @select="handleTaskMenu($event, task)" />
                </div>
                <button v-if="!tasksForProject(project.id).length" type="button" class="theme-muted-text flex h-8 w-full items-center justify-start gap-2 pl-8 pr-2 text-left text-[10px]" @click="openConversationDialog(project)"><PhPlus class="h-3 w-3" />新会话</button>
              </div>
            </div>
          </Transition>
        </div>
        <div v-if="!projects.length && !loading" class="theme-muted-text px-3 py-8 text-center text-xs">还没有工作区</div>
        </template>
        <template v-else>
          <section v-for="group in recentSessionGroups" :key="group.key" class="recent-session-group mb-3" :aria-label="group.label">
            <h3 class="theme-muted-text px-2 pb-1 pt-3 text-[11px] font-medium">{{ group.label }}</h3>
            <div v-for="task in group.tasks" :key="task.id" class="agent-row recent-session-row group flex min-w-0 items-center rounded-sm" :class="{ 'row-active': task.id === focusedTaskId }">
              <input v-if="renamingTaskId === task.id" :ref="(element) => { if (element) taskRenameInput = element }" v-model="taskRenameDraft" class="task-rename-input mx-1 h-8 min-w-0 max-w-full flex-[1_1_0%] rounded-sm border px-2 text-xs outline-none" maxlength="120" :disabled="taskRenameSaving" :aria-label="`重命名 ${task.title}`" @click.stop @blur="saveTaskRename(task)" @keydown.enter.prevent="$event.currentTarget.blur()" @keydown.esc.prevent="cancelTaskRename" />
              <button v-else v-touch-tap="() => selectTask(task.id, { navigate: true })" type="button" :aria-label="task.title" class="task-navigation min-w-0 flex-1 cursor-pointer px-2 py-2 text-left" :aria-current="task.id === focusedTaskId ? 'page' : undefined" :title="`${task.title} · ${projectForTask(task)?.displayName || ''} · ${providerLabel(task.providerId)}`" @click="selectTask(task.id, { navigate: true })">
                <div class="flex min-w-0 items-center gap-2">
                  <AgentProviderIcon :provider-id="task.providerId" :label="providerLabel(task.providerId)" />
                  <SessionTitleMarquee class="min-w-0 flex-1 text-sm font-medium" :title="task.title" :active="task.id === focusedTaskId" />
                  <span v-if="agentStatusClass(task)" class="agent-dot h-1.5 w-1.5 shrink-0 rounded-full" :class="agentStatusClass(task)" />
                  <PhPushPin v-if="task.pinnedAt" class="theme-muted-text h-3 w-3 shrink-0" aria-label="已置顶" />
                  <span v-if="sessionActivity(task).waiting" class="shrink-0 text-[10px] text-[var(--theme-warningText)]">待回答</span>
                  <PhCircleNotch v-else-if="sessionActivity(task).running" class="theme-muted-text h-3 w-3 shrink-0 animate-spin" aria-label="运行中" />
                  <span v-if="task.runningServiceCount" class="service-running-marker ml-auto flex w-9 shrink-0 items-center gap-0.5 text-[10px]" :title="`${task.runningServiceCount} 个服务运行中`" :aria-label="`${task.runningServiceCount} 个服务运行中`"><PhTerminalWindow class="h-4 w-4 shrink-0" aria-hidden="true" /><span>{{ task.runningServiceCount }}</span></span>
                </div>
                <div class="theme-muted-text mt-1 flex min-w-0 items-center gap-2 text-[11px]" :title="projectForTask(task)?.repositoryRoot"><PhFolder class="h-[1em] w-[1em] shrink-0" /><span class="truncate">{{ projectForTask(task)?.displayName || '未知工作区' }}</span></div>
              </button>
              <PxActionMenu class="agent-action shrink-0" :label="`${task.title} 的更多操作`" :items="taskMenuItems(task)" @select="handleTaskMenu($event, task)" />
            </div>
          </section>
          <div v-if="!allTasks.length && !loading" class="theme-muted-text px-3 py-8 text-center text-xs">还没有会话</div>
        </template>
      </div>
      <footer class="border-t p-2"><PxButton variant="ghost" size="sm" class="settings-entry h-9 w-full justify-start gap-2 px-2 text-left text-xs" @click="openManagedDialog('settings')"><PhGear class="h-4 w-4 shrink-0" /><span>设置</span></PxButton></footer>
    </aside>

    <div class="workspace-sidebar-divider theme-resize-handle" :class="{ 'is-resizing': sidebarDragging }" role="separator" aria-label="调整工作区侧栏宽度" aria-orientation="vertical" :aria-valuenow="sidebarWidth" :aria-valuemin="sidebarResize.minWidth" :aria-valuemax="sidebarMaxWidth" :aria-valuetext="`${sidebarWidth} 像素`" tabindex="0" title="拖动调整左栏宽度，双击恢复默认" @pointerdown="sidebarResize.start" @pointermove="sidebarResize.resize" @pointerup="sidebarResize.stop" @pointercancel="sidebarResize.stop" @lostpointercapture="sidebarResize.stop" @keydown="sidebarResize.resizeKey" @dblclick="sidebarResize.reset" />

    <main class="timeline-workspace grid min-h-0 min-w-0" :class="mobileView === 'timeline' ? 'mobile-panel-active' : 'mobile-panel-hidden'" :inert="isMobile && mobileView !== 'timeline'" :aria-hidden="isMobile ? mobileView !== 'timeline' : undefined">
      <DesktopWorkbench v-show="!isMobile" ref="desktopWorkbench" :tasks="allTasks" :projects="projects" :ready="initialDataReady" :mobile="isMobile" :fallback-task-id="primaryTaskId" @focus-task="focusDesktopTask" @agent-event="upsertTaskAgent" @changed="refreshProjects" />
      <KeepAlive>
        <TaskTimelinePane v-if="isMobile" :visible="mobileView === 'timeline'" :task="primaryTask" :project="projectForTask(primaryTask)" focused mobile @back="showMobileSidebar" @agent-event="upsertTaskAgent" @changed="refreshProjects" />
      </KeepAlive>
    </main>

    <div v-if="error" class="shell-error error-row absolute left-1/2 top-3 z-50 flex -translate-x-1/2 items-center gap-2 rounded-sm border px-3 py-2 text-xs"><span>{{ error }}</span><PxIconButton class="h-6 w-6" label="关闭错误提示" @click="error = ''"><PhX class="h-3.5 w-3.5" /></PxIconButton></div>
    <V2SettingsDialog :open="dialog === 'settings'" @close="closeDialog" @changed="refreshProjects" />
    <TimelineVideoPreview v-if="videoPreview" :task-id="videoPreview.taskId" :path="videoPreview.path" :label="videoPreview.label" :kind="videoPreview.kind || 'video'" @close="videoPreview = null" />
    <TimelineVisualizationPreview :preview="visualizationPreview" @close="closeVisualizationPreview" />

    <PxDialog :open="dialog === 'conversation'" panel-class="new-conversation-panel max-h-[calc(100dvh-1.5rem)] max-w-none border-0 sm:max-h-[calc(100dvh-3rem)] sm:max-w-md sm:border" header-class="h-14 shrink-0 px-4 sm:px-5" body-class="flex min-h-0 flex-col" @close="closeDialog">
      <template #title><h2 class="text-sm font-semibold">新会话</h2></template>
      <form class="flex min-h-0 flex-col" @submit.prevent="createConversation">
        <div class="min-h-0 overflow-y-auto px-4 pt-4 sm:pt-5">
          <PxField label="任务标题（可选）" for-id="task-title"><input id="task-title" v-model="taskTitle" class="tool-input min-h-11" placeholder="任务标题" :disabled="creating" /></PxField>
          <PxField class="mt-4" label="目录" for-id="workspace-path" :error="directorySearchError">
            <DirectorySearchInput ref="projectPathInput" v-model="projectPath" :loading="directorySearchLoading" :open="directorySuggestionsOpen" :suggestions="directorySuggestions" :error="directorySearchError" :selected-index="selectedDirectoryIndex" :disabled="creating || directoryPicking" :picking="directoryPicking" @update:open="directorySuggestionsOpen = $event" @input="scheduleDirectorySearch" @keydown="handleDirectoryKeydown" @mouseenter="selectedDirectoryIndex = $event" @select="selectDirectory" @browse="browseDirectory" />
          </PxField>
          <PxAlert v-if="conversationError" class="mt-3 shrink-0">{{ conversationError }}</PxAlert>
          <div class="shrink-0">
            <fieldset class="mt-4 min-w-0" :disabled="creating">
              <legend class="theme-muted-text mb-1.5 text-xs">智能体</legend>
              <div class="flex flex-wrap gap-2">
                <label v-for="provider in providerOptions" :key="provider.value" class="conversation-radio relative cursor-pointer">
                  <input v-model="taskProvider" class="peer sr-only" type="radio" name="conversation-provider" :value="provider.value" />
                  <span class="conversation-radio-option flex min-h-11 items-center justify-center gap-2 border px-3 py-2 text-xs">
                    <AgentProviderIcon :provider-id="provider.value" :label="provider.label" aria-hidden="true" />{{ provider.label }}
                  </span>
                </label>
              </div>
            </fieldset>
            <fieldset class="mt-4 min-w-0" :disabled="creating">
              <legend class="theme-muted-text mb-1.5 text-xs">执行位置</legend>
              <div class="flex flex-wrap gap-2">
                <label v-for="option in executionOptions" :key="option.value" class="conversation-radio relative cursor-pointer">
                  <input v-model="executionKind" class="peer sr-only" type="radio" name="execution-kind" :value="option.value" />
                  <span class="conversation-radio-option flex min-h-11 items-center justify-center border px-3 py-2 text-xs">{{ option.label }}</span>
                </label>
              </div>
            </fieldset>
            <div v-if="executionKind === 'worktree'" class="mt-4 grid grid-cols-1 gap-4">
              <PxField label="基线" for-id="task-base-ref"><PxSelect id="task-base-ref" v-model="taskBaseRef" :options="baseRefOptions" :disabled="creating" aria-label="基线" /></PxField>
              <PxField label="Worktree 名称（可选）"><input v-model="taskSlug" class="tool-input min-h-11" placeholder="Worktree 名称" :disabled="creating" /></PxField>
            </div>
          </div>
        </div>
        <div class="conversation-actions flex shrink-0 justify-end gap-2 px-4 pb-4 pt-6">
          <PxButton size="sm" class="min-h-11 sm:min-h-8" :disabled="creating" @click="closeDialog">取消</PxButton>
          <PxButton type="submit" variant="primary" size="sm" class="min-h-11 sm:min-h-8" :loading="creating" :disabled="!projectPath.trim() || !taskProvider">创建会话</PxButton>
        </div>
      </form>
    </PxDialog>

    <PxDialog :open="dialog === 'import'" panel-class="import-dialog-panel h-[100dvh] max-w-none border-0 sm:h-[min(40rem,calc(100dvh-3rem))] sm:max-w-2xl sm:border" header-class="h-14 shrink-0 px-4 sm:px-5" body-class="flex min-h-0 flex-1 flex-col" @close="closeDialog">
      <template #title><h2 class="text-sm font-semibold">导入会话</h2></template>
      <div class="import-dialog-content flex min-h-0 flex-1 flex-col px-4 pb-4">
        <div class="import-layout flex min-h-0 flex-1 gap-3 pt-1">
          <aside class="import-provider-list flex w-28 shrink-0 flex-col gap-1 border-r pr-3">
            <button type="button" class="import-provider-filter flex h-8 shrink-0 items-center justify-start px-2 text-left text-xs" :class="!importProviderFilter ? 'is-active' : ''" :aria-pressed="!importProviderFilter" @click="selectImportProvider('')">全部 Provider</button>
            <button v-for="provider in providers" :key="provider.id" type="button" class="import-provider-filter flex h-8 shrink-0 items-center justify-start gap-2 px-2 text-left text-xs" :class="importProviderFilter === provider.id ? 'is-active' : ''" :aria-pressed="importProviderFilter === provider.id" @click="selectImportProvider(provider.id)"><AgentProviderIcon :provider-id="provider.id" :label="provider.label" aria-hidden="true" />{{ provider.label }}</button>
          </aside>
          <section class="flex min-h-0 min-w-0 flex-1 flex-col">
            <div class="relative shrink-0"><input v-model="importQuery" class="tool-input min-h-11 w-full pr-12 text-xs" placeholder="搜索标题、目录、Session ID 或首条消息" @input="scheduleImportSearch" /><PxIconButton v-if="importQuery" class="import-query-clear theme-muted-text absolute right-1 top-1/2 h-11 w-11 -translate-y-1/2" label="清空搜索" @click="clearImportQuery"><PhX class="h-3.5 w-3.5" /></PxIconButton><PhCircleNotch v-else-if="importLoading" class="theme-muted-text pointer-events-none absolute right-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 animate-spin" /></div>
            <div v-if="importError" class="error-row mt-3 rounded-sm border px-3 py-2 text-xs">{{ importError }}</div>
            <div class="relative mt-2 flex min-h-0 flex-1 flex-col">
              <div v-if="importLoading && !importSessions.length" class="theme-muted-text flex h-full items-center justify-center text-xs"><PhCircleNotch class="mr-2 h-4 w-4 animate-spin" />正在扫描本机 Provider 会话</div>
              <div v-else-if="!importSessions.length" class="theme-muted-text flex h-full items-center justify-center text-xs">{{ importQuery.trim() ? '没有匹配的会话' : '没有可导入的会话' }}</div>
              <div v-else ref="importSessionList" class="min-h-0 flex-1 space-y-1 overflow-y-auto overscroll-contain pr-1">
                <button v-for="session in importSessions" :key="`${session.providerId}:${session.providerHandleId}`" type="button" class="import-session-row flex w-full min-w-0 items-center gap-3 rounded-sm border px-3 py-2 text-left" :disabled="Boolean(importingId)" :aria-busy="importingId === session.providerHandleId" @click="importSession(session)">
                  <span class="import-provider-mark flex h-7 w-7 shrink-0 items-center justify-center rounded-sm"><AgentProviderIcon :provider-id="session.providerId" :label="providerLabel(session.providerId)" class="h-4 w-4" aria-hidden="true" /></span>
                  <span class="min-w-0 flex-1"><span class="import-session-title block truncate text-xs font-medium">{{ session.title }}</span><span class="import-session-meta theme-muted-text mt-0.5 flex min-w-0 items-center gap-2 text-[10px]"><span class="shrink-0">{{ providerLabel(session.providerId) }}</span><span class="opacity-60">·</span><span class="truncate">{{ formatImportActivity(session.lastActivityAt) }}</span></span><span class="theme-muted-text mt-0.5 block truncate font-mono text-[10px]" :title="session.cwd || '未记录工作目录，将使用当前项目目录'">{{ session.cwd || '未记录工作目录，将使用当前项目目录' }}</span><span class="theme-muted-text mt-0.5 block truncate text-[11px]">{{ session.lastPromptPreview || session.firstPromptPreview }}</span></span>
                  <PhCircleNotch v-if="importingId === session.providerHandleId" class="theme-muted-text h-4 w-4 shrink-0 animate-spin" /><span v-else class="theme-muted-text shrink-0 text-[10px]">导入</span>
                </button>
              </div>
            </div>
          </section>
        </div>
      </div>
    </PxDialog>

    <ConfirmDialog :open="confirmation.open" :title="confirmation.title" :description="confirmation.description" :confirm-text="confirmation.confirmText" :danger="confirmation.danger" @cancel="cancelConfirmation" @confirm="acceptConfirmation" />
  </div>
</template>

<style scoped>
.v2-shell { --workspace-gap: 0; grid-template-columns: var(--sidebar-width, 240px) 1px minmax(0, 1fr); border: 0; }
.v2-shell.is-resizing-sidebar { user-select: none; cursor: col-resize; }
.workspace-sidebar-divider { position: relative; cursor: col-resize; width: 7px; margin-left: -3px; z-index: 25; }
.workspace-sidebar-divider::before { content: ''; position: absolute; inset: 0 3px; background: var(--theme-borderDefault); pointer-events: none; }
.workspace-sidebar.panel { border: 0; border-radius: 0; box-shadow: none; }
.timeline-workspace { grid-template-columns: minmax(0, 1fr); }
.timeline-workspace.is-split {
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--workspace-gap);
}
.v2-loading-skeleton { background: var(--theme-appPanel); color: var(--theme-textMuted); }
.v2-loading-skeleton > div, .workspace-sidebar, .workspace-sidebar header, .workspace-sidebar footer { border-color: var(--theme-borderDefault); }
.skeleton-line { border-radius: 2px; background: var(--theme-appPanelInset); opacity: 0.72; animation: skeleton-pulse 1.2s ease-in-out infinite; }
@keyframes skeleton-pulse { 0%, 100% { opacity: 0.48; } 50% { opacity: 0.88; } }
.sidebar-primary-action { justify-content: flex-start; background: var(--theme-primaryBg); color: var(--theme-primaryText); }
.sidebar-primary-action:hover { filter: brightness(0.96); }
.sidebar-secondary-action, .settings-entry { justify-content: flex-start; color: var(--theme-textMuted); }
.sidebar-secondary-action:hover, .settings-entry:hover, .workspace-heading:hover { background: var(--theme-appPanelHover); color: var(--theme-textPrimary); }
.workspace-active { color: var(--theme-textPrimary); font-weight: 600; }
.task-navigation:focus-visible { outline: 2px solid var(--theme-focusRing); outline-offset: -2px; }
.workspace-toggle, .workspace-action, .agent-action { color: var(--theme-textMuted); }
.workspace-action, .agent-action { border: 0; background: transparent; opacity: 0; }
.workspace-heading:focus-within .workspace-action, .agent-row:focus-within .agent-action { opacity: 1; }
.workspace-agents-enter-active, .workspace-agents-leave-active { display: grid; grid-template-rows: 1fr; opacity: 1; transition: grid-template-rows 180ms cubic-bezier(0.22, 1, 0.36, 1), opacity 140ms ease; }
.workspace-agents-enter-from, .workspace-agents-leave-to { grid-template-rows: 0fr; opacity: 0; }
.workspace-agents-wrapper { min-height: 0; }
.workspace-agents-wrapper > .agent-list { min-height: 0; overflow: hidden; }
.task-rename-input { width: 0; border-color: var(--theme-inputBorder); background: var(--theme-inputBg); color: var(--theme-textPrimary); }
.task-rename-input:focus { border-color: var(--theme-borderStrong); box-shadow: 0 0 0 1px var(--theme-focusRing); }
.agent-dot-finished { background: var(--theme-success); }
.agent-dot-failed { background: var(--theme-danger); }
.agent-dot-waiting { background: var(--theme-warningText); }
.agent-row.row-active { background: var(--theme-appPanelActive); box-shadow: inset 2px 0 0 var(--theme-accent); }
.service-running-marker { color: var(--theme-success); }
@media (hover: hover) and (pointer: fine) {
  .workspace-heading:hover .workspace-action, .agent-row:hover .agent-action { opacity: 1; }
  .agent-row:not(.row-active):hover { background: var(--theme-appPanelHover); color: var(--theme-textPrimary); }
}
.conversation-radio-option { border-radius: var(--theme-controlRadius); border-color: var(--theme-inputBorder); background: var(--theme-inputBg); color: var(--theme-textMuted); }
.conversation-radio:hover .conversation-radio-option { background: var(--theme-appPanelHover); }
.conversation-radio input:checked + .conversation-radio-option { border-radius: var(--theme-controlRadius); border-color: var(--theme-primaryBorder); background: var(--theme-primaryBg); color: var(--theme-primaryText); }
.conversation-radio input:checked + .conversation-radio-option :deep(.agent-provider-icon) { color: var(--theme-primaryText); }
.conversation-radio input:focus-visible + .conversation-radio-option { outline: 2px solid var(--theme-focusRing); outline-offset: 2px; }
.conversation-radio input:disabled + .conversation-radio-option { opacity: 0.5; cursor: not-allowed; }
.conversation-radio-option { transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease; }
.session-list-switch { padding: 2px; border-radius: var(--theme-controlRadius); background: var(--theme-appPanelMuted); }
.session-view-button { min-height: 2rem; border-radius: calc(var(--theme-controlRadius) - 2px); color: var(--theme-textMuted); transition: background-color 140ms ease, color 140ms ease; }
.session-view-button:hover { color: var(--theme-textPrimary); }
.session-view-button.is-active { background: var(--theme-accentSoft); color: var(--theme-accentText); }
.session-view-button:disabled { cursor: not-allowed; opacity: 0.5; }
.session-view-button:focus-visible { outline: 2px solid var(--theme-focusRing); outline-offset: -2px; }
.recent-session-row { min-height: 56px; }
.recent-session-group { --session-secondary-color: color-mix(in srgb, var(--theme-textMuted) 65%, var(--theme-appPanel)); }
.recent-session-group .theme-muted-text,
.recent-session-group .agent-action { color: var(--session-secondary-color); }
.error-row { border-color: var(--theme-danger); background: var(--theme-dangerSoft); color: var(--theme-dangerText); }
.import-session-row { border-color: var(--theme-borderDefault); }
.import-session-row:hover { background: var(--theme-appPanelHover); }
.import-session-row:focus-visible { outline: 2px solid var(--theme-focusRing); outline-offset: 1px; }
.import-provider-mark { background: var(--theme-appPanelInset); color: var(--theme-textMuted); }
.import-provider-list { border-color: var(--theme-borderDefault); }
.import-provider-filter { color: var(--theme-textMuted); }
.import-provider-filter:hover { background: var(--theme-appPanelHover); color: var(--theme-textPrimary); }
.import-provider-filter.is-active { background: var(--theme-appPanelActive); color: var(--theme-textPrimary); }
@media (max-width: 720px) {
  .workspace-sidebar-divider { display: none; }
  .v2-loading-skeleton { display: block; }
  .v2-loading-skeleton > div:first-child { display: none; }
  .v2-shell { display: block; border: 0; border-radius: 0; }
  .workspace-sidebar.panel { border-radius: 0; }
  .workspace-sidebar, .timeline-workspace { position: absolute; inset: 0; width: 100%; background: var(--theme-appPanel); transition: transform 220ms cubic-bezier(0.25, 0.1, 0.25, 1), opacity 180ms ease, visibility 0s; }
  .workspace-sidebar { z-index: 1; border-right: 0; }
  .timeline-workspace { z-index: 2; display: flex; flex-direction: column; }
  .timeline-workspace > .task-timeline-pane { flex: 1; min-height: 0; }
  .workspace-sidebar.mobile-panel-hidden { transform: translateX(-18%); opacity: 0.78; }
  .timeline-workspace.mobile-panel-hidden { transform: translateX(100%); }
  .mobile-panel-hidden { visibility: hidden; pointer-events: none; transition-delay: 0s, 0s, 220ms; }
  .mobile-panel-active { transform: translateX(0); opacity: 1; visibility: visible; pointer-events: auto; }
  .mobile-native-navigation .workspace-sidebar, .mobile-native-navigation .timeline-workspace { transition: none; }
  .workspace-action, .agent-action { opacity: 1; }
  .workspace-heading { height: 2.75rem; }
  .workspace-heading > button { min-height: 2.75rem; }
  .workspace-action :deep(.px-icon-button), .agent-action :deep(.px-icon-button) { width: 2.5rem; height: 2.5rem; }
  .agent-row:not(.recent-session-row) { height: 2.75rem; }
  .agent-row:not(.recent-session-row) .task-navigation { height: 2.75rem; }
  .task-navigation { touch-action: manipulation; }
  .import-layout { flex-direction: column; }
  .import-provider-list { width: 100%; flex-direction: row; overflow-x: auto; border-right: 0; padding: 0 0 0.5rem; }
  .import-provider-filter { min-height: 2.75rem; border-radius: var(--theme-controlRadius); }
  .import-dialog-content { padding-bottom: max(1rem, env(safe-area-inset-bottom)); }
  .conversation-actions { padding-bottom: max(1rem, env(safe-area-inset-bottom)); }
}
@media (prefers-reduced-motion: reduce) { .skeleton-line { animation: none; } .workspace-sidebar, .timeline-workspace, .workspace-agents-enter-active, .workspace-agents-leave-active, .session-view-button { transition: none; } }
</style>
