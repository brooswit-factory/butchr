import { describe, expect, test } from "bun:test";
import { runResourceLoop } from "../../src/daemon/loop.js";
import { reconcileDisabledRules } from "../../src/control-panel/reconcile-disabled-rules.js";
import type { Herd } from "../../src/agents/herd.js";
import type { RuntimePolicy } from "../../src/control-panel/rule-runtime.js";
import type { EventPoll, EventVerdict, ResourceType } from "../../src/resources/types.js";

/**
 * FACTORY-1052 follow-up (John, comment 58315): "Prepare the smallest
 * correction on a draft branch only... Test automatic recovery through the
 * real fenced scheduler and negative cases, including a reappearing pane
 * or newer lifecycle before cleanup." This exercises the ACTUAL
 * `runResourceLoop` scheduler (not a bare `DeadPaneGuard`/
 * `reconcileDisabledRules` unit call) end to end, with `canObserve`
 * permanently false throughout every case — proving the dead-pane cleanup
 * added to `reconcileDisabledRules` works WHILE fenced, and that admission
 * fencing itself is never weakened: `herd.spawn` is never called in any
 * case here, fenced or not.
 *
 * `deps.now` (src/daemon/loop.ts) is the injected clock threaded to
 * `DeadPaneGuard`'s grace window, so these run in milliseconds instead of
 * the real GRACE_MS=60s/GRACE_OBSERVATIONS=2 the guard enforces.
 */
interface Widget {
  id: string;
  payload: string;
}

type Census = { ids: string[]; complete: boolean; deadLifecyclePaneIds?: readonly string[] };

function fakeHerd(census: () => Census, ruleRuntime: () => RuntimePolicy): Herd & { stopped: string[]; spawned: string[]; stopCalls: Array<{ id: string; leased: boolean }> } {
  const spawned: string[] = [];
  const stopped: string[] = [];
  const stopCalls: Array<{ id: string; leased: boolean }> = [];
  return {
    spawned,
    stopped,
    stopCalls,
    ruleRuntime,
    async ruleCensus() {
      return census();
    },
    async runningIssues() {
      return [];
    },
    async staleIssues() {
      return [];
    },
    async spawn(sp) {
      spawned.push(sp.key);
    },
    async stop(i, lease) {
      stopped.push(i);
      stopCalls.push({ id: i, leased: lease !== undefined });
    },
    async paneFor() {
      return null;
    },
    async nudge() {
      return { delivered: true };
    },
    async resumeInPlace() {
      return "unresumable" as const;
    },
  };
}

function fakeRuntimePolicy(protectStop: (id: string, lease: number) => boolean = () => false): RuntimePolicy {
  return {
    census() {},
    generation: () => 1,
    scope: () => fakeRuntimePolicy(protectStop),
    prepare: (desired) => desired,
    canObserve: () => false, // permanently fenced in every case below
    canAdmit: () => true,
    canSpawn: () => true,
    spawnFailed() {},
    spawnSucceeded() {},
    spawnObservedExisting() {},
    disabledWorkers: () => [],
    protectStop,
    protectRespawn: () => false,
    canNotify: () => true,
    ignoreNotification: () => false,
    notificationContext: () => undefined,
    noticeDisposition: () => "deliver",
  };
}

function widgetResourceType(): ResourceType<Widget> {
  return {
    discovery: { idOf: (w) => w.id, search: async () => [] },
    activation: { verdictFor: () => "active" },
    eventRules: {
      async poll(): Promise<EventPoll> {
        return { changedPrimary: [], changedRelated: [], async decide(): Promise<EventVerdict> { return { deliver: false }; } };
      },
    },
    spawnConfig: { specFor: (w) => ({ key: w.id, issuetype: "widget", summary: w.payload, parent: null }) },
  };
}

/** Drives `runResourceLoop` for `ticks` polls of `stepMs` fake-clock time each, waiting for the real scheduler to actually tick that many times. */
async function runTicks(herd: ReturnType<typeof fakeHerd>, ticks: number, stepMs: number, clockRef: { now: number }) {
  let polls = 0;
  const stop = runResourceLoop(widgetResourceType(), {
    herd,
    ownsId: () => true,
    ruleProvider: "jira-work",
    notify: () => {},
    intervalMs: 5,
    now: () => clockRef.now,
    onPollSuccess: () => { polls++; },
  });
  for (let i = 0; i < ticks; i++) {
    clockRef.now += stepMs;
    const target = polls + 1;
    await Promise.race([
      (async () => { while (polls < target) await new Promise((r) => setTimeout(r, 2)); })(),
      new Promise<never>((_, reject) => setTimeout(() => reject(Error("scheduler did not tick in time")), 2000)),
    ]);
  }
  stop();
}

describe("fenced dead-pane cleanup — the real scheduler, John's exact positive/negative cases (FACTORY-1052 follow-up)", () => {
  test("positive: a worker confirmed dead across enough consecutive fresh observations is stopped automatically while still fenced", async () => {
    const clockRef = { now: 0 };
    const herd = fakeHerd(
      () => ({ ids: [], complete: false, deadLifecyclePaneIds: ["DEAD-1"] }),
      fakeRuntimePolicy
    );
    await runTicks(herd, 3, 31_000, clockRef); // 3 observations spanning > GRACE_MS(60s), clears GRACE_OBSERVATIONS(2)
    expect(herd.stopped).toContain("DEAD-1");
    expect(herd.spawned).toEqual([]); // fencing itself is untouched — no admission happened
  });

  test("negative: a pane that reappears before the grace window clears is never stopped", async () => {
    const clockRef = { now: 0 };
    let tick = 0;
    const herd = fakeHerd(
      () => {
        tick++;
        // Missing on observation 1, REAPPEARS (corroborated again) on observation 2 — the exact "reappearing pane" case.
        return tick === 1 ? { ids: [], complete: false, deadLifecyclePaneIds: ["FLAPPY-1"] } : { ids: ["FLAPPY-1"], complete: true, deadLifecyclePaneIds: [] };
      },
      fakeRuntimePolicy
    );
    await runTicks(herd, 5, 31_000, clockRef);
    expect(herd.stopped).not.toContain("FLAPPY-1");
  });

  test("negative: a newer lifecycle corroborating the id before the grace window clears means it is never stopped", async () => {
    const clockRef = { now: 0 };
    let tick = 0;
    const herd = fakeHerd(
      () => {
        tick++;
        // Missing on observation 1 (old lifecycle's pane gone); by observation 2 a NEW lifecycle for the SAME id is already corroborated by Herdr's live list — modeled the same way a reappearing pane is, since from `ruleCensus()`'s own perspective a superseded-but-now-live lifecycle and a genuinely reappeared pane are indistinguishable (both mean "no longer in deadLifecyclePaneIds").
        return tick === 1 ? { ids: [], complete: false, deadLifecyclePaneIds: ["RESPAWNED-1"] } : { ids: ["RESPAWNED-1"], complete: true, deadLifecyclePaneIds: [] };
      },
      fakeRuntimePolicy
    );
    await runTicks(herd, 5, 31_000, clockRef);
    expect(herd.stopped).not.toContain("RESPAWNED-1");
  });

  test("negative: condition (a) (no pane_id / launch_pending) and condition (b) (duplicate continuation) never reach this cleanup at all, however long they persist", async () => {
    const clockRef = { now: 0 };
    // A real `deadLifecyclePaneIds` never includes these — they are a DIFFERENT id (`PENDING-1`) that stays `complete:false` indefinitely without ever appearing in `deadLifecyclePaneIds`, modeling conditions (a)/(b) in isolation from (c).
    const herd = fakeHerd(
      () => ({ ids: ["PENDING-1"], complete: false, deadLifecyclePaneIds: [] }),
      fakeRuntimePolicy
    );
    await runTicks(herd, 5, 31_000, clockRef);
    expect(herd.stopped).toEqual([]);
  });

  test("negative: a failed census RESETS the grace window — a failure never lets an old count resume after a later success (review finding, task-review-opus)", async () => {
    // Deterministic, direct calls to `reconcileDisabledRules` itself —
    // exactly the scenario the reviewer specified in their own words:
    // "observation 1 is missing, the next census throws, then another
    // missing observation after >=60s does not stop until two new
    // consecutive successful observations occur." Driving this through
    // the full timer-based `runResourceLoop` scheduler would race its own
    // polling cadence against the clock steps below; calling the function
    // under test directly removes that nondeterminism while still
    // exercising the real fix (DeadPaneGuard.reset() wired into this same
    // function's own catch block, unchanged from production).
    let tick = 0;
    const herd = fakeHerd(
      () => {
        tick++;
        if (tick === 2) throw new Error("herdr socket hiccup"); // the UNKNOWN gap: not absence, not presence
        return { ids: [], complete: false, deadLifecyclePaneIds: ["DEAD-2"] };
      },
      fakeRuntimePolicy
    );
    let now = 0;
    const tickNow = () => now;

    await reconcileDisabledRules(herd, () => true, undefined, tickNow); // observation 1: missing — count=1
    now += 61_000;
    await expect(reconcileDisabledRules(herd, () => true, undefined, tickNow)).rejects.toThrow(); // observation 2: THROWS — must reset
    now += 61_000;
    await reconcileDisabledRules(herd, () => true, undefined, tickNow); // observation 3: missing again — only the FIRST observation since the reset
    expect(herd.stopped).not.toContain("DEAD-2"); // must NOT stop from "two observations" that straddle the failure
    now += 61_000;
    await reconcileDisabledRules(herd, () => true, undefined, tickNow); // observation 4: missing again, >=60s after observation 3 — two new consecutive successful observations now exist
    expect(herd.stopped).toContain("DEAD-2"); // only now
  });

  test("showstopper fix (review finding, Wroos Bit 58341): a replacement/hold appearing between the final observation and the stop RPC is rule-authority identity-bound, not just pane identity-bound", async () => {
    // The original cut called the UNLEASED `herd.stop(id)` for dead-pane
    // cleanup — the same bypass `withRuleLease` reserves for an explicit
    // human/operator stop, which skips `policy.protectStop` entirely. A
    // drovr-level pane-identity check (verified separately, 58319) proves
    // the wrong PANE is never closed, but says nothing about whether the
    // id became newly protected (mid-handoff, a fresh lease, anything
    // `protectStop` exists to guard) in the gap between the guard's final
    // confirming observation and the actual stop() call. `protectStop`
    // here models exactly that: it starts false (so the guard can
    // legitimately track the id across its grace window) and flips true
    // right as the stop attempt itself is evaluated, standing in for a
    // hold that appeared in that exact gap.
    let protectNow = false;
    const herd = fakeHerd(
      () => ({ ids: [], complete: false, deadLifecyclePaneIds: ["PROTECTED-1"] }),
      () => fakeRuntimePolicy((id) => id === "PROTECTED-1" && protectNow)
    );
    let now = 0;
    const tickNow = () => now;

    await reconcileDisabledRules(herd, () => true, undefined, tickNow); // observation 1
    now += 61_000;
    protectNow = true; // the hold/replacement appears before the grace-clearing final observation's stop attempt
    await reconcileDisabledRules(herd, () => true, undefined, tickNow); // observation 2 clears the grace window — but protectStop now guards the actual stop

    expect(herd.stopped).not.toContain("PROTECTED-1"); // protectStop under the current lease must block the RPC itself, not just the drovr pane match
    expect(herd.stopCalls.every((c) => c.id !== "PROTECTED-1" || c.leased)).toBe(true); // if it's ever called at all for this id, it must carry the lease — never the unleased bypass
  });
});
