import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

import {
  challengeFindings,
  finalizeReview,
  markReviewItem,
  prepareReview,
  recordVerification,
  reviewStatus,
  validateFindings,
} from './review.mjs'

const SCRIPT_PATH = fileURLToPath(new URL('./review.mjs', import.meta.url))
const execFileAsync = promisify(execFile)

function git(repository, args) {
  return execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8' }).trim()
}

function createRepository(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'code-review-runtime-test-'))
  const repository = path.join(root, 'repository')
  const runRoot = path.join(root, 'runs')
  mkdirSync(repository)
  git(repository, ['init', '-q'])
  git(repository, ['config', 'user.email', 'review@example.com'])
  git(repository, ['config', 'user.name', 'Review Test'])
  git(repository, ['config', 'core.filemode', 'true'])
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "safe"\nrun(mode)\n')
  writeFileSync(path.join(repository, 'worker.js'), 'export const worker = true\n')
  git(repository, ['add', '.'])
  git(repository, ['commit', '-qm', 'initial'])
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { root, repository, runRoot }
}

function writeFindings(root, findings, extra = {}) {
  const candidatePath = path.join(root, `findings-${Math.random().toString(16).slice(2)}.json`)
  writeFileSync(
    candidatePath,
    `${JSON.stringify({ schema_version: 3, findings, ...extra }, null, 2)}\n`,
  )
  return candidatePath
}

function writeChallenges(root, challenges) {
  const challengePath = path.join(root, `challenges-${Math.random().toString(16).slice(2)}.json`)
  writeFileSync(
    challengePath,
    `${JSON.stringify({ schema_version: 2, challenges }, null, 2)}\n`,
  )
  return challengePath
}

function writeVerification(root, prepared, overrides = {}) {
  const verificationPath = path.join(
    root,
    `verification-${Math.random().toString(16).slice(2)}.json`,
  )
  const payload = {
    schema_version: 1,
    input_digest: prepared.input_digest,
    status: 'passed',
    checks: [{ name: 'unit-tests', status: 'passed', evidence: 'node --test: all passed' }],
    ...overrides,
  }
  writeFileSync(verificationPath, `${JSON.stringify(payload, null, 2)}\n`)
  return verificationPath
}

function challengeDecision(findingId, overrides = {}) {
  const finalSeverity = overrides.final_severity ?? 'P1'
  return {
    finding_id: findingId,
    verdict: 'confirmed',
    challenge_mode: 'independent',
    verifier: 'test-verifier',
    verification_method: 'Trace the frozen call path and compare it with the test contract.',
    contract_source: 'The fixture contract requires the safe execution path.',
    trigger_analysis: 'The changed value reaches run(mode) on the default path.',
    observed_behavior: 'The runner receives the unsafe value.',
    counterevidence_checked: 'No guard or caller override exists in the frozen fixture.',
    evidence: 'The frozen source passes mode directly to run on line 2.',
    scope_status: 'contained',
    final_severity: finalSeverity,
    blocking: finalSeverity !== 'P3',
    severity_reason: 'The default path changes behavior for every caller.',
    ...overrides,
  }
}

function refutedChallengeDecision(findingId, overrides = {}) {
  const decision = challengeDecision(findingId)
  delete decision.final_severity
  delete decision.blocking
  delete decision.severity_reason
  return {
    ...decision,
    verdict: 'refuted',
    refutation_reason: 'A frozen guard rejects the value before the claimed operation.',
    ...overrides,
  }
}

function insufficientChallengeDecision(findingId, overrides = {}) {
  const decision = challengeDecision(findingId)
  delete decision.final_severity
  delete decision.blocking
  delete decision.severity_reason
  return {
    ...decision,
    verdict: 'insufficient_evidence',
    missing_evidence: 'The external caller contract is not present in the frozen evidence.',
    ...overrides,
  }
}

function challengeValidatedFindings(root, prepared, validated, overrides = {}) {
  const validatedDocument = JSON.parse(readFileSync(validated.findings_path, 'utf8'))
  const challenges = validatedDocument.findings.map((finding) =>
    challengeDecision(finding.id, { final_severity: finding.severity, ...overrides }),
  )
  return challengeFindings({
    run: prepared.run_dir,
    input: writeChallenges(root, challenges),
  })
}

function lineFinding(itemId, overrides = {}) {
  return {
    item_id: itemId,
    severity: 'P1',
    title: 'Unsafe mode reaches the runner',
    path: 'app.js',
    anchor_kind: 'line',
    side: 'after',
    start_line: 1,
    end_line: 1,
    existing_code: 'const mode = "unsafe"',
    contract: 'The runner must only execute validated safe modes.',
    trigger: 'The changed default is used by run(mode).',
    impact: 'The unsafe execution path becomes the default.',
    evidence: 'Line 2 passes the changed value directly to run.',
    fix_direction: 'Keep the safe default or validate the mode before use.',
    ...overrides,
  }
}

function metadataFinding(item, overrides = {}) {
  return {
    item_id: item.id,
    severity: 'P1',
    title: 'Deployment script is no longer executable',
    path: item.path,
    anchor_kind: 'file',
    metadata_changes: item.metadata_changes,
    contract: 'Deployment entrypoints must remain executable.',
    trigger: 'The deployment entry point is invoked directly by the release job.',
    impact: 'The release job fails before the script starts.',
    evidence: 'The frozen Git metadata removes the executable bit.',
    fix_direction: 'Restore the executable file mode.',
    ...overrides,
  }
}

function loadManifest(prepared) {
  return JSON.parse(readFileSync(prepared.manifest_path, 'utf8'))
}

test('workspace freezes staged, unstaged, and untracked layers as separate items', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "unsafe"\nrun(mode)\n')
  git(repository, ['add', 'app.js'])
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "unsafe"\nrun(mode)\nlog(mode)\n')
  writeFileSync(path.join(repository, 'new.js'), 'export const added = true\n')

  const prepared = prepareReview({ repo: repository, runRoot })
  const manifest = loadManifest(prepared)
  const appItems = manifest.items.filter((item) => item.path === 'app.js')
  const stagedItem = appItems.find((item) => item.sources[0] === 'staged')
  const unstagedItem = appItems.find((item) => item.sources[0] === 'unstaged')
  const untrackedItem = manifest.items.find((item) => item.path === 'new.js')

  assert.equal(appItems.length, 2)
  assert.deepEqual(stagedItem.sources, ['staged'])
  assert.deepEqual(unstagedItem.sources, ['unstaged'])
  assert.deepEqual(untrackedItem.sources, ['untracked'])
  assert.equal(prepared.coverage.pending, 3)

  for (const item of manifest.items) {
    markReviewItem({ run: prepared.run_dir, item: item.id, status: 'reviewed' })
  }
  const candidate = writeFindings(root, [lineFinding(stagedItem.id)])
  const validated = validateFindings({ run: prepared.run_dir, input: candidate })
  challengeValidatedFindings(root, prepared, validated)
  const result = finalizeReview({ run: prepared.run_dir, conclusion: 'REQUEST_CHANGES' })

  assert.equal(validated.finding_count, 1)
  assert.equal(result.status, 'COMPLETE')
})

test('workspace keeps staged content even when an unstaged edit restores HEAD', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  writeFileSync(path.join(repository, 'cancelled.js'), 'const value = "safe"\n')
  git(repository, ['add', 'cancelled.js'])
  git(repository, ['commit', '-qm', 'add cancelled fixture'])
  writeFileSync(path.join(repository, 'cancelled.js'), 'const value = "unsafe"\n')
  git(repository, ['add', 'cancelled.js'])
  writeFileSync(path.join(repository, 'cancelled.js'), 'const value = "safe"\n')

  const prepared = prepareReview({ repo: repository, runRoot })
  const manifest = loadManifest(prepared)
  const items = manifest.items.filter((item) => item.path === 'cancelled.js')
  const stagedItem = items.find((item) => item.sources[0] === 'staged')
  const unstagedItem = items.find((item) => item.sources[0] === 'unstaged')

  assert.equal(items.length, 2)
  assert.equal(
    readFileSync(path.join(prepared.run_dir, stagedItem.after.file), 'utf8'),
    'const value = "unsafe"\n',
  )
  assert.equal(
    readFileSync(path.join(prepared.run_dir, unstagedItem.after.file), 'utf8'),
    'const value = "safe"\n',
  )

  for (const item of items) {
    markReviewItem({ run: prepared.run_dir, item: item.id, status: 'reviewed' })
  }
  const candidate = writeFindings(root, [
    lineFinding(stagedItem.id, {
      path: 'cancelled.js',
      existing_code: 'const value = "unsafe"',
    }),
  ])
  const validated = validateFindings({ run: prepared.run_dir, input: candidate })
  challengeValidatedFindings(root, prepared, validated)
  const result = finalizeReview({ run: prepared.run_dir, conclusion: 'REQUEST_CHANGES' })
  assert.equal(result.status, 'COMPLETE')
})

test('pure renames do not turn unchanged source lines into changed ranges', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  const oldPath = path.join(repository, 'old-name.js')
  writeFileSync(oldPath, 'const unchanged = 1\nexport const value = unchanged\n')
  git(repository, ['add', 'old-name.js'])
  git(repository, ['commit', '-qm', 'add rename fixture'])
  git(repository, ['mv', 'old-name.js', 'new-name.js'])

  const prepared = prepareReview({ repo: repository, runRoot })
  const item = loadManifest(prepared).items.find((candidate) => candidate.path === 'new-name.js')

  assert.equal(item.change_type, 'R')
  assert.deepEqual(item.changed_ranges, { before: [], after: [] })
  assert.deepEqual(item.metadata_changes, ['similarity index 100%', 'rename from old-name.js', 'rename to new-name.js'])

  markReviewItem({ run: prepared.run_dir, item: item.id, status: 'reviewed' })
  assert.throws(
    () =>
      validateFindings({
        run: prepared.run_dir,
        input: writeFindings(root, [
          lineFinding(item.id, {
            path: 'new-name.js',
            existing_code: 'const unchanged = 1',
          }),
        ]),
      }),
    (error) => error.code === 'FINDING_NOT_ON_CHANGED_LINE',
  )
})

test('renames with edits expose only the edited source range', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  const original = Array.from({ length: 10 }, (_, index) => `export const value${index + 1} = ${index + 1}`).join('\n')
  writeFileSync(path.join(repository, 'before.js'), `${original}\n`)
  git(repository, ['add', 'before.js'])
  git(repository, ['commit', '-qm', 'add edited rename fixture'])
  git(repository, ['mv', 'before.js', 'after.js'])
  const edited = original.replace('export const value6 = 6', 'export const value6 = 60')
  writeFileSync(path.join(repository, 'after.js'), `${edited}\n`)
  git(repository, ['add', 'after.js'])

  const prepared = prepareReview({ repo: repository, runRoot })
  const item = loadManifest(prepared).items.find((candidate) => candidate.path === 'after.js')

  assert.equal(item.change_type, 'R')
  assert.deepEqual(item.changed_ranges.after, [{ start: 6, end: 6 }])

  markReviewItem({ run: prepared.run_dir, item: item.id, status: 'reviewed' })
  assert.throws(
    () =>
      validateFindings({
        run: prepared.run_dir,
        input: writeFindings(root, [
          lineFinding(item.id, {
            path: 'after.js',
            existing_code: 'export const value1 = 1',
          }),
        ]),
      }),
    (error) => error.code === 'FINDING_NOT_ON_CHANGED_LINE',
  )
  const validated = validateFindings({
    run: prepared.run_dir,
    input: writeFindings(root, [
      lineFinding(item.id, {
        path: 'after.js',
        start_line: 6,
        end_line: 6,
        existing_code: 'export const value6 = 60',
      }),
    ]),
  })
  assert.equal(validated.finding_count, 1)
})

test('prepare disables repository-configured Git textconv and fsmonitor commands', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  const textconvMarkerPath = path.join(root, 'textconv-ran')
  const fsmonitorMarkerPath = path.join(root, 'fsmonitor-ran')
  const driverPath = path.join(repository, 'textconv.sh')
  const fsmonitorPath = path.join(repository, 'fsmonitor.sh')
  writeFileSync(path.join(repository, '.gitattributes'), '*.txt diff=marker\n')
  writeFileSync(path.join(repository, 'payload.txt'), 'safe\n')
  writeFileSync(
    driverPath,
    `#!/bin/sh\ntouch ${JSON.stringify(textconvMarkerPath)}\ncat "$1"\n`,
  )
  writeFileSync(fsmonitorPath, `#!/bin/sh\ntouch ${JSON.stringify(fsmonitorMarkerPath)}\n`)
  chmodSync(driverPath, 0o755)
  chmodSync(fsmonitorPath, 0o755)
  git(repository, ['config', 'diff.marker.textconv', driverPath])
  git(repository, ['add', '.'])
  git(repository, ['commit', '-qm', 'add textconv fixture'])
  writeFileSync(path.join(repository, 'payload.txt'), 'changed\n')
  git(repository, ['add', 'payload.txt'])
  git(repository, ['config', 'core.fsmonitor', fsmonitorPath])

  prepareReview({ repo: repository, runRoot })

  assert.equal(existsSync(textconvMarkerPath), false)
  assert.equal(existsSync(fsmonitorMarkerPath), false)
})

test('path-only marking rejects ambiguous staged and unstaged items', (t) => {
  const { repository, runRoot } = createRepository(t)
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "unsafe"\nrun(mode)\n')
  git(repository, ['add', 'app.js'])
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "unsafe"\nrun(mode)\nlog(mode)\n')
  const prepared = prepareReview({ repo: repository, runRoot })

  assert.throws(
    () => markReviewItem({ run: prepared.run_dir, path: 'app.js', status: 'reviewed' }),
    (error) => error.code === 'ITEM_NOT_FOUND',
  )
  const marked = markReviewItem({
    run: prepared.run_dir,
    path: 'app.js',
    source: 'staged',
    status: 'reviewed',
  })
  assert.deepEqual(marked.item.sources, ['staged'])
})

test('approval is blocked while declared dispositions are incomplete', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "unsafe"\nrun(mode)\n')
  const prepared = prepareReview({ repo: repository, runRoot })
  validateFindings({ run: prepared.run_dir, input: writeFindings(root, []) })

  assert.throws(
    () => finalizeReview({ run: prepared.run_dir, conclusion: 'APPROVE' }),
    (error) => error.code === 'CONCLUSION_BLOCKED' && error.details.coverage.pending === 1,
  )
})

test('a disposition change invalidates findings validated against earlier coverage', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  const prepared = prepareReview({
    repo: repository,
    runRoot,
    files: ['app.js', 'worker.js'],
  })
  const [first, second] = loadManifest(prepared).items
  markReviewItem({ run: prepared.run_dir, item: first.id, status: 'reviewed' })
  validateFindings({ run: prepared.run_dir, input: writeFindings(root, []) })
  markReviewItem({ run: prepared.run_dir, item: second.id, status: 'reviewed' })

  const status = reviewStatus({ run: prepared.run_dir })
  assert.equal(status.validated_findings, null)
  assert.throws(
    () => finalizeReview({ run: prepared.run_dir, conclusion: 'APPROVE' }),
    (error) => error.code === 'FINDINGS_NOT_VALIDATED',
  )
})

test('finding validation rejects fabricated source anchors', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "unsafe"\nrun(mode)\n')
  const prepared = prepareReview({ repo: repository, runRoot })
  const item = loadManifest(prepared).items[0]
  const candidate = writeFindings(root, [
    lineFinding(item.id, { existing_code: 'const mode = "safe"' }),
  ])

  assert.throws(
    () => validateFindings({ run: prepared.run_dir, input: candidate }),
    (error) => error.code === 'FINDING_ANCHOR_MISMATCH',
  )
})

test('diff review line findings must overlap the matching layer change', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "unsafe"\nrun(mode)\n')
  const prepared = prepareReview({ repo: repository, runRoot })
  const item = loadManifest(prepared).items[0]
  const candidate = writeFindings(root, [
    lineFinding(item.id, {
      start_line: 2,
      end_line: 2,
      existing_code: 'run(mode)',
    }),
  ])

  assert.throws(
    () => validateFindings({ run: prepared.run_dir, input: candidate }),
    (error) => error.code === 'FINDING_NOT_ON_CHANGED_LINE',
  )
})

test('status detects workspace input drift without requiring a state advance', (t) => {
  const { repository, runRoot } = createRepository(t)
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "unsafe"\nrun(mode)\n')
  const prepared = prepareReview({ repo: repository, runRoot })
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "changed-again"\nrun(mode)\n')

  const status = reviewStatus({ run: prepared.run_dir })
  assert.equal(status.status, 'INVALIDATED')
  assert.equal(status.fresh, false)
  assert.match(status.current_input_drift, /app\.js/)
})

test('status detects workspace scope expansion', (t) => {
  const { repository, runRoot } = createRepository(t)
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "unsafe"\nrun(mode)\n')
  const prepared = prepareReview({ repo: repository, runRoot })
  writeFileSync(path.join(repository, 'late.js'), 'export const late = true\n')

  const status = reviewStatus({ run: prepared.run_dir })
  assert.equal(status.status, 'INVALIDATED')
  assert.match(status.invalidation_reason, /untracked/)
})

test('status invalidates a run when executable metadata changes', (t) => {
  const { repository, runRoot } = createRepository(t)
  const appPath = path.join(repository, 'app.js')
  chmodSync(appPath, 0o644)
  writeFileSync(appPath, 'const mode = "unsafe"\nrun(mode)\n')
  const prepared = prepareReview({ repo: repository, runRoot })
  const item = loadManifest(prepared).items.find((candidate) => candidate.path === 'app.js')
  assert.equal(item.after.git_mode, '100644')
  assert.equal(item.after.file_type, 'file')
  chmodSync(appPath, 0o755)

  const status = reviewStatus({ run: prepared.run_dir })

  assert.equal(status.status, 'INVALIDATED')
  assert.equal(status.fresh, false)
  assert.match(status.current_input_drift, /mode/)
})

test('status invalidates a run when a file becomes a symlink with identical bytes', (t) => {
  const { repository, runRoot } = createRepository(t)
  const appPath = path.join(repository, 'app.js')
  writeFileSync(appPath, 'worker.js')
  const prepared = prepareReview({ repo: repository, runRoot, files: ['app.js'] })
  rmSync(appPath)
  symlinkSync('worker.js', appPath)

  const status = reviewStatus({ run: prepared.run_dir })

  assert.equal(status.status, 'INVALIDATED')
  assert.equal(status.fresh, false)
  assert.match(status.current_input_drift, /文件类型/)
})

test('explicit current-state review works without Git or a diff', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'code-review-current-state-test-'))
  const repository = path.join(root, 'plain-project')
  const runRoot = path.join(root, 'runs')
  mkdirSync(repository)
  writeFileSync(path.join(repository, 'feature.js'), 'export const feature = true\n')
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const prepared = prepareReview({ repo: repository, runRoot, files: ['feature.js'] })
  const manifest = loadManifest(prepared)
  const item = manifest.items[0]
  assert.equal(manifest.target.mode, 'files')
  assert.equal(manifest.target.base_commit, undefined)

  markReviewItem({ run: prepared.run_dir, item: item.id, status: 'reviewed' })
  const candidate = writeFindings(root, [
    lineFinding(item.id, {
      severity: 'P3',
      path: 'feature.js',
      existing_code: 'export const feature = true',
      title: 'Current-state observation',
    }),
  ])
  const validated = validateFindings({ run: prepared.run_dir, input: candidate })
  challengeValidatedFindings(root, prepared, validated)
  const result = finalizeReview({
    run: prepared.run_dir,
    verification: writeVerification(root, prepared),
    conclusion: 'APPROVE',
  })
  assert.equal(result.status, 'COMPLETE')
})

test('oversized current-state files are accounted for without being loaded as reviewable', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'code-review-large-file-test-'))
  const repository = path.join(root, 'plain-project')
  const runRoot = path.join(root, 'runs')
  mkdirSync(repository)
  writeFileSync(path.join(repository, 'large.js'), Buffer.alloc(8 * 1024 * 1024 + 1, 0x61))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const prepared = prepareReview({ repo: repository, runRoot, files: ['large.js'] })
  const item = loadManifest(prepared).items[0]

  assert.equal(item.reviewable, false)
  assert.equal(item.excluded_reason, 'file_too_large')
  assert.equal(item.observed_size_bytes, 8 * 1024 * 1024 + 1)
  assert.equal(item.after, null)
  assert.equal(prepared.coverage.excluded, 1)
})

test('prepare emits a compact Agent queue without snapshot digests', (t) => {
  const { repository, runRoot } = createRepository(t)
  const prepared = prepareReview({
    repo: repository,
    runRoot,
    files: ['app.js', 'worker.js'],
  })
  const queueText = readFileSync(prepared.queue_path, 'utf8')
  const queue = JSON.parse(queueText)

  assert.equal(queue.items.length, 2)
  assert.ok(queue.items.every((item) => item.item_id && item.path && item.after?.line_count))
  assert.equal(queueText.includes('sha256'), false)
  assert.equal(queueText.includes('input_digest'), false)
  assert.equal(queueText.includes('scope_digest'), false)
  assert.equal(queueText.includes('snapshots/'), false)
  assert.ok(queueText.length < readFileSync(prepared.manifest_path, 'utf8').length)
})

test('metadata-only changes accept an exact file-level anchor', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  const scriptPath = path.join(repository, 'deploy.sh')
  writeFileSync(scriptPath, '#!/bin/sh\necho deploy\n')
  chmodSync(scriptPath, 0o755)
  git(repository, ['add', 'deploy.sh'])
  git(repository, ['commit', '-qm', 'add executable deploy script'])
  chmodSync(scriptPath, 0o644)

  const prepared = prepareReview({ repo: repository, runRoot })
  const item = loadManifest(prepared).items.find((candidate) => candidate.path === 'deploy.sh')
  assert.deepEqual(item.changed_ranges, { before: [], after: [] })
  assert.deepEqual(item.metadata_changes, ['old mode 100755', 'new mode 100644'])

  markReviewItem({ run: prepared.run_dir, item: item.id, status: 'reviewed' })
  const validated = validateFindings({
    run: prepared.run_dir,
    input: writeFindings(root, [metadataFinding(item)]),
  })
  challengeValidatedFindings(root, prepared, validated)
  const result = finalizeReview({ run: prepared.run_dir, conclusion: 'REQUEST_CHANGES' })
  assert.equal(result.blocking_finding_count, 1)
})

test('file-level anchors reject metadata not present in the frozen item', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  const scriptPath = path.join(repository, 'deploy.sh')
  writeFileSync(scriptPath, '#!/bin/sh\necho deploy\n')
  chmodSync(scriptPath, 0o755)
  git(repository, ['add', 'deploy.sh'])
  git(repository, ['commit', '-qm', 'add executable deploy script'])
  chmodSync(scriptPath, 0o644)
  const prepared = prepareReview({ repo: repository, runRoot })
  const item = loadManifest(prepared).items[0]

  assert.throws(
    () =>
      validateFindings({
        run: prepared.run_dir,
        input: writeFindings(root, [
          metadataFinding(item, { metadata_changes: ['new mode 100777'] }),
        ]),
      }),
    (error) => error.code === 'FINDING_METADATA_MISMATCH',
  )
})

test('candidate shape is enforced from findings.schema.json', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "unsafe"\nrun(mode)\n')
  const prepared = prepareReview({ repo: repository, runRoot })
  const item = loadManifest(prepared).items[0]
  const candidate = lineFinding(item.id)
  candidate.unexpected = true

  assert.throws(
    () => validateFindings({ run: prepared.run_dir, input: writeFindings(root, [candidate]) }),
    (error) => error.code === 'FINDING_SCHEMA_FAILED',
  )
})

test('non-empty candidate findings must be challenged before finalization', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "unsafe"\nrun(mode)\n')
  const prepared = prepareReview({ repo: repository, runRoot })
  const item = loadManifest(prepared).items[0]
  markReviewItem({ run: prepared.run_dir, item: item.id, status: 'reviewed' })
  validateFindings({
    run: prepared.run_dir,
    input: writeFindings(root, [lineFinding(item.id)]),
  })

  assert.throws(
    () => finalizeReview({ run: prepared.run_dir, conclusion: 'REQUEST_CHANGES' }),
    (error) => error.code === 'CHALLENGES_REQUIRED',
  )
})

test('a refuted P1 candidate is not published or treated as blocking', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "unsafe"\nrun(mode)\n')
  const prepared = prepareReview({ repo: repository, runRoot })
  const item = loadManifest(prepared).items[0]
  markReviewItem({ run: prepared.run_dir, item: item.id, status: 'reviewed' })
  const validated = validateFindings({
    run: prepared.run_dir,
    input: writeFindings(root, [lineFinding(item.id)]),
  })
  const findingId = JSON.parse(readFileSync(validated.findings_path, 'utf8')).findings[0].id
  const challenged = challengeFindings({
    run: prepared.run_dir,
    input: writeChallenges(root, [refutedChallengeDecision(findingId)]),
  })
  const result = finalizeReview({
    run: prepared.run_dir,
    verification: writeVerification(root, prepared),
    conclusion: 'APPROVE',
  })
  const confirmed = JSON.parse(readFileSync(challenged.confirmed_findings_path, 'utf8'))

  assert.equal(result.candidate_finding_count, 1)
  assert.equal(result.refuted_finding_count, 1)
  assert.equal(result.finding_count, 0)
  assert.equal(result.challenges_path, challenged.challenges_path)
  assert.equal(result.confirmed_findings_path, challenged.confirmed_findings_path)
  assert.deepEqual(confirmed.findings, [])
})

test('insufficient P1 evidence blocks approval without becoming a published bug', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "unsafe"\nrun(mode)\n')
  const prepared = prepareReview({ repo: repository, runRoot })
  const item = loadManifest(prepared).items[0]
  markReviewItem({ run: prepared.run_dir, item: item.id, status: 'reviewed' })
  const validated = validateFindings({
    run: prepared.run_dir,
    input: writeFindings(root, [lineFinding(item.id)]),
  })
  const findingId = JSON.parse(readFileSync(validated.findings_path, 'utf8')).findings[0].id
  challengeFindings({
    run: prepared.run_dir,
    input: writeChallenges(root, [insufficientChallengeDecision(findingId)]),
  })

  assert.throws(
    () => finalizeReview({ run: prepared.run_dir, conclusion: 'APPROVE' }),
    (error) =>
      error.code === 'CONCLUSION_BLOCKED' && error.details.unresolved_high_risk_count === 1,
  )
  const result = finalizeReview({ run: prepared.run_dir, conclusion: 'COMMENT' })
  assert.equal(result.status, 'PARTIAL')
  assert.equal(result.finding_count, 0)
  assert.equal(result.insufficient_evidence_count, 1)
})

test('insufficient contained P2 evidence is an explicit residual risk but can approve', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "unsafe"\nrun(mode)\n')
  const prepared = prepareReview({ repo: repository, runRoot })
  const item = loadManifest(prepared).items[0]
  markReviewItem({ run: prepared.run_dir, item: item.id, status: 'reviewed' })
  const validated = validateFindings({
    run: prepared.run_dir,
    input: writeFindings(root, [lineFinding(item.id, { severity: 'P2' })]),
  })
  const findingId = JSON.parse(readFileSync(validated.findings_path, 'utf8')).findings[0].id
  challengeFindings({
    run: prepared.run_dir,
    input: writeChallenges(root, [insufficientChallengeDecision(findingId)]),
  })

  const result = finalizeReview({
    run: prepared.run_dir,
    verification: writeVerification(root, prepared),
    conclusion: 'APPROVE',
  })
  assert.equal(result.status, 'COMPLETE')
  assert.equal(result.insufficient_evidence_count, 1)
  assert.equal(result.unresolved_high_risk_count, 0)
})

test('challenge coverage must match every validated candidate exactly once', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  const prepared = prepareReview({ repo: repository, runRoot, files: ['app.js'] })
  const item = loadManifest(prepared).items[0]
  markReviewItem({ run: prepared.run_dir, item: item.id, status: 'reviewed' })
  const validated = validateFindings({
    run: prepared.run_dir,
    input: writeFindings(root, [
      lineFinding(item.id, {
        existing_code: 'const mode = "safe"',
      }),
    ]),
  })
  const findingId = JSON.parse(readFileSync(validated.findings_path, 'utf8')).findings[0].id

  assert.throws(
    () =>
      challengeFindings({
        run: prepared.run_dir,
        input: writeChallenges(root, []),
      }),
    (error) => error.code === 'INCOMPLETE_CHALLENGES',
  )
  assert.throws(
    () =>
      challengeFindings({
        run: prepared.run_dir,
        input: writeChallenges(root, [
          challengeDecision(findingId),
          challengeDecision(findingId),
        ]),
      }),
    (error) => error.code === 'DUPLICATE_CHALLENGE',
  )
})

test('revalidating candidates invalidates earlier challenge decisions', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "unsafe"\nrun(mode)\n')
  const prepared = prepareReview({ repo: repository, runRoot })
  const item = loadManifest(prepared).items[0]
  markReviewItem({ run: prepared.run_dir, item: item.id, status: 'reviewed' })
  const candidatePath = writeFindings(root, [lineFinding(item.id)])
  const validated = validateFindings({ run: prepared.run_dir, input: candidatePath })
  challengeValidatedFindings(root, prepared, validated)

  validateFindings({ run: prepared.run_dir, input: candidatePath })
  const status = reviewStatus({ run: prepared.run_dir })

  assert.equal(status.finding_challenges, null)
  assert.throws(
    () => finalizeReview({ run: prepared.run_dir, conclusion: 'REQUEST_CHANGES' }),
    (error) => error.code === 'CHALLENGES_REQUIRED',
  )
})

test('challenge scope expansion blocks approval without starting another review', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "unsafe"\nrun(mode)\n')
  const prepared = prepareReview({ repo: repository, runRoot })
  const item = loadManifest(prepared).items[0]
  markReviewItem({ run: prepared.run_dir, item: item.id, status: 'reviewed' })
  const validated = validateFindings({
    run: prepared.run_dir,
    input: writeFindings(root, [lineFinding(item.id, { severity: 'P2' })]),
  })
  const findingId = JSON.parse(readFileSync(validated.findings_path, 'utf8')).findings[0].id
  challengeFindings({
    run: prepared.run_dir,
    input: writeChallenges(root, [
      insufficientChallengeDecision(findingId, { scope_status: 'expanded' }),
    ]),
  })

  assert.throws(
    () => finalizeReview({ run: prepared.run_dir, conclusion: 'APPROVE' }),
    (error) => error.code === 'CONCLUSION_BLOCKED' && error.details.scope_expansion_count === 1,
  )
  const result = finalizeReview({ run: prepared.run_dir, conclusion: 'COMMENT' })
  assert.equal(result.status, 'PARTIAL')
  assert.equal(result.scope_expansion_count, 1)
})

test('state items must remain an exact projection of Manifest membership', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  const prepared = prepareReview({
    repo: repository,
    runRoot,
    files: ['app.js', 'worker.js'],
  })
  const state = JSON.parse(readFileSync(prepared.state_path, 'utf8'))
  state.items = [
    {
      ...state.items[0],
      status: 'reviewed',
      reason: null,
    },
  ]
  writeFileSync(prepared.state_path, `${JSON.stringify(state, null, 2)}\n`)

  assert.throws(
    () => validateFindings({ run: prepared.run_dir, input: writeFindings(root, []) }),
    (error) => error.code === 'RUN_INTEGRITY_FAILED',
  )
})

test('validate and finalize reject corrupted frozen snapshots even without findings', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  const prepareCompletedRun = () => {
    const prepared = prepareReview({ repo: repository, runRoot, files: ['app.js'] })
    const item = loadManifest(prepared).items[0]
    markReviewItem({ run: prepared.run_dir, item: item.id, status: 'reviewed' })
    return { prepared, item }
  }

  const beforeValidation = prepareCompletedRun()
  writeFileSync(
    path.join(beforeValidation.prepared.run_dir, beforeValidation.item.after.file),
    'corrupted before validation\n',
  )
  assert.throws(
    () =>
      validateFindings({
        run: beforeValidation.prepared.run_dir,
        input: writeFindings(root, []),
      }),
    (error) => error.code === 'SNAPSHOT_INTEGRITY_FAILED',
  )

  const beforeFinalization = prepareCompletedRun()
  validateFindings({
    run: beforeFinalization.prepared.run_dir,
    input: writeFindings(root, []),
  })
  writeFileSync(
    path.join(beforeFinalization.prepared.run_dir, beforeFinalization.item.after.file),
    'corrupted before finalization\n',
  )
  assert.throws(
    () => finalizeReview({ run: beforeFinalization.prepared.run_dir, conclusion: 'APPROVE' }),
    (error) => error.code === 'SNAPSHOT_INTEGRITY_FAILED',
  )
})

test('a stale empty lock left during lock initialization is recoverable', (t) => {
  const { repository, runRoot } = createRepository(t)
  const prepared = prepareReview({ repo: repository, runRoot, files: ['app.js'] })
  const lockPath = path.join(prepared.run_dir, '.state.lock')
  writeFileSync(lockPath, '')
  const staleTime = new Date(Date.now() - 60_000)
  utimesSync(lockPath, staleTime, staleTime)

  const status = reviewStatus({ run: prepared.run_dir })

  assert.equal(status.status, 'PREPARED')
  assert.equal(existsSync(lockPath), false)
})

test('an empty workspace cannot be approved', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  const prepared = prepareReview({ repo: repository, runRoot })
  validateFindings({ run: prepared.run_dir, input: writeFindings(root, []) })

  assert.equal(prepared.coverage.total, 0)
  assert.throws(
    () => finalizeReview({ run: prepared.run_dir, conclusion: 'APPROVE' }),
    (error) => error.code === 'CONCLUSION_BLOCKED',
  )
})

test('three-dot comparison resolves immutable commits and line anchors', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  const base = git(repository, ['rev-parse', 'HEAD'])
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "unsafe"\nrun(mode)\n')
  git(repository, ['add', 'app.js'])
  git(repository, ['commit', '-qm', 'change mode'])
  const head = git(repository, ['rev-parse', 'HEAD'])

  const prepared = prepareReview({ repo: repository, runRoot, base, head })
  const manifest = loadManifest(prepared)
  const item = manifest.items[0]
  assert.equal(manifest.target.mode, 'range')
  assert.equal(manifest.target.base_commit, base)
  assert.equal(manifest.target.head_commit, head)

  markReviewItem({ run: prepared.run_dir, item: item.id, status: 'reviewed' })
  const validated = validateFindings({
    run: prepared.run_dir,
    input: writeFindings(root, [lineFinding(item.id)]),
  })
  challengeValidatedFindings(root, prepared, validated)
  const result = finalizeReview({ run: prepared.run_dir, conclusion: 'REQUEST_CHANGES' })
  assert.equal(result.status, 'COMPLETE')
})

test('CLI completes the explicit-file protocol', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  const runCli = (args) =>
    JSON.parse(execFileSync(process.execPath, [SCRIPT_PATH, ...args], { encoding: 'utf8' }))
  const prepared = runCli([
    'prepare', '--repo', repository, '--run-root', runRoot, '--file', 'worker.js',
  ])
  const item = loadManifest(prepared).items[0]
  runCli(['mark', '--run', prepared.run_dir, '--item', item.id, '--status', 'reviewed'])
  runCli(['validate', '--run', prepared.run_dir, '--input', writeFindings(root, [])])
  runCli(['verify', '--run', prepared.run_dir, '--input', writeVerification(root, prepared)])
  const result = runCli([
    'finalize', '--run', prepared.run_dir, '--conclusion', 'APPROVE',
  ])
  assert.equal(result.status, 'COMPLETE')
})

test('CLI completes the candidate challenge protocol', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  const runCli = (args) =>
    JSON.parse(execFileSync(process.execPath, [SCRIPT_PATH, ...args], { encoding: 'utf8' }))
  const prepared = runCli([
    'prepare', '--repo', repository, '--run-root', runRoot, '--file', 'app.js',
  ])
  const item = loadManifest(prepared).items[0]
  runCli(['mark', '--run', prepared.run_dir, '--item', item.id, '--status', 'reviewed'])
  const validated = runCli([
    'validate',
    '--run',
    prepared.run_dir,
    '--input',
    writeFindings(root, [
      lineFinding(item.id, {
        severity: 'P3',
        existing_code: 'const mode = "safe"',
      }),
    ]),
  ])
  const findingId = JSON.parse(readFileSync(validated.findings_path, 'utf8')).findings[0].id
  const challenged = runCli([
    'challenge',
    '--run',
    prepared.run_dir,
    '--input',
    writeChallenges(root, [challengeDecision(findingId, { final_severity: 'P3' })]),
  ])
  const result = runCli([
    'finalize',
    '--run',
    prepared.run_dir,
    '--verification',
    writeVerification(root, prepared),
    '--conclusion',
    'APPROVE',
  ])

  assert.equal(challenged.confirmed_finding_count, 1)
  assert.equal(result.finding_count, 1)
  assert.equal(result.status, 'COMPLETE')
})

test('concurrent CLI marks preserve every successful disposition', async (t) => {
  const { repository, runRoot } = createRepository(t)
  const files = Array.from({ length: 16 }, (_, index) => `parallel-${index}.js`)
  for (const [index, file] of files.entries()) {
    writeFileSync(path.join(repository, file), `export const value = ${index}\n`)
  }
  const prepared = prepareReview({ repo: repository, runRoot, files })

  await Promise.all(
    files.map((file) =>
      execFileAsync(process.execPath, [
        SCRIPT_PATH,
        'mark',
        '--run',
        prepared.run_dir,
        '--path',
        file,
        '--status',
        'reviewed',
      ]),
    ),
  )

  const status = reviewStatus({ run: prepared.run_dir })
  assert.equal(status.coverage.reviewed, files.length)
  assert.equal(status.coverage.pending, 0)
})

test('since-run narrows uncommitted workspace to repair delta and blocks new P2/P3 outside delta', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "unsafe"\nrun(mode)\nconst extra = 1\n')
  writeFileSync(path.join(repository, 'worker.js'), 'export const worker = false\n')

  const round1 = prepareReview({ repo: repository, runRoot })
  for (const item of loadManifest(round1).items) {
    markReviewItem({ run: round1.run_dir, item: item.id, status: 'reviewed' })
  }
  const round1App = loadManifest(round1).items.find((item) => item.path === 'app.js')
  const v1 = validateFindings({
    run: round1.run_dir,
    input: writeFindings(root, [lineFinding(round1App.id, { severity: 'P2' })]),
  })
  challengeValidatedFindings(root, round1, v1, { final_severity: 'P2' })
  finalizeReview({ run: round1.run_dir, conclusion: 'REQUEST_CHANGES' })

  // Round 2 only fixes line 1 of app.js; line 3 of app.js and worker.js remain untouched since Round 1.
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "safe-v2"\nrun(mode)\nconst extra = 1\n')
  const round2 = prepareReview({ repo: repository, runRoot, sinceRun: round1.run_dir })
  const manifest2 = loadManifest(round2)
  assert.deepEqual(manifest2.items.map((item) => item.path), ['app.js'])
  assert.deepEqual(manifest2.items[0].changed_ranges.after, [{ start: 1, end: 1 }])
  const queue2 = JSON.parse(readFileSync(round2.queue_path, 'utf8'))
  assert.equal(queue2.target.prior_findings.length, 1)

  markReviewItem({ run: round2.run_dir, item: manifest2.items[0].id, status: 'reviewed' })
  assert.throws(
    () =>
      validateFindings({
        run: round2.run_dir,
        input: writeFindings(root, [
          lineFinding(manifest2.items[0].id, {
            severity: 'P2',
            start_line: 3,
            end_line: 3,
            existing_code: 'const extra = 1',
          }),
        ]),
      }),
    (error) => error.code === 'FINDING_OUTSIDE_REPAIR_DELTA',
  )

  // P1 safety valve on untouched line in the same file and P2 inside repair delta are allowed.
  const priorId = queue2.target.prior_findings[0].id
  const v2 = validateFindings({
    run: round2.run_dir,
    input: writeFindings(
      root,
      [
        lineFinding(manifest2.items[0].id, {
          severity: 'P1',
          start_line: 3,
          end_line: 3,
          existing_code: 'const extra = 1',
        }),
      ],
      {
        prior_finding_verifications: [
          { prior_finding_id: priorId, status: 'resolved', evidence: 'Line 1 switched to safe-v2.' },
        ],
      },
    ),
  })
  challengeValidatedFindings(root, round2, v2, { final_severity: 'P1' })
  finalizeReview({ run: round2.run_dir, conclusion: 'REQUEST_CHANGES' })

  // Round 3 chained on Round 2 still remembers worker.js was already frozen in Round 1.
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "safe-v2"\nrun(mode)\nconst extra = 2\n')
  const round3 = prepareReview({ repo: repository, runRoot, sinceRun: round2.run_dir })
  assert.deepEqual(loadManifest(round3).items.map((item) => item.path), ['app.js'])
})

test('since-run keeps untouched file with unfixed prior finding and invalidates on workspace drift', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "unsafe"\nrun(mode)\n')
  writeFileSync(path.join(repository, 'worker.js'), 'export const worker = false\n')

  const round1 = prepareReview({ repo: repository, runRoot })
  const items1 = loadManifest(round1).items
  for (const item of items1) markReviewItem({ run: round1.run_dir, item: item.id, status: 'reviewed' })
  const workerItem1 = items1.find((item) => item.path === 'worker.js')
  const v1 = validateFindings({
    run: round1.run_dir,
    input: writeFindings(root, [
      lineFinding(workerItem1.id, {
        severity: 'P2',
        path: 'worker.js',
        start_line: 1,
        end_line: 1,
        existing_code: 'export const worker = false',
      }),
    ]),
  })
  challengeValidatedFindings(root, round1, v1, { final_severity: 'P2' })
  finalizeReview({ run: round1.run_dir, conclusion: 'REQUEST_CHANGES' })

  // Edit app.js only; worker.js still carries the unfixed P2 finding from Round 1.
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "safe"\nrun(mode)\n')
  const round2 = prepareReview({ repo: repository, runRoot, sinceRun: round1.run_dir })
  const workerItem2 = loadManifest(round2).items.find((item) => item.path === 'worker.js')
  assert.deepEqual(workerItem2.sources, ['prior_finding'])
  for (const item of loadManifest(round2).items) {
    markReviewItem({ run: round2.run_dir, item: item.id, status: 'reviewed' })
  }
  const priorWorkerId = loadManifest(round2).target.prior_findings[0].id
  const v2 = validateFindings({
    run: round2.run_dir,
    input: writeFindings(
      root,
      [
        lineFinding(workerItem2.id, {
          severity: 'P2',
          prior_finding_id: priorWorkerId,
          path: 'worker.js',
          start_line: 1,
          end_line: 1,
          existing_code: 'export const worker = false',
        }),
      ],
      {
        prior_finding_verifications: [
          {
            prior_finding_id: priorWorkerId,
            status: 'still_open',
            evidence: 'worker.js was not updated in this patch.',
          },
        ],
      },
    ),
  })
  assert.equal(v2.finding_count, 1)

  // Mutating worktree after prepare invalidates the since-run state.
  writeFileSync(path.join(repository, 'worker.js'), 'export const worker = true\n')
  assert.equal(reviewStatus({ run: round2.run_dir }).status, 'INVALIDATED')
})

test('confirmed non-blocking P2 remains published while allowing approval and enforcing P0/P1/P3 blocking invariants', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "unsafe"\nrun(mode)\n')
  const prepared = prepareReview({ repo: repository, runRoot })
  const item = loadManifest(prepared).items[0]
  markReviewItem({ run: prepared.run_dir, item: item.id, status: 'reviewed' })

  assert.throws(
    () =>
      validateFindings({
        run: prepared.run_dir,
        input: writeFindings(root, [lineFinding(item.id, { severity: 'P1', blocking: false })]),
      }),
    (error) => error.code === 'INVALID_BLOCKING_DECISION',
  )

  const validated = validateFindings({
    run: prepared.run_dir,
    input: writeFindings(root, [lineFinding(item.id, { severity: 'P2', blocking: true })]),
  })
  const findingId = JSON.parse(readFileSync(validated.findings_path, 'utf8')).findings[0].id

  assert.throws(
    () =>
      challengeFindings({
        run: prepared.run_dir,
        input: writeChallenges(root, [
          challengeDecision(findingId, { final_severity: 'P1', blocking: false }),
        ]),
      }),
    (error) => error.code === 'INVALID_BLOCKING_DECISION',
  )
  assert.throws(
    () =>
      challengeFindings({
        run: prepared.run_dir,
        input: writeChallenges(root, [
          challengeDecision(findingId, { final_severity: 'P3', blocking: true }),
        ]),
      }),
    (error) => error.code === 'INVALID_BLOCKING_DECISION',
  )

  const challenged = challengeFindings({
    run: prepared.run_dir,
    input: writeChallenges(root, [
      challengeDecision(findingId, {
        final_severity: 'P2',
        blocking: false,
        severity_reason: 'Rare edge case with low user impact; full hashing cache costs more than benefit.',
      }),
    ]),
  })
  const confirmed = JSON.parse(readFileSync(challenged.confirmed_findings_path, 'utf8'))
  assert.equal(confirmed.findings.length, 1)
  assert.equal(confirmed.findings[0].severity, 'P2')
  assert.equal(confirmed.findings[0].blocking, false)
  assert.throws(
    () => finalizeReview({ run: prepared.run_dir, conclusion: 'REQUEST_CHANGES' }),
    (error) => error.code === 'CONCLUSION_BLOCKED',
  )
  const result = finalizeReview({
    run: prepared.run_dir,
    verification: writeVerification(root, prepared),
    conclusion: 'APPROVE',
  })
  assert.equal(result.status, 'COMPLETE')
  assert.equal(result.finding_count, 1)
  assert.equal(result.blocking_finding_count, 0)
})

test('since-run enforces prior blocking verifications, prevents silent drop across rounds, and rejects refuted still_open bypass', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "unsafe"\nrun(mode)\n')
  writeFileSync(path.join(repository, 'worker.js'), 'export const worker = false\n')

  const round1 = prepareReview({ repo: repository, runRoot })
  const items1 = loadManifest(round1).items
  for (const item of items1) markReviewItem({ run: round1.run_dir, item: item.id, status: 'reviewed' })
  const app1 = items1.find((item) => item.path === 'app.js')
  const worker1 = items1.find((item) => item.path === 'worker.js')
  const v1 = validateFindings({
    run: round1.run_dir,
    input: writeFindings(root, [
      lineFinding(app1.id, { severity: 'P1' }),
      lineFinding(worker1.id, {
        severity: 'P2',
        path: 'worker.js',
        existing_code: 'export const worker = false',
      }),
    ]),
  })
  challengeValidatedFindings(root, round1, v1)
  finalizeReview({ run: round1.run_dir, conclusion: 'REQUEST_CHANGES' })

  writeFileSync(path.join(repository, 'app.js'), 'const mode = "safe"\nrun(mode)\n')
  const round2 = prepareReview({ repo: repository, runRoot, sinceRun: round1.run_dir })
  const manifest2 = loadManifest(round2)
  for (const item of manifest2.items) {
    markReviewItem({ run: round2.run_dir, item: item.id, status: 'reviewed' })
  }
  const priorApp = manifest2.target.prior_findings.find((f) => f.path === 'app.js')
  const priorWorker = manifest2.target.prior_findings.find((f) => f.path === 'worker.js')

  assert.throws(
    () =>
      validateFindings({
        run: round2.run_dir,
        input: writeFindings(root, [], {
          prior_finding_verifications: [
            { prior_finding_id: priorApp.id, status: 'resolved', evidence: 'Fixed in app.js.' },
          ],
        }),
      }),
    (error) => error.code === 'INCOMPLETE_PRIOR_VERIFICATIONS',
  )

  const worker2 = manifest2.items.find((item) => item.path === 'worker.js')
  const v2 = validateFindings({
    run: round2.run_dir,
    input: writeFindings(
      root,
      [
        lineFinding(worker2.id, {
          severity: 'P2',
          prior_finding_id: priorWorker.id,
          path: 'worker.js',
          existing_code: 'export const worker = false',
        }),
      ],
      {
        prior_finding_verifications: [
          { prior_finding_id: priorApp.id, status: 'resolved', evidence: 'Fixed in app.js.' },
          { prior_finding_id: priorWorker.id, status: 'still_open', evidence: 'Still false.' },
        ],
      },
    ),
  })
  const openCandidateId = JSON.parse(readFileSync(v2.findings_path, 'utf8')).findings[0].id
  challengeFindings({
    run: round2.run_dir,
    input: writeChallenges(root, [refutedChallengeDecision(openCandidateId)]),
  })
  assert.throws(
    () => finalizeReview({ run: round2.run_dir, conclusion: 'APPROVE' }),
    (error) =>
      error.code === 'CONCLUSION_BLOCKED' && error.details.unverified_prior_blocking_count === 1,
  )
  finalizeReview({ run: round2.run_dir, conclusion: 'COMMENT' })

  writeFileSync(path.join(repository, 'worker.js'), 'export const worker = true\n')
  const round3 = prepareReview({ repo: repository, runRoot, sinceRun: round2.run_dir })
  const manifest3 = loadManifest(round3)
  assert.deepEqual(manifest3.target.prior_findings.map((f) => f.id), [priorWorker.id])
  for (const item of manifest3.items) {
    markReviewItem({ run: round3.run_dir, item: item.id, status: 'reviewed' })
  }
  validateFindings({
    run: round3.run_dir,
    input: writeFindings(root, [], {
      prior_finding_verifications: [
        { prior_finding_id: priorWorker.id, status: 'resolved', evidence: 'worker is now true.' },
      ],
    }),
  })
  const approved = finalizeReview({
    run: round3.run_dir,
    verification: writeVerification(root, round3),
    conclusion: 'APPROVE',
  })
  assert.equal(approved.status, 'COMPLETE')
  assert.equal(approved.chain_approvable, true)
})

test('consecutive_rounds increments only on actual repair attempts and triggers design reassessment on third round', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "unsafe-1"\nrun(mode)\n')

  const round1 = prepareReview({ repo: repository, runRoot })
  const item1 = loadManifest(round1).items[0]
  markReviewItem({ run: round1.run_dir, item: item1.id, status: 'reviewed' })
  const v1 = validateFindings({
    run: round1.run_dir,
    input: writeFindings(root, [lineFinding(item1.id, { existing_code: 'const mode = "unsafe-1"' })]),
  })
  const c1 = challengeValidatedFindings(root, round1, v1)
  const f1 = JSON.parse(readFileSync(c1.confirmed_findings_path, 'utf8')).findings[0]
  assert.equal(f1.consecutive_rounds, 1)
  assert.equal(f1.design_reassessment_required, false)
  finalizeReview({ run: round1.run_dir, conclusion: 'REQUEST_CHANGES' })

  // Re-reviewing identical code without edits must not increment consecutive_rounds.
  const noEditRun = prepareReview({ repo: repository, runRoot, sinceRun: round1.run_dir })
  const noEditItem = loadManifest(noEditRun).items[0]
  markReviewItem({ run: noEditRun.run_dir, item: noEditItem.id, status: 'reviewed' })
  const vNoEdit = validateFindings({
    run: noEditRun.run_dir,
    input: writeFindings(
      root,
      [lineFinding(noEditItem.id, { prior_finding_id: f1.id, existing_code: 'const mode = "unsafe-1"' })],
      { prior_finding_verifications: [{ prior_finding_id: f1.id, status: 'still_open', evidence: 'Untouched.' }] },
    ),
  })
  const cNoEdit = challengeValidatedFindings(root, noEditRun, vNoEdit)
  const fNoEdit = JSON.parse(readFileSync(cNoEdit.confirmed_findings_path, 'utf8')).findings[0]
  assert.equal(fNoEdit.consecutive_rounds, 1)
  finalizeReview({ run: noEditRun.run_dir, conclusion: 'REQUEST_CHANGES' })

  // First failed repair attempt -> consecutive_rounds = 2.
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "unsafe-2"\nrun(mode)\n')
  const round2 = prepareReview({ repo: repository, runRoot, sinceRun: noEditRun.run_dir })
  const item2 = loadManifest(round2).items[0]
  markReviewItem({ run: round2.run_dir, item: item2.id, status: 'reviewed' })
  const v2 = validateFindings({
    run: round2.run_dir,
    input: writeFindings(
      root,
      [lineFinding(item2.id, { prior_finding_id: fNoEdit.id, existing_code: 'const mode = "unsafe-2"' })],
      { prior_finding_verifications: [{ prior_finding_id: fNoEdit.id, status: 'still_open', evidence: 'Still unsafe.' }] },
    ),
  })
  const c2 = challengeValidatedFindings(root, round2, v2)
  const f2 = JSON.parse(readFileSync(c2.confirmed_findings_path, 'utf8')).findings[0]
  assert.equal(f2.consecutive_rounds, 2)
  assert.equal(f2.design_reassessment_required, false)
  finalizeReview({ run: round2.run_dir, conclusion: 'REQUEST_CHANGES' })

  // Second failed repair attempt -> consecutive_rounds = 3 -> design_reassessment_required = true.
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "unsafe-3"\nrun(mode)\n')
  const round3 = prepareReview({ repo: repository, runRoot, sinceRun: round2.run_dir })
  const item3 = loadManifest(round3).items[0]
  markReviewItem({ run: round3.run_dir, item: item3.id, status: 'reviewed' })
  const v3 = validateFindings({
    run: round3.run_dir,
    input: writeFindings(
      root,
      [lineFinding(item3.id, { prior_finding_id: f2.id, existing_code: 'const mode = "unsafe-3"' })],
      { prior_finding_verifications: [{ prior_finding_id: f2.id, status: 'still_open', evidence: 'Still broken.' }] },
    ),
  })
  const c3 = challengeValidatedFindings(root, round3, v3)
  const f3 = JSON.parse(readFileSync(c3.confirmed_findings_path, 'utf8')).findings[0]
  assert.equal(f3.consecutive_rounds, 3)
  assert.equal(f3.design_reassessment_required, true)
  const res3 = finalizeReview({ run: round3.run_dir, conclusion: 'REQUEST_CHANGES' })
  assert.equal(res3.design_reassessment_count, 1)
})

test('since-run carries forward prior unreviewed items until historical coverage gaps are closed', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "unsafe"\nrun(mode)\n')
  writeFileSync(path.join(repository, 'worker.js'), 'export const worker = false\n')

  const round1 = prepareReview({ repo: repository, runRoot })
  const items1 = loadManifest(round1).items
  const app1 = items1.find((item) => item.path === 'app.js')
  const worker1 = items1.find((item) => item.path === 'worker.js')
  markReviewItem({ run: round1.run_dir, item: app1.id, status: 'reviewed' })
  markReviewItem({ run: round1.run_dir, item: worker1.id, status: 'skipped', reason: 'Deferred in round 1' })
  const v1 = validateFindings({
    run: round1.run_dir,
    input: writeFindings(root, [lineFinding(app1.id)]),
  })
  challengeValidatedFindings(root, round1, v1)
  const r1 = finalizeReview({ run: round1.run_dir, conclusion: 'REQUEST_CHANGES' })
  assert.equal(r1.status, 'PARTIAL')
  const priorAppId = JSON.parse(readFileSync(r1.confirmed_findings_path, 'utf8')).findings[0].id

  writeFileSync(path.join(repository, 'app.js'), 'const mode = "safe"\nrun(mode)\n')
  const round2 = prepareReview({ repo: repository, runRoot, sinceRun: round1.run_dir })
  const manifest2 = loadManifest(round2)
  const worker2 = manifest2.items.find((item) => item.path === 'worker.js')
  assert.deepEqual(worker2.sources, ['prior_unreviewed'])
  assert.deepEqual(worker2.changed_ranges.after, [{ start: 1, end: 1 }])

  const app2 = manifest2.items.find((item) => item.path === 'app.js')
  markReviewItem({ run: round2.run_dir, item: app2.id, status: 'reviewed' })
  validateFindings({
    run: round2.run_dir,
    input: writeFindings(root, [], {
      prior_finding_verifications: [
        { prior_finding_id: priorAppId, status: 'resolved', evidence: 'app.js fixed.' },
      ],
    }),
  })
  assert.throws(
    () => finalizeReview({ run: round2.run_dir, conclusion: 'APPROVE' }),
    (error) => error.code === 'CONCLUSION_BLOCKED' && error.details.coverage.pending === 1,
  )

  markReviewItem({ run: round2.run_dir, item: worker2.id, status: 'reviewed' })
  validateFindings({
    run: round2.run_dir,
    input: writeFindings(root, [], {
      prior_finding_verifications: [
        { prior_finding_id: priorAppId, status: 'resolved', evidence: 'app.js fixed.' },
      ],
    }),
  })
  const approved = finalizeReview({
    run: round2.run_dir,
    verification: writeVerification(root, round2),
    conclusion: 'APPROVE',
  })
  assert.equal(approved.status, 'COMPLETE')
})

function downgradeRunToLegacyV2(runDir, { unfinalized = false } = {}) {
  const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
  const manifestPath = path.join(runDir, 'manifest.json')
  const statePath = path.join(runDir, 'state.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const state = JSON.parse(readFileSync(statePath, 'utf8'))
  manifest.schema_version = 2
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  state.schema_version = 2
  state.manifest_digest = hash(readFileSync(manifestPath))
  if (state.validated_findings) {
    const vf = JSON.parse(readFileSync(state.validated_findings.path, 'utf8'))
    vf.schema_version = 2
    delete vf.prior_finding_verifications
    vf.findings = vf.findings.map(({ contract: _c, blocking: _b, ...rest }) => rest)
    writeFileSync(state.validated_findings.path, `${JSON.stringify(vf, null, 2)}\n`)
    state.validated_findings.sha256 = hash(readFileSync(state.validated_findings.path))
    delete state.validated_findings.prior_verification_count
  }
  if (state.finding_challenges?.confirmed_findings_path) {
    const cf = JSON.parse(readFileSync(state.finding_challenges.confirmed_findings_path, 'utf8'))
    cf.schema_version = 2
    cf.findings = cf.findings.map(
      ({ contract: _c, blocking: _b, consecutive_rounds: _r, design_reassessment_required: _d, ...rest }) => rest,
    )
    writeFileSync(state.finding_challenges.confirmed_findings_path, `${JSON.stringify(cf, null, 2)}\n`)
    state.finding_challenges.confirmed_findings_sha256 = hash(
      readFileSync(state.finding_challenges.confirmed_findings_path),
    )
  }
  if (unfinalized) state.status = 'PREPARED'
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`)
}

test('legacy schema_version 2 runs remain read-only and block chain approval when intermediate verification is missing', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "unsafe"\nrun(mode)\n')
  const round1 = prepareReview({ repo: repository, runRoot })
  const item1 = loadManifest(round1).items[0]
  markReviewItem({ run: round1.run_dir, item: item1.id, status: 'reviewed' })
  const v1 = validateFindings({
    run: round1.run_dir,
    input: writeFindings(root, [lineFinding(item1.id, { severity: 'P2' })]),
  })
  challengeValidatedFindings(root, round1, v1, { final_severity: 'P2' })
  finalizeReview({ run: round1.run_dir, conclusion: 'REQUEST_CHANGES' })
  downgradeRunToLegacyV2(round1.run_dir)

  assert.throws(
    () => markReviewItem({ run: round1.run_dir, item: item1.id, status: 'reviewed' }),
    (error) => error.code === 'READ_ONLY_LEGACY_RUN',
  )

  writeFileSync(path.join(repository, 'app.js'), 'const mode = "partial"\nrun(mode)\n')
  const round2 = prepareReview({ repo: repository, runRoot, sinceRun: round1.run_dir })
  const m2 = loadManifest(round2)
  assert.equal(m2.target.prior_findings[0].blocking, true)
  assert.equal(m2.target.prior_findings[0].contract_missing, true)
  for (const item of m2.items) markReviewItem({ run: round2.run_dir, item: item.id, status: 'reviewed' })
  validateFindings({
    run: round2.run_dir,
    input: writeFindings(root, [], {
      prior_finding_verifications: [
        { prior_finding_id: m2.target.prior_findings[0].id, status: 'resolved', evidence: 'Checked.' },
      ],
    }),
  })
  finalizeReview({ run: round2.run_dir, conclusion: 'COMMENT' })
  downgradeRunToLegacyV2(round2.run_dir)

  writeFileSync(path.join(repository, 'app.js'), 'const mode = "safe"\nrun(mode)\n')
  const round3 = prepareReview({ repo: repository, runRoot, sinceRun: round2.run_dir })
  const m3 = loadManifest(round3)
  assert.equal(m3.target.chain_approvable, false)
  assert.deepEqual(m3.target.chain_approval_blockers, ['legacy_unverified_prior_findings'])
  for (const item of m3.items) markReviewItem({ run: round3.run_dir, item: item.id, status: 'reviewed' })
  validateFindings({ run: round3.run_dir, input: writeFindings(root, []) })
  assert.throws(
    () => finalizeReview({ run: round3.run_dir, conclusion: 'APPROVE' }),
    (error) =>
      error.code === 'CONCLUSION_BLOCKED' &&
      error.details.chain_approval_blockers.includes('legacy_unverified_prior_findings'),
  )
  const partialResult = finalizeReview({ run: round3.run_dir, conclusion: 'COMMENT' })
  assert.equal(partialResult.status, 'PARTIAL')
})

test('prior verification contradictions, non-since-run misuse, and non-boolean blocking leave no partial artifacts on disk', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "unsafe"\nrun(mode)\n')
  const round1 = prepareReview({ repo: repository, runRoot })
  const item1 = loadManifest(round1).items[0]
  markReviewItem({ run: round1.run_dir, item: item1.id, status: 'reviewed' })

  assert.throws(
    () =>
      validateFindings({
        run: round1.run_dir,
        input: writeFindings(root, [lineFinding(item1.id, { prior_finding_id: 'unexpected' })]),
      }),
    (error) => error.code === 'UNEXPECTED_PRIOR_FINDING_ID',
  )
  assert.throws(
    () =>
      validateFindings({
        run: round1.run_dir,
        input: writeFindings(root, [], {
          prior_finding_verifications: [{ prior_finding_id: 'x', status: 'resolved', evidence: 'no' }],
        }),
      }),
    (error) => error.code === 'UNEXPECTED_PRIOR_VERIFICATIONS',
  )
  assert.throws(
    () =>
      validateFindings({
        run: round1.run_dir,
        input: writeFindings(root, [lineFinding(item1.id, { severity: 'P2', blocking: 'false' })]),
      }),
    (error) => error.code === 'FINDING_SCHEMA_FAILED',
  )
  assert.equal(existsSync(path.join(round1.run_dir, 'validated-findings.json')), false)
  assert.equal(JSON.parse(readFileSync(round1.state_path, 'utf8')).validated_findings, null)

  const v1 = validateFindings({
    run: round1.run_dir,
    input: writeFindings(root, [lineFinding(item1.id, { severity: 'P2' })]),
  })
  const f1Id = JSON.parse(readFileSync(v1.findings_path, 'utf8')).findings[0].id
  const missingBlocking = challengeDecision(f1Id, { final_severity: 'P2' })
  delete missingBlocking.blocking
  assert.throws(
    () => challengeFindings({ run: round1.run_dir, input: writeChallenges(root, [missingBlocking]) }),
    (error) => error.code === 'CHALLENGE_SCHEMA_FAILED',
  )
  assert.equal(existsSync(path.join(round1.run_dir, 'finding-challenges.json')), false)
  assert.equal(existsSync(path.join(round1.run_dir, 'confirmed-findings.json')), false)

  challengeValidatedFindings(root, round1, v1, { final_severity: 'P2' })
  const r1 = finalizeReview({ run: round1.run_dir, conclusion: 'REQUEST_CHANGES' })
  const priorId = JSON.parse(readFileSync(r1.confirmed_findings_path, 'utf8')).findings[0].id

  writeFileSync(path.join(repository, 'app.js'), 'const mode = "still-unsafe"\nrun(mode)\n')
  const round2 = prepareReview({ repo: repository, runRoot, sinceRun: round1.run_dir })
  const item2 = loadManifest(round2).items[0]
  markReviewItem({ run: round2.run_dir, item: item2.id, status: 'reviewed' })
  for (const [expectedCode, findings, verifications] of [
    ['UNKNOWN_PRIOR_FINDING_ID', [], [{ prior_finding_id: 'unknown', status: 'resolved', evidence: 'bad' }]],
    [
      'DUPLICATE_PRIOR_VERIFICATION',
      [],
      [
        { prior_finding_id: priorId, status: 'resolved', evidence: '1' },
        { prior_finding_id: priorId, status: 'resolved', evidence: '2' },
      ],
    ],
    ['STILL_OPEN_WITHOUT_FINDING', [], [{ prior_finding_id: priorId, status: 'still_open', evidence: 'no finding' }]],
    [
      'CONFLICTING_PRIOR_VERIFICATION',
      [lineFinding(item2.id, { prior_finding_id: priorId, existing_code: 'const mode = "still-unsafe"' })],
      [{ prior_finding_id: priorId, status: 'resolved', evidence: 'contradicts candidate' }],
    ],
  ]) {
    assert.throws(
      () =>
        validateFindings({
          run: round2.run_dir,
          input: writeFindings(root, findings, { prior_finding_verifications: verifications }),
        }),
      (error) => error.code === expectedCode,
    )
  }
  assert.equal(existsSync(path.join(round2.run_dir, 'validated-findings.json')), false)
  assert.equal(JSON.parse(readFileSync(round2.state_path, 'utf8')).status, 'REVIEWING')
})

test('CLI structured stderr and on-disk artifacts block chain approval on prior hazards and oversized files', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "unsafe"\nrun(mode)\n')
  writeFileSync(path.join(repository, 'worker.js'), Buffer.alloc(8 * 1024 * 1024 + 1, 0x61))

  const round1 = prepareReview({ repo: repository, runRoot })
  const items1 = loadManifest(round1).items
  const app1 = items1.find((item) => item.path === 'app.js')
  markReviewItem({ run: round1.run_dir, item: app1.id, status: 'reviewed' })
  const v1 = validateFindings({
    run: round1.run_dir,
    input: writeFindings(root, [lineFinding(app1.id, { severity: 'P1' })]),
  })
  const f1Id = JSON.parse(readFileSync(v1.findings_path, 'utf8')).findings[0].id
  challengeFindings({
    run: round1.run_dir,
    input: writeChallenges(root, [
      insufficientChallengeDecision(f1Id, { scope_status: 'expanded' }),
    ]),
  })
  finalizeReview({ run: round1.run_dir, conclusion: 'COMMENT' })

  writeFileSync(path.join(repository, 'app.js'), 'const mode = "safe"\nrun(mode)\n')
  const round2 = prepareReview({ repo: repository, runRoot, sinceRun: round1.run_dir })
  const queue2 = JSON.parse(readFileSync(round2.queue_path, 'utf8'))
  assert.equal(queue2.target.chain_approvable, false)
  assert.deepEqual(
    queue2.target.chain_approval_blockers.sort(),
    ['prior_scope_expansion', 'prior_unresolved_high_risk'],
  )
  const workerQueueItem = queue2.items.find((item) => item.path === 'worker.js')
  assert.equal(workerQueueItem.change_type, 'M')
  assert.equal(workerQueueItem.excluded_reason, 'file_too_large')
  assert.equal(workerQueueItem.reviewable, false)

  const app2 = loadManifest(round2).items.find((item) => item.path === 'app.js')
  markReviewItem({ run: round2.run_dir, item: app2.id, status: 'reviewed' })
  validateFindings({ run: round2.run_dir, input: writeFindings(root, []) })

  const cliFailure = spawnSync(
    process.execPath,
    [SCRIPT_PATH, 'finalize', '--run', round2.run_dir, '--conclusion', 'APPROVE'],
    { encoding: 'utf8' },
  )
  assert.equal(cliFailure.status, 1)
  const stderrJson = JSON.parse(cliFailure.stderr)
  assert.equal(stderrJson.status, 'ERROR')
  assert.equal(stderrJson.code, 'CONCLUSION_BLOCKED')
  assert.deepEqual(stderrJson.details.allowed_conclusions, ['COMMENT'])
  assert.equal(stderrJson.details.coverage.excluded, 1)
  assert.equal(existsSync(path.join(round2.run_dir, 'result.json')), false)
  assert.equal(JSON.parse(readFileSync(round2.state_path, 'utf8')).conclusion, null)

  finalizeReview({ run: round2.run_dir, conclusion: 'COMMENT' })
  const onDiskResult = JSON.parse(readFileSync(path.join(round2.run_dir, 'result.json'), 'utf8'))
  assert.equal(onDiskResult.status, 'PARTIAL')
  assert.equal(onDiskResult.conclusion, 'COMMENT')
  assert.equal(onDiskResult.chain_approvable, false)
})

test('tampered confirmed-findings blocking projection fails finalize and drifted unfinalized v2 stays byte-immutable', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "unsafe"\nrun(mode)\n')
  const prepared = prepareReview({ repo: repository, runRoot })
  const item = loadManifest(prepared).items[0]
  markReviewItem({ run: prepared.run_dir, item: item.id, status: 'reviewed' })
  const validated = validateFindings({
    run: prepared.run_dir,
    input: writeFindings(root, [lineFinding(item.id, { severity: 'P2' })]),
  })
  const challenged = challengeValidatedFindings(root, prepared, validated, {
    final_severity: 'P2',
    blocking: true,
  })

  // Tamper with confirmed-findings.json on disk (flipping blocking: true -> false) and re-hash state.json.
  const confirmedDoc = JSON.parse(readFileSync(challenged.confirmed_findings_path, 'utf8'))
  confirmedDoc.findings[0].blocking = false
  writeFileSync(challenged.confirmed_findings_path, `${JSON.stringify(confirmedDoc, null, 2)}\n`)
  const stateDoc = JSON.parse(readFileSync(prepared.state_path, 'utf8'))
  stateDoc.finding_challenges.confirmed_findings_sha256 = createHash('sha256')
    .update(readFileSync(challenged.confirmed_findings_path))
    .digest('hex')
  writeFileSync(prepared.state_path, `${JSON.stringify(stateDoc, null, 2)}\n`)

  assert.throws(
    () => finalizeReview({ run: prepared.run_dir, conclusion: 'APPROVE' }),
    (error) => error.code === 'CONFIRMED_FINDINGS_PROJECTION_FAILED',
  )
  assert.equal(existsSync(path.join(prepared.run_dir, 'result.json')), false)

  // Unfinalized legacy v2 run reports drift without mutating state.json or manifest.json on disk.
  const v2Run = prepareReview({ repo: repository, runRoot })
  downgradeRunToLegacyV2(v2Run.run_dir, { unfinalized: true })
  const beforeManifestBytes = readFileSync(v2Run.manifest_path)
  const beforeStateBytes = readFileSync(v2Run.state_path)
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "drifted"\nrun(mode)\n')
  const status = reviewStatus({ run: v2Run.run_dir })
  assert.equal(status.fresh, false)
  assert.ok(status.current_input_drift)
  assert.equal(readFileSync(v2Run.manifest_path).equals(beforeManifestBytes), true)
  assert.equal(readFileSync(v2Run.state_path).equals(beforeStateBytes), true)
})

test('still_open preserves prior blocking obligation and unrelated header edits do not increment consecutive_rounds', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  writeFileSync(path.join(repository, 'app.js'), '// v0\nconst mode = "unsafe"\nrun(mode)\n')
  const round1 = prepareReview({ repo: repository, runRoot })
  const item1 = loadManifest(round1).items[0]
  markReviewItem({ run: round1.run_dir, item: item1.id, status: 'reviewed' })
  const v1 = validateFindings({
    run: round1.run_dir,
    input: writeFindings(root, [
      lineFinding(item1.id, { severity: 'P2', start_line: 2, end_line: 2 }),
    ]),
  })
  challengeValidatedFindings(root, round1, v1, { final_severity: 'P2', blocking: true })
  const r1 = finalizeReview({ run: round1.run_dir, conclusion: 'REQUEST_CHANGES' })
  const priorId = JSON.parse(readFileSync(r1.confirmed_findings_path, 'utf8')).findings[0].id

  // P1-1: Without resolving the bug, still_open cannot downgrade blocking: true -> false.
  const round2 = prepareReview({ repo: repository, runRoot, sinceRun: round1.run_dir })
  const item2 = loadManifest(round2).items[0]
  markReviewItem({ run: round2.run_dir, item: item2.id, status: 'reviewed' })
  assert.throws(
    () =>
      validateFindings({
        run: round2.run_dir,
        input: writeFindings(
          root,
          [lineFinding(item2.id, { severity: 'P2', blocking: false, prior_finding_id: priorId, start_line: 2, end_line: 2 })],
          { prior_finding_verifications: [{ prior_finding_id: priorId, status: 'still_open', evidence: 'Open.' }] },
        ),
      }),
    (error) => error.code === 'PRIOR_BLOCKING_OBLIGATION_PRESERVED',
  )
  const v2 = validateFindings({
    run: round2.run_dir,
    input: writeFindings(
      root,
      [lineFinding(item2.id, { severity: 'P2', prior_finding_id: priorId, start_line: 2, end_line: 2 })],
      { prior_finding_verifications: [{ prior_finding_id: priorId, status: 'still_open', evidence: 'Open.' }] },
    ),
  })
  const f2CandidateId = JSON.parse(readFileSync(v2.findings_path, 'utf8')).findings[0].id
  assert.throws(
    () =>
      challengeFindings({
        run: round2.run_dir,
        input: writeChallenges(root, [challengeDecision(f2CandidateId, { final_severity: 'P2', blocking: false })]),
      }),
    (error) => error.code === 'PRIOR_BLOCKING_OBLIGATION_PRESERVED',
  )
  challengeValidatedFindings(root, round2, v2, { final_severity: 'P2', blocking: true })
  const r2 = finalizeReview({ run: round2.run_dir, conclusion: 'REQUEST_CHANGES' })
  let prior = JSON.parse(readFileSync(r2.confirmed_findings_path, 'utf8')).findings[0]

  // P2-1: Two unrelated copyright header edits shift line numbers without counting as failed repairs.
  let previousRun = round2
  for (const [step, header] of [[1, '// Copyright 2025\n// License MIT'], [2, '// Copyright 2026\n// License Apache']].entries()) {
    writeFileSync(path.join(repository, 'app.js'), `${header}\nconst mode = "unsafe"\nrun(mode)\n`)
    const nextRun = prepareReview({ repo: repository, runRoot, sinceRun: previousRun.run_dir })
    const nextItem = loadManifest(nextRun).items[0]
    markReviewItem({ run: nextRun.run_dir, item: nextItem.id, status: 'reviewed' })
    const vn = validateFindings({
      run: nextRun.run_dir,
      input: writeFindings(
        root,
        [lineFinding(nextItem.id, { severity: 'P2', prior_finding_id: prior.id, start_line: 3, end_line: 3 })],
        { prior_finding_verifications: [{ prior_finding_id: prior.id, status: 'still_open', evidence: `Header edit ${step}` }] },
      ),
    })
    const cn = challengeValidatedFindings(root, nextRun, vn, { final_severity: 'P2', blocking: true })
    prior = JSON.parse(readFileSync(cn.confirmed_findings_path, 'utf8')).findings[0]
    assert.equal(prior.consecutive_rounds, 1)
    assert.equal(prior.design_reassessment_required, false)
    const rn = finalizeReview({ run: nextRun.run_dir, conclusion: 'REQUEST_CHANGES' })
    assert.equal(rn.design_reassessment_count, 0)
    previousRun = nextRun
  }
})

test('since-run preserves unreviewed staged layer even when working tree is restored to HEAD', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  writeFileSync(path.join(repository, 'worker.js'), 'export const worker = "staged-secret"\n')
  git(repository, ['add', 'worker.js'])
  writeFileSync(path.join(repository, 'worker.js'), 'export const worker = true\n')

  const round1 = prepareReview({ repo: repository, runRoot })
  const items1 = loadManifest(round1).items
  const stagedWorker1 = items1.find((item) => item.path === 'worker.js' && item.sources[0] === 'staged')
  const unstagedWorker1 = items1.find((item) => item.path === 'worker.js' && item.sources[0] === 'unstaged')
  markReviewItem({ run: round1.run_dir, item: stagedWorker1.id, status: 'skipped', reason: 'Deferred staged check' })
  markReviewItem({ run: round1.run_dir, item: unstagedWorker1.id, status: 'reviewed' })
  validateFindings({ run: round1.run_dir, input: writeFindings(root, []) })
  const r1 = finalizeReview({ run: round1.run_dir, conclusion: 'COMMENT' })
  assert.equal(r1.status, 'PARTIAL')

  writeFileSync(path.join(repository, 'app.js'), 'const mode = "safe-updated"\nrun(mode)\n')
  const round2 = prepareReview({ repo: repository, runRoot, sinceRun: round1.run_dir })
  const queue2 = JSON.parse(readFileSync(round2.queue_path, 'utf8'))
  const stagedWorker2 = queue2.items.find((item) => item.path === 'worker.js' && item.sources[0] === 'staged')
  assert.ok(stagedWorker2, 'unreviewed staged worker.js must remain in since-run queue')
  assert.deepEqual(stagedWorker2.changed_ranges.after, [{ start: 1, end: 1 }])

  const app2 = queue2.items.find((item) => item.path === 'app.js')
  markReviewItem({ run: round2.run_dir, item: app2.item_id, status: 'reviewed' })
  validateFindings({ run: round2.run_dir, input: writeFindings(root, []) })
  recordVerification({ run: round2.run_dir, input: writeVerification(root, round2) })
  assert.throws(
    () => finalizeReview({ run: round2.run_dir, conclusion: 'APPROVE' }),
    (error) => error.code === 'CONCLUSION_BLOCKED' && error.details.coverage.pending === 1,
  )

  markReviewItem({ run: round2.run_dir, item: stagedWorker2.item_id, status: 'reviewed' })
  validateFindings({ run: round2.run_dir, input: writeFindings(root, []) })
  const approved = finalizeReview({ run: round2.run_dir, conclusion: 'APPROVE' })
  assert.equal(approved.status, 'COMPLETE')
  assert.equal(approved.conclusion, 'APPROVE')
})

test('committed unreviewed staged change blocks approval even after worktree restore and unrelated edits until actually reviewed', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  writeFileSync(path.join(repository, 'worker.js'), 'export const worker = "staged-secret"\n')
  git(repository, ['add', 'worker.js'])
  writeFileSync(path.join(repository, 'worker.js'), 'export const worker = true\n')

  const round1 = prepareReview({ repo: repository, runRoot })
  const items1 = loadManifest(round1).items
  const staged1 = items1.find((item) => item.path === 'worker.js' && item.sources[0] === 'staged')
  const unstaged1 = items1.find((item) => item.path === 'worker.js' && item.sources[0] === 'unstaged')
  markReviewItem({ run: round1.run_dir, item: staged1.id, status: 'skipped', reason: 'Skipped staged' })
  markReviewItem({ run: round1.run_dir, item: unstaged1.id, status: 'reviewed' })
  validateFindings({ run: round1.run_dir, input: writeFindings(root, []) })
  finalizeReview({ run: round1.run_dir, conclusion: 'COMMENT' })

  // Commit the unreviewed staged change while worktree still holds the original line.
  git(repository, ['commit', '-qm', 'commit unreviewed staged worker'])
  const round2Restored = prepareReview({ repo: repository, runRoot, sinceRun: round1.run_dir })
  assert.equal(round2Restored.target.chain_approvable, false)
  assert.equal(round2Restored.target.prior_reviewed_complete, false)
  assert.ok(round2Restored.target.chain_approval_blockers.includes('unverified_historical_coverage'))

  // Appending an unrelated comment in worktree only diffs line 2; HEAD/index still hold unreviewed line 1.
  writeFileSync(path.join(repository, 'worker.js'), 'export const worker = true\n// unrelated note\n')
  const round2Comment = prepareReview({ repo: repository, runRoot, sinceRun: round1.run_dir })
  assert.equal(round2Comment.target.chain_approvable, false)
  assert.ok(round2Comment.target.chain_approval_blockers.includes('unverified_historical_coverage'))
  for (const item of loadManifest(round2Comment).items) {
    markReviewItem({ run: round2Comment.run_dir, item: item.id, status: 'reviewed' })
  }
  validateFindings({ run: round2Comment.run_dir, input: writeFindings(root, []) })
  recordVerification({ run: round2Comment.run_dir, input: writeVerification(root, round2Comment) })
  assert.throws(
    () => finalizeReview({ run: round2Comment.run_dir, conclusion: 'APPROVE' }),
    (error) =>
      error.code === 'CONCLUSION_BLOCKED' &&
      error.details.chain_approval_blockers.includes('unverified_historical_coverage'),
  )
  finalizeReview({ run: round2Comment.run_dir, conclusion: 'COMMENT' })

  // Editing another file in Round 3 still preserves the unverified historical coverage blocker.
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "safe-v3"\nrun(mode)\n')
  const round3Blocked = prepareReview({ repo: repository, runRoot, sinceRun: round2Comment.run_dir })
  assert.equal(round3Blocked.target.chain_approvable, false)
  assert.ok(round3Blocked.target.chain_approval_blockers.includes('unverified_historical_coverage'))

  // Once worktree reconciles with HEAD so the committed line is actually queued and reviewed, approval unlocks.
  git(repository, ['checkout', '--', 'worker.js'])
  const round3Reconciled = prepareReview({ repo: repository, runRoot, sinceRun: round2Comment.run_dir })
  assert.equal(round3Reconciled.target.chain_approvable, true)
  for (const item of loadManifest(round3Reconciled).items) {
    markReviewItem({ run: round3Reconciled.run_dir, item: item.id, status: 'reviewed' })
  }
  validateFindings({ run: round3Reconciled.run_dir, input: writeFindings(root, []) })
  const approved = finalizeReview({
    run: round3Reconciled.run_dir,
    verification: writeVerification(root, round3Reconciled),
    conclusion: 'APPROVE',
  })
  assert.equal(approved.status, 'COMPLETE')
  assert.equal(approved.conclusion, 'APPROVE')
})

test('missing verification blocks approval while COMMENT runs awaiting verification can close out after tests pass', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "safe-v2"\nrun(mode)\n')
  const prepared = prepareReview({ repo: repository, runRoot })
  const item = loadManifest(prepared).items[0]
  markReviewItem({ run: prepared.run_dir, item: item.id, status: 'reviewed' })
  validateFindings({ run: prepared.run_dir, input: writeFindings(root, []) })

  assert.throws(
    () => finalizeReview({ run: prepared.run_dir, conclusion: 'APPROVE' }),
    (error) =>
      error.code === 'CONCLUSION_BLOCKED' &&
      error.details.verification_status === 'missing' &&
      error.details.verification_ready === false,
  )
  assert.equal(existsSync(path.join(prepared.run_dir, 'result.json')), false)

  const pendingComment = finalizeReview({ run: prepared.run_dir, conclusion: 'COMMENT' })
  assert.equal(pendingComment.status, 'PARTIAL')
  assert.equal(pendingComment.awaiting_verification, true)

  assert.throws(
    () =>
      recordVerification({
        run: prepared.run_dir,
        input: writeVerification(root, prepared, { input_digest: 'wrong-digest' }),
      }),
    (error) => error.code === 'VERIFICATION_INPUT_MISMATCH',
  )
  recordVerification({
    run: prepared.run_dir,
    input: writeVerification(root, prepared, {
      status: 'failed',
      checks: [{ name: 'unit-tests', status: 'failed', evidence: '1 failure' }],
    }),
  })
  assert.throws(
    () => finalizeReview({ run: prepared.run_dir, conclusion: 'APPROVE' }),
    (error) => error.code === 'CONCLUSION_BLOCKED' && error.details.verification_status === 'failed',
  )

  recordVerification({ run: prepared.run_dir, input: writeVerification(root, prepared) })
  const upgraded = finalizeReview({ run: prepared.run_dir, conclusion: 'APPROVE' })
  const diskResult = JSON.parse(readFileSync(path.join(prepared.run_dir, 'result.json'), 'utf8'))
  assert.equal(upgraded.status, 'COMPLETE')
  assert.equal(diskResult.conclusion, 'APPROVE')
  assert.equal(diskResult.awaiting_verification, false)
  assert.equal(diskResult.verification_ready, true)
  assert.throws(
    () => finalizeReview({ run: prepared.run_dir, conclusion: 'COMMENT' }),
    (error) => error.code === 'TERMINAL_RUN',
  )

  // Zero-delta since-run on a COMMENT run also closes cleanly once verified, while empty workspace stays blocked.
  const commentRun = prepareReview({ repo: repository, runRoot })
  markReviewItem({ run: commentRun.run_dir, item: loadManifest(commentRun).items[0].id, status: 'reviewed' })
  validateFindings({ run: commentRun.run_dir, input: writeFindings(root, []) })
  finalizeReview({ run: commentRun.run_dir, conclusion: 'COMMENT' })
  const zeroDelta = prepareReview({ repo: repository, runRoot, sinceRun: commentRun.run_dir })
  assert.equal(zeroDelta.coverage.total, 0)
  validateFindings({ run: zeroDelta.run_dir, input: writeFindings(root, []) })
  assert.throws(
    () => finalizeReview({ run: zeroDelta.run_dir, conclusion: 'APPROVE' }),
    (error) => error.code === 'CONCLUSION_BLOCKED' && error.details.verification_ready === false,
  )
  const zeroDeltaApproved = finalizeReview({
    run: zeroDelta.run_dir,
    verification: writeVerification(root, zeroDelta),
    conclusion: 'APPROVE',
  })
  assert.equal(zeroDeltaApproved.status, 'COMPLETE')
})

test('deleted-file and metadata-only blocking findings preserve verifiable anchors when marked still_open', (t) => {
  const { root, repository, runRoot } = createRepository(t)
  const deployPath = path.join(repository, 'deploy.sh')
  const guardPath = path.join(repository, 'guard.js')
  writeFileSync(deployPath, '#!/bin/sh\necho deploy\n')
  chmodSync(deployPath, 0o755)
  writeFileSync(guardPath, 'export const enforceAuth = true\n')
  git(repository, ['add', 'deploy.sh', 'guard.js'])
  git(repository, ['commit', '-qm', 'add deploy and guard'])

  chmodSync(deployPath, 0o644)
  rmSync(guardPath)
  const round1 = prepareReview({ repo: repository, runRoot })
  const items1 = loadManifest(round1).items
  for (const item of items1) markReviewItem({ run: round1.run_dir, item: item.id, status: 'reviewed' })
  const deploy1 = items1.find((item) => item.path === 'deploy.sh')
  const guard1 = items1.find((item) => item.path === 'guard.js')
  const v1 = validateFindings({
    run: round1.run_dir,
    input: writeFindings(root, [
      metadataFinding(deploy1, { severity: 'P2' }),
      lineFinding(guard1.id, {
        severity: 'P1',
        path: 'guard.js',
        side: 'before',
        start_line: 1,
        end_line: 1,
        existing_code: 'export const enforceAuth = true',
      }),
    ]),
  })
  challengeValidatedFindings(root, round1, v1)
  const r1 = finalizeReview({ run: round1.run_dir, conclusion: 'REQUEST_CHANGES' })
  const r1Findings = JSON.parse(readFileSync(r1.confirmed_findings_path, 'utf8')).findings
  const priorDeploy = r1Findings.find((f) => f.path === 'deploy.sh')
  const priorGuard = r1Findings.find((f) => f.path === 'guard.js')

  // Edit app.js and add a comment to deploy.sh without fixing chmod or restoring guard.js.
  writeFileSync(path.join(repository, 'app.js'), 'const mode = "safe-2"\nrun(mode)\n')
  writeFileSync(deployPath, '#!/bin/sh\n# note\necho deploy\n')
  const round2 = prepareReview({ repo: repository, runRoot, sinceRun: round1.run_dir })
  const items2 = loadManifest(round2).items
  for (const item of items2) markReviewItem({ run: round2.run_dir, item: item.id, status: 'reviewed' })
  const deploy2 = items2.find((item) => item.path === 'deploy.sh')
  const guard2 = items2.find((item) => item.path === 'guard.js')
  assert.ok(guard2 && guard2.change_type === 'D')
  assert.deepEqual(deploy2.metadata_changes, ['old mode 100755', 'new mode 100644'])

  const v2 = validateFindings({
    run: round2.run_dir,
    input: writeFindings(
      root,
      [
        metadataFinding(deploy2, { severity: 'P2', prior_finding_id: priorDeploy.id }),
        lineFinding(guard2.id, {
          severity: 'P1',
          prior_finding_id: priorGuard.id,
          path: 'guard.js',
          side: 'before',
          start_line: 1,
          end_line: 1,
          existing_code: 'export const enforceAuth = true',
        }),
      ],
      {
        prior_finding_verifications: [
          { prior_finding_id: priorDeploy.id, status: 'still_open', evidence: 'Still 0644.' },
          { prior_finding_id: priorGuard.id, status: 'still_open', evidence: 'Still deleted.' },
        ],
      },
    ),
  })
  const c2 = challengeValidatedFindings(root, round2, v2)
  const r2Findings = JSON.parse(readFileSync(c2.confirmed_findings_path, 'utf8')).findings
  assert.equal(r2Findings.find((f) => f.path === 'deploy.sh').consecutive_rounds, 1)
  finalizeReview({ run: round2.run_dir, conclusion: 'REQUEST_CHANGES' })
})
