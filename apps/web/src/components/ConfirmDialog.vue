<script setup>
import { computed } from 'vue'
import { PhWarning } from '@phosphor-icons/vue'
import DialogShell from './DialogShell.vue'
import PxButton from './PxButton.vue'

const props = defineProps({
  open: {
    type: Boolean,
    default: false,
  },
  title: {
    type: String,
    default: '',
  },
  description: {
    type: String,
    default: '',
  },
  confirmText: {
    type: String,
    default: '',
  },
  cancelText: {
    type: String,
    default: '',
  },
  loading: {
    type: Boolean,
    default: false,
  },
  danger: {
    type: Boolean,
    default: false,
  },
})

const emit = defineEmits(['cancel', 'confirm'])

const resolvedTitle = computed(() => props.title || '确认操作')
const resolvedConfirmText = computed(() => props.confirmText || '确认')
const resolvedCancelText = computed(() => props.cancelText || '取消')

</script>

<template>
  <DialogShell
    :open="open"
    :stack-level="4"
    panel-class="confirm-dialog-panel max-w-md"
    header-class="!items-start px-5 py-4"
    body-class="flex shrink-0 flex-col"
    :close-disabled="loading"
    :close-on-backdrop="!loading"
    :close-on-escape="!loading"
    @close="emit('cancel')"
  >
    <template #title>
      <div class="flex min-w-0 items-start gap-3">
        <span
          class="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-sm border border-dashed"
          :class="danger ? 'theme-status-danger' : 'theme-status-neutral'"
        >
          <PhWarning class="h-4 w-4" />
        </span>
        <div class="min-w-0 max-h-[calc(100dvh-9rem)] flex-1 overflow-y-auto [overflow-wrap:anywhere]">
          <h2 class="theme-heading text-base font-semibold">{{ resolvedTitle }}</h2>
          <p v-if="description" class="theme-muted-text mt-1 text-sm leading-6">{{ description }}</p>
        </div>
      </div>
    </template>

    <div class="flex justify-end gap-2 px-5 py-4">
      <PxButton size="sm" class="min-h-11 sm:min-h-8" :disabled="loading" @click="emit('cancel')">
        {{ resolvedCancelText }}
      </PxButton>
      <PxButton
        type="button"
        :variant="danger ? 'danger' : 'primary'"
        size="sm"
        class="min-h-11 sm:min-h-8"
        :loading="loading"
        :disabled="loading"
        @click="emit('confirm')"
      >
        {{ resolvedConfirmText }}
      </PxButton>
    </div>
  </DialogShell>
</template>
