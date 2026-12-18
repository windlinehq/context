import {
  CONTEXT_SCOPE_REF, type ContextEventMap, type PluginContext,
  type ContextBuildPromptEndResult, type ContextDecorateMessageEndResult, type ContextSkillReadEndResult,
  type ContextEntryAddEndResult, type ContextTransformRuleAddEndResult,
} from "@windline/sdk";

interface PublicResults {
  BuildPrompt: ContextBuildPromptEndResult;
  DecorateMessage: ContextDecorateMessageEndResult;
  SkillRead: ContextSkillReadEndResult;
  EntryAdd: ContextEntryAddEndResult;
  TransformRuleAdd: ContextTransformRuleAddEndResult;
}

// Core forwards both the run result and thrown error messages to every end hook.
// Keep the direct result and original failure outside that observable pipeline.
export async function guarded<K extends keyof PublicResults, T>(
  context: PluginContext,
  event: K,
  data: ContextEventMap[K],
  run: (approved: ContextEventMap[K]) => Promise<[T, PublicResults[K]]> | [T, PublicResults[K]],
  onCancel?: () => T,
): Promise<T> {
  let value!: T;
  let failure: { error: unknown } | undefined;
  try {
    // Optional fields supplied as undefined are absent in JSON.
    const payload = Object.fromEntries(Object.entries(data).filter(([, field]) => field !== undefined));
    const emitted = await context.emit(CONTEXT_SCOPE_REF, event, payload as ContextEventMap[K], async envelope => {
      try {
        const [direct, summary] = await run(envelope.data);
        value = direct;
        return structuredClone(summary);
      } catch (error) {
        failure = { error };
        throw new Error(`Context ${event} failed.`);
      }
    });
    if (emitted.cancelled) {
      if (onCancel) return onCancel();
      throw new Error(`Context ${event} cancelled.`);
    }
    return value;
  } catch (error) {
    if (failure) throw failure.error;
    throw error;
  }
}
