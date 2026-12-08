<script setup>
import { createTaskEventSource } from '../lib/taskEventSource.js'
import { computed, inject, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { PhArrowLeft, PhCaretRight, PhFile, PhFiles, PhFileX, PhFolder, PhFolderOpen, PhGitBranch, PhEye, PhEyeSlash, PhImage as ImageIcon, PhLink, PhCircleNotch, PhArrowsClockwise, PhVideoCamera, PhMusicNotes, PhPlay, PhX } from '@phosphor-icons/vue'
import { v2Api } from '../lib/v2Api.js'
import { request } from '../lib/request.js'
import { isRemoteTransport } from '../lib/transport.js'
import PxIconButton from './PxIconButton.vue'
import InspectorSplitPane from './InspectorSplitPane.vue'
import TimelineMarkdownBlock from './TimelineMarkdownBlock.vue'
import PdfDocumentPreview from './PdfDocumentPreview.vue'
import { workspaceMediaKind } from '../lib/timelineWorkspaceLinks.js'
import { inferPreviewLanguageFromPath, renderSourceCodePreview } from '../lib/sourceCodePreview.js'

const props = defineProps({
  taskId: { type: String, required: true },
  tabbed: { type: Boolean, default: false },
  targetPath: { type: String, default: '' },
  targetLine: { type: Number, default: null },
  targetTurnId: { type: String, default: '' },
  visible: { type: Boolean, default: true },
  workspaceCwd: { type: String, default: '' },
  isDark: { type: Boolean, default: false },
  mode: { type: String, default: 'files', validator: (value) => ['files', 'diff', 'turn-diff'].includes(value) },
})
const emit = defineEmits(['close', 'selection-change'])
const openVideoPreview = inject('openVideoPreview', null)
function playVideo(filePath) {
  openVideoPreview?.({ taskId: props.taskId, path: filePath, label: filePath.split('/').at(-1), kind: workspaceMediaKind(filePath) || 'video' })
}
const directoryCache = ref({})
const expandedPaths = ref(new Set())
const directoryLoading = ref(new Set())
const selectedPath = ref('')
const mobileDetailActive = ref(false)
const filePreview = ref(null)
const filePreviewHtml = ref('')
const filePreviewObjectUrl = ref('')
const previewPane = ref(null)
const fileLoading = ref(false)
const revealingFile = ref(false)
async function revealFile(filePath) {
  if (!filePath || revealingFile.value) return
  revealingFile.value = true
  try {
    await request(`/api/v2/tasks/${encodeURIComponent(props.taskId)}/file/reveal`, { method: 'POST', body: JSON.stringify({ path: filePath }) })
  } catch (cause) { error.value = cause.message }
  finally { revealingFile.value = false }
}
const requestedLine = ref(null)
const gitStatus = ref(null)
const gitLoading = ref(false)
const selectedDiffPath = ref('')
const selectedTurnId = ref('')
const displayedDiffPath = ref('')
const diff = ref(null)
const diffLoading = ref(false)
const error = ref('')
const showHiddenFiles = ref(false)
let workspaceVersion = 0
let gitLoadPromise = null
let diffRequestVersion = 0
let pathRequestVersion = 0

function clearFilePreviewObjectUrl() {
  if (filePreviewObjectUrl.value) URL.revokeObjectURL(filePreviewObjectUrl.value)
  filePreviewObjectUrl.value = ''
}

const visibleFiles = computed(() => {
  const result = []
  function append(directoryPath, depth) {
    for (const entry of directoryCache.value[directoryPath] || []) {
      if (!showHiddenFiles.value && entry.name.startsWith('.')) continue
      result.push({ ...entry, depth })
      if (entry.type === 'directory' && expandedPaths.value.has(entry.path)) append(entry.path, depth + 1)
    }
  }
  append('', 0)
  return result
})

const diffVideo = computed(() => workspaceMediaKind(selectedDiffPath.value)
  && gitStatus.value?.files.some(file => file.path === selectedDiffPath.value && file.status !== 'deleted'))

const diffSections = computed(() => [
  ...(diff.value?.staged ? [{ key: 'staged', title: '已暂存', content: diff.value.staged }] : []),
  ...(diff.value?.unstaged ? [{ key: 'unstaged', title: '未暂存', content: diff.value.unstaged }] : []),
])
const drawerTitle = computed(() => selectedTurnId.value || props.targetTurnId
  ? '本次 Diff'
  : props.workspaceCwd || (props.mode === 'files' ? '文件' : 'Diff'))

function diffLineClass(line) {
  if (line.startsWith('+++') || line.startsWith('---')) return 'diff-meta'
  if (line.startsWith('+')) return 'diff-add'
  if (line.startsWith('-')) return 'diff-delete'
  if (line.startsWith('@@')) return 'diff-hunk'
  return ''
}

function formatBytes(bytes) {
  const value = Number(bytes || 0)
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / 1024 / 1024).toFixed(1)} MB`
}

function statusLabel(status) {
  return ({ modified: 'M', added: 'A', deleted: 'D', renamed: 'R', untracked: 'U', conflicted: '!' })[status] || 'M'
}

async function loadDirectory(directoryPath = '', force = false) {
  if (!props.taskId || directoryLoading.value.has(directoryPath)) return
  if (!force && directoryCache.value[directoryPath]) return
  const version = workspaceVersion
  directoryLoading.value = new Set(directoryLoading.value).add(directoryPath)
  try {
    const result = await v2Api.listTaskFiles(props.taskId, directoryPath)
    if (version !== workspaceVersion) return
    directoryCache.value = { ...directoryCache.value, [directoryPath]: result.directory.entries }
  } catch (cause) {
    if (version === workspaceVersion) error.value = cause.message
  } finally {
    const next = new Set(directoryLoading.value)
    next.delete(directoryPath)
    directoryLoading.value = next
  }
}

async function toggleDirectory(entry) {
  const next = new Set(expandedPaths.value)
  if (next.has(entry.path)) next.delete(entry.path)
  else {
    next.add(entry.path)
    await loadDirectory(entry.path)
  }
  expandedPaths.value = next
}

async function renderFilePreview() {
  if (filePreview.value?.kind !== 'text' && !(filePreview.value?.kind === 'markdown' && requestedLine.value)) {
    filePreviewHtml.value = ''
    return
  }
  const currentPath = filePreview.value.path
  const rendered = await renderSourceCodePreview(filePreview.value.content, {
    language: inferPreviewLanguageFromPath(currentPath),
    isDark: props.isDark,
  })
  if (filePreview.value?.path !== currentPath) return
  filePreviewHtml.value = rendered.html
  await nextTick()
  if (requestedLine.value) {
    const pane = previewPane.value
    pane?.querySelectorAll('.is-target-line').forEach((element) => element.classList.remove('is-target-line'))
    const line = pane?.querySelector(`tr[data-preview-line="${requestedLine.value}"]`)
    line?.classList.add('is-target-line')
    if (pane && line) {
      const paneRect = pane.getBoundingClientRect()
      const lineRect = line.getBoundingClientRect()
      const headingHeight = pane.querySelector('.preview-heading')?.getBoundingClientRect().height || 0
      const visibleHeight = Math.max(0, pane.clientHeight - headingHeight)
      pane.scrollTop = Math.max(0, pane.scrollTop + lineRect.top - paneRect.top - headingHeight - (visibleHeight - lineRect.height) / 2)
    }
  }
}

async function selectFile(filePath, line = null) {
  mobileDetailActive.value = true
  selectedPath.value = filePath
  requestedLine.value = line
  emit('selection-change', { path: filePath, line })
  fileLoading.value = true
  error.value = ''
  const version = workspaceVersion
  try {
    const result = await v2Api.readTaskFile(props.taskId, filePath)
    if (version !== workspaceVersion || selectedPath.value !== filePath) return
    const nextFile = { ...result.file }
    // 兼容旧版 Daemon 的 binary/too_large 元数据；实际内容仍由媒体接口校验。
    const mediaKind = workspaceMediaKind(nextFile.path || filePath)
    if (mediaKind) nextFile.kind = mediaKind
    let nextObjectUrl = ''
    if (nextFile.kind === 'text' && nextFile.mimeType === 'image/svg+xml') {
      nextFile.kind = 'image'
      nextFile.imageSrc = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(nextFile.content)
      delete nextFile.content
    } else if (nextFile.kind === 'text' && nextFile.mimeType === 'text/markdown') {
      nextFile.kind = 'markdown'
    } else if (['image', 'pdf'].includes(nextFile.kind)) {
      const objectUrl = await v2Api.taskFileObjectUrl(props.taskId, nextFile.path)
      if (version !== workspaceVersion || selectedPath.value !== filePath) URL.revokeObjectURL(objectUrl)
      else nextObjectUrl = objectUrl
    }
    if (version !== workspaceVersion || selectedPath.value !== filePath) return
    const previousObjectUrl = filePreviewObjectUrl.value
    filePreview.value = nextFile
    if (previousObjectUrl) URL.revokeObjectURL(previousObjectUrl)
    filePreviewObjectUrl.value = nextObjectUrl
    await renderFilePreview()
  } catch (cause) {
    if (version === workspaceVersion) error.value = cause.message
  } finally {
    if (version === workspaceVersion && selectedPath.value === filePath) fileLoading.value = false
  }
}

async function selectTreeEntry(entry) {
  if (entry.type === 'directory') await toggleDirectory(entry)
  else await selectFile(entry.path)
}

async function loadGitStatus(options = {}) {
  if (!props.taskId) return
  const turnId = selectedTurnId.value || props.targetTurnId
  if (turnId) {
    const version = workspaceVersion
    try {
      const result = await v2Api.getTaskTurnFileChanges(props.taskId, turnId)
      if (version !== workspaceVersion) return
      gitStatus.value = {
        available: true,
        branch: '本次回复',
        files: result.files.map(file => ({ ...file, status: 'modified', staged: false })),
      }
    } catch (cause) {
      if (version === workspaceVersion && !options.quiet) error.value = cause.message
    }
    return
  }
  if (gitLoadPromise) return gitLoadPromise
  gitLoading.value = true
  if (!options.quiet) error.value = ''
  const version = workspaceVersion
  const request = (async () => {
    try {
      const result = await v2Api.getTaskGitStatus(props.taskId)
      if (version !== workspaceVersion) return
      gitStatus.value = result.git
      if (selectedDiffPath.value && !result.git.files.some((file) => file.path === selectedDiffPath.value)) {
        mobileDetailActive.value = false
        selectedDiffPath.value = ''
        displayedDiffPath.value = ''
        diff.value = null
      }
    } catch (cause) {
      if (version === workspaceVersion && !options.quiet) error.value = cause.message
    } finally {
      if (version === workspaceVersion) gitLoading.value = false
    }
  })()
  gitLoadPromise = request
  try {
    return await request
  } finally {
    if (gitLoadPromise === request) gitLoadPromise = null
  }
}

async function selectDiff(filePath, requestedTurnId = '') {
  mobileDetailActive.value = true
  const requestVersion = ++diffRequestVersion
  const turnId = requestedTurnId || selectedTurnId.value || props.targetTurnId
  selectedTurnId.value = turnId
  selectedDiffPath.value = filePath
  emit('selection-change', { path: filePath, line: null, ...(turnId ? { turnId } : {}) })
  diffLoading.value = true
  error.value = ''
  const version = workspaceVersion
  try {
    const result = turnId
      ? await v2Api.getTaskTurnFileDiff(props.taskId, turnId, filePath)
      : await v2Api.getTaskGitDiff(props.taskId, filePath)
    if (version === workspaceVersion && requestVersion === diffRequestVersion && selectedDiffPath.value === filePath) {
      diff.value = turnId ? { staged: '', unstaged: result.diff.diff } : result.diff
      displayedDiffPath.value = filePath
    }
  } catch (cause) {
    if (version === workspaceVersion && requestVersion === diffRequestVersion) error.value = cause.message
  } finally {
    if (version === workspaceVersion && requestVersion === diffRequestVersion) diffLoading.value = false
  }
}

async function expandParents(filePath) {
  const parts = filePath.split('/').filter(Boolean)
  let parent = ''
  for (const part of parts.slice(0, -1)) {
    parent = parent ? `${parent}/${part}` : part
    await loadDirectory(parent)
    expandedPaths.value = new Set(expandedPaths.value).add(parent)
  }
}

async function openPath(target) {
  if (!target?.path) return
  const requestVersion = ++pathRequestVersion
  const version = workspaceVersion
  if (target.intent === 'diff' || target.intent === 'turn-diff') {
    selectedTurnId.value = target.turnId || props.targetTurnId
    await loadGitStatus({ quiet: true, path: target.path })
    if (version !== workspaceVersion || requestVersion !== pathRequestVersion) return
    await selectDiff(target.path, selectedTurnId.value)
    return
  }
  await loadDirectory('')
  await expandParents(target.path)
  if (version !== workspaceVersion || requestVersion !== pathRequestVersion) return
  await selectFile(target.path, target.line)
}

async function refreshGit(options = {}) {
  await loadGitStatus({ quiet: true })
  if (selectedDiffPath.value && !options.preserveDiff) await selectDiff(selectedDiffPath.value, selectedTurnId.value || props.targetTurnId)
}

async function refreshPreview() {
  if (props.mode === 'diff') return refreshGit()
  await loadDirectory('', true)
  if (selectedPath.value) await selectFile(selectedPath.value, requestedLine.value)
}

watch(() => props.taskId, async () => {
  workspaceVersion += 1
  gitLoadPromise = null
  diffRequestVersion += 1
  diffLoading.value = false
  clearFilePreviewObjectUrl()
  directoryCache.value = {}
  expandedPaths.value = new Set()
  selectedPath.value = ''
  mobileDetailActive.value = false
  filePreview.value = null
  gitStatus.value = null
  selectedTurnId.value = props.targetTurnId
  selectedDiffPath.value = ''
  displayedDiffPath.value = ''
  diff.value = null
  error.value = ''
  const version = workspaceVersion
  await Promise.all([loadDirectory(''), loadGitStatus({ quiet: true })])
  if (version === workspaceVersion && props.targetPath) await openPath({ path: props.targetPath, line: props.targetLine, turnId: props.targetTurnId, intent: props.mode })
}, { immediate: true })

watch(() => props.isDark, renderFilePreview)
watch(() => [props.visible, props.taskId, props.mode, props.tabbed, props.targetTurnId], ([visible, taskId, mode, tabbed, turnId], _, onCleanup) => {
  if (!visible || !taskId || mode !== 'diff' || !tabbed || turnId) return
  // Diff 可以独立于 Timeline 显示，复用事件连接监听文件变化。
  const events = createTaskEventSource(taskId, '', { snapshot: false })
  let timer
  const scheduleRefresh = () => {
    clearTimeout(timer)
    timer = setTimeout(() => refreshGit(), 250)
  }
  events.addEventListener('ready', scheduleRefresh)
  events.addEventListener('timeline', message => {
    const item = JSON.parse(message.data).row?.item
    if (item?.type === 'tool_call' && ['completed', 'failed', 'canceled'].includes(item.status)) scheduleRefresh()
  })
  events.addEventListener('turn', message => {
    if (['completed', 'failed', 'canceled'].includes(JSON.parse(message.data).turn?.status)) scheduleRefresh()
  })
  events.addEventListener('timeline-synced', scheduleRefresh)
  onCleanup(() => { clearTimeout(timer); events.close() })
}, { immediate: true })
watch(() => [props.targetPath, props.targetLine, props.targetTurnId], ([path, line, turnId]) => {
  if (!path) return
  const selected = props.mode === 'files' ? selectedPath.value : selectedDiffPath.value
  if (path !== selected || turnId !== (selectedTurnId.value || props.targetTurnId)) openPath({ path, line, turnId, intent: props.mode })
  else if (props.mode === 'files' && line !== requestedLine.value) { requestedLine.value = line; renderFilePreview() }
})
watch(() => props.mode, (mode) => {
  mobileDetailActive.value = false
  error.value = ''
  if (mode === 'files') loadDirectory('')
  else loadGitStatus({ quiet: true })
})
onBeforeUnmount(() => {
  workspaceVersion += 1
  clearFilePreviewObjectUrl()
})
defineExpose({ openPath, refreshGit })
</script>

<template>
  <aside class="workspace-inspector relative flex min-h-0 min-w-0 flex-col">
    <header class="flex h-12 shrink-0 items-center gap-2 border-b px-3 max-[720px]:gap-1 max-[720px]:px-2">
      <div class="flex min-w-0 flex-1 items-center gap-2 max-[720px]:gap-1">
        <span class="inspector-leading-slot flex h-9 w-9 shrink-0 items-center justify-center">
          <PhFiles v-if="mode === 'files'" class="h-4 w-4" />
          <PhGitBranch v-else class="h-4 w-4" />
        </span>
        <span class="truncate font-mono text-xs font-medium" :title="drawerTitle">{{ drawerTitle }}</span>
        <span v-if="mode !== 'files' && gitStatus?.files.length" class="tab-count">{{ gitStatus.files.length }}</span>
      </div>
      <div class="flex shrink-0 items-center gap-1">
        <PxIconButton v-if="mode === 'files'" class="drawer-action h-8 w-8 shrink-0 max-[720px]:h-9 max-[720px]:w-9" :class="!showHiddenFiles ? 'is-active' : ''" :label="showHiddenFiles ? '隐藏点文件' : '显示点文件'" :aria-pressed="!showHiddenFiles" @click="showHiddenFiles = !showHiddenFiles"><PhEye v-if="showHiddenFiles" class="h-3.5 w-3.5" /><PhEyeSlash v-else class="h-3.5 w-3.5" /></PxIconButton>
        <PxIconButton class="h-8 w-8 shrink-0 max-[720px]:h-9 max-[720px]:w-9" label="刷新" @click="refreshPreview"><PhArrowsClockwise class="h-3.5 w-3.5" :class="(directoryLoading.has('') || gitLoading) ? 'animate-spin' : ''" /></PxIconButton>
        <PxIconButton v-if="!tabbed" class="h-8 w-8 shrink-0 max-[720px]:h-9 max-[720px]:w-9" label="关闭抽屉" @click="emit('close')"><PhX class="h-4 w-4" /></PxIconButton>
      </div>
    </header>

    <div v-if="error" class="inspector-error shrink-0 border-b px-3 py-2 text-xs">{{ error }}</div>

    <InspectorSplitPane v-if="mode === 'files'" key="files" label="调整文件列表宽度" :detail-active="mobileDetailActive">
      <template #list>
        <div class="file-tree min-h-0 min-w-0 overflow-auto py-1">
          <div v-if="directoryLoading.has('') && !directoryCache['']" class="inspector-skeleton p-2" role="status" aria-label="正在加载文件树">
            <div v-for="index in 8" :key="index" class="inspector-skeleton-line" :class="index % 3 === 0 ? 'is-short' : ''" />
          </div>
          <template v-else>
            <div
              v-for="entry in visibleFiles"
              :key="entry.path"
              class="tree-row group flex h-11 min-h-0 w-full min-w-0 items-center border-0 pr-2 text-left text-xs sm:h-7"
              :class="selectedPath === entry.path ? 'is-selected' : ''"
              :style="{ paddingLeft: `${8 + entry.depth * 14}px` }"
              :title="entry.path"
            >
              <button type="button" class="flex h-full min-w-0 flex-1 items-center gap-1.5 text-left" :aria-pressed="selectedPath === entry.path" @click="selectTreeEntry(entry)">
              <PhCaretRight v-if="entry.type === 'directory'" class="h-3 w-3 shrink-0 transition-transform" :class="expandedPaths.has(entry.path) ? 'rotate-90' : ''" />
              <span v-else class="w-3 shrink-0" />
              <PhFolderOpen v-if="entry.type === 'directory' && expandedPaths.has(entry.path)" class="folder-icon h-3.5 w-3.5 shrink-0" />
              <PhFolder v-else-if="entry.type === 'directory'" class="folder-icon h-3.5 w-3.5 shrink-0" />
              <PhLink v-else-if="entry.type === 'symlink'" class="theme-muted-text h-3.5 w-3.5 shrink-0" />
              <PhFile v-else class="theme-muted-text h-3.5 w-3.5 shrink-0" />
              <span class="truncate">{{ entry.name }}</span>
              <PhCircleNotch v-if="directoryLoading.has(entry.path)" class="theme-muted-text ml-auto h-3 w-3 shrink-0 animate-spin" />
              </button>
              <PxIconButton v-if="!isRemoteTransport()" class="ml-auto h-10 w-10 shrink-0 opacity-100 sm:h-6 sm:w-6 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100" label="打开所在文件夹" :disabled="revealingFile" @click.stop="revealFile(entry.path)"><PhFolderOpen class="h-3.5 w-3.5" /></PxIconButton>
            </div>
          </template>
          <div v-if="directoryCache[''] && !visibleFiles.length" class="theme-muted-text px-3 py-8 text-center text-xs">工作区为空</div>
        </div>

      </template>
      <div ref="previewPane" class="preview-pane relative min-h-0 min-w-0 flex-1 overflow-auto">
        <div v-if="fileLoading && !filePreview" class="theme-muted-text relative flex h-full items-center justify-center"><PxIconButton class="mobile-inspector-back absolute left-2 top-2 h-11 w-11" label="返回文件列表" @click="mobileDetailActive = false"><PhArrowLeft class="h-4 w-4" /></PxIconButton><PhCircleNotch class="h-4 w-4 animate-spin" /></div>
        <div v-else-if="!filePreview" class="theme-muted-text relative flex h-full flex-col items-center justify-center p-5 text-center text-xs"><PxIconButton class="mobile-inspector-back absolute left-2 top-2 h-11 w-11" label="返回文件列表" @click="mobileDetailActive = false"><PhArrowLeft class="h-4 w-4" /></PxIconButton><PhFiles class="mb-2 h-6 w-6" />选择文件进行预览</div>
        <template v-else>
          <div class="preview-heading sticky top-0 z-[1] flex min-w-0 items-center gap-2 border-b px-3 py-2 max-[720px]:gap-1 max-[720px]:px-2">
            <PxIconButton class="mobile-inspector-back h-8 w-8 shrink-0 max-[720px]:h-9 max-[720px]:w-9" label="返回文件列表" @click="mobileDetailActive = false"><PhArrowLeft class="h-4 w-4" /></PxIconButton>
            <span class="min-w-0 flex-1 truncate font-mono text-[11px]" :title="filePreview.path">{{ filePreview.path }}</span>
            <span class="theme-muted-text shrink-0 text-[10px]">{{ formatBytes(filePreview.size) }}</span>
          </div>
          <TimelineMarkdownBlock v-if="filePreview.kind === 'markdown' && !requestedLine" class="px-4 py-4" :text="filePreview.content" :is-dark="isDark" :workspace-cwd="workspaceCwd" :workspace-relative-base="filePreview.path.split('/').slice(0, -1).join('/')" :task-id="taskId" @open-workspace-path="openPath" />
          <div v-else-if="filePreview.kind === 'text' || filePreview.kind === 'markdown'" class="source-code-view" :style="{ '--source-code-gutter-width': '3.2rem' }">
            <table class="source-code-view__table"><tbody v-html="filePreviewHtml.replaceAll('data-line=', 'data-preview-line=')" /></table>
          </div>
          <div v-else-if="filePreview.kind === 'image'" class="flex min-h-full items-center justify-center p-4"><img class="max-h-full max-w-full object-contain" :src="filePreview.imageSrc || filePreviewObjectUrl" :alt="filePreview.name" /></div>
          <PdfDocumentPreview v-else-if="filePreview.kind === 'pdf' && filePreviewObjectUrl" class="absolute inset-x-0 top-[37px] h-[calc(100%-37px)]" :src="filePreviewObjectUrl" />
          <div v-else-if="['video', 'audio'].includes(filePreview.kind)" class="theme-muted-text flex flex-col items-center justify-center gap-3 p-6 text-center text-xs">
            <component :is="workspaceMediaKind(mode === 'files' ? filePreview.path : selectedDiffPath) === 'audio' ? PhMusicNotes : PhVideoCamera" class="h-8 w-8" />
            <button class="tool-button inline-flex items-center gap-2 px-3 py-2" @click="playVideo(filePreview.path)"><PhPlay class="h-4 w-4" />{{ workspaceMediaKind(mode === 'files' ? filePreview.path : selectedDiffPath) === 'audio' ? '播放音频' : '播放视频' }}</button>
          </div>
          <div v-else class="theme-muted-text flex h-full flex-col items-center justify-center p-5 text-center text-xs"><component :is="filePreview.kind === 'too_large' ? PhFileX : ImageIcon" class="mb-2 h-6 w-6" />{{ filePreview.kind === 'too_large' ? '文件过大，暂不支持预览' : '二进制文件暂不支持预览' }}</div>
        </template>
        <div v-if="fileLoading && filePreview" class="inspector-loading-overlay" role="status" aria-label="正在加载文件预览"><PhCircleNotch class="h-4 w-4 animate-spin" /></div>
      </div>
    </InspectorSplitPane>

    <InspectorSplitPane v-else key="diff" label="调整变更列表宽度" :detail-active="mobileDetailActive">
      <template #list>
        <div class="changes-list min-h-0 min-w-0 overflow-auto py-1">
          <div v-if="gitLoading && !gitStatus" class="inspector-skeleton p-2" role="status" aria-label="正在加载 Git 变更">
            <div v-for="index in 8" :key="index" class="inspector-skeleton-line" :class="index % 3 === 0 ? 'is-short' : ''" />
          </div>
          <div v-else-if="gitStatus && !gitStatus.available" class="theme-muted-text px-4 py-8 text-center text-xs">当前工作区不在 Git 仓库中</div>
          <div v-else-if="gitStatus && !gitStatus.files.length" class="theme-muted-text px-4 py-8 text-center text-xs">{{ mode === 'turn-diff' ? '本次回复没有文件变更' : '没有未提交的变更' }}</div>
          <template v-else>
            <div v-if="gitStatus?.branch" class="theme-muted-text flex h-7 items-center gap-1.5 px-3 text-[10px]"><PhGitBranch class="h-3 w-3" />{{ gitStatus.branch }}</div>
            <button v-for="file in gitStatus?.files" :key="file.path" type="button" class="change-row flex h-11 min-h-0 w-full min-w-0 items-center justify-start gap-2 border-0 px-3 text-left text-xs sm:h-8" :class="selectedDiffPath === file.path ? 'is-selected' : ''" :aria-pressed="selectedDiffPath === file.path" :title="file.path" @click="selectDiff(file.path)">
              <span class="change-status w-4 shrink-0 text-center font-mono text-[10px]" :data-status="file.status">{{ statusLabel(file.status) }}</span>
              <span class="min-w-0 flex-1 truncate font-mono text-[11px]">{{ file.path }}</span>
              <template v-if="mode === 'turn-diff'">
                <span class="text-[10px] text-[var(--theme-successText)]">+{{ file.additions }}</span>
                <span class="theme-danger-text text-[10px]">-{{ file.deletions }}</span>
              </template>
              <span v-if="file.staged" class="theme-muted-text shrink-0 text-[9px]">S</span>
            </button>
          </template>
        </div>

      </template>
      <div class="diff-pane relative min-h-0 min-w-0 flex-1 overflow-auto">
        <div v-if="!selectedDiffPath" class="theme-muted-text flex h-full flex-col items-center justify-center p-5 text-center text-xs"><PhGitBranch class="mb-2 h-6 w-6" />选择文件查看 Diff</div>
        <template v-else>
          <div class="preview-heading sticky top-0 z-[1] flex min-w-0 items-center gap-2 border-b px-3 py-2 font-mono text-[11px] max-[720px]:gap-1 max-[720px]:px-2">
            <PxIconButton class="mobile-inspector-back h-8 w-8 shrink-0 max-[720px]:h-9 max-[720px]:w-9" label="返回变更列表" @click="mobileDetailActive = false"><PhArrowLeft class="h-4 w-4" /></PxIconButton>
            <span class="truncate" :title="displayedDiffPath || selectedDiffPath">{{ displayedDiffPath || selectedDiffPath }}</span>
          </div>
          <div v-if="diffVideo" class="theme-muted-text flex flex-col items-center justify-center gap-3 p-6 text-center text-xs">
            <component :is="workspaceMediaKind(mode === 'files' ? filePreview.path : selectedDiffPath) === 'audio' ? PhMusicNotes : PhVideoCamera" class="h-8 w-8" />
            <button class="tool-button inline-flex items-center gap-2 px-3 py-2" @click="playVideo(selectedDiffPath)"><PhPlay class="h-4 w-4" />{{ workspaceMediaKind(mode === 'files' ? filePreview.path : selectedDiffPath) === 'audio' ? '播放音频' : '播放视频' }}</button>
          </div>
          <div v-if="diff?.truncated" class="inspector-warning border-b px-3 py-2 text-[10px]">Diff 过大，仅显示前 2 MB 或 8000 行</div>
          <div v-if="diff && !diffSections.length && !diffVideo" class="theme-muted-text px-4 py-8 text-center text-xs">没有可显示的文本 Diff</div>
          <section v-for="section in diffSections" :key="section.key">
            <div class="diff-section-title sticky top-[33px] z-[1] border-b px-3 py-1.5 text-[10px] font-medium">{{ section.title }}</div>
            <pre class="diff-code m-0 min-w-max"><code><span v-for="(line, index) in section.content.split('\n')" :key="index" class="diff-line block px-3" :class="diffLineClass(line)">{{ line || ' ' }}</span></code></pre>
          </section>
        </template>
        <div v-if="diffLoading" class="inspector-loading-overlay" role="status" aria-label="正在加载 Diff"><PhCircleNotch class="h-4 w-4 animate-spin" /></div>
      </div>
    </InspectorSplitPane>
  </aside>
</template>

<style scoped>
.workspace-inspector { background: var(--theme-appPanel); border-color: var(--theme-borderDefault); box-shadow: var(--theme-shadowPanel); }
.workspace-inspector header, .file-tree, .changes-list, .preview-heading, .diff-section-title { border-color: var(--theme-borderDefault); }
.inspector-skeleton { display: grid; gap: 0.5rem; }
.inspector-skeleton-line { height: 1.75rem; border-radius: 2px; background: var(--theme-appPanelInset); opacity: 0.7; animation: inspector-skeleton-pulse 1.2s ease-in-out infinite; }
.inspector-skeleton-line.is-short { width: 68%; }
.inspector-loading-overlay { position: absolute; inset: 0; z-index: 5; display: flex; align-items: flex-start; justify-content: center; padding-top: 4rem; background: color-mix(in srgb, var(--theme-appPanel) 82%, transparent); color: var(--theme-textMuted); }
@keyframes inspector-skeleton-pulse { 0%, 100% { opacity: 0.42; } 50% { opacity: 0.82; } }
.drawer-action.is-active { background: radial-gradient(circle, var(--theme-accentSoft) 0 16px, transparent 16.5px); color: var(--theme-accentText); }
.tab-count { min-width: 1rem; border-radius: 999px; background: var(--theme-appPanelStrong); padding: 0 0.3rem; text-align: center; font-size: 9px; }
.tree-row, .change-row { transition: background-color 140ms ease, color 140ms ease; }
.tree-row:hover, .change-row:hover { background: var(--theme-appPanelHover); }
.tree-row.is-selected, .change-row.is-selected { background: var(--theme-appPanelActive); box-shadow: inset 2px 0 0 var(--theme-accent); }
.folder-icon { color: var(--theme-warningText); }
.preview-heading, .diff-section-title { left: 0; right: 0; background: var(--theme-appPanelStrong); }
.mobile-inspector-back { display: none; }
.inspector-error { border-color: var(--theme-danger); background: var(--theme-dangerSoft); color: var(--theme-dangerText); }
.inspector-warning { border-color: var(--theme-warning); background: var(--theme-warningSoft); color: var(--theme-warningText); }
.source-code-view { min-width: max-content; }
.source-code-view__table { width: max-content; min-width: 100%; border-collapse: separate; border-spacing: 0; color: inherit; font-family: var(--theme-fontMono); font-size: 11px; line-height: 1.6; }
.source-code-view :deep(.source-code-view__gutter) { width: var(--source-code-gutter-width); min-width: var(--source-code-gutter-width); border-right: 1px solid var(--theme-borderMuted); padding: 0 0.4rem; color: var(--theme-textMuted); text-align: right; vertical-align: top; user-select: none; }
.source-code-view :deep(.source-code-view__code) { padding: 0 0.75rem; vertical-align: top; white-space: pre; }
.source-code-view :deep(.source-code-view__line-inner) { display: block; min-height: 1.45em; }
.source-code-view :deep(.source-code-view__line:hover) { background: var(--theme-appPanelHover); }
.source-code-view :deep(.source-code-view__line.is-target-line) { background: var(--theme-infoSoft); }
.source-code-view :deep([data-preview-line]) { scroll-margin-block: 4rem; }
.diff-code { font-family: var(--theme-fontMono); font-size: 11px; line-height: 1.55; }
.diff-line { min-height: 1.55em; }
.diff-add { background: var(--theme-successSoft); color: var(--theme-successText); }
.diff-delete { background: var(--theme-dangerSoft); color: var(--theme-dangerText); }
.diff-hunk { background: var(--theme-infoSoft); color: var(--theme-infoText); }
.diff-meta { color: var(--theme-textMuted); }
.change-status[data-status='added'], .change-status[data-status='untracked'] { color: var(--theme-successText); }
.change-status[data-status='deleted'], .change-status[data-status='conflicted'] { color: var(--theme-dangerText); }
.change-status[data-status='renamed'] { color: var(--theme-infoText); }
.change-status[data-status='modified'] { color: var(--theme-warningText); }
@media (prefers-reduced-motion: reduce) {
  .drawer-action, .tree-row, .change-row { transition: none; }
  .inspector-skeleton-line { animation: none; opacity: 0.62; }
}
@media (min-width: 640px) {
  .diff-code { font-size: 10px; }
}
@media (max-width: 720px) {
  .mobile-inspector-back { display: inline-flex; }
  .preview-heading { min-height: 48px; padding-top: 0; padding-bottom: 0; }
}
</style>
