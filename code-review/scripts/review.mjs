#!/usr/bin/env node

import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const SCRIPT_FILE = fileURLToPath(import.meta.url)
const SKILL_DIRECTORY = path.resolve(path.dirname(SCRIPT_FILE), '..')
const FINDINGS_SCHEMA = JSON.parse(
  readFileSync(path.join(SKILL_DIRECTORY, 'references', 'findings.schema.json'), 'utf8'),
)
const CHALLENGES_SCHEMA = JSON.parse(
  readFileSync(path.join(SKILL_DIRECTORY, 'references', 'challenges.schema.json'), 'utf8'),
)
const VERIFICATION_SCHEMA = JSON.parse(
  readFileSync(path.join(SKILL_DIRECTORY, 'references', 'verification.schema.json'), 'utf8'),
)
const SCHEMA_VERSION = FINDINGS_SCHEMA.properties.schema_version.const
const CHALLENGE_SCHEMA_VERSION = CHALLENGES_SCHEMA.properties.schema_version.const
const VERIFICATION_SCHEMA_VERSION = VERIFICATION_SCHEMA.properties.schema_version.const
const SUPPORTED_RUN_SCHEMA_VERSIONS = new Set([2, SCHEMA_VERSION])
const LEGACY_BLOCKING_SEVERITIES = new Set(['P0', 'P1', 'P2'])
const HIGH_RISK_SEVERITIES = new Set(['P0', 'P1'])
const MAX_REVIEW_BYTES = 8 * 1024 * 1024

function isBlockingFinding(finding) {
  return typeof finding.blocking === 'boolean'
    ? finding.blocking
    : LEGACY_BLOCKING_SEVERITIES.has(finding.severity)
}

function assertBlockingMatchesSeverity(severity, blocking, label) {
  if (HIGH_RISK_SEVERITIES.has(severity) && blocking !== true) {
    throw new ReviewRuntimeError(
      'INVALID_BLOCKING_DECISION',
      `${label} 的严重性为 ${severity}，blocking 必须为 true`,
    )
  }
  if (severity === 'P3' && blocking !== false) {
    throw new ReviewRuntimeError(
      'INVALID_BLOCKING_DECISION',
      `${label} 的严重性为 P3，blocking 必须为 false`,
    )
  }
}
const LOCK_WAIT_MILLISECONDS = 10_000
const LOCK_POLL_MILLISECONDS = 25
const LOCK_INITIALIZATION_GRACE_MILLISECONDS = 1_000
const WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4))

class ReviewRuntimeError extends Error {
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
      Object.keys(value)
        .sort()
        .map((key) => [key, stableValue(value[key])]),
    )
  }
  return value
}

function stableJson(value) {
  return JSON.stringify(stableValue(value))
}

function atomicWriteJson(filePath, value) {
  mkdirSync(path.dirname(filePath), { recursive: true })
  const temporaryPath = `${filePath}.${process.pid}.tmp`
  writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`)
  renameSync(temporaryPath, filePath)
}

function processIsAlive(processId) {
  try {
    process.kill(processId, 0)
    return true
  } catch (error) {
    return error.code !== 'ESRCH'
  }
}

function withRunLock(runDirectory, operation) {
  const resolvedRun = realpathSync(runDirectory)
  const lockPath = path.join(resolvedRun, '.state.lock')
  const candidateLockPath = `${lockPath}.${process.pid}.${Date.now()}`
  writeFileSync(candidateLockPath, `${process.pid}\n`, { flag: 'wx', mode: 0o600 })
  const deadline = Date.now() + LOCK_WAIT_MILLISECONDS
  try {
    while (true) {
      try {
        linkSync(candidateLockPath, lockPath)
        break
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
        let owner = null
        let lockAge = 0
        try {
          const ownerText = readFileSync(lockPath, 'utf8').trim()
          if (/^[1-9]\d*$/.test(ownerText)) {
            const parsedOwner = Number(ownerText)
            if (Number.isSafeInteger(parsedOwner)) owner = parsedOwner
          }
          lockAge = Date.now() - statSync(lockPath).mtimeMs
        } catch {
          // A malformed or concurrently replaced lock is handled after the grace period.
        }
        const staleLock =
          (owner !== null && !processIsAlive(owner)) ||
          (owner === null && lockAge >= LOCK_INITIALIZATION_GRACE_MILLISECONDS)
        if (staleLock) {
          try {
            unlinkSync(lockPath)
            continue
          } catch (unlinkError) {
            if (unlinkError.code !== 'ENOENT') throw unlinkError
          }
        }
        if (Date.now() >= deadline) {
          throw new ReviewRuntimeError('RUN_BUSY', 'Review run 正在被另一个进程修改')
        }
        Atomics.wait(WAIT_BUFFER, 0, 0, LOCK_POLL_MILLISECONDS)
      }
    }
  } finally {
    try {
      unlinkSync(candidateLockPath)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  try {
    return operation(resolvedRun)
  } finally {
    try {
      unlinkSync(lockPath)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
}

function readJson(filePath, label) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch (error) {
    throw new ReviewRuntimeError(
      'INVALID_JSON',
      `${label} 不是有效 JSON：${filePath}`,
      { cause: error.message },
    )
  }
}

function runGit(repository, args, options = {}) {
  const result = spawnSync('git', ['-c', 'core.fsmonitor=false', '-C', repository, ...args], {
    encoding: null,
    input: options.input,
    maxBuffer: 64 * 1024 * 1024,
  })
  const allowedStatuses = options.allowedStatuses ?? [0]
  if (result.error || !allowedStatuses.includes(result.status)) {
    throw new ReviewRuntimeError(
      'GIT_COMMAND_FAILED',
      `Git 命令失败：git -C <repository> ${args.join(' ')}`,
      {
        exit_code: result.status,
        stderr: result.stderr?.toString('utf8').trim() ?? result.error?.message,
      },
    )
  }
  return result.stdout ?? Buffer.alloc(0)
}

function gitText(repository, args) {
  return runGit(repository, args).toString('utf8').trim()
}

function gitRepositoryRoot(candidate) {
  const resolved = realpathSync(candidate)
  return realpathSync(gitText(resolved, ['rev-parse', '--show-toplevel']))
}

function toPosix(value) {
  return value.split(path.sep).join('/')
}

function normalizeRelativePath(repository, candidate, requireExisting = true) {
  if (typeof candidate !== 'string' || candidate.length === 0) {
    throw new ReviewRuntimeError('INVALID_PATH', '文件路径不能为空')
  }
  const absolute = path.resolve(repository, candidate)
  const relative = path.relative(repository, absolute)
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new ReviewRuntimeError('PATH_OUTSIDE_REPOSITORY', `路径位于仓库外：${candidate}`)
  }
  if (requireExisting) {
    if (!existsSync(absolute)) {
      throw new ReviewRuntimeError('PATH_NOT_FOUND', `文件不存在：${candidate}`)
    }
    const real = realpathSync(absolute)
    const realRelative = path.relative(repository, real)
    if (
      realRelative === '..' ||
      realRelative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(realRelative)
    ) {
      throw new ReviewRuntimeError('SYMLINK_OUTSIDE_REPOSITORY', `符号链接指向仓库外：${candidate}`)
    }
  }
  return toPosix(relative)
}

function splitNull(buffer) {
  const text = buffer.toString('utf8')
  const parts = text.split('\0')
  if (parts.at(-1) === '') parts.pop()
  return parts
}

function parseNameStatus(buffer) {
  const fields = splitNull(buffer)
  const changes = []
  for (let index = 0; index < fields.length; ) {
    const rawStatus = fields[index++]
    if (!rawStatus) continue
    const kind = rawStatus[0]
    if (kind === 'R' || kind === 'C') {
      const oldPath = fields[index++]
      const newPath = fields[index++]
      if (!oldPath || !newPath) {
        throw new ReviewRuntimeError('INVALID_GIT_OUTPUT', '无法解析 Git rename/copy 输出')
      }
      changes.push({
        change_type: kind === 'C' ? 'A' : 'R',
        old_path: oldPath,
        path: newPath,
      })
      continue
    }
    const filePath = fields[index++]
    if (!filePath) {
      throw new ReviewRuntimeError('INVALID_GIT_OUTPUT', '无法解析 Git name-status 输出')
    }
    changes.push({
      change_type: ['A', 'M', 'D', 'T'].includes(kind) ? kind : 'M',
      old_path: null,
      path: filePath,
    })
  }
  return changes
}

function unavailableInput() {
  return { buffer: null, excluded_reason: null, observed_size_bytes: null }
}

function oversizedInput(size) {
  return { buffer: null, excluded_reason: 'file_too_large', observed_size_bytes: size }
}

function availableInput(buffer) {
  return { buffer, excluded_reason: null, observed_size_bytes: buffer.length }
}

function readWorkingTreeInput(repository, relativePath) {
  const absolute = path.join(repository, relativePath)
  if (!existsSync(absolute)) return unavailableInput()
  const stat = lstatSync(absolute)
  if (stat.isSymbolicLink()) return availableInput(Buffer.from(readlinkSync(absolute), 'utf8'))
  if (!stat.isFile()) return unavailableInput()
  if (stat.size > MAX_REVIEW_BYTES) return oversizedInput(stat.size)
  return availableInput(readFileSync(absolute))
}

function readWorkingTreeFile(repository, relativePath) {
  return readWorkingTreeInput(repository, relativePath).buffer
}

function entryMetadataFromMode(gitMode) {
  if (!gitMode) return null
  return {
    git_mode: gitMode,
    file_type:
      gitMode === '120000'
        ? 'symlink'
        : gitMode === '160000'
          ? 'gitlink'
          : gitMode.startsWith('100')
            ? 'file'
            : 'other',
  }
}

function readWorkingTreeMetadata(repository, relativePath) {
  const absolute = path.join(repository, relativePath)
  if (!existsSync(absolute)) return null
  const stat = lstatSync(absolute)
  if (stat.isSymbolicLink()) return entryMetadataFromMode('120000')
  if (stat.isFile()) return entryMetadataFromMode(stat.mode & 0o111 ? '100755' : '100644')
  return { git_mode: null, file_type: 'other' }
}

function parseTreeMode(buffer) {
  const match = buffer.toString('utf8').match(/^(\d{6})\s/)
  return entryMetadataFromMode(match?.[1] ?? null)
}

function readGitMetadata(repository, commit, relativePath) {
  if (!commit || !relativePath) return null
  return parseTreeMode(runGit(repository, ['ls-tree', '-z', commit, '--', relativePath]))
}

function readIndexMetadata(repository, relativePath) {
  if (!relativePath) return null
  return parseTreeMode(runGit(repository, ['ls-files', '--stage', '-z', '--', relativePath]))
}

function readGitObjectInput(repository, object) {
  if (!object) return unavailableInput()
  const sizeResult = spawnSync(
    'git',
    ['-c', 'core.fsmonitor=false', '-C', repository, 'cat-file', '-s', object],
    { encoding: 'utf8', maxBuffer: 1024 * 1024 },
  )
  if (sizeResult.status !== 0) return unavailableInput()
  const size = Number(sizeResult.stdout.trim())
  if (!Number.isSafeInteger(size) || size < 0) return unavailableInput()
  if (size > MAX_REVIEW_BYTES) return oversizedInput(size)
  const result = spawnSync(
    'git',
    ['-c', 'core.fsmonitor=false', '-C', repository, 'show', object],
    {
      encoding: null,
      maxBuffer: MAX_REVIEW_BYTES + 1024,
    },
  )
  if (result.status !== 0) return unavailableInput()
  return availableInput(result.stdout ?? Buffer.alloc(0))
}

function readGitBlobInput(repository, commit, relativePath) {
  return !commit || !relativePath
    ? unavailableInput()
    : readGitObjectInput(repository, `${commit}:${relativePath}`)
}

function readGitBlob(repository, commit, relativePath) {
  return readGitBlobInput(repository, commit, relativePath).buffer
}

function readIndexBlobInput(repository, relativePath) {
  return relativePath ? readGitObjectInput(repository, `:${relativePath}`) : unavailableInput()
}

function readIndexBlob(repository, relativePath) {
  return readIndexBlobInput(repository, relativePath).buffer
}

function isText(buffer) {
  if (buffer === null) return true
  if (buffer.includes(0)) return false
  const text = buffer.toString('utf8')
  return Buffer.from(text, 'utf8').equals(buffer)
}

function sourceLines(buffer) {
  if (buffer === null || buffer.length === 0) return []
  const normalized = buffer.toString('utf8').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const lines = normalized.split('\n')
  if (lines.at(-1) === '') lines.pop()
  return lines
}

function parseChangedRanges(patchBuffer) {
  const ranges = { before: [], after: [] }
  const patch = patchBuffer.toString('utf8')
  const pattern = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm
  for (const match of patch.matchAll(pattern)) {
    const beforeCount = match[2] === undefined ? 1 : Number(match[2])
    const afterCount = match[4] === undefined ? 1 : Number(match[4])
    if (beforeCount > 0) {
      const start = Number(match[1])
      ranges.before.push({ start, end: start + beforeCount - 1 })
    }
    if (afterCount > 0) {
      const start = Number(match[3])
      ranges.after.push({ start, end: start + afterCount - 1 })
    }
  }
  return ranges
}

function extractMetadataChanges(patchBuffer) {
  const metadataPattern = /^(?:old mode|new mode|new file mode|deleted file mode|similarity index|rename from|rename to|copy from|copy to) .+$/
  return patchBuffer
    .toString('utf8')
    .split('\n')
    .filter((line) => metadataPattern.test(line))
}

function allLinesRange(buffer) {
  const count = sourceLines(buffer).length
  return count === 0 ? [] : [{ start: 1, end: count }]
}

function snapshotMetadata(buffer, entryMetadata) {
  if (buffer === null) return null
  return {
    sha256: sha256(buffer),
    line_count: sourceLines(buffer).length,
    git_mode: entryMetadata?.git_mode ?? null,
    file_type: entryMetadata?.file_type ?? null,
    file: null,
  }
}

function workspaceChangeSet(repository, baseCommit) {
  const staged = parseNameStatus(
    runGit(repository, [
      'diff',
      '--cached',
      '--name-status',
      '-z',
      '--find-renames',
      baseCommit,
      '--',
    ]),
  ).map((change) => ({ ...change, sources: ['staged'] }))
  const unstaged = parseNameStatus(
    runGit(repository, ['diff', '--name-status', '-z', '--find-renames', '--']),
  ).map((change) => ({ ...change, sources: ['unstaged'] }))
  const untracked = splitNull(
    runGit(repository, ['ls-files', '--others', '--exclude-standard', '-z']),
  ).map((filePath) => ({
    change_type: 'A',
    old_path: null,
    path: filePath,
    sources: ['untracked'],
  }))
  const changes = [...staged, ...unstaged, ...untracked]
  const scopeDigest = sha256(
    stableJson(
      [...changes]
        .sort((left, right) => {
          if (left.path !== right.path) return left.path < right.path ? -1 : 1
          if (left.sources[0] !== right.sources[0]) {
            return left.sources[0] < right.sources[0] ? -1 : 1
          }
          const leftOld = left.old_path ?? ''
          const rightOld = right.old_path ?? ''
          return leftOld < rightOld ? -1 : leftOld > rightOld ? 1 : 0
        })
        .map(({ change_type, old_path, path: filePath, sources }) => ({
          change_type,
          old_path,
          path: filePath,
          sources,
      })),
    ),
  )
  return { changes, scopeDigest }
}

function inputsEqual(leftInput, leftMeta, rightInput, rightMeta) {
  if ((leftInput.excluded_reason ?? null) !== (rightInput.excluded_reason ?? null)) return false
  const sameBytes =
    (leftInput.buffer === null && rightInput.buffer === null) ||
    (leftInput.buffer !== null &&
      rightInput.buffer !== null &&
      sha256(leftInput.buffer) === sha256(rightInput.buffer))
  return (
    sameBytes &&
    (leftMeta?.git_mode ?? null) === (rightMeta?.git_mode ?? null) &&
    (leftMeta?.file_type ?? null) === (rightMeta?.file_type ?? null)
  )
}

function buildWorkspaceLayerRecord(repository, baseCommit, change) {
  const source = change.sources[0]
  const beforePath = change.old_path ?? change.path
  let patch = Buffer.alloc(0)
  let beforeInput
  let afterInput
  let beforeMetadata
  let afterMetadata
  if (source === 'staged') {
    beforeInput = change.change_type === 'A'
      ? unavailableInput()
      : readGitBlobInput(repository, baseCommit, beforePath)
    afterInput = change.change_type === 'D'
      ? unavailableInput()
      : readIndexBlobInput(repository, change.path)
    beforeMetadata = change.change_type === 'A' ? null : readGitMetadata(repository, baseCommit, beforePath)
    afterMetadata = change.change_type === 'D' ? null : readIndexMetadata(repository, change.path)
    if (!beforeInput.excluded_reason && !afterInput.excluded_reason) {
      patch = runGit(repository, [
        'diff',
        '--cached',
        '--no-ext-diff',
        '--no-textconv',
        '--no-color',
        '--unified=0',
        '--find-renames',
        baseCommit,
        '--',
        ...new Set([beforePath, change.path]),
      ])
    }
  } else if (source === 'unstaged') {
    beforeInput = change.change_type === 'A'
      ? unavailableInput()
      : readIndexBlobInput(repository, beforePath)
    afterInput = change.change_type === 'D'
      ? unavailableInput()
      : readWorkingTreeInput(repository, change.path)
    beforeMetadata = change.change_type === 'A' ? null : readIndexMetadata(repository, beforePath)
    afterMetadata = change.change_type === 'D' ? null : readWorkingTreeMetadata(repository, change.path)
    if (!beforeInput.excluded_reason && !afterInput.excluded_reason) {
      patch = runGit(repository, [
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--no-color',
        '--unified=0',
        '--find-renames',
        '--',
        ...new Set([beforePath, change.path]),
      ])
    }
  } else {
    beforeInput = unavailableInput()
    afterInput = readWorkingTreeInput(repository, change.path)
    beforeMetadata = null
    afterMetadata = readWorkingTreeMetadata(repository, change.path)
    patch = afterInput.buffer ?? Buffer.alloc(0)
  }
  return {
    ...change,
    before: beforeInput.buffer,
    after: afterInput.buffer,
    before_metadata: beforeMetadata,
    after_metadata: afterMetadata,
    excluded_reason: beforeInput.excluded_reason ?? afterInput.excluded_reason,
    observed_size_bytes: Math.max(
      beforeInput.observed_size_bytes ?? 0,
      afterInput.observed_size_bytes ?? 0,
    ),
    patch,
    ranges:
      source === 'untracked'
        ? { before: [], after: allLinesRange(afterInput.buffer) }
        : parseChangedRanges(patch),
    metadata_changes: extractMetadataChanges(patch),
  }
}

function collectWorkspace(repository) {
  const baseCommit = gitText(repository, ['rev-parse', '--verify', 'HEAD^{commit}'])
  const { changes, scopeDigest } = workspaceChangeSet(repository, baseCommit)
  const records = changes.map((change) => buildWorkspaceLayerRecord(repository, baseCommit, change))

  return {
    repository,
    target: {
      mode: 'workspace',
      base_commit: baseCommit,
      head: 'WORKTREE',
      scope_digest: scopeDigest,
    },
    records,
  }
}

function collectRange(repository, baseRef, headRef) {
  const baseCommit = gitText(repository, ['rev-parse', '--verify', `${baseRef}^{commit}`])
  const headCommit = gitText(repository, ['rev-parse', '--verify', `${headRef}^{commit}`])
  const diffBase = gitText(repository, ['merge-base', baseCommit, headCommit])
  const changes = parseNameStatus(
    runGit(repository, [
      'diff',
      '--name-status',
      '-z',
      '--find-renames',
      diffBase,
      headCommit,
      '--',
    ]),
  )
  const records = changes.map((change) => {
    const beforePath = change.old_path ?? change.path
    const beforeInput = change.change_type === 'A'
      ? unavailableInput()
      : readGitBlobInput(repository, diffBase, beforePath)
    const afterInput = change.change_type === 'D'
      ? unavailableInput()
      : readGitBlobInput(repository, headCommit, change.path)
    const before = beforeInput.buffer
    const after = afterInput.buffer
    const beforeMetadata =
      change.change_type === 'A' ? null : readGitMetadata(repository, diffBase, beforePath)
    const afterMetadata =
      change.change_type === 'D' ? null : readGitMetadata(repository, headCommit, change.path)
    const patch = beforeInput.excluded_reason || afterInput.excluded_reason
      ? Buffer.alloc(0)
      : runGit(repository, [
          'diff',
          '--no-ext-diff',
          '--no-textconv',
          '--no-color',
          '--unified=0',
          '--find-renames',
          diffBase,
          headCommit,
          '--',
          ...new Set([beforePath, change.path]),
        ])
    return {
      ...change,
      sources: ['range'],
      before,
      after,
      before_metadata: beforeMetadata,
      after_metadata: afterMetadata,
      excluded_reason: beforeInput.excluded_reason ?? afterInput.excluded_reason,
      observed_size_bytes: Math.max(
        beforeInput.observed_size_bytes ?? 0,
        afterInput.observed_size_bytes ?? 0,
      ),
      patch,
      ranges: parseChangedRanges(patch),
      metadata_changes: extractMetadataChanges(patch),
    }
  })
  return {
    repository,
    target: {
      mode: 'range',
      comparison: 'three-dot',
      base_ref: baseRef,
      base_commit: baseCommit,
      diff_base: diffBase,
      head_ref: headRef,
      head_commit: headCommit,
    },
    records,
  }
}

function collectExplicitFiles(repository, files) {
  const uniquePaths = [...new Set(files.map((file) => normalizeRelativePath(repository, file)))]
  const records = uniquePaths.map((filePath) => {
    const afterInput = readWorkingTreeInput(repository, filePath)
    const after = afterInput.buffer
    return {
      change_type: 'M',
      old_path: null,
      path: filePath,
      sources: ['explicit'],
      before: null,
      after,
      before_metadata: null,
      after_metadata: readWorkingTreeMetadata(repository, filePath),
      excluded_reason: afterInput.excluded_reason,
      observed_size_bytes: afterInput.observed_size_bytes,
      patch: after ?? Buffer.alloc(0),
      ranges: { before: [], after: allLinesRange(after) },
      metadata_changes: [],
    }
  })
  return {
    repository,
    target: { mode: 'files', files: uniquePaths },
    records,
  }
}

function loadPriorRunChain(repository, sinceRunPath) {
  const chain = []
  let currentPath = sinceRunPath
  while (currentPath) {
    const run = loadRun(currentPath)
    assertSnapshotIntegrity(run)
    if (run.manifest.repository !== repository) {
      throw new ReviewRuntimeError('REPO_MISMATCH', '--since-run 运行目录不属于当前仓库')
    }
    if (!['workspace', 'range', 'since_run'].includes(run.manifest.target.mode)) {
      throw new ReviewRuntimeError('UNSUPPORTED_PRIOR_RUN', '--since-run 仅支持基于变更集的上一轮运行')
    }
    if (!['COMPLETE', 'PARTIAL'].includes(run.state.status)) {
      throw new ReviewRuntimeError('PRIOR_RUN_NOT_FINALIZED', '--since-run 需要已完成 finalize 的上一轮运行')
    }
    chain.push(run)
    currentPath = run.manifest.target.prior_run_dir ?? null
  }
  return chain
}

function loadPriorConfirmedFindings(priorRun) {
  const record = priorRun.state.finding_challenges
  if (!record?.confirmed_findings_path) return []
  const bytes = readFileSync(record.confirmed_findings_path)
  if (sha256(bytes) !== record.confirmed_findings_sha256) {
    throw new ReviewRuntimeError('CONFIRMED_FINDINGS_INTEGRITY_FAILED', '上一轮 confirmed findings 摘要不匹配')
  }
  return JSON.parse(bytes.toString('utf8')).findings ?? []
}

function loadPriorValidatedDocument(priorRun) {
  const record = priorRun.state.validated_findings
  if (!record?.path) return { findings: [], prior_finding_verifications: [] }
  const bytes = readFileSync(record.path)
  if (sha256(bytes) !== record.sha256) {
    throw new ReviewRuntimeError('VALIDATED_FINDINGS_INTEGRITY_FAILED', '历史 validated findings 摘要不匹配')
  }
  return JSON.parse(bytes.toString('utf8'))
}

function inspectPriorHazards(priorRun, validatedDocument) {
  const record = priorRun.state.finding_challenges
  if (!record?.path) return { hasUnresolvedHighRisk: false, hasScopeExpansion: false }
  const bytes = readFileSync(record.path)
  if (sha256(bytes) !== record.sha256) {
    throw new ReviewRuntimeError('CHALLENGE_INTEGRITY_FAILED', '历史 finding challenges 摘要不匹配')
  }
  const challenges = JSON.parse(bytes.toString('utf8')).challenges ?? []
  const candidateById = new Map((validatedDocument.findings ?? []).map((f) => [f.id, f]))
  return {
    hasScopeExpansion: challenges.some((c) => c.scope_status === 'expanded'),
    hasUnresolvedHighRisk: challenges.some(
      (c) =>
        c.verdict === 'insufficient_evidence' &&
        HIGH_RISK_SEVERITIES.has(candidateById.get(c.finding_id)?.severity),
    ),
  }
}

function projectPriorFinding(finding, sourceRun) {
  const blocking = isBlockingFinding(finding)
  const sourceItem = sourceRun.manifest.items.find((item) => item.id === finding.item_id)
  const needsPriorBefore =
    Boolean(sourceItem?.before?.file) &&
    (finding.side === 'before' || sourceItem.after === null)
  return {
    id: finding.id,
    severity: finding.severity,
    blocking,
    title: finding.title,
    path: finding.path,
    anchor_kind: finding.anchor_kind,
    ...(finding.anchor_kind === 'line'
      ? {
          side: finding.side,
          start_line: finding.start_line,
          end_line: finding.end_line,
          existing_code: finding.existing_code,
        }
      : { metadata_changes: finding.metadata_changes }),
    ...(needsPriorBefore
      ? {
          prior_before_buffer: readFileSync(path.join(sourceRun.runDirectory, sourceItem.before.file)),
          prior_before_metadata: {
            git_mode: sourceItem.before.git_mode,
            file_type: sourceItem.before.file_type,
          },
        }
      : {}),
    contract: finding.contract ?? null,
    contract_source: finding.challenge?.contract_source ?? null,
    ...(finding.contract ? {} : { contract_missing: true }),
    trigger: finding.trigger ?? null,
    fix_direction: finding.fix_direction ?? null,
    consecutive_rounds: finding.consecutive_rounds ?? 1,
  }
}

const ABSENT_FINGERPRINT = Object.freeze({
  sha256: null,
  git_mode: null,
  file_type: null,
  excluded_reason: null,
})

function snapshotFingerprint(snapshot, excludedReason = null) {
  return {
    sha256: snapshot?.sha256 ?? null,
    git_mode: snapshot?.git_mode ?? null,
    file_type: snapshot?.file_type ?? null,
    excluded_reason: excludedReason ?? null,
  }
}

function inputFingerprint(input, metadata) {
  return {
    sha256: input.buffer ? sha256(input.buffer) : null,
    git_mode: metadata?.git_mode ?? null,
    file_type: metadata?.file_type ?? null,
    excluded_reason: input.excluded_reason ?? null,
  }
}

function fingerprintKey(fp) {
  if (!fp || fp.excluded_reason !== null) return null
  return `${fp.sha256 ?? 'none'}:${fp.git_mode ?? 'none'}:${fp.file_type ?? 'none'}`
}

function computeReachableKeys(rootFp, edges) {
  const reachable = new Set()
  const rootKey = fingerprintKey(rootFp)
  if (rootKey === null) return reachable
  reachable.add(rootKey)
  const queue = [rootKey]
  while (queue.length > 0) {
    const current = queue.shift()
    for (const [fromFp, toFp] of edges) {
      if (fingerprintKey(fromFp) !== current) continue
      const nextKey = fingerprintKey(toFp)
      if (nextKey !== null && !reachable.has(nextKey)) {
        reachable.add(nextKey)
        queue.push(nextKey)
      }
    }
  }
  return reachable
}

function isReachable(reachableKeys, fp) {
  const key = fingerprintKey(fp)
  return key !== null && reachableKeys.has(key)
}

function analyzePriorChain(chain) {
  const activeBlocking = new Map()
  const latestNonBlocking = []
  const stagedStateByPath = new Map()
  const worktreeReviewedByPath = new Map()
  const reviewedEdgesByPath = new Map()
  const pathsWithUnreviewedHistory = new Set()
  const blockers = new Set()
  let totalReviewedItems = 0

  for (let index = chain.length - 1; index >= 0; index -= 1) {
    const run = chain[index]
    const validatedDoc = loadPriorValidatedDocument(run)
    const confirmed = loadPriorConfirmedFindings(run)
    const hazards = inspectPriorHazards(run, validatedDoc)
    if (hazards.hasScopeExpansion) blockers.add('prior_scope_expansion')
    if (hazards.hasUnresolvedHighRisk) blockers.add('prior_unresolved_high_risk')

    const stateById = new Map(run.state.items.map((item) => [item.id, item]))
    const nonStagedByPath = new Map()
    for (const manifestItem of run.manifest.items) {
      const stateItem = stateById.get(manifestItem.id)
      const beforeFp = snapshotFingerprint(manifestItem.before, manifestItem.excluded_reason)
      const afterFp = snapshotFingerprint(manifestItem.after, manifestItem.excluded_reason)
      if (stateItem.status === 'reviewed') {
        totalReviewedItems += 1
        if (manifestItem.excluded_reason === null) {
          const edges = reviewedEdgesByPath.get(manifestItem.path) ?? []
          edges.push([beforeFp, afterFp])
          if (manifestItem.old_path) {
            edges.push([ABSENT_FINGERPRINT, afterFp])
            const oldEdges = reviewedEdgesByPath.get(manifestItem.old_path) ?? []
            oldEdges.push([beforeFp, ABSENT_FINGERPRINT])
            reviewedEdgesByPath.set(manifestItem.old_path, oldEdges)
          }
          reviewedEdgesByPath.set(manifestItem.path, edges)
        }
      } else {
        pathsWithUnreviewedHistory.add(manifestItem.path)
        if (manifestItem.old_path) pathsWithUnreviewedHistory.add(manifestItem.old_path)
      }
      if (manifestItem.sources[0] === 'staged') {
        const existingStaged = stagedStateByPath.get(manifestItem.path)
        const basePreserved =
          !existingStaged ||
          existingStaged.reviewed ||
          fingerprintKey(beforeFp) === fingerprintKey(existingStaged.before)
        stagedStateByPath.set(manifestItem.path, {
          reviewed: stateItem.status === 'reviewed' && basePreserved,
          before: existingStaged && !existingStaged.reviewed ? existingStaged.before : beforeFp,
          sha256: manifestItem.after?.sha256 ?? null,
          git_mode: manifestItem.after?.git_mode ?? null,
          file_type: manifestItem.after?.file_type ?? null,
          excluded_reason: manifestItem.excluded_reason ?? null,
        })
      } else {
        const group = nonStagedByPath.get(manifestItem.path) ?? []
        group.push(stateItem)
        nonStagedByPath.set(manifestItem.path, group)
      }
    }
    for (const [itemPath, items] of nonStagedByPath.entries()) {
      worktreeReviewedByPath.set(itemPath, items.every((item) => item.status === 'reviewed'))
    }

    if (index < chain.length - 1) {
      if (run.manifest.schema_version < 3) {
        if (activeBlocking.size > 0) {
          blockers.add('legacy_unverified_prior_findings')
          activeBlocking.clear()
        }
      } else {
        const verifications = new Map(
          (validatedDoc.prior_finding_verifications ?? []).map((v) => [v.prior_finding_id, v]),
        )
        const reopenedBlockingIds = new Set(
          confirmed
            .filter((f) => isBlockingFinding(f))
            .map((f) => f.prior_finding_id)
            .filter(Boolean),
        )
        for (const priorId of [...activeBlocking.keys()]) {
          const verification = verifications.get(priorId)
          if (!verification) blockers.add('incomplete_prior_verifications')
          else if (
            verification.status === 'resolved' ||
            (verification.status === 'still_open' && reopenedBlockingIds.has(priorId))
          ) {
            activeBlocking.delete(priorId)
          }
        }
      }
    }

    for (const finding of confirmed) {
      const projected = projectPriorFinding(finding, run)
      if (projected.blocking) activeBlocking.set(projected.id, projected)
      else if (index === 0) latestNonBlocking.push(projected)
    }
  }

  const unreviewedWorktreePaths = new Set(
    [...worktreeReviewedByPath.entries()].filter(([, reviewed]) => !reviewed).map(([p]) => p),
  )
  return {
    priorFindings: [...activeBlocking.values(), ...latestNonBlocking],
    stagedStateByPath,
    unreviewedWorktreePaths,
    reviewedEdgesByPath,
    pathsWithUnreviewedHistory,
    totalReviewedItems,
    chainApprovalBlockers: [...blockers],
  }
}

function isReviewableRecord(record) {
  const reviewBuffer = record.after ?? record.before
  return (
    !record.excluded_reason &&
    ((reviewBuffer !== null && isText(reviewBuffer)) ||
      (reviewBuffer === null && record.metadata_changes.length > 0))
  )
}

function recordEdge(record) {
  return [
    {
      sha256: record.before ? sha256(record.before) : null,
      git_mode: record.before_metadata?.git_mode ?? null,
      file_type: record.before_metadata?.file_type ?? null,
      excluded_reason: record.excluded_reason ?? null,
    },
    {
      sha256: record.after ? sha256(record.after) : null,
      git_mode: record.after_metadata?.git_mode ?? null,
      file_type: record.after_metadata?.file_type ?? null,
      excluded_reason: record.excluded_reason ?? null,
    },
  ]
}

function resolveVerifiedPriorFileState(chain, filePath, reachableKeys, rootBaseline) {
  for (const run of chain) {
    const stateById = new Map(run.state.items.map((item) => [item.id, item]))
    const matching = run.manifest.items.filter((item) => {
      if (item.path !== filePath || stateById.get(item.id)?.status !== 'reviewed') return false
      return isReachable(reachableKeys, snapshotFingerprint(item.after, item.excluded_reason))
    })
    if (matching.length > 0) {
      const preferred = matching.find((item) => item.sources[0] !== 'staged') ?? matching[0]
      if (preferred.after === null) return { input: unavailableInput(), metadata: null }
      const buffer = readFileSync(path.join(run.runDirectory, preferred.after.file))
      return {
        input: availableInput(buffer),
        metadata: { git_mode: preferred.after.git_mode, file_type: preferred.after.file_type },
      }
    }
    const renamedAway = run.manifest.items.some(
      (item) =>
        item.old_path === filePath &&
        stateById.get(item.id)?.status === 'reviewed' &&
        isReachable(reachableKeys, ABSENT_FINGERPRINT),
    )
    if (renamedAway) return { input: unavailableInput(), metadata: null }
  }
  return rootBaseline
}

function resolvePriorFileState(chain, repository, filePath) {
  for (const run of chain) {
    const matching = run.manifest.items.filter((item) => item.path === filePath)
    if (matching.length > 0) {
      const preferred =
        matching.find((item) => item.sources[0] !== 'staged') ?? matching[0]
      if (preferred.excluded_reason === 'file_too_large') {
        return { input: oversizedInput(preferred.observed_size_bytes), metadata: null }
      }
      if (preferred.after === null) {
        return { input: unavailableInput(), metadata: null }
      }
      const buffer = readFileSync(path.join(run.runDirectory, preferred.after.file))
      return {
        input: availableInput(buffer),
        metadata: { git_mode: preferred.after.git_mode, file_type: preferred.after.file_type },
      }
    }
    if (run.manifest.items.some((item) => item.old_path === filePath)) {
      return { input: unavailableInput(), metadata: null }
    }
  }
  const rootTarget = chain.at(-1).manifest.target
  const rootCommit = rootTarget.mode === 'range' ? rootTarget.head_commit : rootTarget.base_commit
  return {
    input: readGitBlobInput(repository, rootCommit, filePath),
    metadata: readGitMetadata(repository, rootCommit, filePath),
  }
}

function collectSinceRun(repository, sinceRunPath) {
  const chain = loadPriorRunChain(repository, sinceRunPath)
  const priorRun = chain[0]
  const chainAnalysis = analyzePriorChain(chain)
  const priorFindings = chainAnalysis.priorFindings
  const currentHead = gitText(repository, ['rev-parse', '--verify', 'HEAD^{commit}'])
  const { changes: workspaceChanges } = workspaceChangeSet(repository, currentHead)
  const rootTarget = chain.at(-1).manifest.target
  const rootCommit = rootTarget.mode === 'range' ? rootTarget.head_commit : rootTarget.base_commit
  const rootDiffCommit = rootTarget.mode === 'range' ? rootTarget.diff_base : rootTarget.base_commit
  const committedChanges =
    rootCommit === currentHead
      ? []
      : parseNameStatus(runGit(repository, ['diff', '--name-status', '-z', rootCommit, currentHead, '--']))

  const candidatePaths = new Set()
  for (const change of [...workspaceChanges, ...committedChanges]) {
    candidatePaths.add(change.path)
    if (change.old_path) candidatePaths.add(change.old_path)
  }
  for (const run of chain) {
    for (const item of run.manifest.items) {
      candidatePaths.add(item.path)
      if (item.old_path) candidatePaths.add(item.old_path)
    }
  }
  for (const finding of priorFindings) candidatePaths.add(finding.path)

  const stagedChangesByPath = new Map(
    workspaceChanges.filter((c) => c.sources[0] === 'staged').map((c) => [c.path, c]),
  )
  const chainApprovalBlockers = new Set(chainAnalysis.chainApprovalBlockers)
  const liveFingerprintsByPath = new Map()
  const queuedEdgesByPath = new Map()
  const emittedPathRecords = new Set()
  const addQueuedEdge = (edgePath, edge) => {
    const list = queuedEdgesByPath.get(edgePath) ?? []
    list.push(edge)
    queuedEdgesByPath.set(edgePath, list)
  }
  const diffScratch = mkdtempSync(path.join(os.tmpdir(), 'code-review-since-'))
  const records = []
  try {
    const beforeScratch = path.join(diffScratch, 'before')
    const afterScratch = path.join(diffScratch, 'after')
    for (const filePath of [...candidatePaths].filter(Boolean).sort()) {
      const rootBaseline = {
        input: readGitBlobInput(repository, rootDiffCommit, filePath),
        metadata: readGitMetadata(repository, rootDiffCommit, filePath),
      }
      const rootFp = inputFingerprint(rootBaseline.input, rootBaseline.metadata)
      const headInput =
        currentHead === rootDiffCommit
          ? rootBaseline.input
          : readGitBlobInput(repository, currentHead, filePath)
      const headMeta =
        currentHead === rootDiffCommit
          ? rootBaseline.metadata
          : readGitMetadata(repository, currentHead, filePath)
      const headFp = inputFingerprint(headInput, headMeta)
      const afterInput = readWorkingTreeInput(repository, filePath)
      const afterMetadata = readWorkingTreeMetadata(repository, filePath)
      const worktreeFp = inputFingerprint(afterInput, afterMetadata)
      const priorStaged = chainAnalysis.stagedStateByPath.get(filePath)
      const stagedChange = stagedChangesByPath.get(filePath)
      const indexInput = !stagedChange
        ? headInput
        : stagedChange.change_type === 'D'
          ? unavailableInput()
          : readIndexBlobInput(repository, filePath)
      const indexMeta = !stagedChange
        ? headMeta
        : stagedChange.change_type === 'D'
          ? null
          : readIndexMetadata(repository, filePath)
      const indexFp = inputFingerprint(indexInput, indexMeta)
      liveFingerprintsByPath.set(filePath, { rootFp, headFp, indexFp, worktreeFp })

      const priorEdges = chainAnalysis.reviewedEdgesByPath.get(filePath) ?? []
      const priorReachableKeys = computeReachableKeys(rootFp, priorEdges)
      const hasUnreviewedPathHistory = chainAnalysis.pathsWithUnreviewedHistory.has(filePath)
      const hasOpenUnreviewedStaged = Boolean(
        priorStaged && !priorStaged.reviewed && !isReachable(priorReachableKeys, priorStaged),
      )
      const headPreviouslyVerified =
        !hasUnreviewedPathHistory || isReachable(priorReachableKeys, headFp)
      const filePriorFindings = priorFindings.filter((finding) => finding.path === filePath)
      let emittedStagedCoversWorktree = false

      if (stagedChange) {
        const indexMatchesWorktree =
          inputsEqual(indexInput, indexMeta, afterInput, afterMetadata) &&
          indexInput.excluded_reason === null
        const stagedAlreadyReviewed =
          !hasOpenUnreviewedStaged &&
          Boolean(priorStaged?.reviewed) &&
          isReachable(priorReachableKeys, indexFp)
        if (hasOpenUnreviewedStaged || (!stagedAlreadyReviewed && !indexMatchesWorktree)) {
          const stagedRecord = buildWorkspaceLayerRecord(repository, currentHead, stagedChange)
          records.push(stagedRecord)
          emittedPathRecords.add(filePath)
          if (stagedRecord.old_path) emittedPathRecords.add(stagedRecord.old_path)
          if (isReviewableRecord(stagedRecord)) {
            const [beforeFp, afterFp] = recordEdge(stagedRecord)
            addQueuedEdge(filePath, [beforeFp, afterFp])
            if (stagedRecord.old_path) {
              addQueuedEdge(stagedRecord.old_path, [beforeFp, ABSENT_FINGERPRINT])
              const oldRootFp = inputFingerprint(
                readGitBlobInput(repository, rootDiffCommit, stagedRecord.old_path),
                readGitMetadata(repository, rootDiffCommit, stagedRecord.old_path),
              )
              const oldReachable = computeReachableKeys(
                oldRootFp,
                chainAnalysis.reviewedEdgesByPath.get(stagedRecord.old_path) ?? [],
              )
              if (isReachable(oldReachable, beforeFp)) {
                addQueuedEdge(filePath, [ABSENT_FINGERPRINT, afterFp])
              }
            }
          }
          if (indexMatchesWorktree && headPreviouslyVerified) emittedStagedCoversWorktree = true
        }
      }

      if (emittedStagedCoversWorktree && filePriorFindings.length === 0) continue

      const reachableAfterStaged = computeReachableKeys(rootFp, [
        ...priorEdges,
        ...(queuedEdgesByPath.get(filePath) ?? []),
      ])
      const priorFromLastRun = resolvePriorFileState(chain, repository, filePath)
      const prior = hasUnreviewedPathHistory
        ? resolveVerifiedPriorFileState(chain, filePath, reachableAfterStaged, rootBaseline)
        : priorFromLastRun
      const needsRootBaseline =
        chainAnalysis.unreviewedWorktreePaths.has(filePath) ||
        (hasOpenUnreviewedStaged && !stagedChange) ||
        (hasUnreviewedPathHistory &&
          !isReachable(
            reachableAfterStaged,
            inputFingerprint(priorFromLastRun.input, priorFromLastRun.metadata),
          ))
      const before = prior.input.buffer
      const after = afterInput.buffer
      const beforeMetadata = prior.metadata
      const excludedReason = prior.input.excluded_reason ?? afterInput.excluded_reason
      const changedSinceLastRun =
        (priorFromLastRun.input.excluded_reason ?? null) !== (afterInput.excluded_reason ?? null) ||
        !(
          (priorFromLastRun.input.buffer === null && after === null) ||
          (priorFromLastRun.input.buffer !== null &&
            after !== null &&
            sha256(priorFromLastRun.input.buffer) === sha256(after))
        ) ||
        (priorFromLastRun.metadata?.git_mode ?? null) !== (afterMetadata?.git_mode ?? null) ||
        (priorFromLastRun.metadata?.file_type ?? null) !== (afterMetadata?.file_type ?? null)
      const priorRanges = filePriorFindings
        .filter((f) => f.anchor_kind === 'line' && f.side === 'after')
        .map((f) => ({ start: f.start_line, end: f.end_line }))
      const priorBeforeRanges = filePriorFindings
        .filter((f) => f.anchor_kind === 'line' && f.side === 'before')
        .map((f) => ({ start: f.start_line, end: f.end_line }))
      const priorCodes = filePriorFindings
        .filter((f) => f.anchor_kind === 'line')
        .map((f) => f.existing_code.replace(/\r\n/g, '\n').replace(/\r/g, '\n'))
      const priorMetadataChanges = [
        ...new Set(
          filePriorFindings
            .filter((f) => f.anchor_kind === 'file')
            .flatMap((f) => f.metadata_changes ?? []),
        ),
      ]
      const sameContent =
        !excludedReason &&
        ((before === null && after === null) ||
          (before !== null && after !== null && sha256(before) === sha256(after)))
      const sameMeta =
        (beforeMetadata?.git_mode ?? null) === (afterMetadata?.git_mode ?? null) &&
        (beforeMetadata?.file_type ?? null) === (afterMetadata?.file_type ?? null)
      if (sameContent && sameMeta) {
        if (filePriorFindings.length === 0) continue
        const beforeCarrier = filePriorFindings.find((f) => f.prior_before_buffer !== undefined)
        const recordBefore = beforeCarrier ? beforeCarrier.prior_before_buffer : before
        const recordBeforeMeta = beforeCarrier
          ? beforeCarrier.prior_before_metadata
          : beforeMetadata
        records.push({
          change_type: after === null && afterInput.excluded_reason === null ? 'D' : 'M',
          old_path: null,
          path: filePath,
          sources: ['prior_finding'],
          before: recordBefore,
          after,
          before_metadata: recordBeforeMeta,
          after_metadata: afterMetadata,
          excluded_reason: null,
          observed_size_bytes: (after ?? recordBefore)?.length ?? 0,
          patch: Buffer.alloc(0),
          ranges: { before: [], after: [] },
          prior_finding_ranges: priorRanges,
          prior_finding_before_ranges: priorBeforeRanges,
          prior_finding_codes: priorCodes,
          metadata_changes: priorMetadataChanges,
        })
        continue
      }
      const beforeExists = before !== null || prior.input.excluded_reason !== null
      const afterExists = after !== null || afterInput.excluded_reason !== null
      const changeType =
        !beforeExists ? 'A' : !afterExists ? 'D' : !sameMeta && beforeMetadata?.file_type !== afterMetadata?.file_type ? 'T' : 'M'
      let patch = Buffer.alloc(0)
      let ranges = { before: [], after: [] }
      if (!excludedReason && isText(before) && isText(after)) {
        if (changeType === 'A') {
          patch = after
          ranges = { before: [], after: allLinesRange(after) }
        } else if (changeType === 'D') {
          patch = before
          ranges = { before: allLinesRange(before), after: [] }
        } else {
          writeFileSync(beforeScratch, before)
          writeFileSync(afterScratch, after)
          patch = runGit(
            repository,
            ['diff', '--no-index', '--no-ext-diff', '--no-textconv', '--no-color', '--unified=0', '--', beforeScratch, afterScratch],
            { allowedStatuses: [0, 1] },
          )
          ranges = parseChangedRanges(patch)
        }
      }
      const computedMetadataChanges =
        changeType === 'A' && afterMetadata?.git_mode
          ? [`new file mode ${afterMetadata.git_mode}`]
          : changeType === 'D' && beforeMetadata?.git_mode
            ? [`deleted file mode ${beforeMetadata.git_mode}`]
            : !sameMeta
              ? [beforeMetadata?.git_mode && `old mode ${beforeMetadata.git_mode}`, afterMetadata?.git_mode && `new mode ${afterMetadata.git_mode}`].filter(Boolean)
              : []
      const metadataChanges =
        sameMeta && priorMetadataChanges.length > 0
          ? [...new Set([...computedMetadataChanges, ...priorMetadataChanges])]
          : computedMetadataChanges
      const worktreeRecord = {
        change_type: changeType,
        old_path: null,
        path: filePath,
        sources: [needsRootBaseline && !changedSinceLastRun ? 'prior_unreviewed' : 'since_run'],
        before,
        after,
        before_metadata: beforeMetadata,
        after_metadata: afterMetadata,
        excluded_reason: excludedReason,
        observed_size_bytes: Math.max(prior.input.observed_size_bytes ?? 0, afterInput.observed_size_bytes ?? 0),
        patch,
        ranges,
        prior_finding_ranges: priorRanges,
        prior_finding_before_ranges: priorBeforeRanges,
        prior_finding_codes: priorCodes,
        metadata_changes: metadataChanges,
      }
      records.push(worktreeRecord)
      emittedPathRecords.add(filePath)
      if (isReviewableRecord(worktreeRecord)) {
        addQueuedEdge(filePath, recordEdge(worktreeRecord))
      }
    }
  } finally {
    rmSync(diffScratch, { recursive: true, force: true })
  }
  let allPriorLayersVerified = true
  for (const [filePath, { rootFp, headFp, indexFp, worktreeFp }] of liveFingerprintsByPath) {
    const priorEdges = chainAnalysis.reviewedEdgesByPath.get(filePath) ?? []
    const priorOnlyReachable = computeReachableKeys(rootFp, priorEdges)
    if (
      !isReachable(priorOnlyReachable, headFp) ||
      !isReachable(priorOnlyReachable, indexFp) ||
      !isReachable(priorOnlyReachable, worktreeFp)
    ) {
      allPriorLayersVerified = false
    }
    if (chainAnalysis.pathsWithUnreviewedHistory.has(filePath)) {
      const finalReachable = computeReachableKeys(rootFp, [
        ...priorEdges,
        ...(queuedEdgesByPath.get(filePath) ?? []),
      ])
      const headCovered = isReachable(finalReachable, headFp)
      const indexCovered = isReachable(finalReachable, indexFp)
      const worktreeCovered =
        isReachable(finalReachable, worktreeFp) || emittedPathRecords.has(filePath)
      if (!headCovered || !indexCovered || !worktreeCovered) {
        chainApprovalBlockers.add('unverified_historical_coverage')
      }
    }
  }
  const finalBlockers = [...chainApprovalBlockers]
  return {
    repository,
    target: {
      mode: 'since_run',
      review_round: chain.length + 1,
      since_run_id: priorRun.manifest.run_id,
      prior_run_dir: priorRun.runDirectory,
      head_commit: currentHead,
      scope_digest: sinceRunWorkspaceDigest(repository, currentHead),
      prior_reviewed_complete: chainAnalysis.totalReviewedItems > 0 && allPriorLayersVerified,
      chain_approvable: finalBlockers.length === 0,
      chain_approval_blockers: finalBlockers,
      prior_findings: priorFindings.map(
        ({
          existing_code: _existingCode,
          prior_before_buffer: _priorBeforeBuffer,
          prior_before_metadata: _priorBeforeMetadata,
          ...publicFinding
        }) => publicFinding,
      ),
    },
    records,
  }
}

function sinceRunWorkspaceDigest(repository, currentHead) {
  const { changes, scopeDigest } = workspaceChangeSet(repository, currentHead)
  const paths = [...new Set(changes.map((c) => c.path))].sort()
  return sha256(
    stableJson({
      scopeDigest,
      files: paths.map((p) => {
        const input = readWorkingTreeInput(repository, p)
        const meta = readWorkingTreeMetadata(repository, p)
        const idxInput = readIndexBlobInput(repository, p)
        const idxMeta = readIndexMetadata(repository, p)
        return [
          p,
          input.excluded_reason,
          input.observed_size_bytes,
          input.buffer ? sha256(input.buffer) : null,
          meta,
          idxInput.excluded_reason,
          idxInput.observed_size_bytes,
          idxInput.buffer ? sha256(idxInput.buffer) : null,
          idxMeta,
        ]
      }),
    }),
  )
}

function coverageFor(state, manifestItems = state.items) {
  const counts = { total: state.items.length, pending: 0, reviewed: 0, skipped: 0, failed: 0, excluded: 0 }
  const stateById = new Map(state.items.map((item) => [item.id, item]))
  counts.total = manifestItems.length
  for (const manifestItem of manifestItems) counts[stateById.get(manifestItem.id).status] += 1
  return {
    ...counts,
    complete:
      counts.reviewed > 0 &&
      counts.pending === 0 &&
      counts.skipped === 0 &&
      counts.failed === 0 &&
      counts.excluded === 0,
  }
}

function dispositionDigest(state, manifestItems) {
  const stateById = new Map(state.items.map((item) => [item.id, item]))
  return sha256(
    stableJson(
      manifestItems.map((item) => {
        const stateItem = stateById.get(item.id)
        return {
          id: item.id,
          status: stateItem.status,
          reason: stateItem.reason ?? null,
        }
      }),
    ),
  )
}

function queueItem(item) {
  const compactSnapshot = (snapshot) =>
    snapshot === null
      ? null
      : {
          line_count: snapshot.line_count,
          git_mode: snapshot.git_mode,
          file_type: snapshot.file_type,
        }
  const compact = {
    item_id: item.id,
    path: item.path,
    change_type: item.change_type,
    sources: item.sources,
    reviewable: item.reviewable,
  }
  if (item.old_path) compact.old_path = item.old_path
  if (item.excluded_reason) compact.excluded_reason = item.excluded_reason
  if (item.excluded_reason && item.observed_size_bytes !== null) {
    compact.observed_size_bytes = item.observed_size_bytes
  }
  if (item.before) compact.before = compactSnapshot(item.before)
  if (item.after) compact.after = compactSnapshot(item.after)
  if (item.changed_ranges.before.length > 0 || item.changed_ranges.after.length > 0) {
    compact.changed_ranges = item.changed_ranges
  }
  if (item.prior_finding_ranges?.length > 0) {
    compact.prior_finding_ranges = item.prior_finding_ranges
  }
  if (item.prior_finding_before_ranges?.length > 0) {
    compact.prior_finding_before_ranges = item.prior_finding_before_ranges
  }
  if (item.metadata_changes.length > 0) compact.metadata_changes = item.metadata_changes
  return compact
}

function queueTarget(target) {
  const { scope_digest: _scopeDigest, prior_run_dir: _priorRunDir, ...semanticTarget } = target
  if (semanticTarget.mode === 'files') return { mode: semanticTarget.mode }
  return semanticTarget
}

function createRun(collection, runRoot) {
  const orderedRecords = [...collection.records].sort((left, right) => {
    if (left.path !== right.path) return left.path < right.path ? -1 : 1
    const leftOld = left.old_path ?? ''
    const rightOld = right.old_path ?? ''
    if (leftOld !== rightOld) return leftOld < rightOld ? -1 : 1
    const leftSource = left.sources.join(',')
    const rightSource = right.sources.join(',')
    return leftSource < rightSource ? -1 : leftSource > rightSource ? 1 : 0
  })
  const preparedItems = orderedRecords.map((record) => {
    const beforeMetadata = snapshotMetadata(record.before, record.before_metadata)
    const afterMetadata = snapshotMetadata(record.after, record.after_metadata)
    const id = sha256(
      stableJson({
        path: record.path,
        old_path: record.old_path,
        change_type: record.change_type,
        sources: record.sources,
        before: beforeMetadata?.sha256 ?? null,
        after: afterMetadata?.sha256 ?? null,
        metadata_changes: record.metadata_changes,
      }),
    )
    const reviewBuffer = record.after ?? record.before
    const reviewable =
      !record.excluded_reason &&
      ((reviewBuffer !== null && isText(reviewBuffer)) ||
        (reviewBuffer === null && record.metadata_changes.length > 0))
    return {
      serialized: {
        id,
        path: record.path,
        old_path: record.old_path,
        change_type: record.change_type,
        sources: record.sources,
        reviewable,
        excluded_reason:
          reviewable
            ? null
            : record.excluded_reason ?? (reviewBuffer === null ? 'unavailable_input' : 'binary_file'),
        observed_size_bytes: record.observed_size_bytes ?? reviewBuffer?.length ?? null,
        before: beforeMetadata,
        after: afterMetadata,
        changed_ranges: record.ranges,
        ...(record.prior_finding_ranges?.length
          ? { prior_finding_ranges: record.prior_finding_ranges }
          : {}),
        ...(record.prior_finding_before_ranges?.length
          ? { prior_finding_before_ranges: record.prior_finding_before_ranges }
          : {}),
        ...(record.prior_finding_codes?.length
          ? { prior_finding_codes: record.prior_finding_codes }
          : {}),
        metadata_changes: record.metadata_changes,
        patch_sha256: sha256(record.patch),
      },
      before: record.before,
      after: record.after,
    }
  })

  const digestMaterial = {
    repository: collection.repository,
    target: collection.target,
    items: preparedItems.map(({ serialized }) => serialized),
  }
  const inputDigest = sha256(stableJson(digestMaterial))
  mkdirSync(runRoot, { recursive: true })
  const runDirectory = mkdtempSync(path.join(runRoot, `${inputDigest.slice(0, 12)}-`))
  const runId = path.basename(runDirectory)
  const snapshotsDirectory = path.join(runDirectory, 'snapshots')
  mkdirSync(snapshotsDirectory)

  for (const item of preparedItems) {
    for (const side of ['before', 'after']) {
      const buffer = item[side]
      if (buffer === null) continue
      const relativeSnapshot = `snapshots/${item.serialized.id}.${side}`
      writeFileSync(path.join(runDirectory, relativeSnapshot), buffer)
      item.serialized[side].file = relativeSnapshot
    }
  }

  const manifest = {
    schema_version: SCHEMA_VERSION,
    run_id: runId,
    created_at: new Date().toISOString(),
    repository: collection.repository,
    target: collection.target,
    input_digest: inputDigest,
    items: preparedItems.map(({ serialized }) => serialized),
  }
  const manifestPath = path.join(runDirectory, 'manifest.json')
  atomicWriteJson(manifestPath, manifest)
  const manifestDigest = sha256(readFileSync(manifestPath))
  const queuePath = path.join(runDirectory, 'review-queue.json')
  atomicWriteJson(queuePath, {
    schema_version: SCHEMA_VERSION,
    run_id: runId,
    target: queueTarget(manifest.target),
    items: manifest.items.map(queueItem),
  })
  const state = {
    schema_version: SCHEMA_VERSION,
    run_id: runId,
    status: 'PREPARED',
    manifest_digest: manifestDigest,
    updated_at: new Date().toISOString(),
    items: manifest.items.map((item) => ({
      id: item.id,
      path: item.path,
      sources: item.sources,
      status: item.reviewable ? 'pending' : 'excluded',
      reason: item.excluded_reason,
    })),
    validated_findings: null,
    finding_challenges: null,
    verification: null,
    awaiting_verification: false,
    conclusion: null,
  }
  state.coverage = coverageFor(state, manifest.items)
  const statePath = path.join(runDirectory, 'state.json')
  atomicWriteJson(statePath, state)
  return {
    status: state.status,
    run_dir: runDirectory,
    manifest_path: manifestPath,
    queue_path: queuePath,
    state_path: statePath,
    input_digest: inputDigest,
    target: manifest.target,
    coverage: state.coverage,
  }
}

export function prepareReview(options = {}) {
  const candidateRepository = realpathSync(options.repo ?? process.cwd())
  const files = options.files ?? []
  let collection
  if (files.length > 0) {
    if (options.base || options.head || options.sinceRun) {
      throw new ReviewRuntimeError('CONFLICTING_TARGETS', '--file 不能与 --base/--head/--since-run 同时使用')
    }
    collection = collectExplicitFiles(candidateRepository, files)
  } else if (options.sinceRun) {
    if (options.base || options.head) {
      throw new ReviewRuntimeError('CONFLICTING_TARGETS', '--since-run 不能与 --base/--head 同时使用')
    }
    const repository = gitRepositoryRoot(candidateRepository)
    collection = collectSinceRun(repository, options.sinceRun)
  } else {
    const repository = gitRepositoryRoot(candidateRepository)
    collection = options.base
      ? collectRange(repository, options.base, options.head ?? 'HEAD')
      : collectWorkspace(repository)
  }
  const runRoot = path.resolve(options.runRoot ?? path.join(os.tmpdir(), 'code-review-runs'))
  return createRun(collection, runRoot)
}

function loadRun(runDirectory) {
  const resolvedRun = realpathSync(runDirectory)
  const manifestPath = path.join(resolvedRun, 'manifest.json')
  const statePath = path.join(resolvedRun, 'state.json')
  const manifestBytes = readFileSync(manifestPath)
  const manifest = JSON.parse(manifestBytes.toString('utf8'))
  const state = readJson(statePath, 'review state')
  if (
    !SUPPORTED_RUN_SCHEMA_VERSIONS.has(manifest.schema_version) ||
    state.schema_version !== manifest.schema_version ||
    manifest.run_id !== state.run_id ||
    state.manifest_digest !== sha256(manifestBytes)
  ) {
    throw new ReviewRuntimeError('RUN_INTEGRITY_FAILED', 'Review run 的 Manifest 或 State 完整性校验失败')
  }
  assertStateProjection(manifest, state)
  return { runDirectory: resolvedRun, manifest, state, statePath }
}

function assertStateProjection(manifest, state) {
  if (!Array.isArray(state.items) || state.items.length !== manifest.items.length) {
    throw new ReviewRuntimeError('RUN_INTEGRITY_FAILED', 'Review State 与 Manifest item 数量不一致')
  }
  const stateById = new Map()
  for (const stateItem of state.items) {
    if (stateById.has(stateItem.id)) {
      throw new ReviewRuntimeError('RUN_INTEGRITY_FAILED', `Review State 包含重复 item：${stateItem.id}`)
    }
    stateById.set(stateItem.id, stateItem)
  }
  for (const manifestItem of manifest.items) {
    const stateItem = stateById.get(manifestItem.id)
    const allowedStatuses = manifestItem.reviewable
      ? new Set(['pending', 'reviewed', 'skipped', 'failed'])
      : new Set(['excluded'])
    if (
      !stateItem ||
      stateItem.path !== manifestItem.path ||
      stableJson(stateItem.sources) !== stableJson(manifestItem.sources) ||
      !allowedStatuses.has(stateItem.status)
    ) {
      throw new ReviewRuntimeError('RUN_INTEGRITY_FAILED', `Review State item 不是 Manifest 的有效投影：${manifestItem.id}`)
    }
  }
  const expectedCoverage = coverageFor(state, manifest.items)
  if (stableJson(state.coverage) !== stableJson(expectedCoverage)) {
    throw new ReviewRuntimeError('RUN_INTEGRITY_FAILED', 'Review State coverage 与 Manifest 派生结果不一致')
  }
}

function assertSnapshotIntegrity(run) {
  for (const item of run.manifest.items) {
    for (const side of ['before', 'after']) {
      const snapshot = item[side]
      if (snapshot === null) continue
      const snapshotPath = path.join(run.runDirectory, snapshot.file)
      let snapshotBytes
      try {
        snapshotBytes = readFileSync(snapshotPath)
      } catch (error) {
        throw new ReviewRuntimeError(
          'SNAPSHOT_INTEGRITY_FAILED',
          `Review snapshot 不可读取：${item.path} (${side})`,
          { cause: error.message },
        )
      }
      if (sha256(snapshotBytes) !== snapshot.sha256) {
        throw new ReviewRuntimeError(
          'SNAPSHOT_INTEGRITY_FAILED',
          `Review snapshot 摘要不匹配：${item.path} (${side})`,
        )
      }
    }
  }
}

function snapshotDrift(item, side, current, currentMetadata) {
  const snapshot = item[side]
  if (snapshot === null) {
    return current === null ? null : `${item.path} (${item.sources[0]} ${side}) 在准备后被创建`
  }
  if (current === null) return `${item.path} (${item.sources[0]} ${side}) 在准备后不可用`
  if (sha256(current) !== snapshot.sha256) {
    return `${item.path} (${item.sources[0]} ${side}) 内容在准备后发生变化`
  }
  if (
    snapshot.git_mode !== (currentMetadata?.git_mode ?? null) ||
    snapshot.file_type !== (currentMetadata?.file_type ?? null)
  ) {
    return `${item.path} (${item.sources[0]} ${side}) mode 或文件类型在准备后发生变化`
  }
  return null
}

function inputDrift(manifest) {
  if (manifest.target.mode === 'workspace') {
    const currentHead = gitText(manifest.repository, ['rev-parse', '--verify', 'HEAD^{commit}'])
    if (currentHead !== manifest.target.base_commit) {
      return `HEAD 已从 ${manifest.target.base_commit} 变为 ${currentHead}`
    }
    const { scopeDigest } = workspaceChangeSet(manifest.repository, currentHead)
    if (scopeDigest !== manifest.target.scope_digest) {
      return 'staged、unstaged 或 untracked 文件集合在准备后发生变化'
    }
  }
  if (manifest.target.mode === 'since_run') {
    const currentHead = gitText(manifest.repository, ['rev-parse', '--verify', 'HEAD^{commit}'])
    if (currentHead !== manifest.target.head_commit) {
      return `HEAD 已从 ${manifest.target.head_commit} 变为 ${currentHead}`
    }
    if (sinceRunWorkspaceDigest(manifest.repository, currentHead) !== manifest.target.scope_digest) {
      return '工作区文件集合或内容在准备后发生变化'
    }
  }
  if (manifest.target.mode === 'range') return null
  const layeredMode =
    manifest.target.mode === 'workspace' || manifest.target.mode === 'since_run'
  for (const item of manifest.items) {
    const source = item.sources[0]
    if (layeredMode && source === 'staged') {
      const drift = snapshotDrift(
        item,
        'after',
        readIndexBlob(manifest.repository, item.path),
        readIndexMetadata(manifest.repository, item.path),
      )
      if (drift) return drift
      continue
    }
    if (layeredMode && source === 'unstaged') {
      const beforePath = item.old_path ?? item.path
      const beforeDrift = snapshotDrift(
        item,
        'before',
        readIndexBlob(manifest.repository, beforePath),
        readIndexMetadata(manifest.repository, beforePath),
      )
      if (beforeDrift) return beforeDrift
    }
    const afterDrift = snapshotDrift(
      item,
      'after',
      readWorkingTreeFile(manifest.repository, item.path),
      readWorkingTreeMetadata(manifest.repository, item.path),
    )
    if (afterDrift) return afterDrift
  }
  return null
}

function saveState(run, state) {
  state.updated_at = new Date().toISOString()
  state.coverage = coverageFor(state, run.manifest.items)
  atomicWriteJson(run.statePath, state)
  return state
}

function assertMutableRun(run) {
  if (run.manifest.schema_version !== SCHEMA_VERSION) {
    throw new ReviewRuntimeError(
      'READ_ONLY_LEGACY_RUN',
      `历史 schema_version ${run.manifest.schema_version} 运行仅供只读复核，不能修改`,
    )
  }
  if (['COMPLETE', 'PARTIAL', 'INVALIDATED'].includes(run.state.status)) {
    throw new ReviewRuntimeError('TERMINAL_RUN', `Review run 已进入终态：${run.state.status}`)
  }
  const drift = inputDrift(run.manifest)
  if (drift) {
    run.state.status = 'INVALIDATED'
    run.state.invalidation_reason = drift
    saveState(run, run.state)
    throw new ReviewRuntimeError('INPUT_INVALIDATED', `Review 输入已失效：${drift}`)
  }
}

function assertFinalizeOrVerifyRun(run) {
  if (run.manifest.schema_version !== SCHEMA_VERSION) {
    throw new ReviewRuntimeError(
      'READ_ONLY_LEGACY_RUN',
      `历史 schema_version ${run.manifest.schema_version} 运行仅供只读复核，不能修改`,
    )
  }
  if (run.state.status === 'INVALIDATED') {
    throw new ReviewRuntimeError('TERMINAL_RUN', 'Review run 已进入终态：INVALIDATED')
  }
  const isFinalized = ['COMPLETE', 'PARTIAL'].includes(run.state.status)
  if (isFinalized) {
    const canSupplyVerification = Boolean(
      run.state.conclusion === 'COMMENT' && run.state.awaiting_verification === true,
    )
    if (!canSupplyVerification) {
      throw new ReviewRuntimeError('TERMINAL_RUN', `Review run 已进入终态：${run.state.status}`)
    }
  }
  const drift = inputDrift(run.manifest)
  if (drift) {
    if (!isFinalized) {
      run.state.status = 'INVALIDATED'
      run.state.invalidation_reason = drift
      saveState(run, run.state)
    }
    throw new ReviewRuntimeError('INPUT_INVALIDATED', `Review 输入已失效：${drift}`)
  }
}

function findStateItem(run, options) {
  if (!options.item && !options.path) {
    throw new ReviewRuntimeError('MISSING_ITEM', 'mark 需要 --item 或 --path')
  }
  const matches = options.item
    ? run.state.items.filter((item) => item.id === options.item)
    : run.state.items.filter(
        (item) => item.path === options.path && (!options.source || item.sources.includes(options.source)),
      )
  if (matches.length !== 1) {
    throw new ReviewRuntimeError('ITEM_NOT_FOUND', '无法唯一定位 Review item', {
      item: options.item,
      path: options.path,
      source: options.source,
    })
  }
  return matches[0]
}

export function markReviewItem(options) {
  return withRunLock(options.run, (runDirectory) => {
    const run = loadRun(runDirectory)
    assertMutableRun(run)
    const item = findStateItem(run, options)
    const allowed = new Set(['reviewed', 'skipped', 'failed'])
    if (!allowed.has(options.status)) {
      throw new ReviewRuntimeError('INVALID_ITEM_STATUS', '--status 必须是 reviewed、skipped 或 failed')
    }
    if (item.status === 'excluded') {
      throw new ReviewRuntimeError('EXCLUDED_ITEM', `不能修改已确定排除的 item：${item.path}`)
    }
    if (options.status !== 'reviewed' && !options.reason?.trim()) {
      throw new ReviewRuntimeError('MISSING_REASON', `${options.status} 状态需要非空 --reason`)
    }
    item.status = options.status
    item.reason = options.reason?.trim() || null
    run.state.validated_findings = null
    run.state.finding_challenges = null
    run.state.conclusion = null
    delete run.state.result_path
    run.state.status = 'REVIEWING'
    saveState(run, run.state)
    return { status: run.state.status, item, coverage: run.state.coverage }
  })
}

function resolveLocalSchema(reference, rootSchema) {
  const prefix = '#/$defs/'
  if (!reference.startsWith(prefix)) {
    throw new ReviewRuntimeError('UNSUPPORTED_SCHEMA_REFERENCE', `不支持的 Schema 引用：${reference}`)
  }
  const definition = rootSchema.$defs?.[reference.slice(prefix.length)]
  if (!definition) {
    throw new ReviewRuntimeError('MISSING_SCHEMA_DEFINITION', `Schema 定义不存在：${reference}`)
  }
  return definition
}

function validateAgainstSchema(value, schema, location = '$', rootSchema = schema) {
  if (schema.$ref) {
    return validateAgainstSchema(value, resolveLocalSchema(schema.$ref, rootSchema), location, rootSchema)
  }
  if (schema.oneOf) {
    const branchErrors = schema.oneOf.map((branch) =>
      validateAgainstSchema(value, branch, location, rootSchema),
    )
    const validBranches = branchErrors.filter((errors) => errors.length === 0)
    return validBranches.length === 1
      ? []
      : [`${location} 必须且只能匹配一个 Schema 分支`]
  }
  const errors = []
  if (schema.const !== undefined && value !== schema.const) {
    errors.push(`${location} 必须等于 ${JSON.stringify(schema.const)}`)
  }
  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${location} 必须是 ${schema.enum.join('、')} 之一`)
  }
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return [...errors, `${location} 必须是 object`]
    }
    for (const field of schema.required ?? []) {
      if (!(field in value)) errors.push(`${location} 缺少 ${field}`)
    }
    const properties = schema.properties ?? {}
    if (schema.additionalProperties === false) {
      for (const field of Object.keys(value)) {
        if (!(field in properties)) errors.push(`${location} 包含未知字段：${field}`)
      }
    }
    for (const [field, propertyValue] of Object.entries(value)) {
      if (properties[field]) {
        errors.push(
          ...validateAgainstSchema(propertyValue, properties[field], `${location}.${field}`, rootSchema),
        )
      }
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value)) return [...errors, `${location} 必须是 array`]
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`${location} 至少需要 ${schema.minItems} 项`)
    }
    if (schema.uniqueItems && new Set(value.map(stableJson)).size !== value.length) {
      errors.push(`${location} 不能包含重复项`)
    }
    if (schema.items) {
      value.forEach((item, index) => {
        errors.push(...validateAgainstSchema(item, schema.items, `${location}[${index}]`, rootSchema))
      })
    }
  } else if (schema.type === 'string') {
    if (typeof value !== 'string') return [...errors, `${location} 必须是 string`]
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${location} 至少需要 ${schema.minLength} 个字符`)
    }
  } else if (schema.type === 'integer') {
    if (!Number.isInteger(value)) return [...errors, `${location} 必须是 integer`]
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(`${location} 不能小于 ${schema.minimum}`)
    }
  } else if (schema.type === 'boolean') {
    if (typeof value !== 'boolean') return [...errors, `${location} 必须是 boolean`]
  }
  return errors
}

function validateFindingShape(document) {
  const errors = validateAgainstSchema(document, FINDINGS_SCHEMA, '$', FINDINGS_SCHEMA)
  if (Array.isArray(document?.findings)) {
    document.findings.forEach((finding, index) => {
      if (
        finding?.anchor_kind === 'line' &&
        Number.isInteger(finding.start_line) &&
        Number.isInteger(finding.end_line) &&
        finding.end_line < finding.start_line
      ) {
        errors.push(`$.findings[${index}].end_line 必须不小于 start_line`)
      }
    })
  }
  return errors
}

function validateChallengeShape(document) {
  return validateAgainstSchema(document, CHALLENGES_SCHEMA, '$', CHALLENGES_SCHEMA)
}

function intervalsOverlap(start, end, range) {
  return start <= range.end && end >= range.start
}

function normalizeFinding(run, finding, index) {
  if (typeof finding.blocking === 'boolean') {
    assertBlockingMatchesSeverity(finding.severity, finding.blocking, `Finding ${index + 1}`)
  }
  if (finding.prior_finding_id !== undefined) {
    if (run.manifest.target.mode !== 'since_run') {
      throw new ReviewRuntimeError(
        'UNEXPECTED_PRIOR_FINDING_ID',
        '仅 --since-run 增量复核允许指定 prior_finding_id',
      )
    }
    const priorById = new Map((run.manifest.target.prior_findings ?? []).map((f) => [f.id, f]))
    const prior = priorById.get(finding.prior_finding_id)
    if (!prior) {
      throw new ReviewRuntimeError(
        'UNKNOWN_PRIOR_FINDING_ID',
        `Finding ${index + 1} 的 prior_finding_id 不属于上一轮发现：${finding.prior_finding_id}`,
      )
    }
    if (
      isBlockingFinding(prior) &&
      (finding.blocking === false || finding.severity === 'P3')
    ) {
      throw new ReviewRuntimeError(
        'PRIOR_BLOCKING_OBLIGATION_PRESERVED',
        `Finding ${index + 1} 关联未解决的历史阻断发现 ${prior.id}，不能降为非阻断或 P3`,
      )
    }
  }
  const findingPath = normalizeRelativePath(run.manifest.repository, finding.path, false)
  const item = run.manifest.items.find((candidate) => candidate.id === finding.item_id)
  if (!item) {
    throw new ReviewRuntimeError('FINDING_OUTSIDE_MANIFEST', `Finding ${index + 1} 的 item_id 不属于 Review Manifest`)
  }
  if (finding.anchor_kind === 'file') {
    if (findingPath !== item.path) {
      throw new ReviewRuntimeError('FINDING_PATH_MISMATCH', `Finding ${index + 1} 的路径与 item_id 不匹配`)
    }
    const invalidMetadata = finding.metadata_changes.filter(
      (change) => !item.metadata_changes.includes(change),
    )
    if (invalidMetadata.length > 0) {
      throw new ReviewRuntimeError('FINDING_METADATA_MISMATCH', `Finding ${index + 1} 包含未冻结的 metadata 变化`, {
        invalid_metadata_changes: invalidMetadata,
        available_metadata_changes: item.metadata_changes,
      })
    }
    const normalized = { ...finding, path: findingPath }
    return { id: sha256(stableJson(normalized)), ...normalized }
  }
  const sidePath = finding.side === 'before' ? item.old_path ?? item.path : item.path
  if (findingPath !== sidePath) {
    throw new ReviewRuntimeError('FINDING_PATH_MISMATCH', `Finding ${index + 1} 的路径、side 与 item_id 不匹配`)
  }
  if (!item.reviewable) {
    throw new ReviewRuntimeError('FINDING_ON_EXCLUDED_ITEM', `Finding ${index + 1} 指向不可审查 item：${findingPath}`)
  }
  const snapshot = item[finding.side]
  if (snapshot === null) {
    throw new ReviewRuntimeError('MISSING_FINDING_SIDE', `Finding ${index + 1} 的 ${finding.side} 侧不存在`)
  }
  const snapshotPath = path.join(run.runDirectory, snapshot.file)
  const snapshotBuffer = readFileSync(snapshotPath)
  if (sha256(snapshotBuffer) !== snapshot.sha256) {
    throw new ReviewRuntimeError('SNAPSHOT_INTEGRITY_FAILED', `Finding ${index + 1} 的快照摘要不匹配`)
  }
  const lines = sourceLines(snapshotBuffer)
  if (finding.end_line > lines.length) {
    throw new ReviewRuntimeError('FINDING_LINE_OUT_OF_RANGE', `Finding ${index + 1} 行号超出文件范围`, {
      line_count: lines.length,
    })
  }
  const actualCode = lines.slice(finding.start_line - 1, finding.end_line).join('\n')
  const normalizedExistingCode = finding.existing_code.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  if (actualCode !== normalizedExistingCode) {
    throw new ReviewRuntimeError('FINDING_ANCHOR_MISMATCH', `Finding ${index + 1} 的 existing_code 与快照不匹配`, {
      expected: actualCode,
      actual: normalizedExistingCode,
    })
  }
  if (run.manifest.target.mode === 'since_run') {
    const inRepairDelta = item.changed_ranges[finding.side].some((range) =>
      intervalsOverlap(finding.start_line, finding.end_line, range),
    )
    const applicablePriorRanges =
      finding.side === 'after'
        ? item.prior_finding_ranges ?? []
        : item.prior_finding_before_ranges ?? []
    const inPriorFinding =
      applicablePriorRanges.some((range) =>
        intervalsOverlap(finding.start_line, finding.end_line, range),
      ) || (item.prior_finding_codes ?? []).includes(normalizedExistingCode)
    if (!inRepairDelta && !inPriorFinding && !HIGH_RISK_SEVERITIES.has(finding.severity)) {
      throw new ReviewRuntimeError(
        'FINDING_OUTSIDE_REPAIR_DELTA',
        `Finding ${index + 1} 为 ${finding.severity}，在增量复核中必须位于本轮修复变更行或上一轮确认发现位置`,
      )
    }
  } else if (run.manifest.target.mode !== 'files') {
    const changedRanges = item.changed_ranges[finding.side]
    if (!changedRanges.some((range) => intervalsOverlap(finding.start_line, finding.end_line, range))) {
      throw new ReviewRuntimeError('FINDING_NOT_ON_CHANGED_LINE', `Finding ${index + 1} 未覆盖变更行`)
    }
  }
  const normalized = { ...finding, path: findingPath }
  return {
    id: sha256(stableJson(normalized)),
    ...normalized,
  }
}

function validatePriorVerifications(run, rawVerifications, findings) {
  if (run.manifest.target.mode !== 'since_run') {
    if ((rawVerifications?.length ?? 0) > 0) {
      throw new ReviewRuntimeError(
        'UNEXPECTED_PRIOR_VERIFICATIONS',
        '仅 --since-run 增量复核允许提交 prior_finding_verifications',
      )
    }
    return []
  }
  const priorFindings = run.manifest.target.prior_findings ?? []
  const priorById = new Map(priorFindings.map((f) => [f.id, f]))
  const verifications = rawVerifications ?? []
  const seenIds = new Set()
  for (const entry of verifications) {
    if (!priorById.has(entry.prior_finding_id)) {
      throw new ReviewRuntimeError(
        'UNKNOWN_PRIOR_FINDING_ID',
        `核销记录指向未知上一轮 Finding：${entry.prior_finding_id}`,
      )
    }
    if (seenIds.has(entry.prior_finding_id)) {
      throw new ReviewRuntimeError(
        'DUPLICATE_PRIOR_VERIFICATION',
        `存在重复的上一轮 Finding 核销记录：${entry.prior_finding_id}`,
      )
    }
    seenIds.add(entry.prior_finding_id)
  }
  const missingBlockingIds = priorFindings
    .filter((f) => isBlockingFinding(f) && !seenIds.has(f.id))
    .map((f) => f.id)
  if (missingBlockingIds.length > 0) {
    throw new ReviewRuntimeError(
      'INCOMPLETE_PRIOR_VERIFICATIONS',
      '增量复核必须逐条核销上一轮全部阻断发现',
      { missing_prior_finding_ids: missingBlockingIds },
    )
  }
  const linkedPriorIds = new Set(findings.map((f) => f.prior_finding_id).filter(Boolean))
  for (const entry of verifications) {
    if (entry.status === 'still_open' && !linkedPriorIds.has(entry.prior_finding_id)) {
      throw new ReviewRuntimeError(
        'STILL_OPEN_WITHOUT_FINDING',
        `上一轮 Finding ${entry.prior_finding_id} 标记为 still_open，但未关联任何候选 Finding`,
      )
    }
    if (entry.status !== 'still_open' && linkedPriorIds.has(entry.prior_finding_id)) {
      throw new ReviewRuntimeError(
        'CONFLICTING_PRIOR_VERIFICATION',
        `上一轮 Finding ${entry.prior_finding_id} 标记为 ${entry.status}，不能同时作为未闭合候选 Finding 关联`,
      )
    }
  }
  return verifications
}

export function validateFindings(options) {
  return withRunLock(options.run, (runDirectory) => {
    const run = loadRun(runDirectory)
    assertMutableRun(run)
    assertSnapshotIntegrity(run)
    const document = readJson(path.resolve(options.input), 'candidate findings')
    const shapeErrors = validateFindingShape(document)
    if (shapeErrors.length > 0) {
      throw new ReviewRuntimeError('FINDING_SCHEMA_FAILED', 'Candidate findings 不符合 Schema', {
        errors: shapeErrors,
      })
    }
    const findings = document.findings.map((finding, index) => normalizeFinding(run, finding, index))
    const ids = new Set()
    for (const finding of findings) {
      if (ids.has(finding.id)) {
        throw new ReviewRuntimeError('DUPLICATE_FINDING', `存在重复 Finding：${finding.id}`)
      }
      ids.add(finding.id)
    }
    const priorVerifications = validatePriorVerifications(
      run,
      document.prior_finding_verifications,
      findings,
    )
    const output = {
      schema_version: SCHEMA_VERSION,
      input_digest: run.manifest.input_digest,
      disposition_digest: dispositionDigest(run.state, run.manifest.items),
      findings,
      ...(run.manifest.target.mode === 'since_run'
        ? { prior_finding_verifications: priorVerifications }
        : {}),
    }
    const outputPath = path.join(run.runDirectory, 'validated-findings.json')
    atomicWriteJson(outputPath, output)
    run.state.validated_findings = {
      path: outputPath,
      sha256: sha256(readFileSync(outputPath)),
      count: findings.length,
      ...(run.manifest.target.mode === 'since_run'
        ? { prior_verification_count: priorVerifications.length }
        : {}),
      disposition_digest: output.disposition_digest,
    }
    run.state.finding_challenges = null
    run.state.conclusion = null
    delete run.state.result_path
    run.state.status = 'VALIDATED'
    saveState(run, run.state)
    return {
      status: run.state.status,
      findings_path: outputPath,
      finding_count: findings.length,
      coverage: run.state.coverage,
    }
  })
}

function loadValidatedFindingsDocument(run) {
  const record = run.state.validated_findings
  if (!record) {
    throw new ReviewRuntimeError('FINDINGS_NOT_VALIDATED', '请先使用 validate 校验 Candidate findings')
  }
  const bytes = readFileSync(record.path)
  if (sha256(bytes) !== record.sha256) {
    throw new ReviewRuntimeError('VALIDATED_FINDINGS_INTEGRITY_FAILED', 'Validated findings 摘要不匹配')
  }
  const document = JSON.parse(bytes.toString('utf8'))
  if (document.input_digest !== run.manifest.input_digest) {
    throw new ReviewRuntimeError('FINDINGS_INPUT_MISMATCH', 'Validated findings 不属于当前输入')
  }
  const currentDispositionDigest = dispositionDigest(run.state, run.manifest.items)
  if (
    document.disposition_digest !== currentDispositionDigest ||
    record.disposition_digest !== currentDispositionDigest
  ) {
    throw new ReviewRuntimeError('FINDINGS_DISPOSITION_MISMATCH', 'Validated findings 不属于当前 disposition 状态')
  }
  return document
}

function loadValidatedFindings(run) {
  return loadValidatedFindingsDocument(run).findings
}

function itemMetadataChanged(item) {
  return (
    (item.before?.git_mode ?? null) !== (item.after?.git_mode ?? null) ||
    (item.before?.file_type ?? null) !== (item.after?.file_type ?? null)
  )
}

function didRepairTouchPriorFinding(run, finding, prior, currentItem) {
  const currentInSinceRun = Boolean(currentItem?.sources.includes('since_run'))
  const currentAnchorChanged =
    currentInSinceRun &&
    (finding.anchor_kind === 'line'
      ? currentItem.changed_ranges[finding.side].some((range) =>
          intervalsOverlap(finding.start_line, finding.end_line, range),
        )
      : itemMetadataChanged(currentItem))
  const priorPathItem = run.manifest.items.find(
    (item) => item.path === prior?.path && item.sources.includes('since_run'),
  )
  let priorAnchorChanged = false
  if (prior && priorPathItem) {
    if (prior.anchor_kind === 'line') {
      priorAnchorChanged =
        prior.side === 'after'
          ? priorPathItem.change_type === 'D' ||
            priorPathItem.changed_ranges.before.some((range) =>
              intervalsOverlap(prior.start_line, prior.end_line, range),
            )
          : priorPathItem.change_type === 'A' ||
            priorPathItem.changed_ranges.after.some((range) =>
              intervalsOverlap(prior.start_line, prior.end_line, range),
            )
    } else {
      priorAnchorChanged = itemMetadataChanged(priorPathItem)
    }
  }
  return Boolean(currentAnchorChanged || priorAnchorChanged)
}
function summarizeChallenges(challenges) {
  return {
    confirmed: challenges.filter((challenge) => challenge.verdict === 'confirmed').length,
    refuted: challenges.filter((challenge) => challenge.verdict === 'refuted').length,
    insufficient_evidence: challenges.filter(
      (challenge) => challenge.verdict === 'insufficient_evidence',
    ).length,
    scope_expanded: challenges.filter((challenge) => challenge.scope_status === 'expanded').length,
    independent: challenges.filter((challenge) => challenge.challenge_mode === 'independent').length,
    self: challenges.filter((challenge) => challenge.challenge_mode === 'self').length,
  }
}

export function challengeFindings(options) {
  return withRunLock(options.run, (runDirectory) => {
    const run = loadRun(runDirectory)
    assertMutableRun(run)
    assertSnapshotIntegrity(run)
    const findings = loadValidatedFindings(run)
    const document = readJson(path.resolve(options.input), 'finding challenges')
    const shapeErrors = validateChallengeShape(document)
    if (shapeErrors.length > 0) {
      throw new ReviewRuntimeError('CHALLENGE_SCHEMA_FAILED', 'Finding challenges 不符合 Schema', {
        errors: shapeErrors,
      })
    }

    const findingById = new Map(findings.map((finding) => [finding.id, finding]))
    const challengeById = new Map()
    for (const challenge of document.challenges) {
      if (!findingById.has(challenge.finding_id)) {
        throw new ReviewRuntimeError(
          'CHALLENGE_UNKNOWN_FINDING',
          `Challenge 指向未知 Finding：${challenge.finding_id}`,
        )
      }
      if (challengeById.has(challenge.finding_id)) {
        throw new ReviewRuntimeError(
          'DUPLICATE_CHALLENGE',
          `Finding 存在重复 Challenge：${challenge.finding_id}`,
        )
      }
      challengeById.set(challenge.finding_id, challenge)
    }
    const missingFindingIds = findings
      .map((finding) => finding.id)
      .filter((findingId) => !challengeById.has(findingId))
    if (missingFindingIds.length > 0) {
      throw new ReviewRuntimeError('INCOMPLETE_CHALLENGES', '每个 Candidate Finding 必须恰好有一个 Challenge', {
        missing_finding_ids: missingFindingIds,
      })
    }

    const priorById = new Map(
      (run.manifest.target.prior_findings ?? []).map((prior) => [prior.id, prior]),
    )
    const itemById = new Map(run.manifest.items.map((item) => [item.id, item]))
    const challenges = findings.map((finding) => challengeById.get(finding.id))
    const confirmedFindings = challenges
      .filter((challenge) => challenge.verdict === 'confirmed')
      .map((challenge) => {
        assertBlockingMatchesSeverity(
          challenge.final_severity,
          challenge.blocking,
          `Challenge (${challenge.finding_id})`,
        )
        const finding = findingById.get(challenge.finding_id)
        let consecutiveRounds = 1
        if (finding.prior_finding_id) {
          const prior = priorById.get(finding.prior_finding_id)
          if (prior && isBlockingFinding(prior) && challenge.blocking !== true) {
            throw new ReviewRuntimeError(
              'PRIOR_BLOCKING_OBLIGATION_PRESERVED',
              `Challenge (${challenge.finding_id}) 关联未解决的历史阻断发现 ${prior.id}，必须保留阻断义务 (blocking: true)`,
            )
          }
          const currentItem = itemById.get(finding.item_id)
          const repairAttempted = didRepairTouchPriorFinding(run, finding, prior, currentItem)
          consecutiveRounds = (prior?.consecutive_rounds ?? 1) + (repairAttempted ? 1 : 0)
        }
        return {
          ...finding,
          candidate_severity: finding.severity,
          ...(typeof finding.blocking === 'boolean'
            ? { candidate_blocking: finding.blocking }
            : {}),
          severity: challenge.final_severity,
          blocking: challenge.blocking,
          consecutive_rounds: consecutiveRounds,
          design_reassessment_required: consecutiveRounds >= 3,
          challenge,
        }
      })
    const binding = {
      input_digest: run.manifest.input_digest,
      disposition_digest: dispositionDigest(run.state, run.manifest.items),
      validated_findings_sha256: run.state.validated_findings.sha256,
    }
    const challengeOutput = {
      schema_version: CHALLENGE_SCHEMA_VERSION,
      ...binding,
      challenges,
    }
    const challengesPath = path.join(run.runDirectory, 'finding-challenges.json')
    atomicWriteJson(challengesPath, challengeOutput)
    const challengesSha256 = sha256(readFileSync(challengesPath))
    const confirmedOutput = {
      schema_version: SCHEMA_VERSION,
      ...binding,
      challenges_sha256: challengesSha256,
      findings: confirmedFindings,
    }
    const confirmedFindingsPath = path.join(run.runDirectory, 'confirmed-findings.json')
    atomicWriteJson(confirmedFindingsPath, confirmedOutput)
    const counts = summarizeChallenges(challenges)
    run.state.finding_challenges = {
      path: challengesPath,
      sha256: challengesSha256,
      confirmed_findings_path: confirmedFindingsPath,
      confirmed_findings_sha256: sha256(readFileSync(confirmedFindingsPath)),
      validated_findings_sha256: binding.validated_findings_sha256,
      disposition_digest: binding.disposition_digest,
      count: challenges.length,
      counts,
    }
    run.state.conclusion = null
    delete run.state.result_path
    run.state.status = 'CHALLENGED'
    saveState(run, run.state)
    return {
      status: run.state.status,
      challenges_path: challengesPath,
      confirmed_findings_path: confirmedFindingsPath,
      candidate_finding_count: findings.length,
      confirmed_finding_count: counts.confirmed,
      blocking_finding_count: confirmedFindings.filter(isBlockingFinding).length,
      design_reassessment_count: confirmedFindings.filter(
        (f) => f.design_reassessment_required === true,
      ).length,
      refuted_finding_count: counts.refuted,
      insufficient_evidence_count: counts.insufficient_evidence,
      scope_expansion_count: counts.scope_expanded,
      independent_challenge_count: counts.independent,
      self_challenge_count: counts.self,
      coverage: run.state.coverage,
    }
  })
}

function loadFindingChallenges(run, findings) {
  const record = run.state.finding_challenges
  if (!record) {
    if (findings.length === 0) {
      return {
        challenges: [],
        confirmedFindings: [],
        counts: summarizeChallenges([]),
        challengesPath: null,
        confirmedFindingsPath: null,
      }
    }
    throw new ReviewRuntimeError(
      'CHALLENGES_REQUIRED',
      'Candidate findings 必须先使用 challenge 完成逐项挑战',
    )
  }
  if (record.validated_findings_sha256 !== run.state.validated_findings.sha256) {
    throw new ReviewRuntimeError('CHALLENGE_FINDINGS_MISMATCH', 'Finding challenges 不属于当前 Candidate findings')
  }
  const currentDispositionDigest = dispositionDigest(run.state, run.manifest.items)
  if (record.disposition_digest !== currentDispositionDigest) {
    throw new ReviewRuntimeError('CHALLENGE_DISPOSITION_MISMATCH', 'Finding challenges 不属于当前 disposition 状态')
  }

  const challengeBytes = readFileSync(record.path)
  if (sha256(challengeBytes) !== record.sha256) {
    throw new ReviewRuntimeError('CHALLENGE_INTEGRITY_FAILED', 'Finding challenges 摘要不匹配')
  }
  const challengeDocument = JSON.parse(challengeBytes.toString('utf8'))
  if (
    challengeDocument.input_digest !== run.manifest.input_digest ||
    challengeDocument.disposition_digest !== currentDispositionDigest ||
    challengeDocument.validated_findings_sha256 !== run.state.validated_findings.sha256
  ) {
    throw new ReviewRuntimeError('CHALLENGE_INPUT_MISMATCH', 'Finding challenges 的输入绑定不匹配')
  }

  const confirmedBytes = readFileSync(record.confirmed_findings_path)
  if (sha256(confirmedBytes) !== record.confirmed_findings_sha256) {
    throw new ReviewRuntimeError('CONFIRMED_FINDINGS_INTEGRITY_FAILED', 'Confirmed findings 摘要不匹配')
  }
  const confirmedDocument = JSON.parse(confirmedBytes.toString('utf8'))
  if (
    confirmedDocument.input_digest !== run.manifest.input_digest ||
    confirmedDocument.disposition_digest !== currentDispositionDigest ||
    confirmedDocument.validated_findings_sha256 !== run.state.validated_findings.sha256 ||
    confirmedDocument.challenges_sha256 !== record.sha256
  ) {
    throw new ReviewRuntimeError('CONFIRMED_FINDINGS_INPUT_MISMATCH', 'Confirmed findings 的输入绑定不匹配')
  }
  const confirmedChallengeById = new Map(
    challengeDocument.challenges
      .filter((challenge) => challenge.verdict === 'confirmed')
      .map((challenge) => {
        assertBlockingMatchesSeverity(
          challenge.final_severity,
          challenge.blocking,
          `Challenge (${challenge.finding_id})`,
        )
        return [challenge.finding_id, challenge]
      }),
  )
  const candidateById = new Map(findings.map((finding) => [finding.id, finding]))
  const expectedConfirmedIds = [...confirmedChallengeById.keys()].sort()
  const actualConfirmedIds = confirmedDocument.findings.map((finding) => finding.id).sort()
  const projectionMatches =
    stableJson(expectedConfirmedIds) === stableJson(actualConfirmedIds) &&
    confirmedDocument.findings.every((finding) => {
      const challenge = confirmedChallengeById.get(finding.id)
      const candidate = candidateById.get(finding.id)
      return (
        challenge &&
        candidate &&
        finding.severity === challenge.final_severity &&
        finding.blocking === challenge.blocking &&
        (finding.prior_finding_id ?? null) === (candidate.prior_finding_id ?? null)
      )
    })
  if (!projectionMatches) {
    throw new ReviewRuntimeError('CONFIRMED_FINDINGS_PROJECTION_FAILED', 'Confirmed findings 不是 Challenge 的有效投影')
  }
  const counts = summarizeChallenges(challengeDocument.challenges)
  if (
    challengeDocument.challenges.length !== findings.length ||
    record.count !== findings.length ||
    stableJson(record.counts) !== stableJson(counts)
  ) {
    throw new ReviewRuntimeError('CHALLENGE_PROJECTION_FAILED', 'Finding challenge 计数或覆盖不一致')
  }
  return {
    challenges: challengeDocument.challenges,
    confirmedFindings: confirmedDocument.findings,
    counts,
    challengesPath: record.path,
    confirmedFindingsPath: record.confirmed_findings_path,
  }
}

function writeVerificationToRun(run, inputPath) {
  const document = readJson(path.resolve(inputPath), 'verification evidence')
  const shapeErrors = validateAgainstSchema(
    document,
    VERIFICATION_SCHEMA,
    '$',
    VERIFICATION_SCHEMA,
  )
  if (shapeErrors.length > 0) {
    throw new ReviewRuntimeError('VERIFICATION_SCHEMA_FAILED', 'Verification 证据不符合 Schema', {
      errors: shapeErrors,
    })
  }
  if (document.input_digest !== run.manifest.input_digest) {
    throw new ReviewRuntimeError(
      'VERIFICATION_INPUT_MISMATCH',
      '验证证据的 input_digest 与当前冻结受审版本不一致',
      { expected: run.manifest.input_digest, actual: document.input_digest },
    )
  }
  const checks = document.checks ?? []
  if (document.status === 'passed') {
    const validPassed =
      checks.length > 0 &&
      checks.every((c) => c.status === 'passed' || c.status === 'not_applicable') &&
      checks.some((c) => c.status === 'passed')
    if (!validPassed) {
      throw new ReviewRuntimeError(
        'INVALID_VERIFICATION_STATUS',
        'status=passed 需要至少一项 passed 检查且不能包含 failed 或 pending 检查',
      )
    }
  } else if (document.status === 'not_applicable') {
    if (!document.reason?.trim() || !checks.every((c) => c.status === 'not_applicable')) {
      throw new ReviewRuntimeError(
        'INVALID_VERIFICATION_STATUS',
        'status=not_applicable 需要非空 reason 且不能包含未通过检查',
      )
    }
  } else if (
    document.status === 'failed' &&
    !checks.some((c) => c.status === 'failed') &&
    !document.reason?.trim()
  ) {
    throw new ReviewRuntimeError(
      'INVALID_VERIFICATION_STATUS',
      'status=failed 需要至少一项 failed 检查或非空 reason',
    )
  }
  const verificationPath = path.join(run.runDirectory, 'verification.json')
  atomicWriteJson(verificationPath, { schema_version: VERIFICATION_SCHEMA_VERSION, ...document })
  const ready = document.status === 'passed' || document.status === 'not_applicable'
  run.state.verification = {
    path: verificationPath,
    sha256: sha256(readFileSync(verificationPath)),
    status: document.status,
    ready,
  }
  return run.state.verification
}

function loadVerification(run) {
  const record = run.state.verification
  if (!record) return { status: 'missing', ready: false, path: null }
  const bytes = readFileSync(record.path)
  if (sha256(bytes) !== record.sha256) {
    throw new ReviewRuntimeError('VERIFICATION_INTEGRITY_FAILED', 'Verification 产物摘要不匹配')
  }
  const document = JSON.parse(bytes.toString('utf8'))
  const ready = document.status === 'passed' || document.status === 'not_applicable'
  if (
    document.input_digest !== run.manifest.input_digest ||
    document.status !== record.status ||
    record.ready !== ready
  ) {
    throw new ReviewRuntimeError('VERIFICATION_INPUT_MISMATCH', 'Verification 产物输入绑定不匹配')
  }
  return { status: document.status, ready, path: record.path }
}

export function recordVerification(options) {
  return withRunLock(options.run, (runDirectory) => {
    const run = loadRun(runDirectory)
    assertFinalizeOrVerifyRun(run)
    assertSnapshotIntegrity(run)
    const verification = writeVerificationToRun(run, options.input)
    saveState(run, run.state)
    return {
      status: run.state.status,
      input_digest: run.manifest.input_digest,
      verification_path: verification.path,
      verification_status: verification.status,
      verification_ready: verification.ready,
      awaiting_verification: Boolean(run.state.awaiting_verification),
    }
  })
}

export function finalizeReview(options) {
  return withRunLock(options.run, (runDirectory) => {
    const run = loadRun(runDirectory)
    assertFinalizeOrVerifyRun(run)
    assertSnapshotIntegrity(run)
    const conclusion = options.conclusion
    if (!['APPROVE', 'REQUEST_CHANGES', 'COMMENT'].includes(conclusion)) {
      throw new ReviewRuntimeError('INVALID_CONCLUSION', '--conclusion 必须是 APPROVE、REQUEST_CHANGES 或 COMMENT')
    }
    if (options.verification) {
      writeVerificationToRun(run, options.verification)
    }
    const verification = loadVerification(run)
    const validatedDocument = loadValidatedFindingsDocument(run)
    const candidateFindings = validatedDocument.findings
    const challengeResult = loadFindingChallenges(run, candidateFindings)
    const findings = challengeResult.confirmedFindings
    const blockingFindings = findings.filter((finding) => isBlockingFinding(finding))
    const designReassessmentFindings = findings.filter(
      (finding) => finding.design_reassessment_required === true,
    )
    const candidateById = new Map(candidateFindings.map((finding) => [finding.id, finding]))
    const unresolvedHighRisk = challengeResult.challenges.filter(
      (challenge) =>
        challenge.verdict === 'insufficient_evidence' &&
        HIGH_RISK_SEVERITIES.has(candidateById.get(challenge.finding_id).severity),
    )
    const scopeExpansions = challengeResult.challenges.filter(
      (challenge) => challenge.scope_status === 'expanded',
    )
    let unverifiedPriorBlockingCount = 0
    const chainApprovalBlockers = [...(run.manifest.target.chain_approval_blockers ?? [])]
    if (run.manifest.target.mode === 'since_run') {
      const requiredBlockingIds = (run.manifest.target.prior_findings ?? [])
        .filter((prior) => isBlockingFinding(prior))
        .map((prior) => prior.id)
      const verificationById = new Map(
        (validatedDocument.prior_finding_verifications ?? []).map((v) => [v.prior_finding_id, v]),
      )
      const confirmedBlockingReopenedIds = new Set(
        findings
          .filter((finding) => isBlockingFinding(finding))
          .map((finding) => finding.prior_finding_id)
          .filter(Boolean),
      )
      for (const priorId of requiredBlockingIds) {
        const verificationEntry = verificationById.get(priorId)
        const verified =
          verificationEntry?.status === 'resolved' ||
          (verificationEntry?.status === 'still_open' && confirmedBlockingReopenedIds.has(priorId))
        if (!verified) unverifiedPriorBlockingCount += 1
      }
      if (unverifiedPriorBlockingCount > 0) {
        chainApprovalBlockers.push('unverified_prior_blocking_findings')
      }
    }
    const coverage = coverageFor(run.state, run.manifest.items)
    const effectiveCoverageComplete =
      coverage.complete ||
      (run.manifest.target.mode === 'since_run' &&
        run.manifest.items.length === 0 &&
        run.manifest.target.prior_reviewed_complete === true)
    const reviewComplete =
      effectiveCoverageComplete &&
      unresolvedHighRisk.length === 0 &&
      scopeExpansions.length === 0 &&
      unverifiedPriorBlockingCount === 0
    const chainApprovable =
      run.manifest.target.mode !== 'since_run' || chainApprovalBlockers.length === 0
    const awaitingVerification =
      blockingFindings.length === 0 && reviewComplete && chainApprovable && !verification.ready
    const allowedConclusions = ['COMMENT']
    if (blockingFindings.length > 0) allowedConclusions.unshift('REQUEST_CHANGES')
    if (blockingFindings.length === 0 && reviewComplete && chainApprovable && verification.ready) {
      allowedConclusions.unshift('APPROVE')
    }
    if (!allowedConclusions.includes(conclusion)) {
      throw new ReviewRuntimeError('CONCLUSION_BLOCKED', `结论 ${conclusion} 未通过确定性门禁`, {
        allowed_conclusions: allowedConclusions,
        coverage,
        blocking_finding_count: blockingFindings.length,
        unresolved_high_risk_count: unresolvedHighRisk.length,
        scope_expansion_count: scopeExpansions.length,
        unverified_prior_blocking_count: unverifiedPriorBlockingCount,
        chain_approval_blockers: chainApprovalBlockers,
        verification_status: verification.status,
        verification_ready: verification.ready,
      })
    }
    const nextAwaitingVerification = conclusion === 'COMMENT' && awaitingVerification
    const result = {
      schema_version: SCHEMA_VERSION,
      run_id: run.manifest.run_id,
      input_digest: run.manifest.input_digest,
      status:
        reviewComplete && (blockingFindings.length > 0 || (chainApprovable && verification.ready))
          ? 'COMPLETE'
          : 'PARTIAL',
      conclusion,
      allowed_conclusions: allowedConclusions,
      coverage,
      verification_status: verification.status,
      verification_ready: verification.ready,
      verification_path: verification.path,
      awaiting_verification: nextAwaitingVerification,
      candidate_finding_count: candidateFindings.length,
      finding_count: findings.length,
      blocking_finding_count: blockingFindings.length,
      design_reassessment_count: designReassessmentFindings.length,
      unverified_prior_blocking_count: unverifiedPriorBlockingCount,
      ...(run.manifest.target.mode === 'since_run'
        ? {
            review_round: run.manifest.target.review_round,
            chain_approvable: chainApprovable,
            chain_approval_blockers: chainApprovalBlockers,
          }
        : {}),
      confirmed_finding_count: challengeResult.counts.confirmed,
      refuted_finding_count: challengeResult.counts.refuted,
      insufficient_evidence_count: challengeResult.counts.insufficient_evidence,
      unresolved_high_risk_count: unresolvedHighRisk.length,
      scope_expansion_count: scopeExpansions.length,
      independent_challenge_count: challengeResult.counts.independent,
      self_challenge_count: challengeResult.counts.self,
      challenges_path: challengeResult.challengesPath,
      confirmed_findings_path: challengeResult.confirmedFindingsPath,
    }
    const resultPath = path.join(run.runDirectory, 'result.json')
    atomicWriteJson(resultPath, result)
    run.state.status = result.status
    run.state.conclusion = conclusion
    run.state.awaiting_verification = nextAwaitingVerification
    run.state.result_path = resultPath
    saveState(run, run.state)
    return { ...result, result_path: resultPath }
  })
}

export function reviewStatus(options) {
  return withRunLock(options.run, (runDirectory) => {
    const run = loadRun(runDirectory)
    const drift = inputDrift(run.manifest)
    if (
      drift &&
      run.manifest.schema_version === SCHEMA_VERSION &&
      !['COMPLETE', 'PARTIAL', 'INVALIDATED'].includes(run.state.status)
    ) {
      run.state.status = 'INVALIDATED'
      run.state.invalidation_reason = drift
      saveState(run, run.state)
    }
    return {
      status: run.state.status,
      run_id: run.manifest.run_id,
      target: run.manifest.target,
      coverage: coverageFor(run.state, run.manifest.items),
      validated_findings: run.state.validated_findings,
      finding_challenges: run.state.finding_challenges,
      verification: run.state.verification ?? null,
      awaiting_verification: Boolean(run.state.awaiting_verification),
      conclusion: run.state.conclusion,
      invalidation_reason: run.state.invalidation_reason ?? null,
      fresh: drift === null && run.state.status !== 'INVALIDATED',
      current_input_drift: drift,
    }
  })
}

function parseOptions(tokens) {
  const options = { files: [] }
  for (let index = 0; index < tokens.length; index += 1) {
    const flag = tokens[index]
    if (!flag.startsWith('--')) {
      throw new ReviewRuntimeError('INVALID_ARGUMENT', `无法识别参数：${flag}`)
    }
    const value = tokens[++index]
    if (value === undefined || value.startsWith('--')) {
      throw new ReviewRuntimeError('MISSING_ARGUMENT_VALUE', `${flag} 缺少值`)
    }
    const key = flag.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())
    if (key === 'file') options.files.push(value)
    else options[key] = value
  }
  return options
}

function help() {
  return `Usage:
  review.mjs prepare [--repo PATH] [--run-root PATH]
  review.mjs prepare [--repo PATH] --since-run PATH [--run-root PATH]
  review.mjs prepare [--repo PATH] --base REF [--head REF]
  review.mjs prepare [--repo PATH] --file PATH [--file PATH ...]
  review.mjs mark --run PATH (--item ID | --path PATH [--source SOURCE]) --status reviewed|skipped|failed [--reason TEXT]
  review.mjs validate --run PATH --input PATH
  review.mjs challenge --run PATH --input PATH
  review.mjs verify --run PATH --input PATH
  review.mjs finalize --run PATH [--verification PATH] --conclusion APPROVE|REQUEST_CHANGES|COMMENT
  review.mjs status --run PATH`
}

function requireOption(options, key, command) {
  if (!options[key]) {
    throw new ReviewRuntimeError('MISSING_ARGUMENT', `${command} 需要 --${key}`)
  }
}

async function main(argv) {
  const [command, ...tokens] = argv
  if (!command || command === '--help' || command === 'help') {
    process.stdout.write(`${help()}\n`)
    return
  }
  const options = parseOptions(tokens)
  let result
  if (command === 'prepare') {
    result = prepareReview(options)
  } else if (command === 'mark') {
    requireOption(options, 'run', command)
    requireOption(options, 'status', command)
    result = markReviewItem(options)
  } else if (command === 'validate') {
    requireOption(options, 'run', command)
    requireOption(options, 'input', command)
    result = validateFindings(options)
  } else if (command === 'challenge') {
    requireOption(options, 'run', command)
    requireOption(options, 'input', command)
    result = challengeFindings(options)
  } else if (command === 'verify') {
    requireOption(options, 'run', command)
    requireOption(options, 'input', command)
    result = recordVerification(options)
  } else if (command === 'finalize') {
    requireOption(options, 'run', command)
    requireOption(options, 'conclusion', command)
    result = finalizeReview(options)
  } else if (command === 'status') {
    requireOption(options, 'run', command)
    result = reviewStatus(options)
  } else {
    throw new ReviewRuntimeError('UNKNOWN_COMMAND', `未知命令：${command}`)
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
}

const isEntrypoint = process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
if (isEntrypoint) {
  main(process.argv.slice(2)).catch((error) => {
    const output = {
      status: 'ERROR',
      code: error.code ?? 'UNEXPECTED_ERROR',
      message: error.message,
      details: error.details,
    }
    process.stderr.write(`${JSON.stringify(output, null, 2)}\n`)
    process.exitCode = 1
  })
}
