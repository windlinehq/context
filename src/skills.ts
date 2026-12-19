import { homedir } from "node:os";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { readdir } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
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
} from "./files.js";
import { projectSources, sourcePath, type DiscoveryConfig } from "./discovery.js";

interface DiscoveredSkill {
  summary: SkillSummary;
  skillDir: string;
  skillFile: string;
}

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

  const raw = await readConfinedFile(skill.skillDir, skill.skillFile);
  if (!raw) throw new Error(`Skill file not found: ${input.name}`);
  const parsed = parseMarkdownFrontmatter(raw.toString("utf8"));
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

  const dataRoot = await existingDirectory(dataDir);
  const locations = [
    { root: workspaceRoot, dirs: projectSources(config).skillDirs, source: "workspace", configured: config.project?.skillDirs ?? config.skillDirs },
    { root: homedir(), dirs: config.global?.skillDirs ?? [], source: "home", configured: config.global?.skillDirs },
    { root: dataRoot, dirs: ["skills"], source: "home", configured: undefined },
  ] as const;
  for (const { root, dirs, source, configured } of locations) {
    if (!root) continue;
    for (const configuredDir of new Set<string>(dirs)) {
      const explicit = configured?.includes(configuredDir);
      const target = sourcePath(root, configuredDir);
      const skillsDir = explicit ? await existingDirectory(target) : await confinedPath(root, target, "directory");
      if (!skillsDir) continue;
      for (const entry of await readdir(skillsDir, { withFileTypes: true })) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const path = resolve(skillsDir, entry.name);
        const skillDir: string | null = explicit ? await existingDirectory(path) : await confinedPath(skillsDir, path, "directory");
        if (!skillDir || skillDir === skillsDir) continue;
        const skillFile = await confinedPath(skillDir, resolve(skillDir, "SKILL.md"));
        if (!skillFile) continue;
        const candidate = await makeSkill(skillDir, skillFile, source);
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
  return [...selected.values()];
}

async function makeSkill(
  skillDir: string,
  skillFile: string,
  source: "workspace" | "home",
): Promise<DiscoveredSkill | null> {
  const metadata = await skillMetadata(skillFile);
  if (!metadata) return null;
  const declaredName = metadata.name;
  const name = typeof declaredName === "string" && declaredName.trim().length > 0
    ? declaredName.trim()
    : basename(skillDir);
  const description = typeof metadata.description === "string"
    ? metadata.description.trim()
    : "";
  if (name.length === 0) return null;

  return {
    summary: { name, description, source, path: skillFile },
    skillDir,
    skillFile,
  };
}

// Prompt pulls need the index only. Stop after the closing frontmatter
// delimiter so large skill bodies are read in full only on direct requests.
async function skillMetadata(path: string): Promise<Record<string, unknown> | null> {
  const stream = createReadStream(path, { highWaterMark: 4096 });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  const header: string[] = [];
  try {
    for await (const line of lines) {
      if (!header.length && !/^\uFEFF?---$/.test(line)) return {};
      header.push(line);
      if (header.length > 1 && /^(?:---|\.\.\.)[ \t]*$/.test(line)) {
        try {
          return parseMarkdownFrontmatter(header.join("\n")).metadata;
        } catch {
          return null;
        }
      }
    }
    return {};
  } finally {
    lines.close();
    stream.destroy();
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
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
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
