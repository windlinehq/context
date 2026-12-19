import {
  ContextBudgetError,
  type BuiltPrompt,
  type ContextBudgetEntryUsage,
  type ContextEntryInput,
  type ContextPullRequest,
  type ContextSectionCacheHint,
  type InstructionFileInfo,
  type PromptSection,
  type SkillSummary,
} from "@windline/sdk";
import { estimateTokens, resolveReserve, validateBudgetConfig, type BudgetConfig } from "./budget.js";

type PromptEntry = ContextEntryInput & { caller: string; cacheHint: ContextSectionCacheHint };
type PromptFile = InstructionFileInfo & { content: string; promptId?: string };

interface Candidate extends PromptSection {
  caller: string;
  isFile: boolean;
  render?: ContextEntryInput["render"];
}

function sectionFromFile(file: PromptFile, index: number, config: BudgetConfig): Candidate {
  const id = file.promptId ?? (file.scope === "user" ? "persona" : file.path);
  const bytes = Buffer.byteLength(file.content, "utf8");
  return {
    id,
    // Files are supplied in deterministic discovery order. Their stable index keeps that order
    // while still allowing registered entries to participate in the same priority sort.
    priority: index,
    content: file.content,
    cacheHint: "static",
    source: file.path,
    caller: "builtin",
    bytes,
    estimatedTokens: estimateTokens(file.content, config),
    isFile: true,
  };
}

function sectionFromEntry(entry: PromptEntry, config: BudgetConfig): Candidate {
  const content = entry.render === undefined ? entry.content! : "";
  return {
    id: entry.id,
    priority: entry.priority,
    ...(entry.title === undefined ? {} : { title: entry.title }),
    content,
    cacheHint: entry.cacheHint,
    source: entry.caller,
    caller: entry.caller,
    bytes: Buffer.byteLength(content, "utf8"),
    estimatedTokens: estimateTokens(content, config),
    isFile: false,
    ...(entry.render === undefined ? {} : { render: entry.render }),
  };
}

function resolveCollisions(candidates: Candidate[]): Candidate[] {
  const byId = new Map<string, Candidate>();
  for (const candidate of candidates) {
    const existing = byId.get(candidate.id);
    if (!existing) {
      byId.set(candidate.id, candidate);
      continue;
    }
    if (existing.priority === candidate.priority) {
      throw new Error(`Prompt section ${JSON.stringify(candidate.id)} collides at priority ${candidate.priority}.`);
    }
    if (candidate.priority < existing.priority) byId.set(candidate.id, candidate);
  }
  return [...byId.values()];
}

function compareSections(left: Candidate, right: Candidate): number {
  if (left.cacheHint !== right.cacheHint) return left.cacheHint === "static" ? -1 : 1;
  if (left.priority !== right.priority) return left.priority < right.priority ? -1 : 1;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

function availablePromptTokens(request: ContextPullRequest, config: BudgetConfig): number | undefined {
  const explicit = request.systemPromptBudgetTokens;
  const contextWindow = request.model?.contextWindow;
  if (contextWindow === undefined) return explicit;
  const reserve = resolveReserve(contextWindow, request.model?.maxOutputTokens, request.completionReserveTokens, config);
  const fromWindow = Math.max(
    0,
    contextWindow - (request.toolSchemaTokens ?? 0) - (request.attachmentTokens ?? 0) - reserve,
  );
  return explicit === undefined ? fromWindow : Math.min(explicit, fromWindow);
}

function usageFor(sections: Candidate[]): ContextBudgetEntryUsage[] {
  return sections.map(({ id, caller, source, bytes, estimatedTokens }) => ({
    id,
    caller,
    source,
    bytes,
    estimatedTokens,
  }));
}

function overflowingId(sections: Candidate[], availableTokens: number, config: BudgetConfig): string {
  let bytes = 0;
  for (const [index, section] of sections.entries()) {
    bytes += section.bytes + (index === 0 ? 0 : 2); // Two newlines between sections.
    if (Math.ceil(bytes / (config.bytesPerToken ?? 4)) > availableTokens) return section.id;
  }
  return sections.at(-1)?.id ?? "system";
}

/** Builds the ordered system prompt from discovered files, skill summaries, and registered entries. */
export async function buildPrompt(
  req: ContextPullRequest,
  files: PromptFile[],
  skills: SkillSummary[],
  entries: PromptEntry[],
  config: BudgetConfig,
): Promise<BuiltPrompt> {
  validateBudgetConfig(config);
  const candidates = files.map((file, index) => {
    if (typeof file.content !== "string") throw new TypeError(`Instruction file ${JSON.stringify(file.path)} content must be a string.`);
    if (file.scope !== "user" && file.scope !== "project" && file.scope !== "rule") {
      throw new TypeError(`Instruction file ${JSON.stringify(file.path)} has an invalid scope.`);
    }
    if (typeof file.path !== "string" || file.path.trim() === "") throw new TypeError("Instruction file path must be non-empty.");
    return sectionFromFile(file, index, config);
  });

  if (skills.length > 0) {
    const skillText = ["Available skills:", ...skills.map(skill => `- ${skill.name}: ${skill.description}`)].join("\n");
    candidates.push({
      id: "skillindex",
      priority: files.length,
      content: skillText,
      cacheHint: "static",
      source: "builtin",
      caller: "builtin",
      bytes: Buffer.byteLength(skillText, "utf8"),
      estimatedTokens: estimateTokens(skillText, config),
      isFile: false,
    });
  }
  candidates.push(...entries.map(entry => sectionFromEntry(entry, config)));

  const winners = resolveCollisions(candidates).sort(compareSections);
  const resolved = await Promise.all(winners.map(async candidate => {
    if (candidate.render === undefined) return candidate;
    const { render } = candidate;
    const rendered = await render(structuredClone(req));
    if (rendered !== null && typeof rendered !== "string") {
      throw new TypeError(`Context entry ${JSON.stringify(candidate.id)} renderer must return a string or null.`);
    }
    if (rendered === null) return null;
    return {
      ...candidate,
      content: rendered,
      bytes: Buffer.byteLength(rendered, "utf8"),
      estimatedTokens: estimateTokens(rendered, config),
      render: undefined,
    };
  }));
  const sections = resolved.filter((section): section is Candidate => section !== null);

  const perFileLimit = config.personaMaxBytesPerFile;
  if (perFileLimit !== undefined) {
    const oversizedFile = sections.find(section => section.isFile && section.bytes > perFileLimit);
    if (oversizedFile) {
      const limitTokens = Math.floor(perFileLimit / (config.bytesPerToken ?? 4));
      const usage = usageFor([oversizedFile]);
      throw new ContextBudgetError({
        message: `Instruction file exceeds the configured per-file limit of ${perFileLimit} bytes.`,
        neededTokens: oversizedFile.estimatedTokens,
        availableTokens: limitTokens,
        offendingEntryId: oversizedFile.id,
        entries: usage,
      });
    }
  }

  const rendered = sections.map(section => section.content).join("\n\n");
  const totalEstimatedTokens = estimateTokens(rendered, config);
  const availableTokens = availablePromptTokens(req, config);
  if (availableTokens !== undefined && totalEstimatedTokens > availableTokens) {
    throw new ContextBudgetError({
      message: `Assembled system prompt requires ${totalEstimatedTokens} tokens, exceeding the available ${availableTokens}.`,
      neededTokens: totalEstimatedTokens,
      availableTokens,
      offendingEntryId: overflowingId(sections, availableTokens, config),
      entries: usageFor(sections),
    });
  }

  return {
    sections: sections.map(({ isFile: _isFile, caller: _caller, render: _render, ...section }) => section),
    rendered,
    estimatedTokens: totalEstimatedTokens,
    loadedFiles: sections.filter(section => section.isFile).map(section => section.source),
  };
}
