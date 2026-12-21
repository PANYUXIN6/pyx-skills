import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'review.mjs')

function gitEnv() {
  const nullConfig = process.platform === 'win32' ? 'NUL' : '/dev/null'
  return {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: nullConfig,
    GIT_AUTHOR_NAME: 'Test User',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test User',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    LANG: 'C',
    LC_ALL: 'C',
  }
}

function git(cwd, args) {
  const res = spawnSync('git', ['-C', cwd, ...args], { env: gitEnv(), encoding: 'utf8' })
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`)
  return res.stdout.trim()
}

function runTool(args, input = undefined, scriptPath = SCRIPT) {
  const res = spawnSync(process.execPath, [scriptPath, ...args], {
    env: gitEnv(),
    input,
    encoding: 'utf8',
  })
  return {
    status: res.status,
    stdout: res.stdout ? JSON.parse(res.stdout) : null,
    stderr: res.stderr ? JSON.parse(res.stderr) : null,
  }
}

function withTempDir(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cr-test-'))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function initRepo(dir) {
  git(dir, ['init', '-b', 'main'])
  writeFileSync(path.join(dir, 'a.txt'), 'line1\nline2\nline3\nline4\n')
  writeFileSync(path.join(dir, 'b.txt'), 'alpha\nbeta\ngamma\n')
  git(dir, ['add', '.'])
  git(dir, ['commit', '-m', 'init'])
}

test('workspace scope keeps canceling staged/unstaged layers separate and accounts for exclusions', () => {
  withTempDir((tmp) => {
    const repo = path.join(tmp, 'repo')
    const outRoot = path.join(tmp, 'scopes')
    mkdirSync(repo)
    initRepo(repo)

    // Stage a change, then revert in worktree so HEAD === worktree
    writeFileSync(path.join(repo, 'a.txt'), 'line1\nSTAGED\nline3\nline4\n')
    git(repo, ['add', 'a.txt'])
    writeFileSync(path.join(repo, 'a.txt'), 'line1\nline2\nline3\nline4\n')

    // Untracked text, binary, and oversized (> 8 MiB) files
    writeFileSync(path.join(repo, 'new.txt'), 'hello\nworld\n')
    writeFileSync(path.join(repo, 'bin.dat'), Buffer.from([0, 1, 2, 3]))
    writeFileSync(path.join(repo, 'huge.txt'), Buffer.alloc(8 * 1024 * 1024 + 16, 'a'))

    const res = runTool(['scope', '--repo', repo, '--out-root', outRoot])
    assert.equal(res.status, 0)
    const ids = res.stdout.items.map((i) => i.id)
    assert.deepEqual(ids, ['staged:a.txt', 'unstaged:a.txt', 'untracked:new.txt'])
    const reasons = Object.fromEntries(res.stdout.excluded.map((e) => [e.path, e.reason]))
    assert.equal(reasons['bin.dat'], 'binary')
    assert.equal(reasons['huge.txt'], 'file_too_large')
  })
})

test('workspace scope works on unborn branch with zero commits', () => {
  withTempDir((tmp) => {
    const repo = path.join(tmp, 'repo')
    const outRoot = path.join(tmp, 'scopes')
    mkdirSync(repo)
    git(repo, ['init', '-b', 'main'])
    writeFileSync(path.join(repo, 'first.txt'), 'one\ntwo\n')
    git(repo, ['add', 'first.txt'])
    writeFileSync(path.join(repo, 'draft.txt'), 'draft\n')

    const res = runTool(['scope', '--repo', repo, '--out-root', outRoot])
    assert.equal(res.status, 0)
    assert.equal(res.stdout.target.head_sha, null)
    assert.deepEqual(res.stdout.items.map((i) => i.id), ['staged:first.txt', 'untracked:draft.txt'])
  })
})

test('range scope uses merge-base, detects renames accurately, and rejects invalid/orphan refs', () => {
  withTempDir((tmp) => {
    const repo = path.join(tmp, 'repo')
    const outRoot = path.join(tmp, 'scopes')
    mkdirSync(repo)
    initRepo(repo)

    git(repo, ['checkout', '-b', 'feat'])
    git(repo, ['mv', 'a.txt', 'a_renamed.txt'])
    writeFileSync(path.join(repo, 'a_renamed.txt'), 'line1\nline2\nCHANGED\nline4\n')
    git(repo, ['add', 'a_renamed.txt'])
    git(repo, ['commit', '-m', 'rename and edit line 3'])

    // Advance main independently (must not leak into three-dot diff)
    git(repo, ['checkout', 'main'])
    writeFileSync(path.join(repo, 'b.txt'), 'alpha\nMAIN_ONLY\ngamma\n')
    git(repo, ['add', 'b.txt'])
    git(repo, ['commit', '-m', 'main change'])

    const res = runTool(['scope', '--repo', repo, '--base', 'main', '--head', 'feat', '--out-root', outRoot])
    assert.equal(res.status, 0)
    assert.equal(res.stdout.items.length, 1)
    const item = res.stdout.items[0]
    assert.equal(item.path, 'a_renamed.txt')
    assert.equal(item.old_path, 'a.txt')
    assert.deepEqual(item.changed_ranges.after, ['3'])
    assert.ok(item.metadata_changes.includes('rename from a.txt'))

    const badRef = runTool(['scope', '--repo', repo, '--base', 'missing-ref', '--head', 'feat', '--out-root', outRoot])
    assert.equal(badRef.status, 1)
    assert.equal(badRef.stderr.error.code, 'INVALID_REF')

    git(repo, ['checkout', '--orphan', 'orphan-branch'])
    git(repo, ['rm', '-rf', '.'])
    writeFileSync(path.join(repo, 'solo.txt'), 'solo\n')
    git(repo, ['add', 'solo.txt'])
    git(repo, ['commit', '-m', 'orphan'])
    const noBase = runTool(['scope', '--repo', repo, '--base', 'main', '--head', 'orphan-branch', '--out-root', outRoot])
    assert.equal(noBase.status, 1)
    assert.equal(noBase.stderr.error.code, 'NO_MERGE_BASE')
  })
})
test('verify-anchors validates line code, layer ambiguity, file metadata, and catches drift', () => {
  withTempDir((tmp) => {
    const repo = path.join(tmp, 'repo')
    const outRoot = path.join(tmp, 'scopes')
    mkdirSync(repo)
    initRepo(repo)

    writeFileSync(path.join(repo, 'a.txt'), 'line1\nSTAGED_LINE\nline3\nline4\n')
    git(repo, ['add', 'a.txt'])
    writeFileSync(path.join(repo, 'a.txt'), 'line1\nSTAGED_LINE\nUNSTAGED_LINE\nline4\n')
    chmodSync(path.join(repo, 'b.txt'), 0o755)

    const scopeRes = runTool(['scope', '--repo', repo, '--out-root', outRoot])
    assert.equal(scopeRes.status, 0)
    const scopeDir = scopeRes.stdout.scope_dir

    // Valid line (via stdin with CRLF) + valid file metadata anchor
    const okRes = runTool(
      ['verify-anchors', '--scope', scopeDir, '--input', '-'],
      JSON.stringify({
        anchors: [
          { id: 'F1', severity: 'P1', path: 'a.txt', source: 'unstaged', start_line: 2, end_line: 3, existing_code: 'STAGED_LINE\r\nUNSTAGED_LINE' },
          { id: 'F2', severity: 'P2', path: 'b.txt', anchor_kind: 'file', metadata_changes: ['new mode 100755'] },
        ],
      }),
    )
    assert.equal(okRes.status, 0)
    assert.equal(okRes.stdout.ok, true)
    assert.equal(okRes.stdout.fresh, true)
    assert.equal(okRes.stdout.valid.length, 2)

    // Ambiguous layer, mismatched code, untouched line, fabricated metadata
    const badRes = runTool(
      ['verify-anchors', '--scope', scopeDir, '--input', '-'],
      JSON.stringify([
        { id: 'E1', severity: 'P2', path: 'a.txt', start_line: 2, end_line: 2, existing_code: 'STAGED_LINE' },
        { id: 'E2', severity: 'P1', path: 'a.txt', source: 'unstaged', start_line: 3, end_line: 3, existing_code: 'WRONG' },
        { id: 'E3', severity: 'P2', path: 'a.txt', source: 'unstaged', start_line: 1, end_line: 1, existing_code: 'line1' },
        { id: 'E4', severity: 'P3', path: 'b.txt', anchor_kind: 'file', metadata_changes: ['new mode 120000'] },
      ]),
    )
    assert.equal(badRes.status, 1)
    const codes = Object.fromEntries(badRes.stdout.errors.map((e) => [e.id, e.code]))
    assert.deepEqual(codes, {
      E1: 'AMBIGUOUS_LAYER',
      E2: 'ANCHOR_CODE_MISMATCH',
      E3: 'ANCHOR_NOT_ON_CHANGED_LINE',
      E4: 'METADATA_MISMATCH',
    })

    // Drift detection even when anchor list is omitted
    writeFileSync(path.join(repo, 'a.txt'), 'line1\nSTAGED_LINE\nDRIFTED\nline4\n')
    const driftRes = runTool(['verify-anchors', '--scope', scopeDir])
    assert.equal(driftRes.status, 1)
    assert.equal(driftRes.stdout.fresh, false)
    assert.ok(driftRes.stdout.drift.includes('unstaged:a.txt'))
  })
})

test('explicit --file mode works without Git and allows any valid line', () => {
  withTempDir((tmp) => {
    const dir = path.join(tmp, 'plain')
    const outRoot = path.join(tmp, 'scopes')
    mkdirSync(dir)
    writeFileSync(path.join(dir, 'app.py'), 'def f():\n    return 1\n')

    const scopeRes = runTool(['scope', '--repo', dir, '--file', 'app.py', '--out-root', outRoot])
    assert.equal(scopeRes.status, 0)
    assert.equal(scopeRes.stdout.mode, 'files')

    const okRes = runTool(
      ['verify-anchors', '--scope', scopeRes.stdout.scope_dir, '--input', '-'],
      JSON.stringify([{ severity: 'P2', path: 'app.py', start_line: 2, end_line: 2, existing_code: '    return 1' }]),
    )
    assert.equal(okRes.status, 0)
    assert.equal(okRes.stdout.ok, true)

    const outside = runTool(['scope', '--repo', dir, '--file', '../escape.py', '--out-root', outRoot])
    assert.equal(outside.status, 1)
    assert.equal(outside.stderr.error.code, 'PATH_OUTSIDE_REPO')
  })
})
test('since-scope extracts repair delta, blocks untouched P2/P3, and allows P1 or prior_open', () => {
  withTempDir((tmp) => {
    const repo = path.join(tmp, 'repo')
    const outRoot = path.join(tmp, 'scopes')
    mkdirSync(repo)
    initRepo(repo)

    // Round 1 changes both a.txt and b.txt
    writeFileSync(path.join(repo, 'a.txt'), 'line1\nROUND1_A\nline3\nline4\n')
    writeFileSync(path.join(repo, 'b.txt'), 'alpha\nROUND1_B\ngamma\n')
    const r1 = runTool(['scope', '--repo', repo, '--out-root', outRoot])
    assert.equal(r1.status, 0)

    // Round 2 repairs only line 3 of a.txt; b.txt stays untouched
    writeFileSync(path.join(repo, 'a.txt'), 'line1\nROUND1_A\nREPAIRED_3\nline4\n')
    const r2 = runTool(['scope', '--repo', repo, '--since-scope', r1.stdout.scope_dir, '--out-root', outRoot])
    assert.equal(r2.status, 0)
    assert.equal(r2.stdout.mode, 'since-scope')
    assert.deepEqual(r2.stdout.items.map((i) => i.id), ['unstaged:a.txt'])
    assert.deepEqual(r2.stdout.items[0].changed_ranges.after, ['3'])
    assert.deepEqual(r2.stdout.unchanged_paths, ['b.txt'])

    // New P2 on repair line passes; P1 on untouched b.txt passes; prior_open P2 on untouched b.txt passes
    const okRes = runTool(
      ['verify-anchors', '--scope', r2.stdout.scope_dir, '--input', '-'],
      JSON.stringify([
        { id: 'D1', severity: 'P2', path: 'a.txt', start_line: 3, end_line: 3, existing_code: 'REPAIRED_3' },
        { id: 'D2', severity: 'P1', path: 'b.txt', start_line: 2, end_line: 2, existing_code: 'ROUND1_B' },
        { id: 'D3', severity: 'P2', path: 'b.txt', prior_open: true, start_line: 2, end_line: 2, existing_code: 'ROUND1_B' },
      ]),
    )
    assert.equal(okRes.status, 0)
    assert.equal(okRes.stdout.valid.length, 3)

    // New P2 on untouched line of a.txt and new P3 on untouched b.txt are blocked
    const blocked = runTool(
      ['verify-anchors', '--scope', r2.stdout.scope_dir, '--input', '-'],
      JSON.stringify([
        { id: 'B1', severity: 'P2', path: 'a.txt', start_line: 2, end_line: 2, existing_code: 'ROUND1_A' },
        { id: 'B2', severity: 'P3', path: 'b.txt', start_line: 2, end_line: 2, existing_code: 'ROUND1_B' },
      ]),
    )
    assert.equal(blocked.status, 1)
    assert.deepEqual(
      Object.fromEntries(blocked.stdout.errors.map((e) => [e.id, e.code])),
      { B1: 'OUTSIDE_REPAIR_DELTA', B2: 'OUTSIDE_REPAIR_DELTA' },
    )
  })
})

test('since-scope tracks committed repairs and non-Git --file repairs', () => {
  withTempDir((tmp) => {
    // Committed repair after round 1
    const repo = path.join(tmp, 'repo')
    const outRoot = path.join(tmp, 'scopes')
    mkdirSync(repo)
    initRepo(repo)
    writeFileSync(path.join(repo, 'a.txt'), 'line1\nV1\nline3\nline4\n')
    const r1 = runTool(['scope', '--repo', repo, '--out-root', outRoot])
    assert.equal(r1.status, 0)

    writeFileSync(path.join(repo, 'a.txt'), 'line1\nV2\nline3\nline4\n')
    writeFileSync(path.join(repo, 'c.txt'), 'brand_new\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-m', 'commit repair'])
    const r2 = runTool(['scope', '--repo', repo, '--since-scope', r1.stdout.scope_dir, '--out-root', outRoot])
    assert.equal(r2.status, 0)
    assert.deepEqual(r2.stdout.items.map((i) => i.id), ['committed:a.txt', 'committed:c.txt'])

    // Non-Git explicit file repair
    const plain = path.join(tmp, 'plain')
    mkdirSync(plain)
    writeFileSync(path.join(plain, 'x.py'), 'a = 1\nb = 2\n')
    const f1 = runTool(['scope', '--repo', plain, '--file', 'x.py', '--out-root', outRoot])
    writeFileSync(path.join(plain, 'x.py'), 'a = 1\nb = 99\n')
    const f2 = runTool(['scope', '--repo', plain, '--since-scope', f1.stdout.scope_dir, '--out-root', outRoot])
    assert.equal(f2.status, 0)
    assert.deepEqual(f2.stdout.items[0].changed_ranges.after, ['2'])
  })
})

test('verify-anchors supports renamed before-side anchors, file rename metadata, excluded items, and ambiguous refs', () => {
  withTempDir((tmp) => {
    const repo = path.join(tmp, 'repo')
    const outRoot = path.join(tmp, 'scopes')
    mkdirSync(repo)
    initRepo(repo)

    git(repo, ['checkout', '-b', 'dup'])
    git(repo, ['mv', 'a.txt', 'a2.txt'])
    writeFileSync(path.join(repo, 'a2.txt'), 'line1\nline2\nNEW3\nline4\n')
    writeFileSync(path.join(repo, 'img.bin'), Buffer.from([0, 9, 8]))
    git(repo, ['add', '.'])
    git(repo, ['commit', '-m', 'rename and binary'])
    git(repo, ['tag', 'dup'])

    const ambig = runTool(['scope', '--repo', repo, '--base', 'main', '--head', 'dup', '--out-root', outRoot])
    assert.equal(ambig.status, 1)
    assert.equal(ambig.stderr.error.code, 'AMBIGUOUS_REF')

    const range = runTool(['scope', '--repo', repo, '--base', 'refs/heads/main', '--head', 'refs/heads/dup', '--out-root', outRoot])
    assert.equal(range.status, 0)

    const ok = runTool(
      ['verify-anchors', '--scope', range.stdout.scope_dir, '--input', '-'],
      JSON.stringify([
        { id: 'R1', severity: 'P1', path: 'a.txt', side: 'before', start_line: 3, end_line: 3, existing_code: 'line3' },
        { id: 'R2', severity: 'P3', path: 'a2.txt', anchor_kind: 'file', metadata_changes: ['rename from a.txt', 'rename to a2.txt'] },
      ]),
    )
    assert.equal(ok.status, 0)
    assert.equal(ok.stdout.valid.length, 2)

    const excl = runTool(
      ['verify-anchors', '--scope', range.stdout.scope_dir, '--input', '-'],
      JSON.stringify([{ id: 'X1', severity: 'P2', path: 'img.bin', start_line: 1, end_line: 1, existing_code: 'x' }]),
    )
    assert.equal(excl.status, 1)
    assert.equal(excl.stdout.errors[0].code, 'ANCHOR_ON_EXCLUDED_ITEM')
  })
})

test('symlink-installed CLI executes normally and surfaces errors with non-zero exit', () => {
  withTempDir((tmp) => {
    const skillLink = path.join(tmp, 'linked-code-review')
    symlinkSync(path.resolve(path.dirname(SCRIPT), '..'), skillLink)
    const linkedScript = path.join(skillLink, 'scripts', 'review.mjs')

    const repo = path.join(tmp, 'repo')
    const outRoot = path.join(tmp, 'scopes')
    mkdirSync(repo)
    initRepo(repo)
    writeFileSync(path.join(repo, 'a.txt'), 'line1\nLINKED\nline3\nline4\n')

    const ok = runTool(['scope', '--repo', repo, '--out-root', outRoot], undefined, linkedScript)
    assert.equal(ok.status, 0)
    assert.equal(ok.stdout.mode, 'workspace')
    assert.deepEqual(ok.stdout.items.map((i) => i.id), ['unstaged:a.txt'])

    const missing = runTool(['verify-anchors', '--scope', path.join(tmp, 'no-such-scope')], undefined, linkedScript)
    assert.equal(missing.status, 1)
    assert.ok(missing.stderr?.error?.code)
  })
})

test('symlink boundary blocks parent escape and in-repo out-root while keeping Git terminal symlinks safe', () => {
  withTempDir((tmp) => {
    const outside = path.join(tmp, 'outside')
    const repo = path.join(tmp, 'repo')
    const outRoot = path.join(tmp, 'scopes')
    mkdirSync(outside)
    mkdirSync(repo)
    writeFileSync(path.join(outside, 'secret.txt'), 'TOP_SECRET\n')
    initRepo(repo)
    symlinkSync(outside, path.join(repo, 'dir_link'))
    symlinkSync(path.join(outside, 'secret.txt'), path.join(repo, 'file_link'))

    const parentEsc = runTool(['scope', '--repo', repo, '--file', 'dir_link/secret.txt', '--out-root', outRoot])
    assert.equal(parentEsc.status, 1)
    assert.equal(parentEsc.stderr.error.code, 'SYMLINK_OUTSIDE_REPO')

    const termEsc = runTool(['scope', '--repo', repo, '--file', 'file_link', '--out-root', outRoot])
    assert.equal(termEsc.status, 1)
    assert.equal(termEsc.stderr.error.code, 'SYMLINK_OUTSIDE_REPO')

    const inRepoOut = runTool(['scope', '--repo', repo, '--out-root', path.join(repo, 'nested-scopes')])
    assert.equal(inRepoOut.status, 1)
    assert.equal(inRepoOut.stderr.error.code, 'OUT_ROOT_INSIDE_REPO')

    // Terminal Git symlink records only its target path string, never outside file contents
    git(repo, ['add', 'file_link'])
    const ws = runTool(['scope', '--repo', repo, '--out-root', outRoot])
    assert.equal(ws.status, 0)
    const linkItem = ws.stdout.items.find((i) => i.id === 'staged:file_link')
    assert.ok(linkItem)
    const verifyLink = runTool(
      ['verify-anchors', '--scope', ws.stdout.scope_dir, '--input', '-'],
      JSON.stringify([{ id: 'L1', severity: 'P2', item_id: 'staged:file_link', start_line: 1, end_line: 1, existing_code: path.join(outside, 'secret.txt') }]),
    )
    assert.equal(verifyLink.status, 0)
  })
})

test('color.ui=always, literal glob filenames, and 8 MiB NUL-headed binary behave accurately', () => {
  withTempDir((tmp) => {
    const repo = path.join(tmp, 'repo')
    const outRoot = path.join(tmp, 'scopes')
    mkdirSync(repo)
    initRepo(repo)
    writeFileSync(path.join(repo, 'a'), 'r1\nr2\nr3\n')
    writeFileSync(path.join(repo, '[ab]'), 'g1\ng2\ng3\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-m', 'add glob-like names'])
    git(repo, ['config', 'color.ui', 'always'])

    writeFileSync(path.join(repo, 'a'), 'r1\nEDIT_A\nr3\n')
    writeFileSync(path.join(repo, '[ab]'), 'g1\ng2\nEDIT_GLOB\n')
    const exact8M = Buffer.alloc(8 * 1024 * 1024, 0x41)
    exact8M[0] = 0
    writeFileSync(path.join(repo, 'exact8m.bin'), exact8M)

    const ws = runTool(['scope', '--repo', repo, '--out-root', outRoot])
    assert.equal(ws.status, 0)
    const itemA = ws.stdout.items.find((i) => i.path === 'a')
    const itemGlob = ws.stdout.items.find((i) => i.path === '[ab]')
    assert.deepEqual(itemA.changed_ranges.after, ['2'])
    assert.deepEqual(itemGlob.changed_ranges.after, ['3'])
    assert.ok(ws.stdout.excluded.some((e) => e.path === 'exact8m.bin' && e.reason === 'binary'))
  })
})

test('since-scope preserves Git layers on staged/committed cancel, catches index drift, and handles unborn first commit', () => {
  withTempDir((tmp) => {
    const repo = path.join(tmp, 'repo')
    const outRoot = path.join(tmp, 'scopes')
    mkdirSync(repo)
    initRepo(repo)

    // Round 1 edits a.txt
    writeFileSync(path.join(repo, 'a.txt'), 'line1\nR1\nline3\nline4\n')
    const r1 = runTool(['scope', '--repo', repo, '--out-root', outRoot])
    assert.equal(r1.status, 0)

    // Round 2 fixes a.txt, stages regression in b.txt, reverts worktree b.txt to HEAD
    writeFileSync(path.join(repo, 'a.txt'), 'line1\nR1\nFIX\nline4\n')
    writeFileSync(path.join(repo, 'b.txt'), 'alpha\nSTAGED_BUG\ngamma\n')
    git(repo, ['add', 'b.txt'])
    writeFileSync(path.join(repo, 'b.txt'), 'alpha\nbeta\ngamma\n')

    const r2 = runTool(['scope', '--repo', repo, '--since-scope', r1.stdout.scope_dir, '--out-root', outRoot])
    assert.equal(r2.status, 0)
    const ids = r2.stdout.items.map((i) => i.id).sort()
    assert.deepEqual(ids, ['staged:b.txt', 'unstaged:a.txt', 'unstaged:b.txt'])

    // Index-only change after r2 must trigger drift
    writeFileSync(path.join(repo, 'b.txt'), 'alpha\nSTAGED_BUG_2\ngamma\n')
    git(repo, ['add', 'b.txt'])
    writeFileSync(path.join(repo, 'b.txt'), 'alpha\nbeta\ngamma\n')
    const drift = runTool(['verify-anchors', '--scope', r2.stdout.scope_dir])
    assert.equal(drift.status, 1)
    assert.equal(drift.stdout.fresh, false)
    assert.ok(drift.stdout.drift.includes('staged:b.txt'))

    // Committed regression canceled in worktree must expose both committed and unstaged layers
    git(repo, ['commit', '-m', 'commit b bug'])
    writeFileSync(path.join(repo, 'b.txt'), 'alpha\nbeta\ngamma\n')
    const r3 = runTool(['scope', '--repo', repo, '--since-scope', r1.stdout.scope_dir, '--out-root', outRoot])
    assert.equal(r3.status, 0)
    assert.ok(r3.stdout.items.some((i) => i.id === 'committed:b.txt'))
    assert.ok(r3.stdout.items.some((i) => i.id === 'unstaged:b.txt'))

    // Unborn priorHead -> initial commit adds new file
    const unborn = path.join(tmp, 'unborn')
    mkdirSync(unborn)
    git(unborn, ['init', '-b', 'main'])
    writeFileSync(path.join(unborn, 'first.txt'), 'one\n')
    git(unborn, ['add', 'first.txt'])
    const u1 = runTool(['scope', '--repo', unborn, '--out-root', outRoot])
    assert.equal(u1.status, 0)
    writeFileSync(path.join(unborn, 'second.txt'), 'two\n')
    git(unborn, ['add', '.'])
    git(unborn, ['commit', '-m', 'initial commit'])
    const u2 = runTool(['scope', '--repo', unborn, '--since-scope', u1.stdout.scope_dir, '--out-root', outRoot])
    assert.equal(u2.status, 0)
    assert.deepEqual(u2.stdout.items.map((i) => i.id), ['committed:second.txt'])
  })
})

test('excluded items persist across explicit and Git since-scope chains and trigger drift when changed', () => {
  withTempDir((tmp) => {
    const outRoot = path.join(tmp, 'scopes')
    // Explicit --file mode
    const plain = path.join(tmp, 'plain')
    mkdirSync(plain)
    writeFileSync(path.join(plain, 'b.txt'), 'ok1\nok2\n')
    writeFileSync(path.join(plain, 'bin.dat'), Buffer.from([0, 1, 2, 3]))
    const f1 = runTool(['scope', '--repo', plain, '--file', 'b.txt', '--file', 'bin.dat', '--out-root', outRoot])
    assert.equal(f1.stdout.excluded.length, 1)

    writeFileSync(path.join(plain, 'b.txt'), 'ok1\nchanged\n')
    const f2 = runTool(['scope', '--repo', plain, '--since-scope', f1.stdout.scope_dir, '--out-root', outRoot])
    assert.ok(f2.stdout.excluded.some((e) => e.path === 'bin.dat' && e.reason === 'binary'))

    // Turning excluded binary into text triggers drift on f2 and promotes it to items on re-scope
    writeFileSync(path.join(plain, 'bin.dat'), 'now text\n')
    const f2Drift = runTool(['verify-anchors', '--scope', f2.stdout.scope_dir])
    assert.equal(f2Drift.status, 1)
    assert.equal(f2Drift.stdout.fresh, false)
    const f2Re = runTool(['scope', '--repo', plain, '--since-scope', f1.stdout.scope_dir, '--out-root', outRoot])
    assert.equal(f2Re.stdout.excluded.length, 0)
    assert.ok(f2Re.stdout.items.some((i) => i.path === 'bin.dat'))

    // Git since-scope: adding binary triggers drift, committed binary stays excluded across round 3
    const repo = path.join(tmp, 'repo')
    mkdirSync(repo)
    initRepo(repo)
    writeFileSync(path.join(repo, 'a.txt'), 'line1\nR1\nline3\nline4\n')
    writeFileSync(path.join(repo, 'blob.bin'), Buffer.from([0, 9, 8]))
    const g1 = runTool(['scope', '--repo', repo, '--out-root', outRoot])
    git(repo, ['add', 'blob.bin'])
    git(repo, ['commit', '-m', 'commit binary'])
    const g2 = runTool(['scope', '--repo', repo, '--since-scope', g1.stdout.scope_dir, '--out-root', outRoot])
    assert.ok(g2.stdout.excluded.some((e) => e.path === 'blob.bin'))
    writeFileSync(path.join(repo, 'extra.bin'), Buffer.from([0, 7, 7]))
    const g2Drift = runTool(['verify-anchors', '--scope', g2.stdout.scope_dir])
    assert.equal(g2Drift.status, 1)
    assert.equal(g2Drift.stdout.fresh, false)
    rmSync(path.join(repo, 'extra.bin'))

    writeFileSync(path.join(repo, 'a.txt'), 'line1\nR1\nR3\nline4\n')
    const g3 = runTool(['scope', '--repo', repo, '--since-scope', g2.stdout.scope_dir, '--out-root', outRoot])
    assert.ok(g3.stdout.excluded.some((e) => e.path === 'blob.bin' && e.source === 'prior_excluded'))
  })
})

test('since-scope preserves prior deletion before-anchors and mode metadata for prior_open while sealing new P2', () => {
  withTempDir((tmp) => {
    const repo = path.join(tmp, 'repo')
    const outRoot = path.join(tmp, 'scopes')
    mkdirSync(repo)
    initRepo(repo)

    rmSync(path.join(repo, 'a.txt'))
    chmodSync(path.join(repo, 'b.txt'), 0o755)
    const r1 = runTool(['scope', '--repo', repo, '--out-root', outRoot])
    assert.equal(r1.status, 0)

    writeFileSync(path.join(repo, 'c.txt'), 'new_file\n')
    const r2 = runTool(['scope', '--repo', repo, '--since-scope', r1.stdout.scope_dir, '--out-root', outRoot])
    assert.equal(r2.status, 0)

    const priorOk = runTool(
      ['verify-anchors', '--scope', r2.stdout.scope_dir, '--input', '-'],
      JSON.stringify([
        { id: 'P1', severity: 'P2', path: 'a.txt', side: 'before', prior_open: true, start_line: 2, end_line: 2, existing_code: 'line2' },
        { id: 'P2', severity: 'P2', path: 'b.txt', anchor_kind: 'file', prior_open: true, metadata_changes: ['new mode 100755'] },
      ]),
    )
    assert.equal(priorOk.status, 0)
    assert.equal(priorOk.stdout.valid.length, 2)

    const newBlocked = runTool(
      ['verify-anchors', '--scope', r2.stdout.scope_dir, '--input', '-'],
      JSON.stringify([
        { id: 'N1', severity: 'P2', path: 'a.txt', side: 'before', start_line: 2, end_line: 2, existing_code: 'line2' },
        { id: 'N2', severity: 'P2', path: 'b.txt', anchor_kind: 'file', metadata_changes: ['new mode 100755'] },
      ]),
    )
    assert.equal(newBlocked.status, 1)
    assert.deepEqual(
      Object.fromEntries(newBlocked.stdout.errors.map((e) => [e.id, e.code])),
      { N1: 'OUTSIDE_REPAIR_DELTA', N2: 'OUTSIDE_REPAIR_DELTA' },
    )

    // Editing text of b.txt without fixing mode still lets prior_open verify mode while blocking new P2 on old mode
    writeFileSync(path.join(repo, 'b.txt'), 'alpha\nTEXT_EDIT\ngamma\n')
    const r3 = runTool(['scope', '--repo', repo, '--since-scope', r2.stdout.scope_dir, '--out-root', outRoot])
    assert.equal(r3.status, 0)
    const modePrior = runTool(
      ['verify-anchors', '--scope', r3.stdout.scope_dir, '--input', '-'],
      JSON.stringify([{ id: 'MP', severity: 'P2', path: 'b.txt', anchor_kind: 'file', prior_open: true, metadata_changes: ['new mode 100755'] }]),
    )
    assert.equal(modePrior.status, 0)
    const modeNew = runTool(
      ['verify-anchors', '--scope', r3.stdout.scope_dir, '--input', '-'],
      JSON.stringify([{ id: 'MN', severity: 'P2', path: 'b.txt', anchor_kind: 'file', metadata_changes: ['new mode 100755'] }]),
    )
    assert.equal(modeNew.status, 1)
    assert.equal(modeNew.stdout.errors[0].code, 'METADATA_MISMATCH')
  })
})

test('since-scope seals untouched lines on committed pure rename and scopes rename+edit accurately', () => {
  withTempDir((tmp) => {
    const repo = path.join(tmp, 'repo')
    const outRoot = path.join(tmp, 'scopes')
    mkdirSync(repo)
    initRepo(repo)

    writeFileSync(path.join(repo, 'a.txt'), 'line1\nR1_LINE2\nline3\nline4\n')
    const r1 = runTool(['scope', '--repo', repo, '--out-root', outRoot])
    assert.equal(r1.status, 0)

    git(repo, ['add', 'a.txt'])
    git(repo, ['mv', 'a.txt', 'a_renamed.txt'])
    git(repo, ['commit', '-m', 'pure rename'])
    const r2 = runTool(['scope', '--repo', repo, '--since-scope', r1.stdout.scope_dir, '--out-root', outRoot])
    assert.equal(r2.status, 0)
    const renamed = r2.stdout.items.find((i) => i.path === 'a_renamed.txt')
    assert.ok(renamed)
    assert.equal(renamed.old_path, 'a.txt')
    assert.deepEqual(renamed.changed_ranges.after, [])
    assert.ok(renamed.metadata_changes.includes('rename from a.txt'))

    const blockedLine = runTool(
      ['verify-anchors', '--scope', r2.stdout.scope_dir, '--input', '-'],
      JSON.stringify([{ id: 'RN1', severity: 'P2', path: 'a_renamed.txt', start_line: 1, end_line: 1, existing_code: 'line1' }]),
    )
    assert.equal(blockedLine.status, 1)
    assert.equal(blockedLine.stdout.errors[0].code, 'OUTSIDE_REPAIR_DELTA')

    const okMeta = runTool(
      ['verify-anchors', '--scope', r2.stdout.scope_dir, '--input', '-'],
      JSON.stringify([{ id: 'RN2', severity: 'P3', path: 'a_renamed.txt', anchor_kind: 'file', metadata_changes: ['rename from a.txt', 'rename to a_renamed.txt'] }]),
    )
    assert.equal(okMeta.status, 0)

    // Rename + edit line 3 only opens line 3
    git(repo, ['mv', 'a_renamed.txt', 'a_final.txt'])
    writeFileSync(path.join(repo, 'a_final.txt'), 'line1\nR1_LINE2\nEDITED_3\nline4\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-m', 'rename and edit line 3'])
    const r3 = runTool(['scope', '--repo', repo, '--since-scope', r2.stdout.scope_dir, '--out-root', outRoot])
    assert.equal(r3.status, 0)
    const finalItem = r3.stdout.items.find((i) => i.path === 'a_final.txt')
    assert.deepEqual(finalItem.changed_ranges.after, ['3'])
  })
})

test('since-scope seals prior reviewed lines under partial staging across both staged and unstaged layers', () => {
  withTempDir((tmp) => {
    const repo = path.join(tmp, 'repo')
    const outRoot = path.join(tmp, 'scopes')
    mkdirSync(repo)
    initRepo(repo)

    // Round 1: unstaged edit on line 2
    writeFileSync(path.join(repo, 'a.txt'), 'line1\nR1_LINE2\nline3\nline4\n')
    const r1 = runTool(['scope', '--repo', repo, '--out-root', outRoot])
    assert.equal(r1.status, 0)

    // Round 2a: partially stage ONLY new edit on line 3; line 2 remains unstaged from Round 1
    writeFileSync(path.join(repo, 'a.txt'), 'line1\nline2\nR2_LINE3\nline4\n')
    git(repo, ['add', 'a.txt'])
    writeFileSync(path.join(repo, 'a.txt'), 'line1\nR1_LINE2\nR2_LINE3\nline4\n')

    const r2 = runTool(['scope', '--repo', repo, '--since-scope', r1.stdout.scope_dir, '--out-root', outRoot])
    assert.equal(r2.status, 0)
    const stagedA = r2.stdout.items.find((i) => i.id === 'staged:a.txt')
    const unstagedA = r2.stdout.items.find((i) => i.id === 'unstaged:a.txt')
    assert.deepEqual(stagedA.changed_ranges.after, ['3'])
    assert.deepEqual(unstagedA.changed_ranges.after, [])
    assert.deepEqual(unstagedA.changed_ranges.before, [])

    const blockOld = runTool(
      ['verify-anchors', '--scope', r2.stdout.scope_dir, '--input', '-'],
      JSON.stringify([{ id: 'OLD', severity: 'P2', path: 'a.txt', source: 'unstaged', start_line: 2, end_line: 2, existing_code: 'R1_LINE2' }]),
    )
    assert.equal(blockOld.status, 1)
    assert.equal(blockOld.stdout.errors[0].code, 'OUTSIDE_REPAIR_DELTA')

    const allowNewAndPrior = runTool(
      ['verify-anchors', '--scope', r2.stdout.scope_dir, '--input', '-'],
      JSON.stringify([
        { id: 'NEW', severity: 'P2', path: 'a.txt', source: 'staged', start_line: 3, end_line: 3, existing_code: 'R2_LINE3' },
        { id: 'OPEN', severity: 'P2', path: 'a.txt', source: 'unstaged', prior_open: true, start_line: 2, end_line: 2, existing_code: 'R1_LINE2' },
      ]),
    )
    assert.equal(allowNewAndPrior.status, 0)
    assert.equal(allowNewAndPrior.stdout.valid.length, 2)

    // Round 2b: stage both Round 1 line 2 + new line 3, and edit line 4 in worktree -> line 2 stays sealed on staged too
    writeFileSync(path.join(repo, 'a.txt'), 'line1\nR1_LINE2\nR2_LINE3\nline4\n')
    git(repo, ['add', 'a.txt'])
    writeFileSync(path.join(repo, 'a.txt'), 'line1\nR1_LINE2\nR2_LINE3\nR2_LINE4\n')
    const r2b = runTool(['scope', '--repo', repo, '--since-scope', r1.stdout.scope_dir, '--out-root', outRoot])
    assert.equal(r2b.status, 0)
    assert.deepEqual(r2b.stdout.items.find((i) => i.id === 'staged:a.txt').changed_ranges.after, ['3'])
    assert.deepEqual(r2b.stdout.items.find((i) => i.id === 'unstaged:a.txt').changed_ranges.after, ['4'])
    const blockStagedOld = runTool(
      ['verify-anchors', '--scope', r2b.stdout.scope_dir, '--input', '-'],
      JSON.stringify([{ id: 'SOLD', severity: 'P2', path: 'a.txt', source: 'staged', start_line: 2, end_line: 2, existing_code: 'R1_LINE2' }]),
    )
    assert.equal(blockStagedOld.status, 1)
    assert.equal(blockStagedOld.stdout.errors[0].code, 'OUTSIDE_REPAIR_DELTA')
  })
})

test('since-scope seals prior line 2 on adjacent cancel, prior staged+unstaged re-stage, and partial commit', () => {
  withTempDir((tmp) => {
    const outRoot = path.join(tmp, 'scopes')

    // Scenario 1: R1 reviewed unstaged line 2; R2 stages line 3 then cancels line 3 in worktree (adjacent hunk 2-3)
    const repo1 = path.join(tmp, 'repo1')
    mkdirSync(repo1)
    initRepo(repo1)
    writeFileSync(path.join(repo1, 'a.txt'), 'line1\nR1_LINE2\nline3\nline4\n')
    const s1r1 = runTool(['scope', '--repo', repo1, '--out-root', outRoot])
    assert.equal(s1r1.status, 0)

    writeFileSync(path.join(repo1, 'a.txt'), 'line1\nline2\nR2_STAGED3\nline4\n')
    git(repo1, ['add', 'a.txt'])
    writeFileSync(path.join(repo1, 'a.txt'), 'line1\nR1_LINE2\nline3\nline4\n')
    const s1r2 = runTool(['scope', '--repo', repo1, '--since-scope', s1r1.stdout.scope_dir, '--out-root', outRoot])
    assert.equal(s1r2.status, 0)
    assert.deepEqual(s1r2.stdout.items.find((i) => i.id === 'staged:a.txt').changed_ranges.after, ['3'])
    assert.deepEqual(s1r2.stdout.items.find((i) => i.id === 'unstaged:a.txt').changed_ranges.after, ['3'])
    const s1Block = runTool(
      ['verify-anchors', '--scope', s1r2.stdout.scope_dir, '--input', '-'],
      JSON.stringify([{ id: 'ADJ_OLD', severity: 'P2', path: 'a.txt', source: 'unstaged', start_line: 2, end_line: 2, existing_code: 'R1_LINE2' }]),
    )
    assert.equal(s1Block.status, 1)
    assert.equal(s1Block.stdout.errors[0].code, 'OUTSIDE_REPAIR_DELTA')
    const s1Allow = runTool(
      ['verify-anchors', '--scope', s1r2.stdout.scope_dir, '--input', '-'],
      JSON.stringify([{ id: 'ADJ_NEW', severity: 'P2', path: 'a.txt', source: 'unstaged', start_line: 3, end_line: 3, existing_code: 'line3' }]),
    )
    assert.equal(s1Allow.status, 0)

    // Scenario 2 & 3: R1 had both staged (line 1) and unstaged (line 2); R2 stages old line 2 + new line 3, or commits line 3
    const repo2 = path.join(tmp, 'repo2')
    mkdirSync(repo2)
    initRepo(repo2)
    writeFileSync(path.join(repo2, 'a.txt'), 'R1_STAGED1\nline2\nline3\nline4\n')
    git(repo2, ['add', 'a.txt'])
    writeFileSync(path.join(repo2, 'a.txt'), 'R1_STAGED1\nR1_UNSTAGED2\nline3\nline4\n')
    const s2r1 = runTool(['scope', '--repo', repo2, '--out-root', outRoot])
    assert.equal(s2r1.status, 0)

    // Scenario 2: stage old line 2 + new line 3 together
    writeFileSync(path.join(repo2, 'a.txt'), 'R1_STAGED1\nR1_UNSTAGED2\nR2_LINE3\nline4\n')
    git(repo2, ['add', 'a.txt'])
    const s2r2 = runTool(['scope', '--repo', repo2, '--since-scope', s2r1.stdout.scope_dir, '--out-root', outRoot])
    assert.equal(s2r2.status, 0)
    assert.deepEqual(s2r2.stdout.items.find((i) => i.id === 'staged:a.txt').changed_ranges.after, ['3'])
    const s2Block = runTool(
      ['verify-anchors', '--scope', s2r2.stdout.scope_dir, '--input', '-'],
      JSON.stringify([{ id: 'RS_OLD', severity: 'P2', path: 'a.txt', source: 'staged', start_line: 2, end_line: 2, existing_code: 'R1_UNSTAGED2' }]),
    )
    assert.equal(s2Block.status, 1)
    assert.equal(s2Block.stdout.errors[0].code, 'OUTSIDE_REPAIR_DELTA')

    // Scenario 3: partial commit of line 1 + new line 3 while keeping line 2 unstaged
    writeFileSync(path.join(repo2, 'a.txt'), 'R1_STAGED1\nline2\nR2_LINE3\nline4\n')
    git(repo2, ['add', 'a.txt'])
    git(repo2, ['commit', '-m', 'partial commit line 3'])
    writeFileSync(path.join(repo2, 'a.txt'), 'R1_STAGED1\nR1_UNSTAGED2\nR2_LINE3\nline4\n')
    const s3r2 = runTool(['scope', '--repo', repo2, '--since-scope', s2r1.stdout.scope_dir, '--out-root', outRoot])
    assert.equal(s3r2.status, 0)
    assert.deepEqual(s3r2.stdout.items.find((i) => i.id === 'committed:a.txt').changed_ranges.after, ['3'])
    assert.deepEqual(s3r2.stdout.items.find((i) => i.id === 'unstaged:a.txt').changed_ranges.after, [])
  })
})
