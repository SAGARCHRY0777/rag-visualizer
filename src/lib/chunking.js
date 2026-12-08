/**
 * The chunking logic behind the chunking tabs, kept free of React so it can
 * be tested directly. Similarity comes from the same embeddings the retrieval
 * tabs use.
 */
import { contentTokens, cosineSim } from './retrieval.js'

/** Windows of `size` tokens every `stride` tokens, as `{ start, tokens }`. */
export function chunkFixed(tokens, size, stride) {
  const chunks = []
  for (let i = 0; i < tokens.length; i += stride) {
    chunks.push({ start: i, tokens: tokens.slice(i, i + size) })
    // The final window already reaches the end; stepping again would emit a
    // chunk that is a strict suffix of this one.
    if (i + size >= tokens.length) break
  }
  return chunks
}

/**
 * Cut the sentence sequence at its `cuts` weakest adjacent similarities, so
 * every parent is a contiguous run of sentences. RAPTOR itself does not cut:
 * it clusters leaf embeddings with a Gaussian mixture over UMAP-reduced
 * vectors, so a parent can gather sentences from anywhere in the document.
 * Cutting is a simpler stand-in that keeps the tree in reading order.
 */
export function buildParents(sentences, sims, cuts) {
  if (!sentences.length) return []
  const boundaries = sims
    .map((sim, i) => ({ sim, i }))
    .sort((a, b) => a.sim - b.sim)
    .slice(0, Math.max(0, cuts))
    .map(b => b.i)

  const groups = []
  let current = [0]
  for (let i = 1; i < sentences.length; i++) {
    if (boundaries.includes(i - 1)) {
      groups.push(current)
      current = [i]
    } else {
      current.push(i)
    }
  }
  groups.push(current)
  return groups
}

/**
 * Extractive summary: the sentence closest to the group's centroid. A real
 * RAPTOR implementation asks an LLM to write an abstractive summary here — the
 * most central sentence is the honest offline equivalent.
 */
export function centroidSentence(indices, sentences, vectors) {
  if (indices.length === 1) return indices[0]
  const dims = vectors[indices[0]].length
  const centroid = new Array(dims).fill(0)
  for (const i of indices) {
    for (let d = 0; d < dims; d++) centroid[d] += vectors[i][d]
  }
  let best = indices[0]
  let bestScore = -Infinity
  for (const i of indices) {
    const score = cosineSim(centroid, vectors[i])
    if (score > bestScore) {
      bestScore = score
      best = i
    }
  }
  return best
}

/** Terms that appear in a group but rarely elsewhere — a cheap topic label. */
export function topTerms(indices, sentences, limit = 3) {
  const inGroup = new Map()
  const inRest = new Map()
  sentences.forEach((s, i) => {
    const target = indices.includes(i) ? inGroup : inRest
    for (const t of new Set(contentTokens(s))) {
      target.set(t, (target.get(t) ?? 0) + 1)
    }
  })
  return [...inGroup.entries()]
    .map(([term, count]) => ({ term, weight: count / (1 + (inRest.get(term) ?? 0)) }))
    .sort((a, b) => b.weight - a.weight || a.term.localeCompare(b.term))
    .slice(0, limit)
    .map(t => t.term)
}
