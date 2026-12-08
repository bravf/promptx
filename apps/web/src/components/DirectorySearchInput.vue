<script setup>
import { ref } from 'vue'
import { PhFolderOpen, PhCircleNotch, PhMagnifyingGlass } from '@phosphor-icons/vue'
import { PopoverAnchor, PopoverContent, PopoverPortal, PopoverRoot } from 'reka-ui'
import PxIconButton from './PxIconButton.vue'

const props = defineProps({
  modelValue: { type: String, default: '' },
  loading: { type: Boolean, default: false },
  open: { type: Boolean, default: false },
  suggestions: { type: Array, default: () => [] },
  error: { type: String, default: '' },
  selectedIndex: { type: Number, default: -1 },
  disabled: { type: Boolean, default: false },
  picking: { type: Boolean, default: false },
})
const emit = defineEmits(['update:modelValue', 'update:open', 'input', 'keydown', 'select', 'mouseenter', 'browse'])
const input = ref(null)

defineExpose({ focus: () => input.value?.focus() })
</script>

<template>
  <PopoverRoot :open="props.open" :modal="false" @update:open="emit('update:open', $event)">
    <PopoverAnchor as-child>
      <div class="directory-search relative shrink-0">
        <PhMagnifyingGlass class="theme-muted-text pointer-events-none absolute left-3 top-1/2 z-10 h-4 w-4 -translate-y-1/2" />
        <input
          id="workspace-path"
          ref="input"
          :value="props.modelValue"
          class="tool-input min-h-11 w-full pl-9 pr-16 font-mono"
          placeholder="搜索目录名称或输入绝对路径"
          autocomplete="off"
          role="combobox"
          aria-controls="directory-suggestions"
          :aria-expanded="props.open"
          :aria-activedescendant="props.selectedIndex >= 0 ? `directory-suggestion-${props.selectedIndex}` : undefined"
          :disabled="props.disabled"
          @input="emit('update:modelValue', $event.target.value); emit('input', $event)"
          @keydown="emit('keydown', $event)"
        />
        <PhCircleNotch v-if="props.loading && !props.picking" class="theme-muted-text pointer-events-none absolute right-11 top-1/2 h-4 w-4 -translate-y-1/2 animate-spin" />
        <PxIconButton
          class="directory-picker-button absolute right-1 top-1/2 h-11 w-11 -translate-y-1/2"
          label="选择目录"
          :loading="props.picking"
          :disabled="props.disabled"
          @click="emit('browse')"
        >
          <PhFolderOpen class="h-4 w-4" />
        </PxIconButton>
      </div>
    </PopoverAnchor>

    <PopoverPortal>
      <PopoverContent
        as-child
        align="start"
        side="bottom"
        :side-offset="6"
        :collision-padding="8"
        :avoid-collisions="true"
        :hide-when-detached="true"
        @open-auto-focus.prevent
      >
        <div id="directory-suggestions" class="directory-suggestions theme-popover z-[120] overflow-y-auto rounded-lg border shadow-sm" role="listbox">
          <button
            v-for="(directory, index) in props.suggestions"
            :id="`directory-suggestion-${index}`"
            :key="directory.path"
            type="button"
            tabindex="-1"
            class="directory-suggestion flex h-auto min-h-0 w-full min-w-0 items-center justify-start gap-2 border-0 px-3 py-2 text-left"
            :class="index === props.selectedIndex ? 'row-active' : ''"
            role="option"
            :aria-selected="index === props.selectedIndex"
            @mouseenter="emit('mouseenter', index)"
            @mousedown.prevent
            @click="emit('select', directory)"
          >
            <PhFolderOpen class="h-4 w-4 shrink-0" />
            <span class="min-w-0 flex-1">
              <span class="block truncate text-xs font-medium">{{ directory.name }}</span>
              <span class="theme-muted-text block truncate font-mono text-[10px]">{{ directory.path }}</span>
            </span>
          </button>
          <div v-if="props.error" class="error-row m-2 rounded-sm border px-3 py-2 text-xs">{{ props.error }}</div>
          <div v-else-if="!props.loading && !props.suggestions.length" class="theme-muted-text px-3 py-5 text-center text-xs">没有找到匹配目录</div>
        </div>
      </PopoverContent>
    </PopoverPortal>
  </PopoverRoot>
</template>

<style>
.directory-suggestions {
  width: var(--reka-popover-trigger-width);
  max-height: min(18rem, var(--reka-popover-content-available-height, 18rem));
  background: var(--theme-appPanelStrong);
  border-color: var(--theme-borderDefault);
}
.directory-suggestion:hover { background: var(--theme-appPanelHover); }
.row-active { background: var(--theme-appPanelActive); }
</style>
