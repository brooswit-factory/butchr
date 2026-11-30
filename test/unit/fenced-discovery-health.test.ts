import { describe, expect, test } from "bun:test";
import { runResourceLoop } from "../../src/daemon/loop.js";
import { createResourceLoopHealth } from "../../src/daemon/health.js";
import type { Herd } from "../../src/agents/herd.js";
import type { RuntimePolicy } from "../../src/control-panel/rule-runtime.js";
import type { EventPoll, EventVerdict, ResourceType } from "../../src/resources/types.js";

/**
 * FACTORY-1052: DFO-78 returned from a review handback with no live pane and
 * sat silently unstaffed for ~5 hours. Root cause, traced to
 * `runResourceLoop` (src/daemon/loop.ts): whenever rule authority's
 * `canObserve(provider)` is false, the loop takes an early-return "fenced"
 * branch that NEVER calls `resourceType.discovery.search()` or
 * `reconcileNow` (so no admission/respawn is ever attempted for ANY
 * resource of that provider) — but it still calls `onPollSuccess`/
 * `onNotifySuccess`, the exact callbacks `/health`'s `pollLoop`/`notify`/
 * `resourceLoops[]` components treat as "this loop is fine". A resource type
 * can therefore sit fenced indefinitely while every health signal stays
 * green, with no way to tell "idle, nothing matched" apart from "frozen,
 * nothing was ever evaluated" — which is exactly what made this incident
 * take hours of raw log archaeology instead of one `/health` read.
 *
 * This file is the previously-missing regression coverage for that branch:
 * before this ticket, no test anywhere (`grep -rn canObserve test/` finds
 * only `control-panel-rule-runtime.test.ts`, never `loop.test.ts`) exercised
 * `runResourceLoop` with `canObserve` false at all.
 */

interface Widget {
  id: string;
  payload: string;
}

function fakeHerd(ruleRuntime: () => RuntimePolicy): Herd & { spawned: string[] } {
  const running = new Set<string>();
  const spawned: string[] = [];
  return {
    spawned,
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

/** Minimal `RuntimePolicy` stub — `runResourceLoop`'s fenced branch only ever calls `generation()` and `canObserve()`. */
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
    disabledWorkers: () => [],
    protectStop: () => false,
    protectRespawn: () => false,
    canNotify: () => true,
    ignoreNotification: () => false,
    notificationContext: () => undefined,
    noticeDisposition: () => "deliver",
  };
}

/** One widget ("DFO-78") the type always wants staffed — standing in for a Task matched by an enabled rule. */
function widgetResourceType(searchCalls: { count: number }): ResourceType<Widget> {
  return {
    discovery: {
      idOf: (w) => w.id,
      search: async () => {
        searchCalls.count++;
        return [{ id: "DFO-78", payload: "handback" }];
      },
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

describe("runResourceLoop's fenced branch (FACTORY-1052)", () => {
  test("while canObserve is false: discovery/admission never runs, but onFenced + onPollSuccess + onNotifySuccess all fire every tick", async () => {
    const searchCalls = { count: 0 };
    const herd = fakeHerd(() => fakeRuntimePolicy(() => false));
    const resourceType = widgetResourceType(searchCalls);
    let fencedPolls = 0, fencedCalls = 0, pollSuccesses = 0, notifySuccesses = 0;

    const stop = runResourceLoop(resourceType, {
      herd,
      ownsId: () => true,
      ruleProvider: "jira-work",
      notify: () => {},
      intervalMs: 10,
      onFencedPoll: async () => {
        fencedPolls++;
      },
      onFenced: () => {
        fencedCalls++;
      },
      onPollSuccess: () => {
        pollSuccesses++;
      },
      onNotifySuccess: () => {
        notifySuccesses++;
      },
    });
    await new Promise((r) => setTimeout(r, 35));
    stop();

    // The exact DFO-78 shape: a matching, always-eligible resource never
    // gets discovered (let alone admitted/respawned) while fenced.
    expect(searchCalls.count).toBe(0);
    expect(herd.spawned).toEqual([]);
    // Yet every liveness signal /health relies on kept firing, same as a
    // genuinely healthy poll — this is the blind spot, pinned directly.
    expect(fencedPolls).toBeGreaterThan(0);
    expect(pollSuccesses).toBeGreaterThan(0);
    expect(notifySuccesses).toBeGreaterThan(0);
    // The new signal this ticket adds: a reader can now tell these ticks
    // were fenced, not genuinely observing.
    expect(fencedCalls).toBe(pollSuccesses);
  });

  test("once canObserve flips true: discovery/admission resumes immediately and the previously-matched resource gets spawned — the restart-recovery path, exercised without a restart", async () => {
    const searchCalls = { count: 0 };
    let observe = false;
    const herd = fakeHerd(() => fakeRuntimePolicy(() => observe));
    const resourceType = widgetResourceType(searchCalls);

    const stop = runResourceLoop(resourceType, {
      herd,
      ownsId: () => true,
      ruleProvider: "jira-work",
      notify: () => {},
      intervalMs: 10,
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(herd.spawned).toEqual([]); // still fenced — nothing admitted yet

    observe = true; // e.g. the daemon restart that actually resolved DFO-78
    await new Promise((r) => setTimeout(r, 25));
    stop();

    expect(searchCalls.count).toBeGreaterThan(0);
    expect(herd.spawned).toEqual(["DFO-78"]);
  });

  test("ResourceLoopHealth wired to onFenced: /health's resourceLoops[] can now distinguish a long fenced streak from genuine idle polling", () => {
    let t = 0;
    const jiraWorkHealth = createResourceLoopHealth({ name: "jira-work", enabled: true, thresholdMs: 1_000, now: () => t, checkIntervalMs: 1e9 });
    // Mirrors src/daemon/index.ts's actual wiring: onFenced then onPollSuccess, every tick, for hours.
    for (let i = 0; i < 6; i++) {
      t += 15_000;
      jiraWorkHealth.recordFenced();
      jiraWorkHealth.recordSuccess();
    }
    const report = jiraWorkHealth.report();
    expect(report.ok).toBe(true); // the loop IS alive — this must stay true
    expect(report.fencedForMs).toBeGreaterThanOrEqual(5 * 15_000); // but it has been fenced almost the whole time
    expect(report.lastFencedAt).toBe(new Date(t).toISOString());
    jiraWorkHealth.stop();
  });
});
