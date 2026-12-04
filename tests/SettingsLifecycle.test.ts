import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute, { contributeWithCli } from "../index.server";
import { DEFAULT_CONFIG } from "../server/Policy";
import { FileDispatchStore } from "../server/StateStore";

test("transient startup settings failures fail closed and recover monitoring setup", async () => {
  const folder = await mkdtemp(join(tmpdir(), "paseo-settings-recovery-"));
  const originalHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = folder;
  let cleanup: (() => void) | undefined;
  try {
    let reads = 0;
    let diagnostics!: () => Promise<{ scanError: string | null }>;
    const fakeSettings = {
      read: async () => {
        reads += 1;
        if (reads <= 2) throw new Error("transient settings storage failure - private error");
        return { status: "ready" as const, revision: "ready-revision",
          values: { ...DEFAULT_CONFIG, enabled: false } };
      },
      subscribe: () => () => {},
    };
    const fakeServer = {
      registerSettings: () => fakeSettings,
      addHook: () => () => {},
      handle: (_rpc: unknown, handler: () => Promise<{ scanError: string | null }>) => {
        diagnostics = handler;
      },
    } as unknown as PluginServerContext;
    cleanup = contribute(fakeServer);

    await new Promise<void>((resolve) => setTimeout(resolve, 75));
    assert.ok(reads >= 2, "startup must invoke the fail-closed settings recovery path");
    assert.equal((await diagnostics()).scanError, "settings-unavailable");

    await new Promise<void>((resolve) => setTimeout(resolve, 2_150));
    assert.ok(reads >= 3, "retry must occur without an operator toggle or reload");
    assert.equal((await diagnostics()).scanError, null);
  } finally {
    cleanup?.();
    if (originalHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = originalHome;
    await rm(folder, { recursive: true, force: true });
  }
});

test("a completed turn cannot receive a handoff even while its quota refresh is pending", async () => {
  const folder = await mkdtemp(join(tmpdir(), "paseo-turn-lifecycle-"));
  const originalHome = process.env.PASEO_HOME;
  process.env.PASEO_HOME = folder;
  let cleanup: (() => void) | undefined;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const agentId = "lifecycle-agent";
  const fiveHourReset = new Date(Date.now() + 3600_000).toISOString();
  const weeklyReset = new Date(Date.now() + 86400_000).toISOString();
  let running = false;
  let refreshes = 0;
  let sends = 0;
  let diagnostics!: () => Promise<{ busy: boolean; lastScanAt: number | null }>;
  const hooks = new Map<string, (event: { agent: { id: string }; turnId: string }) => Promise<void>>();
  const waitFor = async (predicate: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 300; i++) {
      if (await predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("lifecycle probe timed out");
  };
  try {
    const server = {
      registerSettings: () => ({
        read: async () => ({ status: "ready", revision: "fixed",
          values: { ...DEFAULT_CONFIG, enabled: true, dryRun: false } }),
        subscribe: () => () => {},
      }),
      addHook: (name: string, fn: (event: { agent: { id: string }; turnId: string }) => Promise<void>) => {
        hooks.set(name, fn);
        return () => { hooks.delete(name); };
      },
      handle: (_rpc: unknown, handler: typeof diagnostics) => { diagnostics = handler; },
    } as unknown as PluginServerContext;
    cleanup = contributeWithCli(server, async (args) => {
      if (args[0] === "agent" && args[1] === "ls") {
        return JSON.stringify([{ id: agentId, cwd: folder, status: running ? "running" : "idle" }]);
      }
      if (args[0] === "agent" && args[1] === "inspect") {
        return JSON.stringify({ Id: agentId, Cwd: folder, Status: running ? "running" : "idle", Provider: "codex" });
      }
      if (args[0] === "usage" && args[1] === "ls") {
        if (args.includes("--refresh") && ++refreshes === 3) await gate;
        return JSON.stringify([{ id: "account", sourceId: "codex", successfulAt: new Date().toISOString(),
          report: { status: "available", windows: [
            { id: "five_hour", remainingPct: 5, resetsAt: fiveHourReset },
            { id: "weekly", remainingPct: 50, resetsAt: weeklyReset },
          ] } }]);
      }
      if (args[0] === "agent" && args[1] === "send") { sends++; return "{}"; }
      if (args[0] === "agent" && args[1] === "logs") return "";
      throw new Error("unexpected fixture CLI operation");
    });
    await waitFor(async () => { const d = await diagnostics(); return d.lastScanAt !== null && !d.busy; });
    running = true;
    await hooks.get("agent.turn.before")!({ agent: { id: agentId }, turnId: "turn-a" });
    await waitFor(() => refreshes === 3);
    running = false;
    await hooks.get("agent.turn.after")!({ agent: { id: agentId }, turnId: "turn-a" });
    release();
    await waitFor(async () => !(await diagnostics()).busy);
    assert.equal(sends, 0);
    assert.equal((await new FileDispatchStore().list()).length, 0);
    running = true;
    await hooks.get("agent.turn.before")!({ agent: { id: agentId }, turnId: "turn-b" });
    await waitFor(async () => sends === 1 && !(await diagnostics()).busy);
    const receipts = await new FileDispatchStore().list();
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].turnId, "turn-b");
    assert.equal(receipts[0].stage, "accepted");
  } finally {
    release();
    cleanup?.();
    if (originalHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = originalHome;
    await rm(folder, { recursive: true, force: true });
  }
});
