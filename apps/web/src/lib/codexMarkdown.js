import MarkdownIt from 'markdown-it'
import { renderHighlightedCodeLines, resolvePreviewLanguage } from './sourceCodePreview.js'
import { workspaceLinkForHref, timelineImageForHref, workspaceMediaKind } from './timelineWorkspaceLinks.js'

const markdownUtils = new MarkdownIt()
const FENCE_PLACEHOLDER_PREFIX = '__PROMPTX_FENCE__'
const TRANSPARENT_IMAGE_SRC = 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs='

function normalizeLanguage(value = '') {
  return String(value || '').trim().toLowerCase()
}

function escapeHtml(value = '') {
  return markdownUtils.utils.escapeHtml(String(value || ''))
}

function resolveMarkdownHref(value = '', relativeBase = '') {
  const href = String(value || '')
  if (!relativeBase || !href || href.startsWith('#') || href.startsWith('/') || /^[a-z][a-z\d+.-]*:/i.test(href) || /^[a-z]:[\\/]/i.test(href)) return href
  const suffixIndex = href.search(/[?#]/)
  const path = suffixIndex < 0 ? href : href.slice(0, suffixIndex)
  const suffix = suffixIndex < 0 ? '' : href.slice(suffixIndex)
  const parts = relativeBase.split('/').filter(Boolean)
  for (const part of path.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (!parts.length) return href
      parts.pop()
    } else parts.push(part)
  }
  return `${parts.join('/')}${suffix}`
}

function getDisplayLanguage(value = '') {
  const normalized = normalizeLanguage(value)

  if (!normalized) {
    return ''
  }

  if (['js', 'javascript'].includes(normalized)) {
    return 'JavaScript'
  }

  if (['jsx', 'react'].includes(normalized)) {
    return 'React'
  }

  if (['ts', 'typescript'].includes(normalized)) {
    return 'TypeScript'
  }

  if (normalized === 'tsx') {
    return 'TSX'
  }

  if (['sh', 'shell', 'zsh', 'bash', 'csh'].includes(normalized)) {
    return 'Bash'
  }

  if (normalized === 'fish') {
    return 'Fish'
  }

  if (['ps1', 'pwsh', 'powershell'].includes(normalized)) {
    return 'PowerShell'
  }

  if (normalized === 'md') {
    return 'Markdown'
  }

  if (normalized === 'html') {
    return 'HTML'
  }

  if (normalized === 'vue') {
    return 'Vue'
  }

  if (normalized === 'svg') {
    return 'SVG'
  }

  if (normalized === 'json') {
    return 'JSON'
  }

  if (normalized === 'sql') {
    return 'SQL'
  }

  if (normalized === 'scss') {
    return 'SCSS'
  }

  if (normalized === 'sass') {
    return 'Sass'
  }

  if (normalized === 'less') {
    return 'Less'
  }

  if (normalized === 'toml') {
    return 'TOML'
  }

  if (normalized === 'ini') {
    return 'INI'
  }

  if (['env', 'dotenv'].includes(normalized)) {
    return '.env'
  }

  if (['cs', 'csharp'].includes(normalized)) {
    return 'C#'
  }

  return normalized.charAt(0).toUpperCase() + normalized.slice(1)
}

function createMarkdownRenderer(options = {}) {
  const instance = new MarkdownIt({
    html: false,
    breaks: true,
    linkify: true,
    typographer: false,
  })

  // linkify-it treats CJK punctuation as part of a URL. Replace punctuation
  // only in its matching input so the original text and character offsets stay intact.
  const linkifyInput = text => String(text).replace(/[，。；：！？、（）［］｛｝《》〈〉「」『』【】〔〕“”‘’…—–·]/g, ' ')
  const matchLinks = instance.linkify.match.bind(instance.linkify)
  const matchLinkAtStart = instance.linkify.matchAtStart.bind(instance.linkify)
  instance.linkify.match = text => matchLinks(linkifyInput(text))
  instance.linkify.matchAtStart = text => matchLinkAtStart(linkifyInput(text))

  // 无协议的域名形态也可能是项目文件（如 AGENTS.md、index.html）。
  instance.linkify.set({ fuzzyLink: false })

  const defaultLinkOpenRule = instance.renderer.rules.link_open
  const defaultTableOpenRule = instance.renderer.rules.table_open
  const defaultTableCloseRule = instance.renderer.rules.table_close
  const defaultFenceRule = instance.renderer.rules.fence
  const defaultImageRule = instance.renderer.rules.image
  const defaultHeadingOpenRule = instance.renderer.rules.heading_open

  instance.renderer.rules.heading_open = (tokens, idx, renderOptions, env = {}, self) => {
    const inline = tokens[idx + 1]
    const label = (inline?.children || []).map(token => token.content || '').join('').trim().toLowerCase()
    const slug = label.normalize('NFKD').replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '') || 'section'
    env.__promptxHeadingCounts ||= {}
    const count = env.__promptxHeadingCounts[slug] || 0
    env.__promptxHeadingCounts[slug] = count + 1
    tokens[idx].attrSet('id', count ? `${slug}-${count}` : slug)
    return typeof defaultHeadingOpenRule === 'function'
      ? defaultHeadingOpenRule(tokens, idx, renderOptions, env, self)
      : self.renderToken(tokens, idx, renderOptions)
  }

  instance.renderer.rules.link_open = (tokens, idx, renderOptions, env, self) => {
    const token = tokens[idx]
    const href = resolveMarkdownHref(token.attrGet('href') || '', env?.workspaceRelativeBase)
    if (href) token.attrSet('href', href)
    const mediaTarget = workspaceLinkForHref(href, env?.workspaceCwd)
    const mediaKind = mediaTarget && workspaceMediaKind(mediaTarget.path)
    if (mediaKind) {
      token.attrSet(`data-workspace-${mediaKind}-path`, mediaTarget.path)
      token.attrSet('title', mediaKind === 'audio' ? '点击播放音频' : '点击播放视频')
    }
    if (href.startsWith('#')) {
      token.attrSet('data-markdown-anchor', '1')
    } else {
      token.attrSet('target', '_blank')
      token.attrSet('rel', 'noreferrer noopener')
    }

    if (typeof defaultLinkOpenRule === 'function') {
      return defaultLinkOpenRule(tokens, idx, renderOptions, env, self)
    }

    return self.renderToken(tokens, idx, renderOptions)
  }

  instance.renderer.rules.table_open = (tokens, idx, renderOptions, env, self) => {
    const rendered = typeof defaultTableOpenRule === 'function'
      ? defaultTableOpenRule(tokens, idx, renderOptions, env, self)
      : self.renderToken(tokens, idx, renderOptions)

    return `<div class="codex-table-wrap">${rendered}`
  }

  instance.renderer.rules.table_close = (tokens, idx, renderOptions, env, self) => {
    const rendered = typeof defaultTableCloseRule === 'function'
      ? defaultTableCloseRule(tokens, idx, renderOptions, env, self)
      : self.renderToken(tokens, idx, renderOptions)

    return `${rendered}</div>`
  }

  instance.renderer.rules.image = (tokens, idx, renderOptions, env = {}, self) => {
    const token = tokens[idx]
    const src = resolveMarkdownHref(token.attrGet('src') || '', env.workspaceRelativeBase)
    if (src) token.attrSet('src', src)
    token.attrSet('tabindex', '0')
    token.attrSet('role', 'button')
    token.attrSet('title', '点击查看大图')
    const target = timelineImageForHref(token.attrGet('src'), env.workspaceCwd)
    const renderImage = () => typeof defaultImageRule === 'function'
      ? defaultImageRule(tokens, idx, renderOptions, env, self)
      : self.renderToken(tokens, idx, renderOptions)
    if (!target) return renderImage()

    token.attrSet('src', TRANSPARENT_IMAGE_SRC)
    return `<span class="workspace-image-preview" data-workspace-image-path="${escapeHtml(target.path)}" data-local-image="${target.local ? '1' : '0'}" data-workspace-image-state="loading" role="status"><span class="workspace-image-status">图片加载中</span>${renderImage()}</span>`
  }

  if (options.captureFences) {
    instance.renderer.rules.fence = (tokens, idx, renderOptions, env = {}, self) => {
      const token = tokens[idx]
      const fenceEntries = Array.isArray(env.__promptxFences) ? env.__promptxFences : []
      const fenceIndex = fenceEntries.length
      const placeholder = `${FENCE_PLACEHOLDER_PREFIX}${fenceIndex}__`

      fenceEntries.push({
        content: String(token?.content || ''),
        language: String(token?.info || '').trim().split(/\s+/)[0] || '',
        placeholder,
      })
      env.__promptxFences = fenceEntries

      return placeholder
    }
  } else if (typeof defaultFenceRule === 'function') {
    instance.renderer.rules.fence = defaultFenceRule
  }

  return instance
}

const markdown = createMarkdownRenderer({ captureFences: true })
const plainMarkdown = createMarkdownRenderer()

async function renderHighlightedFence(content = '', language = '', options = {}) {
  const normalizedContent = String(content || '').replace(/\r\n/g, '\n')
  const normalizedLanguage = normalizeLanguage(language)
  const resolvedLanguage = resolvePreviewLanguage(normalizedLanguage)
  const highlightedLines = await renderHighlightedCodeLines(normalizedContent.split('\n'), {
    isDark: Boolean(options.isDark),
    language: resolvedLanguage || normalizedLanguage,
  })
  const highlighted = highlightedLines.join('\n')
  const codeClassAttr = normalizedLanguage
    ? ` class="language-${escapeHtml(normalizedLanguage)}"`
    : ''
  const languageLabel = getDisplayLanguage(language)
  const copyLabel = escapeHtml(String(options.copyLabel || 'Copy'))
  const copyAriaLabel = escapeHtml(String(options.copyAriaLabel || copyLabel))
  const languageBadge = languageLabel
    ? `<span class="codex-code-block__language">${escapeHtml(languageLabel)}</span>`
    : '<span class="codex-code-block__language-placeholder" aria-hidden="true"></span>'
  const header = `<div class="codex-code-block__header">${languageBadge}<button type="button" class="codex-code-block__copy" data-copy-code="1" aria-label="${copyAriaLabel}">${copyLabel}</button></div>`
  const blockClass = languageLabel
    ? 'codex-code-block codex-code-block--labeled'
    : 'codex-code-block'

  return `<div class="${blockClass}">${header}<pre><code${codeClassAttr}>${highlighted}</code></pre></div>`
}

async function resolveFencePlaceholders(html = '', fenceEntries = [], options = {}) {
  if (!Array.isArray(fenceEntries) || !fenceEntries.length) {
    return html
  }

  const renderedEntries = await Promise.all(
    fenceEntries.map((entry) => renderHighlightedFence(entry.content, entry.language, options))
  )

  return fenceEntries.reduce((output, entry, index) => (
    output.replace(entry.placeholder, () => renderedEntries[index] || entry.placeholder)
  ), html)
}

export async function renderCodexMarkdown(value = '', options = {}) {
  const text = String(value || '').trim()
  if (!text) {
    return ''
  }

  const env = { workspaceCwd: String(options.workspaceCwd || ''), workspaceRelativeBase: String(options.workspaceRelativeBase || '') }
  const html = markdown.render(text, env)
  return resolveFencePlaceholders(html, env.__promptxFences || [], options)
}

export function renderPlainCodexMarkdown(value = '', options = {}) {
  const text = String(value || '').trim()
  if (!text) {
    return ''
  }

  return plainMarkdown.render(text, { workspaceCwd: String(options.workspaceCwd || ''), workspaceRelativeBase: String(options.workspaceRelativeBase || '') })
}

export async function renderHighlightedCodeBlock(value = '', language = '', options = {}) {
  return renderHighlightedFence(value, language, options)
}
