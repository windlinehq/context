import { contextPermissions, type ContextScopeProvider, type ToolsScopeProvider, type ToolSpec, type ToolResult } from "@windline/sdk";
import { z } from "zod";

const input = z.strictObject({ name: z.string().min(1), file: z.string().min(1).optional() });
const spec: ToolSpec = {
  name: "read_skill", provider: "windline-context", idempotency: "read_only",
  description: "Read an available skill by name. Supply file to read a relative path bundled with that skill.",
  inputSchema: z.toJSONSchema(input), permission: contextPermissions.skillsRead, tags: ["skills"],
};

function failure(errorCode: NonNullable<ToolResult["errorCode"]>, text: string): ToolResult {
  return { isError: true, errorCode, content: [{ type: "text", text }] };
}

export function skillTool(context: ContextScopeProvider): ToolsScopeProvider {
  return {
    listTools(_, filter) {
      if ((filter?.prefix && !spec.name.startsWith(filter.prefix)) ||
          (filter?.names && !filter.names.includes(spec.name)) ||
          filter?.tags?.some(tag => !spec.tags?.includes(tag))) return [];
      return [structuredClone(spec)];
    },
    getTool: (_, name) => name === spec.name ? structuredClone(spec) : null,
    async invokeTool(call, request) {
      if (request.name !== spec.name) return failure("TOOL_NOT_FOUND", "Unknown skill tool.");
      const parsed = input.safeParse(request.input);
      if (!parsed.success) return failure("TOOL_INVALID_INPUT", "Supply a skill name and optional bundled file.");
      if (request.signal?.aborted) return failure("TOOL_ABORTED", "Skill read cancelled.");
      try {
        const result = await context.readSkill(call, {
          ...parsed.data, workspaceDir: request.workspaceDir ?? "", ownerUserId: request.ownerUserId,
        });
        if (request.signal?.aborted) return failure("TOOL_ABORTED", "Skill read cancelled.");
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("Permission denied:")) {
          return failure("TOOL_PERMISSION_DENIED", "Skill access denied.");
        }
        return failure("TOOL_EXECUTION_ERROR", "Unable to read this skill or bundled file.");
      }
    },
    // Skill reads are short lived. Never retain skill bodies in a second run history.
    cancelToolRun: () => false,
    getToolRun: () => null,
    listToolRuns: () => [],
  };
}
