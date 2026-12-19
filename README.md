# @windline/context

`windline-context` provides `context@1` and `settings@1`. Agent pulls a system prompt, message decorations, transform rules and compaction guidance from it. Context reads files on demand and keeps plugin registrations in memory until Core stops. It owns no session database and makes no inference calls.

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

Open **Settings → Windline Context** to edit shared instructions, project overrides, rules, skill directories, prompt budgets and compaction preferences. The delegated account needs `settings.providers.windline-context.read` to view these settings and `settings.providers.windline-context.write` to edit them. Grant them only to trusted users. Readers can see the persona and writers can change which workspace files enter prompts for all users.

Save applies changes together to subsequent requests. The transform input limit requires a Core restart because the registry sets this limit when plugins register rules. Saved overrides persist in `data/windline-context/settings.json` with mode `0600`. Clearing an override restores the startup value or built-in default. The editor leaves `config.toml` and `persona.md` untouched. Saving an empty persona suppresses the file until you clear the override.

When Agent asks Context to calculate the budget, the Context threshold controls automatic compaction. Inference providers that trigger compaction themselves use their own limits.

## Files and configuration

The optional `data/windline-context/persona.md` supplies the `persona` section. With an empty workspace, only home files and plugin contributions are available. Otherwise each pull reads the selected workspace instructions and Markdown rules. Identical UTF-8 file bytes count once, including across the persona, instructions and rules. Line endings and a byte order mark affect this comparison.

The following example goes in the home's `config.toml`. All settings are optional.

```toml
[windline-context]
instructionGlobs = ["AGENTS.md", "CLAUDE.md"]
ruleDirs = [".windline/rules", ".claude/rules"]
skillDirs = [".agents/skills"]
personaMaxBytesPerFile = 131072
maxInputBytes = 65536

[windline-context.projectInstructionGlobs]
"example-project" = ["GUIDE.md", "docs/instructions/*.md"]
"/workspace/example" = ["GUIDE.md"]
```

Globs are relative to the workspace root. The defaults select root files. Use `**/AGENTS.md` to include nested instructions. A project ID overrides the workspace path, which overrides the global list. Each list replaces the previous one. An empty list disables instruction matches. `listInstructionFiles` has no project ID parameter, so use an absolute workspace path for an override that also applies there.

Context applies Markdown rules from `ruleDirs` to the whole workspace. It skips rules with a `paths` key in their YAML frontmatter so that conditional instructions never apply globally.

Skills come from `skills/*/SKILL.md` in the workspace and the plugin data directory. `skillDirs` adds workspace directories. Workspace skills take precedence over home skills of the same name. A skill without a declared name uses its directory name. The prompt includes a `skillindex` with names and descriptions from YAML frontmatter. Request a skill with `readSkill({ workspaceDir, name })` to get its body and bundled paths. Add `file` to read a relative path inside that skill directory. Text uses UTF-8 and binary files use base64 with a MIME type.

## Contributing from another plugin

Declare `"require": ["context@1"]` to register during initialization. Use `want` for an optional dependency and check provider availability before calling. For example, a plugin with `context.entries.write` can register a prompt section during `init`.

```ts
await context.scope("context@1").call("addEntry", {
  id: "review-guidance",
  priority: 50,
  content: "When reviewing changes, cite the affected file and line.",
});
```

An entry supplies either static `content` or a `render(request)` callback. Returning `null` omits that contribution for this pull. A separate memory plugin could read its own notes inside a renderer. The renderer receives request metadata. Context does not persist those notes or expose tools.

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
