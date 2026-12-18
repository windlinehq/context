import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { instructions } from "../src/discovery.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "windline-context-discovery-"));
  temporaryDirectories.push(directory);
  return directory;
}

describe("instructions", () => {
  test("includes persona, respects explicit recursive globs, and deduplicates exact bytes", async () => {
    const root = await temporaryDirectory();
    const dataDir = join(root, "data");
    const workspaceDir = join(root, "workspace");
    await mkdir(dataDir);
    await mkdir(join(workspaceDir, "src", "nested"), { recursive: true });
    const sameBytes = Buffer.from("\uFEFFsame\r\n");
    await writeFile(join(dataDir, "persona.md"), sameBytes);
    await writeFile(join(workspaceDir, "AGENTS.md"), sameBytes);
    await writeFile(join(workspaceDir, "src", "nested", "CLAUDE.md"), "nested instructions\n");

    expect(await instructions(dataDir, { workspaceDir }, {})).toHaveLength(1);
    const result = await instructions(dataDir, { workspaceDir }, { instructionGlobs: ["AGENTS.md", "**/CLAUDE.md"] });
    expect(result.map(({ scope, path }) => [scope, path])).toEqual([
      ["user", resolve(dataDir, "persona.md")],
      ["project", resolve(workspaceDir, "src/nested/CLAUDE.md")],
    ]);
    expect(result[0]?.content).toBe("\uFEFFsame\r\n");
    expect(result[0]?.bytes).toBe(sameBytes.byteLength);
  });

  test("uses project overrides and filters path-scoped rules", async () => {
    const root = await temporaryDirectory();
    const workspaceDir = join(root, "workspace");
    await mkdir(join(workspaceDir, ".windline", "rules"), { recursive: true });
    await mkdir(join(workspaceDir, "src"), { recursive: true });
    await writeFile(join(workspaceDir, "AGENTS.md"), "global instructions");
    await writeFile(join(workspaceDir, "POLICY.md"), "project override");
    await writeFile(join(workspaceDir, ".windline", "rules", "always.md"), "always rule");
    await writeFile(
      join(workspaceDir, ".windline", "rules", "src-only.md"),
      "---\npaths:\n  - src/**/*.ts\n---\nscoped rule",
    );
    await writeFile(
      join(workspaceDir, ".windline", "rules", "other-only.md"),
      "---\npaths: docs/**\n---\nother rule",
    );

    const result = await instructions(
      "",
      { workspaceDir, projectId: "project-a", activePaths: ["src/main.ts"] },
      { projectInstructionGlobs: { "project-a": ["POLICY.md"] }, ruleDirs: [".windline/rules"] },
    );
    expect(result.map(({ scope, content }) => [scope, content])).toEqual([
      ["project", "project override"],
      ["rule", "always rule"],
      ["rule", "---\npaths:\n  - src/**/*.ts\n---\nscoped rule"],
    ]);
  });

  test("matches path overrides and does not use cwd for an empty workspace", async () => {
    const root = await temporaryDirectory();
    const workspaceDir = join(root, "workspace");
    const dataDir = join(root, "data");
    await mkdir(workspaceDir);
    await mkdir(dataDir);
    await writeFile(join(workspaceDir, "ONLY.md"), "selected by path");
    await writeFile(join(workspaceDir, "AGENTS.md"), "not selected");
    await writeFile(join(dataDir, "persona.md"), "persona");

    const selected = await instructions(
      dataDir,
      { workspaceDir },
      { projectInstructionGlobs: { [resolve(workspaceDir)]: ["ONLY.md"] } },
    );
    expect(selected.map(({ content }) => content)).toEqual(["persona", "selected by path"]);

    const noWorkspace = await instructions(dataDir, { workspaceDir: "" }, {});
    expect(noWorkspace.map(({ scope, content }) => [scope, content])).toEqual([["user", "persona"]]);
  });

  test("rejects instruction symlinks that escape the workspace", async () => {
    const root = await temporaryDirectory();
    const workspaceDir = join(root, "workspace");
    const outsideDir = join(root, "outside");
    await mkdir(workspaceDir);
    await mkdir(outsideDir);
    await writeFile(join(outsideDir, "secret.md"), "outside secret");
    await symlink(join(outsideDir, "secret.md"), join(workspaceDir, "AGENTS.md"));

    expect(await instructions("", { workspaceDir }, {})).toEqual([]);
  });
});

test("BOM and newline differences survive dedupe, including through internal symlinks", async () => {
  const workspaceDir = await temporaryDirectory();
  await writeFile(join(workspaceDir, "original"), "rule\n");
  await symlink("original", join(workspaceDir, "AGENTS.md"));
  await writeFile(join(workspaceDir, "copy.md"), "rule\n");
  await writeFile(join(workspaceDir, "crlf.md"), "rule\r\n");
  await writeFile(join(workspaceDir, "marked.md"), "\uFEFFrule\n");
  await symlink(".", join(workspaceDir, "loop"));
  const files = await instructions("", { workspaceDir }, { instructionGlobs: ["**/*.md"] });
  expect(files.map(file => file.content)).toEqual(["rule\n", "rule\r\n", "\uFEFFrule\n"]);
  expect(files[0].path).toBe(join(workspaceDir, "original"));
});
