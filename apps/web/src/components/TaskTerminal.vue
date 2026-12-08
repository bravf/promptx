<script setup>
import { computed, onMounted, onBeforeUnmount, ref, watch } from 'vue'
import { PhCornersOut, PhCornersIn, PhPlus, PhX, PhArrowsClockwise, PhPencilSimple, PhTerminalWindow } from '@phosphor-icons/vue'
import PxIconButton from './PxIconButton.vue'
import PxButton from './PxButton.vue'
import TerminalScreen from './TerminalScreen.vue'
import { request } from '../lib/request.js'

const props = defineProps({ taskId: { type: String, required: true }, terminalId: { type: String, default: '' }, selectionKey: { type: Number, default: 0 }, visible: { type: Boolean, default: true }, embedded: Boolean })
const emit = defineEmits(['close'])
const root = ref(null)
const terminals = ref([])
const error = ref('')
const busy = ref(false)
const loading = ref(true)
const activeId = ref('')
const editingId = ref('')
const editName = ref('')
const maximized = ref(false)
const height = ref(260)
const active = computed(() => terminals.value.find(item => item.id === activeId.value))
const base = `/api/v2/tasks/${encodeURIComponent(props.taskId)}/terminals`
const storageKey = `promptx:terminal-tab:${props.taskId}`
let disposed = false, timer, revision = 0, dragCleanup
try { activeId.value = localStorage.getItem(storageKey) || '' } catch {}
watch(activeId, value => { try { localStorage.setItem(storageKey, value) } catch {} })
watch(() => props.visible, visibility)
watch(() => [props.terminalId, props.selectionKey], async ([id, key]) => {
  if (!id) return
  await refresh()
  if (!disposed && props.terminalId === id && props.selectionKey === key && terminals.value.some(item => item.id === id)) activeId.value = id
})
function select(id) { activeId.value = id; editingId.value = '' }
function reconcile(items) {
  terminals.value = items
  if (!activeId.value && props.terminalId && items.some(item => item.id === props.terminalId)) activeId.value = props.terminalId
  if (!items.some(item => item.id === activeId.value)) activeId.value = items[0]?.id || ''
}
async function refresh() {
  const version = ++revision
  try {
    const data = await request(base, { cache: 'no-store' })
    if (!disposed && version === revision) {
      error.value = ''
      reconcile(data.terminals)
    }
  } catch (cause) { if (!disposed && version === revision) error.value = cause.message }
}
function scheduleList() {
  clearTimeout(timer)
  if (!disposed && props.visible && !document.hidden) timer = setTimeout(async () => { if (!busy.value) await refresh(); scheduleList() }, 5000)
}
function visibility() {
  clearTimeout(timer)
  if (props.visible && !document.hidden) { if (!busy.value) refresh(); scheduleList() }
}
async function create(ensure = false) {
  if (busy.value || disposed) return
  busy.value = true; error.value = ''; revision++
  try {
    const data = await request(base, { method: 'POST', body: JSON.stringify({ requestId: crypto.randomUUID(), ensure, cols: 80, rows: 24 }) })
    if (disposed) return
    if (!terminals.value.some(item => item.id === data.terminal.id)) terminals.value.push(data.terminal)
    activeId.value = data.terminal.id
  } catch (cause) { if (!disposed) error.value = cause.message }
  finally { busy.value = false }
}
async function remove(item) {
  if (busy.value) return
  busy.value = true; error.value = ''; revision++
  try {
    await request(`${base}/${item.id}`, { method: 'DELETE' })
    if (disposed) return
    const index = terminals.value.findIndex(entry => entry.id === item.id)
    terminals.value = terminals.value.filter(entry => entry.id !== item.id)
    if (activeId.value === item.id) activeId.value = terminals.value[Math.max(0, index - 1)]?.id || terminals.value[0]?.id || ''
    if (editingId.value === item.id) editingId.value = ''
  } catch (cause) { error.value = cause.message }
  finally { busy.value = false }
}
function edit(item) { editingId.value = item.id; editName.value = item.name }
async function rename(item) {
  if (busy.value || editingId.value !== item.id) return
  const name = editName.value.trim()
  editingId.value = ''
  if (!name || name === item.name) return
  error.value = ''
  busy.value = true; revision++
  try {
    const data = await request(`${base}/${item.id}`, { method: 'PATCH', body: JSON.stringify({ name }) })
    Object.assign(item, data.terminal)
  } catch (cause) { error.value = cause.message }
  finally { busy.value = false }
}
async function restart() {
  const item = active.value
  if (!item || busy.value) return
  busy.value = true; error.value = ''; revision++
  try {
    const data = await request(`${base}/${item.id}/restart`, { method: 'POST', body: JSON.stringify({ cols: 80, rows: 24 }) })
    if (disposed) return
    const index = terminals.value.findIndex(entry => entry.id === item.id)
    terminals.value.splice(index, 1, data.terminal)
    activeId.value = data.terminal.id
  } catch (cause) { error.value = cause.message }
  finally { busy.value = false }
}
function updateState(state) {
  const item = terminals.value.find(item => item.id === state.id)
  if (item) Object.assign(item, state)
}
const resizing = ref(false)
function startDrag(event) {
  if (maximized.value || event.button !== 0) return
  dragCleanup?.()
  resizing.value = true
  event.preventDefault()
  const startY = event.clientY, initial = height.value
  const move = event => { height.value = Math.max(140, Math.min(root.value.parentElement.clientHeight - 100, initial + startY - event.clientY)) }
  const end = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', end); window.removeEventListener('pointercancel', end); resizing.value = false; dragCleanup = null }
  dragCleanup = end
  window.addEventListener('pointermove', move); window.addEventListener('pointerup', end); window.addEventListener('pointercancel', end)
}
onMounted(async () => {
  await refresh()
  if (props.terminalId && terminals.value.some(item => item.id === props.terminalId)) activeId.value = props.terminalId
  if (!disposed && !error.value && !terminals.value.length) await create(true)
  loading.value = false
  if (!disposed) { document.addEventListener('visibilitychange', visibility); scheduleList() }
})
onBeforeUnmount(() => { disposed = true; revision++; clearTimeout(timer); dragCleanup?.(); document.removeEventListener('visibilitychange', visibility) })
</script>

<template>
  <section ref="root" class="task-terminal flex min-h-0 shrink-0 flex-col" :class="{ 'is-maximized': maximized }" :style="maximized ? {} : { height: `${height}px`, maxHeight: '75%' }">
    <div class="terminal-resizer theme-resize-handle shrink-0" :class="{ 'is-resizing': resizing }" role="separator" aria-label="调整终端高度" aria-orientation="horizontal" tabindex="0" @pointerdown="startDrag" @keydown.up.prevent="height += 20" @keydown.down.prevent="height = Math.max(140, height - 20)" />
    <header class="terminal-header flex min-h-9 shrink-0 items-center gap-1 px-2">
      <div class="terminal-tablist flex min-w-0 flex-1 items-center overflow-x-auto" role="tablist" aria-label="会话终端">
        <div v-for="item in terminals" :key="item.id" class="terminal-tab flex shrink-0 items-center" :class="{ 'is-active': item.id === activeId }">
          <input v-if="editingId === item.id" :ref="el => el?.focus()" v-model="editName" class="tool-input mx-1 w-28 px-1 text-xs" aria-label="终端名称" maxlength="40" @keydown.enter.prevent="rename(item)" @keydown.esc.prevent="editingId = ''" @blur="rename(item)">
          <button v-else class="max-w-40 truncate px-2 py-1.5 text-xs" role="tab" :aria-selected="item.id === activeId" :title="`${item.name} · ${item.running ? '运行中' : '已退出'}`" @click="select(item.id)" @dblclick="edit(item)">{{ item.name }}<span v-if="!item.running" class="theme-muted-text ml-1 text-[10px]">已退出</span></button>
          <PxIconButton class="terminal-tab-close h-6 w-6" :label="`关闭 ${item.name}（结束进程）`" :disabled="busy" @click="remove(item)"><PhX class="h-3 w-3" /></PxIconButton>
        </div>
      </div>
      <div class="terminal-actions flex shrink-0 items-center gap-1">
        <span v-if="active" class="terminal-state theme-muted-text flex shrink-0 items-center gap-1.5 px-2 text-[10px]" role="status" :aria-label="active.running ? '终端运行中' : `终端已退出，代码 ${active.exitCode ?? '未知'}`">
          <span class="terminal-state-dot" :class="active.running ? 'is-running' : 'is-exited'" aria-hidden="true" />{{ active.running ? '运行中' : `已退出 · ${active.exitCode ?? '未知'}` }}
        </span>
        <PxIconButton class="h-7 w-7 shrink-0" label="新建终端" :disabled="busy || loading" @click="create(false)"><PhPlus class="h-3.5 w-3.5" /></PxIconButton>
        <PxIconButton v-if="active" class="h-7 w-7 shrink-0" label="重命名终端" :disabled="busy" @click="edit(active)"><PhPencilSimple class="h-3.5 w-3.5" /></PxIconButton>
        <PxIconButton v-if="active && !active.running" class="h-7 w-7 shrink-0" label="重新启动终端" :disabled="busy" @click="restart"><PhArrowsClockwise class="h-3.5 w-3.5" /></PxIconButton>
        <PxIconButton v-if="!embedded" class="h-7 w-7 shrink-0" :label="maximized ? '还原终端' : '放大终端'" @click="maximized = !maximized"><PhCornersIn v-if="maximized" class="h-3.5 w-3.5" /><PhCornersOut v-else class="h-3.5 w-3.5" /></PxIconButton>
        <PxIconButton v-if="!embedded" class="h-7 w-7 shrink-0" label="收起终端（保留进程）" @click="emit('close')"><PhX class="h-3.5 w-3.5" /></PxIconButton>
      </div>
    </header>
    <p v-if="error" class="terminal-operation-error theme-status-danger px-3 py-2 text-xs" role="alert">{{ error }} <button type="button" class="ml-1 min-h-11 underline sm:min-h-0" @click="refresh">刷新列表</button></p>
    <p v-if="loading" class="theme-muted-text flex items-center gap-2 p-3 text-xs" role="status"><PhArrowsClockwise class="h-3.5 w-3.5 animate-spin" aria-hidden="true" />正在连接终端</p>
    <TerminalScreen :visible="visible" v-if="activeId" :key="activeId" :task-id="taskId" :terminal-id="activeId" @state="updateState" @missing="refresh" />
    <div v-else-if="!loading" class="theme-empty-state flex flex-1 flex-col items-center justify-center gap-2 p-4 text-center">
      <PhTerminalWindow class="theme-muted-text h-6 w-6" aria-hidden="true" />
      <p class="theme-muted-text text-xs">当前没有终端</p>
      <PxButton size="sm" class="min-h-11 px-3 text-xs" :disabled="busy" :loading="busy" @click="create(false)"><PhPlus class="h-3.5 w-3.5" />新建终端</PxButton>
    </div>
  </section>
</template>

<style scoped>
.task-terminal { background: var(--theme-appPanel); border-top: 1px solid var(--theme-borderDefault); }
.task-terminal.is-maximized { position: absolute; inset: 3.5rem 0 0; z-index: 25; }
.terminal-resizer { position: relative; height: 5px; cursor: ns-resize; }
.terminal-resizer::after { position: absolute; inset: -10px 0; content: ''; }
.terminal-tab { color: var(--theme-textMuted); border-bottom: 2px solid transparent; }
.terminal-tab.is-active { color: var(--theme-accentText); border-bottom-color: var(--theme-accent); background: var(--theme-accentSoft); }
.terminal-state-dot { width: 0.4rem; height: 0.4rem; border-radius: 9999px; background: var(--theme-textMuted); }
.terminal-state-dot.is-running { background: var(--theme-successText); }
.terminal-operation-error { border-bottom: 1px solid color-mix(in srgb, var(--theme-danger) 35%, transparent); }
@media (max-width: 640px) {
  .terminal-header { flex-wrap: wrap; gap: 0; padding: 0 0.5rem 0.25rem; }
  .terminal-tablist { width: 100%; flex: 1 1 100%; min-height: 2.5rem; }
  .terminal-actions { width: 100%; justify-content: flex-end; }
  .terminal-actions :deep(.px-icon-button) { width: 2.75rem; height: 2.75rem; }
  .terminal-tab-close { width: 2.75rem; height: 2.75rem; }
  .terminal-state { min-height: 2.75rem; }
}
</style>
