import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listSkills, readSkill } from "../src/skills.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "windline-context-skills-"));
  temporaryDirectories.push(directory);
  return directory;
}

describe("skills", () => {
  test("prefers workspace skills and reads frontmatter and bundled files", async () => {
    const root = await temporaryDirectory();
    const dataDir = join(root, "data");
    const workspaceDir = join(root, "workspace");
    const workspaceSkillDir = join(workspaceDir, "skills", "review");
    await mkdir(join(dataDir, "skills", "review"), { recursive: true });
    await mkdir(join(workspaceSkillDir, "scripts"), { recursive: true });
    await writeFile(join(dataDir, "skills", "review", "SKILL.md"), "---\nname: review\ndescription: Home review\n---\nhome body");
    await writeFile(
      join(workspaceSkillDir, "SKILL.md"),
      "---\nname: review\ndescription: Workspace review\n---\nUse this skill.\n",
    );
    await writeFile(join(workspaceSkillDir, "notes.txt"), "notes");
    await writeFile(join(workspaceSkillDir, "scripts", "helper.ts"), "export {};\n");
    await writeFile(join(workspaceSkillDir, "image.png"), Buffer.from([0, 255, 10]));

    const summaries = await listSkills(dataDir, { workspaceDir }, {});
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({ name: "review", description: "Workspace review", source: "workspace" });
    expect(summaries[0]?.path).toBe(join(workspaceSkillDir, "SKILL.md"));

    const detail = await readSkill(dataDir, { workspaceDir, name: "review" }, {});
    expect(detail.source).toBe("workspace");
    expect(detail.value).toMatchObject({
      name: "review",
      description: "Workspace review",
      body: "Use this skill.\n",
      bundledFiles: ["image.png", "notes.txt", "scripts/helper.ts"],
    });
    expect(detail.bytes).toBe(Buffer.byteLength("---\nname: review\ndescription: Workspace review\n---\nUse this skill.\n"));

    const textFile = await readSkill(dataDir, { workspaceDir, name: "review", file: "scripts/helper.ts" }, {});
    expect(textFile).toMatchObject({ source: "workspace", bytes: 11 });
    expect(textFile.value).toEqual({
      file: "scripts/helper.ts",
      content: "export {};\n",
      mimeType: "text/typescript",
      encoding: "utf8",
    });

    const binaryFile = await readSkill(dataDir, { workspaceDir, name: "review", file: "image.png" }, {});
    expect(binaryFile.value).toEqual({
      file: "image.png",
      content: Buffer.from([0, 255, 10]).toString("base64"),
      mimeType: "image/png",
      encoding: "base64",
    });
  });

  test("supports home skills without a workspace and confines bundled files", async () => {
    const root = await temporaryDirectory();
    const dataDir = join(root, "data");
    const outsideDir = join(root, "outside");
    const skillDir = join(dataDir, "skills", "home-skill");
    await mkdir(skillDir, { recursive: true });
    await mkdir(outsideDir);
    await writeFile(join(skillDir, "SKILL.md"), "---\nname: home-skill\ndescription: Home only\n---\nBody");
    await writeFile(join(outsideDir, "secret.txt"), "secret");
    await symlink(join(outsideDir, "secret.txt"), join(skillDir, "secret.txt"));

    expect(await listSkills(dataDir, { workspaceDir: "" }, {})).toMatchObject([
      { name: "home-skill", source: "home", description: "Home only" },
    ]);
    const result = await readSkill(dataDir, { workspaceDir: "", name: "home-skill" }, {});
    expect(result.value).toMatchObject({ body: "Body", bundledFiles: [] });
    await expect(readSkill(dataDir, { workspaceDir: "", name: "home-skill", file: "secret.txt" }, {})).rejects.toThrow(
      "Skill file not found",
    );
    await expect(readSkill(dataDir, { workspaceDir: "", name: "home-skill", file: "../outside/secret.txt" }, {})).rejects.toThrow(
      "escapes the skill directory",
    );
  });

  test("ignores skill entrypoints that resolve outside the workspace", async () => {
    const root = await temporaryDirectory();
    const workspaceDir = join(root, "workspace");
    const outsideDir = join(root, "outside");
    await mkdir(join(workspaceDir, "skills"), { recursive: true });
    await mkdir(outsideDir);
    await writeFile(join(outsideDir, "SKILL.md"), "---\nname: external\n---\nsecret");
    await symlink(outsideDir, join(workspaceDir, "skills", "external"));

    expect(await listSkills("", { workspaceDir }, {})).toEqual([]);
    const linked = await listSkills("", { workspaceDir }, { project: { skillDirs: ["skills"] } });
    expect(linked.map(skill => skill.name)).toEqual(["external"]);
  });
});

test("a SKILL.md symlink cannot turn another workspace file into a skill body", async () => {
  const workspaceDir = await temporaryDirectory();
  const dir = join(workspaceDir, "extra", "test");
  await mkdir(dir, { recursive: true });
  await writeFile(join(workspaceDir, "outside.md"), "private");
  await symlink("../../outside.md", join(dir, "SKILL.md"));
  expect(await listSkills("", { workspaceDir }, { skillDirs: ["extra"] })).toEqual([]);
});

test("pulls fresh metadata across stream chunks and loads the body only on request", async () => {
  const workspaceDir = await temporaryDirectory();
  const dir = join(workspaceDir, "skills", "notes");
  await mkdir(dir, { recursive: true });
  const path = join(dir, "SKILL.md");
  const header = "\uFEFF---\r\n# " + "x".repeat(5000) + "\r\ndescription: Short summary\r\n---\r\n";
  const body = "full instructions\n".repeat(4000);
  await writeFile(path, header + body);
  const [summary] = await listSkills("", { workspaceDir }, {});
  expect(summary).toEqual({ name: "notes", description: "Short summary", source: "workspace", path });
  const skill = await readSkill("", { workspaceDir, name: "notes" }, {});
  expect(skill.value).toMatchObject({ body });
  await writeFile(path, "---\ndescription: Edited\n---\nNew body");
  expect((await listSkills("", { workspaceDir }, {}))[0].description).toBe("Edited");
});
