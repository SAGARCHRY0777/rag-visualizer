import test from 'node:test'
import assert from 'node:assert/strict'

import {
  tokenize,
  contentTokens,
  splitSentences,
  embedToken,
  embedText,
  cosineSim,
  bm25,
  maxSim,
  crossEncoderScore,
  rrf,
  RRF_K,
  rankBy,
  rankBM25,
  fuseRRF,
  hybridRank,
  EMBED_DIMS,
} from '../src/lib/retrieval.js'
import { PRESETS } from '../src/data/presets.js'

/* ----------------------------------------------------------------- fixtures */

const IMMUNE_MEMORY = 'Memory B cells keep the antibody blueprint after a viral infection clears.'
const VACCINE = 'A vaccine trains the immune system to recognise a virus without causing illness.'
const MARKETS = 'The fund rebalanced its portfolio of bank stocks before the earnings call.'

const DOCS = [
  { id: 'immune-memory', text: IMMUNE_MEMORY },
  { id: 'vaccine', text: VACCINE },
  { id: 'markets', text: MARKETS },
]

const QUERY = 'How does the immune system remember a virus?'

const magnitude = vec => Math.sqrt(vec.reduce((s, v) => s + v * v, 0))

/* ------------------------------------------------------------- tokenisation */

test('tokenize lowercases and strips punctuation', () => {
  assert.deepEqual(
    tokenize('How does the T-cell, really, WORK?!'),
    ['how', 'does', 'the', 't-cell', 'really', 'work'],
  )
  // Punctuation-only input yields no tokens rather than throwing.
  assert.deepEqual(tokenize('  ...  ?! '), [])
})

test('tokenize keeps letters and marks in any script whole', () => {
  // An ASCII-only pattern cut these into 'caf', 'r', 'sum', 'na', 've', and
  // returned nothing at all for Hindi or Japanese.
  assert.deepEqual(tokenize('Café RÉSUMÉ naïve'), ['café', 'résumé', 'naïve'])
  assert.deepEqual(tokenize('Straße Größe'), ['straße', 'größe'])
  // Devanagari vowel signs and the virama are combining marks, not letters.
  assert.deepEqual(tokenize('हिन्दी भाषा सीखना'), ['हिन्दी', 'भाषा', 'सीखना'])
  // No spaces in Japanese, so each run between punctuation is one token.
  assert.deepEqual(tokenize('東京は日本の首都です。富士山'), ['東京は日本の首都です', '富士山'])
  // An accent typed as a combining mark matches the precomposed letter.
  assert.deepEqual(tokenize('cafe\u0301'), tokenize('caf\u00e9'))
})

test('contentTokens drops stopwords and single characters', () => {
  assert.deepEqual(contentTokens(QUERY), ['immune', 'system', 'remember', 'virus'])
  // "the"/"does"/"how" are stopwords; the bare "b" is a 1-char token.
  assert.deepEqual(contentTokens('How does the B cell work'), ['cell', 'work'])
  assert.deepEqual(contentTokens('the of and is it'), [])
})

/* ------------------------------------------------------------ sentence split */

test('splitSentences splits on . ! ? and keeps an unterminated tail', () => {
  assert.deepEqual(splitSentences('One. Two! Three'), ['One.', 'Two!', 'Three'])
  assert.deepEqual(
    splitSentences('Antibodies bind the virus.  Do they persist? Yes!! Memory cells remain'),
    ['Antibodies bind the virus.', 'Do they persist?', 'Yes!!', 'Memory cells remain'],
  )

  // Leading . ! or ? is skipped by the split pattern. The old implementation
  // derived the tail offset from the joined match length, so the skipped
  // characters shifted it and the tail duplicated the end of the last
  // sentence -- '!! Hi there.' came back as ['Hi there.', 'e.'].
  assert.deepEqual(splitSentences('!! Hi there.'), ['Hi there.'])
  assert.deepEqual(splitSentences('...Hello. World.'), ['Hello.', 'World.'])
  assert.deepEqual(splitSentences('?Why. Because'), ['Why.', 'Because'])

  // Leading punctuation is dropped -- it is not a sentence. Input that is
  // ONLY punctuation still comes back as a fragment rather than vanishing,
  // because a splitter that silently eats its input is the worse bug.
  assert.deepEqual(splitSentences('!?.'), ['!?.'])
  assert.deepEqual(splitSentences(''), [])
  assert.deepEqual(splitSentences('   \n\t  '), [])
})

test('splitSentences does not break on decimals, versions or e.g.', () => {
  // Splitting on every '.' turned '3.14 is pi.' into ['3.', '14 is pi.'].
  assert.deepEqual(splitSentences('Pi is 3.14. It never ends.'), ['Pi is 3.14.', 'It never ends.'])
  assert.deepEqual(splitSentences('Upgrade to v2.1 today. It is faster.'), ['Upgrade to v2.1 today.', 'It is faster.'])
  // A known limit of the Unicode rules: no abbreviation list, so 'Dr.' still
  // ends a sentence. '$3.50' and 'e.g.' no longer do.
  assert.deepEqual(
    splitSentences('Dr. Smith paid $3.50 for e.g. tea. Next one'),
    ['Dr.', 'Smith paid $3.50 for e.g. tea.', 'Next one'],
  )
  assert.deepEqual(splitSentences('यह एक वाक्य है। यह दूसरा है।'), ['यह एक वाक्य है।', 'यह दूसरा है।'])
})

/* ------------------------------------------------------------------ vectors */

test('embedToken is a deterministic, non-negative unit vector', () => {
  const a = embedToken('antibody')
  const b = embedToken('antibody')

  assert.equal(a.length, EMBED_DIMS)
  assert.ok(Math.abs(magnitude(a) - 1) < 1e-12, `expected unit length, got ${magnitude(a)}`)
  assert.deepEqual(a, b, 'repeated calls must return the same vector')
  assert.ok(a.every(v => v >= 0), 'components must be non-negative so cosine stays in [0, 1]')
  assert.ok(a.every(Number.isFinite), 'no NaN/Infinity components')
  // Case-insensitive: the token is lowercased before hashing.
  assert.deepEqual(embedToken('Antibody'), a)
})

test('morphologically related tokens score far above unrelated ones', () => {
  const related = cosineSim(embedToken('viral'), embedToken('virus'))
  const unrelated = cosineSim(embedToken('virus'), embedToken('stocks'))

  assert.ok(related > 0.2, `viral~virus should exceed 0.2, got ${related}`)
  assert.ok(unrelated < 0.05, `virus~stocks should be near zero, got ${unrelated}`)
  assert.ok(related > unrelated)
  // Cosine of a non-negative vector with itself is exactly 1.
  assert.ok(Math.abs(cosineSim(embedToken('virus'), embedToken('virus')) - 1) < 1e-12)
})

test('unrelated words can collide in the hash buckets and score above zero', () => {
  // Trigrams are hashed into EMBED_DIMS buckets, so two words with no letter
  // sequence in common can still share buckets. The README once promised a
  // clean zero for unrelated words; this pair, both from the sample corpora,
  // is the counterexample.
  const grams = word => {
    const padded = `#${word}#`
    return new Set(Array.from({ length: padded.length - 2 }, (_, i) => padded.slice(i, i + 3)))
  }
  const fever = grams('fever')
  assert.ok([...grams('ice')].every(g => !fever.has(g)), 'fever and ice share no trigram')

  const sim = cosineSim(embedToken('fever'), embedToken('ice'))
  assert.ok(sim > 0.5, `fever~ice collide in the buckets, expected > 0.5, got ${sim}`)
})

test('cosineSim returns 0 for a zero vector instead of NaN', () => {
  const zero = new Array(EMBED_DIMS).fill(0)
  const v = embedToken('portfolio')

  assert.equal(cosineSim(zero, v), 0)
  assert.equal(cosineSim(v, zero), 0)
  assert.equal(cosineSim(zero, zero), 0)
})

test('embedText returns a zero vector for empty or stopword-only text', () => {
  for (const text of ['', '   ', 'the of and is it a']) {
    const vec = embedText(text)
    assert.equal(vec.length, EMBED_DIMS)
    assert.ok(vec.every(v => v === 0), `expected all zeros for ${JSON.stringify(text)}`)
  }
  // Real text produces a unit vector, and the zero case still cosines to 0.
  const real = embedText(VACCINE)
  assert.ok(Math.abs(magnitude(real) - 1) < 1e-12)
  assert.equal(cosineSim(embedText(''), real), 0)
})

/* --------------------------------------------------------------------- BM25 */

test('bm25 scores term-matching documents above non-matching ones', () => {
  const results = bm25(QUERY, DOCS)
  assert.equal(results.length, DOCS.length)

  const byId = Object.fromEntries(results.map(r => [r.id, r]))
  assert.ok(
    byId.vaccine.score > byId.markets.score,
    'the document containing immune/system/virus must outrank the finance document',
  )
  assert.equal(byId.markets.score, 0, 'a document sharing no query term scores 0')

  for (const r of results) {
    assert.ok(Number.isFinite(r.score), `score must be finite, got ${r.score}`)
    assert.ok(Array.isArray(r.terms))
    assert.deepEqual(r.terms.map(t => t.term), ['immune', 'system', 'remember', 'virus'])
    for (const t of r.terms) {
      assert.ok(Number.isFinite(t.idf) && Number.isFinite(t.contribution))
    }
    // The reported score is exactly the sum of the per-term contributions.
    const summed = r.terms.reduce((s, t) => s + t.contribution, 0)
    assert.ok(Math.abs(r.score - summed) < 1e-12)
  }

  // "remember" appears in no document: tf 0, so it contributes nothing anywhere.
  const remember = results.flatMap(r => r.terms.filter(t => t.term === 'remember'))
  assert.equal(remember.length, DOCS.length)
  assert.ok(remember.every(t => t.tf === 0 && t.contribution === 0))
})

/* ------------------------------------------------------------------ ColBERT */

test('maxSim totals, means and matched tokens are internally consistent', () => {
  const { perToken, total, mean, docTokens } = maxSim(QUERY, VACCINE)

  assert.equal(perToken.length, contentTokens(QUERY).length)
  assert.deepEqual(docTokens, tokenize(VACCINE))

  const summed = perToken.reduce((s, p) => s + p.sim, 0)
  assert.ok(Math.abs(total - summed) < 1e-12, 'total must equal the sum of per-token maxima')
  assert.ok(Math.abs(mean - total / perToken.length) < 1e-12, 'mean must equal total / |query|')

  for (const p of perToken) {
    assert.equal(p.sims.length, docTokens.length)
    assert.equal(p.sim, Math.max(...p.sims), `${p.queryToken} sim must be the max over doc tokens`)
    assert.equal(p.matchedToken, docTokens[p.matchedIndex])
    assert.ok(p.sim >= 0 && p.sim <= 1 + 1e-12)
  }

  // Exact overlaps saturate at 1.0.
  const virus = perToken.find(p => p.queryToken === 'virus')
  assert.equal(virus.matchedToken, 'virus')
  assert.ok(Math.abs(virus.sim - 1) < 1e-12)
})

test('maxSim returns zeros when the query has no content tokens', () => {
  const empty = maxSim('the a of', VACCINE)
  assert.deepEqual(empty.perToken, [])
  assert.equal(empty.total, 0)
  assert.equal(empty.mean, 0, 'mean must be 0, not NaN, for an empty query')

  const noDoc = maxSim(QUERY, '')
  assert.deepEqual(noDoc.perToken, [])
  assert.equal(noDoc.total, 0)
  assert.equal(noDoc.mean, 0)
})

/* ----------------------------------------------------------- cross-encoder */

test('crossEncoderScore stays inside (0, 1) and prefers the on-topic document', () => {
  const onTopic = crossEncoderScore(QUERY, VACCINE)
  const related = crossEncoderScore(QUERY, IMMUNE_MEMORY)
  const offTopic = crossEncoderScore(QUERY, MARKETS)

  for (const s of [onTopic, related, offTopic, crossEncoderScore('', MARKETS)]) {
    assert.ok(Number.isFinite(s))
    assert.ok(s > 0 && s < 1, `score must be strictly inside [0, 1], got ${s}`)
  }
  assert.ok(onTopic > offTopic, `on-topic ${onTopic} should beat off-topic ${offTopic}`)
  assert.ok(related > offTopic, `immunology prose ${related} should beat finance ${offTopic}`)
})

/* ---------------------------------------------------------------------- RRF */

test('rrf, rankBy and fuseRRF implement reciprocal rank fusion exactly', () => {
  assert.equal(rrf(1), 1 / (RRF_K + 1))
  assert.equal(rrf(3, 10), 1 / 13)
  assert.ok(rrf(1) > rrf(2), 'earlier ranks contribute more')

  const ranked = rankBy(
    [{ id: 'markets', s: 2 }, { id: 'vaccine', s: 9 }, { id: 'immune-memory', s: 5 }],
    x => x.s,
  )
  assert.deepEqual(ranked.map(r => r.id), ['vaccine', 'immune-memory', 'markets'])
  assert.deepEqual(ranked.map(r => r.rank), [1, 2, 3])

  // Documents that tie on score used to be ranked by whichever arrived first,
  // so the same corpus pasted in a different order produced a different
  // ranking -- and because RRF fuses on rank, the fused order moved with it.
  const tied = [{ id: 'b', s: 5 }, { id: 'a', s: 5 }, { id: 'c', s: 5 }]
  const forward = rankBy(tied, x => x.s).map(r => r.id)
  const reversed = rankBy([...tied].reverse(), x => x.s).map(r => r.id)
  assert.deepEqual(forward, reversed, 'ranking must not depend on input order')
  assert.deepEqual(forward, ['a', 'b', 'c'])

  const fused = fuseRRF(
    ['vaccine', 'immune-memory'],
    [
      { label: 'bm25', ranks: { vaccine: 1, 'immune-memory': 2 } },
      { label: 'vector', ranks: { 'immune-memory': 1 } },
    ],
  )
  const byId = Object.fromEntries(fused.map(f => [f.id, f]))

  assert.equal(byId.vaccine.score, rrf(1))
  assert.equal(byId.vaccine.parts[1].contribution, 0, 'absence from a list contributes 0')
  assert.equal(byId['immune-memory'].score, rrf(2) + rrf(1))
  assert.deepEqual(byId.vaccine.parts.map(p => p.label), ['bm25', 'vector'])
  assert.ok(byId['immune-memory'].score > byId.vaccine.score, 'appearing in both lists wins')
})

test('rankBM25 leaves zero-score documents unranked, so RRF gives them no BM25 credit', () => {
  // Only the vaccine text shares a term (immune/system/virus) with the query.
  // Zero-score documents used to be ranked by id and earn 1/(k + rank) for it.
  const sparse = rankBM25(QUERY, DOCS)
  assert.deepEqual(sparse.map(d => [d.id, d.rank]), [['vaccine', 1]])

  const ranks = Object.fromEntries(sparse.map(d => [d.id, d.rank]))
  const fused = fuseRRF(DOCS.map(d => d.id), [{ label: 'BM25', ranks }])
  const byId = Object.fromEntries(fused.map(f => [f.id, f.score]))
  assert.deepEqual(byId, { 'immune-memory': 0, vaccine: rrf(1), markets: 0 })
})

test('rankBy breaks ties in natural id order, so D2 ranks before D10', () => {
  const tied = [{ id: 'D10', s: 1 }, { id: 'D2', s: 1 }, { id: 'D1', s: 1 }]
  assert.deepEqual(rankBy(tied, x => x.s).map(r => r.id), ['D1', 'D2', 'D10'])
})

test('hybridRank reports a tie instead of letting id order pick a winner', () => {
  // D2 is BM25 #3 and dense #1, D3 the reverse, so both fuse to 1/63 + 1/61.
  const databases = PRESETS.find(p => p.id === 'databases')
  const { fused, top } = hybridRank(databases.query, databases.docs)
  assert.deepEqual(top.map(t => t.id), ['D2', 'D3'])
  assert.equal(fused[0].score, fused[1].score)

  // The tied pair is listed in natural id order, the same rule as rankBy. The
  // old plain localeCompare put 'D10' before 'D3'.
  const renamed = databases.docs.map(d => (d.id === 'D2' ? { ...d, id: 'D10' } : d))
  const ranked = hybridRank(databases.query, renamed)
  assert.deepEqual(ranked.top.map(t => t.id), ['D3', 'D10'])

  const immunology = PRESETS.find(p => p.id === 'immunology')
  assert.deepEqual(hybridRank(immunology.query, immunology.docs).top.map(t => t.id), ['D3'])
})

test('hybridRank leaves a zero cosine unranked in dense, as BM25 does with a zero score', () => {
  // Stopwords only: no content token, so a zero vector and a zero cosine. It
  // used to take the last dense rank and 1/(k + rank) of RRF credit for it.
  const docs = [...DOCS, { id: 'empty', text: 'the of and' }]
  const { sparse, dense, fused } = hybridRank(QUERY, docs)
  assert.ok(!sparse.some(d => d.id === 'empty'))
  assert.ok(!dense.some(d => d.id === 'empty'))
  assert.equal(fused.find(f => f.id === 'empty').score, 0)
})
