import type { BigIntStats } from "node:fs";
import { readFile, realpath, readdir, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

export interface ConfinedFileInfo {
  canonical: string;
  stat: BigIntStats;
}

export class StatCache<T> {
  private readonly entries = new Map<string, {
    dev: bigint;
    ino: bigint;
    size: bigint;
    mtimeNs: bigint;
    ctimeNs: bigint;
    value: T;
  }>();

  constructor(private readonly maxEntries = 512) {}

  get(canonical: string, st: BigIntStats): T | undefined {
    const cached = this.entries.get(canonical);
    if (!cached) return undefined;
    if (
      cached.dev !== st.dev ||
      cached.ino !== st.ino ||
      cached.size !== st.size ||
      cached.mtimeNs !== st.mtimeNs ||
      cached.ctimeNs !== st.ctimeNs
    ) {
      return undefined;
    }
    const now = Date.now();
    const mtimeMs = Number(st.mtimeNs / 1_000_000n);
    const ctimeMs = Number(st.ctimeNs / 1_000_000n);
    if (now - mtimeMs <= 20 || now - ctimeMs <= 20) return undefined;
    this.entries.delete(canonical);
    this.entries.set(canonical, cached);
    return cached.value;
  }

  set(canonical: string, st: BigIntStats, value: T): void {
    this.entries.delete(canonical);
    this.entries.set(canonical, {
      dev: st.dev,
      ino: st.ino,
      size: st.size,
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
      value,
    });
    if (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
  }
}

export function isPathInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export async function existingDirectory(pathname: string): Promise<string | null> {
  if (pathname.length === 0) return null;
  try {
    const canonical = await realpath(pathname);
    return (await stat(canonical)).isDirectory() ? canonical : null;
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
}

export async function confinedPath(
  root: string,
  pathname: string,
  kind: "file" | "directory" = "file",
): Promise<string | null> {
  const target = resolve(pathname);
  if (!isPathInside(root, target)) return null;

  try {
    const canonical = await realpath(target);
    if (!isPathInside(root, canonical)) return null;
    const metadata = await stat(canonical);
    if (kind === "file" ? !metadata.isFile() : !metadata.isDirectory()) return null;
    return canonical;
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
}

export async function confinedFileStat(
  root: string,
  pathname: string,
): Promise<ConfinedFileInfo | null> {
  const target = resolve(pathname);
  if (!isPathInside(root, target)) return null;

  try {
    const canonical = await realpath(target);
    if (!isPathInside(root, canonical)) return null;
    const metadata = await stat(canonical, { bigint: true });
    if (!metadata.isFile()) return null;
    return { canonical, stat: metadata };
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
}

export async function readConfinedFile(root: string, pathname: string): Promise<Buffer | null> {
  const canonical = await confinedPath(root, pathname, "file");
  if (!canonical) return null;
  try {
    return await readFile(canonical);
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
}

export async function scanGlob(root: string, pattern: string): Promise<string[]> {
  if (isAbsolute(pattern) || pattern.split(/[\\/]/).includes("..")) {
    throw new Error("Glob must be relative to its scan directory.");
  }
  const paths: string[] = [];
  for await (const pathname of new Bun.Glob(pattern).scan({
    cwd: root,
    dot: true,
    // Include symlink entries for canonical checks, never recurse through a directory link.
    followSymlinks: false,
    onlyFiles: false,
  })) {
    paths.push(resolve(root, pathname));
  }
  return paths.sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
}

export function parseMarkdownFrontmatter(text: string): {
  metadata: Record<string, unknown>;
  body: string;
} {
  const withoutBom = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const opening = /^---\r?\n/.exec(withoutBom);
  if (!opening) return { metadata: {}, body: text };

  const start = opening[0].length;
  const rest = withoutBom.slice(start);
  const closing = /^(?:---|\.\.\.)[ \t]*\r?$/m.exec(rest);
  if (!closing || closing.index === undefined) return { metadata: {}, body: text };

  const source = rest.slice(0, closing.index);
  const parsed: unknown = Bun.YAML.parse(source);
  const metadata = isRecord(parsed) ? parsed : {};
  const bodyStart = start + closing.index + closing[0].length;
  let body = withoutBom.slice(bodyStart);
  if (body.startsWith("\r\n")) body = body.slice(2);
  else if (body.startsWith("\n")) body = body.slice(1);
  return { metadata, body };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isMissingPathError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  return ["ENOENT", "ENOTDIR", "ELOOP"].includes(String(error.code));
}

async function confinedEntry(
  root: string,
  pathname: string,
): Promise<{ canonical: string; kind: "file" | "directory" } | null> {
  const target = resolve(pathname);
  if (!isPathInside(root, target)) return null;
  try {
    const canonical = await realpath(target);
    if (!isPathInside(root, canonical)) return null;
    const metadata = await stat(canonical);
    if (metadata.isDirectory()) return { canonical, kind: "directory" };
    if (metadata.isFile()) return { canonical, kind: "file" };
    return null;
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
}

export async function listConfinedFiles(root: string): Promise<string[]> {
  const canonicalRoot = await confinedPath(root, root, "directory");
  if (!canonicalRoot) return [];

  const result: string[] = [];
  const visitedDirectories = new Set<string>();

  const walk = async (directory: string, canonicalDirectory: string): Promise<void> => {
    if (visitedDirectories.has(canonicalDirectory)) return;
    visitedDirectories.add(canonicalDirectory);

    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (isMissingPathError(error)) return;
      throw error;
    }

    const subdirs: Array<{ pathname: string; canonical: string }> = [];
    const unknownOrSymlinks: string[] = [];

    for (const entry of entries) {
      const pathname = resolve(directory, entry.name);
      if (entry.isSymbolicLink()) {
        unknownOrSymlinks.push(pathname);
      } else if (entry.isFile()) {
        result.push(pathname);
      } else if (entry.isDirectory()) {
        subdirs.push({ pathname, canonical: resolve(canonicalDirectory, entry.name) });
      } else {
        unknownOrSymlinks.push(pathname);
      }
    }

    if (unknownOrSymlinks.length > 0) {
      const resolved = await Promise.all(unknownOrSymlinks.map(async (pathname) => ({
        pathname,
        info: await confinedEntry(root, pathname),
      })));
      for (const { pathname, info } of resolved) {
        if (!info) continue;
        if (info.kind === "directory") subdirs.push({ pathname, canonical: info.canonical });
        else result.push(pathname);
      }
    }

    if (subdirs.length > 0) {
      await Promise.all(subdirs.map(({ pathname, canonical }) => walk(pathname, canonical)));
    }
  };

  await walk(root, canonicalRoot);
  return result.sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
}
