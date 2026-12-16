import { createHash } from "node:crypto";

import type {
  CaduceusConfig,
  MemoryErrorCode,
  MemoryMutation,
  MemoryResult,
  MemoryScope,
} from "./types.ts";

const PROJECT_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export function computeSha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export function countCharacters(content: string): number {
  return Array.from(content).length;
}

export function resolveScopeCharLimit(
  scope: MemoryScope,
  limits: CaduceusConfig["charLimits"],
): number {
  switch (scope.kind) {
    case "global-memory":
      return limits.globalMemory;
    case "global-user":
      return limits.globalUser;
    case "project-memory":
      return limits.projectMemory;
    default: {
      const _exhaustive: never = scope;
      throw new Error(`Unsupported memory scope: ${JSON.stringify(_exhaustive)}`);
    }
  }
}

export function validateProjectId(projectId: string): boolean {
  if (projectId === "." || projectId === "..") {
    return false;
  }
  if (projectId.includes("/") || projectId.includes("\\")) {
    return false;
  }
  return PROJECT_ID_PATTERN.test(projectId);
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

function failure(
  code: MemoryErrorCode,
  charsUsed: number,
  charsLimit: number,
  sha256: string,
  message: string,
): MemoryResult {
  return { ok: false, code, charsUsed, charsLimit, sha256, message };
}

function normalizeRemoval(content: string): string {
  const collapsed = content.replace(/\n{3,}/g, "\n\n");
  return collapsed.replace(/^\n+/, "").replace(/\n+$/, "");
}

function applyAdd(
  currentContent: string,
  text: string,
  currentChars: number,
  currentSha256: string,
  charsLimit: number,
): MemoryResult {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return failure(
      "INVALID_INPUT",
      currentChars,
      charsLimit,
      currentSha256,
      "Memory entry text must not be empty",
    );
  }
  const next =
    currentContent.length === 0
      ? trimmed
      : (currentContent.endsWith("\n") ? currentContent : `${currentContent}\n`) + trimmed;
  const nextChars = countCharacters(next);
  if (nextChars > charsLimit) {
    return failure(
      "CAPACITY_EXCEEDED",
      currentChars,
      charsLimit,
      currentSha256,
      `Adding this entry would use ${nextChars} characters, exceeding the limit of ${charsLimit}`,
    );
  }
  return { ok: true, charsUsed: nextChars, charsLimit, sha256: computeSha256(next), content: next };
}

function locateUniqueMatch(
  currentContent: string,
  oldText: string,
  currentChars: number,
  currentSha256: string,
  charsLimit: number,
): { ok: true; index: number } | { ok: false; result: MemoryResult } {
  if (oldText.length === 0) {
    return {
      ok: false,
      result: failure(
        "INVALID_INPUT",
        currentChars,
        charsLimit,
        currentSha256,
        "Memory entry text must not be empty",
      ),
    };
  }
  const occurrences = countOccurrences(currentContent, oldText);
  if (occurrences === 0) {
    return {
      ok: false,
      result: failure(
        "NOT_FOUND",
        currentChars,
        charsLimit,
        currentSha256,
        "Memory entry text was not found",
      ),
    };
  }
  if (occurrences > 1) {
    return {
      ok: false,
      result: failure(
        "INVALID_INPUT",
        currentChars,
        charsLimit,
        currentSha256,
        `Memory entry text matches ${occurrences} locations, expected exactly one`,
      ),
    };
  }
  return { ok: true, index: currentContent.indexOf(oldText) };
}

function applyReplace(
  currentContent: string,
  oldText: string,
  newText: string,
  currentChars: number,
  currentSha256: string,
  charsLimit: number,
): MemoryResult {
  if (newText.trim().length === 0) {
    return failure(
      "INVALID_INPUT",
      currentChars,
      charsLimit,
      currentSha256,
      "Replacement text must not be empty",
    );
  }
  const located = locateUniqueMatch(currentContent, oldText, currentChars, currentSha256, charsLimit);
  if (!located.ok) {
    return located.result;
  }
  const next =
    currentContent.slice(0, located.index) +
    newText +
    currentContent.slice(located.index + oldText.length);
  const nextChars = countCharacters(next);
  if (nextChars > charsLimit) {
    return failure(
      "CAPACITY_EXCEEDED",
      currentChars,
      charsLimit,
      currentSha256,
      `Replacement would use ${nextChars} characters, exceeding the limit of ${charsLimit}`,
    );
  }
  return { ok: true, charsUsed: nextChars, charsLimit, sha256: computeSha256(next), content: next };
}

function applyRemove(
  currentContent: string,
  oldText: string,
  currentChars: number,
  currentSha256: string,
  charsLimit: number,
): MemoryResult {
  const located = locateUniqueMatch(currentContent, oldText, currentChars, currentSha256, charsLimit);
  if (!located.ok) {
    return located.result;
  }
  const next = normalizeRemoval(
    currentContent.slice(0, located.index) + currentContent.slice(located.index + oldText.length),
  );
  return {
    ok: true,
    charsUsed: countCharacters(next),
    charsLimit,
    sha256: computeSha256(next),
    content: next,
  };
}

export function applyMemoryMutation(
  currentContent: string,
  mutation: MemoryMutation,
  charsLimit: number,
): MemoryResult {
  const currentChars = countCharacters(currentContent);
  const currentSha256 = computeSha256(currentContent);
  switch (mutation.action) {
    case "add":
      return applyAdd(currentContent, mutation.text, currentChars, currentSha256, charsLimit);
    case "replace":
      return applyReplace(
        currentContent,
        mutation.oldText,
        mutation.newText,
        currentChars,
        currentSha256,
        charsLimit,
      );
    case "remove":
      return applyRemove(currentContent, mutation.oldText, currentChars, currentSha256, charsLimit);
    default: {
      const _exhaustive: never = mutation;
      throw new Error(`Unsupported memory mutation: ${JSON.stringify(_exhaustive)}`);
    }
  }
}
