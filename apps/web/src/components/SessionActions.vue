<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { PhChartBar, PhArrowsLeftRight, PhCircleNotch } from '@phosphor-icons/vue'
import { v2Api } from '../lib/v2Api.js'
import { createTaskEventSource } from '../lib/taskEventSource.js'
import PxDialog from './PxDialog.vue'
import PxButton from './PxButton.vue'
import PxIconButton from './PxIconButton.vue'
import PxSelect from './PxSelect.vue'

const props = defineProps({ taskId: String, providerId: String, busy: Boolean, visible: Boolean, showButtons: { type: Boolean, default: true } })
const emit = defineEmits(['changed'])
const dialog = ref('')
const loading = ref(false)
const submitting = ref(false)
const error = ref('')
const usage = ref(null)
const providers = ref([])
const target = ref('')
const text = ref('')
const partial = ref(false)
const contextPreview = ref('')
const contextItems = ref(0)
const created = ref(null)
const handoffId = ref('')
const providerOptions = computed(() => providers.value.filter(provider => provider.id !== props.providerId).map(provider => ({ value: provider.id, label: provider.label })))
const metricLabels = { inputTokens: '输入 Tokens', outputTokens: '输出 Tokens', cacheReadTokens: '缓存读取 Tokens', cacheWriteTokens: '缓存写入 Tokens', costUsd: '费用（USD）' }
const format = (value, key = '') => value === null || value === undefined ? '未提供' : key === 'costUsd' ? `$${value.toFixed(4)}` : value.toLocaleString('zh-CN')
const time = value => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '未提供'
let stream
let version = 0
async function loadUsage({ forceRefresh = false } = {}) {
  const request = ++version
  loading.value = true
  error.value = ''
  try {
    const result = await v2Api.getTaskUsage(props.taskId, { forceRefresh })
    if (request === version) usage.value = result.usage
  } catch (cause) { if (request === version) error.value = cause.message }
  finally { if (request === version) loading.value = false }
}
async function showHandoff() {
  dialog.value = 'handoff'
  loading.value = true
  error.value = ''
  created.value = null
  text.value = '请接续当前会话，先核对当前进展，再继续处理尚未完成的事项。'
  contextPreview.value = ''
  contextItems.value = 0
  handoffId.value = crypto.randomUUID()
  const request = ++version
  try {
    const [history, list] = await Promise.all([v2Api.getHandoff(props.taskId), v2Api.listProviders()])
    if (request !== version) return
    text.value = history.text || text.value
    contextPreview.value = history.context || ''
    contextItems.value = history.summary?.includedItems || 0
    partial.value = history.partial
    providers.value = list.providers
    target.value = providerOptions.value[0]?.value || ''
  } catch (cause) { if (request === version) error.value = cause.message }
  finally { if (request === version) loading.value = false }
}
async function handoff() {
  submitting.value = true
  error.value = ''
  try {
    const result = await v2Api.handoffTask(props.taskId, { providerId: target.value, text: text.value, clientMessageId: handoffId.value })
    created.value = result.task
    emit('changed')
    dialog.value = ''
  } catch (cause) { error.value = cause.message }
  finally { submitting.value = false }
}
watch(() => [dialog.value, props.visible], ([value, visible]) => {
  stream?.close()
  if (value !== 'usage' || !visible) return
  loadUsage()
  stream = createTaskEventSource(props.taskId, '', { snapshot: false })
  stream.addEventListener('usage', () => { if (!loading.value) loadUsage() })
  stream.addEventListener('turn', event => {
    if (['completed', 'failed', 'canceled'].includes(JSON.parse(event.data).turn.status) && !loading.value) loadUsage()
  })
})
function close() { if (!submitting.value) { dialog.value = ''; version++; loading.value = false } }
onBeforeUnmount(() => { version++; stream?.close() })
defineExpose({ openUsage: () => { dialog.value = 'usage' }, openHandoff: showHandoff })
</script>

<template>
  <div v-if="showButtons" class="flex shrink-0 items-center">
    <PxIconButton class="h-8 w-8" label="用量与额度" @click="dialog = 'usage'"><PhChartBar class="h-4 w-4" /></PxIconButton>
    <PxIconButton class="h-8 w-8" label="切换 Agent" :disabled="busy" @click="showHandoff"><PhArrowsLeftRight class="h-4 w-4" /></PxIconButton>
  </div>
  <PxDialog :open="Boolean(dialog)" panel-class="w-full max-h-[calc(100dvh-2rem)] sm:max-h-[calc(100dvh-3rem)] sm:max-w-2xl" header-class="shrink-0 px-4 py-4 sm:px-5" body-class="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 sm:p-5" :close-disabled="submitting" @close="close">
    <template #title>{{ dialog === 'usage' ? '用量与额度' : '切换 Agent' }}</template>
    <p v-if="error" class="theme-status-danger mb-3 rounded-sm px-3 py-2 text-xs leading-5" role="alert">{{ error }}</p>
    <p v-if="loading && !usage" class="theme-muted-text flex items-center gap-2 py-6 text-sm" role="status"><PhCircleNotch class="h-4 w-4 animate-spin" aria-hidden="true" />正在读取数据…</p>
    <template v-if="dialog === 'usage'">
      <div class="mb-3 flex items-center justify-between gap-2"><span class="theme-muted-text text-xs">{{ usage?.providerId || providerId }} · 当前会话</span><PxButton size="sm" :loading="loading" @click="loadUsage({ forceRefresh: true })">刷新</PxButton></div>
      <template v-if="usage">
        <div class="grid grid-cols-2 gap-2 sm:grid-cols-3">
          <div v-for="(label, key) in metricLabels" :key="key" class="metric rounded-md border p-3"><p class="theme-muted-text text-xs">{{ label }}</p><p class="mt-1 text-base font-semibold">{{ format(usage.totals[key], key) }}</p><p v-if="usage.coverage && usage.coverage[key] > 0 && usage.coverage[key] < usage.turnCount" class="theme-muted-text mt-1 text-[10px]">已上报小计 · {{ usage.coverage[key] }}/{{ usage.turnCount }} 轮</p></div>
          <div class="metric rounded-md border p-3"><p class="theme-muted-text text-xs">上下文占用</p><p class="mt-1 text-base font-semibold">{{ usage.context ? `${Math.round(usage.context.percentage)}%` : '未提供' }}</p></div>
        </div>
        <p class="theme-muted-text mt-2 text-xs">共 {{ usage.turnCount }} 轮，{{ usage.reportedTurns }} 轮上报用量。统计仅覆盖已上报数据；缓存口径由 Provider 决定，费用不等同订阅账单。</p>
        <div class="mt-5 flex items-center justify-between gap-2"><h3 class="text-sm font-semibold">账户额度</h3><span class="theme-muted-text text-[11px]">缓存 60 秒</span></div>
        <p class="theme-muted-text mt-1 text-xs">{{ usage.quota.message || (usage.quota.status === 'available' ? '整个 CLI 登录账户共享，与本会话用量独立。' : '此账户暂未提供可用的额度数据。') }}</p>
        <div v-for="window in usage.quota.windows" :key="window.label" class="mt-3">
          <div class="flex items-center justify-between gap-2 text-xs"><span>{{ window.label }}</span><span>已用 {{ Math.round(window.usedPercent) }}%</span></div>
          <progress class="quota-progress mt-1 h-2 w-full" max="100" :value="window.usedPercent" :aria-label="window.label" />
          <p v-if="window.resetsAt" class="theme-muted-text mt-1 text-[11px]">重置：{{ time(window.resetsAt) }}</p>
        </div>
        <p v-if="usage.quota.credits" class="mt-3 text-xs">点数余额：{{ usage.quota.credits.unlimited ? '不限额' : usage.quota.credits.balance || '未提供' }}</p>
        <p v-if="usage.quota.stale" class="theme-muted-text mt-2 text-xs">刷新失败，当前展示上次成功数据。</p>
        <p class="theme-muted-text mt-2 text-[11px]">额度更新：{{ time(usage.quota.updatedAt) }}</p>
        <details class="mt-5 text-xs"><summary class="cursor-pointer">最近轮次明细（最多 50 轮）</summary>
          <div class="mt-2 overflow-x-auto"><table class="w-full text-left"><thead><tr><th class="p-2">时间</th><th class="p-2">耗时</th><th class="p-2">输入</th><th class="p-2">输出</th><th class="p-2">费用</th></tr></thead><tbody><tr v-for="turn in usage.turns" :key="turn.id"><td class="whitespace-nowrap p-2">{{ time(turn.createdAt) }}</td><td class="p-2">{{ turn.durationMs === null ? '—' : `${(turn.durationMs / 1000).toFixed(1)}s` }}</td><td class="p-2">{{ format(turn.inputTokens) }}</td><td class="p-2">{{ format(turn.outputTokens) }}</td><td class="p-2">{{ format(turn.costUsd, 'costUsd') }}</td></tr></tbody></table></div>
        </details>
      </template>
      <div v-else-if="!loading && !error" class="theme-empty-state rounded-md border border-dashed px-4 py-8 text-center text-xs leading-5" role="status">暂时没有可展示的用量数据，刷新后再试。</div>
    </template>
    <template v-else-if="dialog === 'handoff' && !loading">
      <template v-if="created"><p class="text-sm">已在当前会话切换 Agent。</p></template>
      <template v-else>
        <p class="theme-muted-text mb-3 text-xs">在当前会话内切换 Agent，保留历史、附件和工作目录。最近历史会自动交给新 Agent；可直接继续当前任务，也可修改下面的指令。</p>
        <label class="mb-1 block text-xs">目标 Agent</label><PxSelect v-model="target" :options="providerOptions" aria-label="目标 Agent" />
        <p v-if="partial" class="theme-muted-text mt-2 text-xs">历史较长，已截取最近内容，请补充必要背景。</p>
        <details v-if="contextPreview" class="theme-muted-text mt-3 text-xs">
          <summary class="cursor-pointer">历史上下文预览 · {{ contextItems }} 条，将自动带入</summary>
          <pre class="context-preview mt-2 max-h-40 overflow-y-auto overscroll-contain whitespace-pre-wrap break-words rounded-sm border p-2 font-sans text-xs">{{ contextPreview }}</pre>
        </details>
        <label class="mb-1 mt-3 block text-xs" for="handoff-context">切换后的指令</label>
        <textarea id="handoff-context" v-model="text" class="handoff-input w-full rounded-sm border p-3 text-xs" rows="4" maxlength="100000" />
        <div class="mt-3 flex justify-end"><PxButton variant="primary" :loading="submitting" :disabled="busy || !target || !text.trim()" @click="handoff">切换并发送</PxButton></div>
      </template>
    </template>
  </PxDialog>
</template>

<style scoped>
.context-preview { border-color: var(--theme-borderDefault); background: var(--theme-appPanelMuted); color: var(--theme-textSecondary); }
.metric { border-color: var(--theme-borderDefault); background: var(--theme-appPanelMuted); }
.handoff-input { border-color: var(--theme-inputBorder); background: var(--theme-inputBg, var(--theme-appPanel)); color: var(--theme-textPrimary); }
.quota-progress { accent-color: var(--theme-accent); }
</style>
