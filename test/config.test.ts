import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { validateJsonSchema } from "@windline/core";
import type { ConfigRecord } from "@windline/sdk";
import { validateConfig } from "../src/config.js";
import { provision, withRuntime } from "./runtime.js";
import manifest from "../windline.json";

const schema = manifest.config as Record<string, unknown>;
const properties = schema.properties as Record<string, Record<string, unknown>>;

test("manifest describes editable fields without injecting defaults", () => {
  for (const [key, property] of Object.entries(properties)) {
    const field = property["x-windline"] as Record<string, unknown> | undefined;
    expect(field?.editable, `${key} should be explicitly editable`).toBe(true);
    expect(typeof field?.live).toBe("boolean");
  }
  expect(properties.persona?.default).toBeUndefined();
  expect(properties.bytesPerToken?.default).toBe(4);
  expect((properties.maxInputBytes?.["x-windline"] as Record<string, unknown>).live).toBe(false);
  const contextual = Object.entries(properties)
    .filter(([, property]) => (property["x-windline"] as Record<string, unknown> | undefined)?.contextual === true)
    .map(([key]) => key).sort();
  expect(contextual).toEqual([
    "instructionGlobs", "project", "projectInstructionGlobs", "ruleDirs", "skillDirs",
  ]);

  for (const value of [
    { unexpected: true },
    { compactionThreshold: 2 },
    { maxInputBytes: -1 },
    { instructionGlobs: [true] },
    { global: { ruleDirs: ["  "] } },
    { projectInstructionGlobs: { project: "AGENTS.md" } },
    { projectInstructionGlobs: { " ": ["AGENTS.md"] } },
  ]) {
    expect(validateJsonSchema(schema, value).valid).toBe(false);
  }
  expect(validateJsonSchema(schema, {}).valid).toBe(true);
});

test("extension validation rejects invalid combinations and path values", () => {
  expect(() => validateConfig({
    persona: "long persona",
    personaMaxBytesPerFile: 2,
  } as ConfigRecord)).toThrow("Shorten the persona");
  expect(() => validateConfig({ project: { skillDirs: [" "] } } as ConfigRecord)).toThrow("Enter a valid path");
  expect(() => validateConfig({ global: { ruleDirs: ["rules", "rules"] } } as ConfigRecord)).toThrow("Remove duplicate paths");
  expect(() => validateConfig({ projectInstructionGlobs: { " ": ["AGENTS.md"] } } as ConfigRecord)).toThrow();
  expect(() => validateConfig({
    persona: "short",
    personaMaxBytesPerFile: 5,
    bytesPerToken: 2,
    reserveFraction: 0.1,
  } as ConfigRecord)).not.toThrow();
});

test("config commits apply live context behavior and leave restart-only limits pending", () =>
  withRuntime(async ({ core, home, consumer, writer, events }) => {
    const dataDir = join(home, "data", "windline-context");
    await writeFile(join(dataDir, "persona.md"), "File persona");
    await writeFile(join(home, "AGENTS.md"), "Default project instructions");
    await writeFile(join(home, "OTHER.md"), "Configured project instructions");

    const userId = provision(
      core,
      consumer.name,
      "context.prompt.read",
      "context.transforms.write",
      "config.plugins.windline-context.read",
      "config.plugins.windline-context.write",
    );
    provision(core, writer.name, "context.transforms.write");
    const { token } = core.tokens.mint({ userId });
    const { call } = consumer.scope("context@1");
    let description = await consumer.config.describe(token, "windline-context");
    expect(description.values).not.toHaveProperty("reserveFraction");
    description = await consumer.config.patch(token, "windline-context", description.revision, {
      bytesPerToken: 2,
      persona: "Configured persona",
      projectInstructionGlobs: { p: ["OTHER.md"] },
      maxInputBytes: 64,
    });

    expect(description.restartPending).toContain("maxInputBytes");
    expect(await call("estimateTokens", "abcdef")).toBe(3);
    const prompt = await call("buildSystemPrompt", {
      sessionId: "s", projectId: "p", workspaceDir: home, ownerUserId: userId,
    }) as { rendered: string };
    expect(prompt.rendered).toContain("Configured persona");
    expect(prompt.rendered).toContain("Configured project instructions");
    expect(prompt.rendered).not.toContain("File persona");
    expect(prompt.rendered).not.toContain("Default project instructions");

    await writer.scope("context@1").call("addTransformRule", {
      id: "restart-limit",
      pattern: "x",
      replace: "y",
      maxInputBytes: 100,
    });
    description = await consumer.config.patch(token, "windline-context", description.revision, { persona: null });
    const restored = await call("buildSystemPrompt", {
      sessionId: "s", projectId: "p", workspaceDir: home, ownerUserId: userId,
    }) as { rendered: string };
    expect(restored.rendered).toContain("File persona");
    expect(restored.rendered).not.toContain("Configured persona");
    expect(JSON.stringify(events)).not.toContain("Configured persona");

    await expect(consumer.config.patch(token, "windline-context", description.revision, {
      persona: "too long",
      personaMaxBytesPerFile: 2,
    })).rejects.toThrow("Shorten the persona");

    expect(JSON.stringify(description.values)).not.toContain("Configured persona");
    expect(await readFile(join(dataDir, "persona.md"), "utf8")).toBe("File persona");
    expect(existsSync(join(dataDir, "settings.json"))).toBe(false);
  }, { config: "[windline-context]\nbytesPerToken = 6\nmaxInputBytes = 512\n" }));
