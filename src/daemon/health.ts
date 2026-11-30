import type { BuildReport } from "../agents/build-identity.js";
import type { DetectorCoverage } from "./coverage.js";
import type { AdmissionSnapshot } from "../agents/admission.js";
import type { CurrencyReport } from "./currency.js";
import type { UnresolvedRelationship } from "../rules/rules.js";
import type { CredentialDeathAlert } from "../agents/login-expired-alert.js";
import type { CodexDialogSighting } from "../agents/codex-dialog-sightings.js";

/**
 * Liveness for the poll loop, independent of the loop's own error seam.
 *
 * `startLoop`'s `onError` only fires when a poll's fetch stage REJECTS — it
 * never fires when the loop dies silently (a synchronous throw inside
 * @brooswit/sundry's `watch()` observe step, or a suspended host simply not
 * ticking) (BUTCHR-18/BUTCHR-6). So liveness here is a POSITIVE heartbeat:
 * `recordSuccess()` is called once a poll cycle has actually completed
 * (search + reconcile + related + label sync all returned), and staleness is
 * the absence of a recent one — never derived from `onError`.
 */
export interface ComponentHealth {
  name: string;
  /** Whether this component is currently healthy. */
  ok: boolean;
  /** "starting": no success yet, still inside the startup grace period. "ok": a recent success. "stale": no success within the threshold, past the grace period. */
  state: "starting" | "ok" | "stale";
  /** ISO timestamp of the last successful cycle, or null if it has never succeeded. */
  lastSuccessAt: string | null;
  /** Milliseconds since the last success (or since start, if it has never succeeded). 0 while "ok". */
  staleForMs: number;
}

export interface HealthStatus {
  ok: boolean;
  components: ComponentHealth[];
  /**
   * BUTCHR-54: this daemon's own running build identity (sha/version/start/
   * pid/unit) — deliberately a SIBLING field, never an entry in
   * `components[]`. `ok` is the AND over components on purpose (liveness);
   * a daemon that doesn't know its own sha is not thereby unhealthy, so
   * build identity must never be able to flip `ok`. Absent entirely when
   * the caller (see src/daemon/index.ts) doesn't pass one to
   * `combineHealth` — e.g. every existing test fixture in this file's test
   * suite, unaffected by this addition.
   */
  build?: BuildReport;
  /**
   * BUTCHR-179: per-detector verification coverage — a SECOND sibling,
   * alongside `build`, for the same reason `build` is one: `ok` is the AND
   * over liveness `components[]` on purpose, and a detector declining to
   * verify one ticket this poll (an Atlassian fetch that failed) does not
   * mean the DAEMON is unhealthy — the poll loop itself completed fine.
   * Conflating the two would make an external, transient, already-logged
   * Atlassian degradation flip `ok` red, which an uptime checker would read
   * as "restart the daemon" — actively unhelpful, since a restart fixes
   * nothing about Atlassian. Absent entirely when the caller doesn't pass
   * one to `combineHealth` (see `src/daemon/coverage.ts`'s `CoverageTracker`
   * and its call sites for what populates this in production).
   */
  coverage?: DetectorCoverage[];
  /**
   * BUTCHR-284: the admission cap and current fleet-wide residency — a THIRD
   * sibling, alongside `build`/`coverage`, for the same reason those two
   * are: `ok` is the AND over liveness `components[]` on purpose, and
   * sitting AT the cap is a normal, healthy state — it must never be able
   * to flip `ok` red (see src/agents/admission.ts for the full mechanism).
   * `residency` is `null` before this daemon has taken any TRUSTED census
   * yet (see `AdmissionController.snapshot`) — never a bare `0`, which would
   * be indistinguishable from "checked, genuinely empty". Absent entirely
   * when the caller doesn't pass one to `combineHealth` (e.g. every existing
   * test fixture in this file's own test suite, unaffected by this
   * addition).
   */
  admission?: AdmissionSnapshot;
  /**
   * BUTCHR-329: this daemon's own build-currency verdict (whether its
   * running build matches `refs/remotes/origin/main` — see
   * src/agents/build-currency.ts) — a FOURTH sibling, alongside
   * `build`/`coverage`/`admission`, for the same reason those three are:
   * `ok` is the AND over liveness `components[]` on purpose, and a daemon
   * running STALE code is not thereby *unhealthy* in the liveness sense —
   * it is stale, which is a different claim, and conflating the two is the
   * whole disease this field exists to name honestly instead of hiding.
   * `/health` already has a 503 contract other things key on; flipping `ok`
   * for staleness would change the meaning of an endpoint other things
   * depend on, and whether `/health` may ever go red for a non-liveness
   * reason is a separate, still-open question (BUTCHR-276) this field
   * deliberately does not touch.
   *
   * `verdict.status` is `"current" | "stale" | "unknown"`, always present
   * and always carrying its own evidence (an `unknown` verdict always
   * carries a `reason` — required by `CurrencyVerdict`'s own type, so it
   * can never be silently empty) — a consumer parsing JSON can distinguish
   * "nothing is wrong" from "I could not check" by `verdict.status` alone,
   * never merely by a human reading prose (BUTCHR-175's founding rule).
   *
   * Expensive to compute (see src/daemon/currency.ts's own doc comment), so
   * this is a CACHED value, recomputed at most once per interval — read
   * `checkedAt` alongside `verdict`: a cached verdict is itself a thing
   * that can go stale, and a reader must be able to tell a fresh one from a
   * cached one, the same disease this whole field exists to fix, one level
   * up. Absent entirely when the caller doesn't pass one to `combineHealth`
   * (e.g. every existing test fixture in this file's own test suite,
   * unaffected by this addition) — never a bare missing field once the
   * daemon IS passing one, which would be indistinguishable from an older
   * daemon that never had the feature.
   */
  currency?: CurrencyReport;
  /**
   * Per resource type loop health for the github-issue, jira-idea and zendesk-ticket loops —
   * a sibling, not `components[]`, so a GitHub outage or a bad idea query
   * never flips `ok` (and the 503 contract) that the Jira work loop owns.
   * Each entry says whether its rules run, whether its polls are completing,
   * and the last poll failure. Absent when the caller passes none.
   */
  resourceLoops?: ResourceLoopReport[];
  /**
   * BUTCHR-405: enabled `jira-work` rules whose `relationships.childRule` or
   * `relationships.inwardConnectionRules` name a rule id absent from this
   * daemon's own loaded rules (see `unresolvedRelationships` in
   * src/rules/rules.ts, which this field and the matching startup warning
   * both compute from — they can never disagree). Rules are loaded once at
   * startup, so this is static for the daemon's lifetime, computed once and
   * passed in on every call rather than recomputed per request.
   *
   * `parseRules` already refuses to load a rules file where such a
   * reference is missing from that SAME file (a hard startup error naming
   * the bad id), so this key is expected to stay ABSENT for every rules file
   * that loads today — it is a safety net over any enabled `jira-work` rule
   * set, not only ones assembled by a single `loadRules()` call, and starts
   * finding real gaps once something (e.g. cross-daemon observer rules)
   * lets a rule set carry a reference `parseRules` doesn't reject.
   *
   * A `childRule` entry here is a documentation/validation gap only, never a
   * routing one: PR #372 (BUTCHR-388, already in main) dropped the
   * `childRule` gate on `Implements` routing, so today `childRule` guards no
   * live routing edge — a boss hears its implementer on the `Implements`
   * link alone, with no rules-file wiring. `inwardConnectionRules` is the
   * field that still matters for routing: it gates the live `Relates` edge
   * (`relatedForRules` in src/rules/resource-type.ts), so a dangling
   * `inwardConnectionRules` entry here does mean a broken connection.
   *
   * ABSENT (no key at all), never an empty array, when there is nothing
   * unresolved — the same "absent means nothing to report" convention
   * `disabledReason` above already uses, chosen so a consumer can branch on
   * `"unresolvedRelationships" in health` instead of checking a length.
   */
  unresolvedRelationships?: UnresolvedRelationship[];
  /**
   * FACTORY-363/FACTORY-397: the current host-wide "Claude Code credential
   * appears dead" alert, if one is open — a sibling field, same "additive,
   * never flips `ok`" pattern `admission`/`coverage`/`unresolvedRelationships`
   * above already use, for the same reason: `ok` is the AND
   * over liveness `components[]` on purpose, and a dead CREDENTIAL is not a
   * liveness failure of THIS daemon's own poll loops (the loops themselves
   * keep polling fine) — conflating the two would make `/health`'s 503
   * contract fire for a condition a restart cannot fix. This is the status
   * SURFACE a human (or an uptime checker) finds this alert on WITHOUT any
   * agent or Claude API call in the path — see
   * `src/agents/login-expired-alert.ts`'s own header for why that matters:
   * this condition kills the very credential every other recovery lever in
   * this daemon depends on. ABSENT (no key at all), never null, when no
   * episode is open — the same "absent means nothing to report" convention
   * `unresolvedRelationships` above already uses.
   */
  credentialDeathAlert?: CredentialDeathAlert;
  /**
   * FACTORY-425 (implements FACTORY-419): every Codex unrecognised-dialog
   * fingerprint sighted since this daemon started tracking, with its
   * aggregate sighting (episode) count and a representative excerpt — see
   * `src/agents/codex-dialog-sightings.ts`'s own header for what counts as a
   * sighting and why these counts are a LOWER BOUND, never an authoritative
   * total. A sibling, same "additive, never flips `ok`" reasoning
   * `credentialDeathAlert` above already uses:
   * these are purely observational counts, not a liveness signal for this
   * daemon's own poll loops. ABSENT (no key at all), never an empty array,
   * when nothing has been sighted yet — the same "absent means nothing to
   * report" convention `unresolvedRelationships` above already uses.
   */
  codexUnrecognisedDialogSightings?: CodexDialogSighting[];
  /**
   * FACTORY-647: whether the dashboard-app's Vite build is actually present
   * on disk (see `dashboardAppStatus`, src/web/static-assets.ts) — a
   * sibling, same "additive, never flips `ok`" reasoning as `build`/
   * `coverage`/`admission`/`currency`/`credentialDeathAlert` above: `ok` is the AND over liveness
   * `components[]` on purpose, and a missing web build is a DEPLOY gap, not
   * a liveness failure of this daemon's own poll loops — this daemon serves
   * the old server-rendered pages (`/`, `/configurations`) just fine without
   * it. This is the status SURFACE an operator or an uptime checker finds
   * the gap on; the startup log's own `[butchr:dashboard-app]` line (see
   * src/daemon/index.ts) is the other half of "fail loudly", for whoever is
   * watching the journal instead of curling `/health`. Absent entirely when
   * the caller doesn't pass one to `combineHealth` (e.g. every existing test
   * fixture in this file's own test suite, unaffected by this addition).
   */
  dashboardApp?: { built: boolean; path: string };
  /**
   * FACTORY-772: per-loop restart history recorded by the issue-loop
   * watchdog (src/daemon/loop-watchdog.ts) — a sibling, same
   * "additive, never flips `ok`" reasoning as every sibling above: a
   * restart already having happened is reported here for an operator to
   * SEE, but `ok` must keep meaning only "is a loop currently fresh" —
   * folding a past restart into that AND would make a daemon that has
   * already self-healed read as unhealthy forever, which is backwards (the
   * whole point of the watchdog is that it fixes the problem, not merely
   * flags it). This is the surface that answers "did this restart silently
   * and come back, with no trace?" — the failure mode `ComponentHealth`'s
   * `state` flipping from `"stale"` back to `"ok"` on its own cannot answer,
   * since a bare `"ok"` looks identical whether the loop was always healthy
   * or was just force-restarted a moment ago. ABSENT (no key at all), never
   * an empty array, when no watchdog is wired in (e.g. every existing test
   * fixture in this file's own test suite, unaffected by this addition).
   */
  loopWatchdog?: LoopWatchdogReport[];
  /**
   * FACTORY-922 (implementing story FACTORY-921): how many times
   * `createIssueEventRules`'s `decide()` (src/resources/issue.ts) could not
   * confirm whether a pure `updated` bump was a real change — its comment
   * fetch was skipped under load or failed outright — and chose not to
   * notify rather than guess (see that module's own §3D fallback comment).
   * A sibling, same "additive, never flips `ok`" reasoning as every
   * sibling above: a skipped comment check is an EXTERNAL Atlassian
   * degradation (or load-shedding), already logged
   * (`skippedCommentCheckLine`, src/jira-watch/skipped-comment-check-log.ts)
   * — not a liveness failure of this daemon's own poll loop, which keeps
   * ticking fine; the retained snapshot means the diff simply re-fires on a
   * later poll, no change lost. Monotonically increasing for the daemon's
   * lifetime (never reset), same convention as every other lifetime count
   * in this codebase (e.g. `AdmissionSnapshot`'s own counters) — a consumer
   * graphing this over time watches its RATE, not its absolute value.
   * Absent entirely when the caller doesn't pass one to `combineHealth`
   * (e.g. every existing test fixture in this file's own test suite,
   * unaffected by this addition).
   */
  commentChecksSkipped?: number;
  /**
   * FACTORY-972 (story FACTORY-971, item 5): lifetime count of DELIVERED
   * `agent:stalled` boss wakes (`createIssueEventRules`'s `decide()`,
   * src/resources/issue.ts) — a sibling, same "additive, never flips
   * `ok`" shape `commentChecksSkipped` above already is. Monotonically
   * increasing for the daemon's lifetime, same convention as every other
   * lifetime count here — watch its RATE, not its absolute value. Absent
   * entirely when the caller doesn't pass one to `combineHealth`.
   */
  stalledWakes?: number;
  /**
   * FACTORY-972 (item 4/5): lifetime count of `agent:stalled` wakes the
   * per-recipient hourly rate cap REJECTED — counted and logged, never
   * delivered, so this counter and `stalledWakes` above never double-count
   * the same event. Same lifetime-monotonic, additive-only shape.
   */
  stalledWakesCapped?: number;
}

/**
 * FACTORY-772: one named loop's restart history, as tracked by
 * `createLoopWatchdog` (src/daemon/loop-watchdog.ts). `restartCount` and
 * `lastRestartAt` are watchdog-forced restarts ONLY — an ordinary successful
 * poll never touches either field, so a reader can tell "healthy the whole
 * time" (`restartCount` 0) apart from "healthy again, but only because the
 * watchdog intervened" (`restartCount` > 0) — the exact distinction a bare
 * `ComponentHealth.state` of `"ok"` cannot make on its own.
 */
export interface LoopWatchdogReport {
  /** The `ComponentHealth.name` this restart history is for (e.g. "pollLoop", "notify"). */
  name: string;
  /** How many times the watchdog has forced a restart of this loop since the daemon started. */
  restartCount: number;
  /** ISO timestamp of the most recent watchdog-forced restart, or null if it has never fired. */
  lastRestartAt: string | null;
}

export interface ResourceLoopReport extends ComponentHealth {
  /** False when no rules of this type run (the loop still stops leftover agents). */
  enabled: boolean;
  /** Why the rules do not run, when known. */
  disabledReason?: string;
  /** Polls failed since the last success. */
  consecutiveFailures: number;
  /** The most recent poll failure, even if a success has followed it. */
  lastError: { at: string; message: string } | null;
  /**
   * FACTORY-1052: how long this loop has been continuously FENCED (rule
   * authority's `canObserve()` false, so `runResourceLoop` never reached
   * `discovery.search()`/`reconcileNow` this tick) — 0 whenever the most
   * recent tick actually observed. `recordSuccess()` is still called on a
   * fenced tick (see `src/daemon/loop.ts`'s own comment on that branch), so
   * `ok`/`state`/`staleForMs` above report "fresh" the whole time a resource
   * sits fenced — exactly the blind spot that let DFO-78 (FACTORY-1052)
   * silently go unstaffed for ~5 hours after a review handback: the poll and
   * notify heartbeats stayed green throughout, because fencing fires that
   * SAME success callback, while admission/respawn were never attempted.
   * This field exists to make that distinguishable from `/health` alone,
   * without needing the authenticated rule/control status routes.
   */
  fencedForMs: number;
  /** ISO timestamp this loop most recently completed a fenced (non-observing) tick, or null if it never has. */
  lastFencedAt: string | null;
}

export interface LoopHealthOptions {
  /** Component name reported in the health response and journal lines. */
  name: string;
  /**
   * How long without a successful cycle before this component is stale — also
   * used as the startup grace period, so "just booted" and "actually stuck"
   * share one documented number instead of two knobs to keep in sync.
   */
  thresholdMs: number;
  now?: () => number;
  /** Free-text daemon log line for stale/recovery transitions. Optional; omitted, transitions are simply never logged. */
  log?: (line: string) => void;
  /** How often the transition watcher checks for a loop that has gone quiet without ever calling recordSuccess() or status(). Default 5s. */
  checkIntervalMs?: number;
}

export interface LoopHealth {
  /** Call once a poll cycle completes successfully. */
  recordSuccess(): void;
  /** Current health snapshot. */
  status(): HealthStatus;
  /** Stop the internal transition-watcher timer. */
  stop(): void;
}

/**
 * Combine several independently-tracked `LoopHealth` components into one
 * `/health` response (BUTCHR-57): `ok` is the AND of every component, and
 * `components` is their concatenation, in the order given. Deliberately
 * additive rather than a change to `createLoopHealth`/`status()` themselves —
 * a single `createLoopHealth` instance keeps its existing one-component
 * contract untouched (BUTCHR-18/BUTCHR-6's callers, and any test built on
 * that shape, are unaffected); a caller with more than one liveness signal to
 * report (the poll loop, the notify stage) calls each instance's `status()`
 * and combines the results here instead. `build` (BUTCHR-54), `coverage`
 * (BUTCHR-179), and `admission` (BUTCHR-284) all ride along as sibling
 * fields on the returned `HealthStatus` — see each type's own doc comment
 * for why none of them is ever folded into `components[]`.
 */
export const combineHealth = (
  components: readonly LoopHealth[],
  build?: BuildReport,
  coverage?: readonly DetectorCoverage[],
  admission?: AdmissionSnapshot,
  currency?: CurrencyReport,
  resourceLoops?: readonly ResourceLoopHealth[],
  unresolvedRelationships?: readonly UnresolvedRelationship[],
  credentialDeathAlert?: CredentialDeathAlert,
  codexUnrecognisedDialogSightings?: readonly CodexDialogSighting[],
  dashboardApp?: { built: boolean; path: string },
  loopWatchdog?: readonly LoopWatchdogReport[],
  commentChecksSkipped?: number,
  stalledWakes?: number,
  stalledWakesCapped?: number,
): HealthStatus => {
  const statuses = components.map((c) => c.status());
  return {
    ok: statuses.every((s) => s.ok),
    components: statuses.flatMap((s) => s.components),
    ...(build ? { build } : {}),
    ...(coverage ? { coverage: [...coverage] } : {}),
    ...(admission ? { admission } : {}),
    ...(currency ? { currency } : {}),
    ...(resourceLoops ? { resourceLoops: resourceLoops.map((l) => l.report()) } : {}),
    ...(unresolvedRelationships && unresolvedRelationships.length ? { unresolvedRelationships: [...unresolvedRelationships] } : {}),
    ...(credentialDeathAlert ? { credentialDeathAlert } : {}),
    ...(codexUnrecognisedDialogSightings && codexUnrecognisedDialogSightings.length
      ? { codexUnrecognisedDialogSightings: [...codexUnrecognisedDialogSightings] }
      : {}),
    ...(dashboardApp ? { dashboardApp } : {}),
    ...(loopWatchdog && loopWatchdog.length ? { loopWatchdog: [...loopWatchdog] } : {}),
    ...(commentChecksSkipped !== undefined ? { commentChecksSkipped } : {}),
    ...(stalledWakes !== undefined ? { stalledWakes } : {}),
    ...(stalledWakesCapped !== undefined ? { stalledWakesCapped } : {}),
  };
};

const fmtSecs = (ms: number): string => `${Math.round(ms / 1000)}s`;

/**
 * Tracks one component's liveness off a positive heartbeat. A stale loop is
 * loud on its OWN, without anyone curling `/health` — a timer (not just
 * `recordSuccess`) checks and logs transitions, since the entire point is
 * that a dead loop produces no further events to hang a check off of.
 */
export function createLoopHealth(opts: LoopHealthOptions): LoopHealth {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? (() => {});
  const startedAt = now();
  let lastSuccessAt: number | null = null;
  let loudlyStale = false;

  const isFresh = () => lastSuccessAt !== null && now() - lastSuccessAt <= opts.thresholdMs;
  const isPending = () => lastSuccessAt === null && now() - startedAt <= opts.thresholdMs;
  const staleForMs = () => (lastSuccessAt === null ? now() - startedAt : now() - lastSuccessAt);

  const checkTransition = () => {
    const fresh = isFresh();
    if (fresh && loudlyStale) {
      loudlyStale = false;
      log(`  [health] ${opts.name} recovered — last success ${new Date(lastSuccessAt!).toISOString()}`);
    } else if (!fresh && !isPending() && !loudlyStale) {
      loudlyStale = true;
      log(`  [health] ${opts.name} STALE — no successful poll in ${fmtSecs(staleForMs())} (threshold ${fmtSecs(opts.thresholdMs)})`);
    }
  };

  const timer = setInterval(checkTransition, opts.checkIntervalMs ?? 5_000);
  timer.unref?.();

  return {
    recordSuccess() {
      lastSuccessAt = now();
      checkTransition();
    },
    status() {
      const fresh = isFresh();
      const state: ComponentHealth["state"] = fresh ? "ok" : isPending() ? "starting" : "stale";
      const components: ComponentHealth[] = [{
        name: opts.name,
        ok: fresh,
        state,
        lastSuccessAt: lastSuccessAt === null ? null : new Date(lastSuccessAt).toISOString(),
        staleForMs: fresh ? 0 : staleForMs(),
      }];
      return { ok: components.every((c) => c.ok), components };
    },
    stop() {
      clearInterval(timer);
    },
  };
}

/**
 * FACTORY-752 (FACTORY-746 (c)): a liveness component — same `components[]`
 * AND-gating contract as `createLoopHealth` — that ALSO distinguishes a tick
 * that REJECTED from one that simply completed with nothing to do.
 *
 * EXPLICIT DESIGN DECISION (argued here, restated in the PR description):
 * this rides in `components[]`, NOT in the `resourceLoops[]` sibling array
 * `createResourceLoopHealth` already feeds. `createResourceLoopHealth`
 * tracks the identical recordSuccess/recordError pair, but its own doc
 * comment on `HealthStatus.resourceLoops` explains why THOSE stay siblings:
 * a GitHub/Jira/Zendesk poll failing is an EXTERNAL degradation, already
 * logged, that a daemon restart cannot fix — folding it into `ok` would
 * make an uptime checker cry "restart me" for a condition restarting does
 * nothing about. The permission-answer tick is a different case: FACTORY-746's
 * 10-08 incident was precisely a LIVENESS blind spot of this daemon's own —
 * a wedged in-process loop going unnoticed for ~50 minutes, the same class
 * of failure `pollLoop`/`notify` already gate `ok` on. So this component
 * asserts the permission-answer tick IS a liveness signal of the daemon,
 * joining the AND, same as its two `components[]` siblings — not an
 * external-degradation sibling like the resource loops.
 *
 * `recordSuccess()` must be called once per tick that COMPLETED, whether or
 * not it found anything eligible — an idle tick is exactly the case this
 * exists to make indistinguishable from "stale" only once it has genuinely
 * been too long (`thresholdMs`), never on every idle pass. `recordError()`
 * is called once per tick that REJECTED (e.g. the `agent.list()` failure
 * path in `runPermissionAnswerTick`, src/agents/permission-answer-loop.ts) —
 * it does NOT advance `lastSuccessAt`/`staleForMs` on its own (a run of
 * rejections alone still goes stale on schedule, which is the point), it
 * only records `lastErrorAt`/`consecutiveFailures` so a reader can tell "has
 * not ticked in a while, and the last attempt rejected" apart from "has not
 * ticked in a while, with no rejection ever logged" (the original incident's
 * own silence: two rejections, THEN nothing at all — this field is what
 * would have let a reader tell those two shapes of silence apart).
 */
export interface TickHealthReport extends ComponentHealth {
  /** ISO timestamp of the most recent tick that REJECTED, or null if none ever has. */
  lastErrorAt: string | null;
  /** Ticks that have rejected since the last success (reset to 0 by `recordSuccess()`, same convention as `ResourceLoopReport.consecutiveFailures`). */
  consecutiveFailures: number;
}

export interface TickHealth extends LoopHealth {
  /** Call once per tick that rejected (e.g. a failed `agent.list()`) — distinct from, and never a substitute for, `recordSuccess()`. */
  recordError(error: unknown): void;
  status(): { ok: boolean; components: TickHealthReport[] };
}

export function createTickHealth(opts: LoopHealthOptions): TickHealth {
  const heartbeat = createLoopHealth(opts);
  const now = opts.now ?? Date.now;
  let lastErrorAt: number | null = null;
  let consecutiveFailures = 0;
  return {
    recordSuccess() {
      consecutiveFailures = 0;
      heartbeat.recordSuccess();
    },
    recordError(_error: unknown) {
      consecutiveFailures++;
      lastErrorAt = now();
    },
    status() {
      const [component] = heartbeat.status().components;
      const report: TickHealthReport = {
        ...component!,
        lastErrorAt: lastErrorAt === null ? null : new Date(lastErrorAt).toISOString(),
        consecutiveFailures,
      };
      return { ok: report.ok, components: [report] };
    },
    stop: () => heartbeat.stop(),
  };
}

export interface ResourceLoopHealthOptions extends LoopHealthOptions {
  enabled: boolean;
  disabledReason?: string;
}

export interface ResourceLoopHealth {
  /** Call once a poll completes (runResourceLoop's onPollSuccess). */
  recordSuccess(): void;
  /** Call when a poll fails (runResourceLoop's onError). */
  recordError(error: unknown): void;
  /**
   * FACTORY-1052: call once per tick that completed FENCED — rule authority
   * intentionally skipped discovery this tick, so `recordSuccess()` fires
   * (the loop is alive) but no admission/respawn was attempted. Distinct
   * from `recordError`: a fenced tick did not fail, it just observed
   * nothing. Never call both for the same tick.
   */
  recordFenced(): void;
  report(): ResourceLoopReport;
  stop(): void;
}

/** A `createLoopHealth` heartbeat plus the failure detail an operator needs to tell a broken resource type from a quiet one. */
export function createResourceLoopHealth(opts: ResourceLoopHealthOptions): ResourceLoopHealth {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? (() => {});
  const heartbeat = createLoopHealth(opts);
  let consecutiveFailures = 0;
  let lastError: ResourceLoopReport["lastError"] = null;
  // FACTORY-1052: `fencedSince` marks the start of the CURRENT continuous
  // fenced streak (cleared the moment a real, observing tick succeeds);
  // `lastFencedAt` is the last fenced tick ever, kept across streaks so a
  // reader can see fencing happened even after it clears. `loudlyFenced`
  // mirrors `createLoopHealth`'s own `loudlyStale` pattern — log once on the
  // transition past `opts.thresholdMs`, not on every one of the 15s ticks.
  let fencedSince: number | null = null;
  let lastFencedAt: number | null = null;
  let loudlyFenced = false;
  // FACTORY-1052: `runResourceLoop`'s fenced branch calls `onFenced` then
  // `onPollSuccess` for the SAME tick (src/daemon/index.ts wires both to
  // this instance) — without this flag, the immediately-following
  // `recordSuccess()` would clear `fencedSince` right back out, making
  // `fencedForMs` read 0 forever. Set by `recordFenced()`, consumed by the
  // very next `recordSuccess()` call so an UNRELATED later success (a
  // genuinely observing tick) still clears the streak normally.
  let suppressNextClear = false;
  return {
    recordSuccess() {
      consecutiveFailures = 0;
      if (suppressNextClear) {
        suppressNextClear = false;
      } else {
        fencedSince = null;
        loudlyFenced = false;
      }
      heartbeat.recordSuccess();
    },
    recordError(error) {
      consecutiveFailures++;
      lastError = { at: new Date(now()).toISOString(), message: String((error as Error)?.message ?? error) };
    },
    recordFenced() {
      const at = now();
      fencedSince ??= at;
      lastFencedAt = at;
      suppressNextClear = true;
      if (!loudlyFenced && at - fencedSince >= opts.thresholdMs) {
        loudlyFenced = true;
        log(`  [health] ${opts.name} FENCED for ${fmtSecs(at - fencedSince)} — rule authority is skipping discovery/admission every tick; poll/notify heartbeats stay green regardless`);
      }
      // Self-sufficient on its own (a caller that only ever invokes
      // `recordFenced()` still gets a live heartbeat) — `suppressNextClear`
      // above is what keeps a REDUNDANT, immediately-following
      // `recordSuccess()` call (today's actual wiring) from undoing the
      // streak this same call just recorded.
      heartbeat.recordSuccess();
    },
    report() {
      const [component] = heartbeat.status().components;
      return {
        ...component!,
        enabled: opts.enabled,
        ...(opts.disabledReason ? { disabledReason: opts.disabledReason } : {}),
        consecutiveFailures,
        lastError,
        fencedForMs: fencedSince === null ? 0 : now() - fencedSince,
        lastFencedAt: lastFencedAt === null ? null : new Date(lastFencedAt).toISOString(),
      };
    },
    stop: () => heartbeat.stop(),
  };
}
