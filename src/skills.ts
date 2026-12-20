import { homedir } from "node:os";
import { open, readFile, readdir } from "node:fs/promises";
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
  StatCache,
  confinedFileStat,
  confinedPath,
  existingDirectory,
  isMissingPathError,
  isPathInside,
  listConfinedFiles,
  parseMarkdownFrontmatter,
  readConfinedFile,
  type ConfinedFileInfo,
} from "./files.js";
import { projectSources, sourcePath, type DiscoveryConfig } from "./discovery.js";

const skillMetadataCache = new StatCache<{ metadata: Record<string, unknown> | null }>(512);

const KNOWN_MIME_TYPES = new Map<string, string>([
  [".css", "text/css"],
  [".csv", "text/csv"],
  [".gif", "image/gif"],
  [".html", "text/html"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".js", "text/javascript"],
  [".json", "application/json"],
  [".md", "text/markdown"],
  [".pdf", "application/pdf"],
  [".png", "image/png"],
  [".py", "text/x-python"],
  [".sh", "text/x-shellscript"],
  [".svg", "image/svg+xml"],
  [".toml", "application/toml"],
  [".ts", "text/typescript"],
  [".txt", "text/plain"],
  [".webp", "image/webp"],
  [".xml", "application/xml"],
  [".yaml", "text/yaml"],
  [".yml", "text/yaml"],
]);

const TEXT_APPLICATION_MIMES = new Set(["application/json", "application/toml", "application/xml"]);
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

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

  const [raw, confinedFiles] = await Promise.all([
    readFile(skill.skillFile).catch((error) => {
      if (isMissingPathError(error)) return null;
      throw error;
    }),
    listConfinedFiles(skill.skillDir),
  ]);
  if (!raw) throw new Error(`Skill file not found: ${input.name}`);
  const parsed = parseMarkdownFrontmatter(raw.toString("utf8"));
  const bundledFiles = confinedFiles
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
  const [workspaceRoot, dataRoot] = await Promise.all([
    workspaceDir.length === 0 ? Promise.resolve(null) : existingDirectory(workspaceDir),
    existingDirectory(dataDir),
  ]);

  const locations = [
    { root: workspaceRoot, dirs: projectSources(config).skillDirs, source: "workspace", configured: config.project?.skillDirs ?? config.skillDirs },
    { root: homedir(), dirs: config.global?.skillDirs ?? [], source: "home", configured: config.global?.skillDirs },
    { root: dataRoot, dirs: ["skills"], source: "home", configured: undefined },
  ] as const;

  const dirTasks: Array<Promise<DiscoveredSkill[]>> = [];
  for (const { root, dirs, source, configured } of locations) {
    if (!root) continue;
    for (const configuredDir of new Set<string>(dirs)) {
      const explicit = configured?.includes(configuredDir);
      const target = sourcePath(root, configuredDir);
      dirTasks.push((async () => {
        const skillsDir = explicit ? await existingDirectory(target) : await confinedPath(root, target, "directory");
        if (!skillsDir) return [];
        let entries;
        try {
          entries = await readdir(skillsDir, { withFileTypes: true });
        } catch (error) {
          if (isMissingPathError(error)) return [];
          throw error;
        }
        const results = await Promise.all(entries.map(async (entry): Promise<DiscoveredSkill | null> => {
          const isSym = entry.isSymbolicLink();
          if (!isSym && !entry.isDirectory()) return null;
          const path = resolve(skillsDir, entry.name);
          const skillDir: string | null = isSym
            ? (explicit ? await existingDirectory(path) : await confinedPath(skillsDir, path, "directory"))
            : path;
          if (!skillDir || skillDir === skillsDir) return null;
          const skillFileInfo = await confinedFileStat(skillDir, resolve(skillDir, "SKILL.md"));
          if (!skillFileInfo) return null;
          return makeSkill(skillDir, skillFileInfo, source);
        }));
        return results.filter((candidate): candidate is DiscoveredSkill => candidate !== null);
      })());
    }
  }

  const candidates = (await Promise.all(dirTasks)).flat();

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
  skillFileInfo: ConfinedFileInfo,
  source: "workspace" | "home",
): Promise<DiscoveredSkill | null> {
  const metadata = await skillMetadata(skillFileInfo);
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
    summary: { name, description, source, path: skillFileInfo.canonical },
    skillDir,
    skillFile: skillFileInfo.canonical,
  };
}

// Prompt pulls need the index only. Stop after the closing frontmatter
// delimiter so large skill bodies are read in full only on direct requests.
async function skillMetadata(info: ConfinedFileInfo): Promise<Record<string, unknown> | null> {
  const cached = skillMetadataCache.get(info.canonical, info.stat);
  if (cached !== undefined) return cached.metadata;
  const metadata = await readSkillMetadata(info.canonical);
  skillMetadataCache.set(info.canonical, info.stat, { metadata });
  return metadata;
}

async function readSkillMetadata(path: string): Promise<Record<string, unknown> | null> {
  const fh = await open(path, "r");
  try {
    const chunk = Buffer.allocUnsafe(4096);
    const decoder = new TextDecoder("utf-8");
    let text = "";
    let checkedOpening = false;
    let searchFrom = 0;

    while (true) {
      const { bytesRead } = await fh.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) {
        text += decoder.decode();
        break;
      }
      text += decoder.decode(chunk.subarray(0, bytesRead), { stream: true });

      if (!checkedOpening) {
        const nlIdx = text.indexOf("\n");
        if (nlIdx === -1) {
          const start = text.startsWith("\uFEFF") ? 1 : 0;
          if (text.length - start > 4) return {};
          continue;
        }
        const firstLine = text.slice(0, nlIdx).replace(/\r$/, "");
        if (!/^\uFEFF?---$/.test(firstLine)) return {};
        checkedOpening = true;
        searchFrom = nlIdx + 1;
      }

      while (true) {
        const nlIdx = text.indexOf("\n", searchFrom);
        if (nlIdx === -1) break;
        const line = text.slice(searchFrom, nlIdx).replace(/\r$/, "");
        if (/^(?:---|\.\.\.)[ \t]*$/.test(line)) {
          try {
            return parseMarkdownFrontmatter(text.slice(0, nlIdx + 1)).metadata;
          } catch {
            return null;
          }
        }
        searchFrom = nlIdx + 1;
      }
    }

    if (!checkedOpening) return {};
    if (searchFrom < text.length) {
      const lastLine = text.slice(searchFrom).replace(/\r$/, "");
      if (/^(?:---|\.\.\.)[ \t]*$/.test(lastLine)) {
        try {
          return parseMarkdownFrontmatter(text).metadata;
        } catch {
          return null;
        }
      }
    }
    return {};
  } finally {
    await fh.close();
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

function isTextMime(mimeType: string): boolean {
  return mimeType.startsWith("text/") || TEXT_APPLICATION_MIMES.has(mimeType);
}

function decodeUtf8(raw: Buffer): string | null {
  if (raw.includes(0)) return null;
  try {
    return utf8Decoder.decode(raw);
  } catch {
    return null;
  }
}

function bundledFile(file: string, raw: Buffer): SkillBundledFile {
  const dot = file.lastIndexOf(".");
  const mapped = dot >= 0 ? KNOWN_MIME_TYPES.get(file.slice(dot).toLowerCase()) : undefined;
  if (mapped) {
    if (isTextMime(mapped)) {
      const text = decodeUtf8(raw);
      if (text !== null) return { file, content: text, mimeType: mapped, encoding: "utf8" };
    }
    return { file, content: raw.toString("base64"), mimeType: mapped, encoding: "base64" };
  }
  const text = decodeUtf8(raw);
  if (text !== null) {
    return { file, content: text, mimeType: "text/plain", encoding: "utf8" };
  }
  return { file, content: raw.toString("base64"), mimeType: "application/octet-stream", encoding: "base64" };
}

function sourceRank(source: SkillSource): number {
  return source === "workspace" ? 0 : source === "home" ? 1 : 2;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
