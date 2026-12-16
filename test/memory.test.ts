import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, test } from "node:test";

import {
  applyMemoryMutation,
  computeSha256,
  countCharacters,
  resolveScopeCharLimit,
  validateProjectId,
} from "../src/domain/memory.ts";
import type { CaduceusConfig, MemoryMutation } from "../src/domain/types.ts";

const LIMITS: CaduceusConfig["charLimits"] = {
  globalMemory: 2200,
  globalUser: 1375,
  projectMemory: 2200,
};

function sha(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function addMutation(text: string, expectedSha256?: string): MemoryMutation {
  return { action: "add", scope: { kind: "global-memory" }, text, expectedSha256 };
}

describe("computeSha256", () => {
  test("hashes the empty string to the known digest", () => {
    assert.equal(
      computeSha256(""),
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
  });

  test("hashes utf-8 bytes of multi-byte content", () => {
    assert.equal(computeSha256("abc"), sha("abc"));
    assert.equal(computeSha256("héllo 😀 漢字"), sha("héllo 😀 漢字"));
  });
});

describe("countCharacters", () => {
  test("counts ascii characters", () => {
    assert.equal(countCharacters(""), 0);
    assert.equal(countCharacters("abc"), 3);
  });

  test("counts astral emoji as one character each", () => {
    assert.equal(countCharacters("😀"), 1);
    assert.equal(countCharacters("a😀b"), 3);
    assert.equal(countCharacters("😀😀"), 2);
  });

  test("counts cjk characters by code point", () => {
    assert.equal(countCharacters("漢字"), 2);
    assert.equal(countCharacters("漢字かなカナ"), 6);
  });

  test("counts zwj emoji sequences by code point", () => {
    assert.equal(countCharacters("👨‍👩‍👧‍👦"), 7);
  });

  test("matches string length for bmp-only content", () => {
    assert.equal(countCharacters("line one\nline two"), "line one\nline two".length);
  });
});

describe("resolveScopeCharLimit", () => {
  test("resolves each scope kind to its configured limit", () => {
    assert.equal(resolveScopeCharLimit({ kind: "global-memory" }, LIMITS), 2200);
    assert.equal(resolveScopeCharLimit({ kind: "global-user" }, LIMITS), 1375);
    assert.equal(
      resolveScopeCharLimit({ kind: "project-memory", projectId: "alpha" }, LIMITS),
      2200,
    );
  });

  test("respects overridden limits", () => {
    const limits = { globalMemory: 10, globalUser: 20, projectMemory: 30 };
    assert.equal(resolveScopeCharLimit({ kind: "global-memory" }, limits), 10);
    assert.equal(resolveScopeCharLimit({ kind: "global-user" }, limits), 20);
    assert.equal(resolveScopeCharLimit({ kind: "project-memory", projectId: "alpha" }, limits), 30);
  });
});

describe("validateProjectId", () => {
  test("accepts safe identifiers", () => {
    for (const projectId of ["a", "abc", "A1", "my-project", "my_project", "a.b", "0start", "x".repeat(128)]) {
      assert.equal(validateProjectId(projectId), true, projectId);
    }
  });

  test("rejects traversal and separators", () => {
    for (const projectId of ["", ".", "..", "../escape", "a/b", "a\\b", "..\\escape", "./a"]) {
      assert.equal(validateProjectId(projectId), false, projectId);
    }
  });

  test("rejects ids starting with punctuation or exceeding the length bound", () => {
    for (const projectId of ["-abc", "_abc", ".abc", "a".repeat(129), "abc def", "abc$"]) {
      assert.equal(validateProjectId(projectId), false, projectId);
    }
  });
});

describe("applyMemoryMutation add", () => {
  test("adds the first entry without a leading newline", () => {
    const result = applyMemoryMutation("", addMutation("first entry"), 100);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.content, "first entry");
    assert.equal(result.charsUsed, 11);
    assert.equal(result.charsLimit, 100);
    assert.equal(result.sha256, sha("first entry"));
  });

  test("appends a newline separator when the content lacks one", () => {
    const result = applyMemoryMutation("first", addMutation("second"), 100);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.content, "first\nsecond");
  });

  test("does not duplicate a trailing newline", () => {
    const result = applyMemoryMutation("first\n", addMutation("second"), 100);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.content, "first\nsecond");
  });

  test("trims surrounding whitespace from the entry", () => {
    const result = applyMemoryMutation("", addMutation("  padded  \n"), 100);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.content, "padded");
  });

  test("rejects blank entries", () => {
    const result = applyMemoryMutation("existing", addMutation("   \n\t "), 100);
    assert.deepEqual(result, {
      ok: false,
      code: "INVALID_INPUT",
      charsUsed: 8,
      charsLimit: 100,
      sha256: sha("existing"),
      message: "Memory entry text must not be empty",
    });
  });

  test("passes at the exact global memory limit of 2200", () => {
    const text = "a".repeat(2200);
    const result = applyMemoryMutation("", addMutation(text), 2200);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.charsUsed, 2200);
    assert.equal(result.charsLimit, 2200);
    assert.equal(result.sha256, sha(text));
  });

  test("fails one character over the limit and reports the current state", () => {
    const result = applyMemoryMutation("", addMutation("a".repeat(2201)), 2200);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "CAPACITY_EXCEEDED");
    assert.equal(result.charsUsed, 0);
    assert.equal(result.charsLimit, 2200);
    assert.equal(result.sha256, sha(""));
  });

  test("accounts for the separator when checking capacity", () => {
    const atLimit = applyMemoryMutation("x", addMutation("a".repeat(2198)), 2200);
    assert.equal(atLimit.ok, true);
    if (atLimit.ok) {
      assert.equal(atLimit.charsUsed, 2200);
    }

    const overLimit = applyMemoryMutation("x", addMutation("a".repeat(2199)), 2200);
    assert.equal(overLimit.ok, false);
    if (overLimit.ok) return;
    assert.equal(overLimit.code, "CAPACITY_EXCEEDED");
    assert.equal(overLimit.charsUsed, 1);
    assert.equal(overLimit.sha256, sha("x"));
  });

  test("counts multi-byte characters against the limit by code point", () => {
    const exact = applyMemoryMutation("", addMutation("😀".repeat(1375)), 1375);
    assert.equal(exact.ok, true);
    if (exact.ok) {
      assert.equal(exact.charsUsed, 1375);
    }

    const over = applyMemoryMutation("", addMutation("😀".repeat(1376)), 1375);
    assert.equal(over.ok, false);
    if (over.ok) return;
    assert.equal(over.code, "CAPACITY_EXCEEDED");
  });
});

describe("applyMemoryMutation replace", () => {
  test("replaces a unique match", () => {
    const result = applyMemoryMutation("alpha\nbeta", {
      action: "replace",
      scope: { kind: "global-memory" },
      oldText: "beta",
      newText: "gamma",
    }, 100);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.content, "alpha\ngamma");
    assert.equal(result.charsUsed, 11);
    assert.equal(result.sha256, sha("alpha\ngamma"));
  });

  test("returns NOT_FOUND when the old text is absent", () => {
    const result = applyMemoryMutation("alpha", {
      action: "replace",
      scope: { kind: "global-memory" },
      oldText: "missing",
      newText: "gamma",
    }, 100);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "NOT_FOUND");
    assert.equal(result.charsUsed, 5);
    assert.equal(result.sha256, sha("alpha"));
  });

  test("returns INVALID_INPUT when the old text is ambiguous", () => {
    const result = applyMemoryMutation("alpha\nalpha", {
      action: "replace",
      scope: { kind: "global-memory" },
      oldText: "alpha",
      newText: "gamma",
    }, 100);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "INVALID_INPUT");
    assert.equal(result.charsUsed, 11);
  });

  test("rejects an empty old text", () => {
    const result = applyMemoryMutation("alpha", {
      action: "replace",
      scope: { kind: "global-memory" },
      oldText: "",
      newText: "gamma",
    }, 100);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "INVALID_INPUT");
  });

  test("rejects a blank replacement", () => {
    const result = applyMemoryMutation("alpha", {
      action: "replace",
      scope: { kind: "global-memory" },
      oldText: "alpha",
      newText: "  \n ",
    }, 100);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "INVALID_INPUT");
  });

  test("rejects a replacement that exceeds the limit", () => {
    const result = applyMemoryMutation("alpha", {
      action: "replace",
      scope: { kind: "global-memory" },
      oldText: "alpha",
      newText: "a".repeat(101),
    }, 100);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "CAPACITY_EXCEEDED");
    assert.equal(result.charsUsed, 5);
    assert.equal(result.charsLimit, 100);
    assert.equal(result.sha256, sha("alpha"));
  });
});

describe("applyMemoryMutation remove", () => {
  test("removes a unique entry", () => {
    const result = applyMemoryMutation("alpha\nbeta\ngamma", {
      action: "remove",
      scope: { kind: "global-memory" },
      oldText: "beta",
    }, 100);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.content, "alpha\n\ngamma");
    assert.equal(result.charsUsed, 12);
    assert.equal(result.sha256, sha("alpha\n\ngamma"));
  });

  test("removing the only entry yields empty content", () => {
    for (const content of ["alpha", "alpha\n", "\nalpha\n"]) {
      const result = applyMemoryMutation(content, {
        action: "remove",
        scope: { kind: "global-memory" },
        oldText: "alpha",
      }, 100);
      assert.equal(result.ok, true);
      if (!result.ok) return;
      assert.equal(result.content, "");
      assert.equal(result.charsUsed, 0);
      assert.equal(result.sha256, sha(""));
    }
  });

  test("normalizes redundant blank lines", () => {
    const result = applyMemoryMutation("a\n\nb\n\n\nc", {
      action: "remove",
      scope: { kind: "global-memory" },
      oldText: "b",
    }, 100);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.content, "a\n\nc");
  });

  test("returns NOT_FOUND when the entry is absent", () => {
    const result = applyMemoryMutation("alpha", {
      action: "remove",
      scope: { kind: "global-memory" },
      oldText: "missing",
    }, 100);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "NOT_FOUND");
    assert.equal(result.sha256, sha("alpha"));
  });

  test("returns INVALID_INPUT when the entry is ambiguous", () => {
    const result = applyMemoryMutation("alpha\nalpha", {
      action: "remove",
      scope: { kind: "global-memory" },
      oldText: "alpha",
    }, 100);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "INVALID_INPUT");
    assert.equal(result.charsUsed, 11);
  });

  test("rejects an empty old text", () => {
    const result = applyMemoryMutation("alpha", {
      action: "remove",
      scope: { kind: "global-memory" },
      oldText: "",
    }, 100);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "INVALID_INPUT");
  });

  test("allows removal even when content is at the limit", () => {
    const content = `${"a".repeat(2100)}\nunique`;
    const result = applyMemoryMutation(content, {
      action: "remove",
      scope: { kind: "global-memory" },
      oldText: "unique",
    }, 2200);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.charsUsed, 2100);
  });
});
