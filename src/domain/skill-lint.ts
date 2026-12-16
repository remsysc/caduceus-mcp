export type SkillFrontmatter = {
  name: string;
  description: string;
};

export type SkillLintResult =
  | { ok: true; frontmatter: SkillFrontmatter }
  | { ok: false; errors: string[] };

const SKILL_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export function validateSkillName(name: string): boolean {
  if (name === "." || name === "..") {
    return false;
  }
  if (name.includes("..") || name.includes("/") || name.includes("\\")) {
    return false;
  }
  return SKILL_NAME_PATTERN.test(name);
}

function parseDoubleQuoted(raw: string): string {
  const inner = raw.slice(1, -1);
  let result = "";
  for (let index = 0; index < inner.length; index += 1) {
    const current = inner.charAt(index);
    if (current === "\\" && index + 1 < inner.length) {
      const next = inner.charAt(index + 1);
      if (next === "n") {
        result += "\n";
      } else if (next === "r") {
        result += "\r";
      } else if (next === "t") {
        result += "\t";
      } else {
        result += next;
      }
      index += 1;
      continue;
    }
    result += current;
  }
  return result;
}

function parseSingleQuoted(raw: string): string {
  return raw.slice(1, -1).replace(/''/g, "'");
}

function isBlockScalarIndicator(value: string): boolean {
  return value === "|" || value === ">" || value === "|-" || value === ">-";
}

function parseBlockScalar(rest: string, lines: string[], startIndex: number): { value: string; nextIndex: number } {
  const folded = rest.startsWith(">");
  const blockLines: string[] = [];
  let index = startIndex;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (line.trim() === "") {
      blockLines.push("");
      index += 1;
      continue;
    }
    if (!/^[ \t]/.test(line)) {
      break;
    }
    blockLines.push(line);
    index += 1;
  }
  let minIndent = Number.POSITIVE_INFINITY;
  for (const line of blockLines) {
    if (line.trim() === "") {
      continue;
    }
    const indentMatch = /^[ \t]+/.exec(line);
    const indent = indentMatch === null ? 0 : indentMatch[0].length;
    if (indent < minIndent) {
      minIndent = indent;
    }
  }
  if (!Number.isFinite(minIndent)) {
    minIndent = 0;
  }
  const stripped = blockLines.map((line) => (line.trim() === "" ? "" : line.slice(minIndent)));
  while (stripped.length > 0 && stripped[stripped.length - 1] === "") {
    stripped.pop();
  }
  let value: string;
  if (folded) {
    let foldedValue = "";
    for (let lineIndex = 0; lineIndex < stripped.length; lineIndex += 1) {
      const current = stripped[lineIndex] ?? "";
      if (lineIndex === 0) {
        foldedValue = current;
      } else if (current === "" || (stripped[lineIndex - 1] ?? "") === "") {
        foldedValue += `\n${current}`;
      } else {
        foldedValue += ` ${current}`;
      }
    }
    value = foldedValue;
  } else {
    value = stripped.join("\n");
  }
  return { value: value.trim(), nextIndex: index };
}

export function lintSkillMarkdown(content: string): SkillLintResult {
  const normalized = content.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if ((lines[0] ?? "") !== "---") {
    return { ok: false, errors: ["Missing opening frontmatter delimiter"] };
  }
  let closingIndex = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if ((lines[index] ?? "") === "---") {
      closingIndex = index;
      break;
    }
  }
  if (closingIndex === -1) {
    return { ok: false, errors: ["Missing closing frontmatter delimiter"] };
  }
  const frontmatterLines = lines.slice(1, closingIndex);
  const fields = new Map<string, string>();
  let lineIndex = 0;
  while (lineIndex < frontmatterLines.length) {
    const line = frontmatterLines[lineIndex] ?? "";
    lineIndex += 1;
    const trimmedLine = line.trim();
    if (trimmedLine === "" || trimmedLine.startsWith("#")) {
      continue;
    }
    if (/^[ \t]/.test(line)) {
      continue;
    }
    const match = /^([A-Za-z0-9_-]+):(.*)$/.exec(line);
    if (match === null) {
      continue;
    }
    const key = match[1] ?? "";
    const rest = (match[2] ?? "").trim();
    let value: string;
    if (isBlockScalarIndicator(rest)) {
      const parsed = parseBlockScalar(rest, frontmatterLines, lineIndex);
      value = parsed.value;
      lineIndex = parsed.nextIndex;
    } else if (rest.length >= 2 && rest.startsWith('"') && rest.endsWith('"')) {
      value = parseDoubleQuoted(rest).trim();
    } else if (rest.length >= 2 && rest.startsWith("'") && rest.endsWith("'")) {
      value = parseSingleQuoted(rest).trim();
    } else {
      value = rest.trim();
    }
    fields.set(key, value);
  }
  const errors: string[] = [];
  const name = (fields.get("name") ?? "").trim();
  const description = (fields.get("description") ?? "").trim();
  if (name === "") {
    errors.push("Missing or empty frontmatter field: name");
  } else if (!validateSkillName(name)) {
    errors.push(`Invalid skill name: ${name}`);
  }
  if (description === "") {
    errors.push("Missing or empty frontmatter field: description");
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, frontmatter: { name, description } };
}
