<script setup>
import { computed } from 'vue'
import { capTimelineMarkdown, splitReviewComments, splitTimelineMarkdownBlocks, TIMELINE_MARKDOWN_CHARACTER_LIMIT } from '../lib/timelineMarkdown.js'
import TimelineReviewComments from './TimelineReviewComments.vue'
import TimelineMarkdownBlock from './TimelineMarkdownBlock.vue'
import TimelineVisualizationCard from './TimelineVisualizationCard.vue'
import { splitVisualizationContent } from '@promptx/protocol'

defineOptions({ inheritAttrs: false })

const props = defineProps({
  text: {
    type: String,
    default: '',
  },
  isDark: {
    type: Boolean,
    default: false,
  },
  reviewComments: Boolean,
  streaming: {
    type: Boolean,
    default: false,
  },
  workspaceCwd: {
    type: String,
    default: '',
  },
  taskId: {
    type: String,
    default: '',
  },
})
const emit = defineEmits(['rendered', 'open-workspace-path'])

const renderedMessage = computed(() => capTimelineMarkdown(props.text))
const blocks = computed(() => {
  const { text, capped } = renderedMessage.value
  const parts = props.reviewComments ? splitReviewComments(text) : [{ type: 'markdown', text }]
  return parts.flatMap(part => part.type === 'review' ? [part] :
    splitVisualizationContent(part.text, { streaming: props.streaming || capped }).flatMap(block =>
      block.type === 'markdown' ? splitTimelineMarkdownBlocks(block.text).map(text => ({ type: 'markdown', text })) : [block]))
})
const formattedLimit = new Intl.NumberFormat('zh-CN').format(TIMELINE_MARKDOWN_CHARACTER_LIMIT)
</script>

<template>
  <div v-bind="$attrs" class="timeline-markdown min-w-0">
    <template v-for="(block, index) in blocks" :key="index">
      <TimelineReviewComments v-if="block.type === 'review'" :class="index ? 'mt-3' : ''" :comments="block.comments" :workspace-cwd="workspaceCwd" @rendered="emit('rendered')" @open-workspace-path="emit('open-workspace-path', $event)" />
      <TimelineVisualizationCard v-else-if="block.type === 'visualization'" :class="index ? 'mt-3' : ''" :task-id="taskId" :path="block.path" :title="block.title" @rendered="emit('rendered')" />
      <p v-else-if="block.type === 'visualization-error'" class="theme-muted-text my-3 rounded-sm border border-dashed p-3 text-xs">{{ block.message }}</p>
      <TimelineMarkdownBlock
        v-else
        :class="index ? 'mt-3' : ''"
        :text="block.text"
        :is-dark="isDark"
        :streaming="streaming && index === blocks.length - 1"
        :workspace-cwd="workspaceCwd"
        :task-id="taskId"
        @rendered="emit('rendered')"
        @open-workspace-path="emit('open-workspace-path', $event)"
      />
    </template>
    <p v-if="renderedMessage.capped" class="theme-muted-text mt-3 text-xs italic">
      消息内容过长，仅展示前 {{ formattedLimit }} 个字符。
    </p>
  </div>
</template>
