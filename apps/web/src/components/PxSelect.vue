<script setup>
import { PhCheck, PhCaretDown } from '@phosphor-icons/vue'
import {
  SelectContent,
  SelectItem,
  SelectItemIndicator,
  SelectItemText,
  SelectPortal,
  SelectRoot,
  SelectTrigger,
  SelectValue,
  SelectViewport,
} from 'reka-ui'

defineOptions({ inheritAttrs: false })

const props = defineProps({
  id: { type: String, default: '' },
  modelValue: { type: [String, Number], default: '' },
  options: { type: Array, default: () => [] },
  disabled: { type: Boolean, default: false },
  placeholder: { type: String, default: '' },
  ariaLabel: { type: String, default: '' },
  size: { type: String, default: 'md' },
  tone: { type: String, default: 'default' },
})
const emit = defineEmits(['update:modelValue', 'change'])

function optionValue(value) {
  return value === null || value === undefined ? '' : String(value)
}

function select(value) {
  const option = props.options.find((item) => optionValue(item.value) === value)
  const selectedValue = option ? option.value : value
  emit('update:modelValue', selectedValue)
  emit('change', selectedValue)
}
</script>

<template>
  <div class="px-select-host" v-bind="$attrs">
    <SelectRoot
      :model-value="optionValue(props.modelValue)"
      :disabled="props.disabled"
      @update:model-value="select"
    >
      <div class="px-select relative min-w-0" :class="[`px-select-${props.size}`, `px-select-${props.tone}`]">
        <SelectTrigger
          :id="props.id || undefined"
          class="px-select-trigger flex w-full min-w-0 items-center gap-2 text-left"
          :aria-label="props.ariaLabel || undefined"
        >
          <SelectValue class="min-w-0 flex-1 truncate" :placeholder="props.placeholder" />
          <PhCaretDown class="h-3.5 w-3.5 shrink-0 transition-transform" aria-hidden="true" />
        </SelectTrigger>
      </div>

      <SelectPortal>
        <SelectContent
          class="px-select-menu z-[120] overflow-hidden rounded-lg border shadow-lg"
          position="popper"
          align="start"
          :side-offset="6"
          :collision-padding="8"
          :loop="true"
        >
          <SelectViewport class="px-select-viewport max-h-[min(20rem,var(--reka-select-content-available-height))] overflow-y-auto p-1">
            <SelectItem
              v-for="option in props.options"
              :key="optionValue(option.value)"
              :value="optionValue(option.value)"
              :disabled="option.disabled"
              :text-value="String(option.label)"
              class="px-select-option flex cursor-default select-none items-center gap-2 rounded-sm px-2.5 py-2 text-left text-xs outline-none"
            >
              <SelectItemText class="min-w-0 flex-1 truncate">{{ option.label }}</SelectItemText>
              <SelectItemIndicator>
                <PhCheck class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              </SelectItemIndicator>
            </SelectItem>
          </SelectViewport>
        </SelectContent>
      </SelectPortal>
    </SelectRoot>
  </div>
</template>
