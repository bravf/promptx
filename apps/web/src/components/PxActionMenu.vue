<script setup>
import { PhDotsThree } from '@phosphor-icons/vue'
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuRoot,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from 'reka-ui'
import PxIconButton from './PxIconButton.vue'

defineOptions({ inheritAttrs: false })

const props = defineProps({
  label: { type: String, default: '更多操作' },
  items: { type: Array, default: () => [] },
})
const emit = defineEmits(['select'])
</script>

<template>
  <div class="action-menu-host inline-flex shrink-0" v-bind="$attrs">
    <DropdownMenuRoot>
      <DropdownMenuTrigger as-child>
        <PxIconButton class="action-menu-trigger h-7 w-7" :label="props.label" @click.stop>
          <PhDotsThree class="h-4 w-4" />
        </PxIconButton>
      </DropdownMenuTrigger>

      <DropdownMenuPortal>
        <DropdownMenuContent
          class="action-menu z-[130] min-w-44 rounded-lg border p-1 shadow-sm"
          align="end"
          :side-offset="4"
          :collision-padding="8"
        >
          <template v-for="(item, index) in props.items" :key="item.id || `separator-${index}`">
            <DropdownMenuSeparator v-if="item.separator" class="action-menu-separator my-1 border-t" />
            <DropdownMenuItem
              v-else
              class="action-menu-item flex h-9 cursor-default select-none items-center gap-2 rounded-sm px-2.5 text-left text-xs outline-none"
              :class="{ 'is-danger': item.danger }"
              :disabled="item.disabled"
              @select="emit('select', item.id)"
            >
              <component :is="item.icon" v-if="item.icon" class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span class="min-w-0 flex-1 truncate">{{ item.label }}</span>
            </DropdownMenuItem>
          </template>
        </DropdownMenuContent>
      </DropdownMenuPortal>
    </DropdownMenuRoot>
  </div>
</template>

<style scoped>
.action-menu { border-color: var(--theme-borderDefault); background: var(--theme-appPanelStrong); color: var(--theme-textPrimary); box-shadow: var(--theme-shadowPopover); }
.action-menu-separator { border-color: var(--theme-borderMuted); }
.action-menu-item[data-highlighted] { background: var(--theme-appPanelActive); }
.action-menu-item.is-danger { color: var(--theme-dangerText); }
.action-menu-item[data-disabled] { cursor: not-allowed; opacity: 0.45; }
@media (max-width: 640px) {
  .action-menu-host { min-width: 44px; min-height: 44px; flex: none; }
  .action-menu-host .px-icon-button.action-menu-trigger { width: 44px; height: 44px; }
  .action-menu-item { min-height: 2.75rem; height: 2.75rem; }
}
</style>
