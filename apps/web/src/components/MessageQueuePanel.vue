<script setup>
import { onBeforeUnmount, ref, watch } from 'vue'
import { createTaskEventSource } from '../lib/taskEventSource.js'
import { v2Api } from '../lib/v2Api.js'
import PxButton from './PxButton.vue'

const props = defineProps({ taskId: { type: String, required: true }, visible: Boolean })
const queue = ref({ paused: false, messages: [] })
const error = ref('')
const editing = ref(null)
const text = ref('')
const saving = ref(false)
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
onBeforeUnmount(() => { version++; stream?.close() })
async function act(operation) {
  saving.value = true
  error.value = ''
  try { queue.value = (await operation()).queue; editing.value = null }
  catch (cause) { error.value = cause.message }
  finally { saving.value = false }
}
function edit(message) {
  editing.value = message
  text.value = message.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
}
function save() {
  const message = editing.value
  const content = [...(text.value.trim() ? [{ type: 'text', text: text.value }] : []), ...message.content.filter(block => block.type !== 'text')]
  return act(() => v2Api.editQueuedMessage(props.taskId, message.id, content, message.revision))
}
</script>

<template>
  <section v-if="queue.messages.length || queue.paused || error" class="queue-panel rounded-sm border border-dashed p-2 text-xs" aria-label="待发消息队列">
    <div class="flex items-center justify-between gap-2">
      <span>待发消息 · {{ queue.messages.length }}<span v-if="queue.paused" class="theme-muted-text"> · 已暂停</span></span>
      <PxButton size="sm" variant="ghost" :disabled="saving" @click="act(() => v2Api.pauseQueue(taskId, !queue.paused))">{{ queue.paused ? '继续发送' : '暂停队列' }}</PxButton>
    </div>
    <p v-if="queue.paused" class="theme-muted-text mb-1">失败或停止后队列会暂停，确认后继续发送。</p>
    <ol class="max-h-40 space-y-1 overflow-y-auto">
      <li v-for="(message, index) in queue.messages" :key="message.id" class="queue-message rounded-sm p-2">
        <div class="flex items-start gap-2">
          <span class="theme-muted-text pt-1">{{ index + 1 }}</span>
          <div class="min-w-0 flex-1">
            <template v-if="editing?.id === message.id">
              <textarea v-model="text" aria-label="编辑待发消息" class="theme-input w-full rounded-sm border p-2" rows="3" />
              <div class="mt-1 flex gap-2"><PxButton size="sm" :loading="saving" @click="save">保存</PxButton><PxButton size="sm" variant="ghost" :disabled="saving" @click="editing = null">取消</PxButton></div>
            </template>
            <p v-else class="whitespace-pre-wrap break-words">{{ message.content.map(block => block.type === 'text' ? block.text : `[附件：${block.name}]`).join('\n') }}</p>
            <p v-if="message.status === 'dispatching'" class="theme-muted-text mt-1" role="status">正在投递…</p>
            <p v-if="message.error" class="theme-muted-text mt-1" role="alert">{{ message.error }}</p>
          </div>
          <div v-if="message.status !== 'dispatching' && editing?.id !== message.id" class="flex shrink-0 gap-1">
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
.queue-panel textarea { background: var(--theme-appPanel); color: var(--theme-textPrimary); border-color: var(--theme-inputBorder); }
.queue-message { background: var(--theme-appPanelMuted); }
</style>
