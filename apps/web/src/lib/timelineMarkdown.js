import MarkdownIt from 'markdown-it'

export const TIMELINE_MARKDOWN_CHARACTER_LIMIT = 32000

const blockParser = new MarkdownIt()

function getStructuralBlankLines(text, lines) {
  const blankLines = new Set()
  for (const token of blockParser.parse(text, {})) {
    if (token.level !== 0 || !token.map) continue
    const [start, end] = token.map
    for (let index = start; index < end - 1; index += 1) {
      if (!lines[index]?.trim()) blankLines.add(index)
    }
  }
  return blankLines
}

export function splitTimelineMarkdownBlocks(value = '') {
  const text = String(value || '')
  if (!text) return []

  const lines = text.split('\n')
  const structuralBlankLines = getStructuralBlankLines(text, lines)
  const blocks = []
  let currentLines = []
  let sawSeparator = false

  lines.forEach((line, index) => {
    const blank = !line.trim()
    if (blank && structuralBlankLines.has(index)) {
      currentLines.push(line)
      return
    }
    if (blank) {
      if (currentLines.length) sawSeparator = true
      return
    }
    if (sawSeparator) {
      blocks.push(currentLines.join('\n'))
      currentLines = []
      sawSeparator = false
    }
    currentLines.push(line)
  })

  if (currentLines.length) blocks.push(currentLines.join('\n'))
  return blocks.filter(Boolean)
}

export function capTimelineMarkdown(value = '', limit = TIMELINE_MARKDOWN_CHARACTER_LIMIT) {
  const text = String(value || '')
  if (text.length <= limit) return { text, capped: false }

  let end = limit
  const finalCodeUnit = text.charCodeAt(end - 1)
  if (finalCodeUnit >= 0xd800 && finalCodeUnit <= 0xdbff) end -= 1
  return { text: text.slice(0, end), capped: true }
}

// 只识别顶层独立段落，代码围栏、引用、列表和行内代码沿用 Markdown 的语义。
export function splitReviewComments(text) {
  if (!text.includes('::code-comment{')) return [{ type: 'markdown', text }]
  const lines = text.split('\n')
  const parts = []
  let from = 0
  for (const token of blockParser.parse(text, {})) {
    if (token.type !== 'paragraph_open' || token.level !== 0) continue
    const [start, end] = token.map
    const comments = lines.slice(start, end).map(parseReviewComment)
    if (comments.some(comment => !comment)) continue
    const before = lines.slice(from, start).join('\n')
    if (before.trim()) parts.push({ type: 'markdown', text: before })
    const last = parts.at(-1)
    if (last?.type === 'review') last.comments.push(...comments)
    else parts.push({ type: 'review', comments })
    from = end
  }
  const after = lines.slice(from).join('\n')
  if (after.trim()) parts.push({ type: 'markdown', text: after })
  return parts
}

function parseReviewComment(line) {
  const match = line.match(/^ {0,3}::code-comment\{(.*)\}\s*$/)
  if (!match) return null
  const fields = Object.create(null)
  const attr = /\s*(title|body|file|start|end|priority)=("(?:[^"\\]|\\.)*"|\d+)(?=\s|$)/gy
  const source = match[1].trim()
  while (attr.lastIndex < source.length) {
    const field = attr.exec(source)
    if (!field || Object.hasOwn(fields, field[1])) return null
    try { fields[field[1]] = JSON.parse(field[2]) } catch { return null }
  }
  if (['title', 'body', 'file'].some(key => typeof fields[key] !== 'string' || !fields[key].trim())) return null
  for (const key of ['start', 'end', 'priority']) {
    if (fields[key] != null && !Number.isSafeInteger(fields[key])) return null
  }
  if (fields.start === 0 || (fields.end != null && (!fields.start || fields.end < fields.start)) || fields.priority > 3) return null
  const prefix = fields.title.match(/^\[P([0-3])\]\s*(.+)$/)
  const priority = fields.priority ?? (prefix ? Number(prefix[1]) : null)
  return { ...fields, priority, title: prefix && Number(prefix[1]) === priority ? prefix[2] : fields.title }
}
