import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type {
  ListSkillsInput,
  ReadSkillInput,
  SkillBundledFile,
  SkillDetail,
  SkillSource,
  SkillSummary,
} from "@windline/sdk";
import {
  confinedPath,
  existingDirectory,
  isPathInside,
  listConfinedFiles,
  parseMarkdownFrontmatter,
  readConfinedFile,
  scanGlob,
} from "./files.js";
import type { DiscoveryConfig } from "./discovery.js";

interface DiscoveredSkill {
  summary: SkillSummary;
  skillDir: string;
  skillFile: string;
  root: string;
}

const DEFAULT_WORKSPACE_SKILL_DIRS = ["skills"];

export async function listSkills(
  dataDir: string,
  input: ListSkillsInput,
  config: DiscoveryConfig,
): Promise<SkillSummary[]> {
  const skills = await discoverSkills(dataDir, input.workspaceDir, config);
  return skills.map(({ summary }) => summary);
}

export async function readSkill(
  dataDir: string,
  input: ReadSkillInput,
  config: DiscoveryConfig,
): Promise<{ value: SkillDetail | SkillBundledFile; source: SkillSource; bytes: number }> {
  const skills = await discoverSkills(dataDir, input.workspaceDir, config);
  const skill = skills.find(({ summary }) => summary.name === input.name);
  if (!skill) throw new Error(`Skill not found: ${input.name}`);

  if (input.file !== undefined) {
    const file = normalizeBundledPath(input.file);
    const pathname = resolve(skill.skillDir, ...file.split("/"));
    if (!isPathInside(skill.skillDir, pathname)) throw new Error("Skill file path escapes the skill directory");
    const raw = await readConfinedFile(skill.skillDir, pathname);
    if (!raw) throw new Error(`Skill file not found: ${file}`);
    return {
      value: bundledFile(file, raw),
      source: skill.summary.source,
      bytes: raw.byteLength,
    };
  }

  const raw = await readConfinedFile(skill.root, skill.skillFile);
  if (!raw) throw new Error(`Skill file not found: ${input.name}`);
  const parsed = parseSkillFile(raw);
  const bundledFiles = (await listConfinedFiles(skill.skillDir))
    .map((pathname) => relative(skill.skillDir, pathname).split(sep).join("/"))
    .filter((pathname) => pathname !== "SKILL.md")
    .sort(compareText);

  const value: SkillDetail = {
    ...skill.summary,
    body: parsed.body,
    dir: skill.skillDir,
    bundledFiles,
  };
  return { value, source: skill.summary.source, bytes: raw.byteLength };
}

async function discoverSkills(
  dataDir: string,
  workspaceDir: string,
  config: DiscoveryConfig,
): Promise<DiscoveredSkill[]> {
  const candidates: DiscoveredSkill[] = [];
  const workspaceRoot = workspaceDir.length === 0 ? null : await existingDirectory(workspaceDir);

  if (workspaceRoot) {
    const directories = [...new Set([...DEFAULT_WORKSPACE_SKILL_DIRS, ...(config.skillDirs ?? [])])];
    for (const configuredDir of directories) {
      const skillsDir = await resolveDirectory(workspaceRoot, configuredDir);
      if (!skillsDir) continue;
      for (const candidatePath of await scanGlob(skillsDir, "*/SKILL.md")) {
        const skillFile = await confinedPath(workspaceRoot, candidatePath);
        if (!skillFile) continue;
        const skillDir = await confinedPath(workspaceRoot, dirname(candidatePath), "directory");
        if (!skillDir) continue;
        const candidate = await makeSkill(workspaceRoot, skillDir, skillFile, "workspace");
        if (candidate) candidates.push(candidate);
      }
    }
  }

  const dataRoot = await existingDirectory(dataDir);
  if (dataRoot) {
    const skillsDir = await resolveDirectory(dataRoot, "skills");
    if (skillsDir) {
      for (const candidatePath of await scanGlob(skillsDir, "*/SKILL.md")) {
        const skillFile = await confinedPath(dataRoot, candidatePath);
        if (!skillFile) continue;
        const skillDir = await confinedPath(dataRoot, dirname(candidatePath), "directory");
        if (!skillDir) continue;
        const candidate = await makeSkill(dataRoot, skillDir, skillFile, "home");
        if (candidate) candidates.push(candidate);
      }
    }
  }

  // Workspace skills override home skills of the same name. Stable source and path
  // ordering makes duplicate names deterministic when several roots are configured.
  candidates.sort((a, b) =>
    compareText(a.summary.name, b.summary.name)
    || sourceRank(a.summary.source) - sourceRank(b.summary.source)
    || compareText(a.summary.path, b.summary.path),
  );
  const selected = new Map<string, DiscoveredSkill>();
  for (const candidate of candidates) {
    if (!selected.has(candidate.summary.name)) selected.set(candidate.summary.name, candidate);
  }
  return [...selected.values()].sort((a, b) => compareText(a.summary.name, b.summary.name));
}

async function makeSkill(
  root: string,
  skillDir: string,
  skillFile: string,
  source: "workspace" | "home",
): Promise<DiscoveredSkill | null> {
  const raw = await readConfinedFile(root, skillFile);
  if (!raw) return null;

  let parsed: ReturnType<typeof parseMarkdownFrontmatter>;
  try {
    parsed = parseMarkdownFrontmatter(raw.toString("utf8"));
  } catch {
    return null;
  }

  const declaredName = parsed.metadata.name;
  const name = typeof declaredName === "string" && declaredName.trim().length > 0
    ? declaredName.trim()
    : basename(skillDir);
  const description = typeof parsed.metadata.description === "string"
    ? parsed.metadata.description.trim()
    : "";
  if (name.length === 0) return null;

  return {
    summary: { name, description, source, path: skillFile },
    skillDir,
    skillFile,
    root,
  };
}

function parseSkillFile(raw: Buffer): { body: string } {
  const text = raw.toString("utf8");
  try {
    return parseMarkdownFrontmatter(text);
  } catch {
    // A malformed frontmatter block is left in the returned body instead of
    // hiding the skill instructions or making the skill unreadable.
    return { body: text };
  }
}

function normalizeBundledPath(file: string): string {
  const normalized = file.replaceAll("\\", "/");
  if (normalized.length === 0 || normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized) || isAbsolute(file)) {
    throw new Error("Skill file path must be relative to the skill directory");
  }
  const segments = normalized.split("/").filter((segment) => segment.length > 0 && segment !== ".");
  if (segments.length === 0 || segments.some((segment) => segment === "..")) {
    throw new Error("Skill file path escapes the skill directory");
  }
  return segments.join("/");
}

function bundledFile(file: string, raw: Buffer): SkillBundledFile {
  const mimeType = mimeTypeFor(file, raw);
  const text = decodeUtf8(raw);
  const textMime = mimeType.startsWith("text/")
    || ["application/json", "application/toml", "application/xml"].includes(mimeType);
  if (text !== null && !raw.includes(0) && textMime) {
    return { file, content: text, mimeType, encoding: "utf8" };
  }
  return { file, content: raw.toString("base64"), mimeType, encoding: "base64" };
}

function decodeUtf8(raw: Buffer): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    return null;
  }
}

function mimeTypeFor(file: string, raw: Buffer): string {
  const extension = file.slice(file.lastIndexOf(".")).toLowerCase();
  const known: Record<string, string> = {
    ".css": "text/css",
    ".csv": "text/csv",
    ".gif": "image/gif",
    ".html": "text/html",
    ".jpeg": "image/jpeg",
    ".jpg": "image/jpeg",
    ".js": "text/javascript",
    ".json": "application/json",
    ".md": "text/markdown",
    ".pdf": "application/pdf",
    ".png": "image/png",
    ".py": "text/x-python",
    ".sh": "text/x-shellscript",
    ".svg": "image/svg+xml",
    ".toml": "application/toml",
    ".ts": "text/typescript",
    ".txt": "text/plain",
    ".webp": "image/webp",
    ".xml": "application/xml",
    ".yaml": "text/yaml",
    ".yml": "text/yaml",
  };
  const mapped = known[extension];
  if (mapped) return mapped;
  return decodeUtf8(raw) !== null && !raw.includes(0) ? "text/plain" : "application/octet-stream";
}

function sourceRank(source: SkillSource): number {
  return source === "workspace" ? 0 : source === "home" ? 1 : 2;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

async function resolveDirectory(root: string, configuredDir: string): Promise<string | null> {
  if (configuredDir.length === 0) return null;
  const pathname = resolve(root, configuredDir);
  if (!isPathInside(root, pathname)) return null;
  return confinedPath(root, pathname, "directory");
}
