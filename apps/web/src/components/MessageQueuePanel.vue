<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { createTaskEventSource } from '../lib/taskEventSource.js'
import { v2Api } from '../lib/v2Api.js'
import PxButton from './PxButton.vue'

const props = defineProps({ taskId: { type: String, required: true }, visible: Boolean })
const emit = defineEmits(['edit-message'])
const queue = ref({ paused: false, messages: [] })
const error = ref('')
const saving = ref(false)
const delayedQueueVisible = ref(false)
const visibleMessages = computed(() => queue.value.messages.filter(message => message.status !== 'dispatching'))
const panelVisible = computed(() => Boolean(error.value || (visibleMessages.value.length && (queue.value.paused || delayedQueueVisible.value))))
let visibilityTimer
let visibilityTimerMode = ''
function clearVisibilityTimer() {
  clearTimeout(visibilityTimer)
  visibilityTimer = null
  visibilityTimerMode = ''
}
watch(() => [visibleMessages.value.length, queue.value.paused, error.value], ([count, paused, message]) => {
  if (paused || message) {
    clearVisibilityTimer()
    delayedQueueVisible.value = true
  } else if (count) {
    if (visibilityTimerMode === 'hide') clearVisibilityTimer()
    if (!delayedQueueVisible.value && !visibilityTimerMode) {
      visibilityTimerMode = 'show'
      visibilityTimer = setTimeout(() => {
        visibilityTimer = null
        visibilityTimerMode = ''
        delayedQueueVisible.value = true
      }, 180)
    }
  } else if (visibilityTimerMode === 'show') {
    clearVisibilityTimer()
  } else if (delayedQueueVisible.value && !visibilityTimerMode) {
    visibilityTimerMode = 'hide'
    visibilityTimer = setTimeout(() => {
      visibilityTimer = null
      visibilityTimerMode = ''
      delayedQueueVisible.value = false
    }, 180)
  }
}, { immediate: true })
let stream
let version = 0
watch(() => [props.taskId, props.visible], async ([taskId, visible]) => {
  const request = ++version
  stream?.close()
  if (!visible) return
  try {
    const result = await v2Api.getTaskQueue(taskId)
    if (request !== version) return
    queue.value = result.queue
    stream = createTaskEventSource(taskId, '', { snapshot: false })
    stream.addEventListener('queue', event => { queue.value = JSON.parse(event.data).queue })
    // 每次连接 ready 后读取快照，补齐断网期间发生的队列变化。
    stream.addEventListener('ready', () => {
      v2Api.getTaskQueue(taskId).then(result => { if (request === version) queue.value = result.queue }).catch(cause => { if (request === version) error.value = cause.message })
    })
  } catch (cause) { if (request === version) error.value = cause.message }
}, { immediate: true })
onBeforeUnmount(() => { version++; clearVisibilityTimer(); stream?.close() })
async function act(operation) {
  saving.value = true
  error.value = ''
  try { queue.value = (await operation()).queue }
  catch (cause) { error.value = cause.message }
  finally { saving.value = false }
}
async function edit(message) {
  saving.value = true
  error.value = ''
  try {
    const result = await v2Api.removeQueuedMessage(props.taskId, message.id)
    queue.value = result.queue
    emit('edit-message', message.content.map(block => ({ ...block })))
  } catch (cause) {
    error.value = cause.message
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <section v-if="panelVisible" class="queue-panel rounded-sm border border-dashed p-2 text-xs" aria-label="待发消息队列">
    <div class="flex items-center justify-between gap-2">
      <span>待发消息 · {{ visibleMessages.length }}<span v-if="queue.paused" class="theme-muted-text"> · 已暂停</span></span>
      <PxButton size="sm" variant="ghost" :disabled="saving" @click="act(() => v2Api.pauseQueue(taskId, !queue.paused))">{{ queue.paused ? '继续发送' : '暂停队列' }}</PxButton>
    </div>
    <p v-if="queue.paused" class="theme-muted-text mb-1">失败或停止后队列会暂停，确认后继续发送。</p>
    <ol class="max-h-40 space-y-1 overflow-y-auto">
      <li v-for="(message, index) in visibleMessages" :key="message.id" class="queue-message rounded-sm p-2">
        <div class="flex items-start gap-2">
          <span class="theme-muted-text pt-1">{{ index + 1 }}</span>
          <div class="min-w-0 flex-1">
            <p class="whitespace-pre-wrap break-words">{{ message.content.map(block => block.type === 'text' ? block.text : `[附件：${block.name}]`).join('\n') }}</p>
            <p v-if="message.status === 'dispatching'" class="theme-muted-text mt-1" role="status">正在投递…</p>
            <p v-if="message.error" class="theme-muted-text mt-1" role="alert">{{ message.error }}</p>
          </div>
          <div v-if="message.status !== 'dispatching'" class="flex shrink-0 gap-1">
            <PxButton size="sm" variant="ghost" :disabled="saving" @click="edit(message)">编辑</PxButton>
            <PxButton size="sm" variant="ghost" :disabled="saving" @click="act(() => v2Api.removeQueuedMessage(taskId, message.id))">删除</PxButton>
          </div>
        </div>
      </li>
    </ol>
    <p v-if="error" class="theme-muted-text mt-1" role="alert">{{ error }}</p>
  </section>
</template>

<style scoped>
.queue-panel { border-color: var(--theme-borderDefault); background: var(--theme-appPanel); color: var(--theme-textPrimary); }
.queue-message { background: var(--theme-appPanelMuted); }
</style>
