import { expect, test } from "bun:test";
import { validateJsonSchema } from "@windline/core";
import { CONTEXT_EDITABLE_FIELDS } from "@windline/sdk";
import { eventSchemas } from "../src/schemas.js";

test("every editable-fields declaration has a closed public event schema", () => {
  expect(Object.keys(eventSchemas).sort()).toEqual(Object.keys(CONTEXT_EDITABLE_FIELDS).sort());
  for (const schema of Object.values(eventSchemas)) {
    expect(schema.additionalProperties).toBe(false);
    expect(validateJsonSchema(schema, {}).valid).toBe(false);
  }
  const schema = eventSchemas["context@1:BuildPrompt"];
  const data = { sessionId: "s", projectId: "p", workspaceDir: "", ownerUserId: "u", caller: "plugin:test" };
  expect(validateJsonSchema(schema, data).valid).toBe(true);
  expect(validateJsonSchema(schema, { ...data, completionReserveTokens: -1 }).valid).toBe(false);
  expect(validateJsonSchema(schema, { ...data, content: "text" }).valid).toBe(false);
});
