# @windline/context

`windline-context` provides `context@1`, `tools@1` and `settings@1`. Agent pulls a system prompt, message decorations, transform rules and compaction guidance from it. Context reads files on demand and keeps plugin registrations in memory until Core stops. It owns no session database and makes no inference calls.

## Install from a checkout

Use Bun with a sibling Core checkout. For a new plugin directory in an existing Windline home, run these commands from this repository.

```sh
bun install --frozen-lockfile
plugin="${WINDLINE_HOME:?Set WINDLINE_HOME first}/plugins/windline-context"
mkdir "$plugin" &&
  cp -R windline.json src "$plugin/" &&
  ln -s "$PWD/node_modules" "$plugin/node_modules"
```

Core creates `data/windline-context/` under the home. Restart Core after installation or changes to `config.toml`. Only one provider of `context@1` can run.

### Permissions

Core checks each calling plugin's principal. A manifest declaration grants nothing. For Agent, grant the following permission to its existing service account, preserving its other grants.

```sh
service="$(bun ../core/bin/windline.ts principal resolve plugin:windline-agent)" &&
  test -n "$service" &&
  bun ../core/bin/windline.ts permission grant "$service" context.prompt.read
```

If the principal is unattached, provision Agent's service account first. Other consumers need their own accounts. Grant access only to trusted plugins, since the caller selects the workspace directory.

| Permission | Methods |
| --- | --- |
| `context.prompt.read` | `buildSystemPrompt`, `listInstructionFiles`, `decorateMessage`, `listEntries`, `listDecorators`, `listTransformRules`, `estimateTokens`, `computeBudget`, `getCompactionPrompt` |
| `context.skills.read` | `listSkills`, `readSkill` |
| `context.entries.write` | `addEntry`, `removeEntry` |
| `context.decorators.write` | `addDecorator`, `removeDecorator` |
| `context.transforms.write` | `addTransformRule`, `removeTransformRule` |

## Runtime settings

Open **Settings → Windline Context** to edit shared instructions, project overrides, rules, skill directories, prompt budgets and compaction preferences. The delegated account needs `settings.providers.windline-context.read` to view these settings and `settings.providers.windline-context.write` to edit them. Grant them only to trusted users. Readers can see the persona and writers can change which host files enter prompts for all users.

Save applies changes together to subsequent requests. The transform input limit requires a Core restart because the registry sets this limit when plugins register rules. Saved overrides persist in `data/windline-context/settings.json` with mode `0600`. Clearing an override restores the startup value or built-in default. The editor leaves `config.toml` and `persona.md` untouched. Saving an empty persona suppresses the file until you clear the override.

When Agent asks Context to calculate the budget, the Context threshold controls automatic compaction. Inference providers that trigger compaction themselves use their own limits.

## Files and configuration

Set shared paths in `[windline-context.global]` and project paths in `[windline-context.project]`. Context loads both on every pull. Global relative paths start at the host account’s home directory, which may differ from `WINDLINE_HOME`. Project relative paths start at the current project folder. Either table accepts absolute paths, `~/` and `../`.

```toml
[windline-context.global]
instructionGlobs = [".windline/AGENTS.md"]
ruleDirs = [".windline/rules"]
skillDirs = [".agents/skills", ".claude/skills"]

[windline-context.project]
instructionGlobs = ["AGENTS.md", "CLAUDE.md"]
ruleDirs = [".windline/rules", ".claude/rules"]
skillDirs = ["skills", ".agents/skills", ".claude/skills"]
```

Global lists default to empty. Project defaults are `AGENTS.md` and `CLAUDE.md`, both rule directories shown above, and `skills`. Each list replaces that field’s default. Use `[]` to disable it or `**/AGENTS.md` for recursive matches. The plugin still reads `persona.md` and `skills/*/SKILL.md` in its data directory. With no workspace, Context skips the project table.

The persona comes first, followed by global instructions and rules, then project instructions and rules. Files with identical bytes count once. Rules with a `paths` frontmatter key are skipped. Explicit file and directory paths can follow symlinks outside the project. Only configure sources you trust.

For compatibility, old flat paths are project paths and flat `skillDirs` adds to `skills`. Nested paths take precedence. The optional `[windline-context.projectInstructionGlobs]` table still replaces only project patterns by project ID or absolute workspace path. ID wins. `listInstructionFiles` only receives a path.

Project skills override global skills of the same name. The prompt lists skill names and descriptions. To let Agent load instructions, expose `windline-context/read_skill` and grant `context.skills.read` to Agent and the intended user. The tool takes `{"name":"review"}` or `{"name":"review","file":"notes.md"}`. It uses the same permission, hooks and bundled file checks as `readSkill`. Bundled paths must stay inside the skill directory. Binary data uses base64 with a MIME type.

## Contributing from another plugin

Declare `"require": ["context@1"]` to register during initialization. Use `want` for an optional dependency and check provider availability before calling. For example, a plugin with `context.entries.write` can register a prompt section during `init`.

```ts
await context.scope("context@1").call("addEntry", {
  id: "review-guidance",
  priority: 50,
  content: "When reviewing changes, cite the affected file and line.",
});
```

An entry supplies either static `content` or a `render(request)` callback. Returning `null` omits that contribution for this pull. A separate memory plugin could read its own notes inside a renderer. The renderer receives request metadata. Context does not persist those notes.

Static sections come first, then dynamic sections. Within each group, lower priorities run first, with ties sorted by ID. File priorities start at zero in discovery order, followed by the skill index. An explicit `cacheHint` overrides the default based on content or renderer. For the same ID, a lower number wins and equal priority is an error. Only the registering principal can remove its contribution. Decorators and transform rules follow the same priority and ID rules, with a single winner per ID.

Decorators receive metadata for user, assistant and tool messages. They must be deterministic and can filter by channel. Transform rules are checked with WebAssembly RE2 at registration. Agent applies them to user text and tool results and keeps the originals. Defaults are priority 100, both targets and a 65536-byte cap. Set a smaller per-rule cap with `maxInputBytes`. Use `onLimit = "fail"` to block oversized input or leave the default `"skip"` to skip and log. Each rule mutation increments the snapshot version and emits `TransformRulesChanged`.

Core's `PluginMIA` suspends the affected plugin's callbacks until restart. `PluginKIA` and `PluginUnloaded` remove its registrations. Hooks receive metadata, counts and identifiers. Only `BuildPrompt.completionReserveTokens` is editable. Cancelling `DecorateMessage` returns an empty list. Cancelling a build, skill read, entry addition or rule addition rejects the call. A notification after a rule change cannot undo the mutation.

## Budgeting

Prompt overflow and violations of `personaMaxBytesPerFile` raise the SDK's `ContextBudgetError`. The error identifies the offending entry, the tokens needed and the available budget. Context never clips a file. A caller can set `systemPromptBudgetTokens` as a ceiling. With a known model window, tool schemas, attachments and a completion reserve also reduce available space.

| Setting | Default | Meaning |
| --- | ---: | --- |
| `bytesPerToken` | 4 | Divide UTF-8 bytes by this value and round up |
| `defaultMaxOutputTokens` | 4096 | Output limit when the model omits it |
| `reserveFraction` | 0.25 | Cap the default completion reserve at this fraction of the window. An explicit reserve wins |
| `compactionThreshold` | 0.8 | Recommend compaction when projected usage reaches this share of the window |
| `targetHistoryFraction` | 0.6 | Share of capacity left after prompt, tools, attachments and output reserve to target for history |
| `defaultContextWindow` | 128000 | Reference window for compaction guidance when the SDK supplies no model |
| `preserveRecentFraction` | 0.25 | Fraction of the target history to keep verbatim |
| `maxPreserveRecentTokens` | 8192 | Upper bound on the suggested verbatim tail |

## Development

Install Core's dependencies and build its SDK first. Run `bun run typecheck` and `bun test` here. The Core tests load the plugin into temporary homes. With a sibling Agent checkout and its dependencies installed, the integration test also sends a message through Agent to a local inference stub and checks the handoff, the stored original and search reindexing after rule changes.
