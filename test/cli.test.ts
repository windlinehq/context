import { expect, test } from "bun:test";
import type { CliPrompts } from "@windline/sdk";
import { mkdir, mkdtempDisposable, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runCli } from "../../core/src/cli";

test("Context setup changes persona and instruction defaults without printing private configuration", async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), "context-setup-"));
  const home = temp.path;
  const plugins = join(home, "plugins");
  const data = join(home, "data", "windline-context");
  await mkdir(plugins);
  await mkdir(data, { recursive: true });
  await symlink(resolve(import.meta.dir, ".."), join(plugins, "windline-context"), "dir");
  const path = join(home, "config.toml");
  const personaPath = join(data, "persona.md");
  const original = `[windline-context]
persona = "private-inline-text"
instructionGlobs = ["private-legacy.md"]
maxInputBytes = 10000
[windline-context.project]
instructionGlobs = ["private-project.md"]
skillDirs = ["private-skills"]
[windline-context.global]
instructionGlobs = ["private-global.md"]
[windline-context.projectInstructionGlobs]
"private-id" = ["override.md"]
`;
  await writeFile(path, original);
  await writeFile(personaPath, "private-file-text");
  const output: string[] = [];
  const record = (line: string) => output.push(line);
  let allowPrompts = false;
  let save = false;
  let persona = "file";
  let instructions = "builtin";
  const prompts: CliPrompts = {
    async select(message, choices) {
      expect(allowPrompts).toBe(true);
      record(JSON.stringify(choices));
      const value = message.includes("persona") ? persona : instructions;
      return choices.find(option => option.value === value)!.value;
    },
    async confirm(_, initialValue) {
      expect(allowPrompts).toBe(true);
      expect(initialValue).toBe(false);
      expect(output.join("\n")).toContain("Per-project overrides take precedence");
      return save;
    },
    async text() { throw new Error("Unexpected text"); },
    async multiselect() { throw new Error("Unexpected multiselect"); },
    async password() { throw new Error("Unexpected password"); },
  };
  const run = (args: string[], interactive = true) =>
    runCli(["plugin", "context", ...args], { out: record, err: record }, { home, interactive, pluginPrompts: prompts });

  expect(await run(["setup", "--help"])).toBe(0);
  expect(output.join("\n")).toContain("persona mode");
  expect(await run(["setup"], false)).toBe(2);
  expect(await run(["setup", "--json"])).toBe(2);
  allowPrompts = true;

  expect(await run(["setup"])).toBe(0);
  expect(await readFile(path, "utf8")).toBe(original);
  expect(output.join("\n")).toContain("Remove from config.toml");
  save = true;
  expect(await run(["setup"])).toBe(0);
  const remaining = {
    maxInputBytes: 10000,
    project: { skillDirs: ["private-skills"] },
    global: { instructionGlobs: ["private-global.md"] },
    projectInstructionGlobs: { "private-id": ["override.md"] },
  };
  expect(Bun.TOML.parse(await readFile(path, "utf8"))).toEqual({ "windline-context": remaining });

  persona = "off";
  instructions = "off";
  expect(await run(["setup"])).toBe(0);
  const disabled = await readFile(path, "utf8");
  expect(Bun.TOML.parse(disabled)).toEqual({
    "windline-context": { ...remaining, persona: "", project: { ...remaining.project, instructionGlobs: [] } },
  });
  expect(await run(["setup"])).toBe(0);
  expect(await readFile(path, "utf8")).toBe(disabled);
  expect(output.join("\n")).toContain("already match");
  expect(output.join("\n")).not.toMatch(/private-|override\.md/);
  expect(await readFile(personaPath, "utf8")).toBe("private-file-text");
});
