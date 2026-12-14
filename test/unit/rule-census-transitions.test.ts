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

  function buildPolicy(): RuntimePolicy {
    const policy: RuntimePolicy = {
      census() {}, generation: () => 1, scope: () => policy, prepare: (d) => d,
      canObserve: () => false, canAdmit: () => true, canSpawn: () => true,
      spawnFailed() {}, spawnSucceeded() {}, spawnObservedExisting() {},
      disabledWorkers: () => [], protectStop: () => false, protectRespawn: () => false,
      canNotify: () => true, ignoreNotification: () => false, notificationContext: () => undefined,
      noticeDisposition: () => "deliver",
    };
    return policy;
  }

  test("review finding (John 58360, defense layer 1): a replacement already visible right before the attempt means herd.stop() is never even called — preserving the lifecycle's own state", async () => {
    // `herd.spawn()` ITSELF makes several `agent.list()` calls internally
    // (measured: 5, via drovr's own start/resolveCurrent flow) before this
    // test installs an override — count everything below RELATIVE to a
    // baseline captured right after spawn (58354's own finding: an
    // absolute counter made an earlier cut of this test vacuous).
    const f = fakeHerdr();
    const herd = new HerdrHerd(f.client, "http://localhost:7717/mcp", async () => {});
    const key = "FIXTURE-REPLACED-PRECHECK-1";
    await herd.spawn({ key, issuetype: "Task", summary: "s", parent: null });
    const spawnedCwd = f.agents[0]!.cwd!;
    const baseline = f.listCallCount();
    let stopCalls = 0;
    const realStop = herd.stop.bind(herd);
    herd.stop = async (...args: Parameters<typeof herd.stop>) => { stopCalls++; return realStop(...args); };

    let now = 0;
    { const _policy = buildPolicy(); herd.ruleRuntime = () => _policy; }

    // Relative calls 1-2: the two reconcileDisabledRules ticks' own census
    // reads — pane gone. Relative call 3: the PRECHECK the second tick's
    // cleared grace window makes, immediately before it would call
    // herd.stop() — a replacement is ALREADY visible here, before
    // herd.stop() (and therefore drovr's own lifecycle-clearing stop())
    // is ever invoked at all.
    f.setListOverride((call) => (call - baseline <= 2 ? [] : [{ pane_id: "replacement:p1", cwd: spawnedCwd, agent: "claude" }]));

    const onStopped: string[] = [];
    await reconcileDisabledRules(herd, () => true, (id) => { onStopped.push(id); }, () => now);
    now += 61_000;
    await reconcileDisabledRules(herd, () => true, (id) => { onStopped.push(id); }, () => now);

    expect(f.listCallCount() - baseline).toBe(3); // exactly the two census reads plus the one precheck — proves herd.stop()'s own resolveCurrent() (which would be a 4th call) never ran
    expect(stopCalls).toBe(0); // herd.stop() itself was never invoked — the lifecycle's .active is never touched for the live replacement
    expect(onStopped).not.toContain(key);
    expect(f.closed).toEqual([]);
  });

  test("review finding (John 58356/58359, defense layer 2): a replacement appearing strictly during the stop RPC's own resolveCurrent() is never destructively closed or reported", async () => {
    // Here the precheck (relative call 3) still sees "gone" — so
    // herd.stop() IS attempted — and the replacement appears only at
    // relative call 4, drovr's own `resolveCurrent()` inside that stop()
    // attempt (the ONLY other consumer of `agent.list()` in this
    // sequence), racing the actual RPC drovr issues right before acting.
    const f = fakeHerdr();
    const herd = new HerdrHerd(f.client, "http://localhost:7717/mcp", async () => {});
    const key = "FIXTURE-REPLACED-POSTCHECK-1";
    await herd.spawn({ key, issuetype: "Task", summary: "s", parent: null });
    const spawnedCwd = f.agents[0]!.cwd!;
    const baseline = f.listCallCount();
    let stopAttemptReached = false;

    let now = 0;
    { const _policy = buildPolicy(); herd.ruleRuntime = () => _policy; }

    f.setListOverride((call) => {
      const relative = call - baseline;
      if (relative <= 3) return []; // the two census reads + the precheck: still gone
      stopAttemptReached = true; // relative call 4+: drovr's own resolveCurrent() inside stop(), and the postcheck after it
      return [{ pane_id: "replacement:p1", cwd: spawnedCwd, agent: "claude" }];
    });

    const onStopped: string[] = [];
    await reconcileDisabledRules(herd, () => true, (id) => { onStopped.push(id); }, () => now);
    now += 61_000;
    await reconcileDisabledRules(herd, () => true, (id) => { onStopped.push(id); }, () => now);

    expect(stopAttemptReached).toBe(true); // explicit, call-counting-independent proof the stop attempt's own resolveCurrent() was genuinely reached
    expect(onStopped).not.toContain(key); // the postcheck catches the replacement and never reports a stop that didn't happen
    expect(f.closed).not.toContain("replacement:p1");
    expect(f.closed).toEqual([]); // drovr's own identity match means the replacement pane is never destructively closed either

    // Showstopper finding (Wroos Bit, PR #840, exact head d6be9804): the
    // prior cut of this test proved only the absence of a close/callback
    // plus aggregate census membership — neither of which proves the
    // LIFECYCLE itself still tracks the replacement, since `ruleCensus()`'s
    // `ids`/`complete` are rebuilt from a fresh cwd-matched `agent.list()`
    // scan regardless of what `this.lifecycles` holds. `herd.stop()` now
    // calls `resolveCurrent()` immediately after drovr's own `stop()`
    // (src/agents/herd.ts), re-adopting the raced replacement's identity
    // right then — `herd.paneFor()` (which reads `this.lifecycles.get(id)
    // .current.paneId`, not a fresh scan) is the direct, call-site-specific
    // proof that identity was actually restored, not merely that nothing
    // destructive happened.
    expect(await herd.paneFor(key)).toBe("replacement:p1");

    // Replacement tracking: once the live list keeps reporting the
    // replacement pane (no longer racing — steady state), a fresh census
    // correctly re-adopts it as `key`'s current worker, proving the
    // uncleared `this.active` from the old pane didn't strand tracking of
    // the real, live replacement.
    f.setListOverride(() => [{ pane_id: "replacement:p1", cwd: spawnedCwd, agent: "claude" }]);
    const after = await herd.ruleCensus();
    expect(after.complete).toBe(true);
    expect(after.ids).toContain(key);
    expect(await herd.paneFor(key)).toBe("replacement:p1");
  });

  test("showstopper (Wroos Bit + task-review-opus, exact head 81925b01): the original pane reappearing during stop-time resolution and lagging through the postcheck is never re-adopted by retainCurrent", async () => {
    // The precheck's earlier absence does NOT prove a later postcheck
    // sighting can't be the SAME pane `herd.stop()` just targeted:
    // `ManagedHerdrLifecycle.stop()`'s own `resolveCurrent()` is itself a
    // fresh, independent `agent.list()` call, so the real original pane
    // can reappear there (herdr list reads are not perfectly monotonic),
    // get closed by drovr's own identity match, and then still be visible
    // in the postcheck while that close propagates. A naive `retainCurrent`
    // would re-adopt that same, now-closing pane — exactly undoing the
    // cleanup. `excludePaneId` (captured via `trackedPaneId` BEFORE
    // `herd.stop()` ran) is what prevents that.
    const f = fakeHerdr();
    const herd = new HerdrHerd(f.client, "http://localhost:7717/mcp", async () => {});
    const key = "FIXTURE-SAME-PANE-REAPPEARS-1";
    await herd.spawn({ key, issuetype: "Task", summary: "s", parent: null });
    const originalPane = f.agents[0]!.pane_id!;
    const spawnedCwd = f.agents[0]!.cwd!;
    const baseline = f.listCallCount();

    let now = 0;
    { const _policy = buildPolicy(); herd.ruleRuntime = () => _policy; }

    // Relative 1-2: the two tick census reads — pane gone (fail-closed
    // grace window). Relative 3: the precheck — still gone. Relative 4+
    // (herd.stop()'s own resolveCurrent(), the postcheck, and
    // retainCurrent's own peek): the ORIGINAL pane reappears and stays
    // visible throughout — simulating `pane.close()`'s effect lagging
    // behind in `agent.list()`.
    f.setListOverride((call) => (call - baseline <= 3 ? [] : [{ pane_id: originalPane, cwd: spawnedCwd, agent: "claude" }]));

    const onStopped: string[] = [];
    await reconcileDisabledRules(herd, () => true, (id) => { onStopped.push(id); }, () => now);
    now += 61_000;
    await reconcileDisabledRules(herd, () => true, (id) => { onStopped.push(id); }, () => now);

    expect(f.closed).toEqual([originalPane]); // drovr's own identity match against the still-cached `.active` DID close it — the real stop happened
    expect(onStopped).not.toContain(key); // the postcheck still sees it (propagation lag) — correctly suppressed, conservative
    expect(herd.trackedPaneId(key)).toBeUndefined(); // the showstopper: retainCurrent must NOT re-adopt the very pane that was just closed
  });

  test("review finding (Wroos Bit + task-review-opus, exact head 81925b01): a replacement that vanishes before retainCurrent's own peek is never adopted on stale postcheck data", async () => {
    // The postcheck sees a genuine replacement (`replacement:p1`) — proving
    // the id is present and suppressing `onStopped` — but by the time
    // `retainCurrent`'s OWN independent peek runs, that replacement is
    // already gone too (e.g. it was itself stopped by something else in
    // the interim). `retainCurrent` must reflect what's ACTUALLY true at
    // the moment it checks, not the postcheck's by-then-stale reading.
    const f = fakeHerdr();
    const herd = new HerdrHerd(f.client, "http://localhost:7717/mcp", async () => {});
    const key = "FIXTURE-REPLACEMENT-VANISHES-1";
    await herd.spawn({ key, issuetype: "Task", summary: "s", parent: null });
    const spawnedCwd = f.agents[0]!.cwd!;
    const baseline = f.listCallCount();

    let now = 0;
    { const _policy = buildPolicy(); herd.ruleRuntime = () => _policy; }

    // Relative 1-3: gone (both census ticks + precheck). Relative 4
    // (herd.stop()'s own resolveCurrent()): still gone — a clean, genuine
    // death, no reappearance of the original. Relative 5 (the postcheck):
    // a replacement is visible. Relative 6+ (retainCurrent's own peek):
    // that replacement has already vanished again.
    f.setListOverride((call) => {
      const relative = call - baseline;
      if (relative <= 4) return [];
      if (relative === 5) return [{ pane_id: "replacement:p1", cwd: spawnedCwd, agent: "claude" }];
      return [];
    });

    const onStopped: string[] = [];
    await reconcileDisabledRules(herd, () => true, (id) => { onStopped.push(id); }, () => now);
    now += 61_000;
    await reconcileDisabledRules(herd, () => true, (id) => { onStopped.push(id); }, () => now);

    expect(onStopped).not.toContain(key); // the postcheck's own (by-then-accurate) sighting correctly suppressed the report
    expect(herd.trackedPaneId(key)).toBeUndefined(); // retainCurrent's own fresh peek found nothing to adopt — it did not trust the postcheck's already-stale "replacement:p1" reading
  });

  test("review finding (Wroos Bit + task-review-opus, exact head 81925b01): churn between the postcheck and retainCurrent's own peek adopts the pane that is ACTUALLY current, not the postcheck's stale reading", async () => {
    const f = fakeHerdr();
    const herd = new HerdrHerd(f.client, "http://localhost:7717/mcp", async () => {});
    const key = "FIXTURE-REPLACEMENT-CHURNS-1";
    await herd.spawn({ key, issuetype: "Task", summary: "s", parent: null });
    const spawnedCwd = f.agents[0]!.cwd!;
    const baseline = f.listCallCount();

    let now = 0;
    { const _policy = buildPolicy(); herd.ruleRuntime = () => _policy; }

    // Relative 1-4: gone (both census ticks + precheck + stop()'s own
    // resolveCurrent()). Relative 5 (the postcheck): `replacement:p1` is
    // visible. Relative 6+ (retainCurrent's own peek, and anything after):
    // `replacement:p1` has already been superseded by `replacement:p2` —
    // a second, distinct raced replacement.
    f.setListOverride((call) => {
      const relative = call - baseline;
      if (relative <= 4) return [];
      if (relative === 5) return [{ pane_id: "replacement:p1", cwd: spawnedCwd, agent: "claude" }];
      return [{ pane_id: "replacement:p2", cwd: spawnedCwd, agent: "claude" }];
    });

    const onStopped: string[] = [];
    await reconcileDisabledRules(herd, () => true, (id) => { onStopped.push(id); }, () => now);
    now += 61_000;
    await reconcileDisabledRules(herd, () => true, (id) => { onStopped.push(id); }, () => now);

    expect(onStopped).not.toContain(key);
    expect(herd.trackedPaneId(key)).toBe("replacement:p2"); // adopted what retainCurrent's OWN peek actually found, not the postcheck's already-superseded "replacement:p1"
    expect(await herd.paneFor(key)).toBe("replacement:p2");
  });

  test("showstopper (John 58378, exact head 09baa400): the peek and the mutating resolveCurrent() are independent reads — when they disagree, the EXCLUDED pane is never left as current", async () => {
    // The peek (one independent `agent.list()` call) sees a genuine
    // replacement B and decides it's safe to proceed — but
    // `resolveCurrent()`'s own, separately-timed `agent.list()` call
    // instead sees the EXCLUDED original pane A again. Since
    // `resolveCurrent()`'s cwd-fallback branch has no identity-pinning of
    // its own, it would otherwise adopt A — exactly what `excludePaneId`
    // exists to prevent. The guard must bind to what `resolveCurrent()`
    // ACTUALLY selected, not to the earlier peek's now-stale reading.
    const f = fakeHerdr();
    const herd = new HerdrHerd(f.client, "http://localhost:7717/mcp", async () => {});
    const key = "FIXTURE-PEEK-RESOLVE-DISAGREE-1";
    await herd.spawn({ key, issuetype: "Task", summary: "s", parent: null });
    const originalPane = f.agents[0]!.pane_id!;
    const spawnedCwd = f.agents[0]!.cwd!;
    const baseline = f.listCallCount();

    let now = 0;
    { const _policy = buildPolicy(); herd.ruleRuntime = () => _policy; }

    // Relative 1-4: gone (both census ticks + precheck + stop()'s own
    // resolveCurrent() — a clean death, no reappearance at stop() time).
    // Relative 5 (the postcheck) and 6 (retainCurrent's own peek): a
    // genuine replacement `replacement:p1` is visible. Relative 7
    // (resolveCurrent()'s OWN independent list() call, inside the
    // mutating call retainCurrent makes): the ORIGINAL excluded pane is
    // visible again instead. Relative 8+ (the corrective `lifecycle
    // .stop()`'s own resolveCurrent()): gone again — the flapping settles.
    f.setListOverride((call) => {
      const relative = call - baseline;
      if (relative <= 4) return [];
      if (relative === 5 || relative === 6) return [{ pane_id: "replacement:p1", cwd: spawnedCwd, agent: "claude" }];
      if (relative === 7) return [{ pane_id: originalPane, cwd: spawnedCwd, agent: "claude" }];
      return [];
    });

    const onStopped: string[] = [];
    await reconcileDisabledRules(herd, () => true, (id) => { onStopped.push(id); }, () => now);
    now += 61_000;
    await reconcileDisabledRules(herd, () => true, (id) => { onStopped.push(id); }, () => now);

    expect(onStopped).not.toContain(key);
    expect(herd.trackedPaneId(key)).not.toBe(originalPane); // the showstopper itself: A must never be left as current
    expect(herd.trackedPaneId(key)).toBeUndefined(); // the corrective stop() cleared it once resolveCurrent() actually selected the excluded pane
  });

  test("review finding (John 58383): a genuine replacement B visible alongside the excluded A during the corrective stop() is never closed, even though it isn't adopted in this same call", async () => {
    // By the time the corrective `lifecycle.stop()` runs, `.active` is
    // already `excludePaneId` (A) — its own internal `resolveCurrent()`
    // is therefore identity-PINNED to A, not cwd-fallback, so a genuinely
    // co-resident replacement B must be ignored entirely: never matched,
    // never closed. This test makes B real (not an empty list) at exactly
    // that moment, to prove it.
    const f = fakeHerdr();
    const herd = new HerdrHerd(f.client, "http://localhost:7717/mcp", async () => {});
    const key = "FIXTURE-COEXISTING-REPLACEMENT-1";
    await herd.spawn({ key, issuetype: "Task", summary: "s", parent: null });
    const originalPane = f.agents[0]!.pane_id!;
    const spawnedCwd = f.agents[0]!.cwd!;
    const baseline = f.listCallCount();

    let now = 0;
    { const _policy = buildPolicy(); herd.ruleRuntime = () => _policy; }

    // Relative 1-4: gone (both census ticks + precheck + stop()'s own
    // resolveCurrent() — a clean death). Relative 5 (the postcheck) and 6
    // (retainCurrent's own peek): a genuine replacement B is visible.
    // Relative 7 (retainCurrent's mutating resolveCurrent(), cwd-fallback
    // since `.active` is undefined going in): A ALONE is visible — this
    // is what selects A and triggers the corrective `stop()`. Relative 8
    // (that corrective `stop()`'s OWN, identity-PINNED `resolveCurrent()`):
    // BOTH A and B are visible together — B must survive untouched.
    // Relative 9+: B alone, settled — proving B's identity, though not
    // adopted by this call, was never corrupted and self-heals normally.
    f.setListOverride((call) => {
      const relative = call - baseline;
      if (relative <= 4) return [];
      if (relative === 5 || relative === 6) return [{ pane_id: "replacement:p1", cwd: spawnedCwd, agent: "claude" }];
      if (relative === 7) return [{ pane_id: originalPane, cwd: spawnedCwd, agent: "claude" }];
      if (relative === 8) return [{ pane_id: originalPane, cwd: spawnedCwd, agent: "claude" }, { pane_id: "replacement:p1", cwd: spawnedCwd, agent: "claude" }];
      return [{ pane_id: "replacement:p1", cwd: spawnedCwd, agent: "claude" }];
    });

    const onStopped: string[] = [];
    await reconcileDisabledRules(herd, () => true, (id) => { onStopped.push(id); }, () => now);
    now += 61_000;
    await reconcileDisabledRules(herd, () => true, (id) => { onStopped.push(id); }, () => now);

    expect(onStopped).not.toContain(key);
    expect(f.closed).toEqual([originalPane]); // only A was ever closed — B, co-resident at that exact moment, was never matched or touched
    expect(herd.trackedPaneId(key)).toBeUndefined(); // B is not adopted by THIS call — deferred, not lost (see herd.ts's own doc comment on why re-resolving here would risk a HandoffBlocked ambiguity instead)

    // Self-heals normally on the next fresh, unambiguous read: once only B
    // remains, a plain census re-adopts it exactly like any other
    // untracked-but-live pane would.
    const after = await herd.ruleCensus();
    expect(after.complete).toBe(true);
    expect(after.ids).toContain(key);
    expect(await herd.paneFor(key)).toBe("replacement:p1");
  });

  test("review finding (John 58387): A already gone and ONLY B visible by the time the corrective stop()'s own identity-pinned resolveCurrent() reads — B is still never touched or adopted", async () => {
    // A variant of the coexisting-replacement case above: here A has
    // fully disappeared by the time the corrective `stop()`'s own
    // identity-pinned `resolveCurrent()` runs — only B is visible. Pinned
    // to `a.pane_id === A`, that call matches nothing (B's pane_id
    // differs), so `current` is undefined: no `pane.close()` is issued at
    // all, and `.active` is simply cleared to `undefined` (the same
    // unconditional clear `stop()` always does). B is neither closed nor
    // adopted by this call either way.
    const f = fakeHerdr();
    const herd = new HerdrHerd(f.client, "http://localhost:7717/mcp", async () => {});
    const key = "FIXTURE-A-GONE-ONLY-B-VISIBLE-1";
    await herd.spawn({ key, issuetype: "Task", summary: "s", parent: null });
    const originalPane = f.agents[0]!.pane_id!;
    const spawnedCwd = f.agents[0]!.cwd!;
    const baseline = f.listCallCount();

    let now = 0;
    { const _policy = buildPolicy(); herd.ruleRuntime = () => _policy; }

    // Relative 1-4: gone. Relative 5-6 (postcheck + retainCurrent's own
    // peek): B visible. Relative 7 (retainCurrent's mutating
    // resolveCurrent(), cwd-fallback): A alone — selects A, triggers the
    // correction. Relative 8 (the corrective stop()'s OWN, identity-
    // pinned resolveCurrent()): A has ALREADY disappeared — only B is
    // visible. Relative 9+: B alone, settled.
    f.setListOverride((call) => {
      const relative = call - baseline;
      if (relative <= 4) return [];
      if (relative === 5 || relative === 6) return [{ pane_id: "replacement:p1", cwd: spawnedCwd, agent: "claude" }];
      if (relative === 7) return [{ pane_id: originalPane, cwd: spawnedCwd, agent: "claude" }];
      return [{ pane_id: "replacement:p1", cwd: spawnedCwd, agent: "claude" }];
    });

    const onStopped: string[] = [];
    await reconcileDisabledRules(herd, () => true, (id) => { onStopped.push(id); }, () => now);
    now += 61_000;
    await reconcileDisabledRules(herd, () => true, (id) => { onStopped.push(id); }, () => now);

    expect(onStopped).not.toContain(key);
    expect(f.closed).toEqual([]); // A was already gone when the corrective stop() looked — nothing matched, so pane.close() was never even called
    expect(herd.trackedPaneId(key)).toBeUndefined(); // B still not adopted by this call — deferred, not lost

    const after = await herd.ruleCensus();
    expect(after.complete).toBe(true);
    expect(after.ids).toContain(key);
    expect(await herd.paneFor(key)).toBe("replacement:p1");
  });

  test("review finding (John 58360, uncertain observations stay side-effect-free): a postcheck that comes back complete:false — even with the id itself absent — never reports a stop", async () => {
    // A DIFFERENT, unrelated worker (PENDING-ELSEWHERE-1) stays
    // launch_pending throughout — keeping the postcheck's own `complete`
    // false for a reason that has nothing to do with the id being
    // cleaned up here. Per John's 58360: an incomplete observation is an
    // UNKNOWN, not a confirmed absence, and must stay side-effect-free
    // exactly like a thrown census already does — never selectively
    // trusted just because the ONE id we care about happens to be absent
    // from that same uncertain snapshot.
    const f = fakeHerdr();
    const herd = new HerdrHerd(f.client, "http://localhost:7717/mcp", async () => {});
    const key = "FIXTURE-UNCERTAIN-POSTCHECK-1";
    await herd.spawn({ key, issuetype: "Task", summary: "s", parent: null });
    const baseline = f.listCallCount();

    let now = 0;
    { const _policy = buildPolicy(); herd.ruleRuntime = () => _policy; }

    // Relative calls 1-3 (both census reads + the precheck): the id is
    // gone, and no unrelated noise yet. Relative call 4+ (drovr's
    // resolveCurrent() inside stop(), and the postcheck after it): the id
    // stays gone, but an unrelated pending worker now makes the snapshot
    // incomplete.
    f.setListOverride((call) => (call - baseline <= 3 ? [] : [{ name: "butchr-pending-elsewhere", cwd: join(workspaceRoot(), "PENDING-ELSEWHERE-1"), launch_pending: true }]));

    const onStopped: string[] = [];
    await reconcileDisabledRules(herd, () => true, (id) => { onStopped.push(id); }, () => now);
    now += 61_000;
    await reconcileDisabledRules(herd, () => true, (id) => { onStopped.push(id); }, () => now);

    expect(onStopped).not.toContain(key); // the id itself is absent, but the postcheck's own complete:false means this is still not reported
    expect(f.closed).toEqual([]);
  });

  test("review finding (John 58694, exact head 14938943): A missing at T+0, replacement B adopted between samples and first missing at T+61 — no stop until B independently completes its own grace period", async () => {
    // `DeadPaneGuard` used to key grace purely by the bare issue id, so A's
    // single "missing" observation at tick 1 could combine with B's
    // single, UNRELATED "missing" observation at tick 2 to satisfy
    // GRACE_OBSERVATIONS=2 — stopping B before B had ever been observed
    // missing twice itself. Binding each grace entry to the specific pane
    // id observed is what makes a pane swap between samples restart the
    // count rather than complete it.
    const f = fakeHerdr();
    const herd = new HerdrHerd(f.client, "http://localhost:7717/mcp", async () => {});
    const key = "FIXTURE-GRACE-PANE-SWAP-1";
    await herd.spawn({ key, issuetype: "Task", summary: "s", parent: null });
    const spawnedCwd = f.agents[0]!.cwd!;
    const baseline = f.listCallCount();

    let now = 0;
    { const _policy = buildPolicy(); herd.ruleRuntime = () => _policy; }

    // Relative 1 (tick 1's own census): A gone, first observation — not
    // yet eligible, so tick 1 makes no further calls. Relative 2 (the
    // manual `herd.stop()` below, exercised between samples to model some
    // OTHER mechanism adopting a replacement — its own `resolveCurrent()`):
    // still gone, a clean death. Relative 3-4 (the manual
    // `herd.retainCurrent()` below — its peek, then its own mutating
    // `resolveCurrent()`): a genuine replacement B is now visible and gets
    // adopted. Relative 5+ (tick 2's own census, and everything after): B
    // itself is missing too — B's own grace period starts fresh.
    f.setListOverride((call) => {
      const relative = call - baseline;
      if (relative <= 2) return [];
      if (relative === 3 || relative === 4) return [{ pane_id: "replacement:B", cwd: spawnedCwd, agent: "claude" }];
      return [];
    });

    const onStopped: string[] = [];
    await reconcileDisabledRules(herd, () => true, (id) => { onStopped.push(id); }, () => now);
    expect(f.listCallCount() - baseline).toBe(1); // tick 1: just the one census read, A's first observation, not yet eligible

    // Between samples: some other mechanism (not this guard) stops the
    // dead A and adopts a genuine replacement B.
    await herd.stop(key);
    await herd.retainCurrent(key);
    expect(f.listCallCount() - baseline).toBe(4);
    expect(herd.trackedPaneId(key)).toBe("replacement:B");

    now += 61_000;
    await reconcileDisabledRules(herd, () => true, (id) => { onStopped.push(id); }, () => now);
    // Tick 2 sees B missing — but B's own count is only 1 (the paneId
    // mismatch against A's stale entry reset it), so it is NOT yet
    // eligible: no precheck, no stop attempt, nothing reported.
    expect(f.listCallCount() - baseline).toBe(5);
    expect(onStopped).not.toContain(key);

    now += 61_000;
    await reconcileDisabledRules(herd, () => true, (id) => { onStopped.push(id); }, () => now);
    // Tick 3: B's SECOND consecutive observation, now spanning >=60s on
    // its own — B independently completes its own grace period, and ONLY
    // now is a stop attempted and reported.
    expect(onStopped).toContain(key);
  });

  test("review finding (John 58694, exact head 14938943): a contradictory action-time census with no candidate clears that candidate's previously accumulated grace", async () => {
    // A completes its own grace period (two observations spanning >=60s),
    // but the precheck — the action-time census read immediately before
    // the actual stop attempt — contradicts it, finding A no longer a
    // candidate at all. That contradiction must explicitly clear A's
    // accumulated grace, not merely abort this one attempt: a LATER,
    // independent re-confirmation of the exact same pane must restart from
    // a fresh first observation, never resume from the contradicted count.
    const f = fakeHerdr();
    const herd = new HerdrHerd(f.client, "http://localhost:7717/mcp", async () => {});
    const key = "FIXTURE-GRACE-CONTRADICTION-CLEARS-1";
    await herd.spawn({ key, issuetype: "Task", summary: "s", parent: null });
    const originalPane = f.agents[0]!.pane_id!;
    const spawnedCwd = f.agents[0]!.cwd!;
    const baseline = f.listCallCount();

    let now = 0;
    { const _policy = buildPolicy(); herd.ruleRuntime = () => _policy; }

    // Relative 1 (tick 1's census) and 2 (tick 2's census): A missing both
    // times — two consecutive observations spanning 61s, A becomes
    // eligible at tick 2. Relative 3 (tick 2's own precheck, the
    // action-time read): A has reappeared — a genuine contradiction of the
    // confirmation that just made it eligible. Relative 4 (tick 3's
    // census) and 5 (tick 4's census): A missing again — if the
    // contradiction had NOT cleared A's prior grace, tick 3 alone would
    // already be a third consecutive "missing" observation and would
    // immediately re-trigger; with the fix, tick 3 alone is only a FRESH
    // first observation, requiring tick 4 to complete a new grace period.
    // Relative 6+ (tick 4's own precheck, stop()'s resolveCurrent(), and
    // the postcheck): consistently missing, the stop proceeds and reports.
    f.setListOverride((call) => {
      const relative = call - baseline;
      if (relative === 3) return [{ pane_id: originalPane, cwd: spawnedCwd, agent: "claude" }];
      return [];
    });

    const onStopped: string[] = [];
    await reconcileDisabledRules(herd, () => true, (id) => { onStopped.push(id); }, () => now);
    now += 61_000;
    await reconcileDisabledRules(herd, () => true, (id) => { onStopped.push(id); }, () => now);
    expect(f.listCallCount() - baseline).toBe(3); // tick 1's census, tick 2's census, tick 2's precheck — the contradiction aborts before any stop() attempt
    expect(onStopped).not.toContain(key); // the contradicted attempt is never reported

    now += 61_000;
    await reconcileDisabledRules(herd, () => true, (id) => { onStopped.push(id); }, () => now);
    // Tick 3: A missing again, but this is only a FRESH first observation
    // (the contradiction cleared the prior count) — not yet eligible, so
    // no precheck/stop is attempted here either.
    expect(f.listCallCount() - baseline).toBe(4);
    expect(onStopped).not.toContain(key);

    now += 61_000;
    await reconcileDisabledRules(herd, () => true, (id) => { onStopped.push(id); }, () => now);
    // Tick 4: A's second FRESH consecutive observation, now spanning
    // >=60s on its own — only now does the stop actually proceed.
    expect(onStopped).toContain(key);
  });

  test("review finding (task-review-opus, PR #840 comment, exact head 23cbf2c6): a THROWN action-time precheck clears that candidate's prior grace, same as a thrown top-level census", async () => {
    // Two qualifying observations make A eligible, but this time the
    // precheck itself THROWS (a failed RPC, not merely "no candidate
    // found") — an UNKNOWN exactly like a failed top-level census, which
    // already resets the WHOLE guard via `DeadPaneGuard.reset()` in
    // reconcile-disabled-rules.ts's own try/catch. This per-id precheck
    // had no equivalent: the throw propagated straight to the outer
    // failure-recording catch, leaving THIS id's already-confirmed grace
    // entry untouched for the next successful tick to resume from.
    const f = fakeHerdr();
    const herd = new HerdrHerd(f.client, "http://localhost:7717/mcp", async () => {});
    const key = "FIXTURE-GRACE-PRECHECK-THROWS-1";
    await herd.spawn({ key, issuetype: "Task", summary: "s", parent: null });
    const baseline = f.listCallCount();

    let now = 0;
    { const _policy = buildPolicy(); herd.ruleRuntime = () => _policy; }

    // Relative 1 (tick 1's census) and 2 (tick 2's census): A missing both
    // times — eligible at tick 2. Relative 3 (tick 2's own precheck): the
    // read itself THROWS. Relative 4 (tick 3's census) and 5 (tick 4's
    // census): A missing again — a fresh grace period, since the throw
    // must have cleared the prior count. Relative 6+ (tick 4's own
    // precheck, stop()'s resolveCurrent(), and the postcheck): A stays
    // consistently missing, so the stop proceeds and is reported.
    f.setListOverride((call) => {
      const relative = call - baseline;
      if (relative === 3) throw new Error("synthetic action-time census failure");
      return [];
    });

    const onStopped: string[] = [];
    const failures: unknown[] = [];
    const result1 = await reconcileDisabledRules(herd, () => true, (id) => { onStopped.push(id); }, () => now);
    failures.push(...result1.failures);
    now += 61_000;
    const result2 = await reconcileDisabledRules(herd, () => true, (id) => { onStopped.push(id); }, () => now);
    failures.push(...result2.failures);
    expect(f.listCallCount() - baseline).toBe(3); // tick 1's census, tick 2's census, tick 2's precheck — the throw aborts before any stop() attempt
    expect(failures.length).toBe(1); // the throw is still recorded as a failure, exactly as before this fix
    expect(onStopped).not.toContain(key);

    now += 61_000;
    await reconcileDisabledRules(herd, () => true, (id) => { onStopped.push(id); }, () => now);
    // Tick 3: A missing again, but this is only a FRESH first observation
    // (the thrown precheck cleared the prior count) — not yet eligible,
    // so no precheck/stop is attempted here either.
    expect(f.listCallCount() - baseline).toBe(4);
    expect(onStopped).not.toContain(key);

    now += 61_000;
    await reconcileDisabledRules(herd, () => true, (id) => { onStopped.push(id); }, () => now);
    // Tick 4: A's second FRESH consecutive observation, now spanning
    // >=60s on its own — only now does the stop actually proceed.
    expect(onStopped).toContain(key);
  });

  test("showstopper (Wroos Bit, PR #840 comment, exact head 2ddf1490): A's failed action-time precheck invalidates grace for EVERY candidate this tick, not just A — B is neither stopped nor reported, and both restart fresh", async () => {
    // `ruleCensus()` is one GLOBAL inventory snapshot — a failure reading
    // it is not information about ONLY the one candidate whose precheck
    // happened to hit the failing call. Two candidates, A and B, both
    // become eligible in the same tick; A's precheck throws first, and
    // the fix under test must stop B from ever being acted on in this
    // same tick on the strength of grace that accumulated before this
    // now-invalid, UNKNOWN snapshot — not merely clear A's own entry
    // while leaving B's untouched.
    const f = fakeHerdr();
    const herd = new HerdrHerd(f.client, "http://localhost:7717/mcp", async () => {});
    const keyA = "FIXTURE-TWO-CANDIDATE-A-1";
    const keyB = "FIXTURE-TWO-CANDIDATE-B-1";
    await herd.spawn({ key: keyA, issuetype: "Task", summary: "s", parent: null });
    await herd.spawn({ key: keyB, issuetype: "Task", summary: "s", parent: null });
    const baseline = f.listCallCount();
    const stopCalls: string[] = [];
    const realStop = herd.stop.bind(herd);
    herd.stop = async (issue: string, ...rest: unknown[]) => { stopCalls.push(issue); return (realStop as any)(issue, ...rest); };

    let now = 0;
    { const _policy = buildPolicy(); herd.ruleRuntime = () => _policy; }

    // Relative 1 (tick 1's census) and 2 (tick 2's census): both A and B
    // missing both times — both become eligible at tick 2. Relative 3
    // (A's own precheck, processed first since A was spawned first):
    // THROWS. B's own precheck (which would otherwise be relative 4) is
    // never reached at all this tick — the fix must abort before B's
    // work even starts. Relative 4 (tick 3's census) and 5 (tick 4's
    // census): both missing again, each starting a FRESH first
    // observation (the throw must have reset the WHOLE guard, not just
    // A). Relative 6-8: A's own precheck/stop/postcheck at tick 4,
    // succeeding cleanly. Relative 9-11: B's own precheck/stop/postcheck
    // at tick 4, also succeeding cleanly.
    f.setListOverride((call) => {
      const relative = call - baseline;
      if (relative === 3) throw new Error("synthetic action-time census failure");
      return [];
    });

    const onStopped: string[] = [];
    const failures: unknown[] = [];
    const result1 = await reconcileDisabledRules(herd, () => true, (id) => { onStopped.push(id); }, () => now);
    failures.push(...result1.failures);
    now += 61_000;
    const result2 = await reconcileDisabledRules(herd, () => true, (id) => { onStopped.push(id); }, () => now);
    failures.push(...result2.failures);
    expect(f.listCallCount() - baseline).toBe(3); // tick 1's census, tick 2's census, A's precheck — B's own precheck never ran
    expect(failures.length).toBe(1); // only A's failed precheck is recorded; B was never attempted at all, so it generates no failure of its own
    expect(onStopped).not.toContain(keyA);
    expect(onStopped).not.toContain(keyB); // the showstopper itself: B must not be stopped/reported on grace from before the failed snapshot

    now += 61_000;
    await reconcileDisabledRules(herd, () => true, (id) => { onStopped.push(id); }, () => now);
    // Tick 3: both A and B missing again, but only as FRESH first
    // observations (the throw reset the WHOLE guard) — neither is
    // eligible yet, so no precheck/stop is attempted for either.
    expect(f.listCallCount() - baseline).toBe(4);
    expect(onStopped).not.toContain(keyA);
    expect(onStopped).not.toContain(keyB);

    now += 61_000;
    await reconcileDisabledRules(herd, () => true, (id) => { onStopped.push(id); }, () => now);
    // Tick 4: both A and B complete their own SECOND fresh consecutive
    // observation, each independently spanning >=60s — only now is either
    // stop actually attempted, and both are: `herd.stop()` runs for both
    // A and B (proving each independently earned its own fresh grace, not
    // reused pre-failure progress). Only B's report actually fires —
    // A's own postcheck runs while B is still mid-cleanup in this same
    // tick (processing is sequential), so A's postcheck sees `complete:
    // false` and conservatively suppresses the report, exactly like the
    // pre-existing "uncertain postcheck never reports" test above. That
    // suppression is this test's existing, intentional, unrelated
    // conservative behaviour — not something this fix changes — so this
    // test asserts the stop RPC itself ran for A (the thing actually at
    // stake: did A's stale grace get reused, or did it restart fresh?),
    // not that A's report fired in the exact same tick as B's.
    expect(stopCalls).toContain(keyA);
    expect(stopCalls).toContain(keyB);
    expect(onStopped).toContain(keyB);
  });
});
