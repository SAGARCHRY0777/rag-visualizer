import test from 'node:test'
import assert from 'node:assert/strict'

import { buildParents, centroidSentence, chunkFixed, topTerms } from '../src/lib/chunking.js'

test('chunkFixed steps by stride and stops at the window that reaches the end', () => {
  const tokens = 'a b c d e f g h i j'.split(' ')
  const chunks = chunkFixed(tokens, 4, 3)
  assert.deepEqual(chunks.map(c => c.start), [0, 3, 6])
  assert.deepEqual(chunks.map(c => c.tokens.join('')), ['abcd', 'defg', 'ghij'])

  // A window that already covers the text is the only chunk -- no suffix of it.
  assert.deepEqual(chunkFixed(tokens, 20, 5), [{ start: 0, tokens }])
  assert.deepEqual(chunkFixed([], 4, 3), [])
})

test('buildParents cuts at the weakest boundaries and keeps every parent contiguous', () => {
  const sentences = ['s0', 's1', 's2', 's3', 's4']
  // Boundary i sits between sentence i and i + 1; 1 and 3 are the weakest.
  const sims = [0.9, 0.1, 0.8, 0.2]
  assert.deepEqual(buildParents(sentences, sims, 2), [[0, 1], [2, 3], [4]])
  assert.deepEqual(buildParents(sentences, sims, 1), [[0, 1], [2, 3, 4]])
  assert.deepEqual(buildParents(sentences, sims, 0), [[0, 1, 2, 3, 4]])
  assert.deepEqual(buildParents([], [], 2), [])
})

test('centroidSentence picks the member closest to the group centroid', () => {
  const vectors = [[1, 0], [1, 1], [0, 1], [5, 5]]
  // Centroid of 0..2 is (2, 2): the diagonal sentence points straight at it.
  assert.equal(centroidSentence([0, 1, 2], null, vectors), 1)
  assert.equal(centroidSentence([3], null, vectors), 3)
})

test('topTerms favours words frequent in the group and rare outside it', () => {
  const sentences = [
    'Viruses infect cells.',
    'Antibodies neutralise viruses.',
    'Stocks fell as cells split.',
  ]
  // viruses 2 / (1 + 0) leads; cells 1 / (1 + 1) trails every in-group-only
  // word at 1 / (1 + 0); ties fall back to alphabetical order.
  assert.deepEqual(topTerms([0, 1], sentences), ['viruses', 'antibodies', 'infect'])
  assert.deepEqual(topTerms([2], sentences, 2), ['fell', 'split'])
})
