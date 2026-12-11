import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { HerdrHerd } from "../../src/agents/herd.js";
import { reconcileDisabledRules } from "../../src/control-panel/reconcile-disabled-rules.js";
import type { RuntimePolicy } from "../../src/control-panel/rule-runtime.js";
import { workspaceRoot } from "../../src/agents/workspace.js";
import { join } from "node:path";
import { processProviderAvailability } from "@brooswit/drovr";

const clearQuota = () => {
  processProviderAvailability.clear({ provider: "claude", accountId: "default" });
  processProviderAvailability.clear({ provider: "codex", accountId: "default" });
};
beforeEach(clearQuota);
afterEach(clearQuota);

/**
 * FACTORY-1052 follow-up (John, comment 58308): distinguish a genuinely
 * still-pending/duplicate worker (census must STAY incomplete — fail-closed
 * is the safety property, never weakened) from a pane PROVEN gone (census
 * must RECOVER once the real stop/cleanup path runs). Both cases drive
 * `HerdrHerd.ruleCensus()` through drovr's REAL `ManagedHerdrLifecycle` —
 * only the Herdr RPC transport is faked (same fixture shape as
 * `herd-continuation-census.test.ts`) — so recovery is exercised through
 * `herd.stop()`, never by reaching into `HerdrHerd`'s private `lifecycles`
 * map to clear `current` by hand. That private-field shortcut would prove
 * nothing about whether real recovery is actually reachable; this test
 * answers that exact question.
 */
function fakeHerdr() {
  const agents: Array<{ name?: string; pane_id?: string; cwd?: string; workspace_id?: string; agent?: string; launch_pending?: boolean }> = [];
  let createdCwd: string | undefined;
  const createdWorkspaceId = "w9";
  let listCallCount = 0;
  let listOverride: ((call: number) => Array<{ name?: string; pane_id?: string; cwd?: string; workspace_id?: string; agent?: string; launch_pending?: boolean }> | undefined) | undefined;
  const closed: string[] = [];
  const client = {
    agent: {
      list: async () => { listCallCount++; const override = listOverride?.(listCallCount); return { agents: (override ?? agents).slice() }; },
      start: async (p: any) => { agents.push({ name: p.name, pane_id: p.pane_id, ...(createdCwd !== undefined ? { cwd: createdCwd } : {}), workspace_id: createdWorkspaceId, agent: "claude" }); },
    },
    pane: {
      close: async (p: any) => { closed.push(typeof p === "string" ? p : p?.pane_id); },
      read: async () => ({ read: { text: "" } }),
      reportAgentSession: async () => ({}),
    },
    workspace: {
      create: async (p: any) => { createdCwd = p.cwd; return { root_pane: { pane_id: `${createdWorkspaceId}:p1` } }; },
      rename: async () => ({}),
      reportMetadata: async () => ({}),
    },
  };
  return { client: client as any, agents, closed, setListOverride: (fn: typeof listOverride) => { listOverride = fn; }, listCallCount: () => listCallCount };
}

describe("ruleCensus(): genuinely pending/duplicate stays incomplete vs. a pane proven gone recovers (FACTORY-1052 follow-up)", () => {
  test("a worker still launch_pending: complete stays false across repeated calls — fail-closed preserved, no weakening", async () => {
    const f = fakeHerdr();
    f.agents.push({ name: "butchr-pending", cwd: join(workspaceRoot(), "PENDING-1"), launch_pending: true });
    const herd = new HerdrHerd(f.client, "http://localhost:7717/mcp");
    expect((await herd.ruleCensus()).complete).toBe(false);
    // Repeated calls while genuinely still pending must keep reporting incomplete — this is the safety property this change must never weaken.
    expect((await herd.ruleCensus()).complete).toBe(false);
    expect((await herd.ruleCensus()).complete).toBe(false);
  });

  test("a pane proven gone from Herdr's live list recovers ONLY once the real stop() path runs — not by itself, not by manually clearing private state", async () => {
    const f = fakeHerdr();
    const herd = new HerdrHerd(f.client, "http://localhost:7717/mcp", async () => {});
    const key = "FIXTURE-GONE-1";

    // Real spawn through drovr's actual ManagedHerdrLifecycle — this is what
    // populates HerdrHerd's private `lifecycles` map with a live `current`,
    // not a hand-constructed fixture.
    await herd.spawn({ key, issuetype: "Task", summary: "s", parent: null });
    expect((await herd.ruleCensus()).complete).toBe(true);

    // The pane is now gone from Herdr's own live list (crashed, reaped,
    // closed out-of-band — whatever the real-world cause), but HerdrHerd's
    // own lifecycle still believes it's current. This is condition (c):
    // `inventoryComplete` goes false and STAYS false on its own.
    f.agents.length = 0;
    expect((await herd.ruleCensus()).complete).toBe(false);
    expect((await herd.ruleCensus()).complete).toBe(false); // does not self-heal without the real stop path running

    // Exercise the ACTUAL cleanup path — herd.stop(), which reaches
    // `this.lifecycle(issue).stop()` (drovr's real class) — no ruleRuntime
    // is attached, so this is the unauthenticated/explicit-stop branch of
    // `withRuleLease`, same as an operator-issued stop.
    await herd.stop(key);

    const after = await herd.ruleCensus();
    expect(after.complete).toBe(true);
    expect(after.ids).not.toContain(key);
  });

  test("review findings (Wroos Bit 58350/58354): a replacement pane appearing between the grace-clearing census and the stop RPC itself — unchanged lease, protectStop false — is never destructively closed, though the stop sequence still completes", async () => {
    // The gap this closes is narrower than protectStop/lease churn (already
    // fixed and tested in fenced-dead-pane-cleanup.test.ts): here NEITHER
    // the lease NOR protectStop ever change — the only thing that changes
    // is Herdr's own live agent list, between the census RPC that decided
    // "still dead, clear to stop" and the SEPARATE, later RPC drovr's real
    // `ManagedHerdrLifecycle.stop()` makes to re-resolve current identity
    // right before acting (see `resolveCurrent()`, read in comment 58319).
    // Driven through `reconcileDisabledRules` itself (the real production
    // call path), against a REAL `HerdrHerd`/drovr lifecycle — not a bare
    // Herd mock — so this is the actual code making the actual RPC
    // sequence, not a simulation of it.
    const f = fakeHerdr();
    const herd = new HerdrHerd(f.client, "http://localhost:7717/mcp", async () => {});
    const key = "FIXTURE-REPLACED-1";
    await herd.spawn({ key, issuetype: "Task", summary: "s", parent: null });
    const spawnedCwd = f.agents[0]!.cwd!;

    // Review finding (Wroos Bit 58354): `herd.spawn()` ITSELF makes several
    // `agent.list()` calls internally (measured: 5, via drovr's own
    // start/resolveCurrent flow) before this test ever installs an
    // override — an earlier cut counted calls 1-2 as "the two
    // reconcileDisabledRules census reads" using an ABSOLUTE counter, so
    // those slots were already consumed by spawn() itself, the first
    // reconcile tick landed on the replacement immediately, no dead-pane
    // candidate was ever created, stop was never attempted, and every
    // assertion passed for the wrong reason (vacuously — the >=3 check in
    // particular is trivially satisfied by spawn()'s own 5 calls alone).
    // `baseline` fixes this: every phase below is counted RELATIVE to the
    // call count immediately after spawn, not from zero.
    const baseline = f.listCallCount();
    let stopAttemptReached = false;

    let now = 0;
    const policy: RuntimePolicy = {
      census() {}, generation: () => 1, scope: () => policy, prepare: (d) => d,
      canObserve: () => false, canAdmit: () => true, canSpawn: () => true,
      spawnFailed() {}, spawnSucceeded() {}, spawnObservedExisting() {},
      disabledWorkers: () => [], protectStop: () => false, protectRespawn: () => false,
      canNotify: () => true, ignoreNotification: () => false, notificationContext: () => undefined,
      noticeDisposition: () => "deliver",
    };
    herd.ruleRuntime = () => policy;

    // Relative calls 1-2 (the two reconcileDisabledRules ticks' own census
    // reads, each exactly one `agent.list()` call): the pane is gone.
    // Relative call 3 (drovr's `resolveCurrent()` inside the stop()
    // attempt the second tick's cleared grace window triggers — the ONLY
    // other consumer of `agent.list()` in this sequence): a REPLACEMENT
    // pane for the SAME cwd, a genuinely different pane_id — not merely
    // "still gone". `stopAttemptReached` is set exactly there, an explicit,
    // call-counting-independent signal that this is the call the stop
    // attempt itself made, not an artifact of counting.
    f.setListOverride((call) => {
      const relative = call - baseline;
      if (relative <= 2) return [];
      stopAttemptReached = true;
      return [{ pane_id: "replacement:p1", cwd: spawnedCwd, agent: "claude" }];
    });

    const onStopped: string[] = [];
    await reconcileDisabledRules(herd, () => true, (id) => { onStopped.push(id); }, () => now); // observation 1 — count=1 (relative call 1: still gone)
    now += 61_000;
    await reconcileDisabledRules(herd, () => true, (id) => { onStopped.push(id); }, () => now); // observation 2 (relative call 2: still gone) clears the grace window AND triggers the stop attempt (relative call 3), which races the replacement

    expect(stopAttemptReached).toBe(true); // explicit proof the stop attempt's own resolveCurrent() was actually reached — not short-circuited before it, and not inferred from a reusable absolute counter
    // Measured, not assumed: `onStopped` DOES fire for `key` here — drovr's
    // real `stop()` (read in 58319) never throws on a resolveCurrent()
    // miss, it just skips `pane.close` and unconditionally clears
    // `.active`, so `herd.stop()` resolves successfully either way and
    // `reconcileDisabledRules` calls `onStopped` after any successful
    // `herd.stop()` — regardless of whether a live pane was actually
    // closed. `onStopped` therefore means "the stop SEQUENCE completed",
    // never "a live pane was closed" — asserting its absence here (an
    // earlier version of this test did) tests a property that was never
    // true and is not what makes this safe. The real safety property —
    // "no destructive RPC" — is `pane.close` never firing, checked below.
    expect(onStopped).toContain(key);
    expect(f.closed).not.toContain("replacement:p1");
    expect(f.closed).toEqual([]);
    // Replacement tracking: once the live list keeps reporting the
    // replacement pane (no longer racing — steady state), a fresh census
    // correctly re-adopts it as `key`'s current worker, proving the
    // uncleared `this.active` from the old pane didn't strand tracking of
    // the real, live replacement.
    f.setListOverride(() => [{ pane_id: "replacement:p1", cwd: spawnedCwd, agent: "claude" }]);
    const after = await herd.ruleCensus();
    expect(after.complete).toBe(true);
    expect(after.ids).toContain(key);
  });
});
