import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const results = readFileSync(new URL('../docs/RESULTS.md', import.meta.url), 'utf8')

test('each RESULTS.md observation agrees with the ranks it quotes', () => {
  // The note used to fire whenever the two ranks differed, so a document that
  // was #1 in dense retrieval and #3 in BM25 was said to have topped neither.
  const observations = [...results.matchAll(/placed #(\d+) in BM25 and #(\d+) in dense retrieval\.(.*)/g)]
  assert.ok(observations.length > 0, 'expected at least one ranked observation')

  for (const [line, bm25Rank, denseRank, claim] of observations) {
    const toppedNeither = Number(bm25Rank) > 1 && Number(denseRank) > 1
    assert.equal(claim.includes('topped neither'), toppedNeither, line)
  }
})

test('results.mjs --check passes a fresh file and fails a stale one without rewriting it', () => {
  // The script writes relative to the working directory, so run it in a
  // scratch one and leave the repo's copy alone.
  const script = fileURLToPath(new URL('../scripts/results.mjs', import.meta.url))
  const dir = mkdtempSync(join(tmpdir(), 'rag-results-'))
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: dir, encoding: 'utf8' })
  const file = join(dir, 'docs', 'RESULTS.md')
  try {
    assert.equal(run().status, 0)
    const fresh = readFileSync(file, 'utf8')
    assert.equal(run('--check').status, 0, 'a freshly generated file must pass')

    writeFileSync(file, fresh.replace(/\n/g, '\r\n'))
    assert.equal(run('--check').status, 0, 'CRLF line endings alone are not drift')

    writeFileSync(file, 'stale\n')
    assert.equal(run('--check').status, 1, 'a stale file must fail')
    assert.equal(readFileSync(file, 'utf8'), 'stale\n', '--check must not rewrite the file')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
