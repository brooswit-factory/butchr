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
  /**
   * Review finding (John, 58694, exact head 14938943): grace was tracked
   * purely by the bare issue id, so a genuine pane SWAP between the two
   * required observations — id X's lifecycle adopting a brand-new
   * replacement pane B in the gap right after X's pane A was first seen
   * missing — could satisfy `GRACE_OBSERVATIONS` by combining A's single
   * observation with B's single, unrelated observation, stopping B before
   * B had ever independently completed its own grace period. Binding each
   * entry to the specific pane id it was opened for, and treating a
   * mismatch here as a brand-new first observation rather than a second
   * confirmation, is what makes grace specific to ONE tracked lifecycle
   * identity, never transferable across a swap under the same issue id.
   */
  paneId: string;
}

export class DeadPaneGuard {
  private readonly entries = new Map<string, GraceEntry>();

  /**
   * One fresh, successful census observation's dead-pane candidates, each
   * naming the specific pane id its own locally-tracked lifecycle still
   * claims. Returns the ids now confirmed gone across `GRACE_OBSERVATIONS`
   * CONSECUTIVE calls, for the SAME tracked pane id, spanning at least
   * `GRACE_MS`. An id missing from `candidates` this call — because its
   * pane reappeared, because a newer lifecycle now corroborates it, or
   * because it was never a candidate to begin with — has its tracking
   * entry deleted immediately, restarting the grace period from scratch if
   * it ever goes missing again later. This is the exact mechanism that
   * makes a reappearing pane, or a superseded/newer lifecycle, safe: either
   * one simply stops appearing in `candidates` on a subsequent fresh
   * observation, and this guard forgets it ever saw the id missing. A pane
   * SWAP under the same still-missing id — the id stays a candidate, but
   * under a different `paneId` — is handled the same way: see `paneId`'s
   * own doc comment on `GraceEntry`.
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

  /**
   * Review finding (John, 58694): an action-time census, read immediately
   * before the actual stop attempt, finding NO candidate for `id` is a
   * CONTRADICTION of this same id's own two prior confirming observations
   * — not a routine "stayed missing" tick. Left untouched, that
   * contradicted grace would simply sit in `entries` until some LATER,
   * unrelated candidacy under the same id (a different pane, observed
   * independently) walked in and inherited the old count as a head start.
   * The caller (`reconcile-disabled-rules.ts`) calls this explicitly when
   * its own precheck disagrees with the confirmation that made `id`
   * eligible, so any further candidacy under this id must restart from a
   * fresh first observation, exactly like a failed census's `reset()` —
   * just scoped to the one id the contradiction was actually about.
   */
  clear(id: string): void {
    this.entries.delete(id);
  }

  observe(candidates: readonly { id: string; paneId: string }[], now: number): { id: string; paneId: string }[] {
    const byId = new Map(candidates.map((c) => [c.id, c.paneId]));
    for (const id of [...this.entries.keys()]) if (!byId.has(id)) this.entries.delete(id);
    const eligible: { id: string; paneId: string }[] = [];
    for (const { id, paneId } of candidates) {
      const e = this.entries.get(id);
      if (!e || e.paneId !== paneId) {
        this.entries.set(id, { firstSeenAt: now, count: 1, paneId });
        continue;
      }
      e.count += 1;
      if (e.count >= GRACE_OBSERVATIONS && now - e.firstSeenAt >= GRACE_MS) eligible.push({ id, paneId });
    }
    return eligible;
  }
}
