import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildProviderContext, cleanProviderContext } from './providerContext.js'

test('切换上下文限制最近记录与字符预算，保留长消息首尾且不包含思考和工具原始输出', () => {
  const rows = Array.from({ length: 90 }, (_, index) => ({ seq: index + 1, item: { type: 'user_message', content: [{ type: 'text', text: `历史 ${index}` }] } }))
  rows.push({ seq: 91, item: { type: 'reasoning', text: '秘密推理' } })
  rows.push({ seq: 92, item: { type: 'tool_call', name: 'Shell', status: 'completed', detail: { rawOutput: '秘密输出' } } })
  rows.push({ seq: 93, item: { type: 'assistant_message', phase: 'final_answer', text: '开头' + '长'.repeat(10000) + '结尾' } })
  const context = buildProviderContext(rows, { title: '开发', budget: 1000 })
  assert.ok(context.text.length <= 1000)
  assert.equal(context.summary.truncated, true)
  assert.match(context.text, /开头/)
  assert.match(context.text, /结尾/)
  assert.doesNotMatch(context.text, /秘密推理|秘密输出/)
  const snapshot = { turns: [{ items: [{ item: { type: 'user_message', content: [{ type: 'text', text: context.text + '\n继续实现' }] } }] }] }
  assert.equal(cleanProviderContext(snapshot, context.text).turns[0].items[0].item.content[0].text, '继续实现')
  assert.deepEqual(cleanProviderContext(snapshot), snapshot)
})
