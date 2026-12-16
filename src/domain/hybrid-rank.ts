export const DEFAULT_RRF_K = 60;

export type RankedCandidate = { key: string; score: number };

export function vectorNorm(v: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < v.length; i += 1) {
    const value = v[i] ?? 0;
    sum += value * value;
  }
  return Math.sqrt(sum);
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  if (normA === 0 || normB === 0) {
    return 0;
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function reciprocalRankFusion(
  rankedLists: readonly (readonly string[])[],
  k = DEFAULT_RRF_K,
): RankedCandidate[] {
  const scores = new Map<string, number>();
  for (const list of rankedLists) {
    const seen = new Set<string>();
    let rank = 0;
    for (const key of list) {
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      rank += 1;
      const contribution = 1 / (k + rank);
      scores.set(key, (scores.get(key) ?? 0) + contribution);
    }
  }
  const result: RankedCandidate[] = [];
  for (const [key, score] of scores) {
    result.push({ key, score });
  }
  result.sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
  return result;
}

export function rankEmbeddingsByCosine(
  queryVector: Float32Array,
  candidates: readonly { key: string; vector: Float32Array }[],
  limit: number,
): RankedCandidate[] {
  if (limit <= 0) {
    return [];
  }
  const queryNorm = vectorNorm(queryVector);
  if (queryNorm === 0) {
    return [];
  }
  const queryLength = queryVector.length;
  const ranked: RankedCandidate[] = [];
  for (const candidate of candidates) {
    const vector = candidate.vector;
    let score = 0;
    if (vector.length === queryLength) {
      let dot = 0;
      let normSum = 0;
      for (let i = 0; i < queryLength; i += 1) {
        const qv = queryVector[i] ?? 0;
        const cv = vector[i] ?? 0;
        dot += qv * cv;
        normSum += cv * cv;
      }
      if (normSum > 0) {
        score = dot / (queryNorm * Math.sqrt(normSum));
      }
    }
    ranked.push({ key: candidate.key, score });
  }
  ranked.sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
  return ranked.slice(0, Math.trunc(limit));
}
