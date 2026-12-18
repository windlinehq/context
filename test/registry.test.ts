import { describe, expect, test } from "bun:test";
import { Registry } from "../src/registry.js";

describe("Registry entries", () => {
  test("orders entries and applies lower-priority replacement rules", () => {
    const registry = new Registry(1024, () => {});
    registry.addEntry("alpha", { id: "late", priority: 10, content: "late" });
    registry.addEntry("alpha", { id: "dynamic", priority: 0, render: () => "dynamic" });
    registry.addEntry("alpha", { id: "first", priority: 1, content: "first" });

    expect(registry.addEntry("beta", { id: "late", priority: 20, content: "ignored" })).toEqual({
      id: "late",
      replaced: false,
    });
    expect(registry.addEntry("beta", { id: "late", priority: 2, content: "replacement" })).toEqual({
      id: "late",
      replaced: true,
    });
    expect(registry.entries().map(({ id }) => id)).toEqual(["first", "late", "dynamic"]);
    expect(registry.entries()[1]?.content).toBe("replacement");
    expect(registry.listEntries()).toEqual([
      { id: "first", priority: 1, cacheHint: "static", caller: "alpha", dynamic: false },
      { id: "late", priority: 2, cacheHint: "static", caller: "beta", dynamic: false },
      { id: "dynamic", priority: 0, cacheHint: "dynamic", caller: "alpha", dynamic: true },
    ]);
    expect(() => registry.addEntry("alpha", { id: "first", priority: 1, content: "collision" })).toThrow();
    expect(() => registry.removeEntry("alpha", "late")).toThrow("does not own");

    registry.removeEntry("beta", "late");
    expect(registry.listEntries().map(({ id }) => id)).toEqual(["first", "dynamic"]);
  });

  test("returns isolated entry snapshots and skips quarantined renderers", () => {
    const warnings: string[] = [];
    const registry = new Registry(1024, (message) => warnings.push(message));
    const input = { id: "dynamic", priority: 1, render: () => "rendered" };
    registry.addEntry("plugin-a", input);
    input.id = "mutated";

    const copy = registry.entries();
    copy[0]!.id = "also-mutated";
    expect(registry.entries()[0]?.id).toBe("dynamic");

    registry.quarantine("plugin-a");
    expect(registry.entries()).toEqual([]);
    expect(warnings).toHaveLength(1);
    registry.cleanup("plugin-a");
    expect(registry.listEntries()).toEqual([]);
    expect(registry.entries()).toEqual([]);
  });
});

describe("Registry decorators", () => {
  test("sorts decorators, filters channels, and gives every callback fresh metadata", async () => {
    const registry = new Registry(1024, () => {});
    const channels = ["slack"];
    registry.addDecorator("alpha", {
      id: "first",
      priority: 1,
      decorate: (metadata) => {
        metadata.meta!.tag = "changed";
        return `${metadata.meta!.tag}:${metadata.role}`;
      },
    });
    registry.addDecorator("beta", {
      id: "channel",
      priority: 2,
      channels,
      decorate: (metadata) => metadata.meta?.tag ?? null,
    });
    registry.addDecorator("alpha", {
      id: "last",
      priority: 3,
      decorate: async (metadata) => metadata.meta?.tag ?? null,
    });
    channels.push("email");

    const meta = {
      caller: "writer",
      timestamp: "2026-12-18T12:00:00.000Z",
      role: "user" as const,
      channel: "slack",
      meta: { tag: "original" },
    };
    expect(await registry.decorateMessage(meta)).toEqual(["changed:user", "original", "original"]);
    expect(meta.meta.tag).toBe("original");
    expect(registry.listDecorators().map(({ id }) => id)).toEqual(["first", "channel", "last"]);
    expect(registry.listDecorators()[1]?.channels).toEqual(["slack"]);
    expect(() => registry.addDecorator("plugin", {
      id: "first",
      priority: 1,
      decorate: () => null,
    })).toThrow();
    expect(() => registry.removeDecorator("beta", "first")).toThrow("does not own");
  });

  test("quarantines and cleans up decorators by owner", async () => {
    const warnings: string[] = [];
    const registry = new Registry(1024, (message) => warnings.push(message));
    registry.addDecorator("plugin-a", { id: "d", priority: 1, decorate: () => "annotation" });
    registry.quarantine("plugin-a");
    expect(await registry.decorateMessage({ caller: "x", timestamp: "now", role: "tool" })).toEqual([]);
    expect(warnings).toHaveLength(1);
    registry.cleanup("plugin-a");
    expect(registry.listDecorators()).toEqual([]);
  });
});

describe("Registry transform rules", () => {
  test("normalizes snapshots, enforces RE2 and input limits, and versions mutations", () => {
    const registry = new Registry(64, () => {});
    const targets: Array<"user" | "toolResult"> = ["user"];
    expect(registry.version).toBe(0);
    expect(registry.ruleCount).toBe(0);

    expect(registry.addTransformRule("alpha", {
      id: "redact",
      pattern: "secret",
      replace: "[hidden]",
      targets,
      maxInputBytes: 32,
      onLimit: "fail",
    })).toEqual({ id: "redact", version: 1 });
    targets.push("toolResult");
    const snapshot = registry.listTransformRules();
    expect(snapshot).toEqual({
      version: 1,
      rules: [{
        id: "redact",
        priority: 100,
        pattern: "secret",
        replace: "[hidden]",
        targets: ["user"],
        maxInputBytes: 32,
        onLimit: "fail",
      }],
    });
    snapshot.rules[0]!.targets!.push("toolResult");
    expect(registry.listTransformRules().rules[0]?.targets).toEqual(["user"]);

    expect(() => registry.addTransformRule("beta", {
      id: "lookahead",
      pattern: "(?=secret)",
      replace: "",
    })).toThrow();
    expect(() => registry.addTransformRule("beta", {
      id: "too-large",
      pattern: "x",
      replace: "",
      maxInputBytes: 65,
    })).toThrow("maxInputBytes");
    expect(() => registry.addTransformRule("beta", {
      id: "redact",
      pattern: "other",
      replace: "",
    })).toThrow();

    expect(() => registry.removeTransformRule("beta", "redact")).toThrow("does not own");
    expect(registry.removeTransformRule("alpha", "redact")).toEqual({ version: 2 });
    expect(registry.ruleCount).toBe(0);
    expect(registry.removeTransformRule("alpha", "missing")).toEqual({ version: 2 });
  });

  test("increments the transform version once per cleanup batch and clear", () => {
    const registry = new Registry(128, () => {});
    registry.addTransformRule("plugin-a", { id: "one", pattern: "a", replace: "b" });
    registry.addTransformRule("plugin-a", { id: "two", priority: 200, pattern: "c", replace: "d" });
    registry.addTransformRule("plugin-b", { id: "three", pattern: "e", replace: "f" });
    expect(registry.version).toBe(3);

    registry.quarantine("plugin-a");
    registry.cleanup("plugin-a");
    expect(registry.version).toBe(4);
    expect(registry.ruleCount).toBe(1);
    registry.clear();
    expect(registry.version).toBe(5);
    expect(registry.ruleCount).toBe(0);
    registry.clear();
    expect(registry.version).toBe(5);
  });
});

test("one rule per ID keeps Agent's compiled expressions unambiguous", () => {
  const registry = new Registry(1024, () => {});
  const input = { id: "filter", pattern: "a", replace: "b" };
  registry.addTransformRule("plugin:first", input);
  registry.addTransformRule("plugin:second", { ...input, priority: 101 });
  expect(registry.version).toBe(1);
  registry.addTransformRule("plugin:second", { ...input, priority: 99, pattern: "c" });
  expect(registry.version).toBe(2);
  expect(registry.listTransformRules().rules.map(rule => rule.pattern)).toEqual(["c"]);
  expect(() => registry.removeTransformRule("plugin:first", input.id)).toThrow("does not own");
});

test("lifecycle events cover scoped plugin principals without matching similar plugin names", async () => {
  const registry = new Registry(1024, () => {});
  const caller = "plugin:writer:channel";
  registry.addEntry(caller, { id: "block", priority: 1, render: () => "text" });
  registry.addDecorator(caller, { id: "badge", priority: 1, decorate: () => "badge" });
  registry.addTransformRule(caller, { id: "filter", pattern: "x", replace: "y" });
  registry.addEntry("plugin:writer-extra", { id: "other", priority: 2, render: () => "other" });
  registry.quarantine("plugin:writer");
  expect(registry.entries().map(entry => entry.id)).toEqual(["other"]);
  expect(await registry.decorateMessage({ caller: "test", role: "user", timestamp: "now" })).toEqual([]);
  registry.cleanup("plugin:writer");
  expect(registry.listEntries().map(entry => entry.id)).toEqual(["other"]);
  expect(registry.listDecorators()).toEqual([]);
  expect(registry.listTransformRules()).toEqual({ rules: [], version: 2 });
});
