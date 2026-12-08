<script setup>
import { computed, inject, ref } from 'vue'
import { PhCaretDown, PhChatText } from '@phosphor-icons/vue'
import { workspacePathForReview } from '../lib/timelineWorkspaceLinks.js'

const props = defineProps({ comments: { type: Array, required: true }, workspaceCwd: String })
const emit = defineEmits(['open-workspace-path', 'rendered'])
const pauseFollow = inject('pauseTimelineFollow', () => {})
const all = ref(false)
const expanded = ref(new Set())
const rows = computed(() => (all.value ? props.comments : props.comments.slice(0, 3)).map(comment => {
  const target = workspacePathForReview(comment.file, props.workspaceCwd, comment.start)
  const range = comment.start ? ':' + comment.start + (comment.end > comment.start ? '-' + comment.end : '') : ''
  return { ...comment, target, location: (target?.path || comment.file) + range }
}))
function toggle(index) {
  pauseFollow()
  if (expanded.value.has(index)) expanded.value.delete(index)
  else expanded.value.add(index)
  emit('rendered')
}
function toggleAll() {
  pauseFollow()
  all.value = !all.value
  emit('rendered')
}
</script>

<template>
  <section class="review-comments panel min-w-0 rounded-md border text-sm" aria-label="审查意见">
    <h4 class="flex items-center gap-2 border-b px-3 py-2 font-semibold"><PhChatText aria-hidden="true" />{{ comments.length }} 条审查意见</h4>
    <ul class="space-y-2 p-3">
      <li v-for="(row, index) in rows" :key="index">
        <div class="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <button type="button" class="min-w-0 text-left font-medium" :aria-expanded="expanded.has(index)" @click="toggle(index)">
            <span v-if="row.priority != null" class="theme-muted-text mr-2 inline-block rounded-sm border px-1 text-xs">P{{ row.priority }}</span>{{ row.title }}
          </button>
          <component :is="row.target ? 'button' : 'span'" :type="row.target ? 'button' : undefined" class="theme-muted-text location text-left text-xs" @click="row.target && emit('open-workspace-path', row.target)">{{ row.location }}</component>
        </div>
        <p v-if="expanded.has(index)" class="theme-secondary-text my-2 whitespace-pre-wrap">{{ row.body }}</p>
      </li>
    </ul>
    <button v-if="comments.length > 3" type="button" class="inline-flex items-center gap-1 px-3 pb-2 text-xs" :aria-expanded="all" @click="toggleAll">
      {{ all ? '收起' : '再显示 ' + (comments.length - 3) + ' 条' }}<PhCaretDown aria-hidden="true" :class="{ 'rotate-180': all }" />
    </button>
  </section>
</template>

<style scoped>
.review-comments { overflow-wrap: anywhere; }
button.location:hover { text-decoration: underline; }
@media (max-width: 640px) { .location { width: 100%; } }
</style>
