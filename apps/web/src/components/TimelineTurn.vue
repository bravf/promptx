<script setup>
import { codexChangeLineCounts, textReplacementLineCounts } from '@promptx/protocol'
import { computed, inject, onBeforeUnmount, ref, watch } from 'vue'
import { PhRobot, PhSmiley, PhCheck, PhCaretRight, PhCircle, PhRecord, PhCircleNotch } from '@phosphor-icons/vue'
import { formatElapsedTime, getTurnActivityState, userMessageCopyText } from '../lib/timelinePresentation.js'
import { isToolExpanded, toolExpansionKey } from '../lib/toolExpansion.js'
import { useToolPreferences } from '../composables/useToolPreferences.js'
import { useLayoutPreferences } from '../composables/useLayoutPreferences.js'
import { isRemoteTransport } from '../lib/transport.js'
import TimelineToolCall from './TimelineToolCall.vue'
import TimelineMarkdown from './TimelineMarkdown.vue'
import TimelineMessageMeta from './TimelineMessageMeta.vue'
import TimelineUserMessage from './TimelineUserMessage.vue'
import TimelineInteraction from './TimelineInteraction.vue'
import { workspaceLinkForHref } from '../lib/timelineWorkspaceLinks.js'

const props = defineProps({
  turn: { type: Object, required: true },
  timing: { type: Object, default: null },
  running: { type: Boolean, default: false },
  activeTurnId: { type: String, default: '' },
  isDark: { type: Boolean, default: false },
  workspaceCwd: { type: String, default: '' },
  taskId: { type: String, default: '' },
  waiting: { type: Boolean, default: false },
  forkingSeq: { type: Number, default: 0 },
})
const emit = defineEmits(['rendered', 'open-workspace-path', 'fork'])
const { userMessagePosition } = useLayoutPreferences()

const expanded = ref(props.running)
const manualProcess = ref(false)
const showAllChangedFiles = ref(false)
const pauseTimelineFollow = inject('pauseTimelineFollow', () => {})
const expansionState = inject('toolExpansion', new Map())
const epoch = inject('timelineEpoch', ref(''))
const { autoExpand } = useToolPreferences()
const remote = isRemoteTransport()
const hasOpenTools = computed(() => props.turn.processEntries.some(entry => entry.item?.type === 'tool_call' && isToolExpanded({
  enabled: autoExpand.value, remote, manual: expansionState.get(toolExpansionKey(epoch.value, entry.turnId, entry.item.callId)),
})))
const clock = ref(Date.now())
let clockTimer = null

const visibleProcessEntries = computed(() => props.turn.processEntries.filter((entry) => (
  props.running || entry.item?.type !== 'system_notice' || !['provider_retrying', 'file_change_summary'].includes(entry.item.code)
)))
const hasProcessEntries = computed(() => visibleProcessEntries.value.length > 0)
const changedFiles = computed(() => {
  const summary = props.turn.processEntries.find(entry => (
    entry.item?.type === 'system_notice' && entry.item.code === 'file_change_summary'
  ))?.item.fileChanges
  if (Array.isArray(summary) && summary.length) {
    return summary.flatMap(({ path: filePath, additions, deletions }) => {
      const counts = { additions, deletions }
      if (!counts.additions && !counts.deletions) return []
      const target = workspaceLinkForHref(filePath, props.workspaceCwd)
      return target ? [{ ...target, intent: 'diff', turnId: props.turn.turnId, ...counts, hasCounts: true }] : []
    })
  }
  const files = new Map()
  const collectPaths = (value, result) => {
    if (Array.isArray(value)) {
      value.forEach(entry => collectPaths(entry, result))
      return
    }
    if (!value || typeof value !== 'object') return
    for (const key of ['path', 'filePath', 'file_path', 'target', 'target_file']) {
      if (typeof value[key] === 'string' && value[key].trim()) {
        const oldText = value.old_string ?? value.oldText ?? value.old_str
        const newText = value.new_string ?? value.newText ?? value.new_str
        result.push({
          path: value[key].trim(),
          counts: Number.isInteger(value.additions) && Number.isInteger(value.deletions)
            ? value
            : codexChangeLineCounts(value) || textReplacementLineCounts(oldText, newText),
        })
      }
    }
    for (const key of ['paths', 'changes', 'files', 'content']) collectPaths(value[key], result)
  }
  for (const entry of props.turn.processEntries) {
    const item = entry.item
    if (item?.type !== 'tool_call' || item.status !== 'completed') continue
    const detail = item.detail || {}
    const input = detail.input || detail.rawInput || detail.arguments || {}
    const type = `${item.name || ''} ${detail.type || ''} ${detail.kind || ''}`.toLowerCase()
    const isFileChange = /filechange|file_change/.test(type)
    const isWriteTool = /write|edit|patch|create|rename|move/.test(type)
    if (!isFileChange && !isWriteTool) continue
    const paths = []
    // Codex 的原生 fileChange.diff 是逐文件补丁，直接从补丁统计增删行。
    collectPaths(detail, paths)
    collectPaths(input, paths)
    const callFiles = new Map()
    for (const { path: filePath, counts } of paths) {
      const target = workspaceLinkForHref(filePath, props.workspaceCwd)
      if (!target) continue
      if (!callFiles.has(target.path) || counts) callFiles.set(target.path, { target, counts })
    }
    for (const { target, counts } of callFiles.values()) {
      const file = files.get(target.path) || {
        ...target,
        intent: 'diff',
        turnId: props.turn.turnId,
        additions: 0,
        deletions: 0,
        hasCounts: true,
      }
      if (counts) {
        file.additions += counts.additions
        file.deletions += counts.deletions
      } else file.hasCounts = false
      files.set(target.path, file)
    }
  }
  return [...files.values()]
})
const visibleChangedFiles = computed(() => showAllChangedFiles.value ? changedFiles.value : changedFiles.value.slice(0, 3))
const remainingChangedFileCount = computed(() => Math.max(0, changedFiles.value.length - 3))
const lastAssistantOutputEntry = computed(() => props.turn.outputEntries.filter(entry => entry.item?.type === 'assistant_message').at(-1))
const showProcess = computed(() => props.running || hasProcessEntries.value)
const duration = computed(() => {
  const start = props.timing?.startedAt
  if (!Number.isFinite(start)) return null
  const end = props.running
    ? clock.value
    : (Number.isFinite(props.timing?.finishedAt) ? props.timing.finishedAt : start)
  return Math.max(0, end - start)
})
const activity = computed(() => getTurnActivityState(props.turn, { running: props.running, now: clock.value }))
const heading = computed(() => {
  const elapsed = formatElapsedTime(duration.value || 0)
  if (!props.running) return `耗时 ${elapsed}`
  if (props.waiting) return `等待你回答 · ${elapsed}`
  if (activity.value.status === 'retrying') return `模型服务连接异常，正在重试 · ${elapsed}`
  if (activity.value.status === 'delayed') return `响应时间较长 · ${elapsed}`
  return `思考中 · ${elapsed}`
})

function toggleProcess() {
  if (!expanded.value) pauseTimelineFollow()
  manualProcess.value = true
  expanded.value = !expanded.value
}

function toggleChangedFiles() {
  showAllChangedFiles.value = !showAllChangedFiles.value
}

function syncClock() {
  clearInterval(clockTimer)
  clockTimer = null
  if (props.running) {
    clock.value = Date.now()
    clockTimer = setInterval(() => { clock.value = Date.now() }, 1000)
  }
}

watch(() => props.running, (running, wasRunning) => {
  if (running && !wasRunning) expanded.value = true
  else if (!running && wasRunning && !manualProcess.value && !hasOpenTools.value) expanded.value = false
  syncClock()
}, { immediate: true })

onBeforeUnmount(() => clearInterval(clockTimer))
</script>

<template>
  <section class="timeline-turn min-w-0">
    <article v-for="entry in turn.userEntries" :key="entry.seqStart" class="timeline-message mb-5 flex min-w-0 max-w-full flex-col" :class="userMessagePosition === 'left' ? 'items-start' : 'items-end'" :data-timeline-seq="entry.seqEnd">
      <div class="flex min-w-0 max-w-full items-start gap-2 sm:max-w-[85%] sm:gap-3" :class="userMessagePosition === 'left' ? 'flex-row-reverse' : ''">
        <div class="min-w-0">
          <TimelineUserMessage :content="entry.item.content" :is-dark="isDark" :workspace-cwd="workspaceCwd" :task-id="taskId" @rendered="emit('rendered')" @open-workspace-path="emit('open-workspace-path', $event)" />
          <TimelineMessageMeta :text="userMessageCopyText(entry.item.content)" :timestamp="entry.timestamp" :align="userMessagePosition" />
        </div>
        <PhSmiley class="user-avatar mt-1 h-[18px] w-[18px] shrink-0" role="img" aria-label="用户头像" />
      </div>
    </article>

    <section v-if="showProcess" class="process-group mb-5 ml-4 sm:ml-7">
      <button v-if="hasProcessEntries" type="button" class="process-toggle theme-muted-text inline-flex items-center gap-1.5 py-1 text-left text-xs" :aria-expanded="expanded" @click="toggleProcess">
        <span>{{ heading }}</span>
        <PhCaretRight class="h-3.5 w-3.5 shrink-0 transition-transform" :class="expanded ? 'rotate-90' : ''" />
      </button>
      <div v-else class="theme-muted-text py-1 text-xs">{{ heading }}</div>
      <div v-if="expanded && hasProcessEntries" class="process-content pb-1 pl-3 pt-1 sm:pl-5">
        <div v-for="entry in visibleProcessEntries" :key="`${entry.seqStart}-${entry.item.callId || entry.item.type}`" class="process-entry py-1.5 text-xs">
          <TimelineMarkdown review-comments v-if="entry.item.type === 'assistant_message'" class="theme-secondary-text" :text="entry.item.text" :is-dark="isDark" :streaming="running" :workspace-cwd="workspaceCwd" :task-id="taskId" @rendered="emit('rendered')" @open-workspace-path="emit('open-workspace-path', $event)" />
          <div v-else-if="entry.item.type === 'reasoning'" class="process-reasoning theme-secondary-text whitespace-pre-wrap leading-5">{{ entry.item.text }}</div>
          <TimelineToolCall v-else-if="entry.item.type === 'tool_call'" :entry="entry" :task-id="taskId" :workspace-cwd="workspaceCwd" :running="running" :active-turn-id="activeTurnId" @rendered="emit('rendered')" @open-workspace-path="emit('open-workspace-path', $event)" />
          <div v-else-if="entry.item.type === 'todo'" class="space-y-1">
            <div v-for="(item, index) in entry.item.items" :key="`${index}-${item.text}`" class="theme-secondary-text flex items-start gap-2">
              <PhCheck v-if="item.status === 'completed'" class="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <PhRecord v-else-if="item.status === 'in_progress'" class="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <PhCircle v-else class="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{{ item.text }}</span>
            </div>
          </div>
          <div v-else-if="entry.item.type === 'system_notice'" class="flex items-center gap-2 text-[var(--theme-warningText)]">
            <PhCircleNotch v-if="entry.item.code === 'provider_retrying' && running && entry.turnId === activeTurnId" class="h-3.5 w-3.5 shrink-0 animate-spin" />
            <span>{{ entry.item.text }}</span>
          </div>
        </div>
      </div>
    </section>

    <slot name="subagents" />

    <article v-for="entry in turn.outputEntries" :key="entry.seqStart" class="mb-5" :class="entry.item.type === 'assistant_message' ? 'timeline-message' : ''" :data-timeline-seq="entry.seqEnd">
      <div v-if="entry.item.type === 'assistant_message'" class="flex gap-3">
        <PhRobot class="mt-1 h-4 w-4 shrink-0" />
        <div class="min-w-0 flex-1">
          <TimelineMarkdown review-comments :text="entry.item.text" :is-dark="isDark" :streaming="running" :workspace-cwd="workspaceCwd" :task-id="taskId" @rendered="emit('rendered')" @open-workspace-path="emit('open-workspace-path', $event)" />
          <section v-if="!running && entry === lastAssistantOutputEntry && changedFiles.length" class="turn-file-changes mt-3 overflow-hidden rounded-md border">
            <div class="theme-muted-text border-b border-[var(--theme-borderMuted)] px-3 py-2 text-xs">已编辑 {{ changedFiles.length }} 个文件</div>
            <button v-for="file in visibleChangedFiles" :key="file.path" type="button" class="theme-secondary-text flex w-full items-center gap-2 border-0 bg-transparent px-3 py-2 text-left font-mono text-[11px] hover:bg-[var(--theme-appPanelHover)]" :title="file.path" @click="emit('open-workspace-path', file)">
              <span class="min-w-0 flex-1 truncate">{{ file.path }}</span>
              <template v-if="file.hasCounts">
                <span class="text-[var(--theme-successText)]">+{{ file.additions }}</span>
                <span class="theme-danger-text">-{{ file.deletions }}</span>
              </template>
            </button>
            <button v-if="remainingChangedFileCount" type="button" class="theme-secondary-text flex w-full items-center gap-2 border-0 border-t border-[var(--theme-borderDefault)] bg-transparent px-3 py-2 text-left text-xs hover:bg-[var(--theme-appPanelHover)]" :aria-expanded="showAllChangedFiles" @click="toggleChangedFiles">
              <span>{{ showAllChangedFiles ? '收起' : `再显示 ${remainingChangedFileCount} 个文件` }}</span>
              <PhCaretRight class="h-3.5 w-3.5 transition-transform" :class="showAllChangedFiles ? '-rotate-90' : 'rotate-90'" />
            </button>
          </section>
          <TimelineMessageMeta :text="entry.item.text" :timestamp="entry.timestamp" :forkable="!running" :forking="forkingSeq === entry.seqEnd" :fork-disabled="forkingSeq !== 0" @fork="emit('fork', entry.seqEnd)" />
        </div>
      </div>
      <div v-else-if="entry.item.type === 'error'" class="error-row ml-7 rounded-sm border px-3 py-2 text-xs">{{ entry.item.message }}</div>
      <div v-else-if="entry.item.type === 'system_notice'" class="theme-muted-text ml-7 text-xs">{{ entry.item.text }}</div>
      <TimelineInteraction v-else-if="entry.item.type === 'interaction_request' && entry.item.status !== 'pending'" :request="entry.item" :task-id="taskId" :is-dark="isDark" />
    </article>

  </section>
</template>

<style scoped>
.process-content { border-left: 1px solid var(--theme-borderMuted); }
.process-reasoning { min-width: 0; overflow-wrap: anywhere; }
.turn-file-changes { border-color: var(--theme-borderDefault); }
.process-toggle { border: 0; background: transparent; }
.process-toggle:hover { color: var(--theme-textPrimary); }
.error-row { min-width: 0; overflow-wrap: anywhere; white-space: pre-wrap; border-color: var(--theme-danger); background: var(--theme-dangerSoft); color: var(--theme-dangerText); }
.workspace-path-link { color: var(--theme-accentText); }
.workspace-path-link:hover { text-decoration: underline; }
</style>
