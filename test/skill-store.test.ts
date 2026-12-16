import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";

import { lintSkillMarkdown, validateSkillName } from "../src/domain/skill-lint.ts";
import { openDatabase } from "../src/storage/db.ts";
import {
  SkillStore,
  SkillStoreError,
  type SkillStoreErrorCode,
} from "../src/storage/skill-store.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "caduceus-skill-store-"));
  tempDirs.push(dir);
  return dir;
}

function makeStore(options: { root?: string; dbPath?: string } = {}): {
  store: SkillStore;
  root: string;
  skillsDir: string;
  dbPath: string;
} {
  const root = options.root ?? makeTempDir();
  const skillsDir = path.join(root, "skills");
  const dbPath = options.dbPath ?? path.join(root, "caduceus.sqlite");
  const db = openDatabase(dbPath);
  return { store: new SkillStore({ skillsDir, db }), root, skillsDir, dbPath };
}

function skillMarkdown(name: string, description: string, body: string): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;
}

async function expectStoreError(
  promise: Promise<unknown>,
  code: SkillStoreErrorCode,
): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof SkillStoreError);
    assert.equal(error.code, code);
    return true;
  });
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("validateSkillName", () => {
  test("accepts bounded safe names and rejects traversal or invalid names", () => {
    assert.equal(validateSkillName("my-skill"), true);
    assert.equal(validateSkillName("A.b_c-1"), true);
    assert.equal(validateSkillName("a"), true);
    assert.equal(validateSkillName("a".repeat(128)), true);
    assert.equal(validateSkillName("a".repeat(129)), false);
    assert.equal(validateSkillName(""), false);
    assert.equal(validateSkillName("."), false);
    assert.equal(validateSkillName(".."), false);
    assert.equal(validateSkillName("a..b"), false);
    assert.equal(validateSkillName("../escape"), false);
    assert.equal(validateSkillName("/etc/passwd"), false);
    assert.equal(validateSkillName("a/b"), false);
    assert.equal(validateSkillName("a\\b"), false);
    assert.equal(validateSkillName("-leading"), false);
    assert.equal(validateSkillName(".hidden"), false);
    assert.equal(validateSkillName("has space"), false);
  });
});

describe("lintSkillMarkdown", () => {
  test("parses plain, quoted, literal and folded scalars with CRLF", () => {
    const plain = lintSkillMarkdown(
      "---\nname: plain-skill\ndescription: A plain description\n---\n\nBody\n",
    );
    assert.deepEqual(plain, {
      ok: true,
      frontmatter: { name: "plain-skill", description: "A plain description" },
    });

    const doubleQuoted = lintSkillMarkdown(
      '---\nname: "quoted-skill"\ndescription: "Line one\\nLine two"\n---\n',
    );
    assert.deepEqual(doubleQuoted, {
      ok: true,
      frontmatter: { name: "quoted-skill", description: "Line one\nLine two" },
    });

    const singleQuoted = lintSkillMarkdown(
      "---\r\nname: 'single-skill'\r\ndescription: 'It''s quoted'\r\n---\r\n",
    );
    assert.deepEqual(singleQuoted, {
      ok: true,
      frontmatter: { name: "single-skill", description: "It's quoted" },
    });

    const literal = lintSkillMarkdown(
      "---\nname: literal-skill\ndescription: |-\n  First line\n  Second line\n---\n",
    );
    assert.deepEqual(literal, {
      ok: true,
      frontmatter: { name: "literal-skill", description: "First line\nSecond line" },
    });

    const folded = lintSkillMarkdown(
      "---\nname: folded-skill\ndescription: >\n  First line\n  Second line\n---\n",
    );
    assert.deepEqual(folded, {
      ok: true,
      frontmatter: { name: "folded-skill", description: "First line Second line" },
    });

    const literalKeep = lintSkillMarkdown(
      "---\nname: keep-skill\ndescription: |\n  Line A\n  Line B\n---\n",
    );
    assert.deepEqual(literalKeep, {
      ok: true,
      frontmatter: { name: "keep-skill", description: "Line A\nLine B" },
    });

    const foldedStrip = lintSkillMarkdown(
      "---\nname: strip-skill\ndescription: >-\n  Folded A\n  Folded B\n---\n",
    );
    assert.deepEqual(foldedStrip, {
      ok: true,
      frontmatter: { name: "strip-skill", description: "Folded A Folded B" },
    });
  });

  test("reports missing delimiters, missing fields and invalid values", () => {
    assert.equal(lintSkillMarkdown("# No frontmatter\n").ok, false);
    assert.equal(lintSkillMarkdown("---\nname: no-close\n").ok, false);
    assert.equal(lintSkillMarkdown("---\ndescription: only description\n---\n").ok, false);
    assert.equal(lintSkillMarkdown("---\nname: only-name\n---\n").ok, false);
    assert.equal(
      lintSkillMarkdown("---\nname: valid-name\ndescription:   \n---\n").ok,
      false,
    );
    assert.equal(
      lintSkillMarkdown("---\nname: bad name\ndescription: fine\n---\n").ok,
      false,
    );
    const emptyBlock = lintSkillMarkdown(
      "---\nname: valid-name\ndescription: |-\n  \n---\n",
    );
    assert.equal(emptyBlock.ok, false);
  });
});

describe("skill store containment", () => {
  test("rejects traversal names before touching disk", async () => {
    const { store, skillsDir } = makeStore();
    fs.mkdirSync(skillsDir, { recursive: true });
    const invalidNames = ["../escape", "/etc/passwd", "a/b", "a\\b", ".."];
    for (const name of invalidNames) {
      await expectStoreError(store.read(name), "PATH_TRAVERSAL");
      await expectStoreError(
        store.create(name, skillMarkdown(name, "desc", "body")),
        "PATH_TRAVERSAL",
      );
      await expectStoreError(store.patch(name, "a", "b"), "PATH_TRAVERSAL");
      await expectStoreError(store.delete(name), "PATH_TRAVERSAL");
      await expectStoreError(store.recordUse(name), "PATH_TRAVERSAL");
    }
    await expectStoreError(store.read("bad name!"), "INVALID_NAME");
    await expectStoreError(
      store.create("bad name!", skillMarkdown("bad name!", "desc", "body")),
      "INVALID_NAME",
    );
    assert.deepEqual(fs.readdirSync(skillsDir), []);
    assert.equal(fs.existsSync(path.join(path.dirname(skillsDir), "escape")), false);
  });

  test("rejects symlinks escaping skillsDir and skips them in list", async () => {
    const { store, root, skillsDir } = makeStore();
    const outsideDir = path.join(root, "outside");
    fs.mkdirSync(skillsDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(
      path.join(outsideDir, "SKILL.md"),
      skillMarkdown("outside-skill", "outside", "outside body"),
    );
    fs.symlinkSync(outsideDir, path.join(skillsDir, "escape-link"), "dir");

    const valid = skillMarkdown("inside-skill", "inside", "inside body");
    await store.create("inside-skill", valid);

    await expectStoreError(store.read("escape-link"), "PATH_TRAVERSAL");
    await expectStoreError(
      store.create("escape-link", skillMarkdown("escape-link", "d", "b")),
      "PATH_TRAVERSAL",
    );
    await expectStoreError(store.patch("escape-link", "outside", "changed"), "PATH_TRAVERSAL");
    await expectStoreError(store.delete("escape-link"), "PATH_TRAVERSAL");
    await expectStoreError(store.recordUse("escape-link"), "PATH_TRAVERSAL");

    const listed = await store.list();
    assert.deepEqual(listed.map((skill) => skill.name), ["inside-skill"]);
    assert.equal(
      fs.readFileSync(path.join(outsideDir, "SKILL.md"), "utf8"),
      skillMarkdown("outside-skill", "outside", "outside body"),
    );
  });

  test("rejects a SKILL.md symlink escaping skillsDir", async () => {
    const { store, root, skillsDir } = makeStore();
    const skillDir = path.join(skillsDir, "linked-skill");
    fs.mkdirSync(skillDir, { recursive: true });
    const outsideFile = path.join(root, "outside.md");
    fs.writeFileSync(outsideFile, skillMarkdown("linked-skill", "outside", "body"));
    fs.symlinkSync(outsideFile, path.join(skillDir, "SKILL.md"), "file");

    await expectStoreError(store.read("linked-skill"), "PATH_TRAVERSAL");
    await expectStoreError(store.patch("linked-skill", "body", "changed"), "PATH_TRAVERSAL");
    await expectStoreError(store.recordUse("linked-skill"), "PATH_TRAVERSAL");
    const listed = await store.list();
    assert.deepEqual(listed, []);
    assert.equal(
      fs.readFileSync(outsideFile, "utf8"),
      skillMarkdown("linked-skill", "outside", "body"),
    );
  });
});

describe("skill store frontmatter validation", () => {
  test("create rejects invalid frontmatter without touching disk", async () => {
    const { store, skillsDir } = makeStore();
    const cases: { name: string; content: string }[] = [
      { name: "no-frontmatter", content: "# just markdown\n" },
      {
        name: "missing-name",
        content: "---\ndescription: Has description\n---\n",
      },
      {
        name: "empty-description",
        content: "---\nname: empty-description\ndescription:   \n---\n",
      },
      {
        name: "mismatch-target",
        content: skillMarkdown("other-name", "desc", "body"),
      },
      {
        name: "invalid-frontmatter-name",
        content: skillMarkdown("../evil", "desc", "body"),
      },
    ];
    for (const testCase of cases) {
      await expectStoreError(
        store.create(testCase.name, testCase.content),
        "INVALID_FRONTMATTER",
      );
      assert.equal(fs.existsSync(path.join(skillsDir, testCase.name)), false);
    }
  });

  test("patch rejects invalid or renamed frontmatter without modifying disk", async () => {
    const { store, skillsDir } = makeStore();
    const original = skillMarkdown("stable-skill", "original description", "Body line");
    await store.create("stable-skill", original);
    const skillFile = path.join(skillsDir, "stable-skill", "SKILL.md");

    await expectStoreError(
      store.patch("stable-skill", "original description", ""),
      "INVALID_FRONTMATTER",
    );
    assert.equal(fs.readFileSync(skillFile, "utf8"), original);

    await expectStoreError(
      store.patch("stable-skill", "name: stable-skill", "name: renamed-skill"),
      "INVALID_FRONTMATTER",
    );
    assert.equal(fs.readFileSync(skillFile, "utf8"), original);

    await expectStoreError(
      store.patch(
        "stable-skill",
        "description: original description\n---",
        "description: original description",
      ),
      "INVALID_FRONTMATTER",
    );
    assert.equal(fs.readFileSync(skillFile, "utf8"), original);
  });
});

describe("skill store lifecycle", () => {
  test("create, read, patch and delete work atomically with typed errors", async () => {
    const { store, skillsDir } = makeStore();
    assert.deepEqual(await store.list(), []);

    const content = skillMarkdown("alpha", "First skill", "alpha line\nbeta line");
    const created = await store.create("alpha", content);
    assert.deepEqual(created, {
      name: "alpha",
      description: "First skill",
      content,
      useCount: 0,
      lastUsedAt: null,
    });

    await expectStoreError(store.create("alpha", content), "ALREADY_EXISTS");
    assert.equal(
      fs.readFileSync(path.join(skillsDir, "alpha", "SKILL.md"), "utf8"),
      content,
    );
    assert.deepEqual(
      fs.readdirSync(path.join(skillsDir, "alpha")).filter((entry) => entry.endsWith(".tmp")),
      [],
    );

    const readBack = await store.read("alpha");
    assert.deepEqual(readBack, created);
    await expectStoreError(store.read("absent"), "NOT_FOUND");

    await expectStoreError(store.patch("alpha", "missing", "x"), "INVALID_PATCH");
    await expectStoreError(store.patch("alpha", "line", "changed"), "INVALID_PATCH");
    await expectStoreError(store.patch("alpha", "", "x"), "INVALID_PATCH");
    assert.equal(
      fs.readFileSync(path.join(skillsDir, "alpha", "SKILL.md"), "utf8"),
      content,
    );

    const patched = await store.patch("alpha", "beta line", "gamma line");
    assert.equal(patched.content, skillMarkdown("alpha", "First skill", "alpha line\ngamma line"));
    assert.equal((await store.read("alpha")).content, patched.content);
    assert.deepEqual(
      fs.readdirSync(path.join(skillsDir, "alpha")).filter((entry) => entry.endsWith(".tmp")),
      [],
    );

    const deleted = await store.delete("alpha");
    assert.deepEqual(deleted, { deleted: true, name: "alpha" });
    assert.equal(fs.existsSync(path.join(skillsDir, "alpha")), false);
    await expectStoreError(store.read("alpha"), "NOT_FOUND");
    await expectStoreError(store.delete("alpha"), "NOT_FOUND");
    await expectStoreError(store.patch("alpha", "alpha", "x"), "NOT_FOUND");
  });

  test("list returns sorted summaries with usage data", async () => {
    const { store } = makeStore();
    await store.create("zulu", skillMarkdown("zulu", "Last", "zulu body"));
    await store.create("alpha", skillMarkdown("alpha", "First", "alpha body"));
    await store.create("mike", skillMarkdown("mike", "Middle", "mike body"));
    await store.recordUse("zulu", "2026-12-01T00:00:00.000Z");

    const listed = await store.list();
    assert.deepEqual(listed.map((skill) => skill.name), ["alpha", "mike", "zulu"]);
    assert.equal(listed[0]?.useCount, 0);
    assert.equal(listed[0]?.lastUsedAt, null);
    assert.equal(listed[0]?.isStale, false);
    assert.equal(listed[2]?.useCount, 1);
    assert.equal(listed[2]?.lastUsedAt, "2026-12-01T00:00:00.000Z");
    assert.ok(listed.every((skill) => !Number.isNaN(Date.parse(skill.updatedAt))));
  });
});

describe("skill usage telemetry", () => {
  test("recordUse increments, persists across DB reopen and validates existence", async () => {
    const { store, skillsDir, dbPath } = makeStore();
    await store.create("counted", skillMarkdown("counted", "Counted skill", "body"));

    const first = await store.recordUse("counted", "2026-12-01T10:00:00.000Z");
    assert.deepEqual(first, {
      name: "counted",
      useCount: 1,
      lastUsedAt: "2026-12-01T10:00:00.000Z",
    });
    const second = await store.recordUse("counted", "2026-12-02T10:00:00.000Z");
    assert.deepEqual(second, {
      name: "counted",
      useCount: 2,
      lastUsedAt: "2026-12-02T10:00:00.000Z",
    });

    const read = await store.read("counted");
    assert.equal(read.useCount, 2);
    assert.equal(read.lastUsedAt, "2026-12-02T10:00:00.000Z");

    await expectStoreError(store.recordUse("missing-skill"), "NOT_FOUND");
    await expectStoreError(store.recordUse("../escape"), "PATH_TRAVERSAL");

    const reopenedDb = openDatabase(dbPath);
    const reopened = new SkillStore({ skillsDir, db: reopenedDb });
    const reopenedDoc = await reopened.read("counted");
    assert.equal(reopenedDoc.useCount, 2);
    assert.equal(reopenedDoc.lastUsedAt, "2026-12-02T10:00:00.000Z");
    const listed = await reopened.list();
    assert.equal(listed[0]?.useCount, 2);
    assert.equal(listed[0]?.lastUsedAt, "2026-12-02T10:00:00.000Z");

    await reopened.delete("counted");
    const usageRows = reopenedDb
      .prepare("SELECT COUNT(*) AS count FROM skill_usage WHERE skill_name = ?")
      .get("counted");
    assert.equal(Number(usageRows?.["count"]), 0);
    reopenedDb.close();
  });

  test("list flags backdated and unused skills as stale while excluding recently used ones", async () => {
    const { store, skillsDir } = makeStore();
    const now = new Date("2026-12-16T12:00:00.000Z");
    const oldDate = new Date("2026-11-01T00:00:00.000Z");

    const definitions = [
      { name: "alpha", description: "Unused old", usedAt: null, mtime: oldDate },
      {
        name: "beta",
        description: "Old use",
        usedAt: "2026-11-15T00:00:00.000Z",
        mtime: oldDate,
      },
      {
        name: "delta",
        description: "Fresh file",
        usedAt: null,
        mtime: now,
      },
      {
        name: "gamma",
        description: "Recently used",
        usedAt: "2026-12-10T00:00:00.000Z",
        mtime: oldDate,
      },
    ];
    for (const definition of definitions) {
      await store.create(
        definition.name,
        skillMarkdown(definition.name, definition.description, `${definition.name} body`),
      );
      const skillFile = path.join(skillsDir, definition.name, "SKILL.md");
      fs.utimesSync(skillFile, definition.mtime, definition.mtime);
      if (definition.usedAt !== null) {
        await store.recordUse(definition.name, definition.usedAt);
      }
    }

    const notStaleFiltered = await store.list({ now });
    assert.ok(notStaleFiltered.every((skill) => skill.isStale === false));

    const listed = await store.list({ staleDays: 14, now });
    assert.deepEqual(listed.map((skill) => skill.name), ["alpha", "beta", "delta", "gamma"]);
    const byName = new Map(listed.map((skill) => [skill.name, skill]));
    assert.equal(byName.get("alpha")?.isStale, true);
    assert.equal(byName.get("beta")?.isStale, true);
    assert.equal(byName.get("delta")?.isStale, false);
    assert.equal(byName.get("gamma")?.isStale, false);
    assert.equal(byName.get("alpha")?.useCount, 0);
    assert.equal(byName.get("beta")?.lastUsedAt, "2026-11-15T00:00:00.000Z");
    assert.equal(byName.get("gamma")?.lastUsedAt, "2026-12-10T00:00:00.000Z");
  });
});
