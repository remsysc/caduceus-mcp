const WORD_CHAR = /[\p{L}\p{N}_]/u;

const SEARCHABLE_CHAR = /[\p{L}\p{N}_]/u;

function isWordChar(char: string): boolean {
  return WORD_CHAR.test(char);
}

function hasSearchableChar(token: string): boolean {
  return SEARCHABLE_CHAR.test(token);
}

export function buildFtsQuery(rawQuery: string): string | null {
  const tokens: string[] = [];
  let index = 0;
  while (index < rawQuery.length) {
    const char = rawQuery[index] ?? "";
    if (char === '"') {
      let cursor = index + 1;
      let token = "";
      while (cursor < rawQuery.length) {
        const inner = rawQuery[cursor] ?? "";
        if (inner === '"') {
          if ((rawQuery[cursor + 1] ?? "") === '"') {
            token += '"';
            cursor += 2;
            continue;
          }
          cursor += 1;
          break;
        }
        token += inner;
        cursor += 1;
      }
      const normalized = token.trim();
      if (normalized.length > 0 && hasSearchableChar(normalized)) {
        tokens.push(normalized);
      }
      index = cursor;
      continue;
    }
    if (isWordChar(char)) {
      let cursor = index;
      let token = "";
      while (cursor < rawQuery.length && isWordChar(rawQuery[cursor] ?? "")) {
        token += rawQuery[cursor] ?? "";
        cursor += 1;
      }
      tokens.push(token);
      index = cursor;
      continue;
    }
    index += 1;
  }
  if (tokens.length === 0) {
    return null;
  }
  return tokens.map((token) => `"${token.replaceAll('"', '""')}"`).join(" ");
}

export function computeWindowRange(
  aroundPosition: number,
  windowSize = 5,
): { minPosition: number; maxPosition: number } {
  if (!Number.isSafeInteger(aroundPosition) || aroundPosition < 0) {
    throw new RangeError("aroundPosition must be a non-negative integer");
  }
  if (!Number.isSafeInteger(windowSize) || windowSize < 0) {
    throw new RangeError("windowSize must be a non-negative integer");
  }
  return {
    minPosition: Math.max(0, aroundPosition - windowSize),
    maxPosition: aroundPosition + windowSize,
  };
}
