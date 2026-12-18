import { describe, expect, test } from "bun:test";
import { computeBudget, estimateTokens, getCompactionPrompt } from "../src/budget.js";

describe("context token budgets", () => {
  test("estimates UTF-8 bytes using the configured ratio", () => {
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("😀")).toBe(1);
    expect(estimateTokens("😀", { bytesPerToken: 2 })).toBe(2);
    expect(estimateTokens("")).toBe(0);
  });

  test("uses explicit reserve and targets a fraction of post-reserve capacity", () => {
    expect(computeBudget({
      contextWindow: 10_000,
      systemPromptTokens: 1_000,
      historyTokens: 2_000,
      toolSchemaTokens: 500,
      attachmentTokens: 500,
      completionReserveTokens: 2_000,
    })).toEqual({
      shouldCompact: false,
      targetHistoryTokens: 3_600,
      reservedOutputTokens: 2_000,
    });
  });

  test("uses defaults for output reserve and compaction threshold", () => {
    const result = computeBudget({
      contextWindow: 8_000,
      maxOutputTokens: 3_000,
      systemPromptTokens: 1_000,
      historyTokens: 4_600,
      toolSchemaTokens: 400,
    });
    expect(result.reservedOutputTokens).toBe(2_000);
    expect(result.shouldCompact).toBe(true);
    expect(result.targetHistoryTokens).toBe(2_760);
  });

  test("honors configured heuristics and clamps remaining capacity at zero", () => {
    expect(computeBudget({
      contextWindow: 1_000,
      systemPromptTokens: 800,
      historyTokens: 400,
      completionReserveTokens: 500,
    }, {
      compactionThreshold: 0.5,
      targetHistoryFraction: 0.2,
    })).toEqual({ shouldCompact: true, targetHistoryTokens: 0, reservedOutputTokens: 500 });
  });

  test("validates configuration and budget inputs", () => {
    expect(() => estimateTokens("x", { bytesPerToken: 0 })).toThrow(RangeError);
    expect(() => estimateTokens("x", { preserveRecentFraction: 1.1 })).toThrow(RangeError);
    expect(() => computeBudget({
      contextWindow: 10,
      systemPromptTokens: -1,
      historyTokens: 0,
    })).toThrow(RangeError);
  });
});

describe("compaction guidance", () => {
  test("returns summary instructions and a capped recent-history target", () => {
    const result = getCompactionPrompt({
      sessionId: "session-1",
      workspaceDir: "/work",
      instructions: "Focus on decisions.",
    });
    expect(result.systemPrompt).toContain("Preserve decisions, constraints");
    expect(result.systemPrompt).toContain("Additional instructions:\nFocus on decisions.");
    expect(result.preserveRecentTokens).toBe(8_192);
  });

  test("uses the configured fallback context window and validates input", () => {
    expect(getCompactionPrompt({ sessionId: "s", workspaceDir: "" }, {
      defaultContextWindow: 20_000,
      targetHistoryFraction: 0.5,
      preserveRecentFraction: 0.2,
      maxPreserveRecentTokens: 3_000,
    }).preserveRecentTokens).toBe(2_000);
    expect(() => getCompactionPrompt({ sessionId: "", workspaceDir: "" })).toThrow(TypeError);
  });
});
