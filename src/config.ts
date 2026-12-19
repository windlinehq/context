import type { ConfigRecord } from "@windline/sdk";
import { z } from "zod";
import { validateBudgetConfig, type BudgetConfig } from "./budget.js";
import type { DiscoveryConfig, Sources } from "./discovery.js";

export type Config = BudgetConfig & DiscoveryConfig & { maxInputBytes?: number };

const path = z.string().min(1).refine(value => /\S/.test(value) && !value.includes("\0"), "Enter a valid path.");
const paths = z.array(path).refine(values => new Set(values).size === values.length, "Remove duplicate paths.");
const sources = z.strictObject({
  instructionGlobs: paths,
  ruleDirs: paths,
  skillDirs: paths,
}).partial() satisfies z.ZodType<Partial<Sources>>;
const fraction = z.number().min(0).max(1);
const configShape = z.strictObject({
  persona: z.string(),
  global: sources,
  project: sources,
  instructionGlobs: paths,
  projectInstructionGlobs: z.record(
    z.string().min(1).refine(value => /\S/.test(value) && !value.includes("\0"), "Enter a project ID or workspace path."),
    paths,
  ),
  ruleDirs: paths,
  skillDirs: paths,
  maxInputBytes: z.int().positive(),
  personaMaxBytesPerFile: z.int().positive(),
  bytesPerToken: z.number().min(1),
  defaultMaxOutputTokens: z.int().positive(),
  defaultContextWindow: z.int().positive(),
  reserveFraction: fraction,
  compactionThreshold: fraction.positive("Use a threshold greater than zero."),
  targetHistoryFraction: fraction,
  preserveRecentFraction: fraction,
  maxPreserveRecentTokens: z.int().nonnegative(),
}).partial() satisfies z.ZodType<Config>;

/** Pure checks that complement the manifest schema and run before a commit or reload. */
export function validateConfig(values: ConfigRecord): void {
  const result = configShape.safeParse(values);
  if (!result.success) {
    const issue = result.error.issues[0];
    const field = issue?.path.map(String).join(".");
    throw new Error(field ? `${field}: ${issue.message}` : issue?.message ?? "Invalid Context configuration.");
  }

  const config = result.data;
  validateBudgetConfig(config);
  const { persona, personaMaxBytesPerFile } = config;
  if (persona !== undefined && personaMaxBytesPerFile !== undefined &&
      Buffer.byteLength(persona, "utf8") > personaMaxBytesPerFile) {
    throw new Error("Shorten the persona or increase the instruction file limit.");
  }
}
