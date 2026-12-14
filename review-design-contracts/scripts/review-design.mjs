#!/usr/bin/env node

import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url))
const skillDirectory = path.dirname(scriptDirectory)
const configPath = path.join(skillDirectory, 'review.config.json')
const referencesDirectory = path.join(skillDirectory, 'references')
const humanRejectionReasonsPath = path.join(
  referencesDirectory,
  'human-rejection-reasons.json',
)

const statusText = Object.freeze({
  CREATED: '评审已创建',
  PACKED: '自洽检查任务已准备',
  SELF_CHECKED: '自洽检查已完成',
  ARCHITECTURE_SHARDED: '架构分片检查已完成',
  ARCHITECTURE_CHECKED: '架构检查已完成',
  CHALLENGED: '对抗验证已完成',
  DETERMINISTICALLY_GATED: '证据门禁已完成',
  AWAITING_AUTHOR_RESPONSE: '等待作者一次性答辩',
  VERIFYING_AUTHOR_RESPONSE: '正在复查作者反证',
  AWAITING_HUMAN: '等待人工判断',
  QUEUED: '已进入修复队列',
  CLOSED: '评审已结束',
  FAILED: '评审失败',
  INVALIDATED: '评审已失效',
  VALID: '修复队列校验通过',
  FIX_VERIFICATION_PACKED: '修复复核任务已准备',
  FIXES_VERIFIED: '修复复核通过',
  FIXES_INCOMPLETE: '修复尚未完成',
  FULL_REVIEW_REQUIRED: '需要全量重新审核',
})

const reasonText = Object.freeze({
  NO_ADMISSIBLE_FINDINGS: '没有发现需要人工判断的问题',
  ALL_FINDINGS_REFUTED_BY_AUTHOR: '作者反证复查后没有剩余争议项',
  INSUFFICIENT_INPUT: '评审材料不足',
  EVIDENCE_EXPANDED: '已自动扩展候选的冻结证据范围',
  MODEL_OUTPUT_INVALID: '模型输出不符合约定格式',
  INFRASTRUCTURE_FAILURE: '评审任务执行失败',
  ACCEPTED_FINDINGS_CLOSED: '已接受问题的违反路径均已关闭',
  ACCEPTED_FINDING_REMAINS: '仍有已接受问题未修复',
  REPAIR_INTERACTION_CONFLICT: '修复引入了关联契约冲突',
  FIX_SCOPE_EXCEEDED: '修复影响超出局部复核范围',
})

function fail(message) {
  process.stderr.write(`${message}\n`)
  process.exitCode = 1
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function canonicalize(value) {
  if (typeof value === 'string') {
    return value.normalize('NFC').replaceAll('\r\n', '\n').trim()
  }
  if (Array.isArray(value)) {
    return value.map(canonicalize)
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalize(value[key])]),
    )
  }
  return value
}

function findingIdentity(candidate) {
  const quoteHash = sha256(canonicalize(candidate.contract.quote))
  const fingerprint = canonicalize({
    contract: {
      source: candidate.contract.source,
      heading: candidate.contract.heading,
      quote_hash: quoteHash,
    },
    trigger: candidate.trigger,
    violation: candidate.violation,
  })
  return {
    findingId: sha256(JSON.stringify(fingerprint)),
    fingerprint,
    quoteHash,
  }
}

function resolveJsonPointer(document, pointer) {
  if (pointer === '' || pointer === '#') {
    return document
  }
  const pathParts = pointer
    .replace(/^#\//, '')
    .split('/')
    .map((part) => part.replaceAll('~1', '/').replaceAll('~0', '~'))
  let value = document
  for (const part of pathParts) {
    value = value?.[part]
  }
  if (value === undefined) {
    throw new Error(`无法解析 Schema 引用：${pointer}`)
  }
  return value
}

function bundleSchema(schemaFileName) {
  const cache = new Map()

  function loadSchema(filePath) {
    if (!cache.has(filePath)) {
      cache.set(filePath, JSON.parse(readFileSync(filePath, 'utf8')))
    }
    return cache.get(filePath)
  }

  function expand(node, currentFile, currentRoot) {
    if (Array.isArray(node)) {
      return node.map((item) => expand(item, currentFile, currentRoot))
    }
    if (!node || typeof node !== 'object') {
      return node
    }
    if (typeof node.$ref === 'string') {
      const [filePart, fragment = ''] = node.$ref.split('#', 2)
      const targetFile = filePart
        ? path.resolve(path.dirname(currentFile), filePart)
        : currentFile
      const targetRoot = filePart ? loadSchema(targetFile) : currentRoot
      const targetNode = resolveJsonPointer(
        targetRoot,
        fragment ? `#${fragment}` : '#',
      )
      return expand(targetNode, targetFile, targetRoot)
    }
    return Object.fromEntries(
      Object.entries(node).map(([key, value]) => [
        key,
        expand(value, currentFile, currentRoot),
      ]),
    )
  }

  const schemaPath = path.join(referencesDirectory, schemaFileName)
  const root = loadSchema(schemaPath)
  return expand(root, schemaPath, root)
}

function validateAgainstSchema(value, schema, location = '$') {
  if (schema.oneOf) {
    const branchErrors = schema.oneOf.map((branch) =>
      validateAgainstSchema(value, branch, location),
    )
    if (branchErrors.filter((errors) => errors.length === 0).length !== 1) {
      return [`${location} 不满足且仅满足一个 oneOf 分支`]
    }
    return []
  }

  const errors = []
  if (schema.const !== undefined && value !== schema.const) {
    errors.push(`${location} 必须等于 ${JSON.stringify(schema.const)}`)
    return errors
  }
  if (
    schema.enum &&
    !schema.enum.some((item) => JSON.stringify(item) === JSON.stringify(value))
  ) {
    errors.push(`${location} 不在允许枚举中`)
    return errors
  }

  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return [`${location} 必须是对象`]
    }
    for (const requiredProperty of schema.required ?? []) {
      if (!Object.hasOwn(value, requiredProperty)) {
        errors.push(`${location}.${requiredProperty} 是必填字段`)
      }
    }
    const allowedProperties = schema.properties ?? {}
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(allowedProperties, key)) {
          errors.push(`${location}.${key} 是未声明字段`)
        }
      }
    }
    for (const [key, propertySchema] of Object.entries(allowedProperties)) {
      if (Object.hasOwn(value, key)) {
        errors.push(
          ...validateAgainstSchema(
            value[key],
            propertySchema,
            `${location}.${key}`,
          ),
        )
      }
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value)) {
      return [`${location} 必须是数组`]
    }
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`${location} 至少需要 ${schema.minItems} 项`)
    }
    if (schema.items) {
      value.forEach((item, index) => {
        errors.push(
          ...validateAgainstSchema(item, schema.items, `${location}[${index}]`),
        )
      })
    }
  } else if (schema.type === 'string') {
    if (typeof value !== 'string') {
      return [`${location} 必须是字符串`]
    }
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${location} 长度不足`)
    }
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) {
      errors.push(`${location} 格式不匹配`)
    }
  } else if (schema.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return [`${location} 必须是有限数字`]
    }
  }
  return errors
}

function assertSchema(value, schemaFileName, label) {
  const errors = validateAgainstSchema(value, bundleSchema(schemaFileName))
  if (errors.length > 0) {
    throw new Error(`${label} 不满足 Schema：${errors.join('；')}`)
  }
}

function loadHumanRejectionReasons() {
  const reasons = JSON.parse(readFileSync(humanRejectionReasonsPath, 'utf8'))
  if (!Array.isArray(reasons) || reasons.length === 0) {
    throw new Error('human-rejection-reasons.json 必须是非空数组')
  }
  const expectedKeys = [
    'code',
    'default_reason',
    'description',
    'label',
    'number',
  ]
  for (const [index, reason] of reasons.entries()) {
    if (
      !reason ||
      typeof reason !== 'object' ||
      Array.isArray(reason) ||
      JSON.stringify(Object.keys(reason).sort()) !== JSON.stringify(expectedKeys)
    ) {
      throw new Error(`human-rejection-reasons.json 第 ${index + 1} 项结构无效`)
    }
    if (
      reason.number !== index + 1 ||
      !['code', 'label', 'description', 'default_reason'].every(
        (key) => typeof reason[key] === 'string' && reason[key].trim().length > 0,
      )
    ) {
      throw new Error(`human-rejection-reasons.json 第 ${index + 1} 项内容无效`)
    }
  }
  const rejectionSchema = JSON.parse(
    readFileSync(
      path.join(referencesDirectory, 'rejection-record.schema.json'),
      'utf8',
    ),
  )
  const humanBranch = rejectionSchema.oneOf?.find(
    (branch) => branch.properties?.decision_source?.const === 'human',
  )
  const schemaCodes = humanBranch?.properties?.reason_code?.enum
  const reasonCodes = reasons.map((reason) => reason.code)
  if (
    !Array.isArray(schemaCodes) ||
    new Set(reasonCodes).size !== reasonCodes.length ||
    JSON.stringify([...reasonCodes].sort()) !== JSON.stringify([...schemaCodes].sort())
  ) {
    throw new Error(
      'human-rejection-reasons.json 与人工 rejection reason enum 不一致',
    )
  }
  return Object.freeze(reasons.map((reason) => Object.freeze(reason)))
}

const humanRejectionReasons = loadHumanRejectionReasons()

function canonicalPath(repositoryRoot, requestedPath) {
  const absolutePath = path.resolve(repositoryRoot, requestedPath)
  if (!existsSync(absolutePath)) {
    throw new Error(`文件不存在：${requestedPath}`)
  }
  const realPath = realpathSync(absolutePath)
  const relativePath = path.relative(repositoryRoot, realPath)
  if (
    relativePath === '' ||
    relativePath.startsWith(`..${path.sep}`) ||
    relativePath === '..' ||
    path.isAbsolute(relativePath)
  ) {
    throw new Error(`路径必须位于仓库内：${requestedPath}`)
  }
  if (!statSync(realPath).isFile()) {
    throw new Error(`路径不是文件：${requestedPath}`)
  }
  return {
    absolutePath: realPath,
    relativePath: relativePath.split(path.sep).join('/'),
  }
}

function canonicalDirectory(repositoryRoot, requestedPath) {
  const absolutePath = path.resolve(repositoryRoot, requestedPath)
  if (!existsSync(absolutePath)) {
    throw new Error(`目录不存在：${requestedPath}`)
  }
  const realPath = realpathSync(absolutePath)
  const relativePath = path.relative(repositoryRoot, realPath)
  if (
    relativePath.startsWith(`..${path.sep}`) ||
    relativePath === '..' ||
    path.isAbsolute(relativePath)
  ) {
    throw new Error(`目录必须位于仓库内：${requestedPath}`)
  }
  if (!statSync(realPath).isDirectory()) {
    throw new Error(`路径不是目录：${requestedPath}`)
  }
  return realPath
}

function findRepositoryRoot(startDirectory) {
  let current = realpathSync(startDirectory)
  while (true) {
    if (existsSync(path.join(current, '.git'))) {
      return current
    }
    const parent = path.dirname(current)
    if (parent === current) {
      throw new Error('当前目录不在 Git 仓库中')
    }
    current = parent
  }
}

function parseMarkdownSections(content) {
  const matches = [...content.matchAll(/^(#{1,6})[ \t]+(.+?)\s*$/gm)]
  return matches.map((match, index) => {
    const start = match.index
    const end = matches[index + 1]?.index ?? content.length
    const text = content.slice(start, end).trimEnd()
    return {
      heading: match[2].trim(),
      level: match[1].length,
      sha256: sha256(text),
      content: text,
    }
  })
}

function markdownPreamble(content) {
  const firstHeading = /^(#{1,6})[ \t]+(.+?)\s*$/m.exec(content)
  return firstHeading ? content.slice(0, firstHeading.index) : content
}

function parseAuthorityStatus(content, requestedPath) {
  const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!frontmatter) {
    return null
  }
  const statusLine = frontmatter[1]
    .split(/\r?\n/)
    .map((line) => line.match(/^authority_status:\s*(\S+)\s*$/))
    .find(Boolean)
  if (!statusLine) {
    return null
  }
  const status = statusLine[1]
  if (!['observed', 'confirmed'].includes(status)) {
    throw new Error(
      `${requestedPath} 的 authority_status 必须是 observed 或 confirmed`,
    )
  }
  return status
}

function loadDocument(repositoryRoot, requestedPath, role) {
  const resolved = canonicalPath(repositoryRoot, requestedPath)
  const content = readFileSync(resolved.absolutePath, 'utf8')
  return {
    role,
    path: resolved.relativePath,
    sha256: sha256(content),
    content,
    sections: parseMarkdownSections(content),
    authority_status: parseAuthorityStatus(content, resolved.relativePath),
  }
}

function projectTaskDocument(document) {
  return {
    role: document.role,
    path: document.path,
    sha256: document.sha256,
    content: document.content,
    authority_status: document.authority_status,
  }
}

function serializedInputBytes(input) {
  return Buffer.byteLength(`${JSON.stringify(input, null, 2)}\n`)
}

function architectureInput(target, supportDocuments, contractLedger) {
  return {
    stage: 'architecture_shard',
    target: projectTaskDocument(target),
    support_documents: supportDocuments,
    contract_ledger: contractLedger,
  }
}

function projectDocumentSections(
  document,
  sectionUnits,
  index,
  contextSections = [],
) {
  const sections = [
    ...contextSections,
    ...sectionUnits.flatMap((unit) => unit),
  ]
  const preamble = index === 0 ? markdownPreamble(document.content).trimEnd() : ''
  const content = [preamble, ...sections.map((section) => section.content)]
    .filter(Boolean)
    .join('\n\n')
  return {
    ...projectTaskDocument(document),
    sha256: sha256(content),
    content,
    source_sha256: document.sha256,
    projection: {
      kind: 'section_group',
      index,
      headings: sections.map((section) => section.heading),
    },
  }
}

function architectureSectionUnits(sections) {
  if (sections.length === 0) {
    return { contextSections: [], units: [] }
  }
  const parentIndexes = []
  const ancestors = []
  for (const [index, section] of sections.entries()) {
    while (
      ancestors.length > 0 &&
      sections[ancestors.at(-1)].level >= section.level
    ) {
      ancestors.pop()
    }
    parentIndexes[index] = ancestors.at(-1) ?? null
    ancestors.push(index)
  }
  const rootIndexes = parentIndexes.flatMap((parentIndex, index) =>
    parentIndex === null ? [index] : [],
  )
  let contextSections = []
  let unitRootIndexes = rootIndexes
  if (rootIndexes.length === 1 && rootIndexes[0] === 0) {
    const childIndexes = parentIndexes.flatMap((parentIndex, index) =>
      parentIndex === 0 ? [index] : [],
    )
    if (childIndexes.length > 0) {
      contextSections = [sections[0]]
      unitRootIndexes = childIndexes
    }
  }
  const units = unitRootIndexes.map((rootIndex, index) => {
    const end = unitRootIndexes[index + 1] ?? sections.length
    return sections.slice(rootIndex, end)
  })
  return { contextSections, units }
}

function splitArchitectureSupportDocument(
  target,
  document,
  contractLedger,
  maxInputBytes,
) {
  const projected = projectTaskDocument(document)
  if (
    serializedInputBytes(architectureInput(target, [projected], contractLedger)) <=
    maxInputBytes
  ) {
    return [projected]
  }
  if (document.sections.length === 0) {
    return [projected]
  }
  const { contextSections, units } = architectureSectionUnits(document.sections)
  const projections = []
  let currentUnits = []
  for (const unit of units) {
    const candidateUnits = [...currentUnits, unit]
    const candidate = projectDocumentSections(
      document,
      candidateUnits,
      projections.length,
      contextSections,
    )
    if (
      currentUnits.length > 0 &&
      serializedInputBytes(
        architectureInput(target, [candidate], contractLedger),
      ) > maxInputBytes
    ) {
      projections.push(
        projectDocumentSections(
          document,
          currentUnits,
          projections.length,
          contextSections,
        ),
      )
      currentUnits = [unit]
    } else {
      currentUnits = candidateUnits
    }
  }
  if (currentUnits.length > 0) {
    projections.push(
      projectDocumentSections(
        document,
        currentUnits,
        projections.length,
        contextSections,
      ),
    )
  }
  return projections
}

function createArchitectureShardPlan({
  target,
  supportDocuments,
  contractLedger,
  maxInputBytes,
}) {
  const baseInput = architectureInput(target, [], contractLedger)
  if (serializedInputBytes(baseInput) > maxInputBytes) {
    throw new ReviewFailure(
      'architecture',
      'INSUFFICIENT_INPUT',
      '完整目标与 Contract Ledger 已超过架构分片输入上限',
    )
  }
  const fullInput = {
    stage: 'architecture',
    target: projectTaskDocument(target),
    authorities: supportDocuments
      .filter((document) => document.role === 'authority')
      .map(projectTaskDocument),
    repository_contexts: supportDocuments
      .filter((document) => document.role === 'context')
      .map(projectTaskDocument),
    contract_ledger: contractLedger,
  }
  if (
    supportDocuments.length === 0 ||
    serializedInputBytes(fullInput) <= maxInputBytes
  ) {
    return { mode: 'single', input: fullInput }
  }
  const projections = supportDocuments.flatMap((document) =>
    splitArchitectureSupportDocument(
      target,
      document,
      contractLedger,
      maxInputBytes,
    ),
  )
  const oversizedProjection = projections.find(
    (projection) =>
      serializedInputBytes(
        architectureInput(target, [projection], contractLedger),
      ) > maxInputBytes,
  )
  if (oversizedProjection) {
    throw new ReviewFailure(
      'architecture',
      'INSUFFICIENT_INPUT',
      `支持文档 ${oversizedProjection.path} 包含无法在章节边界内安全切分的超限内容`,
    )
  }
  const groups = []
  let currentGroup = []
  for (const projection of projections) {
    const candidateGroup = [...currentGroup, projection]
    if (
      currentGroup.length > 0 &&
      serializedInputBytes(
        architectureInput(target, candidateGroup, contractLedger),
      ) > maxInputBytes
    ) {
      groups.push(currentGroup)
      currentGroup = [projection]
    } else {
      currentGroup = candidateGroup
    }
  }
  if (currentGroup.length > 0) {
    groups.push(currentGroup)
  }
  return {
    mode: 'sharded',
    shards: groups.map((group, index) => ({
      logical_id: `architecture-shard-${index + 1}`,
      input: architectureInput(target, group, contractLedger),
    })),
  }
}

function dedupeCanonical(items) {
  const fingerprints = new Set()
  return items.filter((item) => {
    const fingerprint = JSON.stringify(canonicalize(item))
    if (fingerprints.has(fingerprint)) {
      return false
    }
    fingerprints.add(fingerprint)
    return true
  })
}

function atomicWriteJson(filePath, value) {
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`
  writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`)
  renameSync(temporaryPath, filePath)
}

function writeJson(filePath, value) {
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`)
}

function transition(runDirectory, state, status, extra = {}) {
  const nextState = {
    ...state,
    ...extra,
    status,
    updated_at: new Date().toISOString(),
    history: [
      ...state.history,
      {
        status,
        at: new Date().toISOString(),
      },
    ],
  }
  atomicWriteJson(path.join(runDirectory, 'state.json'), nextState)
  return nextState
}

function updateState(runDirectory, state, extra = {}) {
  const nextState = {
    ...state,
    ...extra,
    updated_at: new Date().toISOString(),
  }
  atomicWriteJson(path.join(runDirectory, 'state.json'), nextState)
  return nextState
}

function readJsonOr(filePath, fallback) {
  return existsSync(filePath)
    ? JSON.parse(readFileSync(filePath, 'utf8'))
    : fallback
}

function updateTaskMetric(runDirectory, taskId, patch) {
  const metricsPath = path.join(runDirectory, 'metrics.json')
  const metrics = readJsonOr(metricsPath, {
    version: 1,
    tasks: {},
  })
  metrics.tasks[taskId] = {
    ...metrics.tasks[taskId],
    ...patch,
  }
  atomicWriteJson(metricsPath, metrics)
}

function updateReviewMetric(runDirectory, patch) {
  const metricsPath = path.join(runDirectory, 'metrics.json')
  const metrics = readJsonOr(metricsPath, {
    version: 1,
    tasks: {},
  })
  metrics.review = {
    ...(metrics.review ?? {}),
    ...patch,
  }
  atomicWriteJson(metricsPath, metrics)
}

function recordRunTiming(runDirectory, state, maxParallelSubagents) {
  const metricsPath = path.join(runDirectory, 'metrics.json')
  const metrics = readJsonOr(metricsPath, {
    version: 1,
    tasks: {},
  })
  const start = Date.parse(state.created_at)
  const end = Date.parse(state.updated_at)
  const intervals = Object.values(metrics.tasks)
    .filter((task) => task.response_written_at)
    .map((task) => [
      Date.parse(task.created_at),
      Date.parse(task.response_written_at),
    ])
    .filter(
      ([left, right]) =>
        Number.isFinite(left) && Number.isFinite(right) && right >= left,
    )
    .sort((left, right) => left[0] - right[0])
  let agentCoverageMs = 0
  let current = null
  for (const interval of intervals) {
    if (!current) {
      current = [...interval]
    } else if (interval[0] <= current[1]) {
      current[1] = Math.max(current[1], interval[1])
    } else {
      agentCoverageMs += current[1] - current[0]
      current = [...interval]
    }
  }
  if (current) {
    agentCoverageMs += current[1] - current[0]
  }
  const wallClockMs = Math.max(0, end - start)
  const totalAgentMs = intervals.reduce(
    (total, interval) => total + interval[1] - interval[0],
    0,
  )
  const slotCapacityMs = wallClockMs * maxParallelSubagents
  metrics.review = {
    ...(metrics.review ?? {}),
    wall_clock_ms: wallClockMs,
    agent_coverage_ms: agentCoverageMs,
    host_gap_ms: Math.max(0, wallClockMs - agentCoverageMs),
    host_gap_ratio:
      wallClockMs === 0 ? 0 : (wallClockMs - agentCoverageMs) / wallClockMs,
    total_agent_ms: totalAgentMs,
    slot_capacity_ms: slotCapacityMs,
    slot_idle_ms: Math.max(0, slotCapacityMs - totalAgentMs),
    slot_utilization:
      slotCapacityMs === 0 ? 0 : totalAgentMs / slotCapacityMs,
    protocol_bytes: Object.values(metrics.tasks).reduce(
      (total, task) =>
        total + (task.instructions_bytes ?? 0) + (task.output_schema_bytes ?? 0),
      0,
    ),
    evidence_input_bytes: Object.values(metrics.tasks).reduce(
      (total, task) => total + (task.input_bytes ?? 0),
      0,
    ),
    queue_wait_ms: Object.values(metrics.tasks).reduce(
      (total, task) => total + (task.queue_wait_ms ?? 0),
      0,
    ),
  }
  atomicWriteJson(metricsPath, metrics)
}

function addHumanReadableResult(result) {
  const state = result.run_dir
    ? readJsonOr(path.join(result.run_dir, 'state.json'), {})
    : {}
  const localizedStatus = statusText[result.status] ?? result.status
  const reasonCode =
    result.completion_reason ??
    result.failure_reason_code ??
    result.retry_reason ??
    state.completion_reason ??
    state.failure_reason_code
  const localizedReason = reasonText[reasonCode]
  const baseSummary = localizedReason
    ? `${localizedStatus}：${localizedReason}`
    : localizedStatus
  const coverageParts = []
  const targetPath = state.coverage?.target ?? state.target_path
  if (targetPath) {
    coverageParts.push(`评审目标：${targetPath}`)
  }
  if (state.coverage?.explicit_authorities?.length) {
    coverageParts.push(
      `显式 authority：${state.coverage.explicit_authorities.join('、')}`,
    )
  }
  if (state.coverage?.discovered_authorities?.length) {
    coverageParts.push(
      `自动发现 authority：${state.coverage.discovered_authorities.join('、')}`,
    )
  }
  if (state.coverage?.observed_contexts?.length) {
    coverageParts.push(
      state.coverage.confirmed_authorities?.length
        ? `架构覆盖包含观察性仓库上下文：${state.coverage.observed_contexts.join('、')}`
        : `架构覆盖依据为目标设计与观察性仓库上下文：${state.coverage.observed_contexts.join('、')}`,
    )
  } else if (state.coverage?.missing_default_documents?.length) {
    coverageParts.push(
      `缺少默认仓库文档：${state.coverage.missing_default_documents.join('、')}`,
    )
  }
  if (state.incomplete_challenge_count > 0) {
    coverageParts.push(
      `${state.incomplete_challenge_count} 条候选在 Runner 自动补入完整冻结证据后仍证据不足，已单独淘汰，未中断其他候选`,
    )
  }
  if (state.author_response_summary) {
    coverageParts.push(
      `作者已确认 ${state.author_response_summary.acknowledged} 条；反证后归档 ${state.author_response_summary.refuted} 条；仍需人工判断 ${state.author_response_summary.remaining} 条`,
    )
  }
  const coverageSummary = coverageParts.join('；') || null

  return {
    ...result,
    human: {
      status: localizedStatus,
      ...(localizedReason ? { reason: localizedReason } : {}),
      summary: [baseSummary, coverageSummary].filter(Boolean).join('；'),
    },
  }
}

function parsePrepareArguments(argumentsList) {
  if (argumentsList.length === 0) {
    throw new Error(
      '用法：review-design.mjs prepare <design.md> [--authority <file>] [--discovered-authority <file>] [--retry-of <run-directory>]',
    )
  }
  const target = argumentsList[0]
  const authorities = []
  const discoveredAuthorities = []
  let retryOf
  for (let index = 1; index < argumentsList.length; index += 1) {
    const option = argumentsList[index]
    if (option === '--authority') {
      const value = argumentsList[index + 1]
      if (!value) {
        throw new Error('--authority 需要文件路径')
      }
      authorities.push(value)
      index += 1
    } else if (option === '--discovered-authority') {
      const value = argumentsList[index + 1]
      if (!value) {
        throw new Error('--discovered-authority 需要文件路径')
      }
      discoveredAuthorities.push(value)
      index += 1
    } else if (option === '--retry-of') {
      const value = argumentsList[index + 1]
      if (!value) {
        throw new Error('--retry-of 需要旧运行目录')
      }
      retryOf = value
      index += 1
    } else {
      throw new Error(`未知参数：${option}`)
    }
  }
  return { target, authorities, discoveredAuthorities, retryOf }
}

function parseFileOption(argumentsList, optionName, usage) {
  if (argumentsList.length !== 3 || argumentsList[1] !== optionName) {
    throw new Error(usage)
  }
  return {
    subject: argumentsList[0],
    file: argumentsList[2],
  }
}

class ReviewFailure extends Error {
  constructor(stage, reasonCode, message) {
    super(message)
    this.stage = stage
    this.reasonCode = reasonCode
  }
}

function validateConfig(config) {
  const requiredLayers = [
    'self_consistency',
    'architecture',
    'adversarial',
  ]
  const requiredTimeouts = [
    'self_consistency',
    'architecture',
    'architecture_merge',
    'adversarial',
    'fix_verification',
    'command',
    'response_grace',
  ]
  if (
    !Number.isInteger(config.architecture_max_input_bytes) ||
    config.architecture_max_input_bytes <= 0 ||
    !Number.isInteger(config.max_parallel_subagents) ||
    config.max_parallel_subagents <= 0 ||
    !Array.isArray(config.authority_files) ||
    !Array.isArray(config.command_allowlist) ||
    !Number.isInteger(config.human_batch_size) ||
    config.human_batch_size <= 0
  ) {
    throw new Error('review.config.json 结构无效')
  }
  for (const timeout of requiredTimeouts) {
    if (
      !Number.isInteger(config.timeouts_ms?.[timeout]) ||
      config.timeouts_ms[timeout] <= 0
    ) {
      throw new Error(`review.config.json 的 ${timeout} 超时配置无效`)
    }
  }
  for (const layer of requiredLayers) {
    const codex = config.models?.[layer]?.codex
    const antigravity = config.models?.[layer]?.antigravity
    if (
      typeof codex?.model !== 'string' ||
      codex.model.length === 0 ||
      !['low', 'medium', 'high', 'xhigh', 'max'].includes(codex.reasoning_effort) ||
      Object.keys(antigravity ?? {}).join() !== 'model' ||
      !['pro', 'flash', 'flash_lite', 'inherit'].includes(antigravity.model)
    ) {
      throw new Error(`review.config.json 的 ${layer} 模型配置无效`)
    }
  }
}

function rolePrompt(roleFileName, retryMessage) {
  const protocol = readFileSync(
    path.join(referencesDirectory, 'review-protocol.md'),
    'utf8',
  )
  const trustBoundaryStart = protocol.indexOf('## 子代理信任边界')
  const trustBoundaryEnd = protocol.indexOf('\n## ', trustBoundaryStart + 3)
  if (trustBoundaryStart < 0) {
    throw new Error('review-protocol.md 缺少子代理信任边界')
  }
  const trustBoundary = protocol
    .slice(
      trustBoundaryStart,
      trustBoundaryEnd < 0 ? protocol.length : trustBoundaryEnd,
    )
    .trim()
  const role = readFileSync(
    path.join(referencesDirectory, roleFileName),
    'utf8',
  )
  return [retryMessage ?? '', trustBoundary, role].filter(Boolean).join('\n\n')
}

function createNativeTask({
  runDirectory,
  stage,
  attempt,
  modelConfig,
  roleFileName,
  schemaFileName,
  input,
  logicalId = stage,
  retryMessage = null,
  timeoutMs,
  responseGraceMs,
  queueReadyAt = null,
  resultSchema = null,
  instructionsText = null,
}) {
  const createdAt = new Date()
  const taskId = `${logicalId}-attempt-${attempt}`
  const taskPath = path.join(runDirectory, 'tasks', taskId)
  mkdirSync(taskPath, { recursive: true })
  const runSuffix = path.basename(runDirectory).split('-').at(-1)
  const stageName = {
    self_consistency: 'l1',
    architecture: 'l2',
    architecture_shard: 'l2s',
    architecture_merge: 'l2m',
    adversarial: 'l3',
    author_rebuttal: 'author',
    fix_verification: 'fix',
    architecture_fix_verification: 'afix',
    expanded_fix_verification: 'efix',
  }[stage]
  const agentTaskName = [
    'review',
    runSuffix,
    stageName,
    sha256(logicalId).slice(0, 10),
    `a${attempt}`,
  ].join('_')
  const inputText = `${JSON.stringify(input, null, 2)}\n`
  const inputSha256 = sha256(inputText)
  const responsePath = path.join(taskPath, 'response.json')
  const spawnMessage = [
    '这是封闭任务，不要调用任何 Skill、Git、Web、MCP 或 Subagent。允许使用 Shell，但仅限当前 task_path 内任务文件的本地读取、response_path 写入和本地 JSON/Schema 校验；不要运行项目命令或访问父级、兄弟目录。',
    `读取 ${path.join(taskPath, 'task.json')} 与同目录 instructions.md，执行其中指定的单一设计评审任务。`,
    `只把最终 JSON 响应写入 ${responsePath}。`,
    `完成后仅报告任务 ${taskId} 已写入响应。`,
  ].join(' ')
  const task = {
    task_id: taskId,
    agent_task_name: agentTaskName,
    logical_id: logicalId,
    stage,
    attempt,
    dispatch: {
      codex: {
        model: modelConfig.codex.model,
        reasoning_effort: modelConfig.codex.reasoning_effort,
        fork_turns: 'none',
      },
      antigravity: {
        type_name: 'self',
        model: modelConfig.antigravity.model,
      },
    },
    task_path: taskPath,
    response_path: responsePath,
    input_sha256: inputSha256,
    timeout_ms: timeoutMs,
    response_grace_ms: responseGraceMs,
    spawn_message: spawnMessage,
  }
  const outputSchema = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    additionalProperties: false,
    required: ['task_id', 'attempt', 'input_sha256', 'result'],
    properties: {
      task_id: {
        const: taskId,
      },
      attempt: {
        const: attempt,
      },
      input_sha256: {
        const: inputSha256,
      },
      result: resultSchema ?? bundleSchema(schemaFileName),
    },
  }
  const instructions = instructionsText
    ? [retryMessage, instructionsText].filter(Boolean).join('\n\n')
    : [
    '# 原生设计审查任务',
    '',
    '只向 task.json 声明的 response_path 写入一个 JSON 对象。',
    '响应必须符合 output.schema.json，包括任务归属字段。',
    '结束前重新读取 response.json，并对照 output.schema.json 和 task.json 中的归属字段验证。',
    '不要编辑目标文档、权威文档、技能文件或其他运行产物。',
    '',
    rolePrompt(roleFileName, retryMessage),
    '',
  ].join('\n')
  const outputSchemaText = `${JSON.stringify(outputSchema)}\n`
  writeJson(path.join(taskPath, 'task.json'), task)
  writeFileSync(path.join(taskPath, 'input.json'), inputText)
  writeFileSync(path.join(taskPath, 'output.schema.json'), outputSchemaText)
  writeFileSync(path.join(taskPath, 'instructions.md'), instructions)
  updateTaskMetric(runDirectory, taskId, {
    task_id: taskId,
    stage,
    candidate_layer:
      input.candidate?.layer ?? input.candidates?.[0]?.candidate.layer ?? null,
    candidate_count: input.candidates?.length ?? (input.candidate ? 1 : 0),
    evidence_scope: input.evidence_scope ?? null,
    attempt,
    created_at: createdAt.toISOString(),
    input_bytes: Buffer.byteLength(inputText),
    instructions_bytes: Buffer.byteLength(instructions),
    output_schema_bytes: Buffer.byteLength(outputSchemaText),
    response_bytes: null,
    response_written_at: null,
    response_consumed_at: null,
    host_transition_ms: null,
    queue_ready_at: queueReadyAt,
    queue_wait_ms: queueReadyAt
      ? Math.max(0, createdAt.getTime() - Date.parse(queueReadyAt))
      : 0,
    response_observed_at: null,
    response_valid: null,
  })
  return task
}

function prepareReview(argumentsList) {
  const options = parsePrepareArguments(argumentsList)
  const repositoryRoot = findRepositoryRoot(process.cwd())
  const configText = readFileSync(configPath, 'utf8')
  const config = JSON.parse(configText)
  validateConfig(config)
  const target = loadDocument(repositoryRoot, options.target, 'target')
  let retryOfRunId = null
  if (options.retryOf) {
    const priorRun = loadRun(repositoryRoot, options.retryOf)
    if (!['FAILED', 'INVALIDATED'].includes(priorRun.state.status)) {
      throw new Error(
        `只有 FAILED 或 INVALIDATED 运行可以重试：${priorRun.state.status}`,
      )
    }
    if (priorRun.state.target_path !== target.path) {
      throw new Error('--retry-of 的目标文档与本次运行不一致')
    }
    retryOfRunId = priorRun.state.run_id
  }
  const explicitAuthorities = [...new Set(options.authorities)]
    .map((authorityPath) =>
      loadDocument(repositoryRoot, authorityPath, 'authority'),
    )
    .sort((left, right) => left.path.localeCompare(right.path))
  const explicitAuthorityPaths = new Set(
    explicitAuthorities.map((document) => document.path),
  )
  const discoveredAuthorities = [
    ...new Set(options.discoveredAuthorities),
  ]
    .map((authorityPath) =>
      loadDocument(repositoryRoot, authorityPath, 'authority'),
    )
    .filter((document) => !explicitAuthorityPaths.has(document.path))
    .sort((left, right) => left.path.localeCompare(right.path))
  const observedDiscovery = discoveredAuthorities.find(
    (document) => document.authority_status === 'observed',
  )
  if (observedDiscovery) {
    throw new Error(
      `自动发现的 authority 不能是 observed 文档：${observedDiscovery.path}`,
    )
  }
  const suppliedAuthorityPaths = new Set([
    ...explicitAuthorityPaths,
    ...discoveredAuthorities.map((document) => document.path),
  ])
  const defaultDocuments = []
  const missingDefaultDocuments = []
  for (const authorityPath of [...new Set(config.authority_files)].sort()) {
    if (!existsSync(path.resolve(repositoryRoot, authorityPath))) {
      missingDefaultDocuments.push(authorityPath)
      continue
    }
    const document = loadDocument(repositoryRoot, authorityPath, 'authority')
    if (suppliedAuthorityPaths.has(document.path)) {
      continue
    }
    if (document.authority_status === 'observed') {
      document.role = 'context'
    }
    defaultDocuments.push(document)
  }
  if (missingDefaultDocuments.length > 0) {
    throw new Error(
      `缺少默认仓库文档：${missingDefaultDocuments.join('、')}。请先使用 repo-map-first 的 repository-context bootstrap 模式`,
    )
  }
  const authorities = [
    ...explicitAuthorities,
    ...discoveredAuthorities,
    ...defaultDocuments.filter((document) => document.role === 'authority'),
  ]
    .filter(
      (document, index, documents) =>
        documents.findIndex((item) => item.path === document.path) === index,
    )
    .sort((left, right) => left.path.localeCompare(right.path))
  const repositoryContexts = defaultDocuments
    .filter((document) => document.role === 'context')
    .sort((left, right) => left.path.localeCompare(right.path))
  const reviewDocuments = [target, ...authorities, ...repositoryContexts]
  const coverage = {
    target: target.path,
    explicit_authorities: explicitAuthorities.map((document) => document.path),
    discovered_authorities: discoveredAuthorities.map(
      (document) => document.path,
    ),
    confirmed_authorities: authorities.map((document) => document.path),
    observed_contexts: repositoryContexts.map((document) => document.path),
    missing_default_documents: missingDefaultDocuments,
  }
  const inputDigest = sha256(
    JSON.stringify({
      config: sha256(configText),
      documents: reviewDocuments.map((document) => ({
        role: document.role,
        path: document.path,
        sha256: document.sha256,
      })),
    }),
  )
  const runId = createRunId()
  const runDirectory = path.join(
    repositoryRoot,
    '.superpowers',
    'design-reviews',
    target.sha256,
    runId,
  )
  mkdirSync(runDirectory, { recursive: true })
  const createdAt = new Date().toISOString()
  let state = {
    run_id: runId,
    retry_of: retryOfRunId,
    repository_root: repositoryRoot,
    target_path: target.path,
    target_sha256: target.sha256,
    input_digest: inputDigest,
    status: 'CREATED',
    created_at: createdAt,
    updated_at: createdAt,
    quality_flags: [],
    current_batch: null,
    total_batches: 0,
    active_tasks: [],
    task_attempts: {},
    coverage,
    history: [{ status: 'CREATED', at: createdAt }],
  }
  atomicWriteJson(path.join(runDirectory, 'state.json'), state)
  const manifest = {
    version: 10,
    input_digest: inputDigest,
    config_sha256: sha256(configText),
    target_document: target.path,
    documents: reviewDocuments,
    coverage,
    layer_inputs: {
      l1: {
        target: 'full',
        authorities: [],
      },
      l2: {
        target: 'full',
        max_input_bytes: config.architecture_max_input_bytes,
        oversized_strategy: 'support-document-section-shards-plus-merge',
        authorities: authorities.map((authority) => authority.path).sort(),
        repository_contexts: repositoryContexts.map((document) =>
          document.path,
        ),
      },
      l3: {
        self_consistency: {
          documents: 'candidate-cited-sections',
          contract_ledger: 'matching-entries',
        },
        architecture: {
          documents: 'all-review-documents',
          contract_ledger: 'complete',
        },
      },
    },
  }
  writeJson(path.join(runDirectory, 'manifest.json'), manifest)
  const task = createNativeTask({
    runDirectory,
    stage: 'self_consistency',
    attempt: 1,
    modelConfig: config.models.self_consistency,
    roleFileName: 'self-consistency-role.md',
    schemaFileName: 'self-consistency-result.schema.json',
    timeoutMs: config.timeouts_ms.self_consistency,
    responseGraceMs: config.timeouts_ms.response_grace,
    input: {
      stage: 'self_consistency',
      target: projectTaskDocument(target),
    },
  })
  state = transition(runDirectory, state, 'PACKED', {
    active_tasks: [task.task_id],
    task_attempts: {
      self_consistency: 1,
    },
  })
  return {
    status: state.status,
    run_dir: runDirectory,
    tasks: [task],
  }
}

function markdownSubtreeEnd(sections, rootIndex) {
  const rootLevel = sections[rootIndex].level
  let end = rootIndex + 1
  while (end < sections.length && sections[end].level > rootLevel) {
    end += 1
  }
  return end
}

function sectionShape(section) {
  return `${section.level}\u0000${section.heading}`
}

function subsequenceMapping(baselineSections, currentSections) {
  const mapping = []
  let currentIndex = 0
  for (const baselineSection of baselineSections) {
    const expectedShape = sectionShape(baselineSection)
    while (
      currentIndex < currentSections.length &&
      sectionShape(currentSections[currentIndex]) !== expectedShape
    ) {
      currentIndex += 1
    }
    if (currentIndex === currentSections.length) {
      return null
    }
    mapping.push(currentIndex)
    currentIndex += 1
  }
  return mapping
}

function cardRepairScope(card, baselineTarget, allowLegacySelfScope) {
  if (card.repair_scope) {
    if (card.repair_scope.target !== baselineTarget.path) {
      return null
    }
    return card.repair_scope.headings
  }
  if (
    allowLegacySelfScope &&
    card.layer === 'self_consistency' &&
    card.contract.source === baselineTarget.path
  ) {
    const matches = baselineTarget.sections.filter(
      (section) => section.heading === card.contract.heading,
    )
    if (matches.length === 1) {
      return [
        {
          heading: matches[0].heading,
          level: matches[0].level,
          sha256: matches[0].sha256,
        },
      ]
    }
  }
  return null
}

function fixImpact(
  baselineTarget,
  currentTarget,
  queue,
  supportingInputChanged,
  sourceManifestVersion,
) {
  const reasons = []
  const addReason = (reason) => {
    if (!reasons.includes(reason)) {
      reasons.push(reason)
    }
  }
  const hasArchitectureFinding = queue.some(
    (item) => item.evidence_card.layer === 'architecture',
  )
  if (supportingInputChanged) {
    addReason('AUTHORITY_OR_CONTEXT_CHANGED')
  }

  if (
    sha256(markdownPreamble(baselineTarget.content)) !==
    sha256(markdownPreamble(currentTarget.content))
  ) {
    addReason('DOCUMENT_STRUCTURE_CHANGED')
  }
  if (!subsequenceMapping(baselineTarget.sections, currentTarget.sections)) {
    addReason('DOCUMENT_STRUCTURE_CHANGED')
  }

  const acceptedScopes = []
  const acceptedScopeKeys = new Set()
  for (const item of queue) {
    const card = item.evidence_card
    const repairHeadings = cardRepairScope(
      card,
      baselineTarget,
      sourceManifestVersion < 9,
    )
    if (!repairHeadings) {
      addReason('REPAIR_SCOPE_UNAVAILABLE')
      continue
    }
    for (const repairHeading of repairHeadings) {
      const baselineMatches = baselineTarget.sections.filter(
        (section) => section.heading === repairHeading.heading,
      )
      const currentMatches = currentTarget.sections.filter(
        (section) => section.heading === repairHeading.heading,
      )
      if (baselineMatches.length !== 1 || currentMatches.length !== 1) {
        addReason('DOCUMENT_STRUCTURE_CHANGED')
        continue
      }
      const baselineIndex = baselineTarget.sections.indexOf(baselineMatches[0])
      const currentIndex = currentTarget.sections.indexOf(currentMatches[0])
      if (
        baselineMatches[0].level !== currentMatches[0].level ||
        baselineMatches[0].level !== repairHeading.level ||
        baselineMatches[0].sha256 !== repairHeading.sha256
      ) {
        addReason('DOCUMENT_STRUCTURE_CHANGED')
        continue
      }
      const scopeKey = `${baselineIndex}\u0000${currentIndex}`
      if (acceptedScopeKeys.has(scopeKey)) {
        continue
      }
      acceptedScopeKeys.add(scopeKey)
      acceptedScopes.push({
        heading: repairHeading.heading,
        baselineIndex,
        baselineEnd: markdownSubtreeEnd(
          baselineTarget.sections,
          baselineIndex,
        ),
        currentIndex,
        currentEnd: markdownSubtreeEnd(currentTarget.sections, currentIndex),
      })
    }
  }

  const baselineAccepted = baselineTarget.sections.map(() => false)
  const currentAccepted = currentTarget.sections.map(() => false)
  for (const scope of acceptedScopes) {
    baselineAccepted.fill(true, scope.baselineIndex, scope.baselineEnd)
    currentAccepted.fill(true, scope.currentIndex, scope.currentEnd)
  }

  const baselineOutside = baselineTarget.sections.filter(
    (_section, index) => !baselineAccepted[index],
  )
  const currentOutside = currentTarget.sections.filter(
    (_section, index) => !currentAccepted[index],
  )
  if (
    JSON.stringify(baselineOutside.map(sectionShape)) !==
    JSON.stringify(currentOutside.map(sectionShape))
  ) {
    addReason('DOCUMENT_STRUCTURE_CHANGED')
  } else if (
    baselineOutside.some(
      (section, index) => section.sha256 !== currentOutside[index].sha256,
    )
  ) {
    addReason('CHANGE_OUTSIDE_ACCEPTED_CONTRACTS')
  }

  const topLevelScopes = acceptedScopes.filter(
    (scope) =>
      !acceptedScopes.some(
        (candidate) =>
          candidate !== scope &&
          candidate.baselineIndex <= scope.baselineIndex &&
          scope.baselineIndex < candidate.baselineEnd,
      ),
  )
  if (
    topLevelScopes.some(
      (scope) => baselineTarget.sections[scope.baselineIndex].level === 1,
    )
  ) {
    addReason('DOCUMENT_ROOT_SCOPE')
  }
  const changedSections = []
  const addChangedSection = (heading) => {
    if (!changedSections.includes(heading)) {
      changedSections.push(heading)
    }
  }
  for (const scope of topLevelScopes) {
    const baselineSubtree = baselineTarget.sections.slice(
      scope.baselineIndex,
      scope.baselineEnd,
    )
    const currentSubtree = currentTarget.sections.slice(
      scope.currentIndex,
      scope.currentEnd,
    )
    const mapping = subsequenceMapping(baselineSubtree, currentSubtree)
    if (!mapping) {
      addReason('DOCUMENT_STRUCTURE_CHANGED')
      continue
    }
    const retainedIndexes = new Set(mapping)
    const changedIndexes = new Set()
    baselineSubtree.forEach((section, index) => {
      const currentSection = currentSubtree[mapping[index]]
      if (section.sha256 !== currentSection.sha256) {
        changedIndexes.add(mapping[index])
      }
    })
    currentSubtree.forEach((section, index) => {
      if (!retainedIndexes.has(index) || changedIndexes.has(index)) {
        addChangedSection(section.heading)
      }
    })
  }

  return {
    review_mode:
      reasons.length > 0
        ? 'expanded'
        : hasArchitectureFinding
          ? 'architecture_targeted'
          : 'targeted',
    reasons,
    changed_sections: changedSections,
  }
}

function prepareFixVerification(argumentsList) {
  if (argumentsList.length !== 1) {
    throw new Error('用法：review-design.mjs verify-fixes <run-directory>')
  }
  const repositoryRoot = findRepositoryRoot(process.cwd())
  const sourceRun = loadRun(repositoryRoot, argumentsList[0])
  if (sourceRun.state.status !== 'QUEUED') {
    throw new Error(
      `只有 QUEUED 运行可以启动修复复核：${sourceRun.state.status}`,
    )
  }
  if (sourceRun.manifest.mode === 'fix_verification') {
    throw new Error('修复复核运行不能作为新的修复队列来源')
  }
  const queue = JSON.parse(
    readFileSync(path.join(sourceRun.runDirectory, 'fix-queue.json'), 'utf8'),
  )
  if (!Array.isArray(queue) || queue.length === 0) {
    throw new Error('修复队列为空')
  }
  const queueIds = queue.map((item) => item.finding_id)
  const sourceCards = JSON.parse(
    readFileSync(
      path.join(sourceRun.runDirectory, 'evidence-cards.json'),
      'utf8',
    ),
  )
  const sourceDecisions = JSON.parse(
    readFileSync(path.join(sourceRun.runDirectory, 'decisions.json'), 'utf8'),
  )
  for (const card of sourceCards) {
    assertSchema(card, 'evidence-card.schema.json', '来源 Evidence Card')
  }
  const acceptedIds = new Set(
    sourceDecisions
      .filter((decision) => decision.decision === 'accept')
      .map((decision) => decision.finding_id),
  )
  const expectedQueue = sourceCards
    .filter((card) => acceptedIds.has(card.finding_id))
    .map((card) => ({
      finding_id: card.finding_id,
      target_path: sourceRun.state.target_path,
      target_sha256: sourceRun.state.target_sha256,
      evidence_card: card,
    }))
  if (
    new Set(queueIds).size !== queueIds.length ||
    JSON.stringify(canonicalize(queue)) !==
      JSON.stringify(canonicalize(expectedQueue)) ||
    queue.some(
      (item) =>
        item.target_path !== sourceRun.state.target_path ||
        item.target_sha256 !== sourceRun.state.target_sha256 ||
        item.evidence_card?.finding_id !== item.finding_id,
    )
  ) {
    throw new Error('修复队列与来源运行不一致')
  }

  const baselineTarget = sourceRun.manifest.documents.find(
    (document) => document.role === 'target',
  )
  if (
    sourceRun.manifest.documents.some(
      (document) => sha256(document.content) !== document.sha256,
    )
  ) {
    throw new Error('来源 Manifest 的文档内容摘要不匹配')
  }
  if (!baselineTarget) {
    throw new Error('来源运行缺少目标文档')
  }
  const missingSupportingDocuments = []
  const currentDocuments = []
  for (const document of sourceRun.manifest.documents) {
    if (
      document.role !== 'target' &&
      !existsSync(path.resolve(repositoryRoot, document.path))
    ) {
      missingSupportingDocuments.push(document.path)
      continue
    }
    currentDocuments.push(
      loadDocument(repositoryRoot, document.path, document.role),
    )
  }
  const currentTarget = currentDocuments.find(
    (document) => document.role === 'target',
  )
  const configText = readFileSync(configPath, 'utf8')
  const config = JSON.parse(configText)
  validateConfig(config)
  const supportingInputChanged =
    missingSupportingDocuments.length > 0 ||
    sourceRun.manifest.documents.some((document) => {
      if (document.role === 'target') {
        return false
      }
      const currentDocument = currentDocuments.find(
        (candidateDocument) => candidateDocument.path === document.path,
      )
      return currentDocument.sha256 !== document.sha256
    })
  if (currentTarget.sha256 === baselineTarget.sha256 && !supportingInputChanged) {
    throw new Error('评审文档尚未发生变化，没有修复可供复核')
  }
  const impact = fixImpact(
    baselineTarget,
    currentTarget,
    queue,
    supportingInputChanged,
    sourceRun.manifest.version,
  )
  const inputDigest = sha256(
    JSON.stringify({
      config: sha256(configText),
      source_run_id: sourceRun.state.run_id,
      source_queue: sha256(JSON.stringify(canonicalize(queue))),
      documents: currentDocuments.map((document) => ({
        role: document.role,
        path: document.path,
        sha256: document.sha256,
      })),
      missing_supporting_documents: missingSupportingDocuments,
    }),
  )
  const runId = createRunId()
  const runDirectory = path.join(
    repositoryRoot,
    '.superpowers',
    'design-reviews',
    currentTarget.sha256,
    runId,
  )
  mkdirSync(runDirectory, { recursive: true })
  const createdAt = new Date().toISOString()
  let state = {
    run_id: runId,
    retry_of: null,
    verification_of: sourceRun.runDirectory,
    repository_root: repositoryRoot,
    target_path: currentTarget.path,
    target_sha256: currentTarget.sha256,
    input_digest: inputDigest,
    status: 'CREATED',
    created_at: createdAt,
    updated_at: createdAt,
    quality_flags: [],
    current_batch: null,
    total_batches: 0,
    active_tasks: [],
    task_attempts: {},
    coverage: sourceRun.state.coverage ?? sourceRun.manifest.coverage,
    history: [{ status: 'CREATED', at: createdAt }],
  }
  atomicWriteJson(path.join(runDirectory, 'state.json'), state)
  writeJson(path.join(runDirectory, 'manifest.json'), {
    version: 10,
    mode: 'fix_verification',
    input_digest: inputDigest,
    config_sha256: sha256(configText),
    target_document: currentTarget.path,
    source_run_id: sourceRun.state.run_id,
    source_target_sha256: baselineTarget.sha256,
    missing_supporting_documents: missingSupportingDocuments,
    documents: currentDocuments,
    coverage: state.coverage,
    accepted_findings: queue.map((item) => item.evidence_card),
  })
  writeJson(path.join(runDirectory, 'fix-impact.json'), impact)

  if (impact.review_mode === 'expanded') {
    const run = loadRun(repositoryRoot, runDirectory)
    return startExpandedFixVerification(run, config, 'CHANGED_REPAIR_IMPACT')
  }

  const architectureTargeted = impact.review_mode === 'architecture_targeted'
  const task = createNativeTask({
    runDirectory,
    stage: architectureTargeted
      ? 'architecture_fix_verification'
      : 'fix_verification',
    attempt: 1,
    modelConfig: architectureTargeted
      ? config.models.architecture
      : config.models.self_consistency,
    roleFileName: architectureTargeted
      ? 'architecture-fix-verification-role.md'
      : 'fix-verification-role.md',
    schemaFileName: 'fix-verification-result.schema.json',
    timeoutMs: config.timeouts_ms.fix_verification,
    responseGraceMs: config.timeouts_ms.response_grace,
    input: {
      stage: architectureTargeted
        ? 'architecture_fix_verification'
        : 'fix_verification',
      accepted_findings: queue.map((item) => item.evidence_card),
      changed_sections: impact.changed_sections,
      baseline_target: projectTaskDocument(baselineTarget),
      current_target: projectTaskDocument(currentTarget),
      ...(architectureTargeted
        ? {
            supporting_documents: currentDocuments
              .filter((document) => document.role !== 'target')
              .map(projectTaskDocument),
          }
        : {}),
    },
  })
  state = transition(runDirectory, state, 'FIX_VERIFICATION_PACKED', {
    active_tasks: [task.task_id],
    task_attempts: {
      [architectureTargeted
        ? 'architecture_fix_verification'
        : 'fix_verification']: 1,
    },
  })
  return {
    status: state.status,
    run_dir: runDirectory,
    tasks: [task],
  }
}

function loadTask(runDirectory, taskId) {
  const taskPath = path.join(runDirectory, 'tasks', taskId, 'task.json')
  if (!existsSync(taskPath)) {
    throw new Error(`任务制品不存在：${taskId}`)
  }
  const task = JSON.parse(readFileSync(taskPath, 'utf8'))
  if (task.task_id !== taskId) {
    throw new Error(`任务归属不匹配：${taskId}`)
  }
  return task
}

function readTaskResponse(task) {
  if (!existsSync(task.response_path)) {
    return null
  }
  const runDirectory = path.dirname(path.dirname(task.task_path))
  const responseText = readFileSync(task.response_path, 'utf8')
  const responseWrittenAt = statSync(task.response_path).mtime
  const responseConsumedAt = new Date()
  updateTaskMetric(runDirectory, task.task_id, {
    response_bytes: Buffer.byteLength(responseText),
    response_written_at: responseWrittenAt.toISOString(),
    response_consumed_at: responseConsumedAt.toISOString(),
    host_transition_ms: Math.max(
      0,
      responseConsumedAt.getTime() - responseWrittenAt.getTime(),
    ),
    response_observed_at: responseWrittenAt.toISOString(),
  })
  let response
  try {
    response = JSON.parse(responseText)
  } catch (error) {
    updateTaskMetric(runDirectory, task.task_id, {
      response_valid: false,
    })
    const failure = new ReviewFailure(
      task.stage,
      'MODEL_OUTPUT_INVALID',
      `${task.task_id} 响应不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
    )
    failure.taskId = task.task_id
    throw failure
  }
  const schema = JSON.parse(
    readFileSync(path.join(task.task_path, 'output.schema.json'), 'utf8'),
  )
  const errors = validateAgainstSchema(response, schema)
  if (errors.length > 0) {
    updateTaskMetric(runDirectory, task.task_id, {
      response_valid: false,
    })
    const failure = new ReviewFailure(
      task.stage,
      'MODEL_OUTPUT_INVALID',
      `${task.task_id} 响应不满足 Schema：${errors.join('；')}`,
    )
    failure.taskId = task.task_id
    throw failure
  }
  if (task.stage === 'adversarial' && response.result.finding_results) {
    const expected = adversarialTaskIds(task)
    const actual = response.result.finding_results.map((item) => item.finding_id)
    if (
      new Set(actual).size !== actual.length ||
      actual.length !== expected.length ||
      expected.some((id) => !actual.includes(id))
    ) {
      updateTaskMetric(runDirectory, task.task_id, { response_valid: false })
      invalidTaskResult(task, 'finding_results 必须且只能逐条覆盖当前批次候选')
    }
  }
  updateTaskMetric(runDirectory, task.task_id, {
    response_valid: true,
  })
  return response
}

function isInsufficientInput(result) {
  return result?.task_status === 'insufficient_input'
}

function failForInsufficientInput(runDirectory, state, task, result) {
  writeJson(path.join(runDirectory, 'failure.json'), {
    failed_stage: task.stage,
    reason_code: 'INSUFFICIENT_INPUT',
    message: '任务包缺少完成本层评审所需的输入',
    task_id: task.task_id,
    missing_inputs: result.missing_inputs,
  })
  const failed = transition(runDirectory, state, 'FAILED', {
    active_tasks: [],
    failed_stage: task.stage,
    failure_reason_code: 'INSUFFICIENT_INPUT',
  })
  return {
    status: failed.status,
    run_dir: runDirectory,
    tasks: [],
  }
}

function adversarialInput({
  manifest,
  contractLedger,
  preparedCandidate,
  expandEvidence = false,
}) {
  const citedDocument = manifest.documents.find(
    (document) => document.path === preparedCandidate.cited_section.source,
  )
  const citedSection = citedDocument?.sections.find(
    (section) =>
      section.heading === preparedCandidate.cited_section.heading &&
      section.sha256 === preparedCandidate.cited_section.sha256,
  )
  const isArchitectureCandidate =
    preparedCandidate.candidate.layer === 'architecture'
  const canExpandContractSource = expandEvidence && !isArchitectureCandidate
  const requestedEvidence = preparedCandidate.candidate.evidence_sections ?? []
  const projectedEvidence = []
  let evidenceProjectionValid = requestedEvidence.length > 0
  for (const reference of requestedEvidence) {
    const document = manifest.documents.find(
      (item) => item.path === reference.source,
    )
    const matchingSections = document?.sections.filter(
      (section) => section.heading === reference.heading,
    ) ?? []
    if (!document || matchingSections.length !== 1) {
      evidenceProjectionValid = false
      break
    }
    projectedEvidence.push({
      role: document.role,
      path: document.path,
      sha256: matchingSections[0].sha256,
      content: matchingSections[0].content,
      authority_status: document.authority_status,
      source_sha256: document.sha256,
      projection: {
        kind: 'evidence_section',
        heading: matchingSections[0].heading,
      },
    })
  }
  const useArchitectureProjection =
    isArchitectureCandidate && !expandEvidence && evidenceProjectionValid
  const useCandidateProjection =
    !isArchitectureCandidate && !expandEvidence && evidenceProjectionValid
  const contractSource =
    citedDocument?.path ?? preparedCandidate.candidate.contract.source
  return {
  stage: 'adversarial',
  evidence_scope: isArchitectureCandidate
    ? useArchitectureProjection
      ? 'architecture_sections'
      : 'all_review_documents'
    : canExpandContractSource
      ? 'contract_source_document'
      : useCandidateProjection
        ? 'candidate_sections'
        : 'cited_section',
  candidate: preparedCandidate.candidate,
  cited_sections: useCandidateProjection
    ? projectedEvidence.map((document) => ({
        source: document.path,
        heading: document.projection.heading,
        sha256: document.sha256,
        content: document.content,
      }))
    : citedSection
      ? [
          {
            source: citedDocument.path,
            heading: citedSection.heading,
            sha256: citedSection.sha256,
            content: citedSection.content,
          },
        ]
      : [],
  context_documents: isArchitectureCandidate
    ? useArchitectureProjection
      ? projectedEvidence
      : manifest.version >= 4
        ? manifest.documents.map(projectTaskDocument)
        : manifest.documents
    : canExpandContractSource
      ? citedDocument
        ? [projectTaskDocument(citedDocument)]
        : []
    : [],
  contract_ledger_entries: isArchitectureCandidate
    ? useArchitectureProjection
      ? contractLedger.contracts.filter((entry) =>
          requestedEvidence.some(
            (reference) =>
              reference.source === entry.source &&
              reference.heading === entry.heading,
          ),
        )
      : contractLedger.contracts
    : canExpandContractSource
      ? contractLedger.contracts.filter(
          (entry) => entry.source === contractSource,
        )
    : contractLedger.contracts.filter((entry) =>
        requestedEvidence.some(
          (reference) =>
            reference.source === entry.source &&
            reference.heading === entry.heading,
        ),
      ),
}
}

function createAdversarialTask(options) {
  const {
    runDirectory, manifest, preparedCandidate, config, attempt,
    retryMessage = null,
  } = options
  return createNativeTask({
    runDirectory,
    stage: 'adversarial',
    attempt,
    modelConfig: config.models.adversarial,
    roleFileName:
      manifest.version >= 5
        ? 'adversarial-role.md'
        : 'adversarial-role-legacy.md',
    schemaFileName:
      manifest.version >= 5
        ? 'adversarial-result.schema.json'
        : 'adversarial-result-legacy.schema.json',
    logicalId: `adversarial-${preparedCandidate.finding_id}`,
    timeoutMs: config.timeouts_ms.adversarial,
    responseGraceMs: config.timeouts_ms.response_grace,
    queueReadyAt:
      attempt === 1 ? preparedCandidate.queue_ready_at ?? null : null,
    retryMessage,
    input: adversarialInput(options),
  })
}

function adversarialTaskIds(task) {
  const input = readJsonOr(path.join(task.task_path, 'input.json'), {})
  return input.candidates
    ? input.candidates.map((item) => item.finding_id)
    : [task.logical_id.replace(/^adversarial-/, '')]
}

function dispatchedFindingIds(state, tasks) {
  return [...new Set([
    ...(state.dispatched_finding_ids ?? []),
    ...tasks.flatMap(adversarialTaskIds),
  ])]
}

function pendingAdversarialCandidates(run, candidates) {
  if (run.manifest.version < 10) {
    return candidates.slice(run.state.next_adversarial_index ?? 0)
  }
  const dispatched = new Set(run.state.dispatched_finding_ids ?? [])
  return candidates.filter((item) => !dispatched.has(item.finding_id))
}

function adversarialGroupInput(options, candidates) {
  const inputs = candidates.map((preparedCandidate) =>
    adversarialInput({ ...options, preparedCandidate }),
  )
  return {
    stage: 'adversarial',
    evidence_scope: inputs[0].evidence_scope,
    candidates: candidates.map((item) => ({
      finding_id: item.finding_id,
      candidate: item.candidate,
    })),
    cited_sections: dedupeCanonical(inputs.flatMap((input) => input.cited_sections)),
    context_documents: dedupeCanonical(inputs.flatMap((input) => input.context_documents)),
    contract_ledger_entries: dedupeCanonical(inputs.flatMap((input) => input.contract_ledger_entries)),
  }
}

function createAdversarialGroup(options, candidates) {
  if (candidates.length === 1) {
    return createAdversarialTask({ ...options, preparedCandidate: candidates[0] })
  }
  const { runDirectory, config, attempt, retryMessage = null } = options
  return createNativeTask({
    runDirectory,
    stage: 'adversarial',
    attempt,
    modelConfig: config.models.adversarial,
    roleFileName: 'adversarial-batch-role.md',
    schemaFileName: 'adversarial-batch-result.schema.json',
    logicalId: `adversarial-batch-${candidates[0].finding_id}`,
    timeoutMs: config.timeouts_ms.adversarial,
    responseGraceMs: config.timeouts_ms.response_grace,
    queueReadyAt: attempt === 1 ? candidates[0].queue_ready_at : null,
    retryMessage,
    input: adversarialGroupInput(options, candidates),
  })
}

function expandAdversarialResponses(taskResponses) {
  return taskResponses.flatMap(({ task, response }) =>
    response.result.finding_results
      ? response.result.finding_results.map((item) => ({
          task: { ...task, logical_id: `adversarial-${item.finding_id}` },
          response: { ...response, result: item.result },
        }))
      : [{ task, response }],
  )
}

function recoverAdversarialInsufficient({
  taskResponses,
  preparedCandidates,
  runDirectory,
  manifest,
  contractLedger,
  config,
}) {
  const consumable = []
  const retryTasks = []
  const exhausted = []
  const recoveryGroups = new Map()
  for (const taskResponse of expandAdversarialResponses(taskResponses)) {
    if (!isInsufficientInput(taskResponse.response.result)) {
      consumable.push(taskResponse)
      continue
    }
    const findingId = taskResponse.task.logical_id.replace(
      /^adversarial-/,
      '',
    )
    const preparedCandidate = preparedCandidates.find(
      (candidateItem) => candidateItem.finding_id === findingId,
    )
    if (!preparedCandidate) {
      throw new Error(
        `材料不足的 L3 任务找不到对应候选：${taskResponse.task.task_id}`,
      )
    }
    const taskInput = JSON.parse(
      readFileSync(
        path.join(taskResponse.task.task_path, 'input.json'),
        'utf8',
      ),
    )
    if (
      taskInput.evidence_scope === 'cited_section' ||
      taskInput.evidence_scope === 'candidate_sections' ||
      taskInput.evidence_scope === 'architecture_sections' ||
      (taskInput.evidence_scope === undefined &&
        preparedCandidate.candidate.layer === 'self_consistency')
    ) {
      const group = recoveryGroups.get(taskResponse.task.task_id) ?? {
        task: taskResponse.task, candidates: [], missing: [],
      }
      group.candidates.push(preparedCandidate)
      group.missing.push(...taskResponse.response.result.missing_inputs)
      recoveryGroups.set(taskResponse.task.task_id, group)
      continue
    }
    exhausted.push({
      task: taskResponse.task,
      preparedCandidate,
      result: taskResponse.response.result,
    })
  }
  for (const group of recoveryGroups.values()) {
    retryTasks.push(createAdversarialGroup({
      runDirectory, manifest, contractLedger, config,
      attempt: group.task.attempt + 1,
      expandEvidence: true,
      retryMessage: `仅复核材料不足的候选；Runner 已补入完整冻结证据。缺少：${[...new Set(group.missing)].join('；')}`,
    }, group.candidates))
  }
  return { consumable, retryTasks, exhausted }
}

function recordExhaustedAdversarialEvidence({
  exhausted,
  adversarialResults,
  rejected,
}) {
  for (const item of exhausted) {
    adversarialResults.push({
      finding_id: item.preparedCandidate.finding_id,
      result: item.result,
    })
    rejected.push(
      automaticRejection(
        item.preparedCandidate.finding_id,
        'INCOMPLETE_CHALLENGE_EVIDENCE',
        `Runner 已补入完整冻结的契约来源证据，但仍缺少：${item.result.missing_inputs.join('；')}`,
      ),
    )
  }
}

function createAdversarialBatch({
  candidates, runDirectory, manifest, contractLedger, config,
  limit = config.max_parallel_subagents,
}) {
  const options = { runDirectory, manifest, contractLedger, config, attempt: 1 }
  if (manifest.version < 10) {
    return candidates.slice(0, limit).map((preparedCandidate) =>
      createAdversarialTask({ ...options, preparedCandidate }),
    )
  }
  // Group by the same contract or identical evidence, without transitive merging.
  // A small count and byte budget keep complex candidates in their own task.
  const remaining = [...candidates]
  const tasks = []
  while (remaining.length > 0 && tasks.length < limit) {
    const first = remaining.shift()
    const group = [first]
    const evidenceKey = (item) => JSON.stringify(
      (item.candidate.evidence_sections ?? []).map((ref) =>
        `${ref.source}\0${ref.heading}`).sort(),
    )
    for (let index = 0; index < remaining.length && group.length < 4;) {
      const item = remaining[index]
      const related = item.candidate.layer === first.candidate.layer && (
        (item.candidate.contract.source === first.candidate.contract.source &&
         item.candidate.contract.heading === first.candidate.contract.heading) ||
        evidenceKey(item) === evidenceKey(first)
      )
      if (related && serializedInputBytes(adversarialGroupInput(options, [...group, item])) <= 49152) {
        group.push(item)
        remaining.splice(index, 1)
      } else {
        index += 1
      }
    }
    tasks.push(createAdversarialGroup(options, group))
  }
  return tasks
}

function consumeAdversarialResponses({
  taskResponses,
  preparedCandidates,
  documents,
  commandAllowlist,
  adversarialResults,
  rejected,
  evidenceCards,
}) {
  const evidenceFingerprints = new Set(
    evidenceCards.map((card) => card.finding_id),
  )
  for (const { task, response } of taskResponses) {
    const findingId = task.logical_id.replace(/^adversarial-/, '')
    const preparedCandidate = preparedCandidates.find(
      (candidateItem) => candidateItem.finding_id === findingId,
    )
    if (!preparedCandidate) {
      throw new Error(`L3 任务找不到对应候选：${task.task_id}`)
    }
    adversarialResults.push({
      finding_id: preparedCandidate.finding_id,
      result: response.result,
    })
    if (response.result.challenge_outcome === 'refuted') {
      rejected.push(
        automaticRejection(
          preparedCandidate.finding_id,
          'REFUTED_BY_COUNTEREXAMPLE',
          response.result.falsification.counterexample,
        ),
      )
      continue
    }
    const evidenceResult = createEvidenceCard(
      preparedCandidate,
      response.result,
      documents,
      commandAllowlist,
    )
    if (evidenceResult.rejection) {
      rejected.push(evidenceResult.rejection)
      continue
    }
    const card = evidenceResult.card
    if (evidenceFingerprints.has(card.finding_id)) {
      rejected.push(
        automaticRejection(
          card.finding_id,
          'EXACT_DUPLICATE',
          'L3 收敛后与已有 Evidence Card 具有相同指纹',
        ),
      )
      continue
    }
    evidenceFingerprints.add(card.finding_id)
    evidenceCards.push(card)
  }
}

function invalidTaskResult(task, message) {
  const failure = new ReviewFailure(
    task.stage,
    'MODEL_OUTPUT_INVALID',
    `${task.task_id} 响应内容无效：${message}`,
  )
  failure.taskId = task.task_id
  throw failure
}

function requireFullReviewAfterTargetedCheck(run, reason) {
  const impactPath = path.join(run.runDirectory, 'fix-impact.json')
  const impact = JSON.parse(readFileSync(impactPath, 'utf8'))
  impact.review_mode = 'full'
  if (!impact.reasons.includes(reason)) {
    impact.reasons.push(reason)
  }
  writeJson(impactPath, impact)
  const state = transition(
    run.runDirectory,
    run.state,
    'FULL_REVIEW_REQUIRED',
    {
      active_tasks: [],
      completion_reason: 'FIX_SCOPE_EXCEEDED',
      full_review_reasons: impact.reasons,
    },
  )
  return {
    status: state.status,
    run_dir: run.runDirectory,
    tasks: [],
  }
}

function changedDocumentSummary(baselineDocuments, currentDocuments) {
  const paths = [...new Set(
    [...baselineDocuments, ...currentDocuments].map((document) => document.path),
  )]
  const changedHeadings = (sections, otherSections) => sections
    .filter((section, index) =>
      otherSections[index]?.sha256 !== section.sha256 ||
      sectionShape(otherSections[index] ?? {}) !== sectionShape(section),
    )
    .map((section) => section.heading)
  return paths.flatMap((source) => {
    const before = baselineDocuments.find((document) => document.path === source)
    const after = currentDocuments.find((document) => document.path === source)
    if (before?.sha256 === after?.sha256) return []
    const beforeSections = before?.sections ?? []
    const afterSections = after?.sections ?? []
    return [{
      source,
      change: !before ? 'added' : !after ? 'removed' : 'modified',
      preamble_changed:
        markdownPreamble(before?.content ?? '') !==
        markdownPreamble(after?.content ?? ''),
      headings: [...new Set([
        ...changedHeadings(beforeSections, afterSections),
        ...changedHeadings(afterSections, beforeSections),
      ])],
    }]
  })
}

function startExpandedFixVerification(run, config, reason, details = null) {
  const source = loadRun(run.state.repository_root, run.state.verification_of)
  const baselineDocuments = source.manifest.documents
  const currentDocuments = run.manifest.documents
  const impactPath = path.join(run.runDirectory, 'fix-impact.json')
  const impact = readJsonOr(impactPath, {})
  impact.review_mode = 'expanded'
  impact.reasons = [...new Set([...(impact.reasons ?? []), reason])]
  impact.changed_documents = changedDocumentSummary(baselineDocuments, currentDocuments)
  impact.changed_sections = impact.changed_documents
    .filter((item) => item.source === run.manifest.target_document)
    .flatMap((item) => item.headings)
  writeJson(impactPath, impact)
  const task = createNativeTask({
    runDirectory: run.runDirectory,
    stage: 'expanded_fix_verification',
    attempt: 1,
    modelConfig: config.models.architecture,
    roleFileName: 'expanded-fix-verification-role.md',
    schemaFileName: 'expanded-fix-verification-result.schema.json',
    timeoutMs: config.timeouts_ms.fix_verification,
    responseGraceMs: config.timeouts_ms.response_grace,
    input: {
      stage: 'expanded_fix_verification',
      accepted_findings: run.manifest.accepted_findings,
      changed_documents: impact.changed_documents,
      expansion_reason: { reason, details },
      baseline_target: projectTaskDocument(baselineDocuments.find((doc) => doc.role === 'target')),
      current_target: projectTaskDocument(currentDocuments.find((doc) => doc.role === 'target')),
      baseline_supporting_documents: baselineDocuments.filter((doc) => doc.role !== 'target').map(projectTaskDocument),
      supporting_documents: currentDocuments.filter((doc) => doc.role !== 'target').map(projectTaskDocument),
    },
  })
  const state = transition(run.runDirectory, run.state, 'FIX_VERIFICATION_PACKED', {
    active_tasks: [task.task_id],
    task_attempts: { ...run.state.task_attempts, expanded_fix_verification: 1 },
  })
  return { status: state.status, run_dir: run.runDirectory, tasks: [task] }
}

function advanceFixVerification(run, repositoryRoot) {
  if (
    [
      'FAILED',
      'INVALIDATED',
      'FIXES_VERIFIED',
      'FIXES_INCOMPLETE',
      'FULL_REVIEW_REQUIRED',
    ].includes(run.state.status)
  ) {
    throw new Error(`当前终态不能继续推进：${run.state.status}`)
  }
  const inputChange =
    changedInput(run.manifest, repositoryRoot) ??
    changedAuthorAnchor(run, repositoryRoot)
  if (inputChange) {
    const invalidated = transition(run.runDirectory, run.state, 'INVALIDATED', {
      invalidation_reason: inputChange,
      active_tasks: [],
    })
    return {
      status: invalidated.status,
      run_dir: run.runDirectory,
      tasks: [],
    }
  }
  if (run.state.status !== 'FIX_VERIFICATION_PACKED') {
    throw new Error(`尚未实现的修复复核推进阶段：${run.state.status}`)
  }
  if (run.state.active_tasks.length !== 1) {
    throw new Error('FIX_VERIFICATION_PACKED 状态必须且只能有一个任务')
  }
  const task = loadTask(run.runDirectory, run.state.active_tasks[0])
  if (
    !['fix_verification', 'architecture_fix_verification', 'expanded_fix_verification'].includes(
      task.stage,
    )
  ) {
    throw new Error('FIX_VERIFICATION_PACKED 状态的活动任务类型错误')
  }
  const response = readTaskResponse(task)
  if (!response) {
    return {
      status: run.state.status,
      run_dir: run.runDirectory,
      tasks: [],
      waiting_for: [task.task_id],
    }
  }
  if (isInsufficientInput(response.result)) {
    if (run.manifest.version >= 10 && task.stage !== 'expanded_fix_verification') {
      return startExpandedFixVerification(run,
        JSON.parse(readFileSync(configPath, 'utf8')),
        'INSUFFICIENT_TARGETED_EVIDENCE', response.result.missing_inputs.join('；'))
    }
    writeJson(
      path.join(run.runDirectory, 'fix-verification-results.json'),
      response.result,
    )
    if (task.stage === 'expanded_fix_verification') {
      return failForInsufficientInput(run.runDirectory, run.state, task, response.result)
    }
    return requireFullReviewAfterTargetedCheck(
      run,
      'INSUFFICIENT_TARGETED_EVIDENCE',
    )
  }

  const expectedIds = run.manifest.accepted_findings.map(
    (finding) => finding.finding_id,
  )
  const actualIds = response.result.finding_results.map(
    (finding) => finding.finding_id,
  )
  if (
    new Set(actualIds).size !== actualIds.length ||
    actualIds.length !== expectedIds.length ||
    expectedIds.some((findingId) => !actualIds.includes(findingId))
  ) {
    invalidTaskResult(task, 'finding_results 必须且只能覆盖全部已接受 finding')
  }
  if (task.stage === 'expanded_fix_verification') {
    const input = readJsonOr(path.join(task.task_path, 'input.json'), {})
    const expected = input.changed_documents.map((item) => item.source)
    const actual = response.result.impact_results.map((item) => item.source)
    if (actual.length !== expected.length || new Set(actual).size !== actual.length ||
        expected.some((source) => !actual.includes(source))) {
      invalidTaskResult(task, 'impact_results 必须逐个覆盖全部实际变化文档')
    }
  }
  writeJson(
    path.join(run.runDirectory, 'fix-verification-results.json'),
    response.result,
  )
  if (response.result.scope_assessment.outcome === 'expanded_review_required') {
    if (run.manifest.version < 10 || task.stage === 'expanded_fix_verification') {
      invalidTaskResult(task, '该任务不能再次请求扩大复核')
    }
    return startExpandedFixVerification(run,
      JSON.parse(readFileSync(configPath, 'utf8')),
      'TARGETED_SCOPE_EXPANDED', response.result.scope_assessment.details)
  }
  if (
    response.result.scope_assessment.outcome === 'full_review_required'
  ) {
    return requireFullReviewAfterTargetedCheck(
      run,
      'TARGETED_SCOPE_EXPANDED',
    )
  }
  const hasConflict = response.result.impact_results?.some(
    (item) => item.outcome === 'conflict',
  )
  const hasUnresolved = response.result.finding_results.some(
    (finding) => finding.outcome === 'unresolved',
  ) || hasConflict
  const state = transition(
    run.runDirectory,
    run.state,
    hasUnresolved ? 'FIXES_INCOMPLETE' : 'FIXES_VERIFIED',
    {
      active_tasks: [],
      completion_reason: hasUnresolved
        ? hasConflict
          ? 'REPAIR_INTERACTION_CONFLICT'
          : 'ACCEPTED_FINDING_REMAINS'
        : 'ACCEPTED_FINDINGS_CLOSED',
    },
  )
  return {
    status: state.status,
    run_dir: run.runDirectory,
    tasks: [],
  }
}

function advanceReviewOnce(argumentsList) {
  if (argumentsList.length !== 1) {
    throw new Error('用法：review-design.mjs advance <run-directory>')
  }
  const repositoryRoot = findRepositoryRoot(process.cwd())
  const run = loadRun(repositoryRoot, argumentsList[0])
  if (run.manifest.mode === 'fix_verification') {
    return advanceFixVerification(run, repositoryRoot)
  }
  if (
    ['FAILED', 'INVALIDATED', 'QUEUED', 'CLOSED'].includes(run.state.status)
  ) {
    throw new Error(`当前终态不能继续推进：${run.state.status}`)
  }
  const inputChange =
    changedInput(run.manifest, repositoryRoot) ??
    changedAuthorAnchor(run, repositoryRoot)
  if (inputChange) {
    const invalidated = transition(run.runDirectory, run.state, 'INVALIDATED', {
      invalidation_reason: inputChange,
      active_tasks: [],
    })
    return {
      status: invalidated.status,
      run_dir: run.runDirectory,
      tasks: [],
    }
  }
  const config = JSON.parse(readFileSync(configPath, 'utf8'))
  validateConfig(config)
  if (run.state.status === 'VERIFYING_AUTHOR_RESPONSE') {
    return advanceAuthorResponse(run, repositoryRoot, config)
  }
  if (run.state.status === 'PACKED') {
    if (run.state.active_tasks.length !== 1) {
      throw new Error('PACKED 状态必须且只能有一个 L1 任务')
    }
    const l1Task = loadTask(run.runDirectory, run.state.active_tasks[0])
    if (l1Task.stage !== 'self_consistency') {
      throw new Error('PACKED 状态的活动任务不是 L1')
    }
    const l1Response = readTaskResponse(l1Task)
    if (!l1Response) {
      return {
        status: run.state.status,
        run_dir: run.runDirectory,
        tasks: [],
        waiting_for: [l1Task.task_id],
      }
    }
    if (isInsufficientInput(l1Response.result)) {
      return failForInsufficientInput(
        run.runDirectory,
        run.state,
        l1Task,
        l1Response.result,
      )
    }
    const contractLedger = {
      contracts:
        run.manifest.version >= 4
          ? dedupeCanonical(l1Response.result.contracts)
          : l1Response.result.contracts,
    }
    writeJson(
      path.join(run.runDirectory, 'contract-ledger.json'),
      contractLedger,
    )
    writeJson(path.join(run.runDirectory, 'l1-candidates.json'), {
      candidates: l1Response.result.candidates,
    })
    const l1Layer = enforceCandidateLayer(
      l1Response.result.candidates,
      'self_consistency',
    )
    const preparedL1 = assignCandidateQueueTimes(
      prepareCandidates(
        l1Layer.accepted,
        run.manifest.documents,
        config.command_allowlist,
        run.manifest.version >= 9,
      ),
    )
    preparedL1.rejected.unshift(...l1Layer.rejected)
    writeJson(
      path.join(run.runDirectory, 'candidates.json'),
      preparedL1.accepted,
    )
    writeJson(
      path.join(run.runDirectory, 'rejected.json'),
      preparedL1.rejected,
    )
    writeJson(path.join(run.runDirectory, 'adversarial-results.json'), [])
    writeJson(path.join(run.runDirectory, 'evidence-cards.json'), [])
    const target = run.manifest.documents.find(
      (document) => document.role === 'target',
    )
    const authorities = run.manifest.documents.filter(
      (document) => document.role === 'authority',
    )
    const repositoryContexts = run.manifest.documents.filter(
      (document) => document.role === 'context',
    )
    let architecturePlan = null
    try {
      architecturePlan =
        run.manifest.version >= 7
          ? createArchitectureShardPlan({
              target,
              supportDocuments: [...authorities, ...repositoryContexts],
              contractLedger,
              maxInputBytes: config.architecture_max_input_bytes,
            })
          : null
    } catch (error) {
      if (
        !(error instanceof ReviewFailure) ||
        error.reasonCode !== 'INSUFFICIENT_INPUT'
      ) {
        throw error
      }
      writeJson(path.join(run.runDirectory, 'failure.json'), {
        failed_stage: error.stage,
        reason_code: error.reasonCode,
        message: error.message,
      })
      const failed = transition(run.runDirectory, run.state, 'FAILED', {
        active_tasks: [],
        failed_stage: error.stage,
        failure_reason_code: error.reasonCode,
      })
      return {
        status: failed.status,
        run_dir: run.runDirectory,
        tasks: [],
      }
    }
    if (architecturePlan?.mode === 'sharded') {
      writeJson(
        path.join(run.runDirectory, 'architecture-shard-plan.json'),
        architecturePlan,
      )
      writeJson(
        path.join(run.runDirectory, 'architecture-shard-results.json'),
        [],
      )
      const tasks = createArchitectureShardTasks({
        runDirectory: run.runDirectory,
        shards: architecturePlan.shards,
        startIndex: 0,
        config,
      })
      const taskAttempts = { ...run.state.task_attempts }
      for (const task of tasks) {
        taskAttempts[task.logical_id] = 1
      }
      const state = transition(run.runDirectory, run.state, 'SELF_CHECKED', {
        active_tasks: tasks.map((task) => task.task_id),
        task_attempts: taskAttempts,
        architecture_mode: 'sharded',
        next_architecture_shard_index: tasks.length,
      })
      return {
        status: state.status,
        run_dir: run.runDirectory,
        tasks,
      }
    }
    const l2Task = createNativeTask({
      runDirectory: run.runDirectory,
      stage: 'architecture',
      attempt: 1,
      modelConfig: config.models.architecture,
      roleFileName: 'architecture-role.md',
      schemaFileName: 'candidate-finding.schema.json',
      timeoutMs: config.timeouts_ms.architecture,
      responseGraceMs: config.timeouts_ms.response_grace,
      input:
        architecturePlan?.input ??
        {
          stage: 'architecture',
          target:
            run.manifest.version >= 4 ? projectTaskDocument(target) : target,
          authorities:
            run.manifest.version >= 4
              ? authorities.map(projectTaskDocument)
              : authorities,
          repository_contexts:
            run.manifest.version >= 4
              ? repositoryContexts.map(projectTaskDocument)
              : repositoryContexts,
          contract_ledger: contractLedger,
        },
    })
    const earlyCandidateLimit =
      run.manifest.version >= 4
        ? Math.max(0, config.max_parallel_subagents - 1)
        : 0
    const earlyCandidates = preparedL1.accepted
    const earlyTasks = createAdversarialBatch({
      candidates: earlyCandidates,
      limit: earlyCandidateLimit,
      runDirectory: run.runDirectory,
      manifest: run.manifest,
      contractLedger,
      config,
    })
    const tasks = [l2Task, ...earlyTasks]
    const taskAttempts = {
      ...run.state.task_attempts,
      architecture: 1,
    }
    for (const task of earlyTasks) {
      taskAttempts[task.logical_id] = 1
    }
    const state = transition(run.runDirectory, run.state, 'SELF_CHECKED', {
      active_tasks: tasks.map((task) => task.task_id),
      task_attempts: taskAttempts,
      next_adversarial_index: earlyTasks.length,
      dispatched_finding_ids: dispatchedFindingIds(run.state, earlyTasks),
    })
    return {
      status: state.status,
      run_dir: run.runDirectory,
      tasks,
    }
  }
  if (run.state.status === 'SELF_CHECKED') {
    const activeTasks = run.state.active_tasks.map((taskId) =>
      loadTask(run.runDirectory, taskId),
    )
    if (run.state.architecture_mode === 'sharded') {
      if (
        activeTasks.length === 0 ||
        activeTasks.some((task) => task.stage !== 'architecture_shard')
      ) {
        throw new Error('分片 SELF_CHECKED 状态必须只包含 L2 分片任务')
      }
      const completedTasks = activeTasks.filter((task) =>
        existsSync(task.response_path),
      )
      if (completedTasks.length === 0) {
        return {
          status: run.state.status,
          run_dir: run.runDirectory,
          tasks: [],
          waiting_for: activeTasks.map((task) => task.task_id),
        }
      }
      const taskResponses = completedTasks.map((task) => ({
        task,
        response: readTaskResponse(task),
      }))
      const insufficientTask = taskResponses.find(({ response }) =>
        isInsufficientInput(response.result),
      )
      if (insufficientTask) {
        return failForInsufficientInput(
          run.runDirectory,
          run.state,
          insufficientTask.task,
          insufficientTask.response.result,
        )
      }
      const shardResults = readJsonOr(
        path.join(run.runDirectory, 'architecture-shard-results.json'),
        [],
      )
      shardResults.push(
        ...taskResponses.map(({ task, response }) => ({
          logical_id: task.logical_id,
          contracts: response.result.contracts,
          candidates: response.result.candidates,
          cross_shard_signals: response.result.cross_shard_signals ?? [],
        })),
      )
      writeJson(
        path.join(run.runDirectory, 'architecture-shard-results.json'),
        shardResults,
      )
      const plan = JSON.parse(
        readFileSync(
          path.join(run.runDirectory, 'architecture-shard-plan.json'),
          'utf8',
        ),
      )
      const nextIndex = run.state.next_architecture_shard_index
      const pendingTasks = activeTasks.filter(
        (task) => !existsSync(task.response_path),
      )
      if (nextIndex < plan.shards.length || pendingTasks.length > 0) {
        const tasks = createArchitectureShardTasks({
          runDirectory: run.runDirectory,
          shards: plan.shards,
          startIndex: nextIndex,
          config,
          limit: Math.max(
            0,
            config.max_parallel_subagents - pendingTasks.length,
          ),
        })
        const taskAttempts = { ...run.state.task_attempts }
        for (const task of tasks) {
          taskAttempts[task.logical_id] = 1
        }
        const state = updateState(run.runDirectory, run.state, {
          active_tasks: [
            ...pendingTasks.map((task) => task.task_id),
            ...tasks.map((task) => task.task_id),
          ],
          task_attempts: taskAttempts,
          next_architecture_shard_index: nextIndex + tasks.length,
        })
        return {
          status: state.status,
          run_dir: run.runDirectory,
          tasks,
        }
      }
      const mergeSignals = crossShardMergeSignals(
        plan,
        shardResults,
        run.manifest,
      )
      updateReviewMetric(run.runDirectory, {
        architecture_shards: plan.shards.length,
        architecture_shard_candidates: shardResults.reduce(
          (total, result) => total + result.candidates.length,
          0,
        ),
        cross_shard_signals_reported: shardResults.reduce(
          (total, result) =>
            total + (result.cross_shard_signals?.length ?? 0),
          0,
        ),
        cross_shard_signals_valid: mergeSignals.length,
        architecture_merge_triggered: mergeSignals.length > 0,
      })
      if (mergeSignals.length === 0) {
        return proceedFromArchitectureCandidates({
          repositoryRoot,
          run: {
            ...run,
            state: updateState(run.runDirectory, run.state, {
              active_tasks: [],
            }),
          },
          config,
          architectureCandidates: shardResults.flatMap(
            (result) => result.candidates,
          ),
        })
      }
      const contractLedger = JSON.parse(
        readFileSync(
          path.join(run.runDirectory, 'contract-ledger.json'),
          'utf8',
        ),
      )
      const mergeTask = createNativeTask({
        runDirectory: run.runDirectory,
        stage: 'architecture_merge',
        attempt: 1,
        modelConfig: config.models.architecture,
        roleFileName: 'architecture-merge-role.md',
        schemaFileName: 'candidate-finding.schema.json',
        timeoutMs: config.timeouts_ms.architecture_merge,
        responseGraceMs: config.timeouts_ms.response_grace,
        input: {
          stage: 'architecture_merge',
          target_contract_ledger: contractLedger,
          architecture_contracts: {
            contracts: dedupeCanonical(
              shardResults.flatMap((result) => result.contracts),
            ),
          },
          cross_shard_signals: mergeSignals,
          shard_results: shardResults,
        },
      })
      const state = transition(
        run.runDirectory,
        run.state,
        'ARCHITECTURE_SHARDED',
        {
          active_tasks: [mergeTask.task_id],
          task_attempts: {
            ...run.state.task_attempts,
            architecture_merge: 1,
          },
        },
      )
      return {
        status: state.status,
        run_dir: run.runDirectory,
        tasks: [mergeTask],
      }
    }
    const l2Tasks = activeTasks.filter((task) => task.stage === 'architecture')
    const earlyAdversarialTasks = activeTasks.filter(
      (task) => task.stage === 'adversarial',
    )
    if (
      l2Tasks.length !== 1 ||
      activeTasks.length !== l2Tasks.length + earlyAdversarialTasks.length
    ) {
      throw new Error('SELF_CHECKED 状态必须包含一个 L2 和零到多个 L3 任务')
    }
    const completedTasks = activeTasks.filter((task) =>
      existsSync(task.response_path),
    )
    if (completedTasks.length === 0) {
      return {
        status: run.state.status,
        run_dir: run.runDirectory,
        tasks: [],
        waiting_for: activeTasks.map((task) => task.task_id),
      }
    }
    const taskResponses = completedTasks.map((task) => ({
      task,
      response: readTaskResponse(task),
    }))
    const insufficientArchitectureTask = taskResponses.find(
      ({ task, response }) =>
        task.stage === 'architecture' &&
        isInsufficientInput(response.result),
    )
    if (insufficientArchitectureTask) {
      return failForInsufficientInput(
        run.runDirectory,
        run.state,
        insufficientArchitectureTask.task,
        insufficientArchitectureTask.response.result,
      )
    }
    const l2TaskResponse = taskResponses.find(
      ({ task }) => task.stage === 'architecture',
    )
    const l1Candidates = JSON.parse(
      readFileSync(path.join(run.runDirectory, 'l1-candidates.json'), 'utf8'),
    )
    const contractLedger = JSON.parse(
      readFileSync(path.join(run.runDirectory, 'contract-ledger.json'), 'utf8'),
    )
    const l1Layer = enforceCandidateLayer(
      l1Candidates.candidates,
      'self_consistency',
    )
    const completedEarlyResponses = taskResponses.filter(
      ({ task }) => task.stage === 'adversarial',
    )
    const pendingTasks = activeTasks.filter(
      (task) => !existsSync(task.response_path),
    )
    if (!l2TaskResponse) {
      const preparedL1 = JSON.parse(
        readFileSync(path.join(run.runDirectory, 'candidates.json'), 'utf8'),
      )
      const recovered = recoverAdversarialInsufficient({
        taskResponses: completedEarlyResponses,
        preparedCandidates: preparedL1,
        runDirectory: run.runDirectory,
        manifest: run.manifest,
        contractLedger,
        config,
      })
      const adversarialResults = readJsonOr(
        path.join(run.runDirectory, 'adversarial-results.json'),
        [],
      )
      const rejected = readJsonOr(
        path.join(run.runDirectory, 'rejected.json'),
        [],
      )
      const evidenceCards = readJsonOr(
        path.join(run.runDirectory, 'evidence-cards.json'),
        [],
      )
      consumeAdversarialResponses({
        taskResponses: recovered.consumable,
        preparedCandidates: preparedL1,
        documents: run.manifest.documents,
        commandAllowlist: config.command_allowlist,
        adversarialResults,
        rejected,
        evidenceCards,
      })
      recordExhaustedAdversarialEvidence({
        exhausted: recovered.exhausted,
        adversarialResults,
        rejected,
      })
      writeJson(
        path.join(run.runDirectory, 'adversarial-results.json'),
        adversarialResults,
      )
      writeJson(path.join(run.runDirectory, 'rejected.json'), rejected)
      writeJson(
        path.join(run.runDirectory, 'evidence-cards.json'),
        evidenceCards,
      )
      const availableSlots = Math.max(
        0,
        config.max_parallel_subagents -
          pendingTasks.length -
          recovered.retryTasks.length,
      )
      const nextIndex = run.state.next_adversarial_index
      const freshTasks = createAdversarialBatch({
        candidates: pendingAdversarialCandidates(run, preparedL1),
        limit: availableSlots,
        runDirectory: run.runDirectory,
        manifest: run.manifest,
        contractLedger,
        config,
      })
      const tasks = [...recovered.retryTasks, ...freshTasks]
      const taskAttempts = { ...run.state.task_attempts }
      for (const task of tasks) {
        taskAttempts[task.logical_id] = task.attempt
      }
      const state = updateState(run.runDirectory, run.state, {
        active_tasks: [
          ...pendingTasks.map((task) => task.task_id),
          ...tasks.map((task) => task.task_id),
        ],
        task_attempts: taskAttempts,
        next_adversarial_index: nextIndex + freshTasks.length,
        dispatched_finding_ids: dispatchedFindingIds(run.state, freshTasks),
      })
      return {
        status: state.status,
        run_dir: run.runDirectory,
        tasks,
        ...(recovered.retryTasks.length > 0
          ? { retry_reason: 'EVIDENCE_EXPANDED' }
          : {}),
        waiting_for: pendingTasks.map((task) => task.task_id),
      }
    }
    const l2Layer = enforceCandidateLayer(
      l2TaskResponse.response.result.candidates,
      'architecture',
    )
    const prepared = assignCandidateQueueTimes(
      prepareCandidates(
        [...l1Layer.accepted, ...l2Layer.accepted],
        run.manifest.documents,
        config.command_allowlist,
        run.manifest.version >= 9,
      ),
      JSON.parse(
        readFileSync(path.join(run.runDirectory, 'candidates.json'), 'utf8'),
      ),
    )
    prepared.rejected.unshift(...l1Layer.rejected, ...l2Layer.rejected)
    updateReviewMetric(run.runDirectory, {
      candidates_before_gate:
        l1Candidates.candidates.length +
        l2TaskResponse.response.result.candidates.length,
      candidates_after_gate: prepared.accepted.length,
      candidates_rejected_before_l3: prepared.rejected.length,
    })
    writeJson(path.join(run.runDirectory, 'candidates.json'), prepared.accepted)
    const expectedEarlyIds = new Set(
      run.manifest.version >= 10
        ? run.state.dispatched_finding_ids
        : prepared.accepted.slice(0, run.state.next_adversarial_index)
            .map((candidateItem) => candidateItem.finding_id),
    )
    const actualEarlyIds = completedEarlyResponses.flatMap(({ task }) => adversarialTaskIds(task))
    if (actualEarlyIds.some((findingId) => !expectedEarlyIds.has(findingId))) {
      throw new Error('提前启动的 L3 候选与合并候选前缀不一致')
    }
    const recoveredEarly = recoverAdversarialInsufficient({
      taskResponses: completedEarlyResponses,
      preparedCandidates: prepared.accepted,
      runDirectory: run.runDirectory,
      manifest: run.manifest,
      contractLedger,
      config,
    })
    const adversarialResults = readJsonOr(
      path.join(run.runDirectory, 'adversarial-results.json'),
      [],
    )
    const rejected = dedupeCanonical([
      ...readJsonOr(path.join(run.runDirectory, 'rejected.json'), []),
      ...prepared.rejected,
    ])
    const evidenceCards = readJsonOr(
      path.join(run.runDirectory, 'evidence-cards.json'),
      [],
    )
    consumeAdversarialResponses({
      taskResponses: recoveredEarly.consumable,
      preparedCandidates: prepared.accepted,
      documents: run.manifest.documents,
      commandAllowlist: config.command_allowlist,
      adversarialResults,
      rejected,
      evidenceCards,
    })
    recordExhaustedAdversarialEvidence({
      exhausted: recoveredEarly.exhausted,
      adversarialResults,
      rejected,
    })
    writeJson(
      path.join(run.runDirectory, 'adversarial-results.json'),
      adversarialResults,
    )
    writeJson(path.join(run.runDirectory, 'rejected.json'), rejected)
    writeJson(path.join(run.runDirectory, 'evidence-cards.json'), evidenceCards)

    const nextIndex = run.state.next_adversarial_index
    const stillPending = pendingTasks.filter(
      (task) => task.stage === 'adversarial',
    )
    const availableSlots = Math.max(
      0,
      config.max_parallel_subagents -
        stillPending.length -
        recoveredEarly.retryTasks.length,
    )
    const nextCandidates = pendingAdversarialCandidates(run, prepared.accepted)
    const freshTasks = createAdversarialBatch({
      candidates: nextCandidates,
      limit: availableSlots,
      runDirectory: run.runDirectory,
      manifest: run.manifest,
      contractLedger,
      config,
    })
    const tasks = [...recoveredEarly.retryTasks, ...freshTasks]
    const taskAttempts = {
      ...run.state.task_attempts,
    }
    for (const task of tasks) {
      taskAttempts[task.logical_id] = task.attempt
    }
    const awaitingChallenges = transition(
      run.runDirectory,
      run.state,
      'ARCHITECTURE_CHECKED',
      {
        active_tasks: [
          ...stillPending.map((task) => task.task_id),
          ...tasks.map((task) => task.task_id),
        ],
        task_attempts: taskAttempts,
        next_adversarial_index: nextIndex + freshTasks.length,
        dispatched_finding_ids: dispatchedFindingIds(run.state, freshTasks),
      },
    )
    if (stillPending.length === 0 && tasks.length === 0) {
      return finishReview({
        repositoryRoot,
        runDirectory: run.runDirectory,
        state: awaitingChallenges,
        config,
        adversarialResults,
        rejected,
        evidenceCards,
      })
    }
    return {
      status: awaitingChallenges.status,
      run_dir: run.runDirectory,
      tasks,
      ...(recoveredEarly.retryTasks.length > 0
        ? { retry_reason: 'EVIDENCE_EXPANDED' }
        : {}),
      waiting_for: stillPending.map((task) => task.task_id),
    }
  }
  if (run.state.status === 'ARCHITECTURE_SHARDED') {
    if (run.state.active_tasks.length !== 1) {
      throw new Error('ARCHITECTURE_SHARDED 状态必须包含一个合并任务')
    }
    const mergeTask = loadTask(
      run.runDirectory,
      run.state.active_tasks[0],
    )
    if (mergeTask.stage !== 'architecture_merge') {
      throw new Error('ARCHITECTURE_SHARDED 活动任务不是架构合并任务')
    }
    const mergeResponse = readTaskResponse(mergeTask)
    if (!mergeResponse) {
      return {
        status: run.state.status,
        run_dir: run.runDirectory,
        tasks: [],
        waiting_for: [mergeTask.task_id],
      }
    }
    if (isInsufficientInput(mergeResponse.result)) {
      return failForInsufficientInput(
        run.runDirectory,
        run.state,
        mergeTask,
        mergeResponse.result,
      )
    }
    const shardResults = JSON.parse(
      readFileSync(
        path.join(run.runDirectory, 'architecture-shard-results.json'),
        'utf8',
      ),
    )
    const shardCandidateFingerprints = new Set(
      shardResults
        .flatMap((result) => result.candidates)
        .map((candidate) =>
          JSON.stringify(findingIdentity(candidate).fingerprint),
        ),
    )
    updateReviewMetric(run.runDirectory, {
      architecture_merge_candidates: mergeResponse.result.candidates.length,
      architecture_merge_unique_candidates:
        mergeResponse.result.candidates.filter(
          (candidate) =>
            !shardCandidateFingerprints.has(
              JSON.stringify(findingIdentity(candidate).fingerprint),
            ),
        ).length,
    })
    return proceedFromArchitectureCandidates({
      repositoryRoot,
      run,
      config,
      architectureCandidates: [
        ...shardResults.flatMap((result) => result.candidates),
        ...mergeResponse.result.candidates,
      ],
    })
  }
  if (run.state.status === 'ARCHITECTURE_CHECKED') {
    const activeTasks = run.state.active_tasks.map((taskId) =>
      loadTask(run.runDirectory, taskId),
    )
    const completedTasks = activeTasks.filter((task) =>
      existsSync(task.response_path),
    )
    if (completedTasks.length === 0) {
      return {
        status: run.state.status,
        run_dir: run.runDirectory,
        tasks: [],
        waiting_for: activeTasks.map((task) => task.task_id),
      }
    }
    for (const task of activeTasks) {
      if (task.stage !== 'adversarial') {
        throw new Error(
          `ARCHITECTURE_CHECKED 状态包含非 L3 任务：${task.task_id}`,
        )
      }
    }
    const taskResponses = completedTasks.map((task) => ({
      task,
      response: readTaskResponse(task),
    }))
    const preparedCandidates = JSON.parse(
      readFileSync(path.join(run.runDirectory, 'candidates.json'), 'utf8'),
    )
    const contractLedger = JSON.parse(
      readFileSync(path.join(run.runDirectory, 'contract-ledger.json'), 'utf8'),
    )
    const adversarialResults = readJsonOr(
      path.join(run.runDirectory, 'adversarial-results.json'),
      [],
    )
    const rejected = readJsonOr(
      path.join(run.runDirectory, 'rejected.json'),
      [],
    )
    const evidenceCards = readJsonOr(
      path.join(run.runDirectory, 'evidence-cards.json'),
      [],
    )
    const recovered = recoverAdversarialInsufficient({
      taskResponses,
      preparedCandidates,
      runDirectory: run.runDirectory,
      manifest: run.manifest,
      contractLedger,
      config,
    })
    consumeAdversarialResponses({
      taskResponses: recovered.consumable,
      preparedCandidates,
      documents: run.manifest.documents,
      commandAllowlist: config.command_allowlist,
      adversarialResults,
      rejected,
      evidenceCards,
    })
    recordExhaustedAdversarialEvidence({
      exhausted: recovered.exhausted,
      adversarialResults,
      rejected,
    })
    writeJson(
      path.join(run.runDirectory, 'adversarial-results.json'),
      adversarialResults,
    )
    writeJson(path.join(run.runDirectory, 'rejected.json'), rejected)
    writeJson(path.join(run.runDirectory, 'evidence-cards.json'), evidenceCards)

    const nextIndex = run.state.next_adversarial_index
    const pendingTasks = activeTasks.filter(
      (task) => !existsSync(task.response_path),
    )
    const availableSlots = Math.max(
      0,
      config.max_parallel_subagents -
        pendingTasks.length -
        recovered.retryTasks.length,
    )
    const nextCandidates = pendingAdversarialCandidates(run, preparedCandidates)
    const freshTasks = createAdversarialBatch({
      candidates: nextCandidates,
      limit: availableSlots,
      runDirectory: run.runDirectory,
      manifest: run.manifest,
      contractLedger,
      config,
    })
    const tasks = [...recovered.retryTasks, ...freshTasks]
    if (pendingTasks.length > 0 || tasks.length > 0) {
      const taskAttempts = {
        ...run.state.task_attempts,
      }
      for (const task of tasks) {
        taskAttempts[task.logical_id] = task.attempt
      }
      const state = updateState(run.runDirectory, run.state, {
        active_tasks: [
          ...pendingTasks.map((task) => task.task_id),
          ...tasks.map((task) => task.task_id),
        ],
        task_attempts: taskAttempts,
        next_adversarial_index: nextIndex + freshTasks.length,
        dispatched_finding_ids: dispatchedFindingIds(run.state, freshTasks),
      })
      return {
        status: state.status,
        run_dir: run.runDirectory,
        tasks,
        ...(recovered.retryTasks.length > 0
          ? { retry_reason: 'EVIDENCE_EXPANDED' }
          : {}),
        waiting_for: pendingTasks.map((task) => task.task_id),
      }
    }
    updateReviewMetric(run.runDirectory, {
      l3_candidates: preparedCandidates.length,
      l3_refuted: rejected.filter(
        (item) => item.reason_code === 'REFUTED_BY_COUNTEREXAMPLE',
      ).length,
      l3_insufficient: rejected.filter(
        (item) => item.reason_code === 'INCOMPLETE_CHALLENGE_EVIDENCE',
      ).length,
      l3_survived: evidenceCards.length,
    })
    return finishReview({
      repositoryRoot,
      runDirectory: run.runDirectory,
      state: run.state,
      config,
      adversarialResults,
      rejected,
      evidenceCards,
    })
  }
  throw new Error(`尚未实现的推进阶段：${run.state.status}`)
}

function retryNativeTask(
  runDirectory,
  task,
  config,
  validationMessage,
  manifestVersion,
) {
  const stageSettings = {
    self_consistency: {
      modelConfig: config.models.self_consistency,
      roleFileName: 'self-consistency-role.md',
      schemaFileName: 'self-consistency-result.schema.json',
      timeoutMs: config.timeouts_ms.self_consistency,
      responseGraceMs: config.timeouts_ms.response_grace,
    },
    architecture: {
      modelConfig: config.models.architecture,
      roleFileName: 'architecture-role.md',
      schemaFileName: 'candidate-finding.schema.json',
      timeoutMs: config.timeouts_ms.architecture,
      responseGraceMs: config.timeouts_ms.response_grace,
    },
    architecture_shard: {
      modelConfig: config.models.architecture,
      roleFileName: 'architecture-shard-role.md',
      schemaFileName: 'architecture-shard-result.schema.json',
      timeoutMs: config.timeouts_ms.architecture,
      responseGraceMs: config.timeouts_ms.response_grace,
    },
    architecture_merge: {
      modelConfig: config.models.architecture,
      roleFileName: 'architecture-merge-role.md',
      schemaFileName: 'candidate-finding.schema.json',
      timeoutMs: config.timeouts_ms.architecture_merge,
      responseGraceMs: config.timeouts_ms.response_grace,
    },
    adversarial: {
      modelConfig: config.models.adversarial,
      roleFileName:
        manifestVersion >= 5
          ? 'adversarial-role.md'
          : 'adversarial-role-legacy.md',
      schemaFileName:
        manifestVersion >= 5
          ? 'adversarial-result.schema.json'
          : 'adversarial-result-legacy.schema.json',
      timeoutMs: config.timeouts_ms.adversarial,
      responseGraceMs: config.timeouts_ms.response_grace,
    },
    fix_verification: {
      modelConfig: config.models.self_consistency,
      roleFileName: 'fix-verification-role.md',
      schemaFileName: 'fix-verification-result.schema.json',
      timeoutMs: config.timeouts_ms.fix_verification,
      responseGraceMs: config.timeouts_ms.response_grace,
    },
    architecture_fix_verification: {
      modelConfig: config.models.architecture,
      roleFileName: 'architecture-fix-verification-role.md',
      schemaFileName: 'fix-verification-result.schema.json',
      timeoutMs: config.timeouts_ms.fix_verification,
      responseGraceMs: config.timeouts_ms.response_grace,
    },
    expanded_fix_verification: {
      modelConfig: config.models.architecture,
      roleFileName: 'expanded-fix-verification-role.md',
      schemaFileName: 'expanded-fix-verification-result.schema.json',
      timeoutMs: config.timeouts_ms.fix_verification,
      responseGraceMs: config.timeouts_ms.response_grace,
    },
    author_rebuttal: {
      modelConfig: config.models.adversarial,
      roleFileName: 'author-rebuttal-role.md',
      schemaFileName: 'author-rebuttal-result.schema.json',
      timeoutMs: config.timeouts_ms.adversarial,
      responseGraceMs: config.timeouts_ms.response_grace,
    },
  }
  const settings = stageSettings[task.stage]
  if (!settings) {
    throw new Error(`未知任务阶段：${task.stage}`)
  }
  const input = JSON.parse(
    readFileSync(path.join(task.task_path, 'input.json'), 'utf8'),
  )
  return createNativeTask({
    runDirectory,
    stage: task.stage,
    attempt: task.attempt + 1,
    logicalId: task.logical_id,
    input,
    retryMessage: `上一次独立响应未通过确定性校验：${validationMessage}。重新执行任务，不复用上次答案。`,
    ...settings,
    resultSchema: readJsonOr(
      path.join(task.task_path, 'output.schema.json'), {},
    ).properties.result,
    instructionsText: readFileSync(
      path.join(task.task_path, 'instructions.md'), 'utf8',
    ),
  })
}

function advanceReview(argumentsList) {
  try {
    return advanceReviewOnce(argumentsList)
  } catch (error) {
    if (
      !(error instanceof ReviewFailure) ||
      error.reasonCode !== 'MODEL_OUTPUT_INVALID' ||
      argumentsList.length !== 1
    ) {
      throw error
    }
    const repositoryRoot = findRepositoryRoot(process.cwd())
    const run = loadRun(repositoryRoot, argumentsList[0])
    const taskId = error.taskId
    if (!taskId || !run.state.active_tasks.includes(taskId)) {
      throw error
    }
    const task = loadTask(run.runDirectory, taskId)
    if (task.attempt >= 2) {
      writeJson(path.join(run.runDirectory, 'failure.json'), {
        failed_stage: error.stage,
        reason_code: error.reasonCode,
        message: error.message,
        task_id: task.task_id,
      })
      transition(run.runDirectory, run.state, 'FAILED', {
        active_tasks: [],
        failed_stage: error.stage,
        failure_reason_code: error.reasonCode,
      })
      throw error
    }
    renameSync(
      task.response_path,
      path.join(task.task_path, 'response.invalid.json'),
    )
    const config = JSON.parse(readFileSync(configPath, 'utf8'))
    validateConfig(config)
    const retryTask = retryNativeTask(
      run.runDirectory,
      task,
      config,
      error.message,
      run.manifest.version,
    )
    const activeTasks = run.state.active_tasks.map((activeTaskId) =>
      activeTaskId === task.task_id ? retryTask.task_id : activeTaskId,
    )
    const state = updateState(run.runDirectory, run.state, {
      active_tasks: activeTasks,
      task_attempts: {
        ...run.state.task_attempts,
        [task.logical_id]: retryTask.attempt,
      },
    })
    return {
      status: state.status,
      run_dir: run.runDirectory,
      tasks: [retryTask],
      retry_reason: 'MODEL_OUTPUT_INVALID',
    }
  }
}

function failTask(argumentsList) {
  if (
    argumentsList.length !== 5 ||
    argumentsList[1] !== '--task' ||
    argumentsList[3] !== '--message'
  ) {
    throw new Error(
      '用法：review-design.mjs fail-task <run-directory> --task <task-id> --message <diagnostic>',
    )
  }
  const [requestedRunDirectory, , taskId, , message] = argumentsList
  if (message.trim().length === 0) {
    throw new Error('--message 不能为空')
  }
  const repositoryRoot = findRepositoryRoot(process.cwd())
  const run = loadRun(repositoryRoot, requestedRunDirectory)
  if (
    [
      'FAILED',
      'INVALIDATED',
      'QUEUED',
      'CLOSED',
      'FIXES_VERIFIED',
      'FIXES_INCOMPLETE',
      'FULL_REVIEW_REQUIRED',
    ].includes(run.state.status)
  ) {
    throw new Error(`当前终态不能记录任务失败：${run.state.status}`)
  }
  if (!run.state.active_tasks.includes(taskId)) {
    throw new Error(`任务不是当前活动任务：${taskId}`)
  }
  const task = loadTask(run.runDirectory, taskId)
  if (existsSync(task.response_path)) {
    return {
      status: run.state.status,
      run_dir: run.runDirectory,
      tasks: [],
      response_available: true,
    }
  }
  const diagnostic = message.trim().slice(0, 4000)
  writeJson(path.join(run.runDirectory, 'failure.json'), {
    failed_stage: task.stage,
    reason_code: 'INFRASTRUCTURE_FAILURE',
    message: diagnostic,
    task_id: task.task_id,
  })
  const state = transition(run.runDirectory, run.state, 'FAILED', {
    active_tasks: [],
    failed_stage: task.stage,
    failure_reason_code: 'INFRASTRUCTURE_FAILURE',
  })
  return {
    status: state.status,
    run_dir: run.runDirectory,
    tasks: [],
  }
}

function automaticRejection(findingId, reasonCode, details) {
  const rejection = {
    finding_id: findingId,
    decision_source: 'automatic',
    reason_code: reasonCode,
    details,
  }
  assertSchema(rejection, 'rejection-record.schema.json', '自动拒绝记录')
  return rejection
}

function enforceCandidateLayer(candidates, expectedLayer) {
  const accepted = []
  const rejected = []
  for (const candidate of candidates) {
    if (candidate.layer === expectedLayer) {
      accepted.push(candidate)
      continue
    }
    rejected.push(
      automaticRejection(
        findingIdentity(candidate).findingId,
        'OUT_OF_SCOPE_OPINION',
        `候选由错误层级提交：期望 ${expectedLayer}，实际 ${candidate.layer}`,
      ),
    )
  }
  return { accepted, rejected }
}

function prepareCandidates(
  rawCandidates,
  documents,
  commandAllowlist,
  requireEvidenceSections = false,
) {
  const accepted = []
  const rejected = []
  const fingerprints = new Set()
  const documentsByPath = new Map(
    documents.map((document) => [document.path, document]),
  )

  for (const candidate of rawCandidates) {
    const identity = findingIdentity(candidate)
    const document = documentsByPath.get(candidate.contract.source)
    if (!document) {
      rejected.push(
        automaticRejection(
          identity.findingId,
          'REFERENCE_NOT_IN_PACK',
          `引用文件不在 Context Pack：${candidate.contract.source}`,
        ),
      )
      continue
    }
    if (document.role === 'context') {
      rejected.push(
        automaticRejection(
          identity.findingId,
          'NO_PROJECT_CONTRACT',
          `观察性仓库上下文不能作为正式契约来源：${candidate.contract.source}`,
        ),
      )
      continue
    }
    const sections = document.sections.filter(
      (item) => item.heading === candidate.contract.heading,
    )
    if (sections.length === 0) {
      rejected.push(
        automaticRejection(
          identity.findingId,
          'REFERENCE_NOT_IN_PACK',
          `引用章节不在 Context Pack：${candidate.contract.heading}`,
        ),
      )
      continue
    }
    const section = sections.find((item) =>
      item.content.includes(candidate.contract.quote),
    )
    if (!section) {
      rejected.push(
        automaticRejection(
          identity.findingId,
          'QUOTE_MISMATCH',
          '契约原文无法在引用章节中逐字匹配',
        ),
      )
      continue
    }
    if (
      candidate.verification.mode === 'executable' &&
      !commandAllowlist.includes(candidate.verification.procedure)
    ) {
      rejected.push(
        automaticRejection(
          identity.findingId,
          'COMMAND_NOT_ALLOWLISTED',
          '验证命令与 review.config.json 白名单不完全匹配',
        ),
      )
      continue
    }
    const evidenceSections = []
    let invalidEvidenceSection = null
    for (const reference of candidate.evidence_sections ?? []) {
      const evidenceDocument = documentsByPath.get(reference.source)
      const matchingSections = evidenceDocument?.sections.filter(
        (section) => section.heading === reference.heading,
      ) ?? []
      if (matchingSections.length !== 1) {
        invalidEvidenceSection = `${reference.source} · ${reference.heading}`
        break
      }
      evidenceSections.push({
        source: evidenceDocument.path,
        heading: matchingSections[0].heading,
        level: matchingSections[0].level,
        sha256: matchingSections[0].sha256,
      })
    }
    const targetEvidenceSections = evidenceSections.filter(
      (reference) => documentsByPath.get(reference.source)?.role === 'target',
    )
    if (
      invalidEvidenceSection ||
      (requireEvidenceSections && targetEvidenceSections.length === 0)
    ) {
      rejected.push(
        automaticRejection(
          identity.findingId,
          'REFERENCE_NOT_IN_PACK',
          invalidEvidenceSection
            ? `证据章节不唯一或不在 Context Pack：${invalidEvidenceSection}`
            : 'Manifest v9 候选没有声明可关闭违反路径的目标文档章节',
        ),
      )
      continue
    }
    const fingerprintKey = JSON.stringify(identity.fingerprint)
    if (fingerprints.has(fingerprintKey)) {
      rejected.push(
        automaticRejection(
          identity.findingId,
          'EXACT_DUPLICATE',
          '同一运行中已存在完全相同的确定性指纹',
        ),
      )
      continue
    }
    fingerprints.add(fingerprintKey)
    accepted.push({
      finding_id: identity.findingId,
      queue_ready_at: null,
      quote_hash: identity.quoteHash,
      cited_section: {
        source: document.path,
        heading: section.heading,
        sha256: section.sha256,
      },
      ...(targetEvidenceSections.length > 0
        ? {
            repair_scope: {
              target: documents.find((item) => item.role === 'target').path,
              headings: targetEvidenceSections.map((reference) => ({
                heading: reference.heading,
                level: reference.level,
                sha256: reference.sha256,
              })),
            },
          }
        : {}),
      candidate,
    })
  }
  return { accepted, rejected }
}

function assignCandidateQueueTimes(prepared, previousCandidates = []) {
  const previous = new Map(
    previousCandidates.map((item) => [item.finding_id, item.queue_ready_at]),
  )
  const readyAt = new Date().toISOString()
  for (const item of prepared.accepted) {
    item.queue_ready_at = previous.get(item.finding_id) ?? readyAt
  }
  return prepared
}

function createRunId() {
  const timestamp = new Date().toISOString().replaceAll(/[-:.TZ]/g, '')
  return `${timestamp}-${randomUUID().slice(0, 8)}`
}

function sameCandidateSubject(originalCandidate, refinedCandidate) {
  return (
    originalCandidate.layer === refinedCandidate.layer &&
    JSON.stringify(canonicalize(originalCandidate.contract)) ===
      JSON.stringify(canonicalize(refinedCandidate.contract))
  )
}

function createEvidenceCard(
  preparedCandidate,
  adversarialResult,
  documents,
  commandAllowlist,
) {
  let refinedCandidate
  if (adversarialResult.refined_finding) {
    refinedCandidate = adversarialResult.refined_finding
    if (!sameCandidateSubject(preparedCandidate.candidate, refinedCandidate)) {
      return {
        rejection: automaticRejection(
          preparedCandidate.finding_id,
          'INCOMPLETE_CHALLENGE_EVIDENCE',
          'L3 改变了候选来源层或契约引用',
        ),
      }
    }
  } else {
    refinedCandidate = {
      ...preparedCandidate.candidate,
      ...(adversarialResult.refinement ?? {}),
    }
  }
  const refined = prepareCandidates(
    [refinedCandidate],
    documents,
    commandAllowlist,
    preparedCandidate.repair_scope !== undefined,
  )
  if (refined.accepted.length !== 1) {
    return {
      rejection: refined.rejected[0],
    }
  }
  const preparedRefinedCandidate = refined.accepted[0]
  const card = {
    finding_id: preparedRefinedCandidate.finding_id,
    layer: refinedCandidate.layer,
    claim: refinedCandidate.claim,
    ...(refinedCandidate.evidence_sections
      ? { evidence_sections: refinedCandidate.evidence_sections }
      : {}),
    ...(preparedRefinedCandidate.repair_scope
      ? { repair_scope: preparedRefinedCandidate.repair_scope }
      : {}),
    contract: {
      ...refinedCandidate.contract,
      quote_hash: preparedRefinedCandidate.quote_hash,
    },
    trigger: refinedCandidate.trigger,
    violation: refinedCandidate.violation,
    verification: refinedCandidate.verification,
    falsification: {
      attempt: adversarialResult.falsification.attempt,
      remaining_evidence: adversarialResult.falsification.remaining_evidence,
    },
  }
  assertSchema(card, 'evidence-card.schema.json', 'Evidence Card')
  return { card }
}

function sortEvidenceCards(cards) {
  return [...cards].sort((left, right) => {
    const leftKey = [
      left.contract.source,
      left.contract.heading,
      left.contract.quote_hash,
      left.finding_id,
    ].join('\u0000')
    const rightKey = [
      right.contract.source,
      right.contract.heading,
      right.contract.quote_hash,
      right.finding_id,
    ].join('\u0000')
    return leftKey.localeCompare(rightKey)
  })
}

function executeAllowlistedVerifications(cards, config, repositoryRoot) {
  return cards
    .filter((card) => card.verification.mode === 'executable')
    .map((card) => {
      const command = card.verification.procedure
      if (!config.command_allowlist.includes(command)) {
        throw new ReviewFailure(
          'deterministic_gate',
          'INFRASTRUCTURE_FAILURE',
          `执行前白名单复核失败：${command}`,
        )
      }
      const result = spawnSync('/bin/sh', ['-lc', command], {
        cwd: repositoryRoot,
        encoding: 'utf8',
        timeout: config.timeouts_ms.command,
        env: {
          LANG: 'C',
          PATH: process.env.PATH ?? '',
        },
      })
      if (result.error || result.status === null) {
        throw new ReviewFailure(
          'deterministic_gate',
          'INFRASTRUCTURE_FAILURE',
          result.error?.message ?? `验证命令被信号终止：${result.signal}`,
        )
      }
      const stdout = result.stdout ?? ''
      const stderr = result.stderr ?? ''
      return {
        finding_id: card.finding_id,
        command,
        exit_code: result.status,
        stdout_sha256: sha256(stdout),
        stdout_length: Buffer.byteLength(stdout),
        stderr_sha256: sha256(stderr),
        stderr_length: Buffer.byteLength(stderr),
      }
    })
}

function findingBody(card, number) {
  const initialState = card.trigger.initial_state
    .map((item) => `  - ${item}`)
    .join('\n')
  const steps = card.trigger.steps
    .map(
      (step, stepIndex) =>
        `  ${stepIndex + 1}. ${step.actor}：${step.action} → ${step.result}`,
    )
    .join('\n')
  const repairScope = card.repair_scope
    ? card.repair_scope.headings.map((item) => item.heading).join('、')
    : '未声明（旧版证据将保守要求全量复核）'
  return [
    `## 发现 ${number}`,
    '',
    `<!-- finding_id: ${card.finding_id} -->`,
    '',
    `结论：${card.claim}`,
    '',
    `契约来源：${card.contract.source} · ${card.contract.heading}`,
    '',
    `契约原文：${card.contract.quote}`,
    '',
    `修复范围：${card.repair_scope?.target ?? '未声明'} · ${repairScope}`,
    '',
    '初始状态：',
    initialState,
    '',
    '触发步骤：',
    steps,
    '',
    `推导结果：${card.trigger.derived_outcome}`,
    '',
    `契约违反：期望「${card.violation.expected}」，实际「${card.violation.actual}」`,
    '',
    `对抗检查：尝试「${card.falsification.attempt}」；仍有证据「${card.falsification.remaining_evidence}」`,
    '',
    `验证方法与 Oracle：${card.verification.procedure}；成立标志为「${card.verification.oracle}」`,
  ].join('\n')
}

function renderAuthorResponseRequest(cards, targetPath) {
  return [
    '# 设计评审作者答辩',
    '',
    `目标文档：${targetPath}`,
    '',
    '请一次性处理下面全部发现。此阶段不要修改设计文档。',
    '',
    '对每条发现只能选择：',
    '',
    '- `acknowledge`：确认该问题真实。',
    '- `counterevidence`：提供能打断违反路径的文件、标题与原文锚点。',
    '- `unrecorded_intent`：相关意图存在，但尚未写入评审材料。',
    '',
    ...cards.map((card, index) => findingBody(card, index + 1)),
    '',
    '请填写同目录的 `author-response-template.json`，并将完整响应保存为 `author-response.json`。',
    '',
  ].join('\n')
}

function authorResponseTemplate(cards) {
  return {
    responses: cards.map((card) => ({
      finding_id: card.finding_id,
      position: 'acknowledge',
    })),
  }
}

function renderHumanReview(
  cards,
  currentBatch,
  batchSize,
  coverage,
  authorReview = null,
) {
  if (cards.length === 0) {
    return '# 设计评审\n\n没有候选意见需要人工仲裁。\n'
  }
  const totalBatches = Math.ceil(cards.length / batchSize)
  const startIndex = (currentBatch - 1) * batchSize
  const batch = cards.slice(startIndex, startIndex + batchSize)
  const responseById = new Map(
    (authorReview?.responses ?? []).map((response) => [
      response.finding_id,
      response,
    ]),
  )
  const rebuttalById = new Map(
    (authorReview?.rebuttal_results ?? []).map((result) => [
      result.finding_id,
      result,
    ]),
  )
  const sections = batch.map((card, index) => {
    const response = responseById.get(card.finding_id)
    const rebuttal = rebuttalById.get(card.finding_id)
    const authorLines = response
      ? [
          '',
          '作者答辩：',
          response.position === 'acknowledge'
            ? '- 作者确认该问题。'
            : response.position === 'unrecorded_intent'
              ? `- 作者声明存在未写入材料的意图：${response.reason}`
              : `- 作者提供反证：${response.reason}`,
          ...(rebuttal
            ? [
                `- 反证复查结果：${rebuttal.outcome === 'survives' ? '原发现仍成立' : '需要新增权威后重新判断'}；${rebuttal.evidence}`,
              ]
            : []),
        ]
      : []
    return [findingBody(card, index + 1), ...authorLines].join('\n')
  })
  const coverageLines = []
  if (coverage?.target) {
    coverageLines.push(`评审目标：${coverage.target}`)
  }
  if (coverage?.explicit_authorities?.length) {
    coverageLines.push(
      `显式 authority：${coverage.explicit_authorities.join('、')}`,
    )
  }
  if (coverage?.discovered_authorities?.length) {
    coverageLines.push(
      `自动发现 authority：${coverage.discovered_authorities.join('、')}。这些文档基于目标或已确认权威中的明确治理关系纳入。`,
    )
  }
  if (coverage?.observed_contexts?.length) {
    coverageLines.push(
      coverage.confirmed_authorities?.length
        ? `架构检查使用了观察性仓库上下文：${coverage.observed_contexts.join('、')}。这些文档不能替代已确认的架构契约。`
        : `当前没有已确认的仓库 authority；架构检查仅依据目标设计与观察性仓库上下文：${coverage.observed_contexts.join('、')}。这些文档不能替代已确认的架构契约。`,
    )
  }
  const coverageSection = coverageLines.length
    ? ['## 覆盖说明', '', ...coverageLines, '']
    : []
  const rejectionReasons = humanRejectionReasons.flatMap((reason) => [
    `${reason.number}. ${reason.label}：${reason.description}`,
  ])
  return [
    '# 设计评审',
    '',
    `当前批次：${currentBatch}/${totalBatches}`,
    '',
    '只回答：是否存在可验证的契约违反路径？',
    '',
    ...coverageSection,
    ...sections,
    '',
    '## 如何决策',
    '',
    '请使用上面的“发现 1、发现 2……”编号逐条回复：',
    '',
    '- 确认存在违反路径',
    '- 驳回此发现',
    '- 先解释当前证据',
    '',
    '选择“驳回此发现”时，可以回复下面的原因编号，也可以直接说明原因：',
    '',
    ...rejectionReasons,
    '',
  ].join('\n')
}

function finishReview({
  repositoryRoot,
  runDirectory,
  state: startingState,
  config,
  adversarialResults,
  rejected,
  evidenceCards,
}) {
  const incompleteChallengeCount = rejected.filter(
    (item) => item.reason_code === 'INCOMPLETE_CHALLENGE_EVIDENCE',
  ).length
  writeJson(
    path.join(runDirectory, 'adversarial-results.json'),
    adversarialResults,
  )
  writeJson(path.join(runDirectory, 'rejected.json'), rejected)
  let state = transition(runDirectory, startingState, 'CHALLENGED', {
    active_tasks: [],
    incomplete_challenge_count: incompleteChallengeCount,
  })
  const sortedEvidenceCards = sortEvidenceCards(evidenceCards)
  const verificationResults = executeAllowlistedVerifications(
    sortedEvidenceCards,
    config,
    repositoryRoot,
  )
  writeJson(
    path.join(runDirectory, 'verification-results.json'),
    verificationResults,
  )
  writeJson(path.join(runDirectory, 'evidence-cards.json'), sortedEvidenceCards)
  state = transition(runDirectory, state, 'DETERMINISTICALLY_GATED')
  writeJson(path.join(runDirectory, 'decisions.json'), [])
  writeJson(path.join(runDirectory, 'fix-queue.json'), [])

  if (sortedEvidenceCards.length === 0) {
    state = transition(runDirectory, state, 'CLOSED', {
      completion_reason: 'NO_ADMISSIBLE_FINDINGS',
      current_batch: null,
      total_batches: 0,
    })
    recordRunTiming(runDirectory, state, config.max_parallel_subagents)
    return {
      status: state.status,
      run_dir: runDirectory,
      tasks: [],
    }
  }

  if (readJsonOr(path.join(runDirectory, 'manifest.json'), {}).version < 8) {
    const run = {
      runDirectory,
      state,
    }
    const result = enterHumanArbitration(
      run,
      sortedEvidenceCards,
      config,
    )
    recordRunTiming(
      runDirectory,
      readJsonOr(path.join(runDirectory, 'state.json'), state),
      config.max_parallel_subagents,
    )
    return result
  }
  writeFileSync(
    path.join(runDirectory, 'author-response-request.md'),
    renderAuthorResponseRequest(sortedEvidenceCards, startingState.target_path),
  )
  writeJson(
    path.join(runDirectory, 'author-response-template.json'),
    authorResponseTemplate(sortedEvidenceCards),
  )
  state = transition(runDirectory, state, 'AWAITING_AUTHOR_RESPONSE', {
    current_batch: null,
    total_batches: 0,
    quality_flags: [],
  })
  recordRunTiming(runDirectory, state, config.max_parallel_subagents)
  return {
    status: state.status,
    run_dir: runDirectory,
    tasks: [],
    author_response_request: path.join(
      runDirectory,
      'author-response-request.md',
    ),
    author_response_template: path.join(
      runDirectory,
      'author-response-template.json',
    ),
  }
}

function createArchitectureShardTasks({
  runDirectory,
  shards,
  startIndex,
  config,
  limit = config.max_parallel_subagents,
}) {
  return shards
    .slice(startIndex, startIndex + limit)
    .map((shard) =>
      createNativeTask({
        runDirectory,
        stage: 'architecture_shard',
        attempt: 1,
        modelConfig: config.models.architecture,
        roleFileName: 'architecture-shard-role.md',
        schemaFileName: 'architecture-shard-result.schema.json',
        logicalId: shard.logical_id,
        timeoutMs: config.timeouts_ms.architecture,
        responseGraceMs: config.timeouts_ms.response_grace,
        input: shard.input,
      }),
    )
}

function shardSectionLocations(plan, manifest) {
  const locations = new Map()
  const add = (source, heading, logicalId) => {
    const key = JSON.stringify([source, heading])
    const values = locations.get(key) ?? new Set()
    values.add(logicalId)
    locations.set(key, values)
  }
  const documents = new Map(
    manifest.documents.map((document) => [document.path, document]),
  )
  for (const shard of plan.shards) {
    for (const projection of shard.input.support_documents) {
      const headings =
        projection.projection?.headings ??
        documents
          .get(projection.path)
          ?.sections.map((section) => section.heading) ??
        []
      for (const heading of headings) {
        add(projection.path, heading, shard.logical_id)
      }
    }
  }
  return locations
}

function crossShardMergeSignals(plan, shardResults, manifest) {
  const locations = shardSectionLocations(plan, manifest)
  const accepted = []
  const fingerprints = new Set()
  for (const result of shardResults) {
    for (const signal of result.cross_shard_signals ?? []) {
      const sourceLocations = locations.get(
        JSON.stringify([signal.source, signal.heading]),
      )
      const counterpartLocations = locations.get(
        JSON.stringify([
          signal.counterpart_source,
          signal.counterpart_heading,
        ]),
      )
      if (
        !sourceLocations?.has(result.logical_id) ||
        !counterpartLocations ||
        [...counterpartLocations].every((item) => item === result.logical_id)
      ) {
        continue
      }
      const fingerprint = JSON.stringify(canonicalize(signal))
      if (!fingerprints.has(fingerprint)) {
        fingerprints.add(fingerprint)
        accepted.push(signal)
      }
    }
  }
  return accepted
}

function proceedFromArchitectureCandidates({
  repositoryRoot,
  run,
  config,
  architectureCandidates,
}) {
  const l1Candidates = JSON.parse(
    readFileSync(path.join(run.runDirectory, 'l1-candidates.json'), 'utf8'),
  )
  const contractLedger = JSON.parse(
    readFileSync(path.join(run.runDirectory, 'contract-ledger.json'), 'utf8'),
  )
  const l1Layer = enforceCandidateLayer(
    l1Candidates.candidates,
    'self_consistency',
  )
  const l2Layer = enforceCandidateLayer(
    architectureCandidates,
    'architecture',
  )
  const prepared = assignCandidateQueueTimes(
    prepareCandidates(
      [...l1Layer.accepted, ...l2Layer.accepted],
      run.manifest.documents,
      config.command_allowlist,
      run.manifest.version >= 9,
    ),
  )
  prepared.rejected.unshift(...l1Layer.rejected, ...l2Layer.rejected)
  updateReviewMetric(run.runDirectory, {
    candidates_before_gate:
      l1Candidates.candidates.length + architectureCandidates.length,
    candidates_after_gate: prepared.accepted.length,
    candidates_rejected_before_l3: prepared.rejected.length,
  })
  writeJson(path.join(run.runDirectory, 'candidates.json'), prepared.accepted)
  writeJson(path.join(run.runDirectory, 'rejected.json'), prepared.rejected)
  writeJson(path.join(run.runDirectory, 'adversarial-results.json'), [])
  writeJson(path.join(run.runDirectory, 'evidence-cards.json'), [])
  const nextCandidates = prepared.accepted
  const tasks = createAdversarialBatch({
    candidates: nextCandidates,
    runDirectory: run.runDirectory,
    manifest: run.manifest,
    contractLedger,
    config,
  })
  const taskAttempts = { ...run.state.task_attempts }
  for (const task of tasks) {
    taskAttempts[task.logical_id] = 1
  }
  const state = transition(
    run.runDirectory,
    run.state,
    'ARCHITECTURE_CHECKED',
    {
      active_tasks: tasks.map((task) => task.task_id),
      task_attempts: taskAttempts,
      next_adversarial_index: tasks.length,
      dispatched_finding_ids: dispatchedFindingIds(run.state, tasks),
    },
  )
  if (tasks.length === 0) {
    return finishReview({
      repositoryRoot,
      runDirectory: run.runDirectory,
      state,
      config,
      adversarialResults: [],
      rejected: prepared.rejected,
      evidenceCards: [],
    })
  }
  return {
    status: state.status,
    run_dir: run.runDirectory,
    tasks,
  }
}

function loadRun(repositoryRoot, requestedRunDirectory) {
  const runDirectory = canonicalDirectory(repositoryRoot, requestedRunDirectory)
  const reviewsRoot = path.join(
    repositoryRoot,
    '.superpowers',
    'design-reviews',
  )
  const relativeToReviews = path.relative(reviewsRoot, runDirectory)
  if (
    relativeToReviews.startsWith(`..${path.sep}`) ||
    relativeToReviews === '..' ||
    path.isAbsolute(relativeToReviews)
  ) {
    throw new Error('运行目录不属于 .superpowers/design-reviews')
  }
  const manifest = JSON.parse(
    readFileSync(path.join(runDirectory, 'manifest.json'), 'utf8'),
  )
  if (![3, 4, 5, 6, 7, 8, 9, 10].includes(manifest.version)) {
    throw new Error(`不支持的 Manifest 版本：${manifest.version}`)
  }
  if (manifest.version === 6 && manifest.mode !== 'fix_verification') {
    throw new Error('Manifest 版本 6 仅支持 fix_verification 模式')
  }
  return {
    runDirectory,
    state: JSON.parse(
      readFileSync(path.join(runDirectory, 'state.json'), 'utf8'),
    ),
    manifest,
  }
}

function adjudicationCards(runDirectory) {
  return readJsonOr(
    path.join(runDirectory, 'human-cards.json'),
    JSON.parse(
      readFileSync(path.join(runDirectory, 'evidence-cards.json'), 'utf8'),
    ),
  )
}

function authorReview(runDirectory) {
  return readJsonOr(path.join(runDirectory, 'author-review.json'), null)
}

function enterHumanArbitration(run, cards, config, review = null) {
  const refutedIds = new Set(
    (review?.rebuttal_results ?? [])
      .filter((result) => result.outcome === 'refuted')
      .map((result) => result.finding_id),
  )
  const remainingIds = new Set(cards.map((card) => card.finding_id))
  const authorResponseSummary = review
    ? {
        acknowledged: review.responses.filter(
          (response) =>
            response.position === 'acknowledge' &&
            remainingIds.has(response.finding_id),
        ).length,
        refuted: refutedIds.size,
        remaining: cards.length,
      }
    : null
  writeJson(path.join(run.runDirectory, 'human-cards.json'), cards)
  if (cards.length === 0) {
    const state = transition(run.runDirectory, run.state, 'CLOSED', {
      active_tasks: [],
      completion_reason: review
        ? 'ALL_FINDINGS_REFUTED_BY_AUTHOR'
        : 'NO_ADMISSIBLE_FINDINGS',
      current_batch: null,
      total_batches: 0,
      ...(authorResponseSummary
        ? { author_response_summary: authorResponseSummary }
        : {}),
    })
    return {
      status: state.status,
      run_dir: run.runDirectory,
      tasks: [],
    }
  }
  const totalBatches = Math.ceil(cards.length / config.human_batch_size)
  writeFileSync(
    path.join(run.runDirectory, 'human-review.md'),
    renderHumanReview(
      cards,
      1,
      config.human_batch_size,
      {
        target: run.state.target_path,
        ...(run.state.coverage ?? {}),
      },
      review,
    ),
  )
  const state = transition(run.runDirectory, run.state, 'AWAITING_HUMAN', {
    active_tasks: [],
    current_batch: 1,
    total_batches: totalBatches,
    quality_flags:
      cards.length > config.human_batch_size ? ['REVIEW_OVERLOAD'] : [],
    ...(authorResponseSummary
      ? { author_response_summary: authorResponseSummary }
      : {}),
  })
  return {
    status: state.status,
    run_dir: run.runDirectory,
    tasks: [],
    current_batch: state.current_batch,
    total_batches: state.total_batches,
  }
}

function freezeAuthorAnchor(repositoryRoot, manifest, anchor) {
  const resolved = canonicalPath(repositoryRoot, anchor.path)
  const content = readFileSync(resolved.absolutePath, 'utf8')
  const sections = parseMarkdownSections(content)
  let section = null
  if (anchor.heading !== undefined) {
    const matches = sections.filter(
      (candidateSection) => candidateSection.heading === anchor.heading,
    )
    if (matches.length !== 1) {
      throw new Error(
        `锚点标题必须唯一存在：${resolved.relativePath} · ${anchor.heading}`,
      )
    }
    ;[section] = matches
    if (!section.content.includes(anchor.quote)) {
      throw new Error(
        `锚点原文不在指定标题内：${resolved.relativePath} · ${anchor.heading}`,
      )
    }
  } else if (!content.includes(anchor.quote)) {
    throw new Error(`锚点原文不存在：${resolved.relativePath}`)
  }
  const declared = manifest.documents.find(
    (document) => document.path === resolved.relativePath,
  )
  return {
    path: resolved.relativePath,
    sha256: sha256(content),
    role: declared?.role ?? 'repository_fact',
    authority_status: declared?.authority_status ?? null,
    ...(anchor.heading !== undefined ? { heading: anchor.heading } : {}),
    quote: anchor.quote,
    content: section?.content ?? anchor.quote,
  }
}

function prepareAuthorResponse(argumentsList) {
  const parsed = parseFileOption(
    argumentsList,
    '--response',
    '用法：review-design.mjs author-response <run-directory> --response <author-response.json>',
  )
  const repositoryRoot = findRepositoryRoot(process.cwd())
  const run = loadRun(repositoryRoot, parsed.subject)
  if (run.state.status !== 'AWAITING_AUTHOR_RESPONSE') {
    throw new Error(`当前状态不接受作者答辩：${run.state.status}`)
  }
  const inputChange = changedInput(run.manifest, repositoryRoot)
  if (inputChange) {
    const invalidated = transition(run.runDirectory, run.state, 'INVALIDATED', {
      invalidation_reason: inputChange,
    })
    return { status: invalidated.status, run_dir: run.runDirectory }
  }
  const responsePath = canonicalPath(repositoryRoot, parsed.file).absolutePath
  const submitted = JSON.parse(readFileSync(responsePath, 'utf8'))
  assertSchema(submitted, 'author-response.schema.json', '作者答辩')
  const cards = adjudicationCards(run.runDirectory)
  const expectedIds = new Set(cards.map((card) => card.finding_id))
  const submittedIds = new Set(
    submitted.responses.map((response) => response.finding_id),
  )
  if (
    submitted.responses.length !== submittedIds.size ||
    submittedIds.size !== expectedIds.size ||
    [...expectedIds].some((findingId) => !submittedIds.has(findingId))
  ) {
    throw new Error('作者答辩必须且只能一次性覆盖全部 Evidence Cards')
  }
  const rebuttalItems = []
  const deterministicResults = []
  for (const response of submitted.responses) {
    if (response.position !== 'counterevidence') {
      continue
    }
    try {
      rebuttalItems.push({
        finding: cards.find(
          (card) => card.finding_id === response.finding_id,
        ),
        response: {
          finding_id: response.finding_id,
          reason: response.reason,
          anchors: response.anchors.map((anchor) =>
            freezeAuthorAnchor(repositoryRoot, run.manifest, anchor),
          ),
        },
      })
    } catch (error) {
      deterministicResults.push({
        finding_id: response.finding_id,
        outcome: 'survives',
        evidence: `Runner 未能验证作者反证锚点：${error instanceof Error ? error.message : String(error)}`,
      })
    }
  }
  const review = {
    responses: submitted.responses,
    rebuttal_results: deterministicResults,
    anchors: rebuttalItems.flatMap((item) => item.response.anchors),
    submitted_sha256: sha256(readFileSync(responsePath, 'utf8')),
  }
  writeJson(path.join(run.runDirectory, 'author-response.json'), submitted)
  writeJson(path.join(run.runDirectory, 'author-review.json'), review)
  const config = JSON.parse(readFileSync(configPath, 'utf8'))
  validateConfig(config)
  if (rebuttalItems.length === 0) {
    return enterHumanArbitration(run, cards, config, review)
  }
  const task = createNativeTask({
    runDirectory: run.runDirectory,
    stage: 'author_rebuttal',
    attempt: 1,
    modelConfig: config.models.adversarial,
    roleFileName: 'author-rebuttal-role.md',
    schemaFileName: 'author-rebuttal-result.schema.json',
    timeoutMs: config.timeouts_ms.adversarial,
    responseGraceMs: config.timeouts_ms.response_grace,
    input: {
      stage: 'author_rebuttal',
      items: rebuttalItems,
    },
  })
  const state = transition(
    run.runDirectory,
    run.state,
    'VERIFYING_AUTHOR_RESPONSE',
    {
      active_tasks: [task.task_id],
      task_attempts: {
        ...run.state.task_attempts,
        [task.logical_id]: 1,
      },
    },
  )
  return {
    status: state.status,
    run_dir: run.runDirectory,
    tasks: [task],
  }
}

function advanceAuthorResponse(run, repositoryRoot, config) {
  if (run.state.active_tasks.length !== 1) {
    throw new Error('VERIFYING_AUTHOR_RESPONSE 状态必须且只能有一个任务')
  }
  const task = loadTask(run.runDirectory, run.state.active_tasks[0])
  if (task.stage !== 'author_rebuttal') {
    throw new Error('VERIFYING_AUTHOR_RESPONSE 活动任务类型错误')
  }
  const taskInput = JSON.parse(
    readFileSync(path.join(task.task_path, 'input.json'), 'utf8'),
  )
  for (const item of taskInput.items) {
    for (const anchor of item.response.anchors) {
      const current = canonicalPath(repositoryRoot, anchor.path)
      if (sha256(readFileSync(current.absolutePath, 'utf8')) !== anchor.sha256) {
        const invalidated = transition(
          run.runDirectory,
          run.state,
          'INVALIDATED',
          {
            invalidation_reason: `作者反证锚点摘要已变化：${anchor.path}`,
            active_tasks: [],
          },
        )
        return { status: invalidated.status, run_dir: run.runDirectory, tasks: [] }
      }
    }
  }
  const response = readTaskResponse(task)
  if (!response) {
    return {
      status: run.state.status,
      run_dir: run.runDirectory,
      tasks: [],
      waiting_for: [task.task_id],
    }
  }
  const expectedIds = taskInput.items.map((item) => item.finding.finding_id)
  const actualIds = response.result.results.map((result) => result.finding_id)
  if (
    new Set(actualIds).size !== actualIds.length ||
    actualIds.length !== expectedIds.length ||
    expectedIds.some((findingId) => !actualIds.includes(findingId))
  ) {
    invalidTaskResult(task, 'results 必须且只能覆盖全部作者反证 finding')
  }
  const review = authorReview(run.runDirectory)
  review.rebuttal_results.push(...response.result.results)
  writeJson(path.join(run.runDirectory, 'author-review.json'), review)
  const refutedIds = new Set(
    review.rebuttal_results
      .filter((result) => result.outcome === 'refuted')
      .map((result) => result.finding_id),
  )
  const rejected = JSON.parse(
    readFileSync(path.join(run.runDirectory, 'rejected.json'), 'utf8'),
  )
  for (const result of review.rebuttal_results.filter(
    (item) => item.outcome === 'refuted',
  )) {
    rejected.push(
      automaticRejection(
        result.finding_id,
        'REFUTED_BY_AUTHOR_COUNTEREVIDENCE',
        result.evidence,
      ),
    )
  }
  writeJson(path.join(run.runDirectory, 'rejected.json'), rejected)
  const cards = JSON.parse(
    readFileSync(path.join(run.runDirectory, 'evidence-cards.json'), 'utf8'),
  ).filter((card) => !refutedIds.has(card.finding_id))
  return enterHumanArbitration(run, cards, config, review)
}

function changedInput(manifest, repositoryRoot) {
  for (const source of manifest.missing_supporting_documents ?? []) {
    if (existsSync(path.join(repositoryRoot, source))) {
      return `${source} 已重新出现，复核证据已变化`
    }
  }
  for (const document of manifest.documents) {
    const currentPath = path.join(repositoryRoot, document.path)
    if (!existsSync(currentPath)) {
      return `${document.path} 已不存在`
    }
    const currentContent = readFileSync(currentPath, 'utf8')
    if (sha256(currentContent) !== document.sha256) {
      return `${document.path} 摘要已变化`
    }
  }
  const currentConfigHash = sha256(readFileSync(configPath, 'utf8'))
  if (currentConfigHash !== manifest.config_sha256) {
    return 'review.config.json 摘要已变化'
  }
  return null
}

function changedAuthorAnchor(run, repositoryRoot) {
  const review = authorReview(run.runDirectory)
  for (const anchor of review?.anchors ?? []) {
    const currentPath = path.join(repositoryRoot, anchor.path)
    if (!existsSync(currentPath)) {
      return `作者反证锚点已不存在：${anchor.path}`
    }
    if (sha256(readFileSync(currentPath, 'utf8')) !== anchor.sha256) {
      return `作者反证锚点摘要已变化：${anchor.path}`
    }
  }
  return null
}

function decideReview(argumentsList) {
  const parsed = parseFileOption(
    argumentsList,
    '--decisions',
    '用法：review-design.mjs decide <run-directory> --decisions <decisions.json>',
  )
  const repositoryRoot = findRepositoryRoot(process.cwd())
  const run = loadRun(repositoryRoot, parsed.subject)
  if (run.state.status !== 'AWAITING_HUMAN') {
    throw new Error(`当前状态不接受人工决策：${run.state.status}`)
  }
  const inputChange =
    changedInput(run.manifest, repositoryRoot) ??
    changedAuthorAnchor(run, repositoryRoot)
  if (inputChange) {
    const invalidated = transition(run.runDirectory, run.state, 'INVALIDATED', {
      invalidation_reason: inputChange,
    })
    return {
      status: invalidated.status,
      run_dir: run.runDirectory,
    }
  }

  const decisionsPath = canonicalPath(repositoryRoot, parsed.file).absolutePath
  const submitted = JSON.parse(readFileSync(decisionsPath, 'utf8'))
  if (!submitted || !Array.isArray(submitted.decisions)) {
    throw new Error('decisions.json 必须包含 decisions 数组')
  }
  const cards = adjudicationCards(run.runDirectory)
  const config = JSON.parse(readFileSync(configPath, 'utf8'))
  const startIndex = (run.state.current_batch - 1) * config.human_batch_size
  const currentCards = cards.slice(
    startIndex,
    startIndex + config.human_batch_size,
  )
  const currentIds = new Set(currentCards.map((card) => card.finding_id))
  const submittedIds = new Set(
    submitted.decisions.map((decision) => decision.finding_id),
  )
  if (
    submitted.decisions.length !== submittedIds.size ||
    submittedIds.size !== currentIds.size ||
    [...currentIds].some((findingId) => !submittedIds.has(findingId))
  ) {
    throw new Error('人工决策必须且只能覆盖当前完整批次')
  }

  const existingDecisions = JSON.parse(
    readFileSync(path.join(run.runDirectory, 'decisions.json'), 'utf8'),
  )
  const rejected = JSON.parse(
    readFileSync(path.join(run.runDirectory, 'rejected.json'), 'utf8'),
  )
  const decidedAt = new Date().toISOString()
  const normalizedDecisions = submitted.decisions.map((decision) => {
    if (!currentIds.has(decision.finding_id)) {
      throw new Error(`决策不属于当前批次：${decision.finding_id}`)
    }
    if (decision.decision === 'accept') {
      if (
        decision.reason_code !== undefined ||
        decision.reason !== undefined
      ) {
        throw new Error('accept 决策不得包含 reason_code 或 reason')
      }
      return {
        finding_id: decision.finding_id,
        decision: 'accept',
        decided_at: decidedAt,
      }
    }
    if (decision.decision === 'reject') {
      if (
        typeof decision.reason !== 'string' ||
        decision.reason.trim().length === 0
      ) {
        throw new Error('reject 决策必须包含非空 reason')
      }
      const reason = decision.reason.trim()
      const rejection = {
        finding_id: decision.finding_id,
        decision_source: 'human',
        reason_code: decision.reason_code,
        details: reason,
      }
      assertSchema(rejection, 'rejection-record.schema.json', '人工拒绝记录')
      rejected.push(rejection)
      return {
        finding_id: decision.finding_id,
        decision: 'reject',
        reason_code: decision.reason_code,
        reason,
        decided_at: decidedAt,
      }
    }
    throw new Error(`未知人工决策：${decision.decision}`)
  })
  const allDecisions = [...existingDecisions, ...normalizedDecisions]
  writeJson(path.join(run.runDirectory, 'decisions.json'), allDecisions)
  writeJson(path.join(run.runDirectory, 'rejected.json'), rejected)

  if (run.state.current_batch < run.state.total_batches) {
    const nextBatch = run.state.current_batch + 1
    writeFileSync(
      path.join(run.runDirectory, 'human-review.md'),
      renderHumanReview(
        cards,
        nextBatch,
        config.human_batch_size,
        {
          target: run.state.target_path,
          ...(run.state.coverage ?? {}),
        },
        authorReview(run.runDirectory),
      ),
    )
    const awaiting = transition(run.runDirectory, run.state, 'AWAITING_HUMAN', {
      current_batch: nextBatch,
    })
    return {
      status: awaiting.status,
      run_dir: run.runDirectory,
      current_batch: awaiting.current_batch,
      total_batches: awaiting.total_batches,
    }
  }

  const acceptedIds = new Set(
    allDecisions
      .filter((decision) => decision.decision === 'accept')
      .map((decision) => decision.finding_id),
  )
  const queue = cards
    .filter((card) => acceptedIds.has(card.finding_id))
    .map((card) => ({
      finding_id: card.finding_id,
      target_path: run.state.target_path,
      target_sha256: run.state.target_sha256,
      evidence_card: card,
    }))
  writeJson(path.join(run.runDirectory, 'fix-queue.json'), queue)
  const terminal = transition(
    run.runDirectory,
    run.state,
    queue.length > 0 ? 'QUEUED' : 'CLOSED',
    {
      current_batch: null,
    },
  )
  return {
    status: terminal.status,
    run_dir: run.runDirectory,
  }
}

function verifyQueue(argumentsList) {
  if (argumentsList.length !== 1) {
    throw new Error('用法：review-design.mjs verify-queue <run-directory>')
  }
  const repositoryRoot = findRepositoryRoot(process.cwd())
  const run = loadRun(repositoryRoot, argumentsList[0])
  if (run.state.status !== 'QUEUED') {
    throw new Error(`只有 QUEUED 运行可消费修复队列：${run.state.status}`)
  }
  const queue = JSON.parse(
    readFileSync(path.join(run.runDirectory, 'fix-queue.json'), 'utf8'),
  )
  for (const item of queue) {
    const currentTarget = canonicalPath(repositoryRoot, item.target_path)
    const currentHash = sha256(readFileSync(currentTarget.absolutePath, 'utf8'))
    if (currentHash !== item.target_sha256) {
      throw new Error(`目标文档摘要已变化：${item.target_path}`)
    }
  }
  return {
    status: 'VALID',
    run_dir: run.runDirectory,
    queue_items: queue.length,
  }
}

function main() {
  const [command, ...argumentsList] = process.argv.slice(2)
  if (command === 'prepare') {
    return prepareReview(argumentsList)
  }
  if (command === 'advance') {
    return advanceReview(argumentsList)
  }
  if (command === 'fail-task') {
    return failTask(argumentsList)
  }
  if (command === 'author-response') {
    return prepareAuthorResponse(argumentsList)
  }
  if (command === 'decide') {
    return decideReview(argumentsList)
  }
  if (command === 'verify-queue') {
    return verifyQueue(argumentsList)
  }
  if (command === 'verify-fixes') {
    return prepareFixVerification(argumentsList)
  }
  throw new Error(
    '支持的命令：prepare、advance、fail-task、author-response、decide、verify-queue、verify-fixes',
  )
}

try {
  const result = addHumanReadableResult(main())
  process.stdout.write(`${JSON.stringify(result)}\n`)
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
}
