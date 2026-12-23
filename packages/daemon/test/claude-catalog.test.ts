import assert from "node:assert/strict";
import test from "node:test";
import type { ModelInfo, ResolvedSettings } from "@anthropic-ai/claude-agent-sdk";
import { modelOptions } from "@unimux/daemon-protocol";
import { claudeProvider } from "../src/services/agent/providers/claude/adapter.js";

const model = (value: string, fields: Partial<ModelInfo> = {}): ModelInfo =>
  ({ value, displayName: value, description: "", ...fields });
function discover(rows: ModelInfo[], effective: ResolvedSettings["effective"], observe?: (selected: string) => unknown) {
  let selected = "";
  const provider = claudeProvider({
    executable: process.execPath,
    resolveSettings: async () => ({ effective, sources: [], provenance: {} }) as ResolvedSettings,
    loadQuery: async () => ({ options }) => {
      assert.equal(options.pathToClaudeCodeExecutable, process.execPath);
      assert.equal(options.persistSession, false);
      return {
        async *[Symbol.asyncIterator]() {}, async interrupt() {}, close() {},
        async supportedModels() { return rows; },
        async applyFlagSettings(flags) { selected = flags.model ?? ""; },
        ...(observe && { async getSettings() { return observe(selected); } }),
      };
    },
  });
  return provider.details!();
}

test("Claude discovers Ultracode per resolved model, independently of effort and requested flags", async () => {
  const rows = [
    model("default", { resolvedModel: "id" }),
    model("alias", { resolvedModel: "id", supportedEffortLevels: ["low", "medium"] }),
    model("disabled", { supportedEffortLevels: ["xhigh"] }),
    model("mismatch"), model("malformed"), model("failure"), model("other"),
  ];
  const { models } = await discover(rows, { ultracode: true }, selected => {
    if (selected === "failure") throw new Error("unavailable");
    const id = selected === "alias" || selected === "mismatch" ? "id" : selected;
    return { applied: { model: id, ultracodeAvailable: selected === "malformed" ? "yes" : selected !== "disabled",
      ultracodeRequested: true, ultracode: selected === "other" }, effective: { secret: "never expose" } };
  });
  assert.deepEqual(models.map(m => [m.id, m.options.find(o => o.id === "ultracode")?.defaultValue]), [
    ["alias", false], ["disabled", undefined], ["mismatch", undefined], ["malformed", undefined], ["failure", undefined], ["other", true],
  ]);
  assert.ok(!JSON.stringify(models).includes("never expose"));
});

test("Claude selects configured or verified native effort without adding a synthetic choice", async () => {
  let selected = "";
  const resets: string[] = [];
  const rows = ["configured", "automatic", "mismatch", "unknown"].map(value =>
    model(value, { resolvedModel: value + "-id", supportedEffortLevels: ["low", "high"] }));
  const provider = claudeProvider({
    executable: process.execPath,
    resolveSettings: async () => ({
      effective: { modelSettings: { "configured-id": { effortLevel: "high" } } }, sources: [], provenance: {},
    }),
    loadQuery: async () => () => ({
      async *[Symbol.asyncIterator]() {}, async interrupt() {}, close() {},
      async supportedModels() { return rows; },
      async applyFlagSettings(flags) {
        selected = flags.model!;
        if (flags.effortLevel === null) resets.push(selected);
      },
      async getSettings() {
        return { applied: {
          model: selected === "mismatch" ? "some-other-model" : selected + "-id",
          effort: selected === "unknown" ? "unsupported" : resets.length ? "low" : "high",
          ultracodeAvailable: true, ultracode: !resets.length,
        } };
      },
    }),
  });
  const { models } = await provider.details!();
  assert.deepEqual(models.map(row => {
    const effort = row.options.find(o => o.id === "effort");
    const workflow = row.options.find(o => o.id === "ultracode");
    assert.ok(effort?.type === "select" && effort.live);
    assert.deepEqual(effort.choices.map(c => c.id), ["low", "high"]);
    return [modelOptions(row).effort, workflow?.defaultValue];
  }), [
    ["high", true], ["low", true], [undefined, undefined], [undefined, true],
  ]);
  assert.deepEqual(resets, ["automatic", "mismatch", "unknown"]);
  assert.equal(modelOptions(models[1], { effort: "high" }).effort, "high");
  assert.equal(modelOptions(models[1], { effort: "default" }).effort, "low");
  assert.ok(!Object.hasOwn(modelOptions(models[3]), "effort"));
});

test("Claude omits unverifiable controls, respects both Auto restrictions and explicit effort opt-out", async () => {
  for (const policy of [{ disableAutoMode: "disable" }, { permissions: { disableAutoMode: "disable" } }] as const) {
    const { models } = await discover([model("test", { supportsFastMode: true, supportsAutoMode: true,
      supportsEffort: false, supportedEffortLevels: ["xhigh"] })], { ...policy, fastMode: true, fastModePerSessionOptIn: true });
    const options = models[0]!.options;
    assert.equal(options.find(o => o.id === "speed")?.defaultValue, "normal");
    assert.equal(options.find(o => o.id === "speed")?.preferenceScope, "session");
    assert.ok(!options.some(o => ["ultracode", "effort"].includes(o.id)));
    assert.ok(!options.some(o => o.type === "select" && o.choices.some(c => c.id === "auto")));
  }
});

test("Claude only remembers Fast when the SDK account permits a saved preference", async () => {
  for (const apiProvider of ["firstParty", "vertex", undefined, "failed"] as const) {
    const provider = claudeProvider({
      executable: process.execPath,
      resolveSettings: async () => ({ effective: { fastMode: true }, sources: [], provenance: {} }),
      loadQuery: async () => () => ({
        async *[Symbol.asyncIterator]() {}, async interrupt() {}, close() {},
        async supportedModels() { return [model("alias", { supportsFastMode: true })]; },
        async accountInfo() {
          if (apiProvider === "failed") throw new Error("Account unavailable");
          return { apiProvider };
        },
      }),
    });
    const { models } = await provider.details!();
    const speed = models[0]!.options.find(o => o.id === "speed");
    assert.ok(speed?.type === "select" && speed.choices.some(c => c.id === "fast"));
    assert.deepEqual([speed.preferenceScope, speed.defaultValue],
      apiProvider === "firstParty" ? ["model", "fast"] : ["session", "normal"], String(apiProvider));
  }
});

test("Claude keeps discovery input open for settings probes and closes it without a prompt", async () => {
  let ended = false;
  let reading: Promise<unknown> | undefined;
  const provider = claudeProvider({ executable: process.execPath, loadQuery: async () => ({ prompt }) => {
    reading = prompt[Symbol.asyncIterator]().next().then(result => { ended = true; return result; });
    return {
      async *[Symbol.asyncIterator]() {}, async interrupt() {}, close() {},
      async supportedModels() { return [model("selected")]; },
      async applyFlagSettings() { await new Promise(resolve => setImmediate(resolve)); },
      async getSettings() {
        if (ended) throw new Error("Query closed before response received");
        return { applied: { model: "selected", ultracodeAvailable: true, ultracode: false } };
      },
    };
  } });
  const { models } = await provider.details!();
  assert.ok(models[0]?.options.some(o => o.id === "ultracode"));
  assert.deepEqual(await reading, { value: undefined, done: true });
});

test("a stalled Claude control cannot hold discovery or its process open", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = Promise.withResolvers<void>();
  let closed = false;
  const provider = claudeProvider({ executable: process.execPath, loadQuery: async () => () => ({
    async *[Symbol.asyncIterator]() {}, async interrupt() {}, close() { closed = true; },
    supportedModels() { pending.resolve(); return new Promise(() => {}); },
  }) });
  const failed = assert.rejects(provider.details!(), /discovery timed out/);
  await pending.promise;
  t.mock.timers.tick(12_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closed, true);
  await failed;
});

test("verified Claude models survive a missing, rejected, incomplete or stalled policy read", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const failure of ["missing", "rejected", "incomplete", "stalled"]) {
    let closed = false;
    const ready = Promise.withResolvers<void>();
    const provider = claudeProvider({
      executable: process.execPath,
      async resolveSettings() {
        if (failure === "stalled") return new Promise<never>(() => {});
        if (failure === "rejected") throw new Error("Policy unavailable");
        if (failure === "missing") return;
        return { effective: {}, sources: [], provenance: {}, machinePolicy: { didNotLoad: ["file"] } };
      },
      loadQuery: async () => () => ({
        async *[Symbol.asyncIterator]() {}, async interrupt() {}, close() { closed = true; },
        async supportedModels() {
          ready.resolve();
          return [model("verified", { supportsAutoMode: true, supportsFastMode: true })];
        },
      }),
    });
    const result = provider.details!();
    await ready.promise;
    if (failure === "stalled") {
      await new Promise(resolve => setImmediate(resolve));
      t.mock.timers.tick(12_000);
    }
    const { models } = await result;
    assert.equal(closed, true);
    assert.equal(models[0]?.id, "verified");
    const choices = models[0]!.options.flatMap(o => o.type === "select" ? o.choices.map(c => c.id) : []);
    assert.ok(!choices.includes("auto") && !choices.includes("bypassPermissions"), failure);
    assert.ok(choices.includes("fast"));
    assert.equal(models[0]!.options.find(o => o.id === "speed")?.preferenceScope, "session");
  }
});

test("Claude respects the native list after canonical model overrides and effort caps are resolved", async () => {
  const settings: ResolvedSettings["effective"] = { maxEffortLevel: "medium", modelSettings: { "named": { maxEffortLevel: "max" } } };
  const provider = claudeProvider({
    executable: process.execPath,
    resolveSettings: async () => ({ effective: settings, sources: [{ source: "managed", settings }], provenance: {} }),
    loadQuery: async () => () => ({
      async *[Symbol.asyncIterator]() {}, async interrupt() {}, close() {},
      async supportedModels() { return [
        model("alias", { resolvedModel: "named[1m]", supportedEffortLevels: ["low", "medium", "high", "max"] }),
        model("limited", { supportedEffortLevels: ["low", "medium"] }),
      ]; },
    }),
  });
  const { models } = await provider.details!();
  assert.deepEqual(models.map(row => {
    const option = row.options.find(o => o.id === "effort");
    return option?.type === "select" && option.choices.map(c => c.id);
  }), [["low", "medium", "high", "max"], ["low", "medium"]]);
});

test("unverified Claude feature flags never enable Fast or Auto-review", async () => {
  const { models } = await discover([model("malformed", { supportsFastMode: "false", supportsAutoMode: "false" } as unknown as ModelInfo)], {});
  const choices = models[0]!.options.flatMap(o => o.type === "select" ? o.choices.map(c => c.id) : []);
  assert.ok(!choices.includes("auto") && !choices.includes("fast"));
});

test("a stalled optional settings read preserves the verified Claude catalog", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = Promise.withResolvers<void>();
  const late = Promise.withResolvers<unknown>();
  const catalog = discover([model("ready", { supportsFastMode: true }), model("slow")], {}, selected => {
    if (selected === "ready") return { applied: { model: selected, ultracodeAvailable: true } };
    pending.resolve();
    return late.promise;
  });
  await pending.promise;
  t.mock.timers.tick(12_000);
  const { models } = await catalog;
  assert.deepEqual(models.map(m => m.id), ["ready", "slow"]);
  const speed = models[0]!.options.find(o => o.id === "speed");
  assert.ok(speed?.type === "select" && speed.choices.some(c => c.id === "fast"));
  assert.ok(models[0]!.options.some(o => o.id === "ultracode"));
  late.resolve({ applied: { model: "slow", ultracodeAvailable: true } });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(!models[1]!.options.some(o => o.id === "ultracode"));
});
