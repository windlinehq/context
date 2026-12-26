import type { CliDocSpec, ConfigValue, PluginRunInvocation } from "@windline/sdk";
import type { Config } from "./config.js";

const doc: CliDocSpec = {
  title: "Windline Context",
  command: "windline plugin context",
  sections: [{ title: "Configuration", commands: [{
    name: "setup",
    hint: "Choose a persona mode and default project instruction sources",
    tip: "Run in a terminal. Edit inline persona text or custom instruction paths in Core configuration.",
  }] }],
};

const personaMode = (persona: string | undefined) =>
  persona === undefined ? "Use persona.md if present" : persona === "" ? "Disabled" : "Inline persona";

export async function run({ args: input, cli, context, token, userId }: PluginRunInvocation) {
  if (!cli) throw new Error("Update Windline Core to use the Context CLI.");
  const { io, prompts } = cli;
  try {
    const help = cli.parseHelpTopic(input, doc);
    if (help) {
      const message = cli.renderHelp(doc, help);
      if (!message) return cli.printUsageError("Unknown help topic.", doc);
      io.out(message);
      return 0;
    }
    if (userId !== "root") throw new Error("Run this command from the local Windline CLI.");
    const args = input.length || !cli.interactive ? input : await cli.browseMenu(doc);
    if (!args) return 0;
    if (args[0] !== "setup") return cli.printUsageError("Choose setup.", doc);
    if (args.length !== 1 || !cli.interactive) {
      return cli.printUsageError("Run setup in a terminal without options.", doc, ["setup"]);
    }

    const { revision, values } = await context.config.describe(token, context.name);
    const current = values as Config;
    const currentPersona = personaMode(current.persona);
    const persona = await prompts.select("Where should Context get its shared persona?", [
      { value: "keep", label: `Keep current (${currentPersona})` },
      { value: "file", label: "Use persona.md if present" },
      { value: "off", label: "Disable the shared persona" },
    ]);

    const patterns = current.project?.instructionGlobs ?? current.instructionGlobs;
    const currentInstructions = patterns === undefined ? "Built-in files"
      : patterns.length === 0 ? "Disabled" : "Configured patterns";
    const instructions = await prompts.select("Which instruction files should Context look for by default in projects?", [
      { value: "keep", label: `Keep current (${currentInstructions})` },
      { value: "builtin", label: "Use AGENTS.md and CLAUDE.md at the project root" },
      { value: "off", label: "Disable the default project instruction files" },
    ]);

    const patch: Record<string, ConfigValue> = {};
    const changes: [string, string][] = [];
    if (persona === "file" && current.persona !== undefined) {
      patch.persona = null;
      changes.push(["Shared persona", `${currentPersona} -> Use persona.md if present`]);
    } else if (persona === "off" && current.persona !== "") {
      patch.persona = "";
      changes.push(["Shared persona", `${currentPersona} -> Disabled`]);
    }
    if (patch.persona !== undefined && current.persona) {
      changes.push(["Inline persona text", "Remove from config.toml"]);
    }
    if (instructions === "builtin" && patterns !== undefined) {
      if (current.project?.instructionGlobs !== undefined) {
        const { instructionGlobs: _, ...sources } = current.project;
        patch.project = Object.keys(sources).length ? sources : null;
      }
      if (current.instructionGlobs !== undefined) patch.instructionGlobs = null;
      changes.push(["Default project instruction files", `${currentInstructions} -> AGENTS.md and CLAUDE.md at the project root`]);
    } else if (instructions === "off" && patterns?.length !== 0) {
      patch.project = { ...current.project, instructionGlobs: [] };
      changes.push(["Default project instruction files", `${currentInstructions} -> Disabled`]);
    }

    if (!changes.length) {
      io.out("Context defaults already match your choices.");
      return 0;
    }

    io.out(cli.keyValues(changes));
    if (patch.project !== undefined || patch.instructionGlobs !== undefined) {
      io.out("Per-project overrides take precedence over these defaults.");
    }
    if (!await prompts.confirm("Save these Context defaults?", false)) {
      io.out("Context setup cancelled.");
      return 0;
    }
    await context.config.patch(token, context.name, revision, patch);
    io.out("Saved Context defaults for future prompts. Run windline config validate to check the saved file.");
    return 0;
  } catch (error) {
    return cli.printError(error);
  }
}
