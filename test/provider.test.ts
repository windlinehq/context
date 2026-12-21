import { expect, test } from "bun:test";
import { join } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { isContextBudgetError, type BuiltPrompt, type MessageDecoratorMetadata } from "@windline/sdk";
import { provision, withRuntime } from "./runtime.js";

const request = { sessionId: "s", projectId: "project", ownerUserId: "owner", workspaceDir: "" };
const message: MessageDecoratorMetadata = { timestamp: "2026-01-01T00:00:00Z", role: "user", caller: "plugin:author", meta: { from: "private-value" } };

test("checks all 17 methods against the stamped principal before reading arguments", () =>
  withRuntime(async ({ core, consumer, events }) => {
    const { call } = consumer.scope("context@1");
    for (const [permission, methods] of Object.entries({
      "context.prompt.read": ["buildSystemPrompt", "listEntries", "listDecorators", "listTransformRules",
        "estimateTokens", "computeBudget", "getCompactionPrompt", "decorateMessage", "listInstructionFiles"],
      "context.skills.read": ["readSkill", "listSkills"],
      "context.entries.write": ["addEntry", "removeEntry"],
      "context.decorators.write": ["addDecorator", "removeDecorator"],
      "context.transforms.write": ["addTransformRule", "removeTransformRule"],
    })) {
      for (const method of methods) {
        await expect(call(method, { caller: "plugin:test-writer" })).rejects.toThrow(permission);
      }
    }
    expect(events).toEqual([]);
    provision(core, consumer.name, "context.prompt.read");
    expect(await call("estimateTokens", "12345")).toBe(2);
    await expect(call("listSkills", request)).rejects.toThrow("context.skills.read");
    await expect(call("addEntry", {})).rejects.toThrow("context.entries.write");
  }));

test("keeps private results, errors, skill files and external headers out of hooks", () =>
  withRuntime(async ({ core, consumer, writer, events, home }) => {
    provision(core, consumer.name, "context.prompt.read", "context.skills.read");
    provision(core, writer.name, "context.entries.write", "context.decorators.write", "context.transforms.write");
    const { call } = consumer.scope("context@1");
    const register = writer.scope("context@1").call;
    await register("addEntry", { id: "entry", priority: 20, content: "private-entry" });
    await register("addTransformRule", { id: "filter", pattern: "private-pattern", replace: "private-replace" });
    let seen: MessageDecoratorMetadata | undefined;
    await register("addDecorator", {
      id: "author", priority: 1, decorate(meta: MessageDecoratorMetadata) {
        seen = meta;
        return "private-decoration";
      },
    });
    expect(await call("decorateMessage", { ...message, body: "private-body" })).toEqual(["private-decoration"]);
    expect(seen).toEqual(message);
    const dir = join(home, "skills", "example");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "SKILL.md"), "---\nname: example\ndescription: Example skill\n---\nprivate-skill");
    await writeFile(join(dir, "note.txt"), "private-note");
    await writeFile(join(home, "AGENTS.md"), "private-file");
    const skill = { workspaceDir: home, name: "example" };
    expect(await call("readSkill", skill)).toMatchObject({ body: expect.stringContaining("private-skill") });
    expect(await call("readSkill", { ...skill, file: "note.txt" })).toMatchObject({ content: "private-note" });
    const prompt = await call("buildSystemPrompt", { ...request, workspaceDir: home }) as BuiltPrompt;
    expect(prompt.rendered).toContain("private-file");
    expect(prompt.rendered).toContain("private-entry");
    expect(prompt.rendered).toContain("Example skill");
    expect(prompt.rendered).not.toContain("private-skill");
    expect(events.at(-1)?.result).toMatchObject({ sectionCount: prompt.sections.length, loadedFileCount: 1 });
    await register("addEntry", { id: "failure", priority: 1, render() { throw new Error("private-error"); } });
    await expect(call("buildSystemPrompt", request)).rejects.toThrow("private-error");
    expect(events.at(-1)?.runError).toBe("Context BuildPrompt failed.");
    expect(JSON.stringify(events)).not.toContain("private-");
    expect(new Set(events.map(end => end.envelope.event)).size).toBe(6);
  }));

test("legacy file paths cannot activate conditional rules or reach prompt hooks", () =>
  withRuntime(async ({ core, consumer, events, home }) => {
    provision(core, consumer.name, "context.prompt.read");
    const { call } = consumer.scope("context@1");
    const rules = join(home, ".claude", "rules");
    await mkdir(rules, { recursive: true });
    await writeFile(join(rules, "general.md"), "Workspace rule");
    await writeFile(join(rules, "ts.md"), "---\npaths: 'src/**/*.ts'\n---\nConditional rule");
    const legacy = { workspaceDir: home, activePaths: ["src/private.ts"] };
    expect(await call("listInstructionFiles", legacy)).toEqual([
      expect.objectContaining({ path: join(rules, "general.md") }),
    ]);
    const prompt = await call("buildSystemPrompt", { ...request, ...legacy }) as BuiltPrompt;
    expect(prompt.rendered).toBe("Workspace rule");
    expect(JSON.stringify(events)).not.toContain("src/private.ts");
  }));

test("only the completion reserve is editable and cancellation blocks private work", () =>
  withRuntime(async ({ core, consumer, policy, events }) => {
    provision(core, consumer.name, "context.*");
    const { call } = consumer.scope("context@1");
    policy.cancel = "EntryAdd";
    await expect(call("addEntry", { id: "entry", priority: 1, content: "hello" })).rejects.toThrow("cancelled");
    expect(await call("listEntries")).toEqual([]);
    policy.cancel = "TransformRuleAdd";
    await expect(call("addTransformRule", { id: "test", pattern: "a", replace: "z" })).rejects.toThrow("cancelled");
    expect(await call("listTransformRules")).toEqual({ version: 0, rules: [] });
    policy.cancel = "SkillRead";
    await expect(call("readSkill", { workspaceDir: "", name: "missing" })).rejects.toThrow("cancelled");
    policy.cancel = "DecorateMessage";
    await call("addDecorator", { id: "stop", priority: 1, decorate() { throw new Error("called"); } });
    expect(await call("decorateMessage", message)).toEqual([]);
    policy.cancel = undefined;
    await call("addEntry", { id: "entry", priority: 1, content: "hello" });
    policy.edit = ({ data }) => Object.assign(data as object, { projectId: "other" });
    await expect(call("buildSystemPrompt", request)).rejects.toThrow("cancelled");
    policy.edit = ({ data }) => Object.assign(data as object, { completionReserveTokens: 99 });
    const error = await call("buildSystemPrompt", { ...request, model: { id: "m", contextWindow: 100 } })
      .catch(error => error);
    expect(isContextBudgetError(error)).toBe(true);
    expect(error).toMatchObject({ availableTokens: 1, offendingEntryId: "entry" });
    expect(events.at(-1)?.cancelled).toBe(false);
  }));

for (const action of ["crash", "unload"] as const) {
  test(`Core quarantine and ${action} apply to matching owners and invalidate transforms`, () =>
    withRuntime(async ({ core, consumer, writer, events }) => {
      provision(core, consumer.name, "context.*");
      provision(core, writer.name, "context.*");
      const { call } = consumer.scope("context@1");
      const register = writer.scope("context@1").call;
      await register("addEntry", { id: "dynamic", priority: 1, render: () => "dynamic" });
      await register("addEntry", { id: "static", priority: 2, content: "static" });
      await register("addDecorator", { id: "badge", priority: 1, decorate: () => "badge" });
      await register("addTransformRule", { id: "a", pattern: "secret", replace: "filtered" });
      await call("addTransformRule", { id: "b", pattern: "kept", replace: "" });
      await expect(call("removeEntry", "static")).rejects.toThrow();
      expect(await call("decorateMessage", message)).toEqual(["badge"]);
      await core.mia(writer.name, "timeout");
      expect(await call("decorateMessage", message)).toEqual([]);
      const prompt = await call("buildSystemPrompt", request) as BuiltPrompt;
      expect(prompt.sections.map(section => section.id)).toEqual(["static"]);
      await core[action](writer.name, "finished");
      expect(await call("listEntries")).toEqual([]);
      expect(await call("listDecorators")).toEqual([]);
      expect(await call("listTransformRules")).toMatchObject({ version: 3, rules: [{ id: "b" }] });
      expect(events.at(-1)?.envelope.data).toMatchObject({
        reason: "plugin_cleanup", affectedPlugin: writer.name, version: 3, ruleCount: 1,
      });
      expect(await call("removeTransformRule", "b")).toEqual({ version: 4 });
      expect(events.at(-1)?.envelope.data).toMatchObject({ reason: "removed", ruleId: "b" });
    }));
}

test("Core passes project overrides and configured limits into each pull", () =>
  withRuntime(async ({ core, consumer, home }) => {
    provision(core, consumer.name, "context.prompt.read", "context.transforms.write");
    const { call } = consumer.scope("context@1");
    await writeFile(join(home, "AGENTS.md"), "ignored");
    await writeFile(join(home, "PROJECT.md"), "chosen");
    const req = { ...request, workspaceDir: home };
    const prompt = await call("buildSystemPrompt", req) as BuiltPrompt;
    expect(prompt.rendered).toContain("chosen");
    expect(prompt.rendered).not.toContain("ignored");
    expect(await call("estimateTokens", "12345")).toBe(3);
    await call("addTransformRule", { id: "filter", pattern: "a", replace: "b" });
    expect(await call("listTransformRules")).toMatchObject({ rules: [{ maxInputBytes: 100 }] });
    await writeFile(join(home, "PROJECT.md"), "new content over the file limit");
    const error = await call("buildSystemPrompt", req).catch(error => error);
    expect(isContextBudgetError(error)).toBe(true);
  }, { config: `[windline-context]
bytesPerToken = 2
personaMaxBytesPerFile = 10
maxInputBytes = 100
[windline-context.projectInstructionGlobs]
project = ["PROJECT.md"]
` }));

test("an unloading plugin cannot leave a pending registration behind", () =>
  withRuntime(async ({ core, consumer, writer, policy }) => {
    provision(core, consumer.name, "context.prompt.read");
    provision(core, writer.name, "context.entries.write");
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    policy.edit = async () => {
      started.resolve();
      await resume.promise;
    };
    const pending = writer.scope("context@1").call("addEntry", { id: "late", content: "test", priority: 1 });
    await started.promise;
    await core.unload(writer.name);
    resume.resolve();
    await expect(pending).rejects.toThrow("inactive");
    expect(await consumer.scope("context@1").call("listEntries")).toEqual([]);
  }));

test("a same-name reload can register during init while stale calls stay revoked", () => {
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();

  return withRuntime(async ({ core, home, consumer, writer, policy }) => {
    provision(core, consumer.name, "context.prompt.read");
    provision(core, writer.name, "context.entries.write");

    let delayNextEntry = true;
    policy.edit = async envelope => {
      if (envelope.event === "EntryAdd" && delayNextEntry) {
        delayNextEntry = false;
        started.resolve();
        await resume.promise;
      }
    };
    const stale = writer.scope("context@1").call("addEntry", {
      id: "from-reloaded-plugin", priority: 1, content: "stale",
    });
    await started.promise;

    await core.mia(writer.name, "registration hook stalled");
    await core.unload(writer.name);
    await writeFile(join(home, "plugins", writer.name, "index.js"), `
      export default {
        async init(context) {
          await context.scope("context@1").call("addEntry", {
            id: "from-reloaded-plugin", priority: 1, content: "reloaded instance",
          });
        },
      };
    `);
    await core.load(writer.name);
    resume.resolve();

    await expect(stale).rejects.toThrow("inactive");
    expect(await consumer.scope("context@1").call("listEntries")).toEqual([
      expect.objectContaining({ id: "from-reloaded-plugin", caller: `plugin:${writer.name}` }),
    ]);
    const prompt = await consumer.scope("context@1").call("buildSystemPrompt", {
      sessionId: "s", projectId: "project", ownerUserId: "owner", workspaceDir: "",
    }) as BuiltPrompt;
    expect(prompt.rendered).toContain("reloaded instance");
    expect(prompt.rendered).not.toContain("stale");
  });
});

test("read_skill uses the caller permission, workspace and existing skill boundary", () =>
  withRuntime(async ({ core, consumer, home, events }) => {
    const dir = join(home, "skills", "demo");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "SKILL.md"), "private instructions");
    await writeFile(join(dir, "bundle"), "private resource");
    const invoke = (input: unknown) => consumer.scopes.call("tools@1", "windline-context", "invokeTool", {
      name: "read_skill", callId: crypto.randomUUID(), input, workspaceDir: home,
    });
    expect(await invoke({ name: "demo" })).toMatchObject({ errorCode: "TOOL_PERMISSION_DENIED" });
    provision(core, consumer.name, "context.skills.read");
    expect(await invoke({ name: "demo" })).toMatchObject({ content: [{ text: expect.stringContaining("private instructions") }] });
    expect(await invoke({ name: "demo", file: "bundle" })).toMatchObject({ content: [{ text: expect.stringContaining("private resource") }] });
    expect(await invoke({ name: "demo", file: "../bundle" })).toMatchObject({ isError: true });
    expect(await invoke({ name: "demo", workspaceDir: "/" })).toMatchObject({ errorCode: "TOOL_INVALID_INPUT" });
    expect(JSON.stringify(events)).not.toContain("private");
  }));

test("project source settings use a fresh effective config for each scoped call", () =>
  withRuntime(async ({ core, consumer, home }) => {
    provision(core, consumer.name, "context.prompt.read", "config.plugins.windline-context.override");
    const { call } = consumer.scope("context@1");
    await writeFile(join(home, "AGENTS.md"), "Default project source");
    await writeFile(join(home, "ONE.md"), "First contextual source");
    await writeFile(join(home, "TWO.md"), "Second contextual source");

    const first = await consumer.config.createContext({ id: "context-project-one" });
    await first.patch("windline-context", { project: { instructionGlobs: ["ONE.md"], ruleDirs: [], skillDirs: [] } });
    const second = await consumer.config.createContext({ id: "context-project-two" });
    await second.patch("windline-context", { instructionGlobs: ["TWO.md"] });
    const override = await consumer.config.createContext({ id: "context-project-override" });
    await override.patch("windline-context", { projectInstructionGlobs: { project: ["TWO.md"] } });
    await expect(first.patch("windline-context", { persona: "not contextual" }))
      .rejects.toThrow("does not allow contextual overrides");

    const prompt = () => call("buildSystemPrompt", { ...request, workspaceDir: home }) as Promise<BuiltPrompt>;
    const [one, two] = await Promise.all([
      consumer.config.run([first], prompt),
      consumer.config.run([second], prompt),
    ]);
    expect(one.rendered).toContain("First contextual source");
    expect(one.rendered).not.toContain("Second contextual source");
    expect(two.rendered).toContain("Second contextual source");
    expect(two.rendered).not.toContain("First contextual source");
    expect((await consumer.config.run([first], prompt)).rendered).toBe(one.rendered);
    expect((await consumer.config.run([override], prompt)).rendered).toContain("Second contextual source");
    const unscoped = await prompt();
    expect(unscoped.rendered).toContain("Default project source");
    expect(unscoped.rendered).not.toContain("First contextual source");
    expect(unscoped.rendered).not.toContain("Second contextual source");
  }));
