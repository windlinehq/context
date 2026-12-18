import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { DEFAULT_INSTRUCTION_GLOBS, type InstructionFileInfo, type ListInstructionFilesInput } from "@windline/sdk";
import {
  confinedPath,
  existingDirectory,
  isPathInside,
  parseMarkdownFrontmatter,
  readConfinedFile,
  scanGlob,
} from "./files.js";

const DEFAULT_RULE_DIRS = [".windline/rules", ".claude/rules"];

export interface DiscoveryConfig {
  instructionGlobs?: string[];
  projectInstructionGlobs?: Record<string, string[]>;
  ruleDirs?: string[];
  skillDirs?: string[];
}

export async function instructions(
  dataDir: string,
  input: ListInstructionFilesInput & { projectId?: string },
  config: DiscoveryConfig,
): Promise<Array<InstructionFileInfo & { content: string }>> {
  const found: Array<InstructionFileInfo & { content: string }> = [];
  const seen = new Set<string>();
  function include(path: string, scope: InstructionFileInfo["scope"], raw: Buffer) {
    const digest = createHash("sha256").update(raw).digest("hex");
    if (seen.has(digest)) return;
    seen.add(digest);
    found.push({ path, scope, bytes: raw.length, content: raw.toString("utf8") });
  }
  const dataRoot = await existingDirectory(dataDir);
  if (dataRoot) {
    const personaPath = await confinedPath(dataRoot, resolve(dataRoot, "persona.md"));
    if (personaPath) {
      const raw = await readConfinedFile(dataRoot, personaPath);
      if (raw) include(personaPath, "user", raw);
    }
  }

  // Empty workspaceDir means no workspace. In particular, it must not resolve to cwd.
  const workspaceRoot = input.workspaceDir.length === 0
    ? null
    : await existingDirectory(input.workspaceDir);
  if (!workspaceRoot) return found;

  const globs = selectInstructionGlobs(input, config, workspaceRoot);
  const instructionPaths = new Set<string>();
  // Keep patterns relative to the workspace. Recursion is opt-in with **.
  for (const pattern of globs) {
    for (const pathname of await scanGlob(workspaceRoot, pattern)) instructionPaths.add(pathname);
  }

  const sortedInstructions = [...instructionPaths].sort(compareText);
  for (const pathname of sortedInstructions) {
    const canonical = await confinedPath(workspaceRoot, pathname);
    if (!canonical) continue;
    const raw = await readConfinedFile(workspaceRoot, canonical);
    if (raw) include(canonical, "project", raw);
  }

  const ruleDirs = config.ruleDirs ?? DEFAULT_RULE_DIRS;
  const rulePaths = new Set<string>();
  for (const configuredDir of ruleDirs) {
    const directory = await resolveWorkspaceDirectory(workspaceRoot, configuredDir);
    if (!directory) continue;
    for (const pathname of await scanGlob(directory, "**/*.md")) rulePaths.add(pathname);
  }

  for (const pathname of [...rulePaths].sort(compareText)) {
    const canonical = await confinedPath(workspaceRoot, pathname);
    if (!canonical) continue;
    const raw = await readConfinedFile(workspaceRoot, canonical);
    if (!raw) continue;
    const text = raw.toString("utf8");
    let metadata: Record<string, unknown>;
    try {
      metadata = parseMarkdownFrontmatter(text).metadata;
    } catch {
      continue;
    }
    if (!matchesActivePaths(metadata.paths, input.activePaths, workspaceRoot, input.workspaceDir)) continue;
    include(canonical, "rule", raw);
  }

  return found;
}

function selectInstructionGlobs(
  input: ListInstructionFilesInput & { projectId?: string },
  config: DiscoveryConfig,
  workspaceRoot: string,
): readonly string[] {
  const overrides = config.projectInstructionGlobs;
  if (input.projectId !== undefined && overrides?.[input.projectId] !== undefined) {
    return overrides[input.projectId]!;
  }

  const inputWorkspace = resolve(input.workspaceDir);
  const pathKeys = [inputWorkspace, workspaceRoot];
  for (const key of pathKeys) {
    if (overrides?.[key] !== undefined) return overrides[key]!;
  }
  return config.instructionGlobs ?? DEFAULT_INSTRUCTION_GLOBS;
}

async function resolveWorkspaceDirectory(root: string, configuredDir: string): Promise<string | null> {
  if (configuredDir.length === 0) return null;
  const pathname = resolve(root, configuredDir);
  if (!isPathInside(root, pathname)) return null;
  return confinedPath(root, pathname, "directory");
}

function matchesActivePaths(
  paths: unknown,
  activePaths: string[] | undefined,
  workspaceRoot: string,
  workspaceDir: string,
): boolean {
  if (paths === undefined) return true;
  const patterns = typeof paths === "string" ? [paths] : Array.isArray(paths) ? paths : [];
  const validPatterns = patterns.filter((pattern): pattern is string => typeof pattern === "string" && pattern.length > 0);
  if (validPatterns.length === 0 || !activePaths || activePaths.length === 0) return false;

  const normalizedActivePaths = activePaths.flatMap((activePath) => {
    const absolute = isAbsolute(activePath) ? resolve(activePath) : resolve(workspaceRoot, activePath);
    const inputWorkspaceRoot = workspaceDir.length > 0 ? resolve(workspaceDir) : workspaceRoot;
    const rel = isPathInside(workspaceRoot, absolute)
      ? relative(workspaceRoot, absolute)
      : isPathInside(inputWorkspaceRoot, absolute)
        ? relative(inputWorkspaceRoot, absolute)
        : "";
    const normalized = rel.split(sep).join("/");
    return normalized.length === 0 ? [] : [normalized];
  });
  return validPatterns.some((pattern) => {
    try {
      const glob = new Bun.Glob(pattern.replaceAll("\\", "/"));
      return normalizedActivePaths.some((pathname) => glob.match(pathname));
    } catch {
      return false;
    }
  });
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
