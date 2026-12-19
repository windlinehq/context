import { expect } from "bun:test";
import { copyFile, cp, mkdir, mkdtempDisposable, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startCore } from "@windline/core";
import { CONTEXT_EVENTS, type EventEnd, type EventEnvelope, type PluginContext, type PluginDefinition } from "@windline/sdk";

const root = resolve(import.meta.dir, "..");

async function install(home: string, name: string, repo: string) {
  const dir = join(home, "plugins", name);
  await mkdir(dir, { recursive: true });
  await copyFile(join(repo, "windline.json"), join(dir, "windline.json"));
  await cp(join(repo, "src"), join(dir, "src"), { recursive: true });
  await symlink(join(repo, "node_modules"), join(dir, "node_modules"), "dir");
}

// Bind the test implementation before Core imports the same entry module.
// All calls and events still pass through Core's scope and hook machinery.
async function fixture(home: string, name: string, definition: PluginDefinition, require: string[] = []) {
  const dir = join(home, "plugins", name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "windline.json"), JSON.stringify({
    name, entry: "index.js", require, hooks: Object.keys(definition.hooks ?? {}),
    provides: Object.keys(definition.scopes ?? {}),
  }));
  const path = join(dir, "index.js");
  await writeFile(path, "export default {};");
  Object.assign((await import(path)).default, definition);
}

export async function withRuntime(
  run: (runtime: {
    core: Awaited<ReturnType<typeof startCore>>;
    home: string;
    consumer: PluginContext;
    writer: PluginContext;
    events: EventEnd[];
    policy: { edit?: (envelope: EventEnvelope) => void; cancel?: string };
  }) => Promise<void>,
  options: { inference?: PluginDefinition; config?: string | ((home: string) => string) } = {},
) {
  await using temp = await mkdtempDisposable(join(tmpdir(), "windline-context-"));
  const home = temp.path;
  await install(home, "windline-context", root);
  if (options.config) await writeFile(join(home, "config.toml"), typeof options.config === "function" ? options.config(home) : options.config);
  const dependencies = ["context@1", "settings@1", "tools@1"];
  if (options.inference) {
    await install(home, "windline-agent", resolve(root, "../agent"));
    await fixture(home, "test-inference", options.inference);
    dependencies.push("agent@1");
  }
  const events: EventEnd[] = [];
  const policy: { edit?: (envelope: EventEnvelope) => void; cancel?: string } = {};
  let consumer!: PluginContext;
  let writer!: PluginContext;
  await fixture(home, "test-reader", {
    init(context) { consumer = context; },
    hooks: Object.fromEntries(Object.values(CONTEXT_EVENTS).map(key => [key, {
      edit(envelope: EventEnvelope) { return policy.edit?.(envelope); },
      check(envelope: EventEnvelope) { if (policy.cancel === envelope.event) return { cancel: true as const }; },
      end(end: EventEnd) { events.push(structuredClone(end)); },
    }])),
  }, dependencies);
  await fixture(home, "test-writer", { init(context) { writer = context; } }, ["context@1"]);
  const core = await startCore({ home, log() {} });
  try {
    expect(core.rejected).toEqual([]);
    expect(core.providers("context@1")).toEqual(["windline-context"]);
    await run({ core, home, consumer, writer, events, policy });
  } finally {
    await core.stop();
    expect(core.unloadErrors).toEqual([]);
  }
}

export function provision(core: Awaited<ReturnType<typeof startCore>>, name: string, ...permissions: string[]) {
  const user = core.permissions.createUser(name);
  core.permissions.attachPrincipal(`plugin:${name}`, user.id);
  for (const permission of permissions) core.permissions.grantUserPermission(user.id, permission);
  return user.id;
}
