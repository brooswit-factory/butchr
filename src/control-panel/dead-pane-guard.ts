/**
 * FACTORY-1052 follow-up — the "smallest safe correction" John asked for
 * (comments 58314/58315): the fenced branch of `runResourceLoop` (src/
 * daemon/loop.ts) never reaches `reconcileNow`, so none of `checkReap`/
 * `checkCrashLoop`/`checkResidency`/the `plan.stop` loop can ever detect
 * or clean up a worker whose own lifecycle keeps claiming a pane Herdr's
 * live list no longer corroborates (condition (c) in the ticket's own
 * analysis) — a stuck census has no automatic way out. The only thing
 * proven to run every tick regardless of fencing is
 * `reconcileDisabledRules` (src/control-panel/reconcile-disabled-rules.ts),
 * so that is where this guard's output gets acted on.
 *
 * Deliberately modeled on `ReapGuard` (src/agents/reap.ts) — same shape,
 * same reasoning, same conservative defaults — but scoped to a DIFFERENT
 * question: ReapGuard decides a WORKSPACE is agentless-and-owned long
 * enough to reclaim; this guard decides a LIFECYCLE's own claimed pane has
 * gone uncorroborated by Herdr's live list long enough across CONSECUTIVE
 * fresh, successful snapshots to be worth stopping. Per John's explicit
 * scoping (58315): an absent pane_id, launch_pending, a stale/failed
 * snapshot, or a duplicate-continuation mismatch is never routed through
 * this guard at all — `HerdrHerd.ruleCensus()`'s own `deadLifecyclePaneIds`
 * isolates condition (c) alone before this guard ever sees an id, and a
 * thrown/failed `ruleCensus()` call never produces a candidate set in the
 * first place (the caller's own try/catch resets tracking on error — see
 * `reconcile-disabled-rules.ts`).
 */

/** Consecutive confirmations required, same convention as `ReapGuard`. */
const GRACE_OBSERVATIONS = 2;
/** Minimum wall-clock span those confirmations must cover, same convention as `ReapGuard`. */
const GRACE_MS = 60_000;

interface GraceEntry {
  firstSeenAt: number;
  count: number;
}

export class DeadPaneGuard {
  private readonly entries = new Map<string, GraceEntry>();

  /**
   * One fresh, successful census observation's `deadLifecyclePaneIds`.
   * Returns the ids now confirmed gone across `GRACE_OBSERVATIONS`
   * CONSECUTIVE calls spanning at least `GRACE_MS`. An id missing from
   * `candidateIds` this call — because its pane reappeared, because a
   * newer lifecycle now corroborates it, or because it was never a
   * candidate to begin with — has its tracking entry deleted immediately,
   * restarting the grace period from scratch if it ever goes missing
   * again later. This is the exact mechanism that makes a reappearing
   * pane, or a superseded/newer lifecycle, safe: either one simply stops
   * appearing in `candidateIds` on a subsequent fresh observation, and
   * this guard forgets it ever saw the id missing.
   */
  /**
   * Review finding (task-review-opus, FACTORY-1052/PR #840): a failed/
   * thrown `ruleCensus()` call is not itself an observation — it is an
   * UNKNOWN, not a confirmation of absence and not a confirmation of
   * presence either. Without this, a candidate's in-progress count could
   * silently survive a failed snapshot and resume counting on the next
   * success, turning "two CONSECUTIVE successful observations" into "two
   * successful observations with an unknown gap in between" — not the
   * same claim. The caller (`reconcile-disabled-rules.ts`) calls this in
   * its own `catch`, before rethrowing, so every tracked candidate must
   * clear the failure and restart from a fresh first observation.
   */
  reset(): void {
    this.entries.clear();
  }

  observe(candidateIds: readonly string[], now: number): string[] {
    const candidates = new Set(candidateIds);
    for (const id of [...this.entries.keys()]) if (!candidates.has(id)) this.entries.delete(id);
    const eligible: string[] = [];
    for (const id of candidates) {
      const e = this.entries.get(id);
      if (!e) {
        this.entries.set(id, { firstSeenAt: now, count: 1 });
        continue;
      }
      e.count += 1;
      if (e.count >= GRACE_OBSERVATIONS && now - e.firstSeenAt >= GRACE_MS) eligible.push(id);
    }
    return eligible;
  }
}
