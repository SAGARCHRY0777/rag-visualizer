import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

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
