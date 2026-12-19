import { constants } from "node:fs";
import { open, rename, unlink, writeFile } from "node:fs/promises";
import { join, win32 } from "node:path";
import { z } from "zod";
import {
  createSettingsProvider, DEFAULT_INSTRUCTION_GLOBS, type PluginContext, type SettingInput, type SettingsItem, type SettingsPatch,
} from "@windline/sdk";
import { defaults, type BudgetConfig } from "./budget.js";
import { DEFAULT_RULE_DIRS, readPersona, type DiscoveryConfig } from "./discovery.js";

export type Config = BudgetConfig & DiscoveryConfig & { maxInputBytes?: number };

const paths = z.array(z.string().refine(path =>
  path.trim() !== "" && !path.includes("\0") && !win32.parse(path).root && !path.split(/[\\/]/).includes(".."),
"Use a workspace-relative path without parent directory segments."))
  .refine(values => new Set(values).size === values.length, "Remove duplicate paths.");
const fraction = z.number().min(0).max(1);
const overrides = z.strictObject({
  persona: z.string(),
  instructionGlobs: paths,
  projectInstructionGlobs: z.array(z.strictObject({
    project: z.string().refine(value => value.trim().length > 0, "Enter a project ID or workspace path."),
    patterns: paths,
  })).refine(rows => new Set(rows.map(row => row.project)).size === rows.length, "Use one entry per project."),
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
}).partial();
type Overrides = z.infer<typeof overrides>;

function effective(startup: Config, values: Overrides): Config {
  const { projectInstructionGlobs, ...rest } = values;
  if (!projectInstructionGlobs) return { ...startup, ...rest };
  return {
    ...startup, ...rest,
    projectInstructionGlobs: Object.fromEntries(projectInstructionGlobs.map(row => [row.project, row.patterns])),
  };
}

async function items(dataDir: string, startup: Config, values: Overrides): Promise<SettingsItem[]> {
  const base = {
    ...defaults, maxInputBytes: 65_536, instructionGlobs: [...DEFAULT_INSTRUCTION_GLOBS],
    ruleDirs: DEFAULT_RULE_DIRS, skillDirs: [], ...startup,
    persona: (await readPersona(dataDir))?.raw.toString("utf8") ?? "",
    projectInstructionGlobs: Object.entries(startup.projectInstructionGlobs ?? {}).map(([project, patterns]) => ({ project, patterns })),
  };
  function input(id: keyof Overrides, label: string, description: string) {
    return {
      kind: "input" as const, mode: "configured" as const, id, label, description,
      ...(base[id] === undefined ? {} : { default: base[id] }),
      ...(values[id] === undefined ? {} : { value: values[id] }),
    };
  }
  const ratio = (id: keyof BudgetConfig, label: string, description: string): SettingInput =>
    ({ ...input(id, label, description), type: "number", min: 0, max: 1 });
  const tokens = (id: keyof BudgetConfig, label: string, description: string): SettingInput =>
    ({ ...input(id, label, description), type: "number", unit: "tokens", min: id === "maxPreserveRecentTokens" ? 0 : 1, step: 1 });
  const pathList = { type: "list", items: { type: "text" } } as const;
  return [
    { kind: "group", id: "instructions", label: "Instructions and skills", items: [
      { ...input("persona", "Persona", "Shared Markdown instructions for all projects. Save an empty value to disable the persona or clear the override to use persona.md."), type: "multiline" },
      { ...input("instructionGlobs", "Instruction patterns", "Match files relative to the workspace. Use ** for nested directories."), ...pathList },
      { ...input("projectInstructionGlobs", "Project overrides", "Replace the global patterns. A project ID takes precedence over a workspace path."), type: "list", items: {
        type: "object", fields: [
          { id: "project", label: "Project ID or absolute workspace path", type: "text", required: true },
          { id: "patterns", label: "Instruction patterns", ...pathList, required: true },
        ],
      } },
      { ...input("ruleDirs", "Rule directories", "Load unconditional Markdown rules from these workspace directories."), ...pathList },
      { ...input("skillDirs", "Additional skill directories", "Search these workspace directories alongside the standard skills folders."), ...pathList },
    ] },
    { kind: "group", id: "budget", label: "Prompt budget", items: [
      { ...input("personaMaxBytesPerFile", "Instruction file limit", "Reject oversized persona, instruction and rule files. Leave unset for no limit."), type: "number", min: 1, step: 1, unit: "bytes" },
      { ...input("bytesPerToken", "Bytes per token", "Used to estimate tokens from UTF-8 text."), type: "number", min: 1 },
      tokens("defaultMaxOutputTokens", "Default output limit", "Used when the model has no output limit."),
      ratio("reserveFraction", "Output reserve fraction", "Maximum share of the context window reserved for replies unless explicitly specified."),
      { ...input("maxInputBytes", "Transform input limit", "Default and maximum input size for registered transform rules."), type: "number", min: 1, step: 1, unit: "bytes", requiresRestart: true },
    ] },
    { kind: "group", id: "compaction", label: "Compaction", items: [
      ratio("compactionThreshold", "Context window threshold", "Compact when projected usage reaches this fraction of the window. Providers that manage their own compaction decide when to run it."),
      ratio("targetHistoryFraction", "History target", "Fraction of the available space to use for history after compaction."),
      ratio("preserveRecentFraction", "Recent history to preserve", "Fraction of the history target to keep verbatim."),
      tokens("maxPreserveRecentTokens", "Recent history limit", "Maximum suggested size of the verbatim history."),
      tokens("defaultContextWindow", "Reference context window", "Used to estimate how much recent history to preserve when the model window is unknown."),
    ] },
  ];
}

async function readOverrides(file: string): Promise<Overrides> {
  try {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      return overrides.parse(JSON.parse(await handle.readFile("utf8")));
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error("Cannot load saved Context settings.");
  }
}

export async function openSettings(context: PluginContext) {
  const file = join(context.dataDir, "settings.json");
  const startup = context.config as Config;
  let values = await readOverrides(file);
  let current = effective(startup, values);
  const merged = (patch: SettingsPatch) =>
    Object.fromEntries(Object.entries({ ...values, ...patch }).filter(([, value]) => value !== undefined));

  const provider = createSettingsProvider(context, {
    title: "Windline Context",
    items: () => items(context.dataDir, startup, values),
    validate(patch) {
      const result = overrides.safeParse(merged(patch));
      if (!result.success) return result.error.issues.map(issue => ({ inputId: String(issue.path[0]), message: issue.message }));
      const { persona, personaMaxBytesPerFile } = effective(startup, result.data);
      if (("persona" in patch || "personaMaxBytesPerFile" in patch) && persona && personaMaxBytesPerFile !== undefined &&
          Buffer.byteLength(persona) > personaMaxBytesPerFile) {
        return [{ inputId: "persona", message: "Shorten the persona or increase the instruction file limit." }];
      }
      return [];
    },
    async commit(patch) {
      const next = overrides.parse(merged(patch));
      const temp = file + "." + crypto.randomUUID();
      try {
        await writeFile(temp, JSON.stringify(next), { flag: "wx", mode: 0o600 });
        await rename(temp, file);
      } finally {
        await unlink(temp).catch(() => {});
      }
      values = next;
      current = effective(startup, values);
    },
  });
  return { ...provider, current: () => current };
}
