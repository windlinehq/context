import { expect, test } from "bun:test";
import { mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { homedir } from "node:os";
import type { BuiltPrompt, SettingsResult, SettingsSnapshot } from "@windline/sdk";
import { openSettings } from "../src/settings.js";
import { provision, withRuntime } from "./runtime.js";

const name = "windline-context";

test("delegated settings publish validated changes together and clear back to startup and disk", () =>
  withRuntime(async ({ core, home, consumer, events }) => {
    const userId = provision(core, consumer.name, "context.prompt.read", "context.skills.read");
    const { token } = core.tokens.mint({ userId });
    const { delegation } = core.tokens.signDelegation({ token, plugin: name });
    const dataDir = join(home, "data", name);
    const persona = join(dataDir, "persona.md");
    const file = join(dataDir, "settings.json");
    await writeFile(persona, "Original persona");
    await writeFile(join(home, "PROJECT.md"), "Project file");
    await writeFile(join(home, "OTHER.md"), "Global file");
    await mkdir(join(home, "rules"));
    await writeFile(join(home, "rules", "guide.md"), "New rule");
    await mkdir(join(home, "more", "skill"), { recursive: true });
    await writeFile(join(home, "more", "skill", "SKILL.md"), "A skill");
    let snapshot: SettingsSnapshot;
    async function settings(method: string, input: object = {}) {
      const result = await consumer.scopes.call("settings@1", name, method, {
        delegation, ...(snapshot && { sessionId: snapshot.sessionId, revision: snapshot.revision }), ...input,
      }) as SettingsResult;
      if ("snapshot" in result) snapshot = result.snapshot;
      return result;
    }
    const change = (inputId: string, value?: unknown) =>
      settings("change", { inputId, mode: "configured", ...(value === undefined ? { op: "clear" } : { op: "set", value }) });
    const { call } = consumer.scope("context@1");
    const prompt = async (projectId = "p") => (await call("buildSystemPrompt", {
      sessionId: "s", projectId, workspaceDir: home, ownerUserId: userId,
    }) as BuiltPrompt).rendered;

    expect(await settings("open")).toMatchObject({ code: "DENIED" });
    core.permissions.grantUserPermission(userId, "settings.providers.windline-context.read");
    expect(await settings("open")).toMatchObject({ ok: true });
    expect(await change("persona", "denied")).toMatchObject({ code: "DENIED" });
    core.permissions.grantUserPermission(userId, "settings.providers.windline-context.write");
    for (const [id, value] of Object.entries({
      global: { ruleDirs: [" "] }, project: { skillDirs: ["tools", "tools"] },
      projectInstructionGlobs: [{ project: "p", patterns: [" "] }], compactionThreshold: 0,
    })) {
      await change(id, value);
      expect(await settings("save")).toMatchObject({ code: "INVALID" });
      expect(await settings("discard")).toMatchObject({ ok: true });
    }
    await change("personaMaxBytesPerFile", 2);
    await change("persona", "€");
    expect(await settings("save")).toMatchObject({ code: "INVALID" });
    await settings("discard");
    const edits = {
      persona: "Private persona", project: { instructionGlobs: ["OTHER.md"], ruleDirs: ["rules"], skillDirs: ["more"] },
      projectInstructionGlobs: [{ project: "p", patterns: ["PROJECT.md"] }],
      compactionThreshold: 0.4, bytesPerToken: 2, reserveFraction: 0.1, defaultMaxOutputTokens: 100,
      targetHistoryFraction: 0.5, preserveRecentFraction: 0.5, defaultContextWindow: 1000,
      maxPreserveRecentTokens: 200, maxInputBytes: 512, personaMaxBytesPerFile: 100,
    };
    for (const [id, value] of Object.entries(edits)) expect(await change(id, value)).toMatchObject({ ok: true });
    expect(await prompt()).toBe("Original persona");
    expect(await settings("save")).toMatchObject({ ok: true, snapshot: { restartPending: true } });
    const rendered = await prompt();
    expect(rendered).toContain("Private persona");
    expect(rendered).toContain("Project file");
    expect(rendered).toContain("New rule");
    expect(rendered).not.toContain("Global file");
    expect(await prompt("other")).toContain("Global file");
    expect(await call("listSkills", { workspaceDir: home })).toMatchObject([{ name: "skill" }]);
    expect(await call("computeBudget", { contextWindow: 1000, historyTokens: 300, systemPromptTokens: 0 }))
      .toMatchObject({ shouldCompact: true, targetHistoryTokens: 450, reservedOutputTokens: 100 });
    expect(await call("getCompactionPrompt", { sessionId: "s", workspaceDir: home })).toMatchObject({ preserveRecentTokens: 200 });
    expect(await call("estimateTokens", "abcdef")).toBe(3);
    expect(JSON.stringify(events)).not.toContain("Private persona");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readFile(persona, "utf8")).toBe("Original persona");
    const reloaded = await openSettings({ ...consumer, name, dataDir });
    expect(reloaded.current()).toMatchObject({ persona: "Private persona", compactionThreshold: 0.4, maxInputBytes: 512 });
    reloaded.dispose();

    for (const id of Object.keys(edits)) expect(await change(id)).toMatchObject({ ok: true });
    expect(await settings("save")).toMatchObject({ ok: true });
    expect(await prompt()).toBe("Original persona");
    expect(await call("estimateTokens", "abcdef")).toBe(1);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({});
  }, { config: "[windline-context]\nbytesPerToken = 6\n" }));

test("accepts saved paths outside the workspace and refuses symlinked settings", () =>
  withRuntime(async ({ home, consumer }) => {
    const path = join(home, "settings.json");
    const context = { ...consumer, name, dataDir: home };
    await symlink(join(home, "valid.json"), path);
    await writeFile(join(home, "valid.json"), "{}");
    await expect(openSettings(context)).rejects.toThrow("Cannot load saved Context settings");
    await mkdir(join(home, "other"));
    await writeFile(join(home, "other", "settings.json"), JSON.stringify({ instructionGlobs: ["../outside"] }));
    const restored = await openSettings({ ...context, dataDir: join(home, "other") });
    expect(restored.current().project?.instructionGlobs).toEqual(["../outside"]);
    restored.dispose();
  }));

test("TOML global and project tables load together and project skills win", () =>
  withRuntime(async ({ home, core, consumer }) => {
    provision(core, consumer.name, "context.prompt.read", "context.skills.read");
    const workspaceDir = join(home, "workspace");
    for (const [base, name] of [[home, "shared"], [home, "both"], [workspaceDir, "both"]]) {
      const path = join(base, "custom", name);
      await mkdir(path, { recursive: true });
      await writeFile(join(path, "SKILL.md"), base);
    }
    await writeFile(join(home, "GUIDE.md"), "parent");
    const { call } = consumer.scope("context@1");
    expect(await call("buildSystemPrompt", { workspaceDir, projectId: "p", sessionId: "s", ownerUserId: "u" }))
      .toMatchObject({ rendered: expect.stringContaining("parent") });
    expect(await call("readSkill", { workspaceDir, name: "both" })).toMatchObject({ body: workspaceDir });
    expect(await call("readSkill", { workspaceDir, name: "shared" })).toMatchObject({ body: home });
  }, { config: home => [
    "[windline-context.global]",
    "skillDirs = [" + JSON.stringify(relative(homedir(), join(home, "custom"))) + "]",
    "[windline-context.project]",
    'skillDirs = ["custom"]',
    'instructionGlobs = ["../GUIDE.md"]',
  ].join("\n") }));
