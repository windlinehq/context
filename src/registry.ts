import { RE2 } from "re2-wasm";
import { DEFAULT_TRANSFORM_RULE_PRIORITY } from "@windline/sdk";
import type {
  AddContextEntryResult,
  AddMessageDecoratorResult,
  AddTransformRuleResult,
  ContextEntryInput,
  ContextEntrySummary,
  ContextSectionCacheHint,
  MessageDecoratorInput,
  MessageDecoratorMetadata,
  MessageDecoratorSummary,
  MessageTransformRule,
  RemoveTransformRuleResult,
  TransformRulesSnapshot,
  TransformTarget,
} from "@windline/sdk";

type RegisteredEntry = ContextEntryInput & {
  caller: string;
  cacheHint: ContextSectionCacheHint;
};

interface RegisteredDecorator {
  caller: string;
  input: MessageDecoratorInput;
}

interface RegisteredTransform {
  caller: string;
  rule: MessageTransformRule & { priority: number; targets: TransformTarget[]; maxInputBytes: number; onLimit: "skip" | "fail" };
  compiled: RE2;
}

const DEFAULT_TRANSFORM_TARGETS: readonly TransformTarget[] = ["user", "toolResult"];

function record(value: unknown, what: string): asserts value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${what} must be an object.`);
  }
}

function validateId(value: unknown, what: string): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${what} id must be a non-empty string.`);
  }
}

function validateCaller(value: unknown): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError("Caller must be a non-empty string.");
  }
}

function validatePriority(value: unknown, what: string): asserts value is number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`${what} priority must be a finite number.`);
  }
}

// Core lifecycle events identify the base plugin, including all its scoped principals.
export function pluginPrincipal(caller: string): string {
  return caller.split(":", 2).join(":");
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** In-memory registration state used by the windline-context provider. */
export class Registry {
  private readonly entriesById = new Map<string, RegisteredEntry>();
  private readonly decorators = new Map<string, RegisteredDecorator>();
  private readonly transformRules = new Map<string, RegisteredTransform>();
  private readonly quarantinedPlugins = new Set<string>();
  private transformVersion = 0;

  constructor(
    private readonly maxInputBytes: number,
    private readonly warn: (message: string) => void,
  ) {
    if (!Number.isSafeInteger(maxInputBytes) || maxInputBytes < 0) {
      throw new RangeError("maxInputBytes must be a non-negative safe integer.");
    }
    if (typeof warn !== "function") throw new TypeError("warn must be a function.");
  }

  get version(): number {
    return this.transformVersion;
  }

  get ruleCount(): number {
    return this.transformRules.size;
  }

  addEntry(caller: string, entry: ContextEntryInput): AddContextEntryResult {
    validateCaller(caller);
    record(entry, "Context entry");
    validateId(entry.id, "Context entry");
    validatePriority(entry.priority, "Context entry");
    if (entry.title !== undefined && typeof entry.title !== "string") {
      throw new TypeError("Context entry title must be a string.");
    }
    if (entry.content !== undefined && typeof entry.content !== "string") {
      throw new TypeError("Context entry content must be a string.");
    }
    if (entry.render !== undefined && typeof entry.render !== "function") {
      throw new TypeError("Context entry render must be a function.");
    }
    if ((entry.content === undefined) === (entry.render === undefined)) {
      throw new TypeError("Context entry must provide exactly one of content or render.");
    }
    if (entry.cacheHint !== undefined && entry.cacheHint !== "static" && entry.cacheHint !== "dynamic") {
      throw new TypeError('Context entry cacheHint must be "static" or "dynamic".');
    }

    const existing = this.entriesById.get(entry.id);
    if (existing) {
      if (existing.priority === entry.priority) {
        throw new Error(`Context entry ${JSON.stringify(entry.id)} already exists at priority ${entry.priority}.`);
      }
      if (existing.priority < entry.priority) return { id: entry.id, replaced: false };
    }

    this.entriesById.set(entry.id, {
      id: entry.id,
      priority: entry.priority,
      ...(entry.title === undefined ? {} : { title: entry.title }),
      cacheHint: entry.cacheHint ?? (entry.render === undefined ? "static" : "dynamic"),
      ...(entry.content === undefined ? {} : { content: entry.content }),
      ...(entry.render === undefined ? {} : { render: entry.render }),
      caller,
    });
    return { id: entry.id, replaced: existing !== undefined };
  }

  removeEntry(caller: string, id: string): void {
    validateCaller(caller);
    validateId(id, "Context entry");
    const entry = this.entriesById.get(id);
    if (!entry) return;
    if (entry.caller !== caller) throw new Error(`Caller does not own context entry ${JSON.stringify(id)}.`);
    this.entriesById.delete(id);
  }

  listEntries(): ContextEntrySummary[] {
    return this.sortedEntries().map(({ id, priority, title, cacheHint, caller, render }) => ({
      id,
      priority,
      ...(title === undefined ? {} : { title }),
      cacheHint,
      caller,
      dynamic: render !== undefined,
    }));
  }

  /** Returns entries in prompt order, omitting dynamic renderers owned by quarantined plugins. */
  entries(): Array<ContextEntryInput & { caller: string; cacheHint: ContextSectionCacheHint }> {
    return this.sortedEntries()
      .filter((entry) => {
        if (entry.render === undefined || !this.quarantinedPlugins.has(pluginPrincipal(entry.caller))) return true;
        this.safeWarn(`Skipped dynamic context entry ${JSON.stringify(entry.id)} because its owner is quarantined.`);
        return false;
      })
      .map(entry => ({ ...entry }));
  }

  addDecorator(caller: string, input: MessageDecoratorInput): AddMessageDecoratorResult {
    validateCaller(caller);
    record(input, "Message decorator");
    validateId(input.id, "Message decorator");
    validatePriority(input.priority, "Message decorator");
    if (typeof input.decorate !== "function") throw new TypeError("Message decorator must provide a decorate function.");
    if (input.channels !== undefined && (!Array.isArray(input.channels) || input.channels.some((item) => typeof item !== "string"))) {
      throw new TypeError("Message decorator channels must be an array of strings.");
    }

    const existing = this.decorators.get(input.id);
    if (existing?.input.priority === input.priority) {
      throw new Error(`Message decorator ${JSON.stringify(input.id)} already exists at priority ${input.priority}.`);
    }
    if (existing && existing.input.priority < input.priority) return { id: input.id };
    this.decorators.set(input.id, {
      caller,
      input: {
        id: input.id,
        priority: input.priority,
        ...(input.channels === undefined ? {} : { channels: [...input.channels] }),
        decorate: input.decorate,
      },
    });
    return { id: input.id };
  }

  removeDecorator(caller: string, id: string): void {
    validateCaller(caller);
    validateId(id, "Message decorator");
    const registration = this.decorators.get(id);
    if (!registration) return;
    if (registration.caller !== caller) throw new Error(`Caller does not own message decorator ${JSON.stringify(id)}.`);
    this.decorators.delete(id);
  }

  listDecorators(): MessageDecoratorSummary[] {
    return this.sortedDecorators().map(({ caller, input }) => ({
      id: input.id,
      priority: input.priority,
      ...(input.channels === undefined ? {} : { channels: [...input.channels] }),
      caller,
    }));
  }

  async decorateMessage(meta: MessageDecoratorMetadata): Promise<string[]> {
    const result: string[] = [];
    const registrations = this.sortedDecorators();
    for (const registration of registrations) {
      const { input, caller } = registration;
      if (this.decorators.get(input.id) !== registration) continue;
      if (this.quarantinedPlugins.has(pluginPrincipal(caller))) {
        this.safeWarn(`Skipped message decorator ${JSON.stringify(input.id)} because its owner is quarantined.`);
        continue;
      }
      if (input.channels !== undefined && !input.channels.includes(meta.channel ?? "")) continue;
      // Give every callback a new metadata graph so mutation cannot affect the next callback.
      const { decorate } = input;
      const value = await decorate(structuredClone(meta));
      if (value === null) continue;
      if (typeof value !== "string") {
        throw new TypeError(`Message decorator ${JSON.stringify(input.id)} returned a non-string value.`);
      }
      result.push(value);
    }
    return result;
  }

  addTransformRule(caller: string, rule: MessageTransformRule): AddTransformRuleResult {
    validateCaller(caller);
    record(rule, "Message transform rule");
    validateId(rule.id, "Message transform rule");
    if (rule.priority !== undefined) validatePriority(rule.priority, "Message transform rule");
    if (typeof rule.pattern !== "string") throw new TypeError("Message transform pattern must be a string.");
    if (typeof rule.replace !== "string") throw new TypeError("Message transform replacement must be a string.");
    if (rule.targets !== undefined && (!Array.isArray(rule.targets) || rule.targets.some((target) => target !== "user" && target !== "toolResult"))) {
      throw new TypeError('Message transform targets must contain only "user" and "toolResult".');
    }
    if (rule.maxInputBytes !== undefined && (!Number.isSafeInteger(rule.maxInputBytes) || rule.maxInputBytes < 0 || rule.maxInputBytes > this.maxInputBytes)) {
      throw new RangeError(`Message transform maxInputBytes must be between 0 and ${this.maxInputBytes}.`);
    }
    if (rule.onLimit !== undefined && rule.onLimit !== "skip" && rule.onLimit !== "fail") {
      throw new TypeError('Message transform onLimit must be "skip" or "fail".');
    }

    const priority = rule.priority ?? DEFAULT_TRANSFORM_RULE_PRIORITY;
    // Agent caches compiled expressions by version and ID, so each snapshot must have unique IDs.
    const existing = this.transformRules.get(rule.id);
    if (existing?.rule.priority === priority) {
      throw new Error(`Message transform rule ${JSON.stringify(rule.id)} already exists at priority ${priority}.`);
    }
    // RE2 rejects lookarounds, backreferences, and other non-RE2 constructs at registration.
    const compiled = new RE2(rule.pattern, "gu");
    if (existing && existing.rule.priority < priority) return { id: rule.id, version: this.version };
    const normalized: RegisteredTransform["rule"] = {
      id: rule.id,
      priority,
      pattern: rule.pattern,
      replace: rule.replace,
      targets: rule.targets === undefined ? [...DEFAULT_TRANSFORM_TARGETS] : [...rule.targets],
      maxInputBytes: rule.maxInputBytes ?? this.maxInputBytes,
      onLimit: rule.onLimit ?? "skip",
    };
    this.transformRules.set(rule.id, { caller, rule: normalized, compiled });
    this.transformVersion++;
    return { id: rule.id, version: this.transformVersion };
  }

  removeTransformRule(caller: string, id: string): RemoveTransformRuleResult {
    validateCaller(caller);
    validateId(id, "Message transform rule");
    const registration = this.transformRules.get(id);
    if (registration && registration.caller !== caller) {
      throw new Error(`Caller does not own message transform rule ${JSON.stringify(id)}.`);
    }
    if (this.transformRules.delete(id)) this.transformVersion++;
    return { version: this.transformVersion };
  }

  listTransformRules(): TransformRulesSnapshot {
    return {
      version: this.transformVersion,
      rules: this.sortedTransforms().map(({ rule }) => structuredClone(rule)),
    };
  }

  quarantine(plugin: string): void {
    validateCaller(plugin);
    this.quarantinedPlugins.add(plugin);
  }

  cleanup(plugin: string): void {
    validateCaller(plugin);
    for (const [id, entry] of this.entriesById) {
      if (pluginPrincipal(entry.caller) === plugin) this.entriesById.delete(id);
    }
    for (const [key, registration] of this.decorators) {
      if (pluginPrincipal(registration.caller) === plugin) this.decorators.delete(key);
    }
    let removedRules = false;
    for (const [key, registration] of this.transformRules) {
      if (pluginPrincipal(registration.caller) === plugin) {
        this.transformRules.delete(key);
        removedRules = true;
      }
    }
    if (removedRules) this.transformVersion++;
    this.quarantinedPlugins.delete(plugin);
  }

  clear(): void {
    const removedRules = this.transformRules.size > 0;
    this.entriesById.clear();
    this.decorators.clear();
    this.transformRules.clear();
    this.quarantinedPlugins.clear();
    if (removedRules) this.transformVersion++;
  }

  private sortedEntries(): RegisteredEntry[] {
    return [...this.entriesById.values()].sort((a, b) =>
      (a.cacheHint === b.cacheHint ? 0 : a.cacheHint === "static" ? -1 : 1) ||
      a.priority - b.priority ||
      compareIds(a.id, b.id),
    );
  }

  private sortedDecorators(): RegisteredDecorator[] {
    return [...this.decorators.values()].sort((a, b) =>
      a.input.priority - b.input.priority || compareIds(a.input.id, b.input.id),
    );
  }

  private sortedTransforms(): RegisteredTransform[] {
    return [...this.transformRules.values()].sort((a, b) =>
      a.rule.priority - b.rule.priority || compareIds(a.rule.id, b.rule.id),
    );
  }

  private safeWarn(message: string): void {
    try {
      this.warn(message);
    } catch {
      // Logging failures must not re-enable a quarantined callback.
    }
  }
}
