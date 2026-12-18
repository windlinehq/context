import { readFile, realpath, readdir, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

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

export async function readConfinedFile(root: string, pathname: string): Promise<Buffer | null> {
  const canonical = await confinedPath(root, pathname, "file");
  if (!canonical) return null;
  return readFile(canonical);
}

export async function scanGlob(root: string, pattern: string): Promise<string[]> {
  if (isAbsolute(pattern) || pattern.split(/[\\/]/).includes("..")) {
    throw new Error("Instruction patterns must be relative to the workspace.");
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

export async function listConfinedFiles(root: string): Promise<string[]> {
  const result: string[] = [];
  const visitedDirectories = new Set<string>();

  const walk = async (directory: string): Promise<void> => {
    const canonicalDirectory = await confinedPath(root, directory, "directory");
    if (!canonicalDirectory || visitedDirectories.has(canonicalDirectory)) return;
    visitedDirectories.add(canonicalDirectory);

    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (isMissingPathError(error)) return;
      throw error;
    }

    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of entries) {
      const pathname = resolve(directory, entry.name);
      const canonical = await confinedPath(root, pathname, "file")
        ?? await confinedPath(root, pathname, "directory");
      if (!canonical) continue;

      const metadata = await stat(canonical);
      if (metadata.isDirectory()) {
        await walk(pathname);
      } else if (metadata.isFile()) {
        result.push(pathname);
      }
    }
  };

  await walk(root);
  return result.sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
}
