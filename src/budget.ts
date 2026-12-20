import type {
  CompactionPromptInput,
  CompactionPromptResult,
  ComputeBudgetInput,
  ComputeBudgetResult,
} from "@windline/sdk";

export interface BudgetConfig {
  personaMaxBytesPerFile?: number;
  bytesPerToken?: number;
  defaultMaxOutputTokens?: number;
  reserveFraction?: number;
  compactionThreshold?: number;
  targetHistoryFraction?: number;
  preserveRecentFraction?: number;
  maxPreserveRecentTokens?: number;
  defaultContextWindow?: number;
}

export const defaults = Object.freeze({
  bytesPerToken: 4,
  defaultMaxOutputTokens: 4_096,
  reserveFraction: 0.25,
  compactionThreshold: 0.8,
  targetHistoryFraction: 0.6,
  preserveRecentFraction: 0.25,
  maxPreserveRecentTokens: 8_192,
  // A fallback is needed because CompactionPromptInput has no model information.
  defaultContextWindow: 128_000,
});

const ratioFields = [
  "reserveFraction",
  "compactionThreshold",
  "targetHistoryFraction",
  "preserveRecentFraction",
] as const;

const integerFields = [
  "personaMaxBytesPerFile",
  "defaultMaxOutputTokens",
  "maxPreserveRecentTokens",
  "defaultContextWindow",
] as const;

function assertRecord(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object.`);
  }
}

export function validateBudgetConfig(config: BudgetConfig): void {
  assertRecord(config, "Budget config");
  for (const key of integerFields) {
    const value: unknown = config[key];
    if (value !== undefined && (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || (key === "defaultContextWindow" && value === 0))) {
      throw new RangeError(`${key} must be a ${key === "defaultContextWindow" ? "positive" : "non-negative"} safe integer.`);
    }
  }
  if (config.bytesPerToken !== undefined && (typeof config.bytesPerToken !== "number" || !Number.isFinite(config.bytesPerToken) || config.bytesPerToken <= 0)) {
    throw new RangeError("bytesPerToken must be a finite number greater than zero.");
  }
  for (const key of ratioFields) {
    const value: unknown = config[key];
    if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1)) {
      throw new RangeError(`${key} must be between zero and one.`);
    }
  }
}

function validateTokenCount(value: unknown, label: string, allowZero = true): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < (allowZero ? 0 : 1)) {
    throw new RangeError(`${label} must be a ${allowZero ? "non-negative" : "positive"} safe integer.`);
  }
}

function configured<T extends keyof typeof defaults>(config: BudgetConfig, key: T): (typeof defaults)[T] {
  return (config[key] ?? defaults[key]) as (typeof defaults)[T];
}

export function resolveReserve(
  contextWindow: number,
  maxOutputTokens: number | undefined,
  completionReserveTokens: number | undefined,
  config: BudgetConfig,
): number {
  if (completionReserveTokens !== undefined) return completionReserveTokens;
  const outputCap = maxOutputTokens ?? config.defaultMaxOutputTokens ?? defaults.defaultMaxOutputTokens;
  return Math.min(outputCap, Math.floor(contextWindow * (config.reserveFraction ?? defaults.reserveFraction)));
}

/** Fast UTF-8 byte-ratio token estimate. */
export function estimateTokens(text: string, config: BudgetConfig = {}): number {
  validateBudgetConfig(config);
  if (typeof text !== "string") throw new TypeError("Text to estimate must be a string.");
  const bytesPerToken = configured(config, "bytesPerToken");
  return Math.ceil(Buffer.byteLength(text, "utf8") / bytesPerToken);
}

/** Calculates the compaction threshold and the target history budget. */
export function computeBudget(input: ComputeBudgetInput, config: BudgetConfig = {}): ComputeBudgetResult {
  validateBudgetConfig(config);
  return computeBudgetValidated(input, config);
}

function computeBudgetValidated(input: ComputeBudgetInput, config: BudgetConfig): ComputeBudgetResult {
  assertRecord(input, "Budget input");
  validateTokenCount(input.contextWindow, "contextWindow", false);
  validateTokenCount(input.systemPromptTokens, "systemPromptTokens");
  validateTokenCount(input.historyTokens, "historyTokens");
  if (input.maxOutputTokens !== undefined) validateTokenCount(input.maxOutputTokens, "maxOutputTokens");
  if (input.toolSchemaTokens !== undefined) validateTokenCount(input.toolSchemaTokens, "toolSchemaTokens");
  if (input.attachmentTokens !== undefined) validateTokenCount(input.attachmentTokens, "attachmentTokens");
  if (input.completionReserveTokens !== undefined) validateTokenCount(input.completionReserveTokens, "completionReserveTokens");

  const toolSchemaTokens = input.toolSchemaTokens ?? 0;
  const attachmentTokens = input.attachmentTokens ?? 0;
  const reservedOutputTokens = resolveReserve(
    input.contextWindow,
    input.maxOutputTokens,
    input.completionReserveTokens,
    config,
  );
  const projectedTokens = input.systemPromptTokens + input.historyTokens + toolSchemaTokens + attachmentTokens + reservedOutputTokens;
  const remainingHistoryBudget = Math.max(
    0,
    input.contextWindow - input.systemPromptTokens - toolSchemaTokens - attachmentTokens - reservedOutputTokens,
  );

  return {
    shouldCompact: projectedTokens >= input.contextWindow * (config.compactionThreshold ?? defaults.compactionThreshold),
    targetHistoryTokens: Math.floor(remainingHistoryBudget * (config.targetHistoryFraction ?? defaults.targetHistoryFraction)),
    reservedOutputTokens,
  };
}

/** Returns the summarizer prompt and suggested verbatim tail size. */
export function getCompactionPrompt(
  input: CompactionPromptInput,
  config: BudgetConfig = {},
): CompactionPromptResult {
  validateBudgetConfig(config);
  assertRecord(input, "Compaction prompt input");
  if (typeof input.sessionId !== "string" || input.sessionId.trim() === "") {
    throw new TypeError("sessionId must be a non-empty string.");
  }
  if (typeof input.workspaceDir !== "string") throw new TypeError("workspaceDir must be a string.");
  if (input.instructions !== undefined && typeof input.instructions !== "string") {
    throw new TypeError("instructions must be a string when provided.");
  }

  const systemPrompt = [
    "Summarize the earlier conversation so a new model can continue it.",
    "Preserve decisions, constraints, unresolved questions, important facts, and tool outcomes.",
    "Do not invent details. Keep names, numbers, and commitments accurate.",
    ...(input.instructions?.trim() ? ["", input.instructions.trim()] : []),
  ].join("\n");

  const contextWindow = configured(config, "defaultContextWindow");
  // This SDK call carries neither model limits nor session token counts.
  const { targetHistoryTokens } = computeBudgetValidated({
    contextWindow, systemPromptTokens: 0, historyTokens: 0,
  }, config);
  const preserveRecentTokens = Math.min(
    configured(config, "maxPreserveRecentTokens"),
    Math.floor(targetHistoryTokens * (config.preserveRecentFraction ?? defaults.preserveRecentFraction)),
  );

  return { systemPrompt, preserveRecentTokens };
}
