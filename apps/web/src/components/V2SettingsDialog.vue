<script setup>
import { computed, ref, watch } from 'vue'
import { PhArchive, PhCheck, PhCopy, PhInfo, PhCircleNotch, PhPalette, PhBroadcast, PhArrowsClockwise, PhArrowCounterClockwise, PhSlidersHorizontal, PhX } from '@phosphor-icons/vue'
import QRCode from 'qrcode'
import DialogShell from './DialogShell.vue'
import InlineSettingsPanel from './InlineSettingsPanel.vue'
import ConfirmDialog from './ConfirmDialog.vue'
import ThemeToggle from './ThemeToggle.vue'
import PxButton from './PxButton.vue'
import PxIconButton from './PxIconButton.vue'
import { v2Api } from '../lib/v2Api.js'
import { writeClipboardText } from '../lib/clipboard.js'
import { useToolPreferences } from '../composables/useToolPreferences.js'
import { useLayoutPreferences } from '../composables/useLayoutPreferences.js'
import { useSendBehavior } from '../composables/useSendBehavior.js'
import PxSelect from './PxSelect.vue'
import { isRemoteTransport } from '../lib/transport.js'
import ArchivedTasksSettings from './ArchivedTasksSettings.vue'

const props = defineProps({
  embedded: { type: Boolean, default: false },
  open: {
    type: Boolean,
    default: false,
  },
})

const emit = defineEmits(['close', 'changed'])
const activeSection = ref('appearance')
const { contentWidth, setContentWidth, userMessagePosition, setUserMessagePosition } = useLayoutPreferences()
const messagePositionOptions = [
  { value: 'right', label: '右侧', description: '用户消息靠右，保持聊天布局。' },
  { value: 'left', label: '左侧', description: '用户消息和回复靠左，头像与正文沿同一方向排列。' },
]
const layoutOptions = [
  { value: 'fixed', label: '固定宽度', description: '正文居中，保持当前阅读宽度。' },
  { value: 'full', label: '铺满', description: '使用当前分栏的可用宽度，保留必要的左右留白。' },
]
const { autoExpand, setAutoExpand } = useToolPreferences()
const { sendBehavior, setSendBehavior, sendBehaviorOptions } = useSendBehavior()
const remoteTransport = isRemoteTransport()
const relayLoading = ref(false)
const relaySaving = ref(false)
const relayError = ref('')
const relayData = ref(null)
const relayForm = ref({ enabled: false, relayUrl: '', appUrl: '' })
const pairingQr = ref('')
const copied = ref(false)
const confirmReset = ref(false)

const sections = [
  { id: 'appearance', label: '外观', icon: PhPalette },
  { id: 'layout', label: '布局', icon: PhSlidersHorizontal },
  ...(!remoteTransport ? [{ id: 'timeline', label: '执行过程', icon: PhSlidersHorizontal }] : []),
  { id: 'archive', label: '归档', icon: PhArchive },
  { id: 'remote', label: '远程访问', icon: PhBroadcast },
  { id: 'about', label: '关于', icon: PhInfo },
]

const relayStatusLabel = computed(() => {
  if (!relayForm.value.enabled) return '已关闭'
  return relayData.value?.relay?.connected ? '已连接' : '连接中'
})

async function updateQr(url = '') {
  pairingQr.value = url ? await QRCode.toDataURL(url, { width: 224, margin: 1, errorCorrectionLevel: 'M' }) : ''
}

async function loadRelay() {
  relayLoading.value = true
  relayError.value = ''
  try {
    relayData.value = await v2Api.getRelayConfig()
    relayForm.value = { ...relayData.value.config }
    await updateQr(relayData.value.pairing?.url)
  } catch (error) {
    relayError.value = error.message
  } finally {
    relayLoading.value = false
  }
}

async function saveRelay() {
  if (relaySaving.value) return
  relaySaving.value = true
  relayError.value = ''
  try {
    relayData.value = await v2Api.updateRelayConfig(relayForm.value)
    relayForm.value = { ...relayData.value.config }
    await updateQr(relayData.value.pairing?.url)
  } catch (error) {
    relayError.value = error.message
  } finally {
    relaySaving.value = false
  }
}

async function showPairing() {
  relayError.value = ''
  try {
    const { pairing } = await v2Api.getRelayPairing()
    relayData.value.pairing = pairing
    await updateQr(pairing.url)
  } catch (error) { relayError.value = error.message }
}

async function copyPairingUrl() {
  const url = relayData.value?.pairing?.url
  if (!url) return
  relayError.value = ''
  try {
    await writeClipboardText(url)
    copied.value = true
    setTimeout(() => { copied.value = false }, 1500)
  } catch {
    copied.value = false
    relayError.value = '复制链接失败，请长按链接手动复制。'
  }
}

async function reconnectRelay() {
  relayLoading.value = true
  relayError.value = ''
  try {
    relayData.value = await v2Api.reconnectRelay()
  } catch (error) {
    relayError.value = error.message
  } finally {
    relayLoading.value = false
    setTimeout(loadRelay, 800)
  }
}

async function resetIdentity() {
  confirmReset.value = false
  relayLoading.value = true
  relayError.value = ''
  try {
    relayData.value = await v2Api.resetRelayIdentity()
    relayForm.value = { ...relayData.value.config }
    await updateQr(relayData.value.pairing?.url)
  } catch (error) {
    relayError.value = error.message
  } finally {
    relayLoading.value = false
  }
}

watch(
  () => props.open,
  (open) => {
    if (open) {
      activeSection.value = 'appearance'
      loadRelay()
    }
  },
  { immediate: true }
)
</script>

<template>
  <component
    :is="embedded ? InlineSettingsPanel : DialogShell"
    :open="open"
    :show-close="false"
    :stack-level="2"
    panel-class="v2-settings-panel h-[100dvh] max-w-none sm:h-[min(88vh,760px)] sm:max-w-4xl"
    header-class="v2-settings-header h-14 px-4 sm:px-5"
    body-class="v2-settings-body flex min-h-0 flex-1 flex-col sm:flex-row"
    @close="emit('close')"
  >
    <template #title>
      <div class="flex h-full items-center justify-between gap-4">
        <h2 class="theme-heading flex min-w-0 items-center gap-2 text-sm font-semibold">
          <PhSlidersHorizontal class="h-4 w-4 shrink-0" />
          <span>设置</span>
        </h2>
        <PxIconButton v-if="!embedded" class="h-8 w-8 shrink-0" label="关闭设置" @click="emit('close')"><PhX class="h-4 w-4" /></PxIconButton>
      </div>
    </template>

    <aside class="v2-settings-nav shrink-0 px-2 py-2 sm:w-52 sm:px-3 sm:py-4">
      <nav class="flex gap-1 overflow-x-auto sm:flex-col sm:overflow-visible">
        <button
          v-for="section in sections"
          :key="section.id"
          type="button"
          class="v2-settings-nav-item flex min-h-11 shrink-0 items-center justify-start gap-2 rounded-sm border-0 px-3 text-left text-xs sm:w-full"
          :class="activeSection === section.id ? 'is-active' : ''"
          :aria-current="activeSection === section.id ? 'page' : undefined"
          @click="activeSection = section.id"
        >
          <component :is="section.icon" class="h-4 w-4 shrink-0" />
          <span>{{ section.label }}</span>
        </button>
      </nav>
    </aside>

    <div class="v2-settings-content min-h-0 min-w-0 flex-1 overflow-y-auto px-4 py-5 sm:px-8 sm:py-7">
      <section v-if="activeSection === 'appearance'" class="mx-auto w-full max-w-2xl">
        <div class="v2-settings-section-heading">
          <h2 class="theme-heading text-lg font-semibold">外观</h2>
          <p class="theme-muted-text mt-1 text-xs leading-5">选择 PromptX 的界面主题。</p>
        </div>
        <ThemeToggle />
      </section>

      <section v-else-if="activeSection === 'layout'" class="mx-auto w-full max-w-2xl">
        <div class="v2-settings-section-heading">
          <h2 class="theme-heading text-lg font-semibold">布局</h2>
          <p class="theme-muted-text mt-1 text-xs leading-5">调整 Timeline 的正文宽度和用户消息位置。更改会立即生效并保存在当前浏览器。</p>
        </div>
        <fieldset class="v2-settings-group">
          <legend class="theme-heading mb-3 text-sm font-medium">内容宽度</legend>
          <div class="grid gap-3">
            <label v-for="option in layoutOptions" :key="option.value" class="theme-option flex min-h-11 cursor-pointer items-start gap-3 rounded-md border px-3 py-3" :class="contentWidth === option.value ? 'theme-option-active' : 'theme-option-idle'">
              <input type="radio" name="content-width" :value="option.value" :checked="contentWidth === option.value" class="mt-0.5 h-4 w-4 shrink-0" @change="setContentWidth(option.value)" />
              <span><span class="theme-heading block text-sm font-medium">{{ option.label }}</span><span class="theme-muted-text mt-1 block text-xs leading-5">{{ option.description }}</span></span>
            </label>
          </div>
        </fieldset>
        <fieldset class="v2-settings-group">
          <legend class="theme-heading mb-3 text-sm font-medium">用户消息位置</legend>
          <div class="grid gap-3">
            <label v-for="option in messagePositionOptions" :key="option.value" class="theme-option flex min-h-11 cursor-pointer items-start gap-3 rounded-md border px-3 py-3" :class="userMessagePosition === option.value ? 'theme-option-active' : 'theme-option-idle'">
              <input type="radio" name="user-message-position" :value="option.value" :checked="userMessagePosition === option.value" class="mt-0.5 h-4 w-4 shrink-0" @change="setUserMessagePosition(option.value)" />
              <span><span class="theme-heading block text-sm font-medium">{{ option.label }}</span><span class="theme-muted-text mt-1 block text-xs leading-5">{{ option.description }}</span></span>
            </label>
          </div>
        </fieldset>
      </section>

      <section v-else-if="activeSection === 'timeline' && !remoteTransport" class="mx-auto w-full max-w-2xl">
        <div class="v2-settings-section-heading">
          <h2 class="theme-heading text-lg font-semibold">执行过程</h2>
          <p class="theme-muted-text mt-1 text-xs leading-5">控制运行中的消息处理方式和工具详情展示。</p>
        </div>
        <div class="v2-settings-group">
          <label class="theme-heading mb-2 block text-sm font-medium" for="active-turn-send-behavior">运行中发送消息</label>
          <p class="theme-muted-text mb-3 text-xs leading-5">选择 Agent 执行期间新消息的处理方式。</p>
          <div class="max-w-sm">
            <PxSelect
              id="active-turn-send-behavior"
              :model-value="sendBehavior"
              :options="sendBehaviorOptions.map(({ value, label }) => ({ value, label }))"
              @update:model-value="setSendBehavior"
            />
          </div>
          <p class="theme-muted-text mt-2 text-xs leading-5">{{ sendBehaviorOptions.find(option => option.value === sendBehavior)?.description }} 设置保存在当前浏览器。</p>
        </div>
        <label class="v2-settings-group flex cursor-pointer items-start justify-between gap-4">
          <span><span class="theme-heading block text-sm font-medium">自动展开工具详情</span><span class="theme-muted-text mt-1 block text-xs leading-5">本地直连时，命令和文件修改详情默认展开。手动收起后会保持收起，Relay 访问仍需手动展开。设置保存在当前浏览器。</span></span>
          <input type="checkbox" class="mt-1 h-4 w-4 shrink-0" :checked="autoExpand" aria-label="自动展开工具详情" @change="setAutoExpand($event.target.checked)" />
        </label>
      </section>

      <ArchivedTasksSettings v-else-if="activeSection === 'archive'" @changed="emit('changed')" />

      <section v-else-if="activeSection === 'remote'" class="mx-auto w-full max-w-2xl">
        <div class="v2-settings-section-heading flex items-start justify-between gap-3">
          <div>
            <h2 class="theme-heading text-lg font-semibold">远程访问</h2>
            <p class="theme-muted-text mt-1 text-xs leading-5">通过端到端加密 Relay 从手机访问这台电脑。</p>
          </div>
          <div class="relay-status flex shrink-0 items-center gap-2 text-xs" :class="relayData?.relay?.connected ? 'is-connected' : ''">
            <span class="h-2 w-2 rounded-full" />{{ relayStatusLabel }}
          </div>
        </div>

        <div v-if="relayLoading && !relayData" class="theme-muted-text flex h-40 items-center justify-center"><PhCircleNotch class="h-4 w-4 animate-spin" /></div>
        <template v-else>
          <div v-if="relayError" class="relay-error mb-4 rounded-sm px-3 py-2 text-xs">{{ relayError }}</div>

          <label class="relay-toggle flex min-h-11 cursor-pointer items-center justify-between gap-4 py-3">
            <span><span class="theme-heading block text-sm font-medium">启用 Relay</span><span class="theme-muted-text mt-1 block text-xs leading-5">本机服务会主动连接公共 Relay。</span></span>
            <input v-model="relayForm.enabled" type="checkbox" class="h-4 w-4 shrink-0" @change="saveRelay" />
          </label>

          <div class="v2-settings-group grid gap-4">
            <label class="block">
              <span class="theme-muted-text mb-1.5 block text-xs">Relay 地址</span>
              <input v-model="relayForm.relayUrl" class="relay-input min-h-11 w-full rounded-sm px-3 font-mono text-xs" spellcheck="false" @change="saveRelay" />
            </label>
            <label class="block">
              <span class="theme-muted-text mb-1.5 block text-xs">公网 Web 地址</span>
              <input v-model="relayForm.appUrl" class="relay-input min-h-11 w-full rounded-sm px-3 font-mono text-xs" spellcheck="false" @change="saveRelay" />
            </label>
          </div>

          <PxButton v-if="relayData?.config.enabled && !relayData?.pairing?.url" class="mt-5" @click="showPairing">显示配对链接</PxButton>

          <div v-if="relayData?.pairing?.url" class="mt-7 grid items-start gap-5 sm:grid-cols-[1fr_auto]">
            <div class="min-w-0">
              <div class="theme-heading text-sm font-medium">配对链接</div>
              <p class="theme-muted-text mt-1 text-xs">完整链接等同远程访问凭证，不要公开分享。</p>
              <div class="relay-link mt-3 flex min-h-11 min-w-0 items-center gap-2 rounded-sm px-3 py-1">
                <span class="min-w-0 flex-1 truncate font-mono text-[11px]">{{ relayData.pairing.url }}</span>
                <PxIconButton class="h-10 w-10 shrink-0" :label="copied ? '已复制' : '复制链接'" @click="copyPairingUrl"><PhCheck v-if="copied" class="h-3.5 w-3.5" /><PhCopy v-else class="h-3.5 w-3.5" /></PxIconButton>
              </div>
              <div class="mt-4 flex flex-wrap gap-2">
                <PxButton variant="secondary" size="sm" class="min-h-11 gap-1.5 px-3 text-xs" :disabled="relayLoading" @click="reconnectRelay"><PhArrowsClockwise class="h-3.5 w-3.5" :class="relayLoading ? 'animate-spin' : ''" />重新连接</PxButton>
                <PxButton variant="secondary" size="sm" class="min-h-11 gap-1.5 px-3 text-xs" :disabled="relayLoading" @click="confirmReset = true"><PhArrowCounterClockwise class="h-3.5 w-3.5" />重置远程身份</PxButton>
              </div>
            </div>
            <img v-if="pairingQr" :src="pairingQr" alt="PromptX 远程访问二维码" class="relay-qr h-40 w-40 rounded-sm p-2" />
          </div>
        </template>
      </section>

      <section v-else class="mx-auto w-full max-w-2xl">
        <div class="v2-settings-section-heading">
          <h2 class="theme-heading text-lg font-semibold">关于</h2>
          <p class="theme-muted-text mt-1 text-xs leading-5">应用信息</p>
        </div>
        <div class="v2-settings-about flex items-center justify-between gap-4 rounded-md border px-4 py-4">
          <div>
            <div class="theme-heading text-sm font-medium">PromptX</div>
            <div class="theme-muted-text mt-1 text-xs">本地 AI 编程工作台</div>
          </div>
          <span class="theme-muted-text font-mono text-xs">V2</span>
        </div>
      </section>
    </div>
  </component>

  <ConfirmDialog
    :open="confirmReset"
    title="重置远程访问身份？"
    description="重置后，旧的远程访问链接会立即失效。"
    confirm-text="重置"
    :danger="true"
    @cancel="confirmReset = false"
    @confirm="resetIdentity"
  />
</template>

<style scoped>
.v2-settings-header,
.v2-settings-nav {
  border-color: var(--theme-borderDefault);
}

.v2-settings-header {
  background: var(--theme-appPanel);
}

.v2-settings-nav {
  background: var(--theme-appPanelMuted);
  border-bottom: 1px solid var(--theme-borderDefault);
}

.v2-settings-nav-item {
  color: var(--theme-textMuted);
  transition: background-color 140ms ease, color 140ms ease;
}

.v2-settings-nav-item:hover {
  background: var(--theme-appPanelHover);
  color: var(--theme-textPrimary);
}

.v2-settings-nav-item.is-active {
  background: var(--theme-appPanelActive);
  color: var(--theme-textPrimary);
}

.v2-settings-nav-item:focus-visible {
  outline: 2px solid var(--theme-focusRing);
  outline-offset: -2px;
}

.v2-settings-content {
  background: var(--theme-appPanel);
}

.v2-settings-section-heading {
  margin-bottom: 1.5rem;
}

.v2-settings-group {
  margin-top: 1.5rem;
  border-top: 1px solid var(--theme-borderMuted);
  padding-top: 1.25rem;
}

.v2-settings-about {
  border-color: var(--theme-borderMuted);
  background: var(--theme-appPanelMuted);
}

.relay-status { color: var(--theme-textMuted); }
.relay-status span { background: var(--theme-textMuted); }
.relay-status.is-connected { color: var(--theme-successText); }
.relay-status.is-connected span { background: var(--theme-successText); }
.relay-toggle { border-bottom: 1px solid var(--theme-borderMuted); }
.relay-input,
.relay-link,
.relay-qr { background: var(--theme-appPanelInset); color: var(--theme-textPrimary); }
.relay-input { border: 1px solid var(--theme-borderMuted); outline: none; }
.relay-input:focus { border-color: var(--theme-borderStrong); }
.relay-qr { image-rendering: auto; }
.relay-error { background: var(--theme-dangerSoft); color: var(--theme-dangerText); }

@media (min-width: 640px) {
  .v2-settings-nav {
    border-right: 1px solid var(--theme-borderDefault);
    border-bottom: 0;
  }
}

@media (max-width: 639px) {
  .v2-settings-panel {
    border: 0;
  }

  .v2-settings-nav {
    padding: 0.5rem 0.75rem;
  }

  .v2-settings-nav nav {
    scrollbar-width: none;
    overscroll-behavior-x: contain;
  }

  .v2-settings-nav nav::-webkit-scrollbar {
    display: none;
  }

  .v2-settings-content {
    padding-bottom: max(1.5rem, env(safe-area-inset-bottom));
  }

  .v2-settings-nav-item {
    padding-inline: 0.875rem;
  }

  .v2-settings-about {
    padding: 1rem;
  }
}

@media (min-width: 640px) {
  .v2-settings-nav-item {
    min-height: 2.25rem;
  }
}

@media (prefers-reduced-motion: reduce) {
  .v2-settings-nav-item {
    transition: none;
  }
}
</style>
