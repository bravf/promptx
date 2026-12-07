<script setup>
import { nextTick, onBeforeUnmount, ref, watch } from 'vue'
import * as pdfjs from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl

const props = defineProps({ src: { type: String, required: true } })
const container = ref(null)
const pageCount = ref(0)
const loading = ref(true)
const error = ref('')
const pages = ref([])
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
  renderTasks.forEach(task => task.cancel())
  renderTasks = []
  documentProxy = null
  if (documentTask) void documentTask.destroy()
  documentTask = null
  if (!src) return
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

watch(() => props.src, loadDocument, { immediate: true })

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
  <div ref="container" class="pdf-document-preview h-full overflow-auto px-4 py-4">
    <div v-if="loading" class="theme-muted-text py-8 text-center text-xs">PDF 加载中</div>
    <div v-else-if="error" class="theme-muted-text py-8 text-center text-xs">{{ error }}</div>
    <div v-else class="mx-auto flex max-w-full flex-col items-center gap-4">
      <canvas v-for="page in pageCount" :key="page" :ref="element => { pages[page - 1] = element }" class="max-w-full bg-white shadow-sm" :aria-label="`第 ${page} 页`" />
    </div>
  </div>
</template>

<style scoped>
.pdf-document-preview {
  background: var(--theme-appPanelMuted);
}
</style>
