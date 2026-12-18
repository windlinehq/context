import { describe, expect, test } from "bun:test";
import { ContextBudgetError, type ContextPullRequest, type InstructionFileInfo, type SkillSummary } from "@windline/sdk";
import { buildPrompt } from "../src/prompt.js";

const request: ContextPullRequest = {
  sessionId: "session-1",
  projectId: "project-1",
  workspaceDir: "/work",
  ownerUserId: "user-1",
  activePaths: ["src/main.ts"],
};

function file(path: string, scope: InstructionFileInfo["scope"], content: string) {
  return { path, scope, bytes: Buffer.byteLength(content, "utf8"), content };
}

describe("system prompt assembly", () => {
  test("orders sections by cache hint, priority, then id and renders content", async () => {
    const prompt = await buildPrompt(request, [
      file("persona.md", "user", "Persona"),
      file("AGENTS.md", "project", "Workspace rules"),
    ], [], [
      { id: "zeta", priority: -1, content: "Dynamic block", caller: "plugin:z", cacheHint: "dynamic" },
      { id: "beta", priority: 1, title: "Beta", content: "B", caller: "plugin:b", cacheHint: "static" },
      { id: "alpha", priority: 1, content: "A", caller: "plugin:a", cacheHint: "static" },
    ], {});

    expect(prompt.sections.map(section => section.id)).toEqual([
      "persona", "AGENTS.md", "alpha", "beta", "zeta",
    ]);
    expect(prompt.sections[3]?.title).toBe("Beta");
    expect(prompt.rendered).toBe("Persona\n\nWorkspace rules\n\nA\n\nB\n\nDynamic block");
    expect(prompt.estimatedTokens).toBe(Math.ceil(Buffer.byteLength(prompt.rendered, "utf8") / 4));
    expect(prompt.loadedFiles).toEqual(["persona.md", "AGENTS.md"]);
  });

  test("resolves duplicate IDs by lower priority before rendering", async () => {
    let losingRendererRan = false;
    const prompt = await buildPrompt(request, [file("rules/same.md", "rule", "File text")], [], [
      {
        id: "rules/same.md", priority: -1, content: "Plugin text", caller: "plugin:replacement", cacheHint: "static",
      },
      {
        id: "loser", priority: 50, caller: "plugin:loser", cacheHint: "dynamic",
        render: () => { losingRendererRan = true; return "should not run"; },
      },
      { id: "loser", priority: 40, content: "winner", caller: "plugin:winner", cacheHint: "static" },
    ], {});

    expect(prompt.sections.find(section => section.id === "rules/same.md")?.content).toBe("Plugin text");
    expect(prompt.sections.find(section => section.id === "loser")?.content).toBe("winner");
    expect(prompt.loadedFiles).toEqual([]);
    expect(losingRendererRan).toBe(false);
  });

  test("rejects equal-priority ID collisions", async () => {
    await expect(buildPrompt(request, [file("persona.md", "user", "Persona")], [], [
      { id: "persona", priority: 0, content: "Plugin persona", caller: "plugin:p", cacheHint: "static" },
    ], {})).rejects.toThrow(/collides/);
  });

  test("isolates mutable request objects for concurrent renderers", async () => {
    const observed: string[][] = [];
    const prompt = await buildPrompt(request, [], [], [
      {
        id: "mutator", priority: 1, caller: "plugin:a", cacheHint: "dynamic",
        render: req => { req.activePaths?.push("changed.ts"); return "first"; },
      },
      {
        id: "observer", priority: 2, caller: "plugin:b", cacheHint: "dynamic",
        render: req => { observed.push(req.activePaths ?? []); return "second"; },
      },
    ], {});

    expect(observed).toEqual([["src/main.ts"]]);
    expect(request.activePaths).toEqual(["src/main.ts"]);
    expect(prompt.sections.map(section => section.content)).toEqual(["first", "second"]);
  });

  test("builds a compact skill index", async () => {
    const skills: SkillSummary[] = [{
      name: "review", description: "Review a change", source: "workspace", path: "/work/skills/review/SKILL.md",
    }];
    const prompt = await buildPrompt(request, [], skills, [], {});
    expect(prompt.sections).toHaveLength(1);
    expect(prompt.sections[0]).toMatchObject({ id: "skillindex", content: "Available skills:\n- review: Review a change" });
  });

  test("fails with actionable budget details instead of clipping", async () => {
    try {
      await buildPrompt({ ...request, model: { id: "tiny", contextWindow: 2, maxOutputTokens: 0 } }, [file("AGENTS.md", "project", "Rules")], [], [], {
        bytesPerToken: 1,
        reserveFraction: 0,
      });
      throw new Error("Expected the prompt build to fail.");
    } catch (error) {
      expect(error).toBeInstanceOf(ContextBudgetError);
      expect(error).toMatchObject({
        neededTokens: 5,
        availableTokens: 2,
        offendingEntryId: "AGENTS.md",
      });
    }
  });

  test("fails when the persona exceeds its configured file limit", async () => {
    await expect(buildPrompt(request, [file("persona.md", "user", "persona")], [], [], {
      personaMaxBytesPerFile: 3,
    })).rejects.toMatchObject({
      code: "CONTEXT_BUDGET_EXCEEDED",
      offendingEntryId: "persona",
    });
  });

  test("counts tool schemas, attachments, and completion reserve against model capacity", async () => {
    await expect(buildPrompt({
      ...request,
      model: { id: "small", contextWindow: 10, maxOutputTokens: 2 },
      toolSchemaTokens: 3,
      attachmentTokens: 1,
    }, [file("AGENTS.md", "project", "123456")], [], [], { reserveFraction: 0.5, bytesPerToken: 1 }))
      .rejects.toMatchObject({ availableTokens: 4, neededTokens: 6 });
  });
});
