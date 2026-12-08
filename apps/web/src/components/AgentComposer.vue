<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { PhBrain, PhStopCircle, PhFileText, PhCircleNotch, PhPaperclip, PhArrowCounterClockwise, PhPaperPlaneTilt, PhX } from '@phosphor-icons/vue'
import { v2Api } from '../lib/v2Api.js'
import PxSelect from './PxSelect.vue'
import PxButton from './PxButton.vue'
import PxIconButton from './PxIconButton.vue'
import { useLayoutPreferences } from '../composables/useLayoutPreferences.js'
import { useSendBehavior } from '../composables/useSendBehavior.js'

const { contentWidthClass } = useLayoutPreferences()

const MAX_FILE_SIZE = 50 * 1024 * 1024
const MAX_ATTACHMENTS = 10
const IMAGE_MIME_TYPES = new Set(['image/gif', 'image/jpeg', 'image/png', 'image/webp'])

const props = defineProps({
  taskId: { type: String, required: true },
  mobile: { type: Boolean, default: false },
  running: { type: Boolean, default: false },
  blockedReason: { type: String, default: '' },
  control: { type: Object, default: null },
  controlLoading: { type: Boolean, default: false },
  settingsLoading: { type: Boolean, default: false },
  onSubmit: { type: Function, required: true },
  onSettingsChange: { type: Function, required: true },
  draftContent: { type: Array, default: () => [] },
})

const emit = defineEmits(['cancel', 'draft-change'])
const textarea = ref(null)
const fileInput = ref(null)
const text = ref('')
const attachments = ref([])
const submitting = ref(false)
const dragging = ref(false)
const preview = ref(null)
const { sendBehavior, sendBehaviorOptions } = useSendBehavior()

const uploading = computed(() => attachments.value.some((item) => item.status === 'uploading'))
const hasComposerContent = computed(() => Boolean(text.value.trim()) || attachments.value.length > 0)
const sendDisabled = computed(() => {
  const hasContent = Boolean(text.value.trim()) || attachments.value.some((item) => item.status === 'ready')
  return !hasContent || uploading.value || submitting.value || Boolean(props.blockedReason)
})
const contextUsage = computed(() => props.control?.contextUsage || null)
const contextPercentage = computed(() => Math.max(0, Math.min(100, Number(contextUsage.value?.percentage || 0))))
const contextCircumference = 2 * Math.PI * 6
const contextProgressStyle = computed(() => ({
  strokeDasharray: contextCircumference,
  strokeDashoffset: contextCircumference * (1 - contextPercentage.value / 100),
}))
const contextUsageTone = computed(() => {
  if (contextPercentage.value > 90) return 'context-progress-danger'
  if (contextPercentage.value >= 70) return 'context-progress-warning'
  return 'context-progress-normal'
})
const contextUsageTitle = computed(() => contextUsage.value
  ? `上下文：已使用 ${Math.round(contextPercentage.value)}%（${contextUsage.value.usedTokens.toLocaleString()} / ${contextUsage.value.maxTokens.toLocaleString()} tokens）`
  : '暂无上下文用量，等待 Agent 上报')
const modelOptions = computed(() => (props.control?.models || []).map((model) => ({ value: model.id, label: model.label })))
const effortOptions = computed(() => (props.control?.reasoningEfforts || []).map((effort) => ({ value: effort.id, label: effort.label })))

function formatBytes(value) {
  const size = Number(value || 0)
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`
  return `${(size / 1024 / 1024).toFixed(size >= 10 * 1024 * 1024 ? 0 : 1)} MB`
}

async function changeSetting(value, key) {
  await props.onSettingsChange({ [key]: value })
}

function resizeTextarea() {
  const element = textarea.value
  if (!element) return
  element.style.height = 'auto'
  const maxHeight = Math.max(160, window.innerHeight * 0.5)
  element.style.height = `${Math.min(element.scrollHeight, maxHeight)}px`
  element.style.overflowY = element.scrollHeight > maxHeight ? 'auto' : 'hidden'
}

function releaseAttachment(item) {
  const controller = item.controller
  item.controller = null
  controller?.abort()
  if (item.objectUrl) URL.revokeObjectURL(item.objectUrl)
}

function draftSnapshot() {
  const content = []
  if (text.value) content.push({ type: 'text', text: text.value })
  for (const item of attachments.value) {
    if (item.status !== 'ready' || !item.asset) continue
    content.push({
      type: IMAGE_MIME_TYPES.has(item.asset.mimeType) ? 'image' : 'file',
      assetId: item.asset.id,
      mimeType: item.asset.mimeType,
      name: item.asset.name,
      size: item.asset.size,
    })
  }
  return content
}

function emitDraftChange() {
  emit('draft-change', draftSnapshot())
}

function restoreDraft(content = []) {
  if (!Array.isArray(content)) return
  attachments.value.forEach(releaseAttachment)
  preview.value = null
  const textBlock = content.find((item) => item.type === 'text')
  text.value = textBlock?.text || ''
  attachments.value = content
    .filter((item) => ['image', 'file'].includes(item.type) && item.assetId)
    .map((item) => ({
      localId: `draft:${item.assetId}`,
      file: { name: item.name, size: item.size, type: item.mimeType },
      objectUrl: '',
      status: 'ready',
      error: '',
      asset: { ...item, id: item.assetId },
      controller: null,
    }))
  nextTick(() => {
    resizeTextarea()
    textarea.value?.focus()
    emitDraftChange()
  })
}

function removeAttachment(item) {
  releaseAttachment(item)
  attachments.value = attachments.value.filter((entry) => entry.localId !== item.localId)
  emitDraftChange()
}

async function uploadAttachment(item) {
  item.controller?.abort()
  const controller = new AbortController()
  item.controller = controller
  item.status = 'uploading'
  item.error = ''
  try {
    const result = await v2Api.uploadTaskAsset(props.taskId, item.file, { signal: controller.signal })
    if (item.controller !== controller) return
    item.asset = result.asset
    item.status = 'ready'
    emitDraftChange()
  } catch (cause) {
    if (cause.name === 'AbortError' || item.controller !== controller) return
    item.status = 'error'
    item.error = cause.message
    emitDraftChange()
  } finally {
    if (item.controller === controller) item.controller = null
  }
}

function addFiles(fileList) {
  const files = [...(fileList || [])]
  const room = Math.max(0, MAX_ATTACHMENTS - attachments.value.length)
  for (const file of files.slice(0, room)) {
    const item = reactive({
      localId: crypto.randomUUID(),
      file,
      objectUrl: file.type.startsWith('image/') ? URL.createObjectURL(file) : '',
      status: file.size > MAX_FILE_SIZE ? 'error' : 'uploading',
      error: file.size > MAX_FILE_SIZE ? '附件不能超过 50 MB。' : '',
      asset: null,
      controller: null,
    })
    attachments.value.push(item)
    if (item.status === 'uploading') uploadAttachment(item)
  }
}

function chooseFiles() {
  fileInput.value?.click()
}

function handleFileInput(event) {
  addFiles(event.target.files)
  event.target.value = ''
}

function handlePaste(event) {
  const files = [...(event.clipboardData?.files || [])]
  if (!files.length) return
  event.preventDefault()
  addFiles(files)
}

function handleDrop(event) {
  dragging.value = false
  const files = [...(event.dataTransfer?.files || [])]
  if (files.length) addFiles(files)
}

function handleKeydown(event) {
  if (event.key === 'Enter' && !props.mobile && !window.matchMedia('(pointer: coarse)').matches && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault()
    submit()
  }
}

async function submit() {
  if (sendDisabled.value) return
  const submittedText = text.value.trim()
  const submittedAttachments = [...attachments.value]
  const content = [
    ...(submittedText ? [{ type: 'text', text: submittedText }] : []),
    ...submittedAttachments.filter((item) => item.status === 'ready').map((item) => ({
      type: IMAGE_MIME_TYPES.has(item.asset.mimeType) ? 'image' : 'file',
      assetId: item.asset.id,
      mimeType: item.asset.mimeType,
      name: item.asset.name,
      size: item.asset.size,
    })),
  ]

  submitting.value = true
  text.value = ''
  attachments.value = []
  await nextTick()
  resizeTextarea()
  try {
    await props.onSubmit(content, props.running ? sendBehavior.value : 'steer')
    submittedAttachments.forEach(releaseAttachment)
  } catch {
    if (!text.value && !attachments.value.length) {
      text.value = submittedText
      attachments.value = submittedAttachments
      await nextTick()
      resizeTextarea()
    } else {
      submittedAttachments.forEach(releaseAttachment)
    }
  } finally {
    submitting.value = false
  }
}

function clearDraft() {
  attachments.value.forEach(releaseAttachment)
  attachments.value = []
  text.value = ''
  preview.value = null
  nextTick(resizeTextarea)
}

watch(text, () => {
  nextTick(resizeTextarea)
  emitDraftChange()
})
watch(() => props.draftContent, (content) => {
  if (!text.value && !attachments.value.length && content?.length) restoreDraft(content)
}, { deep: true, immediate: true })
watch(() => props.taskId, clearDraft)

onMounted(() => {
  resizeTextarea()
  window.addEventListener('resize', resizeTextarea)
})
onBeforeUnmount(() => {
  window.removeEventListener('resize', resizeTextarea)
  attachments.value.forEach(releaseAttachment)
})
defineExpose({ restoreDraft })
</script>

<template>
  <div
    class="composer mx-auto w-full rounded-lg"
    :class="[contentWidthClass, { 'composer-dragging': dragging }]"
    @dragenter.prevent="dragging = true"
    @dragover.prevent="dragging = true"
    @dragleave.self="dragging = false"
    @drop.prevent="handleDrop"
  >
    <div v-if="attachments.length" class="attachment-list flex gap-2 overflow-x-auto p-2">
      <div v-for="item in attachments" :key="item.localId" class="attachment-pill relative flex h-14 min-w-0 max-w-56 shrink-0 items-center gap-2 rounded-sm p-1.5 pr-8">
        <PxButton v-if="item.objectUrl" variant="ghost" size="sm" class="attachment-preview h-10 w-10 min-h-0 shrink-0 overflow-hidden rounded-sm border-0 p-0" title="预览图片" @click="preview = item">
          <img :src="item.objectUrl" :alt="item.file.name" class="h-full w-full object-cover" />
        </PxButton>
        <div v-else class="attachment-file flex h-10 w-10 shrink-0 items-center justify-center rounded-sm"><PhFileText class="h-4 w-4" /></div>
        <div class="min-w-0">
          <div class="truncate text-xs font-medium">{{ item.file.name }}</div>
          <div v-if="item.status === 'error'" class="attachment-error truncate text-[10px]" :title="item.error">{{ item.error }}</div>
          <div v-else class="theme-muted-text flex items-center gap-1 text-[10px]">
            <PhCircleNotch v-if="item.status === 'uploading'" class="h-3 w-3 animate-spin" />
            <span>{{ item.status === 'uploading' ? '上传中' : formatBytes(item.asset?.size || item.file.size) }}</span>
          </div>
        </div>
        <PxIconButton v-if="item.status === 'error' && item.file.size <= MAX_FILE_SIZE" class="attachment-action absolute right-1 top-1 h-6 w-6" label="重试" @click="uploadAttachment(item)"><PhArrowCounterClockwise class="h-3 w-3" /></PxIconButton>
        <PxIconButton variant="danger" class="attachment-action absolute bottom-1 right-1 h-6 w-6" label="移除附件" @click="removeAttachment(item)"><PhX class="h-3 w-3" /></PxIconButton>
      </div>
    </div>

    <textarea
      ref="textarea"
      v-model="text"
      class="composer-input block w-full resize-none bg-transparent px-3 pb-1 pt-3 text-sm leading-6 outline-none"
      rows="1"
      enterkeyhint="enter"
      placeholder="向 Agent 发送消息"
      @keydown="handleKeydown"
      @paste="handlePaste"
    />

    <div class="composer-toolbar flex min-h-11 flex-wrap items-center justify-between gap-2 px-2 pb-2 pt-1">
      <div class="composer-controls flex min-w-0 flex-1 items-center gap-1">
        <input ref="fileInput" class="hidden" type="file" multiple @change="handleFileInput" />
        <PxIconButton class="composer-control-button h-7 w-7" label="添加图片或文件" :disabled="attachments.length >= MAX_ATTACHMENTS" @click="chooseFiles"><PhPaperclip class="h-4 w-4" /></PxIconButton>
        <span v-if="dragging" class="theme-muted-text text-[10px]">松开以添加附件</span>
        <span v-if="controlLoading && !control" role="status" class="theme-muted-text flex items-center gap-1 text-xs">
          <PhCircleNotch class="h-3.5 w-3.5 shrink-0 animate-spin" />正在加载模型与强度
        </span>
        <div v-if="control?.models?.length" class="composer-select-wrap model-select min-w-0 rounded-full">
          <PxSelect
            :model-value="control.currentModelId"
            :options="modelOptions"
            size="sm"
            tone="pill"
            aria-label="模型"
            :disabled="running || settingsLoading"
            @update:model-value="changeSetting($event, 'modelId')"
          />
        </div>
        <div v-if="control?.reasoningEfforts?.length" class="composer-select-wrap effort-control relative min-w-0 rounded-full">
          <PhBrain class="theme-muted-text pointer-events-none absolute left-1.5 top-1/2 z-[1] h-3.5 w-3.5 -translate-y-1/2" />
          <PxSelect
            class="effort-select"
            :model-value="control.currentReasoningEffort"
            :options="effortOptions"
            size="sm"
            tone="pill"
            aria-label="思考强度"
            :disabled="running || settingsLoading"
            @update:model-value="changeSetting($event, 'reasoningEffort')"
          />
        </div>
        <PhCircleNotch v-if="settingsLoading" class="theme-muted-text h-3.5 w-3.5 shrink-0 animate-spin" />
      </div>
      <div class="composer-actions flex h-11 shrink-0 items-center gap-2">
        <div
          v-if="control"
          class="context-usage flex h-7 w-7 items-center justify-center rounded-full"
          :title="contextUsageTitle"
          :aria-label="contextUsage ? `上下文窗口已使用 ${Math.round(contextPercentage)}%` : '暂无上下文窗口使用量'"
          role="img"
        >
          <svg class="context-ring h-4 w-4" viewBox="0 0 16 16" aria-hidden="true">
            <circle class="context-ring-track" cx="8" cy="8" r="6" fill="none" stroke-width="2" />
            <circle v-if="contextUsage" class="context-ring-progress" :class="contextUsageTone" cx="8" cy="8" r="6" fill="none" stroke-width="2" stroke-linecap="round" :style="contextProgressStyle" />
          </svg>
        </div>
        <PxIconButton
          v-if="hasComposerContent"
          class="composer-send-button h-9 w-9"
          :label="blockedReason || '发送'"
          :disabled="sendDisabled"
          @click="submit"
        >
          <PhCircleNotch v-if="submitting" class="h-4 w-4 animate-spin" />
          <PhPaperPlaneTilt v-else class="h-4 w-4" />
        </PxIconButton>
        <PxIconButton
          v-else-if="running"
          class="h-8 w-8"
          label="停止"
          @click="emit('cancel')"
        >
          <PhStopCircle class="h-4 w-4" />
        </PxIconButton>
      </div>
    </div>
  </div>

  <div v-if="preview" class="modal-backdrop fixed inset-0 z-[60] flex items-center justify-center p-6" @click.self="preview = null">
    <PxIconButton variant="secondary" class="image-preview-overlay__button absolute right-2 top-2 h-11 w-11 sm:right-4 sm:top-4 sm:h-9 sm:w-9" label="关闭预览" @click="preview = null"><PhX class="h-4 w-4" /></PxIconButton>
    <img :src="preview.objectUrl" :alt="preview.file.name" class="max-h-full max-w-full object-contain" />
  </div>
</template>

<style scoped>
.composer { border: 1px solid var(--theme-inputBorder); background: var(--theme-appPanelStrong); box-shadow: 0 1px 4px color-mix(in srgb, var(--theme-textPrimary) 10%, transparent); }
.composer-dragging { border-color: var(--theme-primaryBorder); box-shadow: 0 0 0 2px color-mix(in srgb, var(--theme-primaryBorder) 35%, transparent); }
.attachment-pill { background: var(--theme-appPanelInset); }
.attachment-preview, .attachment-file { background: var(--theme-appPanelMuted); color: var(--theme-textMuted); }
.attachment-action { display: flex; align-items: center; justify-content: center; color: var(--theme-textMuted); }
.attachment-action:hover { color: var(--theme-dangerText); }
.attachment-error { color: var(--theme-dangerText); }
.composer-input { min-height: 46px; }
.composer-input::placeholder { color: var(--theme-textMuted); }
.composer-control-button { display: inline-flex; flex: 0 0 auto; align-items: center; justify-content: center; border-radius: 9999px; color: var(--theme-textMuted); transition: background-color 120ms ease, color 120ms ease; }
.composer-control-button:hover:not(:disabled), .composer-select-wrap:hover, .effort-control:hover { background: var(--theme-appPanelMuted); }
.composer-control-button:disabled { cursor: not-allowed; opacity: 0.5; }
.composer-send-button { border: 1px solid var(--theme-primaryBorder); border-radius: 9999px; background: var(--theme-primaryBg); color: var(--theme-primaryText); }
.composer-send-button:hover:not(:disabled) { border-color: var(--theme-primaryBorder); background: var(--theme-primaryHover); color: var(--theme-primaryText); }
.composer-send-button:disabled { border-color: color-mix(in srgb, var(--theme-primaryBorder) 42%, var(--theme-borderDefault)); background: color-mix(in srgb, var(--theme-primaryBg) 18%, var(--theme-appPanel)); color: var(--theme-textMuted); }
.composer-select-wrap :deep(.px-select-trigger) { min-height: 1.75rem; border-color: transparent; background: transparent; color: var(--theme-textMuted); }
.composer-select-wrap :deep(.px-select-trigger:hover:not(:disabled)), .composer-select-wrap :deep(.px-select-trigger:focus-visible) { border-color: transparent; background: transparent; }
.effort-select :deep(.px-select-trigger) { padding-left: 2rem; }
.model-select { width: max-content; max-width: 100%; flex: 0 1 auto; }
.model-select :deep(.px-select) { width: max-content; max-width: 100%; }
.model-select :deep(.px-select-trigger) { width: max-content; min-width: 7.5rem; max-width: 100%; }
.model-select :deep(.px-select-trigger > span) { overflow: visible; text-overflow: clip; white-space: nowrap; }
.context-usage { color: var(--theme-textMuted); }
.context-ring { transform: rotate(-90deg); }
.context-ring-track { stroke: var(--theme-borderStrong); }
.context-ring-progress { transition: stroke-dashoffset 180ms ease; }
.context-progress-normal { stroke: var(--theme-accent); }
.context-progress-warning { stroke: var(--theme-warning); }
.context-progress-danger { stroke: var(--theme-danger); }
.modal-backdrop { background: var(--theme-modalBackdrop); }
@media (max-width: 640px) {
  .composer-input { min-height: 38px; padding-top: 0.5rem; }
  .composer-toolbar { flex-wrap: nowrap; }
  .composer-controls { flex-basis: auto; }
  .model-select { width: max-content; max-width: 100%; flex: 0 1 auto; }
  .model-select :deep(.px-select-trigger) { width: max-content; min-width: 0; max-width: 100%; }
  .model-select :deep(.px-select) { width: max-content; max-width: 100%; }
  .model-select :deep(.px-select-trigger > span) { overflow: hidden; text-overflow: ellipsis; }
  .effort-control { flex: 0 0 auto; }
  .composer-actions { gap: 0.25rem; margin-left: auto; }
}
@media (max-width: 720px) {
  /* iPhone 对小于 16px 的输入框自动放大页面。 */
  .composer-input { font-size: 16px; }
  .composer-toolbar { min-height: 52px; padding-inline: 0.5rem; }
  .composer-control-button,
  .composer-actions :deep(.px-icon-button) { width: 44px; height: 44px; }
  .composer-select-wrap :deep(.px-select-trigger) { min-height: 44px; }
  .context-usage { width: 32px; height: 32px; }
  .composer-actions { gap: 0.25rem; }
  .composer-actions :deep(.composer-send-button) { width: 36px; height: 36px; }
}
</style>
