import { projectTimelineRows } from '../../../../packages/protocol/src/timelineProjection.js'

const OPEN = '<promptx-chat-history>'
const CLOSE = '</promptx-chat-history>'

// 参考 Paseo 的有界上下文：按消息保留最近内容，单条过长时保留首尾。
export function buildProviderContext(rows, { title = '', budget = 60000, hasOlder = false } = {}) {
  const entries = projectTimelineRows(rows).flatMap(({ item }) => {
    if (item.type === 'user_message') return ['用户：' + item.content.map(block => block.type === 'text' ? block.text : `[附件：${block.name}]`).join('\n')]
    if (item.type === 'assistant_message') return ['助手：' + item.text]
    if (item.type === 'provider_switch') return [`切换记录：${item.fromProvider} → ${item.toProvider}`]
    if (item.type === 'tool_call') return [`工具：${String(item.name).slice(0, 200)} · ${item.status}`]
    return []
  })
  const tail = entries.slice(-80)
  let truncated = hasOlder || entries.length > tail.length
  const header = `${OPEN}\n当前会话：${title.slice(0, 120)}\n以下是历史上下文，先核对当前文件状态，再继续本轮要求。\n`
  const omitted = '（较早内容已省略）\n'
  let remaining = Math.max(0, budget - header.length - CLOSE.length - omitted.length - 2)
  const selected = []
  for (const entry of tail.toReversed()) {
    if (entry.length + 2 > remaining) {
      truncated = true
      if (!selected.length && remaining > 40) {
        const size = Math.floor((remaining - 20) / 2)
        selected.push(`${entry.slice(0, size)}\n（本条中间内容已省略）\n${entry.slice(-size)}`)
      }
      break
    }
    selected.push(entry)
    remaining -= entry.length + 2
  }
  const text = `${header}${truncated ? omitted : ''}${selected.toReversed().join('\n\n')}\n${CLOSE}`
  return { text, delivered: false, summary: { includedItems: selected.length, truncated, charCount: text.length, budgetChars: budget } }
}

export function cleanProviderContext(snapshot, contextText) {
  if (!snapshot?.turns || !contextText) return snapshot
  return { ...snapshot, turns: snapshot.turns.map(turn => ({ ...turn, items: turn.items.map(entry => {
    if (entry.item.type !== 'user_message') return entry
    return { ...entry, item: { ...entry.item, content: entry.item.content.flatMap(block => {
      if (block.type !== 'text') return [block]
      const text = block.text.replace(contextText, '').trim()
      return text ? [{ ...block, text }] : []
    }) } }
  }) })) }
}

// 原生任务 ID 在不同 Provider 中可能相同；初始 Session 保留既有 ID，其后按 Session 隔离。
export function scopeProviderTask(agent, task) {
  if (!agent.providerSessionId || agent.providerSessionId === agent.id) return { ...task, providerSessionId: agent.providerSessionId || agent.id }
  const scope = id => id ? `${agent.providerSessionId}:${id}` : id
  return { ...task, id: scope(task.id), nativeId: task.id, providerSessionId: agent.providerSessionId,
    ...(task.parentTaskId ? { parentTaskId: scope(task.parentTaskId) } : {}),
    ...(task.workflowId ? { workflowId: scope(task.workflowId) } : {}) }
}
