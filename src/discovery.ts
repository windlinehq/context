import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve, sep } from "node:path";
import { DEFAULT_INSTRUCTION_GLOBS, type InstructionFileInfo, type ListInstructionFilesInput } from "@windline/sdk";
import {
  confinedPath,
  existingDirectory,
  isMissingPathError,
  parseMarkdownFrontmatter,
  readConfinedFile,
  scanGlob,
} from "./files.js";

export const DEFAULT_RULE_DIRS = [".windline/rules", ".claude/rules"];

export interface Sources {
  instructionGlobs?: string[];
  ruleDirs?: string[];
  skillDirs?: string[];
}

// Flat paths remain readable for installations with the original config.
export interface DiscoveryConfig extends Sources {
  persona?: string;
  global?: Sources;
  project?: Sources;
  projectInstructionGlobs?: Record<string, string[]>;
}

export function projectSources(config: DiscoveryConfig): Required<Sources> {
  return {
    instructionGlobs: config.project?.instructionGlobs ?? config.instructionGlobs ?? [...DEFAULT_INSTRUCTION_GLOBS],
    ruleDirs: config.project?.ruleDirs ?? config.ruleDirs ?? DEFAULT_RULE_DIRS,
    skillDirs: config.project?.skillDirs ?? ["skills", ...(config.skillDirs ?? [])],
  };
}

export function sourcePath(base: string, path: string) {
  return path === "~" || path.startsWith("~" + sep) || path.startsWith("~/")
    ? resolve(homedir(), path.slice(2)) : resolve(base, path);
}

async function instructionMatches(base: string, pattern: string, explicit: boolean) {
  // Scan only below the literal prefix. Never interpret glob characters
  // in the project or home directory itself.
  const pieces = pattern.split(sep === "/" ? "/" : /[\\/]/);
  const wildcard = pieces.findIndex(piece => /[*?{\[]/.test(piece));
  if (wildcard < 0) {
    const path = sourcePath(base, pattern);
    if (!explicit) return [path];
    try {
      return [await realpath(path)];
    } catch (error) {
      if (isMissingPathError(error)) return [];
      throw error;
    }
  }
  const glob = pieces.slice(wildcard).join("/");
  const prefix = pattern.slice(0, pattern.length - glob.length);
  const root = await existingDirectory(sourcePath(base, prefix));
  return root ? scanGlob(root, glob) : [];
}

export async function readPersona(dataDir: string) {
  const root = await existingDirectory(dataDir);
  if (!root) return;
  const path = await confinedPath(root, resolve(root, "persona.md"));
  if (!path) return;
  const raw = await readConfinedFile(root, path);
  if (raw) return { path, raw };
}

export async function instructions(
  dataDir: string,
  input: ListInstructionFilesInput & { projectId?: string },
  config: DiscoveryConfig,
): Promise<Array<InstructionFileInfo & { content: string; promptId?: string }>> {
  const found: Array<InstructionFileInfo & { content: string; promptId?: string }> = [];
  const seen = new Set<string>();
  function include(path: string, scope: InstructionFileInfo["scope"], raw: Buffer, promptId?: string) {
    const digest = createHash("sha256").update(raw).digest("hex");
    if (seen.has(digest)) return;
    seen.add(digest);
    found.push({ path, scope, ...(promptId && { promptId }), bytes: raw.length, content: raw.toString("utf8") });
  }
  if (config.persona === undefined) {
    const file = await readPersona(dataDir);
    if (file) include(file.path, "user", file.raw);
  } else if (config.persona) {
    include(resolve(dataDir, "settings.json"), "user", Buffer.from(config.persona));
  }

  async function load(base: string, sources: Sources, global: boolean, explicit: boolean) {
    const patterns = sources.instructionGlobs ?? [];
    const paths = new Set<string>();
    for (const pattern of patterns) {
      for (const path of await instructionMatches(base, pattern, explicit)) paths.add(path);
    }
    for (const path of [...paths].sort(compareText)) {
      const canonical = await confinedPath(explicit ? dirname(path) : base, path);
      if (!canonical) continue;
      const raw = await readConfinedFile(dirname(canonical), canonical);
      if (raw) include(canonical, global ? "user" : "project", raw, global ? canonical : undefined);
    }
    const rules = new Set<string>();
    for (const dir of sources.ruleDirs ?? []) {
      const path = sourcePath(base, dir);
      const directory = global || config.project?.ruleDirs || config.ruleDirs
        ? await existingDirectory(path) : await confinedPath(base, path, "directory");
      if (!directory) continue;
      for (const path of await scanGlob(directory, "**/*.md")) {
        const canonical = await confinedPath(directory, path);
        if (canonical) rules.add(canonical);
      }
    }
    for (const path of [...rules].sort(compareText)) {
      const raw = await readConfinedFile(dirname(path), path);
      if (!raw) continue;
      try {
        if (Object.hasOwn(parseMarkdownFrontmatter(raw.toString("utf8")).metadata, "paths")) continue;
      } catch {
        continue;
      }
      include(path, "rule", raw);
    }
  }
  if (config.global) await load(homedir(), config.global, true, true);
  const root = await existingDirectory(input.workspaceDir);
  if (root) {
    const sources = projectSources(config);
    const override = selectInstructionGlobs(input, config, root);
    if (override) sources.instructionGlobs = override;
    await load(root, sources, false, Boolean(override ?? config.project?.instructionGlobs ?? config.instructionGlobs));
  }
  return found;
}

function selectInstructionGlobs(
  input: ListInstructionFilesInput & { projectId?: string },
  config: DiscoveryConfig,
  workspaceRoot: string,
): string[] | undefined {
  const overrides = config.projectInstructionGlobs;
  if (input.projectId !== undefined && overrides && Object.hasOwn(overrides, input.projectId)) {
    return overrides[input.projectId]!;
  }

  const inputWorkspace = resolve(input.workspaceDir);
  const pathKeys = [inputWorkspace, workspaceRoot];
  for (const key of pathKeys) {
    if (overrides && Object.hasOwn(overrides, key)) return overrides[key]!;
  }
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
