import { z } from "zod";
import { CONTEXT_EVENTS, type ContextEventMap, type ContextEntryInput } from "@windline/sdk";

const id = z.string().min(1);
const count = z.int().nonnegative();
const workspaceDir = z.string();
const ownerUserId = id.optional();
const activePaths = z.array(id).optional();
const promptFields = {
  sessionId: id, projectId: id, workspaceDir, ownerUserId: id, activePaths,
  systemPromptBudgetTokens: count.optional(), toolSchemaTokens: count.optional(),
  attachmentTokens: count.optional(), completionReserveTokens: count.optional(),
};
const messageFields = {
  channel: z.string().optional(), ownerUserId, timestamp: id,
  role: z.enum(["user", "assistant", "tool"]), untrusted: z.boolean().optional(),
};
const skillFields = { workspaceDir, ownerUserId, name: id, file: id.optional() };
const entryFields = { id, priority: z.number(), cacheHint: z.enum(["static", "dynamic"]) };
const ruleFields = {
  id, priority: z.number(), targets: z.array(z.enum(["user", "toolResult"])).nonempty(),
  onLimit: z.enum(["skip", "fail"]),
};

// Parse into fresh objects before any async hooks. Only known fields cross plugin boundaries.
export const pullRequest = z.object({
  ...promptFields,
  model: z.object({ id, contextWindow: z.int().positive().optional(), maxOutputTokens: count.optional() }).optional(),
});
export const metadata = z.object({ ...messageFields, caller: id, meta: z.record(z.string(), z.string()).optional() });
export const skillRequest = z.object(skillFields);
export const skillList = z.object({ workspaceDir, ownerUserId });
export const fileList = z.object({ workspaceDir, activePaths });
export const entryInput = z.object({
  ...entryFields, cacheHint: entryFields.cacheHint.optional(), title: z.string().optional(),
  content: z.string().optional(), render: z.custom<NonNullable<ContextEntryInput["render"]>>(
    value => typeof value === "function",
  ).optional(),
});
export const ruleInput = z.object({
  id, priority: ruleFields.priority.optional(), targets: ruleFields.targets.optional(),
  onLimit: ruleFields.onLimit.optional(), pattern: z.string(), replace: z.string(),
  maxInputBytes: z.int().positive().optional(),
});

const events = {
  BuildPrompt: z.strictObject({ ...promptFields, caller: id, modelId: id.optional() }),
  DecorateMessage: z.strictObject({ ...messageFields, caller: id, metaKeys: z.array(z.string()) }),
  SkillRead: z.strictObject({ ...skillFields, caller: id }),
  EntryAdd: z.strictObject({ ...entryFields, caller: id, dynamic: z.boolean() }),
  TransformRuleAdd: z.strictObject({ ...ruleFields, caller: id, hasMaxInputBytes: z.boolean() }),
  TransformRulesChanged: z.strictObject({
    caller: id, version: count, reason: z.enum(["added", "removed", "plugin_cleanup"]),
    ruleId: id.optional(), affectedPlugin: id.optional(), ruleCount: count,
  }),
} satisfies { [K in keyof ContextEventMap]: z.ZodType<ContextEventMap[K]> };

export const eventSchemas = Object.fromEntries(
  (Object.keys(events) as Array<keyof ContextEventMap>).map(key => [
    CONTEXT_EVENTS[key], structuredClone(z.toJSONSchema(events[key])),
  ]),
);
