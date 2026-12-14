import { describe, expect, test } from "bun:test";
import { runResourceLoop } from "../../src/daemon/loop.js";
import type { Herd } from "../../src/agents/herd.js";
import type { RuntimePolicy } from "../../src/control-panel/rule-runtime.js";
import type { EventPoll, EventVerdict, ResourceType } from "../../src/resources/types.js";

/**
 * FACTORY-1052 follow-up (John, comment 58312): "trace whether any
 * production path can detect a dead pane and initiate that cleanup while
 * admission is fenced." Read-only call-path analysis (posted on the
 * ticket) found that `checkReap`, `checkCrashLoop`, `checkResidency`, and
 * the `plan.stop` loop inside `reconcileNow` are ALL reachable only via
 * the `await reconcileNow(...)` call in `runResourceLoop` (src/daemon/
 * loop.ts) — which the fenced branch's own early `return` skips entirely.
 * `reconcileDisabledRules` is the one thing guaranteed to run every tick
 * regardless of fencing, but it only ever stops a worker whose RULE is
 * explicitly OFF (`policy.disabledWorkers(lease)`), never a dead-but-
 * still-enabled one.
 *
 * This test operationalizes that analysis into a falsifiable scheduler
 * test, per John's "verify via a focused scheduler test" — it does NOT
 * stop a live worker (no real herd, no real pane): it runs
 * `runResourceLoop` for several ticks with `canObserve` permanently false
 * (simulating condition (c) from 58294/58300 — a dead pane keeping the
 * census incomplete) and asserts `herd.stop` is never called, for a
 * resource whose RULE stays enabled throughout (the disabled-rule case is
 * already covered by control-panel-rule-off.test.ts and is intentionally
 * out of scope here).
 */
interface Widget {
  id: string;
  payload: string;
}

function fakeHerd(ruleRuntime: () => RuntimePolicy): Herd & { stopped: string[]; spawned: string[] } {
  const running = new Set<string>();
  const spawned: string[] = [];
  const stopped: string[] = [];
  return {
    spawned,
    stopped,
    ruleRuntime,
    async runningIssues() {
      return [...running];
    },
    async staleIssues() {
      return [];
    },
    async spawn(sp) {
      spawned.push(sp.key);
      running.add(sp.key);
    },
    async stop(i) {
      stopped.push(i);
      running.delete(i);
    },
    async paneFor(i) {
      return running.has(i) ? `pane-${i}` : null;
    },
    async nudge() {
      return { delivered: true };
    },
    async resumeInPlace() {
      return "unresumable" as const;
    },
  };
}

function fakeRuntimePolicy(canObserve: () => boolean): RuntimePolicy {
  return {
    census() {},
    generation: () => 1,
    scope: () => fakeRuntimePolicy(canObserve),
    prepare: (desired) => desired,
    canObserve,
    canAdmit: () => true,
    canSpawn: () => true,
    spawnFailed() {},
    spawnSucceeded() {},
    spawnObservedExisting() {},
    disabledWorkers: () => [], // the rule itself stays ENABLED throughout — the dead-but-enabled case this test targets
    protectStop: () => false,
    protectRespawn: () => false,
    canNotify: () => true,
    ignoreNotification: () => false,
    notificationContext: () => undefined,
    noticeDisposition: () => "deliver",
  };
}

function widgetResourceType(): ResourceType<Widget> {
  return {
    discovery: {
      idOf: (w) => w.id,
      search: async () => [{ id: "DEAD-PANE-1", payload: "stale" }],
    },
    activation: { verdictFor: () => "active" },
    eventRules: {
      async poll(): Promise<EventPoll> {
        return {
          changedPrimary: [],
          changedRelated: [],
          async decide(): Promise<EventVerdict> {
            return { deliver: false };
          },
        };
      },
    },
    spawnConfig: {
      specFor: (w) => ({ key: w.id, issuetype: "widget", summary: w.payload, parent: null }),
    },
  };
}

describe("fenced admission: no automatic cleanup path exists for a dead-but-enabled worker (FACTORY-1052 follow-up)", () => {
  test("herd.stop() is never called across repeated fenced ticks, even though the resource's own rule stays enabled", async () => {
    const herd = fakeHerd(() => fakeRuntimePolicy(() => false)); // permanently fenced — models a stuck condition-(c) census
    const resourceType = widgetResourceType();

    const stop = runResourceLoop(resourceType, {
      herd,
      ownsId: () => true,
      ruleProvider: "jira-work",
      notify: () => {},
      intervalMs: 10,
    });
    await new Promise((r) => setTimeout(r, 60)); // several ticks at this interval
    stop();

    expect(herd.stopped).toEqual([]); // the call-path analysis's claim, made falsifiable: nothing ever reaches herd.stop() while fenced
    expect(herd.spawned).toEqual([]); // and nothing gets (re)spawned either — this is the same fencing FACTORY-1052/#838 already covers, restated here as context
  });
});
