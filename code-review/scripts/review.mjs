#!/usr/bin/env node

import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const FORMAT_VERSION = 1
const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
const MAX_REVIEW_BYTES = 8 * 1024 * 1024
const BINARY_PROBE_BYTES = 8192
const MAX_GIT_OUTPUT = 64 * 1024 * 1024
const VALID_SEVERITIES = new Set(['P0', 'P1', 'P2', 'P3'])
const HIGH_RISK_SEVERITIES = new Set(['P0', 'P1'])

class ReviewToolError extends Error {
  constructor(code, message, details = undefined) {
    super(message)
    this.code = code
    this.details = details
  }
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, stableValue(value[key])]),
    )
  }
  return value
}

function stableJson(value) {
  return JSON.stringify(stableValue(value))
}

function toPosix(value) {
  return value.split(path.sep).join('/')
}

function isPathOutside(rootPath, candidatePath) {
  const rel = path.relative(rootPath, candidatePath)
  return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)
}

function resolveClosestExistingRealpath(targetPath) {
  const absolute = path.resolve(targetPath)
  const suffix = []
  let current = absolute
  while (!existsSync(current)) {
    const parent = path.dirname(current)
    if (parent === current) break
    suffix.unshift(path.basename(current))
    current = parent
  }
  const baseReal = existsSync(current) ? realpathSync(current) : current
  return suffix.length > 0 ? path.join(baseReal, ...suffix) : baseReal
}

function normalizeRelativePath(repository, candidate, requireExisting = true) {
  if (typeof candidate !== 'string' || candidate.length === 0) {
    throw new ReviewToolError('INVALID_PATH', '路径必须为非空字符串')
  }
  const root = realpathSync(repository)
  const resolved = path.resolve(root, candidate)
  const rel = path.relative(root, resolved)
  if (rel === '' || isPathOutside(root, resolved)) {
    throw new ReviewToolError('PATH_OUTSIDE_REPO', `路径超出目标目录：${candidate}`)
  }
  const parentDir = path.dirname(resolved)
  if (existsSync(parentDir)) {
    const parentReal = realpathSync(parentDir)
    if (isPathOutside(root, parentReal)) {
      throw new ReviewToolError('SYMLINK_OUTSIDE_REPO', `父目录符号链接超出目标目录：${candidate}`)
    }
  } else if (requireExisting) {
    throw new ReviewToolError('FILE_NOT_FOUND', `目标文件不存在：${candidate}`)
  }
  if (requireExisting) {
    let stats
    try {
      stats = lstatSync(resolved)
    } catch (error) {
      if (error.code === 'ENOENT') throw new ReviewToolError('FILE_NOT_FOUND', `目标文件不存在：${candidate}`)
      throw new ReviewToolError('FILE_UNAVAILABLE', `无法访问目标文件：${candidate}`)
    }
    if (stats.isSymbolicLink()) {
      let targetReal
      try {
        targetReal = realpathSync(resolved)
      } catch {
        throw new ReviewToolError('SYMLINK_OUTSIDE_REPO', `符号链接目标无效或不可访问：${candidate}`)
      }
      if (isPathOutside(root, targetReal)) {
        throw new ReviewToolError('SYMLINK_OUTSIDE_REPO', `符号链接指向目标目录外：${candidate}`)
      }
    }
  }
  return toPosix(rel)
}

function gitEnv() {
  const nullConfig = process.platform === 'win32' ? 'NUL' : '/dev/null'
  return {
    ...process.env,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL ?? nullConfig,
    LANG: 'C',
    LC_ALL: 'C',
  }
}

function runGit(repository, args, options = {}) {
  const result = spawnSync(
    'git',
    ['-C', repository, '--literal-pathspecs', '-c', 'core.fsmonitor=false', '-c', 'color.ui=false', ...args],
    {
      env: gitEnv(),
      maxBuffer: MAX_GIT_OUTPUT,
    },
  )
  if (result.error) {
    throw new ReviewToolError('GIT_EXECUTION_FAILED', `执行 git 失败：${result.error.message}`)
  }
  if (!options.allowFailure && result.status !== 0) {
    const detail = result.stderr.toString('utf8').trim() || `git exit ${result.status}`
    throw new ReviewToolError(options.errorCode ?? 'GIT_COMMAND_FAILED', detail)
  }
  return result
}

function gitRepositoryRoot(candidate) {
  const result = runGit(candidate, ['rev-parse', '--show-toplevel'], {
    errorCode: 'NOT_A_GIT_REPO',
  })
  return realpathSync(result.stdout.toString('utf8').trim())
}

function resolveHeadCommit(repository) {
  const result = runGit(repository, ['rev-parse', '--verify', 'HEAD^{commit}'], {
    allowFailure: true,
  })
  return result.status === 0 ? result.stdout.toString('utf8').trim() : null
}

function resolveCommit(repository, label, ref) {
  const result = runGit(
    repository,
    ['-c', 'core.warnAmbiguousRefs=true', 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`],
    { allowFailure: true },
  )
  const stderr = result.stderr.toString('utf8')
  if (/\bambiguous\b/iu.test(stderr)) {
    throw new ReviewToolError('AMBIGUOUS_REF', `${label} 引用存在歧义，请使用完整引用或提交 SHA：${ref}`)
  }
  if (result.status !== 0) {
    throw new ReviewToolError('INVALID_REF', `无法解析 ${label} 引用 ${ref}：${stderr.trim()}`)
  }
  const commits = result.stdout.toString('utf8').trim().split(/\r?\n/u).filter(Boolean)
  if (commits.length !== 1) {
    throw new ReviewToolError('INVALID_REF', `${label} 引用未解析为唯一提交：${ref}`)
  }
  return commits[0]
}

function resolveMergeBase(repository, baseSha, headSha) {
  const result = runGit(repository, ['merge-base', '--all', baseSha, headSha], {
    allowFailure: true,
  })
  if (result.status !== 0) {
    throw new ReviewToolError('NO_MERGE_BASE', `无法计算 ${baseSha} 与 ${headSha} 的共同祖先`)
  }
  const bases = result.stdout.toString('utf8').trim().split(/\r?\n/u).filter(Boolean)
  if (bases.length !== 1) {
    throw new ReviewToolError('AMBIGUOUS_MERGE_BASE', `共同祖先不唯一（共 ${bases.length} 个），请指定固定提交`)
  }
  return bases[0]
}

function splitNull(buffer) {
  const parts = []
  let start = 0
  for (let i = 0; i < buffer.length; i += 1) {
    if (buffer[i] !== 0) continue
    if (i > start) parts.push(buffer.subarray(start, i).toString('utf8'))
    start = i + 1
  }
  if (start < buffer.length) parts.push(buffer.subarray(start).toString('utf8'))
  return parts
}

function parseNameStatus(buffer) {
  const tokens = splitNull(buffer)
  const entries = []
  for (let i = 0; i < tokens.length; ) {
    const rawStatus = tokens[i++]
    if (!rawStatus) continue
    const code = rawStatus[0]
    if (code === 'R' || code === 'C') {
      const oldPath = tokens[i++]
      const newPath = tokens[i++]
      entries.push({ status: code, old_path: oldPath, path: newPath })
    } else {
      const filePath = tokens[i++]
      entries.push({ status: code, old_path: null, path: filePath })
    }
  }
  return entries
}
function entryMetadataFromMode(gitMode) {
  if (!gitMode) return null
  if (gitMode === '120000') return { git_mode: '120000', file_type: 'symlink' }
  if (gitMode === '160000') return { git_mode: '160000', file_type: 'gitlink' }
  if (gitMode === '100755') return { git_mode: '100755', file_type: 'executable' }
  return { git_mode: gitMode, file_type: 'file' }
}

function probeBinaryHead(fullPath, size) {
  const probeLen = Math.min(size, BINARY_PROBE_BYTES)
  if (probeLen <= 0) return { isBinary: false, headHash: sha256(Buffer.alloc(0)) }
  const fd = openSync(fullPath, 'r')
  try {
    const buf = Buffer.allocUnsafe(probeLen)
    let offset = 0
    while (offset < probeLen) {
      const bytesRead = readSync(fd, buf, offset, probeLen - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    const slice = buf.subarray(0, offset)
    return { isBinary: slice.includes(0), headHash: sha256(slice) }
  } finally {
    closeSync(fd)
  }
}

function readWorkingTreeInput(repository, relativePath) {
  const realRoot = realpathSync(repository)
  const fullPath = path.join(realRoot, relativePath)
  if (isPathOutside(realRoot, fullPath)) {
    return { state: 'unavailable', reason: 'path_outside_repo', buffer: null, metadata: null }
  }
  const parentDir = path.dirname(fullPath)
  let parentReal
  try {
    parentReal = realpathSync(parentDir)
  } catch (error) {
    if (error.code === 'ENOENT') return { state: 'missing', buffer: null, metadata: null }
    return { state: 'unavailable', reason: error.code ?? 'stat_failed', buffer: null, metadata: null }
  }
  if (isPathOutside(realRoot, parentReal)) {
    return { state: 'unavailable', reason: 'symlink_outside_repo', buffer: null, metadata: null }
  }
  let stats
  try {
    stats = lstatSync(fullPath)
  } catch (error) {
    if (error.code === 'ENOENT') return { state: 'missing', buffer: null, metadata: null }
    return { state: 'unavailable', reason: error.code ?? 'stat_failed', buffer: null, metadata: null }
  }
  if (stats.isSymbolicLink()) {
    const target = Buffer.from(readlinkSync(fullPath), 'utf8')
    return { state: 'ok', buffer: target, metadata: entryMetadataFromMode('120000') }
  }
  if (!stats.isFile()) {
    return { state: 'unavailable', reason: 'not_a_regular_file', buffer: null, metadata: null }
  }
  const mode = (stats.mode & 0o111) !== 0 ? '100755' : '100644'
  const metadata = entryMetadataFromMode(mode)
  if (stats.size > MAX_REVIEW_BYTES) {
    return { state: 'oversized', reason: 'file_too_large', size: stats.size, buffer: null, metadata }
  }
  const probe = probeBinaryHead(fullPath, stats.size)
  if (probe.isBinary) {
    return { state: 'binary', reason: 'binary', size: stats.size, head_sha256: probe.headHash, buffer: null, metadata }
  }
  return { state: 'ok', buffer: readFileSync(fullPath), metadata }
}

function readGitObjectInput(repository, spec, metadata) {
  if (metadata?.file_type === 'gitlink') {
    return { state: 'unavailable', reason: 'submodule_not_supported', buffer: null, metadata }
  }
  const sizeRes = runGit(repository, ['cat-file', '-s', spec], { allowFailure: true })
  if (sizeRes.status !== 0) return { state: 'missing', buffer: null, metadata: null }
  const size = Number(sizeRes.stdout.toString('utf8').trim())
  if (Number.isFinite(size) && size > MAX_REVIEW_BYTES) {
    return { state: 'oversized', reason: 'file_too_large', size, buffer: null, metadata }
  }
  const contentRes = runGit(repository, ['cat-file', '-p', spec], { allowFailure: true })
  if (contentRes.status !== 0) {
    return { state: 'unavailable', reason: 'git_read_failed', buffer: null, metadata }
  }
  return { state: 'ok', buffer: contentRes.stdout, metadata }
}

function readGitTreeMetadata(repository, commit, relativePath) {
  if (!commit || commit === EMPTY_TREE_SHA) return null
  const res = runGit(repository, ['ls-tree', '-z', commit, '--', relativePath], { allowFailure: true })
  if (res.status !== 0 || res.stdout.length === 0) return null
  const line = splitNull(res.stdout)[0] ?? ''
  const mode = line.split(' ')[0]
  return entryMetadataFromMode(mode)
}

function readIndexMetadata(repository, relativePath) {
  const res = runGit(repository, ['ls-files', '--stage', '-z', '--', relativePath], { allowFailure: true })
  if (res.status !== 0 || res.stdout.length === 0) return null
  const line = splitNull(res.stdout)[0] ?? ''
  const mode = line.split(' ')[0]
  return entryMetadataFromMode(mode)
}

function isText(buffer) {
  if (buffer === null) return true
  if (buffer.includes(0)) return false
  return Buffer.from(buffer.toString('utf8'), 'utf8').equals(buffer)
}

function sourceLines(buffer) {
  if (buffer === null || buffer.length === 0) return []
  const normalized = buffer.toString('utf8').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const lines = normalized.split('\n')
  if (lines.at(-1) === '') lines.pop()
  return lines
}

function allLinesRange(buffer) {
  const count = sourceLines(buffer).length
  return count === 0 ? [] : [{ start: 1, end: count }]
}

function parsePatchHunks(patchBuffer) {
  const hunks = []
  const patch = patchBuffer.toString('utf8')
  const pattern = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm
  for (const match of patch.matchAll(pattern)) {
    const beforeCount = match[2] === undefined ? 1 : Number(match[2])
    const afterCount = match[4] === undefined ? 1 : Number(match[4])
    const before = beforeCount > 0 ? { start: Number(match[1]), end: Number(match[1]) + beforeCount - 1 } : null
    const after = afterCount > 0 ? { start: Number(match[3]), end: Number(match[3]) + afterCount - 1 } : null
    hunks.push({ before, after })
  }
  return hunks
}

function parseChangedRanges(patchBuffer) {
  const hunks = parsePatchHunks(patchBuffer)
  return {
    before: hunks.map((h) => h.before).filter(Boolean),
    after: hunks.map((h) => h.after).filter(Boolean),
  }
}

function mergeRanges(ranges) {
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end)
  const merged = []
  for (const r of sorted) {
    const last = merged.at(-1)
    if (last && r.start <= last.end + 1) last.end = Math.max(last.end, r.end)
    else merged.push({ start: r.start, end: r.end })
  }
  return merged
}

function intersectRanges(rangesA, rangesB) {
  const out = []
  for (const a of rangesA) {
    for (const b of rangesB) {
      const start = Math.max(a.start, b.start)
      const end = Math.min(a.end, b.end)
      if (start <= end) out.push({ start, end })
    }
  }
  return mergeRanges(out)
}

function subtractRanges(ranges, excluded) {
  let current = mergeRanges(ranges)
  for (const ex of mergeRanges(excluded)) {
    const next = []
    for (const r of current) {
      if (ex.end < r.start || ex.start > r.end) {
        next.push(r)
      } else {
        if (ex.start > r.start) next.push({ start: r.start, end: ex.start - 1 })
        if (ex.end < r.end) next.push({ start: ex.end + 1, end: r.end })
      }
    }
    current = next
  }
  return current
}

function extractMetadataChanges(patchBuffer) {
  const pattern = /^(?:old mode|new mode|new file mode|deleted file mode|similarity index|rename from|rename to|copy from|copy to) .+$/
  return patchBuffer.toString('utf8').split('\n').filter((line) => pattern.test(line))
}

function diffHunksNoIndex(beforeBuf, afterBuf) {
  if (beforeBuf === null) return allLinesRange(afterBuf).map((after) => ({ before: null, after }))
  if (afterBuf === null) return allLinesRange(beforeBuf).map((before) => ({ before, after: null }))
  if (beforeBuf.equals(afterBuf)) return []
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cr-diff-'))
  try {
    const left = path.join(dir, 'before')
    const right = path.join(dir, 'after')
    writeFileSync(left, beforeBuf)
    writeFileSync(right, afterBuf)
    const res = spawnSync(
      'git',
      ['-c', 'color.ui=false', 'diff', '--no-index', '--no-ext-diff', '--no-textconv', '--no-color', '--unified=0', '--', left, right],
      { env: gitEnv(), maxBuffer: MAX_GIT_OUTPUT },
    )
    if (res.error || (res.status !== 0 && res.status !== 1)) {
      throw new ReviewToolError('DIFF_FAILED', '无法计算文本差异范围')
    }
    return parsePatchHunks(res.stdout)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function diffBuffersNoIndex(beforeBuf, afterBuf) {
  const hunks = diffHunksNoIndex(beforeBuf, afterBuf)
  return {
    before: hunks.map((h) => h.before).filter(Boolean),
    after: hunks.map((h) => h.after).filter(Boolean),
  }
}

function detectExclusion(beforeInput, afterInput) {
  for (const input of [beforeInput, afterInput]) {
    if (input.state === 'oversized') return 'file_too_large'
    if (input.state === 'binary') return 'binary'
    if (input.state === 'unavailable') return input.reason ?? 'unavailable'
  }
  if (!isText(beforeInput.buffer) || !isText(afterInput.buffer)) return 'binary'
  return null
}

function excludedSideFp(input) {
  if (!input || input.state === 'missing') return 'missing'
  const digest = input.head_sha256 ?? (input.buffer !== null ? sha256(input.buffer) : '')
  const size = input.size ?? input.buffer?.length ?? ''
  return `${input.state}:${input.reason ?? ''}:${size}:${digest}:${input.metadata?.git_mode ?? ''}`
}

const MISSING_INPUT = { state: 'missing', buffer: null, metadata: null }

function buildRecord({ source, status, filePath, oldPath = null, beforeInput, afterInput, patchBuffer = null, changedRanges = null, priorMetadataChanges = [] }) {
  const id = `${source}:${filePath}`
  const excludedReason = detectExclusion(beforeInput, afterInput)
  if (excludedReason) {
    return {
      excluded: {
        id,
        source,
        path: filePath,
        old_path: oldPath,
        status,
        reason: excludedReason,
        fingerprint: `${excludedReason}|${excludedSideFp(beforeInput)}|${excludedSideFp(afterInput)}`,
      },
    }
  }
  const ranges = changedRanges ?? (patchBuffer ? parseChangedRanges(patchBuffer) : { before: [], after: [] })
  const metadataChanges = patchBuffer ? extractMetadataChanges(patchBuffer) : []
  return {
    item: {
      id,
      source,
      path: filePath,
      old_path: oldPath,
      status,
      changed_ranges: ranges,
      metadata_changes: metadataChanges,
      ...(priorMetadataChanges.length > 0 ? { prior_metadata_changes: priorMetadataChanges } : {}),
      _hunks: patchBuffer ? parsePatchHunks(patchBuffer) : null,
      _before: beforeInput,
      _after: afterInput,
    },
  }
}

function collectGitDiffLayer(repository, source, diffArgs, readBefore, readAfter) {
  const nameRes = runGit(repository, [
    'diff', '--no-ext-diff', '--no-textconv', '--no-color', '-M', '--ignore-submodules=none', '--name-status', '-z', ...diffArgs, '--',
  ])
  const items = []
  const excluded = []
  for (const entry of parseNameStatus(nameRes.stdout)) {
    const beforePath = entry.old_path ?? entry.path
    const beforeInput = entry.status === 'A' ? MISSING_INPUT : readBefore(beforePath)
    const afterInput = entry.status === 'D' ? MISSING_INPUT : readAfter(entry.path)
    const preExcluded = detectExclusion(beforeInput, afterInput)
    let patchBuffer = null
    if (!preExcluded) {
      const pathArgs = entry.old_path ? [entry.old_path, entry.path] : [entry.path]
      patchBuffer = runGit(repository, [
        'diff', '--no-ext-diff', '--no-textconv', '--no-color', '-M', '--ignore-submodules=none', '--unified=0', ...diffArgs, '--', ...pathArgs,
      ]).stdout
    }
    const built = buildRecord({
      source,
      status: entry.status,
      filePath: entry.path,
      oldPath: entry.old_path,
      beforeInput,
      afterInput,
      patchBuffer,
    })
    if (built.excluded) excluded.push(built.excluded)
    else items.push(built.item)
  }
  return { items, excluded }
}

function collectWorkspace(repository) {
  const root = gitRepositoryRoot(repository)
  const headSha = resolveHeadCommit(root)
  const baseTree = headSha ?? EMPTY_TREE_SHA
  const readHead = (p) => (headSha ? readGitObjectInput(root, `${headSha}:${p}`, readGitTreeMetadata(root, headSha, p)) : MISSING_INPUT)
  const readIdx = (p) => readGitObjectInput(root, `:${p}`, readIndexMetadata(root, p))
  const readWt = (p) => readWorkingTreeInput(root, p)

  const staged = collectGitDiffLayer(root, 'staged', ['--cached', baseTree], readHead, readIdx)
  const unstaged = collectGitDiffLayer(root, 'unstaged', [], readIdx, readWt)
  const untrackedPaths = splitNull(
    runGit(root, ['ls-files', '--others', '--exclude-standard', '-z', '--']).stdout,
  ).sort()

  const items = [...staged.items, ...unstaged.items]
  const excluded = [...staged.excluded, ...unstaged.excluded]
  for (const filePath of untrackedPaths) {
    const afterInput = readWt(filePath)
    const built = buildRecord({
      source: 'untracked',
      status: 'untracked',
      filePath,
      beforeInput: MISSING_INPUT,
      afterInput,
      changedRanges: { before: [], after: allLinesRange(afterInput.buffer) },
    })
    if (built.excluded) excluded.push(built.excluded)
    else items.push(built.item)
  }
  return { mode: 'workspace', repository_root: root, target: { head_sha: headSha }, items, excluded }
}

function collectRange(repository, baseRef, headRef) {
  const root = gitRepositoryRoot(repository)
  const baseSha = resolveCommit(root, 'base', baseRef)
  const headSha = resolveCommit(root, 'head', headRef)
  const mergeBaseSha = resolveMergeBase(root, baseSha, headSha)
  const readBase = (p) => readGitObjectInput(root, `${mergeBaseSha}:${p}`, readGitTreeMetadata(root, mergeBaseSha, p))
  const readHead = (p) => readGitObjectInput(root, `${headSha}:${p}`, readGitTreeMetadata(root, headSha, p))
  const layer = collectGitDiffLayer(root, 'range', [mergeBaseSha, headSha], readBase, readHead)
  return {
    mode: 'range',
    repository_root: root,
    target: { base_ref: baseRef, head_ref: headRef, base_sha: baseSha, head_sha: headSha, merge_base_sha: mergeBaseSha },
    items: layer.items,
    excluded: layer.excluded,
  }
}

function collectExplicitFiles(repository, files) {
  const root = realpathSync(repository)
  const uniquePaths = [...new Set(files.map((f) => normalizeRelativePath(root, f, true)))].sort()
  const items = []
  const excluded = []
  for (const filePath of uniquePaths) {
    const afterInput = readWorkingTreeInput(root, filePath)
    const built = buildRecord({
      source: 'file',
      status: 'current',
      filePath,
      beforeInput: MISSING_INPUT,
      afterInput,
      changedRanges: { before: [], after: allLinesRange(afterInput.buffer) },
    })
    if (built.excluded) excluded.push(built.excluded)
    else items.push(built.item)
  }
  return {
    mode: 'files',
    repository_root: root,
    target: { files: uniquePaths },
    items,
    excluded,
  }
}
const SOURCE_PRIORITY = { unstaged: 6, untracked: 5, delta: 4, staged: 3, committed: 2, range: 1, file: 1 }

function loadScope(scopeDir) {
  const resolvedDir = realpathSync(scopeDir)
  const filePath = path.join(resolvedDir, 'scope.json')
  if (!existsSync(filePath)) {
    throw new ReviewToolError('SCOPE_NOT_FOUND', `找不到冻结范围文件：${filePath}`)
  }
  const scope = JSON.parse(readFileSync(filePath, 'utf8'))
  if (scope.format_version !== FORMAT_VERSION) {
    throw new ReviewToolError('UNSUPPORTED_SCOPE_VERSION', `不支持的 scope 版本：${scope.format_version}`)
  }
  return { scopeDir: resolvedDir, scope }
}

function readFrozenSnapshot(scopeDir, meta) {
  if (!meta) return MISSING_INPUT
  const buf = readFileSync(path.join(scopeDir, meta.file))
  if (sha256(buf) !== meta.sha256) {
    throw new ReviewToolError('SNAPSHOT_CORRUPT', `快照摘要校验失败：${meta.file}`)
  }
  return { state: 'ok', buffer: buf, metadata: { git_mode: meta.git_mode, file_type: meta.file_type } }
}

function inputsMatch(a, b) {
  if (a.state !== b.state) return false
  if (a.state !== 'ok' && a.state !== 'missing') return false
  const sameBuf = (a.buffer === null && b.buffer === null) || (a.buffer !== null && b.buffer !== null && a.buffer.equals(b.buffer))
  const sameMode = (a.metadata?.git_mode ?? null) === (b.metadata?.git_mode ?? null)
  return sameBuf && sameMode
}

function cloneFrozenPriorItem(priorDir, item) {
  return {
    id: item.id,
    source: item.source,
    path: item.path,
    old_path: item.old_path ?? null,
    status: item.status,
    changed_ranges: item.changed_ranges ?? { before: [], after: [] },
    metadata_changes: item.metadata_changes ?? [],
    ...(item.prior_metadata_changes?.length ? { prior_metadata_changes: item.prior_metadata_changes } : {}),
    _before: readFrozenSnapshot(priorDir, item.before),
    _after: readFrozenSnapshot(priorDir, item.after),
  }
}

function carryPriorMetadata(priorItem, afterInput) {
  if (!priorItem) return []
  const all = [...(priorItem.metadata_changes ?? []), ...(priorItem.prior_metadata_changes ?? [])]
  if (all.length === 0) return []
  const sameAfterMode = (priorItem.after?.git_mode ?? null) === (afterInput?.metadata?.git_mode ?? null)
  const filtered = sameAfterMode ? all : all.filter((line) => !/^(?:old|new|new file|deleted file) mode /u.test(line))
  return [...new Set(filtered)]
}

function deltaModeChanges(beforeInput, afterInput) {
  const bMode = beforeInput.metadata?.git_mode
  const aMode = afterInput.metadata?.git_mode
  if (beforeInput.state === 'missing' && aMode) return [`new file mode ${aMode}`]
  if (afterInput.state === 'missing' && bMode) return [`deleted file mode ${bMode}`]
  if (bMode && aMode && bMode !== aMode) return [`old mode ${bMode}`, `new mode ${aMode}`]
  return []
}

function incrementalMetadataChanges(entry, beforeInput, isRename) {
  const modeDiff = deltaModeChanges(beforeInput, entry._after)
  if (!isRename) return modeDiff
  const renameLines = (entry.metadata_changes ?? []).filter((l) => /^(?:similarity index|rename |copy )/u.test(l))
  return [...new Set([...renameLines, ...modeDiff])]
}

function collectSinceScopeFiles(root, priorDir, prior, normalizedExtra) {
  const priorItemsByPath = new Map()
  for (const item of [...(prior.unchanged_items ?? []), ...(prior.items ?? [])]) {
    priorItemsByPath.set(item.path, item)
  }
  const priorExcludedPaths = new Set((prior.excluded ?? []).map((e) => e.path))
  const priorFiles = prior.target?.files ?? []
  const allFiles = [...new Set([...priorFiles, ...priorItemsByPath.keys(), ...priorExcludedPaths, ...normalizedExtra])].sort()

  const items = []
  const excluded = []
  const unchangedItems = []
  for (const filePath of allFiles) {
    const priorItem = priorItemsByPath.get(filePath)
    const wasExcluded = priorExcludedPaths.has(filePath)
    const afterInput = readWorkingTreeInput(root, filePath)
    if (priorItem) {
      const beforeInput = readFrozenSnapshot(priorDir, priorItem.after)
      if (inputsMatch(beforeInput, afterInput)) {
        unchangedItems.push(cloneFrozenPriorItem(priorDir, priorItem))
        continue
      }
      const status = beforeInput.state === 'missing' ? 'A' : afterInput.state === 'missing' ? 'D' : 'M'
      const preExcluded = detectExclusion(beforeInput, afterInput)
      const built = buildRecord({
        source: 'delta',
        status,
        filePath,
        beforeInput,
        afterInput,
        changedRanges: preExcluded ? null : diffBuffersNoIndex(beforeInput.buffer, afterInput.buffer),
        priorMetadataChanges: carryPriorMetadata(priorItem, afterInput),
      })
      if (built.excluded) excluded.push(built.excluded)
      else {
        built.item.metadata_changes = deltaModeChanges(beforeInput, afterInput)
        items.push(built.item)
      }
    } else if (wasExcluded) {
      if (afterInput.state === 'missing') continue
      const built = buildRecord({
        source: 'file',
        status: 'current',
        filePath,
        beforeInput: MISSING_INPUT,
        afterInput,
        changedRanges: { before: [], after: allLinesRange(afterInput.buffer) },
      })
      if (built.excluded) excluded.push(built.excluded)
      else items.push({ ...built.item, id: `delta:${filePath}`, source: 'delta', status: 'M' })
    } else {
      if (afterInput.state === 'missing') continue
      const built = buildRecord({
        source: 'delta',
        status: 'A',
        filePath,
        beforeInput: MISSING_INPUT,
        afterInput,
        changedRanges: { before: [], after: allLinesRange(afterInput.buffer) },
      })
      if (built.excluded) excluded.push(built.excluded)
      else items.push(built.item)
    }
  }
  return {
    mode: 'since-scope',
    repository_root: root,
    target: {
      prior_scope_dir: priorDir,
      head_sha: null,
      base_mode: 'files',
      files: allFiles,
      ...(normalizedExtra.length > 0 ? { extra_files: normalizedExtra } : {}),
    },
    items,
    excluded,
    unchanged_items: unchangedItems,
  }
}

function filterIncrementalRanges(beforeBuf, afterBuf, priorIndexBuf, priorWorktreeBuf, precomputedHunks = null) {
  const hunks = precomputedHunks ?? diffHunksNoIndex(beforeBuf, afterBuf)
  const fromIdx = diffBuffersNoIndex(priorIndexBuf, afterBuf)
  const fromWt = diffBuffersNoIndex(priorWorktreeBuf, afterBuf)
  const allowedAfter = intersectRanges(fromIdx.after, fromWt.after)
  const divIdx = diffBuffersNoIndex(beforeBuf, priorIndexBuf)
  const divWt = diffBuffersNoIndex(beforeBuf, priorWorktreeBuf)
  const alreadyDivergedBefore = mergeRanges([...divIdx.before, ...divWt.before])
  const before = []
  const after = []
  for (const h of hunks) {
    const afterKeep = h.after ? intersectRanges([h.after], allowedAfter) : []
    if (afterKeep.length > 0) {
      after.push(...afterKeep)
      if (h.before) {
        const freshBefore = subtractRanges([h.before], alreadyDivergedBefore)
        before.push(...(freshBefore.length > 0 ? freshBefore : [h.before]))
      }
    } else if (h.before && !h.after) {
      before.push(...subtractRanges([h.before], alreadyDivergedBefore))
    }
  }
  return { before: mergeRanges(before), after: mergeRanges(after) }
}

function filterUnstagedRanges(entry, priorIndexBuf, priorWorktreeBuf) {
  const indexDelta = diffBuffersNoIndex(priorIndexBuf, entry._before.buffer)
  const wtDelta = diffBuffersNoIndex(priorWorktreeBuf, entry._after.buffer)
  const priorDiv = diffBuffersNoIndex(entry._before.buffer, priorWorktreeBuf)
  const stillPriorDivergedAfter = subtractRanges(
    diffBuffersNoIndex(priorIndexBuf, entry._after.buffer).after,
    wtDelta.after,
  )
  const before = []
  const after = []
  for (const h of entry._hunks ?? []) {
    const beforeHitIdx = h.before ? intersectRanges([h.before], indexDelta.after) : []
    const afterHitWt = h.after ? intersectRanges([h.after], wtDelta.after) : []
    const afterCancel = h.after ? subtractRanges([h.after], stillPriorDivergedAfter) : []
    const beforeNewDel = h.before && !h.after ? subtractRanges([h.before], priorDiv.before) : []
    if (beforeHitIdx.length > 0) {
      before.push(...beforeHitIdx)
      after.push(...afterCancel)
    }
    if (afterHitWt.length > 0) {
      after.push(...afterHitWt)
      if (h.before) {
        const freshBefore = subtractRanges([h.before], priorDiv.before)
        before.push(...(freshBefore.length > 0 ? freshBefore : [h.before]))
      }
    }
    if (beforeHitIdx.length === 0 && afterHitWt.length === 0 && afterCancel.length > 0) {
      after.push(...afterCancel)
    }
    if (beforeNewDel.length > 0) before.push(...beforeNewDel)
  }
  return { before: mergeRanges(before), after: mergeRanges(after) }
}

function buildPriorGitIndex(root, priorDir, prior) {
  const priorHead = prior.target?.head_sha ?? null
  const allItems = [...(prior.unchanged_items ?? []), ...(prior.items ?? [])]
  const stagedByPath = new Map()
  const unstagedByPath = new Map()
  const untrackedByPath = new Map()
  const bestByPath = new Map()
  for (const item of allItems) {
    if (item.source === 'staged') stagedByPath.set(item.path, item)
    if (item.source === 'unstaged') unstagedByPath.set(item.path, item)
    if (item.source === 'untracked') untrackedByPath.set(item.path, item)
    const rank = SOURCE_PRIORITY[item.source] ?? 0
    const existing = bestByPath.get(item.path)
    if (!existing || rank >= existing.rank) bestByPath.set(item.path, { rank, item })
  }
  const excludedPaths = new Set((prior.excluded ?? []).map((e) => e.path))
  const readPriorHead = (p) => (priorHead ? readGitObjectInput(root, `${priorHead}:${p}`, readGitTreeMetadata(root, priorHead, p)) : MISSING_INPUT)
  const readPriorIndex = (p) => (stagedByPath.has(p) ? readFrozenSnapshot(priorDir, stagedByPath.get(p).after) : readPriorHead(p))
  const readPriorWorktree = (p) => (bestByPath.has(p) ? readFrozenSnapshot(priorDir, bestByPath.get(p).item.after) : readPriorHead(p))
  const priorBestItem = (p) => bestByPath.get(p)?.item ?? null
  const samePriorLayer = (priorItem, entry) => Boolean(
    priorItem
    && priorItem.status === entry.status
    && (priorItem.old_path ?? null) === (entry.old_path ?? null)
    && inputsMatch(readFrozenSnapshot(priorDir, priorItem.before), entry._before)
    && inputsMatch(readFrozenSnapshot(priorDir, priorItem.after), entry._after),
  )
  return {
    priorHead,
    allItems,
    stagedByPath,
    unstagedByPath,
    untrackedByPath,
    excludedPaths,
    readPriorHead,
    readPriorIndex,
    readPriorWorktree,
    priorBestItem,
    samePriorLayer,
  }
}

function collectSinceScopeGit(root, priorDir, prior, normalizedExtra) {
  const ctx = buildPriorGitIndex(root, priorDir, prior)
  const currentHead = resolveHeadCommit(root)
  const ws = collectWorkspace(root)
  const wsState = workspaceStateSnapshot(ws)

  let committed = { items: [], excluded: [] }
  if ((ctx.priorHead ?? EMPTY_TREE_SHA) !== (currentHead ?? EMPTY_TREE_SHA)) {
    const readCurrHead = (p) => (currentHead ? readGitObjectInput(root, `${currentHead}:${p}`, readGitTreeMetadata(root, currentHead, p)) : MISSING_INPUT)
    committed = collectGitDiffLayer(root, 'committed', [ctx.priorHead ?? EMPTY_TREE_SHA, currentHead ?? EMPTY_TREE_SHA], ctx.readPriorHead, readCurrHead)
  }

  const items = []
  const excluded = [...committed.excluded, ...ws.excluded]
  const unchangedItems = []
  const handledPriorIds = new Set()
  const emittedPaths = new Set()
  const renamedFromPaths = new Set()
  const liveUnstagedPaths = new Set([...ws.items, ...ws.excluded].filter((x) => x.source === 'unstaged').map((x) => x.path))
  const excludedPathSet = new Set(excluded.map((e) => e.path))

  for (const entry of committed.items) {
    const refPath = entry.old_path ?? entry.path
    const isRename = Boolean(entry.old_path && entry.old_path !== entry.path)
    const wasExcluded = ctx.excludedPaths.has(refPath)
    const priorWt = wasExcluded ? MISSING_INPUT : ctx.readPriorWorktree(refPath)
    const priorIdx = wasExcluded ? MISSING_INPUT : ctx.readPriorIndex(refPath)
    if (!isRename && !wasExcluded && (inputsMatch(entry._after, priorWt) || inputsMatch(entry._after, priorIdx))) {
      continue
    }
    const beforeInput = wasExcluded ? MISSING_INPUT : ctx.priorBestItem(refPath) ? priorWt : entry._before
    const ranges = !wasExcluded && ctx.priorBestItem(refPath)
      ? filterIncrementalRanges(beforeInput.buffer, entry._after.buffer, priorIdx.buffer, priorWt.buffer)
      : diffBuffersNoIndex(beforeInput.buffer, entry._after.buffer)
    const priorMeta = carryPriorMetadata(ctx.priorBestItem(refPath), entry._after)
    const metaChanges = ctx.priorBestItem(refPath) ? incrementalMetadataChanges(entry, beforeInput, isRename) : entry.metadata_changes
    items.push({
      ...entry,
      _before: beforeInput,
      changed_ranges: ranges,
      metadata_changes: metaChanges,
      ...(priorMeta.length > 0 ? { prior_metadata_changes: priorMeta } : {}),
    })
    emittedPaths.add(entry.path)
    if (isRename) renamedFromPaths.add(entry.old_path)
  }

  for (const entry of ws.items.filter((i) => i.source === 'staged')) {
    const priorStaged = ctx.stagedByPath.get(entry.path)
    if (ctx.samePriorLayer(priorStaged, entry)) {
      unchangedItems.push(cloneFrozenPriorItem(priorDir, priorStaged))
      handledPriorIds.add(priorStaged.id)
      continue
    }
    const refPath = entry.old_path ?? entry.path
    const isRename = Boolean(entry.old_path && entry.old_path !== entry.path)
    const wasExcluded = ctx.excludedPaths.has(refPath)
    if (liveUnstagedPaths.has(entry.path) || priorStaged) {
      const priorBest = ctx.priorBestItem(refPath)
      const beforeInput = priorStaged ? readFrozenSnapshot(priorDir, priorStaged.after) : wasExcluded ? MISSING_INPUT : entry._before
      const ranges = wasExcluded
        ? diffBuffersNoIndex(beforeInput.buffer, entry._after.buffer)
        : priorStaged || (priorBest && !isRename)
          ? filterIncrementalRanges(
            beforeInput.buffer,
            entry._after.buffer,
            ctx.readPriorIndex(refPath).buffer,
            ctx.readPriorWorktree(refPath).buffer,
            priorStaged ? null : entry._hunks,
          )
          : entry.changed_ranges
      const priorMeta = carryPriorMetadata(priorStaged ?? priorBest, entry._after)
      const metaChanges = priorStaged ? incrementalMetadataChanges(entry, beforeInput, isRename) : entry.metadata_changes
      items.push({ ...entry, _before: beforeInput, changed_ranges: ranges, metadata_changes: metaChanges, ...(priorMeta.length > 0 ? { prior_metadata_changes: priorMeta } : {}) })
    } else {
      const priorBest = ctx.priorBestItem(refPath)
      const beforeInput = wasExcluded ? MISSING_INPUT : priorBest ? ctx.readPriorWorktree(refPath) : entry._before
      if (!isRename && priorBest && !wasExcluded && inputsMatch(beforeInput, entry._after)) {
        unchangedItems.push(cloneFrozenPriorItem(priorDir, priorBest))
        handledPriorIds.add(priorBest.id)
        continue
      }
      const ranges = diffBuffersNoIndex(beforeInput.buffer, entry._after.buffer)
      const priorMeta = carryPriorMetadata(priorBest, entry._after)
      const metaChanges = priorBest ? incrementalMetadataChanges(entry, beforeInput, isRename) : entry.metadata_changes
      items.push({ ...entry, _before: beforeInput, changed_ranges: ranges, metadata_changes: metaChanges, ...(priorMeta.length > 0 ? { prior_metadata_changes: priorMeta } : {}) })
    }
    emittedPaths.add(entry.path)
    if (priorStaged) handledPriorIds.add(priorStaged.id)
    if (isRename) renamedFromPaths.add(entry.old_path)
  }

  for (const entry of ws.items.filter((i) => i.source === 'unstaged' || i.source === 'untracked')) {
    const priorSame = entry.source === 'unstaged' ? ctx.unstagedByPath.get(entry.path) : ctx.untrackedByPath.get(entry.path)
    if (ctx.samePriorLayer(priorSame, entry)) {
      unchangedItems.push(cloneFrozenPriorItem(priorDir, priorSame))
      handledPriorIds.add(priorSame.id)
      continue
    }
    const refPath = entry.old_path ?? entry.path
    const wasExcluded = ctx.excludedPaths.has(refPath)
    const indexChanged = entry.source === 'unstaged' && !inputsMatch(entry._before, ctx.readPriorIndex(entry.path))
    if (indexChanged) {
      const priorBest = ctx.priorBestItem(refPath)
      const ranges = priorBest && !wasExcluded
        ? filterUnstagedRanges(entry, ctx.readPriorIndex(refPath).buffer, ctx.readPriorWorktree(refPath).buffer)
        : entry.changed_ranges
      const priorMeta = carryPriorMetadata(priorBest, entry._after)
      const metaChanges = priorBest ? incrementalMetadataChanges(entry, ctx.readPriorWorktree(refPath), Boolean(entry.old_path)) : entry.metadata_changes
      items.push({ ...entry, changed_ranges: ranges, metadata_changes: metaChanges, ...(priorMeta.length > 0 ? { prior_metadata_changes: priorMeta } : {}) })
    } else {
      const priorBest = ctx.priorBestItem(refPath)
      const beforeInput = wasExcluded ? MISSING_INPUT : priorBest ? ctx.readPriorWorktree(refPath) : entry._before
      const ranges = diffBuffersNoIndex(beforeInput.buffer, entry._after.buffer)
      const priorMeta = carryPriorMetadata(priorBest, entry._after)
      const metaChanges = priorBest ? incrementalMetadataChanges(entry, beforeInput, Boolean(entry.old_path)) : entry.metadata_changes
      items.push({ ...entry, _before: beforeInput, changed_ranges: ranges, metadata_changes: metaChanges, ...(priorMeta.length > 0 ? { prior_metadata_changes: priorMeta } : {}) })
    }
    emittedPaths.add(entry.path)
    if (priorSame) handledPriorIds.add(priorSame.id)
  }

  const emittedDeltaPaths = new Set()
  for (const priorItem of ctx.allItems) {
    if (handledPriorIds.has(priorItem.id) || emittedPaths.has(priorItem.path) || renamedFromPaths.has(priorItem.path) || excludedPathSet.has(priorItem.path)) {
      continue
    }
    const liveWt = readWorkingTreeInput(root, priorItem.path)
    const priorAfter = readFrozenSnapshot(priorDir, priorItem.after)
    if (inputsMatch(priorAfter, liveWt)) {
      unchangedItems.push(cloneFrozenPriorItem(priorDir, priorItem))
      handledPriorIds.add(priorItem.id)
      continue
    }
    if (emittedDeltaPaths.has(priorItem.path)) continue
    emittedDeltaPaths.add(priorItem.path)
    const beforeInput = ctx.readPriorWorktree(priorItem.path)
    const status = beforeInput.state === 'missing' ? 'A' : liveWt.state === 'missing' ? 'D' : 'M'
    const preExcluded = detectExclusion(beforeInput, liveWt)
    const built = buildRecord({
      source: 'delta',
      status,
      filePath: priorItem.path,
      beforeInput,
      afterInput: liveWt,
      changedRanges: preExcluded ? null : diffBuffersNoIndex(beforeInput.buffer, liveWt.buffer),
      priorMetadataChanges: carryPriorMetadata(priorItem, liveWt),
    })
    if (built.excluded) {
      excluded.push(built.excluded)
      excludedPathSet.add(priorItem.path)
    } else {
      built.item.metadata_changes = deltaModeChanges(beforeInput, liveWt)
      items.push(built.item)
      emittedPaths.add(priorItem.path)
    }
  }

  for (const filePath of normalizedExtra) {
    if (emittedPaths.has(filePath) || excludedPathSet.has(filePath) || unchangedItems.some((u) => u.path === filePath)) continue
    const beforeInput = ctx.readPriorWorktree(filePath)
    const afterInput = readWorkingTreeInput(root, filePath)
    if (inputsMatch(beforeInput, afterInput)) continue
    const status = beforeInput.state === 'missing' ? 'A' : afterInput.state === 'missing' ? 'D' : 'M'
    const preExcluded = detectExclusion(beforeInput, afterInput)
    const built = buildRecord({
      source: 'delta',
      status,
      filePath,
      beforeInput,
      afterInput,
      changedRanges: preExcluded ? null : diffBuffersNoIndex(beforeInput.buffer, afterInput.buffer),
    })
    if (built.excluded) {
      excluded.push(built.excluded)
      excludedPathSet.add(filePath)
    } else {
      built.item.metadata_changes = deltaModeChanges(beforeInput, afterInput)
      items.push(built.item)
    }
  }

  for (const ex of prior.excluded ?? []) {
    if (emittedPaths.has(ex.path) || excludedPathSet.has(ex.path)) continue
    const liveWt = readWorkingTreeInput(root, ex.path)
    const liveHead = currentHead ? readGitObjectInput(root, `${currentHead}:${ex.path}`, readGitTreeMetadata(root, currentHead, ex.path)) : MISSING_INPUT
    const stillReason = detectExclusion(MISSING_INPUT, liveWt) ?? detectExclusion(MISSING_INPUT, liveHead)
    if (stillReason) {
      const targetInput = detectExclusion(MISSING_INPUT, liveWt) ? liveWt : liveHead
      excluded.push({
        id: `prior_excluded:${ex.path}`,
        source: 'prior_excluded',
        path: ex.path,
        old_path: ex.old_path ?? null,
        status: ex.status ?? 'excluded',
        reason: stillReason,
        fingerprint: `${stillReason}|missing|${excludedSideFp(targetInput)}`,
      })
      excludedPathSet.add(ex.path)
    }
  }

  return {
    mode: 'since-scope',
    repository_root: root,
    target: {
      prior_scope_dir: priorDir,
      head_sha: currentHead,
      base_mode: 'workspace',
      ...(normalizedExtra.length > 0 ? { extra_files: normalizedExtra } : {}),
    },
    workspace_state: wsState,
    items,
    excluded,
    unchanged_items: unchangedItems,
  }
}

function collectSinceScope(repository, priorScopeDir, extraFiles = []) {
  const { scopeDir: priorDir, scope: prior } = loadScope(priorScopeDir)
  const isFilesMode = (prior.target?.base_mode ?? prior.mode) === 'files'
  const root = isFilesMode ? realpathSync(repository) : gitRepositoryRoot(repository)
  if (root !== prior.repository_root) {
    throw new ReviewToolError('REPO_MISMATCH', `仓库路径与上一轮 scope 不一致：${root} !== ${prior.repository_root}`)
  }
  const normalizedExtra = [...new Set(extraFiles.map((f) => normalizeRelativePath(root, f, false)))].sort()
  return isFilesMode
    ? collectSinceScopeFiles(root, priorDir, prior, normalizedExtra)
    : collectSinceScopeGit(root, priorDir, prior, normalizedExtra)
}
function writeSideSnapshot(scopeDir, itemId, side, input) {
  if (!input || input.state !== 'ok' || input.buffer === null) return null
  const fileName = `snapshots/${sha256(itemId).slice(0, 16)}.${side}`
  writeFileSync(path.join(scopeDir, fileName), input.buffer)
  return {
    sha256: sha256(input.buffer),
    line_count: sourceLines(input.buffer).length,
    git_mode: input.metadata?.git_mode ?? null,
    file_type: input.metadata?.file_type ?? null,
    file: fileName,
  }
}

function freezeScope(collection, outRoot = path.join(os.tmpdir(), 'code-review-scopes')) {
  const resolvedOutRoot = resolveClosestExistingRealpath(outRoot)
  const lexicalOutRoot = path.resolve(outRoot)
  if (!isPathOutside(collection.repository_root, resolvedOutRoot) || !isPathOutside(collection.repository_root, lexicalOutRoot)) {
    throw new ReviewToolError('OUT_ROOT_INSIDE_REPO', `冻结目录不能位于目标仓库内：${outRoot}`)
  }
  mkdirSync(outRoot, { recursive: true })
  const tempDir = mkdtempSync(path.join(outRoot, 'scope-'))
  mkdirSync(path.join(tempDir, 'snapshots'), { recursive: true })

  const freezeItem = (prefix) => (raw) => ({
    id: raw.id,
    source: raw.source,
    path: raw.path,
    old_path: raw.old_path,
    status: raw.status,
    changed_ranges: raw.changed_ranges,
    metadata_changes: raw.metadata_changes,
    ...(raw.prior_metadata_changes?.length ? { prior_metadata_changes: raw.prior_metadata_changes } : {}),
    before: writeSideSnapshot(tempDir, `${prefix}:${raw.id}`, 'before', raw._before),
    after: writeSideSnapshot(tempDir, `${prefix}:${raw.id}`, 'after', raw._after),
  })

  const items = collection.items.map(freezeItem('item'))
  const unchangedItems = (collection.unchanged_items ?? []).map(freezeItem('unchanged'))
  const digestPayload = {
    mode: collection.mode,
    repository_root: collection.repository_root,
    target: collection.target,
    items,
    excluded: collection.excluded,
    unchanged_items: unchangedItems,
    ...(collection.workspace_state ? { workspace_state: collection.workspace_state } : {}),
  }
  const inputDigest = sha256(stableJson(digestPayload))
  const scope = {
    format_version: FORMAT_VERSION,
    scope_dir: realpathSync(tempDir),
    input_digest: inputDigest,
    ...digestPayload,
  }
  writeFileSync(path.join(tempDir, 'scope.json'), `${JSON.stringify(scope, null, 2)}\n`)
  return scope
}

function itemFingerprint(item) {
  const sideFp = (s) => (s ? `${s.sha256}:${s.git_mode ?? ''}` : 'null')
  return `${item.id}|${item.status}|${item.old_path ?? ''}|${sideFp(item.before)}|${sideFp(item.after)}`
}

function rawItemFingerprint(raw) {
  const sideFp = (inp) => (inp?.state === 'ok' && inp.buffer !== null ? `${sha256(inp.buffer)}:${inp.metadata?.git_mode ?? ''}` : 'null')
  return `${raw.id}|${raw.status}|${raw.old_path ?? ''}|${sideFp(raw._before)}|${sideFp(raw._after)}`
}

function excludedFingerprint(ex) {
  return `${ex.id}|${ex.status}|${ex.old_path ?? ''}|${ex.reason}|${ex.fingerprint ?? ''}`
}

function workspaceStateSnapshot(ws) {
  return {
    head_sha: ws.target.head_sha,
    items: Object.fromEntries(ws.items.map((i) => [i.id, rawItemFingerprint(i)])),
    excluded: Object.fromEntries(ws.excluded.map((e) => [e.id, excludedFingerprint(e)])),
  }
}

function diffFingerprintMaps(drift, frozenMap, liveMap) {
  for (const key of new Set([...frozenMap.keys(), ...liveMap.keys()])) {
    if (frozenMap.get(key) !== liveMap.get(key)) drift.push(key)
  }
}

function detectDrift(scope) {
  if (scope.mode === 'range') return { fresh: true, drift: [] }
  const drift = []
  if (scope.mode === 'workspace') {
    const live = collectWorkspace(scope.repository_root)
    if (live.target.head_sha !== scope.target.head_sha) drift.push('HEAD')
    diffFingerprintMaps(drift, new Map(scope.items.map((i) => [i.id, itemFingerprint(i)])), new Map(live.items.map((i) => [i.id, rawItemFingerprint(i)])))
    diffFingerprintMaps(drift, new Map((scope.excluded ?? []).map((e) => [e.id, excludedFingerprint(e)])), new Map(live.excluded.map((e) => [e.id, excludedFingerprint(e)])))
  } else if (scope.mode === 'files') {
    const liveItems = new Map()
    const liveExcluded = new Map()
    for (const filePath of scope.target?.files ?? []) {
      const liveInput = readWorkingTreeInput(scope.repository_root, filePath)
      if (liveInput.state === 'missing') {
        drift.push(`file:${filePath}`)
        continue
      }
      const built = buildRecord({ source: 'file', status: 'current', filePath, beforeInput: MISSING_INPUT, afterInput: liveInput })
      if (built.excluded) liveExcluded.set(built.excluded.id, excludedFingerprint(built.excluded))
      else liveItems.set(built.item.id, rawItemFingerprint(built.item))
    }
    diffFingerprintMaps(drift, new Map(scope.items.map((i) => [i.id, itemFingerprint(i)])), liveItems)
    diffFingerprintMaps(drift, new Map((scope.excluded ?? []).map((e) => [e.id, excludedFingerprint(e)])), liveExcluded)
  } else if (scope.mode === 'since-scope') {
    if (scope.workspace_state) {
      const liveWs = workspaceStateSnapshot(collectWorkspace(scope.repository_root))
      if (liveWs.head_sha !== scope.workspace_state.head_sha) drift.push('HEAD')
      diffFingerprintMaps(drift, new Map(Object.entries(scope.workspace_state.items)), new Map(Object.entries(liveWs.items)))
      diffFingerprintMaps(drift, new Map(Object.entries(scope.workspace_state.excluded)), new Map(Object.entries(liveWs.excluded)))
    }
    const live = collectSinceScope(scope.repository_root, scope.target.prior_scope_dir, scope.target.extra_files ?? [])
    if (live.target.head_sha !== scope.target.head_sha) drift.push('HEAD')
    diffFingerprintMaps(
      drift,
      new Map([...scope.items, ...(scope.unchanged_items ?? [])].map((i) => [i.id, itemFingerprint(i)])),
      new Map([...live.items, ...(live.unchanged_items ?? [])].map((i) => [i.id, rawItemFingerprint(i)])),
    )
    diffFingerprintMaps(
      drift,
      new Map((scope.excluded ?? []).map((e) => [e.id, excludedFingerprint(e)])),
      new Map(live.excluded.map((e) => [e.id, excludedFingerprint(e)])),
    )
  }
  const uniqueDrift = [...new Set(drift)].sort()
  return { fresh: uniqueDrift.length === 0, drift: uniqueDrift }
}
function intervalsOverlap(start, end, range) {
  return start <= range.end && range.start <= end
}

function resolveAnchorItem(scope, anchor, side) {
  if (anchor.item_id) {
    const inItems = scope.items.find((i) => i.id === anchor.item_id)
    if (inItems) return { item: inItems, isUnchanged: false }
    const inUnchanged = (scope.unchanged_items ?? []).find((i) => i.id === anchor.item_id)
    if (!inUnchanged) return { error: { code: 'ANCHOR_OUTSIDE_SCOPE', message: `item_id 不在冻结范围内：${anchor.item_id}` } }
    if (!HIGH_RISK_SEVERITIES.has(anchor.severity) && anchor.prior_open !== true) {
      return { error: { code: 'OUTSIDE_REPAIR_DELTA', message: `增量复核中 ${anchor.severity} 不能锚定未改动文件：${inUnchanged.path}` } }
    }
    return { item: inUnchanged, isUnchanged: true }
  }
  const relPath = normalizeRelativePath(scope.repository_root, anchor.path, false)
  const matchesPath = (item) => (side === 'before' ? (item.old_path ?? item.path) === relPath : item.path === relPath)
  let candidates = scope.items.filter((i) => matchesPath(i) && (!anchor.source || i.source === anchor.source))
  let isUnchanged = false
  if (candidates.length === 0 && scope.mode === 'since-scope') {
    const unchanged = (scope.unchanged_items ?? []).filter((i) => matchesPath(i) && (!anchor.source || i.source === anchor.source))
    if (unchanged.length > 0) {
      if (!HIGH_RISK_SEVERITIES.has(anchor.severity) && anchor.prior_open !== true) {
        return { error: { code: 'OUTSIDE_REPAIR_DELTA', message: `增量复核中 ${anchor.severity} 不能锚定未改动文件：${relPath}` } }
      }
      candidates = unchanged
      isUnchanged = true
    }
  }
  if (candidates.length === 0) {
    const inExcluded = (scope.excluded ?? []).some((e) => e.path === relPath)
    return inExcluded
      ? { error: { code: 'ANCHOR_ON_EXCLUDED_ITEM', message: `路径位于排除项（二进制/超大/不可用）：${relPath}` } }
      : { error: { code: 'ANCHOR_OUTSIDE_SCOPE', message: `路径不在冻结范围内：${relPath}` } }
  }
  if (candidates.length > 1) {
    return {
      error: {
        code: 'AMBIGUOUS_LAYER',
        message: `路径 ${relPath} 同时存在于多个层（${candidates.map((c) => c.source).join(', ')}），请指定 source 或 item_id`,
      },
    }
  }
  return { item: candidates[0], isUnchanged }
}

function verifyOneAnchor(scopeDir, scope, anchor, index) {
  const id = anchor?.id ?? `#${index + 1}`
  const fail = (code, message, details = undefined) => ({ ok: false, error: { id, code, message, ...(details ? { details } : {}) } })
  if (!anchor || typeof anchor !== 'object') return fail('INVALID_ANCHOR', '锚点必须是对象')
  if (!VALID_SEVERITIES.has(anchor.severity)) return fail('INVALID_SEVERITY', `severity 须为 P0–P3：${anchor.severity}`)
  if (!anchor.item_id && (typeof anchor.path !== 'string' || anchor.path.length === 0)) {
    return fail('MISSING_PATH', '必须提供 path 或 item_id')
  }
  const kind = anchor.anchor_kind ?? 'line'
  if (kind !== 'line' && kind !== 'file') return fail('INVALID_ANCHOR_KIND', `不支持的 anchor_kind：${kind}`)
  const side = anchor.side ?? 'after'
  if (kind === 'line' && side !== 'before' && side !== 'after') return fail('INVALID_SIDE', `side 须为 before 或 after：${side}`)

  let resolved
  try {
    resolved = resolveAnchorItem(scope, anchor, side)
  } catch (error) {
    return fail(error.code ?? 'INVALID_PATH', error.message)
  }
  if (resolved.error) return fail(resolved.error.code, resolved.error.message)
  const item = resolved.item

  if (kind === 'file') {
    if (!Array.isArray(anchor.metadata_changes) || anchor.metadata_changes.length === 0) {
      return fail('MISSING_METADATA_CHANGES', 'file 锚点必须提供非空 metadata_changes')
    }
    const allowPriorMeta = scope.mode === 'since-scope' && (anchor.prior_open === true || HIGH_RISK_SEVERITIES.has(anchor.severity))
    const available = allowPriorMeta
      ? [...new Set([...item.metadata_changes, ...(item.prior_metadata_changes ?? [])])]
      : item.metadata_changes
    const invalid = anchor.metadata_changes.filter((m) => !available.includes(m))
    if (invalid.length > 0) {
      return fail('METADATA_MISMATCH', '包含未冻结的 metadata 变化', { invalid, available })
    }
    return { ok: true, valid: { id, item_id: item.id, path: item.path, anchor_kind: 'file', severity: anchor.severity } }
  }

  const start = anchor.start_line
  const end = anchor.end_line
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {
    return fail('INVALID_LINE_RANGE', `行号范围无效：${start}..${end}`)
  }
  if (typeof anchor.existing_code !== 'string' || anchor.existing_code.length === 0) {
    return fail('MISSING_EXISTING_CODE', 'line 锚点必须提供非空 existing_code')
  }
  const snapshotMeta = item[side]
  if (!snapshotMeta) return fail('MISSING_SIDE', `该条目不存在 ${side} 侧快照`)
  const snapshot = readFrozenSnapshot(scopeDir, snapshotMeta)
  const lines = sourceLines(snapshot.buffer)
  if (end > lines.length) return fail('LINE_OUT_OF_RANGE', `行号超出文件行数（共 ${lines.length} 行）`, { line_count: lines.length })
  const actualCode = lines.slice(start - 1, end).join('\n')
  const expectedCode = anchor.existing_code.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  if (actualCode !== expectedCode) {
    return fail('ANCHOR_CODE_MISMATCH', 'existing_code 与冻结快照不匹配', { expected: actualCode, actual: expectedCode })
  }
  if (scope.mode === 'workspace' || scope.mode === 'range') {
    const overlaps = item.changed_ranges[side].some((r) => intervalsOverlap(start, end, r))
    if (!overlaps) return fail('ANCHOR_NOT_ON_CHANGED_LINE', `行范围 ${start}..${end} 未命中变更行`)
  } else if (scope.mode === 'since-scope' && !HIGH_RISK_SEVERITIES.has(anchor.severity) && anchor.prior_open !== true) {
    const overlaps = item.changed_ranges[side].some((r) => intervalsOverlap(start, end, r))
    if (!overlaps) return fail('OUTSIDE_REPAIR_DELTA', `增量复核中 ${anchor.severity} 须命中本轮修复变更行（或标记 prior_open: true）`)
  }
  return { ok: true, valid: { id, item_id: item.id, path: side === 'before' ? (item.old_path ?? item.path) : item.path, side, start_line: start, end_line: end, severity: anchor.severity } }
}

function verifyAnchors(scopeDir, rawInput) {
  const { scopeDir: resolvedDir, scope } = loadScope(scopeDir)
  const driftReport = detectDrift(scope)
  const list = Array.isArray(rawInput) ? rawInput : rawInput?.anchors
  if (!Array.isArray(list)) {
    throw new ReviewToolError('INVALID_INPUT', '输入须为锚点数组或包含 anchors 数组的对象')
  }
  const valid = []
  const errors = []
  list.forEach((anchor, index) => {
    const res = verifyOneAnchor(resolvedDir, scope, anchor, index)
    if (res.ok) valid.push(res.valid)
    else errors.push(res.error)
  })
  return {
    ok: errors.length === 0 && driftReport.fresh,
    fresh: driftReport.fresh,
    drift: driftReport.drift,
    input_digest: scope.input_digest,
    checked: list.length,
    valid,
    errors,
  }
}
function parseOptions(tokens) {
  const options = { files: [] }
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (!token.startsWith('--')) throw new ReviewToolError('UNKNOWN_ARG', `未知位置参数：${token}`)
    const key = token.slice(2)
    if (key === 'help') { options.help = true; continue }
    const value = tokens[++i]
    if (value === undefined) throw new ReviewToolError('MISSING_OPTION_VALUE', `缺少选项值：--${key}`)
    if (key === 'file') options.files.push(value)
    else options[key] = value
  }
  return options
}

function usage() {
  return [
    'Usage:',
    '  node review.mjs scope [--repo <dir>] [--out-root <dir>]',
    '  node review.mjs scope [--repo <dir>] --base <ref> [--head <ref>]',
    '  node review.mjs scope [--repo <dir>] --file <path> [--file <path> ...]',
    '  node review.mjs scope [--repo <dir>] --since-scope <prior-scope-dir> [--file <path> ...]',
    '  node review.mjs verify-anchors --scope <scope-dir> [--input <file|-|omit for []>]',
  ].join('\n')
}

function runScopeCommand(options) {
  const repo = options.repo ?? process.cwd()
  const modes = [Boolean(options.base), Boolean(options['since-scope']), options.files.length > 0 && !options['since-scope']].filter(Boolean)
  if (modes.length > 1) {
    throw new ReviewToolError('CONFLICTING_OPTIONS', '--base、--since-scope 与纯 --file 模式互斥')
  }
  if (options.head && !options.base) {
    throw new ReviewToolError('MISSING_BASE', '指定 --head 时必须同时提供 --base')
  }
  let collection
  if (options['since-scope']) {
    collection = collectSinceScope(repo, options['since-scope'], options.files)
  } else if (options.base) {
    collection = collectRange(repo, options.base, options.head ?? 'HEAD')
  } else if (options.files.length > 0) {
    collection = collectExplicitFiles(repo, options.files)
  } else {
    collection = collectWorkspace(repo)
  }
  return freezeScope(collection, options['out-root'])
}

function readAnchorInput(inputOption) {
  if (!inputOption) return { anchors: [] }
  const raw = inputOption === '-' ? readFileSync(0, 'utf8') : readFileSync(inputOption, 'utf8')
  try {
    return JSON.parse(raw)
  } catch (error) {
    throw new ReviewToolError('INVALID_JSON', `无法解析锚点 JSON：${error.message}`)
  }
}

function formatRanges(ranges) {
  return ranges.map((r) => (r.start === r.end ? `${r.start}` : `${r.start}-${r.end}`))
}

function compactScopeSummary(scope) {
  return {
    format_version: scope.format_version,
    scope_dir: scope.scope_dir,
    input_digest: scope.input_digest,
    mode: scope.mode,
    repository_root: scope.repository_root,
    target: scope.target,
    items: scope.items.map((item) => ({
      id: item.id,
      source: item.source,
      path: item.path,
      ...(item.old_path ? { old_path: item.old_path } : {}),
      status: item.status,
      changed_ranges: {
        before: formatRanges(item.changed_ranges.before),
        after: formatRanges(item.changed_ranges.after),
      },
      ...(item.metadata_changes.length > 0 ? { metadata_changes: item.metadata_changes } : {}),
      lines: { before: item.before?.line_count ?? null, after: item.after?.line_count ?? null },
    })),
    excluded: scope.excluded.map((e) => ({
      id: e.id,
      source: e.source,
      path: e.path,
      ...(e.old_path ? { old_path: e.old_path } : {}),
      status: e.status,
      reason: e.reason,
    })),
    ...(scope.unchanged_items.length > 0 ? { unchanged_paths: [...new Set(scope.unchanged_items.map((i) => i.path))].sort() } : {}),
  }
}

export function main(argv = process.argv.slice(2)) {
  const [command, ...rest] = argv
  if (!command || command === '--help' || command === '-h') {
    process.stdout.write(`${usage()}\n`)
    return 0
  }
  const options = parseOptions(rest)
  if (options.help) {
    process.stdout.write(`${usage()}\n`)
    return 0
  }
  if (command === 'scope') {
    const scope = runScopeCommand(options)
    process.stdout.write(`${JSON.stringify(compactScopeSummary(scope), null, 2)}\n`)
    return 0
  }
  if (command === 'verify-anchors') {
    if (!options.scope) throw new ReviewToolError('MISSING_SCOPE', 'verify-anchors 需要 --scope <scope-dir>')
    const result = verifyAnchors(options.scope, readAnchorInput(options.input))
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return result.ok ? 0 : 1
  }
  throw new ReviewToolError('UNKNOWN_COMMAND', `不支持的子命令：${command}（可用：scope、verify-anchors）`)
}

const entryPath = process.argv[1]
let isEntrypoint = false
if (entryPath) {
  try {
    isEntrypoint = realpathSync(entryPath) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    isEntrypoint = path.resolve(entryPath) === fileURLToPath(import.meta.url)
  }
}
if (isEntrypoint) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (error) {
    const payload = error instanceof ReviewToolError
      ? { ok: false, error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) } }
      : { ok: false, error: { code: 'UNEXPECTED_ERROR', message: error instanceof Error ? error.message : String(error) } }
    process.stderr.write(`${JSON.stringify(payload, null, 2)}\n`)
    process.exitCode = 1
  }
}
