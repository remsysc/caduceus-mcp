import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  DEFAULT_RRF_K,
  cosineSimilarity,
  rankEmbeddingsByCosine,
  reciprocalRankFusion,
  vectorNorm,
} from "../src/domain/hybrid-rank.ts";

describe("reciprocalRankFusion", () => {
  test("computes 1-based reciprocal rank contributions across overlapping lists", () => {
    const result = reciprocalRankFusion([["a", "b", "c"], ["b", "c", "d"]]);
    assert.equal(DEFAULT_RRF_K, 60);
    assert.deepEqual(
      result.map((entry) => entry.key),
      ["b", "c", "a", "d"],
    );
    const k = DEFAULT_RRF_K;
    const scores = new Map(result.map((entry) => [entry.key, entry.score]));
    assert.ok(Math.abs((scores.get("a") ?? 0) - 1 / (k + 1)) < 1e-12);
    assert.ok(Math.abs((scores.get("b") ?? 0) - (1 / (k + 2) + 1 / (k + 1))) < 1e-12);
    assert.ok(Math.abs((scores.get("c") ?? 0) - (1 / (k + 3) + 1 / (k + 2))) < 1e-12);
    assert.ok(Math.abs((scores.get("d") ?? 0) - 1 / (k + 3)) < 1e-12);
  });

  test("handles disjoint lists and custom k", () => {
    const result = reciprocalRankFusion([["x", "y"], ["z"]], 10);
    assert.deepEqual(
      result.map((entry) => entry.key),
      ["x", "z", "y"],
    );
    assert.equal(result[0]?.score, 1 / 11);
    assert.equal(result[1]?.score, 1 / 11);
    assert.equal(result[2]?.score, 1 / 12);
    assert.ok(Math.abs((result[0]?.score ?? 0) - (result[1]?.score ?? 0)) < 1e-12);
  });

  test("deduplicates keys within a single list keeping the best rank", () => {
    const result = reciprocalRankFusion([["a", "b", "a"], ["b"]]);
    const scores = new Map(result.map((entry) => [entry.key, entry.score]));
    assert.ok(Math.abs((scores.get("a") ?? 0) - 1 / 61) < 1e-12);
    assert.ok(Math.abs((scores.get("b") ?? 0) - (1 / 62 + 1 / 61)) < 1e-12);
  });

  test("breaks deterministic score ties by key ascending", () => {
    const result = reciprocalRankFusion([["b"], ["a"], ["c"]]);
    assert.deepEqual(
      result.map((entry) => entry.key),
      ["a", "b", "c"],
    );
    assert.ok(result.every((entry) => Math.abs(entry.score - 1 / 61) < 1e-12));
  });
});

describe("cosine similarity", () => {
  test("returns expected values for identical, orthogonal, opposite and degenerate vectors", () => {
    const a = new Float32Array([1, 2, 3]);
    const b = new Float32Array([2, 4, 6]);
    assert.ok(Math.abs(cosineSimilarity(a, b) - 1) < 1e-6);
    assert.ok(Math.abs(cosineSimilarity(new Float32Array([1, 0]), new Float32Array([0, 1]))) < 1e-12);
    assert.ok(Math.abs(cosineSimilarity(new Float32Array([1, 0]), new Float32Array([-1, 0])) + 1) < 1e-12);
    assert.equal(cosineSimilarity(new Float32Array([0, 0, 0]), a), 0);
    assert.equal(cosineSimilarity(new Float32Array([1, 2]), a), 0);
    assert.equal(cosineSimilarity(new Float32Array([]), new Float32Array([])), 0);
    assert.equal(vectorNorm(new Float32Array([3, 4])), 5);
  });
});

describe("rankEmbeddingsByCosine", () => {
  test("sorts by score descending then key ascending and respects limit", () => {
    const query = new Float32Array([1, 0]);
    const candidates = [
      { key: "b", vector: new Float32Array([0.6, 0.8]) },
      { key: "a", vector: new Float32Array([0.6, 0.8]) },
      { key: "c", vector: new Float32Array([1, 0]) },
      { key: "d", vector: new Float32Array([0, 1]) },
      { key: "e", vector: new Float32Array([0, 0]) },
    ];
    const ranked = rankEmbeddingsByCosine(query, candidates, 3);
    assert.deepEqual(
      ranked.map((entry) => entry.key),
      ["c", "a", "b"],
    );
    assert.ok(Math.abs((ranked[0]?.score ?? 0) - 1) < 1e-6);
    assert.ok(Math.abs((ranked[1]?.score ?? 0) - 0.6) < 1e-6);
  });

  test("returns empty for zero query norm or non-positive limit", () => {
    const candidates = [{ key: "a", vector: new Float32Array([1, 0]) }];
    assert.deepEqual(rankEmbeddingsByCosine(new Float32Array([0, 0]), candidates, 5), []);
    assert.deepEqual(rankEmbeddingsByCosine(new Float32Array([1, 0]), candidates, 0), []);
    assert.deepEqual(rankEmbeddingsByCosine(new Float32Array([1, 0]), candidates, -2), []);
  });
});
