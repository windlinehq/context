import { skillTool } from "./skill-tool.js";
import {
  TOOLS_EDITABLE_FIELDS, SETTINGS_EDITABLE_FIELDS, SETTINGS_EVENT_SCHEMAS, type SettingsScopeProvider,
  CONTEXT_EDITABLE_FIELDS, CONTEXT_SCOPE_REF, DEFAULT_TRANSFORM_RULE_PRIORITY,
  contextPermissions as permissions,
  type CallInfo, type ContextScopeProvider, type ContextTransformRulesChangedEvent,
  type EventEnd, type PluginContext, type PluginDefinition, type PluginLifecycleEvent,
} from "@windline/sdk";
import { computeBudget, estimateTokens, getCompactionPrompt } from "./budget.js";
import { instructions } from "./discovery.js";
import { guarded } from "./events.js";
import { buildPrompt } from "./prompt.js";
import { Registry, pluginPrincipal } from "./registry.js";
import * as schemas from "./schemas.js";
import { openSettings, type Config } from "./settings.js";
import { listSkills, readSkill } from "./skills.js";

interface State {
  context: PluginContext;
  settings: Awaited<ReturnType<typeof openSettings>>;
  readonly config: Config;
  registry: Registry;
  departed: Set<string>;
}

let active: State | undefined;

function authorize({ caller }: CallInfo, permission: string) {
  if (!active) throw new Error("windline-context is inactive.");
  if (!active.context.permissions.check({ permission, principal: caller }).allowed) {
    throw new Error(`Permission denied: ${permission}`);
  }
  return active;
}

function checkOwner(state: State, caller: string) {
  // A plugin can depart while pre-hooks are running.
  if (state !== active || state.departed.has(pluginPrincipal(caller))) {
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
        loadedFiles: prompt.loadedFiles,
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
    const entry = schemas.entryInput.parse(input);
    const dynamic = entry.render !== undefined;
    const data = {
      id: entry.id, priority: entry.priority, caller: pluginPrincipal(call.caller),
      dynamic, cacheHint: entry.cacheHint ?? (dynamic ? "dynamic" as const : "static" as const),
    };
    return guarded(state.context, "EntryAdd", data, () => {
      checkOwner(state, call.caller);
      const result = state.registry.addEntry(call.caller, entry);
      return [result, result];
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
    const rule = schemas.ruleInput.parse(input);
    const caller = pluginPrincipal(call.caller);
    return guarded(state.context, "TransformRuleAdd", {
      caller, id: rule.id, priority: rule.priority ?? DEFAULT_TRANSFORM_RULE_PRIORITY,
      targets: rule.targets ?? ["user", "toolResult"], onLimit: rule.onLimit ?? "skip",
      hasMaxInputBytes: rule.maxInputBytes !== undefined,
    }, async () => {
      checkOwner(state, call.caller);
      const previous = state.registry.version;
      const result = state.registry.addTransformRule(call.caller, rule);
      await notify(state, previous, { caller, reason: "added", ruleId: result.id });
      return [result, result];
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
  const { registry } = active;
  active.departed.add(`plugin:${plugin}`);
  const previous = registry.version;
  registry.cleanup(`plugin:${plugin}`);
  // During global shutdown Core revokes every handle before sending unload events.
  if (reason !== "Core stopped.") {
    await notify(active, previous, { caller: `plugin:${active.context.name}`, reason: "plugin_cleanup", affectedPlugin: plugin });
  }
}

function settings() {
  if (!active) throw new Error("windline-context is inactive.");
  return active.settings.scope;
}

const settingsScope: SettingsScopeProvider = {
  open: (call, input) => settings().open(call, input),
  refresh: (call, input) => settings().refresh(call, input),
  change: (call, input) => settings().change(call, input),
  save: (call, input) => settings().save(call, input),
  discard: (call, input) => settings().discard(call, input),
  action: (call, input) => settings().action(call, input),
  close: (call, input) => settings().close(call, input),
};

export default {
  scopes: { [CONTEXT_SCOPE_REF]: scope, "tools@1": skillTool(scope), "settings@1": settingsScope },
  editableFields: { ...TOOLS_EDITABLE_FIELDS, ...CONTEXT_EDITABLE_FIELDS, ...SETTINGS_EDITABLE_FIELDS },
  eventSchemas: { ...schemas.eventSchemas, ...SETTINGS_EVENT_SCHEMAS },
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
    const settings = await openSettings(context);
    const config = settings.current();
    const registry = new Registry(config.maxInputBytes ?? 65_536, message => context.log(message));
    active = { context, settings, get config() { return settings.current(); }, registry, departed: new Set() };
  },
  unload() {
    active?.settings.dispose();
    active?.registry.clear();
    active = undefined;
  },
} satisfies PluginDefinition;
