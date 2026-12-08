<script setup>
import { computed, inject, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { PhCaretLeft, PhCaretRight, PhFileText, PhImageBroken, PhCircleNotch, PhArrowsClockwise, PhX } from '@phosphor-icons/vue'
import { v2Api } from '../lib/v2Api.js'
import { userMessagePresentation } from '../lib/importedMessageText.js'
import { useImageZoom } from '../composables/useImageZoom.js'
import PxButton from './PxButton.vue'
import PxIconButton from './PxIconButton.vue'
import TimelineMarkdown from './TimelineMarkdown.vue'

const props = defineProps({
  content: { type: Array, default: () => [] },
  isDark: { type: Boolean, default: false },
  workspaceCwd: { type: String, default: '' },
  taskId: { type: String, default: '' },
})
const emit = defineEmits(['rendered', 'open-workspace-path'])

const timelineVisible = inject('timelineVisible', ref(true))
const preview = ref(null)
const previewElement = ref(null)
let previousFocus = null
const images = computed(() => attachments.value.filter(block => block.type === 'image'))
const previewIndex = computed(() => images.value.indexOf(preview.value))
const previewLoading = ref(false)
const previewError = ref(false)
const { zoom, offset, resetTransform, handleWheel, startPointer, movePointer, endPointer } = useImageZoom(previewElement, previewLoading, previewError)
const assetUrls = ref({})
const assetStates = ref({})
let assetLoadVersion = 0
let assetLoadController = null
const presentation = computed(() => userMessagePresentation(props.content))
const text = computed(() => presentation.value.text)
const attachments = computed(() => props.content.filter((block) => block.type !== 'text'))
const files = computed(() => attachments.value.filter((block) => block.type === 'file'))

function formatBytes(value) {
  const size = Number(value || 0)
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`
  return `${(size / 1024 / 1024).toFixed(size >= 10 * 1024 * 1024 ? 0 : 1)} MB`
}

function revokeAssetUrls() {
  Object.values(assetUrls.value).forEach((url) => URL.revokeObjectURL(url))
  assetUrls.value = {}
}

function setAssetState(assetId, state) {
  assetStates.value = { ...assetStates.value, [assetId]: state }
}

function removeAssetUrl(assetId) {
  const currentUrl = assetUrls.value[assetId]
  if (currentUrl) URL.revokeObjectURL(currentUrl)
  const nextUrls = { ...assetUrls.value }
  delete nextUrls[assetId]
  assetUrls.value = nextUrls
}

async function loadAsset(block, version = assetLoadVersion) {
  const assetId = String(block?.assetId || '')
  if (!assetId || assetStates.value[assetId] === 'loading') return
  removeAssetUrl(assetId)
  setAssetState(assetId, 'loading')
  try {
    const url = await v2Api.assetObjectUrl(assetId, { signal: assetLoadController?.signal })
    if (version !== assetLoadVersion) {
      URL.revokeObjectURL(url)
      return
    }
    assetUrls.value = { ...assetUrls.value, [assetId]: url }
    setAssetState(assetId, block.type === 'image' ? 'decoding' : 'ready')
  } catch (cause) {
    if (version === assetLoadVersion && cause?.name !== 'AbortError') setAssetState(assetId, 'error')
  }
}

function markImageReady(assetId) {
  if (assetStates.value[assetId] === 'decoding') setAssetState(assetId, 'ready')
}

function markImageError(assetId) {
  removeAssetUrl(assetId)
  setAssetState(assetId, 'error')
}

function handleImageClick(block) {
  const state = assetStates.value[block.assetId]
  if (state === 'error') {
    loadAsset(block)
    return
  }
  if (state !== 'ready') return
  if (!preview.value) previousFocus = document.activeElement
  showPreview(block)
  nextTick(() => previewElement.value?.focus())
}

function showPreview(block) {
  resetTransform()
  preview.value = block
  previewLoading.value = true
  previewError.value = false
}

function movePreview(direction) {
  const index = previewIndex.value + direction
  if (index < 0 || index >= images.value.length) return
  const block = images.value[index]
  showPreview(block)
  if (assetStates.value[block.assetId] === 'error') loadAsset(block)
}

function handlePreviewKey(event) {
  if (!preview.value) return
  if (event.key === 'Tab') {
    const elements = [...(previewElement.value?.querySelectorAll('button:not(:disabled)') || [])]
    const index = elements.indexOf(document.activeElement)
    if ((event.shiftKey && index <= 0) || (!event.shiftKey && index === elements.length - 1)) {
      event.preventDefault()
      elements[event.shiftKey ? elements.length - 1 : 0]?.focus()
    }
    return
  }
  if (!['Escape', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return
  event.preventDefault()
  event.stopImmediatePropagation()
  if (event.key === 'Escape') closePreview()
  else movePreview(event.key === 'ArrowLeft' ? -1 : 1)
}

watch(preview, value => {
  if (value) window.addEventListener('keydown', handlePreviewKey, true)
  else window.removeEventListener('keydown', handlePreviewKey, true)
}, { flush: 'sync' })

watch(() => preview.value && assetStates.value[preview.value.assetId], state => {
  if (state === 'error') {
    previewLoading.value = false
    previewError.value = true
  }
})

watch(timelineVisible, visible => {
  if (!visible) closePreview()
})

function closePreview() {
  resetTransform()
  const wasOpen = Boolean(preview.value)
  preview.value = null
  previewLoading.value = false
  previewError.value = false
  if (wasOpen && timelineVisible.value && previousFocus?.isConnected) previousFocus.focus()
  previousFocus = null
}

watch(attachments, (blocks) => {
  const version = ++assetLoadVersion
  assetLoadController?.abort()
  assetLoadController = new AbortController()
  closePreview()
  revokeAssetUrls()
  assetStates.value = {}
  const uniqueBlocks = [...new Map(blocks.filter((block) => block.assetId).map((block) => [block.assetId, block])).values()]
  uniqueBlocks.forEach((block) => loadAsset(block, version))
}, { immediate: true })

onBeforeUnmount(() => {
  window.removeEventListener('keydown', handlePreviewKey, true)
  assetLoadVersion += 1
  assetLoadController?.abort()
  revokeAssetUrls()
})
</script>

<template>
  <div class="user-message max-w-full rounded-sm px-3 py-2 text-sm">
    <div v-if="images.length" class="flex flex-wrap gap-2">
      <PxButton
        v-for="block in images"
        :key="block.assetId"
        variant="ghost"
        size="md"
        class="message-image relative min-h-0 overflow-hidden rounded-sm border-0 p-0"
        :data-state="assetStates[block.assetId] || 'loading'"
        :disabled="!['ready', 'error'].includes(assetStates[block.assetId])"
        :aria-busy="['loading', 'decoding'].includes(assetStates[block.assetId])"
        :title="assetStates[block.assetId] === 'error' ? `${block.name}，加载失败，点击重试` : block.name"
        @click="handleImageClick(block)"
      >
        <img
          v-if="assetUrls[block.assetId]"
          :src="assetUrls[block.assetId]"
          :alt="block.name"
          class="h-full w-full object-cover transition-opacity duration-200"
          :class="assetStates[block.assetId] === 'ready' ? 'opacity-100' : 'opacity-0'"
          @load="markImageReady(block.assetId)"
          @error="markImageError(block.assetId)"
        />
        <span v-if="['loading', 'decoding'].includes(assetStates[block.assetId])" class="message-image-status absolute inset-0 flex items-center justify-center">
          <PhCircleNotch class="h-4 w-4 animate-spin" />
          <span class="sr-only">正在加载图片</span>
        </span>
        <span v-else-if="assetStates[block.assetId] === 'error'" class="message-image-status absolute inset-0 flex flex-col items-center justify-center gap-1">
          <PhImageBroken class="h-4 w-4" />
          <span class="flex items-center gap-1 text-[10px]"><PhArrowsClockwise class="h-3 w-3" />重试</span>
        </span>
      </PxButton>
    </div>
    <TimelineMarkdown v-if="text" :class="images.length ? 'mt-2' : ''" :text="text" :is-dark="isDark" :workspace-cwd="workspaceCwd" :task-id="taskId" @rendered="emit('rendered')" @open-workspace-path="emit('open-workspace-path', $event)" />
    <div v-if="files.length || presentation.references.length" class="flex flex-wrap gap-2" :class="images.length || text ? 'mt-2' : ''">
      <span v-for="(name, index) in presentation.references" :key="index" class="message-file flex min-w-0 max-w-64 items-center gap-2 rounded-sm px-2 py-1.5 text-xs">
        <PhFileText class="h-4 w-4 shrink-0" /><span class="truncate" :title="name">{{ name }}</span>
      </span>
      <a v-for="block in files" :key="block.assetId" class="message-file flex min-w-0 max-w-64 items-center gap-2 rounded-sm px-2 py-1.5" :href="assetUrls[block.assetId] || undefined" :download="block.name">
        <PhFileText class="h-4 w-4 shrink-0" />
        <span class="min-w-0"><span class="block truncate text-xs font-medium">{{ block.name }}</span><span class="theme-muted-text block text-[10px]">{{ formatBytes(block.size) }}</span></span>
      </a>
    </div>
  </div>

  <Teleport to="body">
  <div v-if="preview" ref="previewElement" role="dialog" aria-modal="true" aria-label="图片预览" tabindex="-1" class="modal-backdrop fixed inset-0 z-[60] flex items-center justify-center overflow-hidden p-4 sm:p-6" @wheel.prevent="handleWheel" @click.self="closePreview">
    <PxIconButton variant="secondary" class="image-preview-overlay__button absolute right-2 top-2 z-10 h-11 w-11 sm:right-4 sm:top-4 sm:h-9 sm:w-9" label="关闭预览" @click="closePreview"><PhX class="h-4 w-4" /></PxIconButton>
    <template v-if="images.length > 1">
      <PxIconButton variant="secondary" class="image-preview-overlay__button absolute left-2 top-1/2 z-10 h-11 w-11 -translate-y-1/2 sm:left-3 sm:h-9 sm:w-9" label="上一张图片" :disabled="previewIndex <= 0" @click="movePreview(-1)"><PhCaretLeft class="h-4 w-4" /></PxIconButton>
      <PxIconButton variant="secondary" class="image-preview-overlay__button absolute right-2 top-1/2 z-10 h-11 w-11 -translate-y-1/2 sm:right-3 sm:h-9 sm:w-9" label="下一张图片" :disabled="previewIndex >= images.length - 1" @click="movePreview(1)"><PhCaretRight class="h-4 w-4" /></PxIconButton>
      <span class="image-preview-overlay__button absolute bottom-2 z-10 rounded-sm px-2 py-1 text-xs sm:bottom-3" aria-live="polite">{{ previewIndex + 1 }} / {{ images.length }}</span>
    </template>
    <div v-if="previewLoading" class="theme-muted-text pointer-events-none absolute inset-0 flex items-center justify-center gap-2 text-xs">
      <PhCircleNotch class="h-4 w-4 animate-spin" />
      <span>正在加载大图</span>
    </div>
    <div v-if="previewError" class="theme-muted-text flex flex-col items-center gap-2 text-xs">
      <PhImageBroken class="h-6 w-6" />
      <span>图片加载失败</span>
    </div>
    <img
      v-if="assetUrls[preview.assetId]"
      :key="preview.assetId"
      v-show="!previewError"
      :src="assetUrls[preview.assetId]"
      :alt="preview.name"
      class="max-h-full max-w-full touch-none select-none object-contain transition-opacity duration-200"
      :style="{ transform: `translate(${offset.x}px, ${offset.y}px) scale(${zoom})`, cursor: zoom > 1 ? 'grab' : 'zoom-in' }"
      draggable="false"
      @pointerdown.prevent="startPointer"
      @pointermove.prevent="movePointer"
      @pointerup="endPointer"
      @pointercancel="endPointer"
      @lostpointercapture="endPointer"
      @dblclick.prevent="resetTransform"
      :class="previewLoading ? 'opacity-0' : 'opacity-100'"
      @load="previewLoading = false"
      @error="previewLoading = false; previewError = true"
    />
  </div>
  </Teleport>
</template>

<style scoped>
.user-message {
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
  word-break: break-word;
  background: var(--theme-promptBg);
  color: var(--theme-promptText);
}
.message-image { width: 112px; height: 84px; background: var(--theme-appPanelInset); transition: background-color 160ms ease, opacity 160ms ease; }
.message-image:disabled { cursor: wait; }
.message-image[data-state='ready'] { cursor: zoom-in; }
.message-image[data-state='error'] { cursor: pointer; }
.message-image-status { color: var(--theme-textMuted); }
.message-file { background: var(--theme-appPanelInset); color: var(--theme-promptText); }
.modal-backdrop { background: var(--theme-modalBackdrop); }
</style>
