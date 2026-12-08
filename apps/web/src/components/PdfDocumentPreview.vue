<script setup>
import { nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { PhArrowsClockwise, PhCircleNotch, PhFilePdf } from '@phosphor-icons/vue'
import * as pdfjs from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl

const props = defineProps({ src: { type: String, required: true } })
const container = ref(null)
const pageCount = ref(0)
const loading = ref(true)
const error = ref('')
const pages = ref([])
const retryVersion = ref(0)
let documentTask = null
let documentProxy = null
let resizeObserver = null
let renderVersion = 0
let renderTasks = []

async function renderPages(version) {
  renderTasks.forEach(task => task.cancel())
  renderTasks = []
  await nextTick()
  if (!documentProxy || version !== renderVersion || !container.value) return
  const availableWidth = Math.max(1, container.value.clientWidth - 32)
  for (let index = 0; index < pageCount.value; index += 1) {
    if (version !== renderVersion) return
    const page = await documentProxy.getPage(index + 1)
    if (version !== renderVersion) return
    const baseViewport = page.getViewport({ scale: 1 })
    const viewport = page.getViewport({ scale: Math.min(2, availableWidth / baseViewport.width) })
    const canvas = pages.value[index]
    if (!canvas) continue
    const context = canvas.getContext('2d', { alpha: false })
    canvas.width = Math.floor(viewport.width * window.devicePixelRatio)
    canvas.height = Math.floor(viewport.height * window.devicePixelRatio)
    canvas.style.width = `${Math.floor(viewport.width)}px`
    canvas.style.height = `${Math.floor(viewport.height)}px`
    const task = page.render({ canvasContext: context, viewport, transform: [window.devicePixelRatio, 0, 0, window.devicePixelRatio, 0, 0] })
    renderTasks.push(task)
    try {
      await task.promise
    } catch (cause) {
      if (version === renderVersion && cause?.name !== 'RenderingCancelledException') throw cause
      return
    }
  }
}

async function loadDocument(src) {
  const version = ++renderVersion
  loading.value = true
  error.value = ''
  pageCount.value = 0
  pages.value = []
  renderTasks.forEach(task => task.cancel())
  renderTasks = []
  documentProxy = null
  if (documentTask) void documentTask.destroy()
  documentTask = null
  if (!src) {
    loading.value = false
    error.value = 'PDF 地址不可用。'
    return
  }
  try {
    documentTask = pdfjs.getDocument({ url: src })
    documentProxy = await documentTask.promise
    if (version !== renderVersion) return
    pageCount.value = documentProxy.numPages
    loading.value = false
    await renderPages(version)
  } catch {
    if (version === renderVersion) {
      error.value = 'PDF 加载失败，文件可能已损坏或格式不受支持。'
      loading.value = false
    }
  }
}

watch(() => [props.src, retryVersion.value], ([src]) => loadDocument(src), { immediate: true })

watch(container, element => {
  resizeObserver?.disconnect()
  if (!element) return
  resizeObserver = new ResizeObserver(() => void renderPages(renderVersion).catch(() => {}))
  resizeObserver.observe(element)
})

onBeforeUnmount(() => {
  renderVersion += 1
  resizeObserver?.disconnect()
  renderTasks.forEach(task => task.cancel())
  if (documentTask) void documentTask.destroy()
})
</script>

<template>
  <div ref="container" class="pdf-document-preview h-full overflow-auto px-3 py-4 sm:px-4" :aria-busy="loading">
    <div v-if="loading" class="pdf-preview-state" role="status" aria-label="正在加载 PDF">
      <PhCircleNotch class="h-5 w-5 animate-spin" aria-hidden="true" />
      <span>正在加载 PDF</span>
    </div>
    <div v-else-if="error" class="pdf-preview-state pdf-preview-error" role="alert">
      <PhFilePdf class="h-7 w-7" aria-hidden="true" />
      <span>{{ error }}</span>
      <button type="button" class="tool-button inline-flex min-h-11 items-center gap-2 rounded-sm px-3 text-xs" @click="retryVersion += 1">
        <PhArrowsClockwise class="h-3.5 w-3.5" aria-hidden="true" />重新加载
      </button>
    </div>
    <div v-else class="mx-auto flex max-w-full flex-col items-center gap-4">
      <canvas v-for="page in pageCount" :key="page" :ref="element => { pages[page - 1] = element }" class="pdf-preview-page max-w-full bg-white" role="img" :aria-label="`PDF 第 ${page} 页，共 ${pageCount} 页`" />
    </div>
  </div>
</template>

<style scoped>
.pdf-document-preview {
  background: var(--theme-appPanelMuted);
}

.pdf-preview-state {
  display: flex;
  min-height: min(16rem, 45vh);
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 0.75rem;
  padding: 1.5rem;
  color: var(--theme-textMuted);
  text-align: center;
  font-size: 0.75rem;
}

.pdf-preview-error {
  color: var(--theme-dangerText);
}

.pdf-preview-page {
  box-shadow: 0 2px 10px color-mix(in srgb, var(--theme-textPrimary) 12%, transparent);
}
</style>
