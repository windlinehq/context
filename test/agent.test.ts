import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  InferenceRunRequest, InferenceScopeProvider, Message, Project, Session, TurnStreamDelta,
} from "@windline/sdk";
import { provision, withRuntime } from "./runtime.js";

const installed = existsSync(join(import.meta.dir, "../../agent/src/index.ts"));

test.skipIf(!installed)("Agent assembles a turn from Context while preserving the original user message", async () => {
  const calls: InferenceRunRequest[] = [];
  const inference: InferenceScopeProvider = {
    getCapabilities() {
      return {
        provider: "test-inference", label: "Test inference", supportsStreaming: false,
        supportsTools: false, supportsStructuredOutput: false, supportsImages: false,
        canDisableNativeTools: true, nativeToolsDisabled: true, unmediatedNativeTools: [],
        triggersOwnCompaction: false, exposesCompactionBoundary: false,
      };
    },
    listModels() { return []; },
    run(_call, req) {
      calls.push(req);
      return { reason: "stop", text: "done" };
    },
  };
  await withRuntime(async ({ home, core, writer, consumer }) => {
    const userId = provision(core, consumer.name, "agent.*", "inference.run");
    provision(core, "windline-agent", "context.prompt.read", "agent.*", "inference.run");
    provision(core, writer.name, "context.decorators.write", "context.transforms.write");
    const { token } = core.tokens.mint({ userId });
    const { delegation } = core.tokens.signDelegation({ token, plugin: "windline-agent" });
    await writeFile(join(home, "AGENTS.md"), "Always run tests.");
    const register = writer.scope("context@1").call;
    await register("addDecorator", { id: "header", priority: 1, decorate: () => "Header" });
    await register("addTransformRule", { id: "redact", pattern: "confidential", replace: "filtered" });
    const { call } = consumer.scope("agent@1");
    const project = await call("createProject", { name: "Project", workspaceDir: home, delegation }) as Project;
    const session = await call("createSession", {
      projectId: project.id, model: { provider: "test-inference", model: "test-model" }, delegation,
    }) as Session;
    const done = Promise.withResolvers<void>();
    const deltas: TurnStreamDelta[] = [];
    await call("sendMessage", {
      sessionId: session.id, parts: [{ type: "text", text: "confidential" }], delegation,
    }, {
      onDelta(delta: TurnStreamDelta) {
        deltas.push(delta);
        if (delta.type === "finish") done.resolve();
      },
    });
    await done.promise;
    expect(calls, JSON.stringify(deltas)).toHaveLength(1);
    expect(calls[0].systemPrompt).toContain("Always run tests.");
    expect(calls[0].handoff?.entries[0].parts).toEqual([
      { type: "text", text: "Header" }, { type: "text", text: "filtered" },
    ]);
    const search = (text: string) => call("searchMessages", { sessionId: session.id, text, delegation });
    expect(await search("filtered")).toHaveLength(1);
    expect(await search("confidential")).toEqual([]);
    await register("addTransformRule", { id: "redact", priority: 1, pattern: "confidential", replace: "updated" });
    expect(await search("updated")).toHaveLength(1);
    expect(await search("filtered")).toEqual([]);
    await core.unload(writer.name);
    expect(await search("updated")).toEqual([]);
    expect(await search("confidential")).toHaveLength(1);
    const messages = await call("getSessionMessages", session.id, { delegation }) as Message[];
    expect(messages[0].parts).toEqual([{ type: "text", text: "confidential" }]);
  }, { inference: { init() {}, scopes: { "inference@1": inference } } });
});
