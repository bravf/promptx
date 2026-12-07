import { z } from 'zod'
import { InteractionRequestSchema } from './interaction.js'

export { projectTimelineRows } from './timelineProjection.js'

const TextContentBlockSchema = z.object({ type: z.literal('text'), text: z.string() })
const ImageContentBlockSchema = z.object({
  type: z.literal('image'),
  assetId: z.string(),
  mimeType: z.string(),
  name: z.string(),
  size: z.number().int().nonnegative(),
})
const FileContentBlockSchema = z.object({
  type: z.literal('file'),
  assetId: z.string(),
  mimeType: z.string(),
  name: z.string(),
  size: z.number().int().nonnegative(),
})

const ToolDetailSchema = z.object({ type: z.string().min(1) }).passthrough()

export const TimelineItemSchema = z.discriminatedUnion('type', [
  InteractionRequestSchema.extend({
    type: z.literal('interaction_request'),
    status: z.enum(['pending', 'answered', 'dismissed', 'expired']),
    answers: z.record(z.string(), z.array(z.string())).optional(),
    selectedAction: z.string().optional(),
    message: z.string().optional(),
  }),
  z.object({
    type: z.literal('user_message'),
    clientMessageId: z.string(),
    content: z.array(z.union([TextContentBlockSchema, ImageContentBlockSchema, FileContentBlockSchema])),
  }),
  z.object({
    type: z.literal('assistant_message'),
    messageId: z.string().optional(),
    phase: z.enum(['commentary', 'final_answer', 'unknown']),
    text: z.string(),
  }),
  z.object({
    type: z.literal('reasoning'),
    messageId: z.string().optional(),
    text: z.string(),
  }),
  z.object({
    type: z.literal('tool_call'),
    callId: z.string(),
    name: z.string(),
    status: z.enum(['pending', 'running', 'completed', 'failed', 'canceled']),
    detail: ToolDetailSchema,
    error: z.object({ message: z.string() }).nullable().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  }),
  z.object({
    type: z.literal('todo'),
    items: z.array(z.object({
      text: z.string(),
      status: z.enum(['pending', 'in_progress', 'completed']),
    })),
  }),
  z.object({ type: z.literal('error'), code: z.string(), message: z.string() }),
  z.object({ type: z.literal('provider_switch'), fromProvider: z.string(), toProvider: z.string(), fromSessionId: z.string(), toSessionId: z.string(), text: z.string(), context: z.record(z.string(), z.unknown()) }),
  z.object({
    type: z.literal('system_notice'),
    code: z.string(),
    text: z.string(),
    fileChanges: z.array(z.object({
      path: z.string(),
      additions: z.number().int().nonnegative(),
      deletions: z.number().int().nonnegative(),
    })).optional(),
  }),
])

export const TimelineRowSchema = z.object({
  seq: z.number().int().positive(),
  timestamp: z.string(),
  turnId: z.string().optional(),
  source: z.enum(['local', 'provider']).optional(),
  providerMessageId: z.string().optional(),
  item: TimelineItemSchema,
})

export const TimelineCursorSchema = z.object({
  epoch: z.string().min(1),
  seq: z.number().int().nonnegative(),
})
