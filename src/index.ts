import { skillTool } from "./skill-tool.js";
import {
  TOOLS_EDITABLE_FIELDS,
  CONTEXT_EDITABLE_FIELDS, CONTEXT_SCOPE_REF, DEFAULT_TRANSFORM_RULE_PRIORITY,
  contextPermissions as permissions,
  type CallInfo, type ContextScopeProvider, type ContextTransformRulesChangedEvent,
  type EventEnd, type PluginContext, type PluginDefinition, type PluginLifecycleEvent,
} from "@windline/sdk";
import { run } from "./cli.js";
import { computeBudget, estimateTokens, getCompactionPrompt } from "./budget.js";
import { instructions } from "./discovery.js";
import { guarded } from "./events.js";
import { buildPrompt } from "./prompt.js";
import { Registry, pluginPrincipal } from "./registry.js";
import * as schemas from "./schemas.js";
import { validateConfig, type Config } from "./config.js";
import { listSkills, readSkill } from "./skills.js";

interface State {
  context: PluginContext;
  readonly config: Config;
  registry: Registry;
  ownerGenerations: Map<string, number>;
}

let active: State | undefined;

function authorize({ caller }: CallInfo, permission: string) {
  if (!active) throw new Error("windline-context is inactive.");
  if (!active.context.permissions.check({ permission, principal: caller }).allowed) {
    throw new Error(`Permission denied: ${permission}`);
  }
  return active;
}

function checkOwner(state: State, caller: string, generation: number) {
  // A plugin can depart and reload while pre-hooks are running.
  const principal = pluginPrincipal(caller);
  if (state !== active || (state.ownerGenerations.get(principal) ?? 0) !== generation) {
    throw new Error("Registration owner is inactive.");
  }
}

async function notify(
  { context, registry }: State, previous: number,
  change: Omit<ContextTransformRulesChangedEvent, "version" | "ruleCount">,
) {
  if (registry.version === previous) return;
  const data: ContextTransformRulesChangedEvent = {
    ...change, version: registry.version, ruleCount: registry.ruleCount,
  };
  // This is an invalidation after a committed change. Hook cancellation
  // cannot roll it back. End hooks still receive the new version.
  await context.emit(CONTEXT_SCOPE_REF, "TransformRulesChanged", data);
}

const scope: ContextScopeProvider = {
  buildSystemPrompt(call, input) {
    const { context, config, registry } = authorize(call, permissions.promptRead);
    const req = schemas.pullRequest.parse(input);
    const { model, ...fields } = req;
    const data = { ...fields, caller: pluginPrincipal(call.caller), ...(model && { modelId: model.id }) };
    return guarded(context, "BuildPrompt", data, async approved => {
      const [files, skills] = await Promise.all([
        instructions(context.dataDir, req, config),
        listSkills(context.dataDir, req, config),
      ]);
      const prompt = await buildPrompt(
        { ...req, completionReserveTokens: approved.completionReserveTokens },
        files, skills, registry.entries(), config,
      );
      return [prompt, {
        sectionCount: prompt.sections.length, sectionIds: prompt.sections.map(section => section.id),
        estimatedTokens: prompt.estimatedTokens, loadedFileCount: prompt.loadedFiles.length,
        loadedFiles: [...prompt.loadedFiles],
      }];
    });
  },
  decorateMessage(call, input) {
    const { context, registry } = authorize(call, permissions.promptRead);
    const message = schemas.metadata.parse(input);
    const { meta, ...fields } = message;
    const data = { ...fields, caller: pluginPrincipal(call.caller), metaKeys: Object.keys(meta ?? {}).sort() };
    return guarded(context, "DecorateMessage", data, async () => {
      const decorations = await registry.decorateMessage(message);
      return [decorations, { decorationCount: decorations.length }];
    }, () => []);
  },
  listTransformRules(call) {
    return authorize(call, permissions.promptRead).registry.listTransformRules();
  },
  getCompactionPrompt(call, input) {
    return getCompactionPrompt(input, authorize(call, permissions.promptRead).config);
  },
  estimateTokens(call, text) {
    return estimateTokens(text, authorize(call, permissions.promptRead).config);
  },
  computeBudget(call, input) {
    return computeBudget(input, authorize(call, permissions.promptRead).config);
  },
  listSkills(call, input) {
    const { context, config } = authorize(call, permissions.skillsRead);
    return listSkills(context.dataDir, schemas.skillList.parse(input), config);
  },
  readSkill(call, input) {
    const { context, config } = authorize(call, permissions.skillsRead);
    const req = schemas.skillRequest.parse(input);
    return guarded(context, "SkillRead", { ...req, caller: pluginPrincipal(call.caller) }, async () => {
      const { value, source, bytes } = await readSkill(context.dataDir, req, config);
      return [value, { name: req.name, source, bytes, ...(req.file && { file: req.file }) }];
    });
  },
  async listInstructionFiles(call, input) {
    const { context, config } = authorize(call, permissions.promptRead);
    const files = await instructions(context.dataDir, schemas.fileList.parse(input), config);
    return files.map(({ path, scope, bytes }) => ({ path, scope, bytes }));
  },
  addEntry(call, input) {
    const state = authorize(call, permissions.entriesWrite);
    const principal = pluginPrincipal(call.caller);
    const generation = state.ownerGenerations.get(principal) ?? 0;
    const entry = schemas.entryInput.parse(input);
    const dynamic = entry.render !== undefined;
    const data = {
      id: entry.id, priority: entry.priority, caller: pluginPrincipal(call.caller),
      dynamic, cacheHint: entry.cacheHint ?? (dynamic ? "dynamic" as const : "static" as const),
    };
    return guarded(state.context, "EntryAdd", data, () => {
      checkOwner(state, call.caller, generation);
      const result = state.registry.addEntry(call.caller, entry);
      return [result, { ...result }];
    });
  },
  removeEntry(call, id) {
    authorize(call, permissions.entriesWrite).registry.removeEntry(call.caller, id);
  },
  listEntries(call) {
    return authorize(call, permissions.promptRead).registry.listEntries();
  },
  addDecorator(call, input) {
    return authorize(call, permissions.decoratorsWrite).registry.addDecorator(call.caller, input);
  },
  removeDecorator(call, id) {
    authorize(call, permissions.decoratorsWrite).registry.removeDecorator(call.caller, id);
  },
  listDecorators(call) {
    return authorize(call, permissions.promptRead).registry.listDecorators();
  },
  addTransformRule(call, input) {
    const state = authorize(call, permissions.transformsWrite);
    const generation = state.ownerGenerations.get(pluginPrincipal(call.caller)) ?? 0;
    const rule = schemas.ruleInput.parse(input);
    const caller = pluginPrincipal(call.caller);
    return guarded(state.context, "TransformRuleAdd", {
      caller, id: rule.id, priority: rule.priority ?? DEFAULT_TRANSFORM_RULE_PRIORITY,
      targets: rule.targets ?? ["user", "toolResult"], onLimit: rule.onLimit ?? "skip",
      hasMaxInputBytes: rule.maxInputBytes !== undefined,
    }, async () => {
      checkOwner(state, call.caller, generation);
      const previous = state.registry.version;
      const result = state.registry.addTransformRule(call.caller, rule);
      await notify(state, previous, { caller, reason: "added", ruleId: result.id });
      return [result, { ...result }];
    });
  },
  async removeTransformRule(call, id) {
    const state = authorize(call, permissions.transformsWrite);
    const previous = state.registry.version;
    const result = state.registry.removeTransformRule(call.caller, id);
    await notify(state, previous, { caller: pluginPrincipal(call.caller), reason: "removed", ruleId: id });
    return result;
  },
};

async function departed(end: EventEnd) {
  if (!active) return;
  const { plugin, reason } = end.envelope.data as PluginLifecycleEvent;
  const principal = `plugin:${plugin}`;
  const state = active;
  const { registry } = state;
  state.ownerGenerations.set(principal, (state.ownerGenerations.get(principal) ?? 0) + 1);
  const previous = registry.version;
  registry.cleanup(`plugin:${plugin}`);
  // During global shutdown Core revokes every handle before sending unload events.
  if (reason !== "Core stopped.") {
    await notify(state, previous, { caller: `plugin:${state.context.name}`, reason: "plugin_cleanup", affectedPlugin: plugin });
  }
}

export default {
  run,
  config: { validate: validateConfig },
  scopes: { [CONTEXT_SCOPE_REF]: scope, "tools@1": skillTool(scope) },
  editableFields: { ...TOOLS_EDITABLE_FIELDS, ...CONTEXT_EDITABLE_FIELDS },
  eventSchemas: schemas.eventSchemas,
  hooks: {
    "core:PluginKIA": { end: departed },
    "core:PluginUnloaded": { end: departed },
    "core:PluginMIA": {
      end(end) {
        active?.registry.quarantine(`plugin:${(end.envelope.data as PluginLifecycleEvent).plugin}`);
      },
    },
  },
  async init(context) {
    const snapshot = context.config.get();
    validateConfig(snapshot);
    const config = snapshot as unknown as Config;
    const registry = new Registry(config.maxInputBytes ?? 65_536, message => context.log(message));
    active = {
      context,
      get config() { return context.config.get() as unknown as Config; },
      registry,
      ownerGenerations: new Map(),
    };
  },
  unload() {
    active?.registry.clear();
    active = undefined;
  },
} satisfies PluginDefinition;
