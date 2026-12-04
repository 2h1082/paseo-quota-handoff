import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { QuotaCoordinator, type AgentTarget } from "../server/Coordinator";
import { DEFAULT_CONFIG, sameEligibleWindows, type QuotaWindows } from "../server/Policy";
import { FileDispatchStore } from "../server/StateStore";

const now = Date.now();
const account = (remaining: number, weekly = 50, key = "account-a"): QuotaWindows => ({
  five_hour: {
    status: "available", period: "five_hour", sourceId: "codex", accountKey: key,
    windowId: "5h", resetAt: new Date(now + 3600_000).toISOString(),
    fetchedAt: now, remainingPercent: remaining, durationMinutes: 300,
  },
  weekly: {
    status: "available", period: "weekly", sourceId: "codex", accountKey: key,
    windowId: "week", resetAt: new Date(now + 86400_000).toISOString(),
    fetchedAt: now, remainingPercent: weekly, durationMinutes: 10080,
  },
});

async function fixture(
  run: (context: {
    targets: AgentTarget[]; calls: Array<{ id: string; refresh: boolean }>;
    sent: string[]; scan: () => Promise<void>; store: FileDispatchStore;
  }) => Promise<void>,
  quota: (id: string, refresh: boolean) => Promise<QuotaWindows> = async () => account(5),
) {
  const root = await mkdtemp(join(tmpdir(), "active-quota-"));
  const targets: AgentTarget[] = [];
  const calls: Array<{ id: string; refresh: boolean }> = [];
  const sent: string[] = [];
  const store = new FileDispatchStore(join(root, "State.json"));
  const coordinator = new QuotaCoordinator({
    hostId: "test-host", now: () => now,
    settings: async () => ({ ...DEFAULT_CONFIG, enabled: true, dryRun: false }),
    agents: async () => targets.map((agent) => ({ ...agent, cwd: root })),
    quota: async (id, refresh) => { calls.push({ id, refresh }); return quota(id, refresh); },
    send: async (id) => { sent.push(id); },
    output: async () => "", store,
  });
  try { await run({ targets, calls, sent, scan: () => coordinator.scan(), store }); }
  finally { await rm(root, { recursive: true, force: true }); }
}

function agent(id: string, busy = true): AgentTarget {
  return { id, cwd: "", isActive: true, isBusy: busy, isChild: false, supportsSteer: busy };
}

test("historical idle agents are excluded before quota I/O and cannot receive a handoff", async () => {
  await fixture(async ({ targets, calls, sent, scan, store }) => {
    targets.push(...Array.from({ length: 47 }, (_, i) => agent("idle-" + i, false)));
    await scan();
    assert.equal(calls.length, 0);
    assert.deepEqual(sent, []);
    assert.equal((await store.list()).length, 0);
    targets.push(agent("working"));
    await scan();
    assert.ok(calls.every((call) => call.id === "working"));
    assert.deepEqual(sent, ["working"]);
  });
});

test("an exhausted account cannot dispatch even if the other window is eligible", async () => {
  for (const quota of [account(0, 5), account(5, 0), account(0, 0)]) {
    await fixture(async ({ targets, sent, scan, store }) => {
      targets.push(agent("working"));
      await scan();
      assert.deepEqual(sent, []);
      assert.equal((await store.list()).length, 0);
    }, async () => quota);
  }
});

test("the final authorization rejects zero in either window, including a disabled window", () => {
  const claimed = account(5).five_hour;
  assert.equal(claimed.status, "available");
  if (claimed.status !== "available") throw new Error("invalid fixture");
  const config = { ...DEFAULT_CONFIG, enabled: true, dryRun: false, weekly: { enabled: false, remainingThresholdPercent: 10 } };
  assert.equal(sameEligibleWindows([claimed], account(5, 50), config, now), true);
  assert.equal(sameEligibleWindows([claimed], account(0, 50), config, now), false);
  assert.equal(sameEligibleWindows([claimed], account(5, 0), config, now), false);
});

test("fresh account data is checked even when the cached value is above threshold", async () => {
  await fixture(async ({ targets, calls, sent, scan }) => {
    targets.push(agent("working"));
    await scan();
    assert.ok(calls.some((call) => call.refresh));
    assert.deepEqual(sent, ["working"]);
  }, async (_id, refresh) => account(refresh ? 5 : 70));
});

test("same-account scans share a fresh observation but each candidate retains its scoped preclaim check", async () => {
  await fixture(async ({ targets, calls, sent, scan }) => {
    targets.push(agent("a"), agent("b"), agent("c"));
    await scan();
    assert.deepEqual(sent.sort(), ["a", "b", "c"]);
    assert.equal(calls.filter((call) => !call.refresh).length, 3);
    assert.equal(calls.filter((call) => call.refresh).length, 4);
    for (const id of ["a", "b", "c"]) assert.ok(calls.some((call) => call.id === id && call.refresh));
  });
});

test("a slow account does not serialize an unrelated active account behind it", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await fixture(async ({ targets, sent, scan }) => {
    targets.push(agent("slow"), agent("fast"));
    const running = scan();
    try {
      for (let i = 0; i < 100 && !sent.includes("fast"); i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.deepEqual(sent, ["fast"]);
    } finally { release(); await running; }
    assert.deepEqual(sent.sort(), ["fast", "slow"]);
  }, async (id) => {
    if (id === "slow") await gate;
    return account(5, 50, id);
  });
});

test("a verified handoff in the same known turn blocks another quota window but a new turn can re-arm", async () => {
  let reading = account(5, 50);
  await fixture(async ({ targets, sent, scan, store }) => {
    targets.push({ ...agent("working"), turnId: "turn-1" });
    await scan();
    assert.deepEqual(sent, ["working"]);
    const [receipt] = await store.list();
    assert.equal(receipt.turnId, "turn-1");
    await store.update(receipt.key, "verified");
    reading = account(50, 5);
    await scan();
    assert.deepEqual(sent, ["working"]);
    targets[0].turnId = "turn-2";
    await scan();
    assert.deepEqual(sent, ["working", "working"]);
  }, async () => reading);
});

test("same-turn claims remain mutually exclusive across concurrent store writers", async () => {
  const root = await mkdtemp(join(tmpdir(), "quota-turn-claim-"));
  try {
    const store = new FileDispatchStore(join(root, "State.json"));
    const other = new FileDispatchStore(join(root, "State.json"));
    const a = { id: "dispatch-a", key: "window-a", agentId: "agent", turnId: "turn-a", claimedAt: now };
    const b = { ...a, id: "dispatch-b", key: "window-b" };
    const claimed = await Promise.all([store.claimGroup(a, []), other.claimGroup(b, [])]);
    assert.deepEqual(claimed.sort(), [false, true]);
    assert.equal(await store.claimGroup({ ...b, key: "window-c", turnId: "turn-b" }, []), true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a cached account that switches during the shared refresh cannot authorize a different agent", async () => {
  await fixture(async ({ targets, calls, sent, scan }) => {
    targets.push(agent("switching"), agent("other"));
    await scan();
    assert.deepEqual(sent, ["other"]);
    assert.ok(calls.some((call) => call.id === "other" && call.refresh));
  }, async (id, refresh) => account(5, 50, id === "switching" && refresh ? "account-b" : "account-a"));
});
