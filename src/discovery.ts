import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { DEFAULT_INSTRUCTION_GLOBS, type InstructionFileInfo, type ListInstructionFilesInput } from "@windline/sdk";
import {
  confinedPath,
  existingDirectory,
  isPathInside,
  parseMarkdownFrontmatter,
  readConfinedFile,
  scanGlob,
} from "./files.js";

export const DEFAULT_RULE_DIRS = [".windline/rules", ".claude/rules"];

export interface DiscoveryConfig {
  persona?: string;
  instructionGlobs?: string[];
  projectInstructionGlobs?: Record<string, string[]>;
  ruleDirs?: string[];
  skillDirs?: string[];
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
): Promise<Array<InstructionFileInfo & { content: string }>> {
  const found: Array<InstructionFileInfo & { content: string }> = [];
  const seen = new Set<string>();
  function include(path: string, scope: InstructionFileInfo["scope"], raw: Buffer) {
    const digest = createHash("sha256").update(raw).digest("hex");
    if (seen.has(digest)) return;
    seen.add(digest);
    found.push({ path, scope, bytes: raw.length, content: raw.toString("utf8") });
  }
  if (config.persona === undefined) {
    const file = await readPersona(dataDir);
    if (file) include(file.path, "user", file.raw);
  } else if (config.persona) {
    include(resolve(dataDir, "settings.json"), "user", Buffer.from(config.persona));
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
    try {
      // A conditional rule from another client must never become a global instruction.
      if (Object.hasOwn(parseMarkdownFrontmatter(raw.toString("utf8")).metadata, "paths")) continue;
    } catch {
      continue;
    }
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
  if (input.projectId !== undefined && overrides && Object.hasOwn(overrides, input.projectId)) {
    return overrides[input.projectId]!;
  }

  const inputWorkspace = resolve(input.workspaceDir);
  const pathKeys = [inputWorkspace, workspaceRoot];
  for (const key of pathKeys) {
    if (overrides && Object.hasOwn(overrides, key)) return overrides[key]!;
  }
  return config.instructionGlobs ?? DEFAULT_INSTRUCTION_GLOBS;
}

async function resolveWorkspaceDirectory(root: string, configuredDir: string): Promise<string | null> {
  if (configuredDir.length === 0) return null;
  const pathname = resolve(root, configuredDir);
  if (!isPathInside(root, pathname)) return null;
  return confinedPath(root, pathname, "directory");
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
