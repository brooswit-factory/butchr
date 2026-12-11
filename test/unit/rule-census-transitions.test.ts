import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { HerdrHerd } from "../../src/agents/herd.js";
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
  const client = {
    agent: {
      list: async () => ({ agents: agents.slice() }),
      start: async (p: any) => { agents.push({ name: p.name, pane_id: p.pane_id, ...(createdCwd !== undefined ? { cwd: createdCwd } : {}), workspace_id: createdWorkspaceId, agent: "claude" }); },
    },
    pane: {
      close: async () => {},
      read: async () => ({ read: { text: "" } }),
      reportAgentSession: async () => ({}),
    },
    workspace: {
      create: async (p: any) => { createdCwd = p.cwd; return { root_pane: { pane_id: `${createdWorkspaceId}:p1` } }; },
      rename: async () => ({}),
      reportMetadata: async () => ({}),
    },
  };
  return { client: client as any, agents };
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
});
