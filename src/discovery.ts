import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve, sep } from "node:path";
import { DEFAULT_INSTRUCTION_GLOBS, type InstructionFileInfo, type ListInstructionFilesInput } from "@windline/sdk";
import {
  StatCache,
  confinedFileStat,
  confinedPath,
  existingDirectory,
  isMissingPathError,
  parseMarkdownFrontmatter,
  scanGlob,
  type ConfinedFileInfo,
} from "./files.js";

interface CachedInstructionFile {
  bytes: number;
  content: string;
  digest: string;
  ruleFrontmatter?: "ok" | "skip";
}

const instructionFileCache = new StatCache<CachedInstructionFile>(512);

async function readCachedInstructionFile(info: ConfinedFileInfo): Promise<CachedInstructionFile | null> {
  const cached = instructionFileCache.get(info.canonical, info.stat);
  if (cached) return cached;
  let raw: Buffer;
  try {
    raw = await readFile(info.canonical);
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
  const entry: CachedInstructionFile = {
    bytes: raw.length,
    content: raw.toString("utf8"),
    digest: createHash("sha256").update(raw).digest("hex"),
  };
  instructionFileCache.set(info.canonical, info.stat, entry);
  return entry;
}

function ruleAllowed(entry: CachedInstructionFile): boolean {
  if (entry.ruleFrontmatter !== undefined) return entry.ruleFrontmatter === "ok";
  try {
    entry.ruleFrontmatter = Object.hasOwn(parseMarkdownFrontmatter(entry.content).metadata, "paths") ? "skip" : "ok";
  } catch {
    entry.ruleFrontmatter = "skip";
  }
  return entry.ruleFrontmatter === "ok";
}

export const DEFAULT_RULE_DIRS = [".windline/rules", ".claude/rules"];

export interface Sources {
  instructionGlobs?: string[];
  ruleDirs?: string[];
  skillDirs?: string[];
}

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
  try {
    const raw = await readFile(path);
    return { path, raw };
  } catch (error) {
    if (isMissingPathError(error)) return;
    throw error;
  }
}

interface LoadedFileItem {
  path: string;
  scope: InstructionFileInfo["scope"];
  promptId?: string;
  file: CachedInstructionFile;
}

export async function instructions(
  dataDir: string,
  input: ListInstructionFilesInput & { projectId?: string },
  config: DiscoveryConfig,
): Promise<Array<InstructionFileInfo & { content: string; promptId?: string }>> {
  const found: Array<InstructionFileInfo & { content: string; promptId?: string }> = [];
  const seen = new Set<string>();

  function includeItem(item: LoadedFileItem) {
    if (seen.has(item.file.digest)) return;
    seen.add(item.file.digest);
    found.push({
      path: item.path,
      scope: item.scope,
      ...(item.promptId && { promptId: item.promptId }),
      bytes: item.file.bytes,
      content: item.file.content,
    });
  }

  async function loadPersonaItem(): Promise<LoadedFileItem | null> {
    if (config.persona === undefined) {
      const root = await existingDirectory(dataDir);
      if (!root) return null;
      const info = await confinedFileStat(root, resolve(root, "persona.md"));
      if (!info) return null;
      const file = await readCachedInstructionFile(info);
      return file ? { path: info.canonical, scope: "user", file } : null;
    }
    if (config.persona) {
      const raw = Buffer.from(config.persona);
      return {
        path: resolve(dataDir, "../../config.toml"),
        scope: "user",
        file: {
          bytes: raw.length,
          content: raw.toString("utf8"),
          digest: createHash("sha256").update(raw).digest("hex"),
        },
      };
    }
    return null;
  }

  async function loadGroup(base: string, sources: Sources, global: boolean, explicit: boolean): Promise<LoadedFileItem[]> {
    const patterns = sources.instructionGlobs ?? [];
    const ruleDirs = sources.ruleDirs ?? [];

    const [matchLists, ruleDirResults] = await Promise.all([
      Promise.all(patterns.map((pattern) => instructionMatches(base, pattern, explicit))),
      Promise.all(ruleDirs.map(async (dir) => {
        const path = sourcePath(base, dir);
        const directory = global || config.project?.ruleDirs || config.ruleDirs
          ? await existingDirectory(path) : await confinedPath(base, path, "directory");
        if (!directory) return [] as ConfinedFileInfo[];
        const scanned = await scanGlob(directory, "**/*.md");
        const infos = await Promise.all(scanned.map((p) => confinedFileStat(directory, p)));
        return infos.filter((info): info is ConfinedFileInfo => info !== null);
      })),
    ]);

    const uniquePaths = new Set<string>();
    for (const list of matchLists) {
      for (const p of list) uniquePaths.add(p);
    }
    const sortedPaths = [...uniquePaths].sort(compareText);

    const rulesByCanonical = new Map<string, ConfinedFileInfo>();
    for (const list of ruleDirResults) {
      for (const info of list) {
        if (!rulesByCanonical.has(info.canonical)) rulesByCanonical.set(info.canonical, info);
      }
    }
    const sortedRuleInfos = [...rulesByCanonical.keys()].sort(compareText).map((key) => rulesByCanonical.get(key)!);

    const [instructionResults, ruleResults] = await Promise.all([
      Promise.all(sortedPaths.map(async (path): Promise<LoadedFileItem | null> => {
        const info = await confinedFileStat(explicit ? dirname(path) : base, path);
        if (!info) return null;
        const file = await readCachedInstructionFile(info);
        if (!file) return null;
        return {
          path: info.canonical,
          scope: global ? "user" : "project",
          ...(global ? { promptId: info.canonical } : {}),
          file,
        };
      })),
      Promise.all(sortedRuleInfos.map(async (info): Promise<LoadedFileItem | null> => {
        const file = await readCachedInstructionFile(info);
        if (!file || !ruleAllowed(file)) return null;
        return { path: info.canonical, scope: "rule", file };
      })),
    ]);

    const items: LoadedFileItem[] = [];
    for (const item of instructionResults) {
      if (item) items.push(item);
    }
    for (const item of ruleResults) {
      if (item) items.push(item);
    }
    return items;
  }

  const [personaItem, globalItems, projectItems] = await Promise.all([
    loadPersonaItem(),
    config.global ? loadGroup(homedir(), config.global, true, true) : Promise.resolve<LoadedFileItem[]>([]),
    existingDirectory(input.workspaceDir).then((root) => {
      if (!root) return [] as LoadedFileItem[];
      const sources = projectSources(config);
      const override = selectInstructionGlobs(input, config, root);
      if (override) sources.instructionGlobs = override;
      return loadGroup(root, sources, false, Boolean(override ?? config.project?.instructionGlobs ?? config.instructionGlobs));
    }),
  ]);

  if (personaItem) includeItem(personaItem);
  for (const item of globalItems) includeItem(item);
  for (const item of projectItems) includeItem(item);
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
