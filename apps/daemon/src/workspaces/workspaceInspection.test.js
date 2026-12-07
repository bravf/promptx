import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import {
  openWorkspaceFileStream,
  getWorkspaceGitDiff,
  getWorkspaceGitStatus,
  listWorkspaceDirectory,
  parseGitStatus,
  readWorkspaceFile,
  resolveWorkspaceTarget,
} from './workspaceInspection.js'

test('Git 分支状态区分未设置上游、已删除上游和提交差异', () => {
  const local = parseGitStatus('## v2\0')
  assert.equal(local.upstream, '')
  const tracked = parseGitStatus('## v2...origin/v2 [ahead 2, behind 1]\0')
  assert.equal(tracked.upstream, 'origin/v2')
  assert.equal(tracked.ahead, 2)
  assert.equal(tracked.behind, 1)
  assert.equal(tracked.upstreamGone, false)
  assert.equal(parseGitStatus('## v2...origin/v2 [gone]\0').upstreamGone, true)
  assert.equal(parseGitStatus('## HEAD (no branch)\0').branch, 'HEAD')
})

function fixture(t, prefix = 'promptx-workspace-inspection-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  return root
}

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

test('路径解析拒绝父目录和工作区外部符号链接', (t) => {
  const root = fixture(t)
  const outside = fixture(t, 'promptx-workspace-outside-')
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret')
  try {
    fs.symlinkSync(outside, path.join(root, 'outside-link'))
  } catch (error) {
    if (process.platform === 'win32' && error.code === 'EPERM') {
      t.skip('当前 Windows 权限不允许创建符号链接')
      return
    }
    throw error
  }

  assert.throws(() => resolveWorkspaceTarget(root, '../outside'), { code: 'path_outside_workspace' })
  assert.throws(() => resolveWorkspaceTarget(root, 'outside-link/secret.txt'), { code: 'path_outside_workspace' })
})

test('目录按文件夹优先和自然名称排序，并隐藏 .git', (t) => {
  const root = fixture(t)
  fs.mkdirSync(path.join(root, '.git'))
  fs.mkdirSync(path.join(root, 'folder10'))
  fs.mkdirSync(path.join(root, 'folder2'))
  fs.writeFileSync(path.join(root, 'b.txt'), 'b')
  fs.writeFileSync(path.join(root, 'a.txt'), 'a')

  const result = listWorkspaceDirectory(root)
  assert.deepEqual(result.entries.map((entry) => entry.name), ['folder2', 'folder10', 'a.txt', 'b.txt'])
})

test('文件预览区分文本、图片、二进制和超大文件', (t) => {
  const root = fixture(t)
  fs.writeFileSync(path.join(root, 'hello.js'), 'const answer = 42\n')
  fs.writeFileSync(path.join(root, 'utf8-boundary.md'), `${'a'.repeat(8191)}中文`)
  fs.writeFileSync(path.join(root, 'image.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  fs.writeFileSync(path.join(root, 'vector.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
  fs.writeFileSync(path.join(root, 'binary.bin'), Buffer.from([0x00, 0x01, 0x02]))
  fs.writeFileSync(path.join(root, 'large.txt'), Buffer.alloc(2 * 1024 * 1024 + 1, 0x61))

  assert.equal(readWorkspaceFile(root, 'hello.js').kind, 'text')
  assert.equal(readWorkspaceFile(root, 'hello.js').content, 'const answer = 42\n')
  assert.equal(readWorkspaceFile(root, 'utf8-boundary.md').kind, 'text')
  assert.equal(readWorkspaceFile(root, 'image.png').kind, 'image')
  assert.equal(readWorkspaceFile(root, 'vector.svg').kind, 'image')
  assert.equal(readWorkspaceFile(root, 'vector.svg').mimeType, 'image/svg+xml')
  assert.equal(readWorkspaceFile(root, 'binary.bin').kind, 'binary')
  assert.equal(readWorkspaceFile(root, 'large.txt').kind, 'too_large')
})

test('非 Git 工作区返回 available false', async (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows 临时目录句柄释放存在环境相关 EBUSY')
    return
  }
  const root = fixture(t)
  assert.deepEqual(await getWorkspaceGitStatus(root), {
    available: false,
    branch: '',
    ahead: 0,
    behind: 0,
    files: [],
  })
})

test('Git 状态和 Diff 仅返回工作区子目录的变更', async (t) => {
  const root = fixture(t)
  const workspace = path.join(root, 'workspace')
  fs.mkdirSync(workspace)
  git(root, 'init', '-q')
  git(root, 'config', 'user.email', 'promptx@example.com')
  git(root, 'config', 'user.name', 'PromptX Test')
  fs.writeFileSync(path.join(workspace, 'modified.txt'), 'before\n')
  fs.writeFileSync(path.join(workspace, 'rename-me.txt'), 'rename\n')
  fs.writeFileSync(path.join(root, 'outside.txt'), 'outside before\n')
  git(root, 'add', '.')
  git(root, 'commit', '-qm', 'initial')

  fs.writeFileSync(path.join(workspace, 'modified.txt'), 'after\n')
  fs.writeFileSync(path.join(workspace, 'staged.txt'), 'staged\n')
  fs.writeFileSync(path.join(workspace, 'untracked.txt'), 'untracked\n')
  fs.writeFileSync(path.join(root, 'outside.txt'), 'outside after\n')
  git(root, 'add', 'workspace/staged.txt')
  git(root, 'mv', 'workspace/rename-me.txt', 'workspace/renamed.txt')

  const status = await getWorkspaceGitStatus(workspace)
  assert.equal(status.available, true)
  assert.equal(status.branch, git(root, 'branch', '--show-current').trim())
  assert.deepEqual(new Set(status.files.map((file) => file.path)), new Set([
    'modified.txt',
    'renamed.txt',
    'staged.txt',
    'untracked.txt',
  ]))
  assert.equal(status.files.some((file) => file.path === 'outside.txt'), false)
  assert.deepEqual(status.files.find((file) => file.path === 'renamed.txt'), {
    path: 'renamed.txt',
    originalPath: 'rename-me.txt',
    status: 'renamed',
    staged: true,
    unstaged: false,
    indexStatus: 'R',
    worktreeStatus: ' ',
  })

  const modifiedDiff = await getWorkspaceGitDiff(workspace, 'modified.txt')
  assert.match(modifiedDiff.unstaged, /-before/)
  assert.match(modifiedDiff.unstaged, /\+after/)
  const stagedDiff = await getWorkspaceGitDiff(workspace, 'staged.txt')
  assert.match(stagedDiff.staged, /\+staged/)
  const untrackedDiff = await getWorkspaceGitDiff(workspace, 'untracked.txt')
  assert.match(untrackedDiff.unstaged, /\+untracked/)
})

test('超大 Diff 在子进程输出阶段截断并返回可展示内容', async (t) => {
  const root = fixture(t)
  git(root, 'init', '-q')
  fs.writeFileSync(path.join(root, 'large.txt'), 'before\n')
  git(root, 'add', 'large.txt')
  git(root, 'commit', '-qm', 'initial')
  fs.writeFileSync(path.join(root, 'large.txt'), `${'after\n'.repeat(400_000)}`)

  const result = await getWorkspaceGitDiff(root, 'large.txt')
  assert.equal(result.truncated, true)
  assert.ok(Buffer.byteLength(result.unstaged) <= 2 * 1024 * 1024)
  assert.ok(result.unstaged.split('\n').length <= 8001)
  assert.match(result.unstaged, /diff --git/)
})


test('工作区视频允许读取，图片专用入口仍拒绝视频及路径逃逸', async (t) => {
  const root = fixture(t)
  const bytes = Buffer.from('video fixture')
  fs.writeFileSync(path.join(root, '仓鼠.mp4'), bytes)
  assert.throws(() => openWorkspaceFileStream(root, '仓鼠.mp4'), { code: 'preview_unavailable' })
  const file = openWorkspaceFileStream(root, '仓鼠.mp4', { allowVideo: true })
  assert.equal(file.mimeType, 'video/mp4')
  const chunks = []
  for await (const chunk of file.stream) chunks.push(chunk)
  assert.deepEqual(Buffer.concat(chunks), bytes)
  assert.throws(() => openWorkspaceFileStream(root, '../outside.mp4', { allowVideo: true }), { code: 'path_outside_workspace' })
})

test('PDF 显示类型元数据并限制原始预览大小', async (t) => {
  const root = fixture(t)
  const pdfBytes = Buffer.from('%PDF-1.4\nfixture\n%%EOF')
  fs.writeFileSync(path.join(root, 'preview.pdf'), pdfBytes)

  const preview = readWorkspaceFile(root, 'preview.pdf')
  assert.equal(preview.kind, 'pdf')
  assert.equal(preview.mimeType, 'application/pdf')
  assert.throws(() => openWorkspaceFileStream(root, 'preview.pdf'), { code: 'preview_unavailable' })

  const file = openWorkspaceFileStream(root, 'preview.pdf', { allowPdf: true })
  assert.equal(file.mimeType, 'application/pdf')
  const chunks = []
  for await (const chunk of file.stream) chunks.push(chunk)
  assert.deepEqual(Buffer.concat(chunks), pdfBytes)

  fs.writeFileSync(path.join(root, 'preview.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
  assert.throws(() => openWorkspaceFileStream(root, 'preview.svg'), { code: 'preview_unavailable' })
  const svgPreview = openWorkspaceFileStream(root, 'preview.svg', { allowSvg: true })
  assert.equal(svgPreview.mimeType, 'image/svg+xml')
  for await (const _chunk of svgPreview.stream) {}

  const largePath = path.join(root, 'large.pdf')
  fs.writeFileSync(largePath, '')
  fs.truncateSync(largePath, 25 * 1024 * 1024 + 1)
  assert.equal(readWorkspaceFile(root, 'large.pdf').kind, 'too_large')
  assert.throws(() => openWorkspaceFileStream(root, 'large.pdf', { allowPdf: true }), {
    code: 'preview_too_large', statusCode: 413, message: 'PDF超过 25 MiB 预览上限。',
  })
})

test('大视频支持按范围读取，图片仍保持大小限制', async (t) => {
  const root = fixture(t)
  const videoPath = path.join(root, 'video.mp4')
  const size = 11 * 1024 * 1024
  fs.writeFileSync(videoPath, '')
  fs.truncateSync(videoPath, size)
  const file = openWorkspaceFileStream(root, 'video.mp4', { allowVideo: true })
  assert.equal(file.mimeType, 'video/mp4')
  assert.equal(file.size, size)
  let received = 0
  for await (const chunk of file.stream) received += chunk.length
  assert.equal(received, size)

  fs.copyFileSync(videoPath, path.join(root, 'large.png'))
  for (const allowVideo of [false, true]) {
    assert.throws(() => openWorkspaceFileStream(root, 'large.png', { allowVideo }), {
      code: 'preview_too_large', statusCode: 413, message: '图片超过 10 MiB 预览上限。',
    })
  }
  fs.truncateSync(videoPath, 100 * 1024 * 1024 + 1)
  const large = openWorkspaceFileStream(root, 'video.mp4', { allowVideo: true, range: 'bytes=104857600-' })
  assert.equal(large.statusCode, 206)
  assert.equal(large.contentRange, 'bytes 104857600-104857600/104857601')
  let tailBytes = 0
  for await (const chunk of large.stream) tailBytes += chunk.length
  assert.equal(tailBytes, 1)
})

test('视频文件元数据不受文本预览大小限制，也不读取视频正文', t => {
  const root = fixture(t)
  const file = path.join(root, 'movie.MP4')
  fs.writeFileSync(file, '')
  fs.truncateSync(file, 294 * 1024 * 1024)
  const preview = readWorkspaceFile(root, 'movie.MP4')
  assert.equal(preview.kind, 'video')
  assert.equal(preview.mimeType, 'video/mp4')
  assert.equal(preview.size, 294 * 1024 * 1024)
  assert.equal(preview.content, undefined)
})

test('音频识别与范围读取支持 WAV、M4A 等格式，图片入口仍拒绝音频', async t => {
  const root = fixture(t)
  for (const [ext, mime] of [['wav', 'audio/wav'], ['m4a', 'audio/mp4'], ['mp3', 'audio/mpeg'], ['flac', 'audio/flac']]) {
    fs.writeFileSync(path.join(root, `sound.${ext}`), Buffer.from('audio-data'))
    assert.equal(readWorkspaceFile(root, `sound.${ext}`).kind, 'audio')
    assert.throws(() => openWorkspaceFileStream(root, `sound.${ext}`), { code: 'preview_unavailable' })
    const result = openWorkspaceFileStream(root, `sound.${ext}`, { allowAudio: true, range: 'bytes=1-4' })
    assert.equal(result.mimeType, mime)
    assert.equal(result.statusCode, 206)
    const chunks = []
    for await (const chunk of result.stream) chunks.push(chunk)
    assert.equal(Buffer.concat(chunks).toString(), 'udio')
  }
})
