import type {ProviderReadiness} from './provider-readiness.js';
import {nativeSessionHash} from '../control-panel/worker-rollout.js';
import {WORKER_CANARY_KICKOFF} from '../control-panel/worker-rollout.js';
import type {WorkerRollout} from '../control-panel/worker-rollout.js';
import type {WorkerChange,WorkerChangeResult} from "../control-panel/worker-reconciliation.js";
import {createLifecycleFence} from '../control-panel/lifecycle-fence.js';
import type {RuntimePolicy} from "../control-panel/rule-runtime.js";
import { instanceFreezeStore, watchInstanceFreeze } from '@brooswit/drovr-events';
import { createHash } from "node:crypto";
import {lstatSync} from "node:fs";
import {join} from "node:path";
import { ManagedHerdrLifecycle, classifyProviderQuotaText, managedAgentProviderOfProcess, ProviderAvailabilityRegistry, processProviderAvailability, startManagedAgent, HerdrError, type ManagedAgentProvider, type DrovrClient, type results, type AgentStartOptions } from "@brooswit/drovr";
import { prepareFactoryWorkspace } from "../mcp/registration.js";
import { buildWorkspace, writePreLaunchClaudeFiles, workspaceExternalMcp, workspacePermissionMode, workspaceStrictMcpConfig, workspaceLizardMode, workspaceModel, workspaceEffort, workspaceSessionId, discoverClaudeSessionId, persistDiscoveredSessionId, invalidatePersistedSessionId, claudeTranscriptExists, agentIdOfWorkspacePath, ensureWorkspaceDir, workspaceDirFor, workspaceRoot, workspaceIsolation, type SpawnSpec } from "./workspace.js";
import { decideRespawnResume } from "./respawn.js";
import { clearStopCause, persistIntentionalStop, workspaceStopCause } from "./stop-cause.js";
import { decodeAgentKey } from "../rules/agent-key.js";
import { baseDisplayLabel, FULL_AGENT_KEY_METADATA_FIELD, METADATA_SOURCE, resolveDisplayLabels } from "../rules/display-label.js";
import { agentLaunchConfig, agentStartParams, kickoffFor, spawnArgs, checkArgv, providerOrder, type AgentConfig, type AgentProvider, type RestoredResumePolicy } from "./argv.js";
import type { AgentEffort, McpServerBinding } from "../rules/rules.js";
import type { SessionLimitRefusal } from "./session-limit.js";
import { strandedCandidates, type StrandedCandidate } from "./reap.js";
import { reportAgentSession } from "./report-agent-sessions.js";
import { panesFor, groupOwnedPanes, aggregateVerdict, type ResidencyVerdict } from "./residency-census.js";
export type { SpawnSpec } from "./workspace.js";
export type { StrandedCandidate } from "./reap.js";
export type { ResidencyVerdict } from "./residency-census.js";


/**
 * What nudge() actually accomplished — plain "delivered: true" (KAN-829) hid
 * a prompt that landed on a session-limit refusal, so `[notify] … prompt
 * delivered` was logged for a prompt that was, in fact, refused. `delivered`
 * still means "the send call itself succeeded" (agent.prompt did not throw —
 * distinct from `false`, where no agent was running or the pane rejected the
 * send outright, e.g. blocked on a dialog); `refusal` is set in addition,
 * after the verify wait, when the pane shows the session's refusal rather
 * than a started turn — the caller (daemon/index.ts) uses this to log
 * `refused (session limit, resets …)` instead of a bare "delivered", so the
 * operator can `grep` the journal for it.
 */
export interface NudgeResult {
  delivered: boolean;
  refusal?: SessionLimitRefusal;
}

/**
 * FACTORY-501 — the fixed prefix every `StaleAgent.reason` produced by the
 * herdr-restored-pane classification below starts with. Exported so
 * `src/daemon/loop.ts` can distinguish a restored-pane `"deferred"`/`"stuck"`
 * outcome from the model/effort-only resume path (FACTORY-312/PR #551) at
 * the point the staleness reason is known, WITHOUT re-deriving the
 * classification itself (`isHerdrRestoredPane`, this file) a second time —
 * a single source of truth for the exact string both sides must agree on.
 */
export const RESTORED_PANE_STALE_REASON_PREFIX = "session preserved: herdr restored this pane";

/** A running agent found to be stale: its process argv lacks butchr's spawn flags. */
export interface StaleAgent {
  issue: string;
  /** Why it's stale — a checkArgv() reason string, e.g. "argv lacks --permission-mode bypassPermissions". */
  reason: string;
  /** The offending process's real argv, for the log line and Jira notice. */
  observedArgv: string[];
  /**
   * FACTORY-314, widened by FACTORY-411/FACTORY-424 — `true` for a Claude
   * agent whose staleness is EITHER the `resolvedAgentOf` model/effort
   * comparison below, OR a `checkArgv`/`checkManagedAgentArgv` failure whose
   * ENTIRE reason is confined to the three fields the classification doc
   * (`docs/session-field-reload-classification.md`) names as generalizable:
   * `permissionMode`, `strictMcpConfig`, and the `mcpServers` `channel`-flag
   * half — see `resumableArgvReason()`, this file, for the exact per-reason
   * classification and why it must be a deliberate allowlist, never a
   * blanket "any checkArgv failure is resumable". Never `true` for a
   * non-Claude provider, or for a `checkArgv` failure that mixes an allowed
   * flag with ANY other one (a mixed reason means at least one field outside
   * the verified set changed too, and this ticket only verified `claude
   * --resume` tolerating the three fields above, individually and together
   * with model/effort — not an unbounded combination with unverified
   * flags). Widened AGAIN by FACTORY-470/472 via a SEPARATE, non-allowlist
   * push site: a herdr-restored pane (a bare `claude --resume <id>` after a
   * host hard reset, missing ALL of butchr's flags including `--mcp-config`
   * — never allowlist-eligible) is also `true`, decided by identity
   * (`isHerdrRestoredPane()`, this file) rather than by which flags are
   * missing. The reconcile loop (`src/daemon/loop.ts`) reads this to choose
   * `herd.resumeInPlace()` over today's `herd.stop()`+`herd.spawn()`; every
   * OTHER stale reason leaves this `false`/absent and keeps today's
   * fresh-restart behaviour completely unchanged.
   */
  resumable?: boolean;
}

/** What the reconcile loop needs from herdr. Abstracted so it fakes cleanly in tests. */
export interface Herd {
  ruleRuntime?:()=>RuntimePolicy;
  /**
   * FACTORY-1052 follow-up: `deadLifecyclePaneIds` names ids whose own
   * locally-tracked lifecycle (`HerdrHerd`'s private `lifecycles` map)
   * claims a live pane that THIS SAME fresh, successful snapshot's agent
   * list does not corroborate — i.e. condition (c) from the ticket's own
   * analysis, in isolation from (a) (no pane_id yet / launch_pending) and
   * (b) (a duplicate-id continuation pair) which never appear here. Always
   * a subset of the ids `complete=false` can be attributed to. Optional;
   * a `Herd` without it (every fixture before this ticket) simply never
   * offers any dead-pane cleanup candidates.
   *
   * `deadLifecyclePanes` names the SAME condition-(c) ids together with the
   * specific pane id each one's own lifecycle still claims — added per
   * John's 58694 finding so `DeadPaneGuard` can bind grace to one tracked
   * pane identity, not just the bare issue id (a pane swap between two
   * grace observations must never satisfy the grace period by combining
   * two different panes' single observations). `deadLifecyclePaneIds`
   * stays for callers/fixtures that only need the ids; `deadLifecyclePanes`
   * is its pane-identity-aware superset, always naming the exact same ids.
   */
  ruleCensus?():Promise<{ids:string[];complete:boolean;deadLifecyclePaneIds?:readonly string[];deadLifecyclePanes?:readonly {id:string;paneId:string}[]}>;
  /**
   * FACTORY-1052 follow-up: re-adopts whatever a fresh `agent.list()` shows
   * at this id's cwd into its lifecycle's own tracked identity. Exists
   * solely for the dead-pane cleanup path in `reconcile-disabled-rules.ts`
   * to call AFTER its postcheck has already proven something new answers
   * to this id — see `HerdrHerd.retainCurrent`'s own doc comment for why
   * it must never be called unconditionally right after every `stop()`.
   * `excludePaneId`, when given, is the pane id the lifecycle held
   * immediately before the stop attempt — identity that must NEVER be
   * re-adopted even if it's still (or again) visible, since that would be
   * a stale/lagging sighting of the very pane the stop just targeted, not
   * a genuine replacement (Wroos Bit + task-review-opus, exact head
   * 81925b01). Optional; a `Herd` without it (every fixture before this
   * ticket) simply never retains cross-tick lifecycle identity for a
   * raced replacement — cleanup's close/report safety is unaffected
   * either way.
   */
  retainCurrent?(id: string, excludePaneId?: string): Promise<void>;
  /**
   * FACTORY-1052 follow-up: the lifecycle's own CACHED pane identity for
   * `id` (`ManagedHerdrLifecycle.current?.paneId`), synchronous and
   * read-only — never an `agent.list()` RPC, never `resolveCurrent()`.
   * Exists so `reconcile-disabled-rules.ts` can capture, immediately
   * before attempting `herd.stop()`, exactly which pane that stop is
   * about to target — `paneFor()` cannot serve this purpose, because once
   * a fresh snapshot stops corroborating the cached identity (precisely
   * the condition that makes an id a dead-pane candidate in the first
   * place), `paneFor()`'s own live-list filtering returns nothing for it.
   * Optional; a `Herd` without it simply never excludes a pane from
   * `retainCurrent`'s re-adoption.
   */
  trackedPaneId?(id: string): string | undefined;
  frozen?(ids: readonly string[]): Promise<ReadonlySet<string>>;
  /** Issues that currently have a butchr-managed agent running. */
  runningIssues(): Promise<string[]>;
  /**
   * Running agents whose claude process was found, but its argv lacks
   * butchr's spawn flags — e.g. a pane herdr restored as a bare
   * `claude --resume <id>` after a server restart. Resolved from the pane's
   * OWN foreground process (herdr's `pane.process_info`) — never by scanning
   * /proc for a process sharing the cwd, which a stray process at that cwd
   * could confuse (see CHANGELOG). An agent whose process can't be found at
   * all is NOT stale (unknown ≠ stale).
   */
  staleIssues(): Promise<StaleAgent[]>;
  /**
   * Start an agent for an issue (idempotent — a no-op if one is already
   * running). `origin` — see `SpawnOrigin` — names which reconcile loop is
   * calling; optional and defaults to `"spawn"` (every caller before
   * BUTCHR-334, and the ordinary plan-spawn loop today), so no existing
   * caller needs to change.
   */
  spawn(spec: SpawnSpec, origin?: SpawnOrigin, ruleLease?:number): Promise<void>;
  /** Observe a desired worker's quota state before reconciliation decides to spawn. */
  recoverQuota?(spec: SpawnSpec): Promise<"not-refused" | "recovered" | "waiting">;
  reconcilePreferences?(spec:SpawnSpec,isCurrent:()=>boolean,change?:WorkerChange):Promise<WorkerChangeResult>;
  /** Shut off the agent for an issue (idempotent). */
  stop(issue: string, ruleLease?:number): Promise<void>;
  /** The current pane id of an issue's agent, freshly resolved, or null if not running. */
  paneFor(issue: string): Promise<string | null>;
  /**
   * Deliver `text` to the issue's agent as a prompt — this STARTS a turn on an
   * idle agent (a channel push renders mid-turn but cannot wake one). Queues on
   * a busy agent. `delivered: false` if no agent is running or the pane
   * refused the send outright (blocked); `refusal` set if the send succeeded
   * but the pane shows a session-limit refusal rather than a started turn.
   */
  nudge(issue: string, text: string, ruleLease?:number): Promise<NudgeResult>;
  /**
   * The provider actually running an issue's agent right now, resolved from
   * its pane's OWN foreground process (the same source `staleIssues()`
   * already trusts) — never from static config, which under ordered
   * provider fallback (BUTCHR-238/docs/agent-providers.md) can differ from
   * what is actually running. `null` when no agent is running, or its
   * provider can't be determined from the pane (a starting shell, a process
   * that already exited, a pane blocked on a dialog). Optional so no
   * existing `Herd` fake needs updating (BUTCHR-413's Codex channel relay is
   * its only caller so far). See `HerdrHerd`'s implementation for reuse with
   * `staleIssues()`'s identical lookup.
   */
  providerOf?(issue: string): Promise<ManagedAgentProvider | null>;
  /**
   * FACTORY-314 — relaunch a `StaleAgent.resumable` issue's Claude session on
   * the SAME pane with `--resume <persisted-session-id>` plus the new
   * model/effort and the full flag set, instead of `stop()`+`spawn()`
   * (which discards the conversation). Deliberately NOT `ManagedHerdrLifecycle`-based:
   * that class always mints a brand-new pane/workspace for ANY
   * "continue after change" request (verified against the pinned drovr
   * 0.15.1 source — see the ticket's own comment trail), the wrong tool for
   * relaunching in place.
   *
   * SIX outcomes, each with a DIFFERENT caller response (`reconcileNow`,
   * src/daemon/loop.ts):
   * - `"resumed"`: success — conversation preserved, SAME session id, and
   *   CONFIRMED alive (see `"failed"` below for the case this rules out).
   *   Comment: "session preserved", never "re-read your ticket".
   * - `"deferred"`: the agent is mid-turn right now — never interrupts a
   *   turn. The caller retries a later poll; no stop, no spawn, no comment
   *   per-poll (a bounded consecutive-count notice only, `ResumeDeferGuard`).
   * - `"stuck"`: EITHER `/exit` was sent but the pane never returned to a
   *   shell prompt (a dialog, a hang) — do NOT relaunch onto it, do NOT kill
   *   it — OR (MEASURED live) the pane DID return to a shell but herdr
   *   rejects the relaunch with `agent_name_taken`: the old process can
   *   still hold the pane's agent name for a moment even after it stops
   *   being the reported foreground process — OR (FACTORY-1037) `launchPending`
   *   has persisted for the SAME pane past `LAUNCH_PENDING_STUCK_TIMEOUT_MS`:
   *   a launch that never actually started (a native shell-readiness race
   *   truncating the injected command is the measured incident cause) and
   *   that herdr itself gives no bounded deadline for once its Blocked phase
   *   is reached. Same non-destructive retry as `"deferred"` in every case,
   *   distinguished only in the eventual notice's wording (a human likely
   *   needs to look, not just wait).
   * - `"unresumable"`: resuming isn't possible because no id could ever be
   *   pinned down — no persisted session id at all (a pre-FACTORY-314
   *   workspace), or the running provider isn't Claude, or the agent
   *   disappeared entirely. The caller falls back to today's
   *   stop-then-fresh-spawn, with a comment that says plainly the session
   *   id could not be determined.
   * - `"unresumable-transcript-gone"` (FACTORY-470/472): a DIFFERENT,
   *   narrower unresumable shape — the id WAS determined (it's the exact
   *   value compared against the pane's own observed argv, or the
   *   previously-persisted id), but its transcript is gone. Reported with
   *   its own distinct comment ("a transcript for the persisted session id
   *   could not be found") rather than the misleading "session id could not
   *   be determined" — that phrase is simply false when the id is known and
   *   only its transcript is missing. Same stop-then-fresh-spawn fallback as
   *   `"unresumable"` otherwise.
   * - `"failed"`: the relaunch was ACCEPTED by herdr but Claude did not stay
   *   up (an unavailable model, or any other immediate exit), OR herdr
   *   itself rejected the relaunch attempt against a pane already confirmed
   *   empty — caught by a brief post-launch liveness check, since herdr
   *   accepting a launch only means the process started. The model/effort
   *   files are deliberately left UNCHANGED (persisted only after a
   *   CONFIRMED-alive relaunch — see this method's own body) so a failed
   *   attempt stays detectable rather than looking "already matching" on the
   *   next poll. The caller falls back to today's stop-then-fresh-spawn,
   *   with a comment that says plainly the resume failed and why.
   *   FACTORY-525: the WHY — the herdr error when the relaunch itself was
   *   rejected, or an explicit "no exit status captured" when Claude simply
   *   didn't stay up with nothing thrown — is available via
   *   `lastResumeFailureDetail(issue)` immediately after this outcome, since
   *   herdr exposes no exit code for a pane's process and this string is the
   *   only place that reason survives past this call.
   * Never throws for any of the six; only a genuine herdr/RPC failure does.
   *
   * FACTORY-426: REQUIRED, not optional — `scopedHerd` (src/daemon/loop.ts),
   * the one wrapper production's real reconcile call site actually goes
   * through, explicitly delegates named `Herd` members instead of spreading
   * (see that function's own doc comment for why). `resumeInPlace` being
   * declared optional here is exactly what let `scopedHerd` silently omit it
   * from that list and still compile — `herd.resumeInPlace` was `undefined`
   * on every real poll, so the `if (info.resumable && herd.resumeInPlace)`
   * guard below was false on every poll and control fell straight through to
   * the old stop()+spawn() path, even though every regression test (built on
   * a fake `Herd` object that DOES define `resumeInPlace`, calling
   * `reconcileNow` directly rather than through `scopedHerd`) passed. Making
   * this required means a `Herd` implementation or fake that forgets it
   * fails to COMPILE, closing the gap TypeScript couldn't catch when it was
   * optional. A fake that has no use for real resume behaviour can implement
   * it as `async () => "unresumable"`.
   */
  resumeInPlace(spec: SpawnSpec, ruleLease?:number): Promise<"resumed" | "deferred" | "stuck" | "unresumable" | "unresumable-transcript-gone" | "failed">;

  /**
   * FACTORY-525: the reason `resumeInPlace(spec)`'s most recent `"failed"`
   * outcome for `issue` happened — the herdr error's own message when the
   * relaunch attempt itself was rejected, or the literal "no exit status
   * captured" when Claude simply did not stay up and nothing was ever
   * thrown (herdr exposes no exit code for a pane's process, so this is the
   * honest ceiling, not a gap in this method). `undefined` when `issue`'s
   * last `resumeInPlace()` outcome was anything other than `"failed"`, or
   * this detail was already read once (read-once, like the outcome itself —
   * nothing here is meant to be polled).
   * Optional, same reasoning as `providerOf` below: only `HerdrHerd`
   * populates it, and a fake `Herd` with no interest in this detail needs no
   * implementation. Unlike `resumeInPlace` itself, this one carries no
   * FACTORY-426 "silently never called" hazard — a caller that skips it
   * merely loses the extra detail, never the underlying respawn behaviour.
   */
  lastResumeFailureDetail?(issue: string): string | undefined;

  /**
   * FACTORY-916 — whether `issue`'s most recent successful `spawn()`
   * `--resume`d its prior Claude session instead of starting fresh (an
   * ordinary fresh spawn that happened to resume, NOT `resumeInPlace()` —
   * see `HerdrHerd.lastFreshSpawnResumed`'s own doc comment for the full
   * contract). Read-once (`false` once already read, same shape as
   * `lastResumeFailureDetail` above). Optional for the same reason that
   * field is: only `HerdrHerd` populates it, and a fake `Herd` with no
   * interest in this detail can simply omit it — its caller in
   * `src/daemon/loop.ts` falls back to the ordinary respawn comment
   * whenever this accessor is absent or returns `false`.
   */
  lastFreshSpawnResumed?(issue: string): boolean;
}

export interface ManagedHerdAgent {
  issue: string;
  pane: string;
  cwd: string;
  status: string;
}

const AGENT_PREFIX = "butchr-";
/** Hex characters of the key's SHA-256 in a name: `butchr-` plus 24 is 31, under Herdr's 32-character limit. */
const NAME_HASH_LEN = 24;
/**
 * Display name only (identity comes from the workspace cwd). Herdr accepts
 * only lowercase `[a-z0-9_-]` names of at most 32 characters, while agent keys
 * are arbitrarily long, mixed-case, and full of `:`, `/` and `#`. So the name
 * is a fixed-length hash of the exact key: one key always gets the same name,
 * distinct keys get distinct names, and no key can make it invalid.
 */
const nameFor = (key: string) => AGENT_PREFIX + createHash("sha256").update(key).digest("hex").slice(0, NAME_HASH_LEN);

/**
 * How long nudge() waits after delivering a prompt before checking whether a
 * turn actually started, vs. the prompt merely landing in an unsubmitted
 * composer (KAN-691 sat 2.5h on exactly that). 8s is long enough for Claude
 * Code to move off "idle" once it accepts input.
 */
const NUDGE_VERIFY_MS = 8_000;

/** Retry interval after Herdr confirms a shell-busy rejection. */
export const PANE_READY_WAIT_MS = 200;

/** Deadline for confirmed shell-busy retries; native launch timeouts remain Herdr-owned. */
export const PANE_READINESS_TIMEOUT_MS = 5_000;

/** @deprecated Historical reproduction-script budget; runtime uses Drovr's deadline. */
export const PANE_BUSY_MAX_RETRIES = 4;

/**
 * FACTORY-314 — how long `resumeInPlace()` waits for a pane it just asked to
 * `/exit` to actually show a shell in its foreground, polling every
 * `RESUME_EXIT_POLL_MS`. Bounded deliberately: a pane that never returns to
 * a shell (stuck on a confirmation, a hung process) must never be relaunched
 * onto — see that method's own doc comment for why the caller aborts rather
 * than force-killing anything when this deadline passes.
 */
export const RESUME_EXIT_TIMEOUT_MS = 10_000;
export const RESUME_EXIT_POLL_MS = 250;

/**
 * FACTORY-1037 — how long `resumeInPlaceExclusive`'s own `launchPending`
 * deferral (below) may persist for the SAME issue/pane before it is
 * reported `"stuck"` instead of `"deferred"` forever. That method's own
 * existing comment on this already named the gap this closes: herdr's
 * Pending launch phase is itself deadline-bounded (source-read, not
 * measured: 30s default/300s cap at the pinned version), but its Blocked
 * phase has none, so a launch-pending deferral hit while Blocked "does not
 * resolve 'in practice'; it can persist." 300_000ms is deliberately well
 * above herdr's own documented worst-case Pending bound, so a launch that
 * is still progressing through herdr's OWN bounded phase is never
 * misclassified — only a deferral that outlives even that generous margin
 * (necessarily either stuck in herdr's unbounded Blocked phase, or
 * otherwise never settling) is reclassified. "stuck", not a new outcome:
 * same non-destructive contract as every other `"stuck"` return here (no
 * stop, no spawn, no touching the pane) — see `Herd.resumeInPlace`'s own
 * doc comment for why that, not `"unresumable"` or a fresh outcome, is the
 * correct shape for "needs a human, but nothing here is safe to automate."
 */
export const LAUNCH_PENDING_STUCK_TIMEOUT_MS = 300_000;

/**
 * FACTORY-314 (FACTORY-312 review, 26137 point 2) — how long `resumeInPlace()`
 * waits after `startManagedAgent` returns before confirming Claude actually
 * stayed up. Herdr accepting the launch only means the process STARTED; an
 * unavailable model or similar exits almost immediately (measured: exit 1
 * within a couple seconds) and this is the only thing that catches it.
 */
export const RESUME_LAUNCH_VERIFY_MS = 3_000;

/**
 * FACTORY-314 (PR #513 review fix) — how many times `startProviders()`
 * retries `discoverClaudeSessionId` after a fresh Claude launch (waiting
 * `SESSION_DISCOVERY_POLL_MS` between attempts) before giving up and logging
 * a WARNING. MEASURED necessary live: a single check immediately after
 * `ManagedHerdrLifecycle.start()` returns can race Claude's own
 * transcript-file creation (see `startProviders`'s own doc comment on this
 * exact seam) and find nothing even though the launch is genuinely healthy.
 *
 * ITERATION-COUNTED, deliberately NOT a `this.monotonicNow()` deadline like
 * `resumeInPlace()`'s own exit-wait loop: this one is reached by EVERY
 * successful Claude spawn, including every existing test that fakes `wait`
 * as instant (`instant = () => Promise.resolve()`) without also faking
 * `monotonicNow` in lockstep. A wall-clock deadline compared against REAL
 * `performance.now()` would not budge while `wait` resolves instantly,
 * turning a discovery that legitimately never finds anything (any test with
 * no real transcript on disk) into a real ~15s stall PER SPAWN — measured
 * directly: it hung this ticket's own test suite. Counting attempts instead
 * ties the bound to `wait()` itself, so a faked instant `wait` makes the
 * whole retry loop resolve in microtasks, exactly like every other bounded
 * loop in this file that is exercised under `instant`.
 */
export const SESSION_DISCOVERY_ATTEMPTS = 15;
export const SESSION_DISCOVERY_POLL_MS = 1_000;

/**
 * FACTORY-411/FACTORY-424 (classification doc, Finding 2, point 3) — the
 * deliberate, per-reason `checkArgv`/`checkManagedAgentArgv` allowlist that
 * decides whether a `StaleAgent` from a `checkArgv` FAILURE (as opposed to
 * the separate `resolvedAgentOf` model/effort push site) may set
 * `resumable: true`. `checkManagedAgentArgv` (`@brooswit/drovr`) returns
 * ONE joined string, `"argv lacks " + missing.join(", ")` — never a
 * structured list — so this parses that exact, verified format back apart
 * (each piece is `"<flag>"` or `"<flag> <value...>"`) rather than
 * re-deriving the comparison itself. Deliberately NOT exported from drovr as
 * constants (`CLAUDE_STRICT_MCP_FLAG`/`CLAUDE_DEVELOPMENT_CHANNELS_FLAG`),
 * so the three literal flag strings below are verified directly against the
 * pinned `@brooswit/drovr` version's own `checkManagedAgentArgv` source
 * (`node_modules/@brooswit/drovr/dist/index.js`) — re-verify them there if
 * the pinned version ever changes.
 *
 * A DELIBERATE ALLOWLIST, never a blanket "any checkArgv failure is
 * resumable" — the classification doc is explicit that only THESE three
 * fields were ever verified (FACTORY-314's own Step 0 style test) to have
 * `claude --resume` tolerate the flag changing: `permissionMode`
 * (`--permission-mode`), `strictMcpConfig` (`--strict-mcp-config`), and the
 * `mcpServers` `channel`-flag half (`--dangerously-load-development-channels`).
 * Every OTHER `checkArgv` reason — a `--mcp-config` VALUE mismatch, a
 * `--dangerously-bypass-approvals-and-sandbox`/`--cd`/`--config` mismatch (a
 * DIFFERENT `AgentConfig`/`spec.cwd` shape this ticket never verified `--resume`
 * against), or any future flag `checkManagedAgentArgv` ever grows — must stay
 * `false`, including when it appears ALONGSIDE an allowed flag in the SAME
 * `missing` list: a mixed reason means at least one unverified field changed
 * too, which is a combination this ticket never tested.
 */
export function resumableArgvReason(reason: string, provider: ManagedAgentProvider): boolean {
  if (provider !== "claude") return false;
  const prefix = "argv lacks ";
  if (!reason.startsWith(prefix)) return false;
  const pieces = reason.slice(prefix.length).split(", ");
  if (pieces.length === 0) return false;
  const ALLOWED_FLAGS = new Set(["--permission-mode", "--strict-mcp-config", "--dangerously-load-development-channels"]);
  return pieces.every((piece) => ALLOWED_FLAGS.has(piece.split(" ")[0] ?? ""));
}

/**
 * FACTORY-411/FACTORY-424 (classification doc, Finding 2, point 4: "Treat
 * Claude-only as a stated property") — `staleIssues()`'s own `checkArgv`-
 * failure push site delegates its `resumable`/`reason` computation here,
 * pulled out into its own named, directly testable function per PR #541
 * review (the reason-rewrite branch had no test of its own — an allowlist
 * unit test on `resumableArgvReason` proves WHETHER a reason is resumable,
 * a different claim from what the respawn comment SAYS when it isn't).
 *
 * `provider` is the REAL, currently-observed provider (`providerOfPane`'s
 * own result) — never guessed downstream from the reason string alone. If
 * this SAME reason would have been resumable on a Claude agent but this
 * agent's actual provider isn't Claude, the respawn comment states that
 * explicitly instead of reading as a bare argv diff with no hint that the
 * session loss is an intentional, Claude-only limitation rather than a bug.
 *
 * NOTE ON REACHABILITY: today, `spawnArgs`'s non-Claude branches
 * (`src/agents/argv.ts`, the `provider === "codex"` shape) never emit
 * `--permission-mode`/`--strict-mcp-config`/`--dangerously-load-development-channels`
 * at all, so `expected` never calls for them on a non-Claude agent and this
 * rewrite branch cannot currently be reached through `staleIssues()`'s own
 * `checkArgv` comparison for those flags specifically — it exists for the
 * day a non-Claude provider's expected argv DOES grow one of these fields
 * (or an equivalent), so that day doesn't also require remembering to wire
 * this message up. Tested directly (this function, not through a
 * synthetic/unreachable `staleIssues()` fixture) for exactly this reason.
 */
export function staleArgvOutcome(reason: string, provider: ManagedAgentProvider): { reason: string; resumable: boolean } {
  const resumable = resumableArgvReason(reason, provider);
  if (!resumable && provider !== "claude" && resumableArgvReason(reason, "claude")) {
    return {
      resumable,
      reason: `session lost: its definition changed ${reason.replace(/^argv lacks /, "")}, a field that CAN preserve a session on a Claude-vendor agent, but this agent's provider (${provider}) is not Claude — butchr's resume-in-place mechanism is Claude-only by construction (no verified --resume-equivalent exists for any other provider), so this is a stated limitation, not a defect`,
    };
  }
  return { reason, resumable };
}

/**
 * FACTORY-470/472 — herdr's OWN pane-restore mechanism (independent of
 * butchr, and outside this repo's source) relaunches a workspace's Claude
 * process, after a host hard reset, as a bare `claude --resume
 * <pre-boot-session-id>` with NONE of butchr's own launch flags
 * (permission-mode, mcp-config, development-channels, model/effort). Its
 * `checkArgv` reason therefore always lists ALL of those as missing,
 * including `--mcp-config` — never on `resumableArgvReason`'s allowlist
 * above, so this pane is `resumable: false` under that mechanism, always
 * (the measured "0 of 15 real panes" gap this ticket exists to close).
 *
 * This is deliberately NOT handled by widening that allowlist, and not by
 * a new field-by-field staleness classifier: a herdr-restored pane is not
 * "one flag drifted on an agent butchr itself launched" (what the allowlist
 * reasons about) — it is butchr's OWN launch flags being entirely absent,
 * on a process butchr never itself started this daemon lifetime. The
 * question that actually matters is identity, not which flags differ: is
 * this observed process a continuation of the SAME conversation butchr has
 * on record for this workspace? That is exactly the signal FACTORY-314/418
 * already trust — `workspaceSessionId(cwd)`, the persisted id `resumeInPlace()`
 * verifies a transcript for before ever relaunching anything — just read
 * from a different place: the pane's own observed `--resume <id>` argument,
 * rather than "no id at all" (the case FACTORY-418 already handles).
 *
 * A match means this is unambiguously the same conversation, whatever flags
 * herdr's restore omitted, and is safe to hand to the existing full-flag
 * `resumeInPlace()` relaunch (`resumeInPlaceExclusive`, this file) exactly
 * as any other `resumable` issue is. No match — including when
 * `persistedSessionId` is absent (never discovered) or was invalidated by
 * FACTORY-418 (its transcript removed, or a fresh launch's discovery poll
 * never completed) — falls straight through to today's allowlist/stop+spawn
 * behaviour, unchanged: this function returns `false` for any case it isn't
 * certain about, by construction (only a defined, matching pair is `true`).
 *
 * EMPIRICALLY VERIFIED (this ticket, isolated scratch directory, real
 * `claude` binary, no production daemon or fleet pane involved): a fresh
 * non-interactive session's `session_id`, resumed twice in a row with
 * `claude --resume <id> -p ...`, reported the IDENTICAL `session_id` both
 * times, backed by the SAME single transcript file on disk throughout (no
 * new file minted) — the persisted-id side of this equality does not drift
 * across repeated resumes, so this check cannot itself introduce a
 * FACTORY-43 respawn loop by the id moving out from under it. See this
 * file's `resumeInPlaceExclusive` for the pre-existing, independent
 * corollary: it deliberately never re-runs session-id discovery after a
 * successful relaunch, precisely because the id is expected to be stable.
 *
 * PR #560 REVIEW FIX — the `--resume` identity match ALONE is broader than
 * "herdr restored": a pane butchr itself relaunched via `resumeInPlace()`
 * (this ticket's own new path, or the pre-existing model/effort one) ALSO
 * carries `--resume <persisted id>` from then on — forever, since neither
 * path ever changes it. Without a second check, any LATER, genuinely
 * different drift on such an already-`--resume`d pane (e.g. a definition's
 * `mcpServers` binding changing) would ALSO match this identity check and
 * get silently relabelled "herdr restored" — exactly the "widen resume-in-
 * place to other definition-change cases" this ticket's own scope
 * explicitly excludes. The discriminator: butchr's OWN launches — a fresh
 * spawn AND every `resumeInPlace()` relaunch alike — unconditionally emit
 * `--mcp-config` (`agentLaunchConfig`'s claude branch, src/agents/argv.ts,
 * never optional). Herdr's OWN bare restore emits NONE of butchr's flags,
 * `--mcp-config` included. So `--mcp-config`'s outright ABSENCE from the
 * observed argv — never "present with a stale value", which is a real,
 * different drift this function must not swallow — is what actually means
 * "butchr did not launch this," not the `--resume` match by itself.
 */
/**
 * FACTORY-491 (director item 1) — every form claude's own CLI accepts for
 * `--resume`, not just the separate-argument shape `argvFlagValue`'s bare
 * `indexOf + 1` already matched. Herdr's REAL restored argv, measured on
 * codey by admin-assembly (FACTORY-467 comment 27815, relayed via
 * FACTORY-470/FACTORY-491): `["claude", "--resume", "<id>", "--model",
 * "haiku"]` — the separate-argument form, which the pre-existing match
 * already handled; this is defensive hardening against a future
 * launcher/herdr change silently emitting `--resume=<id>` or the short `-r`
 * flag (in either form) with no warning, not a fix for a currently-broken
 * case.
 */
function resumeArgvValue(argv: readonly string[]): string | undefined {
  for (const token of argv) {
    if (token.startsWith("--resume=")) return token.slice("--resume=".length);
    if (token.startsWith("-r=")) return token.slice("-r=".length);
  }
  const flagIndex = argv.findIndex((token) => token === "--resume" || token === "-r");
  return flagIndex >= 0 ? argv[flagIndex + 1] : undefined;
}

/**
 * FACTORY-491 (director item 4) — the THREE flags butchr's own launches
 * (a fresh spawn AND every `resumeInPlace()` relaunch alike) unconditionally
 * emit, verified directly against the pinned `@brooswit/drovr`'s own
 * `REQUIRED_CLAUDE_FLAGS` constant (`node_modules/@brooswit/drovr/dist/index.js`
 * — re-verify there if the pinned version ever changes; deliberately not
 * imported, the same reason `resumableArgvReason`'s own three-flag literal
 * set isn't). Widened from `--mcp-config` alone (PR #560's own discriminator)
 * because requiring only one of the three still lets a pane missing just
 * the OTHER two pass this check — narrower than "herdr launched none of
 * butchr's flags," the actual claim this function makes.
 */
const BUTCHR_LAUNCH_FLAGS = ["--permission-mode", "--mcp-config", "--dangerously-load-development-channels"] as const;

export function isHerdrRestoredPane(observedArgv: readonly string[], persistedSessionId: string | undefined): boolean {
  if (!persistedSessionId) return false;
  if (resumeArgvValue(observedArgv) !== persistedSessionId) return false;
  return !BUTCHR_LAUNCH_FLAGS.some((flag) => observedArgv.includes(flag));
}

/**
 * FACTORY-491 (director item 5) — the `BUTCHR_RESTORED_RESUME` canary/kill
 * switch gate: `"off"` never enables it (today's allowlist/stop+spawn
 * behaviour, unconditionally); `"all"` enables it regardless of
 * `agentName`; a `ReadonlySet` (the parsed comma-separated list,
 * `loadConfig`, src/config/config.ts) enables it only when `agentName` is
 * both defined and a member. `agentName` is `undefined` for a rule-engine
 * agent (a task/story/epic worker has no stable name to gate on — see
 * `isHerdrRestoredPane`'s own callsite in `staleIssues()`), which this never
 * enables under `"off"`/a named list — only `"all"` ever widens to those.
 */
export function restoredResumeEnabledFor(policy: RestoredResumePolicy, agentName: string | undefined): boolean {
  if (policy === "off") return false;
  if (policy === "all") return true;
  return agentName !== undefined && policy.has(agentName);
}

/**
 * BUTCHR-320: the single tag every spawn-attempt outcome line is emitted
 * under, whatever the outcome — success, failure, or the no-op early return
 * (see `spawn()`'s own doc comment for why all three share it). A window's
 * spawn attempt count is `count of lines under this tag`, with no
 * reconstruction from any other signal. `attempts = successes + failures +
 * noops` holds on its own, as a count of lines under this tag — that bare
 * rule is unaffected by anything below.
 *
 * BUTCHR-334 — THE CROSS-INSTRUMENT RULE, WITH ITS RESPAWN TERM: comparing
 * this tag's count against `[admission2]`'s own `admitted=` field (BUTCHR-320
 * falsifier 2) is a DIFFERENT, narrower claim than the bare rule above, and
 * "attempts == admitted" is FALSE on any poll containing a respawn.
 * `herd.spawn()` is called from TWO places in `reconcileNow`
 * (src/daemon/loop.ts): the ordinary plan-spawn loop, whose candidates ARE
 * admission-controlled, and the respawn loop, which is NOT —
 * `ReconcileOptions.admission`'s own doc comment says so explicitly:
 * "`plan.stop`/`plan.respawn` are never touched: only the spawn candidate
 * list is admission-controlled." The TRUE rule, for one poll:
 *
 *   attempts under [spawn]  ==  admitted from [admission2]'s `admitted=`
 *                              +  respawn attempts this same poll
 *
 * Every outcome line under this tag now carries `origin=spawn` or
 * `origin=respawn` (the `SpawnOrigin` param `spawn()` takes below) so BOTH
 * terms are countable from the journal alone — `respawn attempts = count of
 * [spawn] lines with origin=respawn`, whatever their outcome, INCLUDING a
 * FAILED respawn attempt: before this, a failed respawn's only OTHER trace
 * (the `[reconcile] <KEY> respawned:` line, loop.ts) is written only on
 * SUCCESS, so a failed respawn was indistinguishable, by tag, from a failed
 * plan spawn. `origin=` closes that gap without touching that line at all.
 * This is a FORMAT CHANGE to every line under this tag (every document that
 * quotes it needs updating to match) — never a behaviour change: `spec` and
 * the three outcomes are exactly as before, `origin` only labels which
 * caller produced the attempt.
 *
 * REVIEW FIX (round 1): `origin=` sits BEFORE the free-text error message on
 * the failure line — `failed origin=<x> — <message>`, never `failed — <message>
 * origin=<x>` — because `<message>` is SERVER-SUPPLIED text (`HerdrError`'s
 * own message comes from `body.message` off the wire) with nothing excluding
 * a newline in it. A structured field placed AFTER unbounded free text can
 * end up on a different journal line than its own tag the moment that text
 * contains one, silently undercounting `respawn attempts = count of [spawn]
 * lines with origin=respawn` in exactly the failing-and-looks-like-a-broken-
 * instrument shape this whole epic exists to close. The success/noop lines
 * don't have this hazard (`paneId` and the literal noop text are both
 * bounded), so only the failure line's field order matters here.
 */
export const SPAWN_TAG = "[spawn]";

/**
 * FACTORY-426 (epic-authorized observability gap, FACTORY-73/FACTORY-312
 * comment 27451): before this, `resumeInPlace` never logged anything of its
 * own — its five outcomes were only visible indirectly, through whatever
 * (if anything) `reconcileNow`'s callers did with them (`onResumePreserved`/
 * `onResumeWaiting`, wired in `src/daemon/index.ts`, cover exactly two of
 * the five). A `"stuck"`/`"unresumable"`/`"failed"` outcome with no
 * subscriber wired left NO trace anywhere that a resume was even attempted —
 * the exact blind spot that let this ticket's own strand regression run
 * live before anyone noticed. Every `resumeInPlaceExclusive` outcome now
 * logs under this tag, mirroring `SPAWN_TAG`'s own shape (`grep`-able,
 * `issue`/outcome first, free text last) so `journalctl | grep RESUME_TAG`
 * gives a complete attempt history independent of which callbacks a given
 * loop happens to wire.
 *
 * FACTORY-525: a `"failed"` outcome's own line additionally carries
 * ` — <detail>` at the end (same "free text last" placement `SPAWN_TAG`'s
 * own doc comment argues for, and for the identical reason: `<detail>` can
 * embed a server-supplied `HerdrError` message with no newline exclusion of
 * its own) — the herdr error when the relaunch attempt itself was rejected,
 * or the literal "no exit status captured" when Claude simply didn't stay
 * up with nothing thrown. Before this, `[resume] KEY failed` carried no
 * reason at all — see `Herd.lastResumeFailureDetail`'s own doc comment for
 * the accessor a caller other than this log line reads the same detail
 * through.
 */
export const RESUME_TAG = "[resume]";

/**
 * FACTORY-75 (PR #473 review fix) — `staleIssues()`'s own argv fallback for
 * `--model`/`--effort`, used ONLY when `workspaceModel`/`workspaceEffort`
 * (src/agents/workspace.ts) find no persisted file: a workspace spawned by
 * a build before this ticket never wrote one, so this recovers what the
 * ALREADY-RUNNING process was actually launched with directly from its own
 * argv, rather than treating "no persisted file" as "no model/effort at
 * all" — see `staleIssues()`'s own doc comment on this exact seam for the
 * mass-restart-on-deploy bug this closes. Same `argv.indexOf(flag)` shape
 * Drovr's own internal (unexported) `flagValue` uses.
 */
const argvFlagValue = (argv: readonly string[], flag: string): string | undefined => {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
};

/**
 * BUTCHR-334: which reconcile loop produced a given `spawn()` attempt — see
 * `SPAWN_TAG`'s own doc comment for the cross-instrument rule this exists to
 * close. `spawn()` itself cannot know this (both loops call the same
 * method); the caller does, so it is threaded in as a parameter rather than
 * inferred. Defaults to `"spawn"` — see `Herd.spawn`'s own doc comment.
 */
export type SpawnOrigin = "spawn" | "respawn";

/**
 * FACTORY-1041: mirrors `@brooswit/drovr`'s own `CanonicalModeState`
 * (`terminal-readiness.ts`, drovr PR #100, `5d3d85e3ef8781f700d399ca0de6f09ef438ee11`)
 * — not re-exported by the pinned drovr commit (see RECOVERY.md), which
 * predates that PR entirely, so it cannot be imported yet. Duplicated here
 * rather than inlined as a bare string union so `HerdrHerd`'s own
 * `checkCanonicalMode` seam (below) and `claudeLaunchOptions` share one
 * name; re-verify this against drovr's own type the next time the pin
 * advances, the same discipline `resumableArgvReason`'s own doc comment
 * already applies to its literal flag strings.
 */
type CanonicalModeState = "canonical" | "raw" | "unsupported" | "unknown";

/**
 * FACTORY-1041: the options object shared by `HerdrHerd`'s two direct
 * `startManagedAgent` call sites (`tryClaudeResume`, `resumeInPlaceExclusive`
 * — both bypass `ManagedHerdrLifecycle` for the reasons each method's own
 * doc comment gives). Pulled out into its own named, directly testable
 * function, the same reasoning `resumableArgvReason`/`staleArgvOutcome`'s
 * own doc comments give for doing so, rather than duplicating this object
 * literal at both call sites.
 *
 * `checkCanonicalMode` is drovr's own pre-launch TTY-readiness gate
 * (`AgentStartOptions.checkCanonicalMode`, drovr PR #100 above) — NOT YET a
 * field the pinned drovr commit's `AgentStartOptions` type declares, so it
 * is added to the return type explicitly (an intersection, below) rather
 * than inlined into a plain `AgentStartOptions`-typed literal: TypeScript's
 * excess-property check would reject an unknown key on a literal checked
 * directly against that narrower, pinned-version type. A VARIABLE of this
 * wider intersection type remains assignable to a parameter typed
 * `AgentStartOptions` (structural subtyping, no excess-property check on a
 * non-literal), so today's pinned `startManagedAgent` accepts the call and
 * silently ignores the extra field (it predates the gate and never reads
 * it); once the pin advances past the commit that adds the real field, this
 * lines up by name with no further change required here.
 *
 * `checkCanonicalMode` undefined (the default — see `HerdrHerd`'s own
 * constructor field) omits the key entirely, deferring to drovr's own
 * default real implementation, never a safe-to-proceed override of its own.
 */
export function claudeLaunchOptions(
  now: () => number,
  wait: (ms: number) => Promise<void>,
  checkCanonicalMode?: (shellPid: number) => Promise<CanonicalModeState>,
): AgentStartOptions & { checkCanonicalMode?: (shellPid: number) => Promise<CanonicalModeState> } {
  return {
    readinessTimeoutMs: PANE_READINESS_TIMEOUT_MS,
    retryIntervalMs: PANE_READY_WAIT_MS,
    now,
    wait,
    ...(checkCanonicalMode ? { checkCanonicalMode } : {}),
  };
}

/** Herd backed by a live herdr, over the typed SDK. */
export class HerdrHerd implements Herd {
  ruleRuntime?:()=>RuntimePolicy;
  private readonly lifecycleFence:ReturnType<typeof createLifecycleFence<DrovrClient>>;
  private readonly freezeWatches = new Map<string, ReturnType<typeof watchInstanceFreeze>>();
  /** Extracted out of `startProviders` (unchanged behaviour) so `tryClaudeResume` — which never calls `startProviders` at all — gets the SAME freeze gate/watch. */
  private async ensureFreezeWatch(key: string): Promise<void> {
    await instanceFreezeStore.assertRunnable(`butchr:${key}`);
    if (!this.freezeWatches.has(key)) this.freezeWatches.set(key, watchInstanceFreeze(`butchr:${key}`, () => this.stop(key), { onError: e => this.log?.(String(e)) }));
  }
  async frozen(ids: readonly string[]): Promise<ReadonlySet<string>> {
    const frozen = new Set<string>();
    for(const id of ids) { try { if((await instanceFreezeStore.read(`butchr:${id}`)).frozen) frozen.add(id); }
      catch(e) { frozen.add(id); this.log?.(`Freeze state unreadable for ${id}: ${String(e)}`); } }
    return frozen;
  }
  private readonly lifecycles = new Map<string, ManagedHerdrLifecycle>();
  /** FACTORY-1052 follow-up: last `ruleCensus().complete` value, so its own transition-only diagnostic logs an edge, never every tick. `null` until the first call. */
  private lastRuleCensusComplete:boolean|null=null;
  private readonly operations = new Map<string, Promise<unknown>>();
  private readonly refused = new Map<string, { pane: string; provider: ManagedAgentProvider; refusal: SessionLimitRefusal }>();
  /** FACTORY-525: set by `resumeInPlaceExclusive` at each `"failed"` return point; see `lastResumeFailureDetail`'s own doc comment (`Herd` interface, above). */
  private readonly resumeFailureDetail = new Map<string, string>();
  /** FACTORY-622: the reason the LAST `spawn()` attempt for this issue did not produce a running agent, or absent when the last attempt succeeded (or no-opped on an already-live agent). See `lastSpawnRefusal` for the contract. */
  private readonly spawnRefusal = new Map<string, string>();
  /**
   * FACTORY-1037 — when `resumeInPlaceExclusive` FIRST observed THIS pane
   * (keyed by `issue:pane`, so a genuinely new pane for the same issue never
   * inherits a stale clock) continuously `launchPending`, monotonic time.
   * Cleared the moment a poll finds it no longer pending (ready, gone, or a
   * different pane entirely) — see that method's own use for the full bound.
   */
  private readonly launchPendingSince = new Map<string, { pane: string; since: number }>();

  /** See the `Herd.lastResumeFailureDetail` interface doc for the full contract. Read-once: cleared on read, same shape as `resumeInPlace`'s own outcome. */
  lastResumeFailureDetail(issue: string): string | undefined {
    const detail = this.resumeFailureDetail.get(issue);
    this.resumeFailureDetail.delete(issue);
    return detail;
  }

  /**
   * FACTORY-622: why the LAST `spawn()` attempt for `issue` did not leave an
   * agent running — the blocked/exhausted reason, verbatim from
   * `ManagedHerdrResult`, or `undefined` when the last attempt succeeded, no-
   * opped on an already-live agent, or threw before a result existed.
   *
   * NON-DESTRUCTIVE, deliberately unlike `lastResumeFailureDetail` directly
   * above: its one consumer is the crash-loop detector (`./crash-loop.ts`,
   * wired in src/daemon/index.ts), which reads this on EVERY poll that
   * observes the loop in order to name the reason in its ops alert. A
   * read-once accessor would hand the first such poll the reason and every
   * later one `undefined`, so a deduplicated alert posted on a LATER poll
   * (the dedup window, not the caller, decides which poll actually posts —
   * see `OpsAlertRouter.raise`) would be the one that lost it. Cleared by a
   * successful or no-op spawn instead, which is what makes a stale reason
   * impossible without coupling clearing to who happened to read it.
   *
   * Deliberately NOT on the `Herd` interface: it is pure instrumentation
   * with no caller inside the reconcile path, and every fake `Herd` in the
   * suite would otherwise have to grow a field it never uses.
   */
  lastSpawnRefusal(issue: string): string | undefined {
    return this.spawnRefusal.get(issue);
  }

  /**
   * FACTORY-916 — issues whose MOST RECENT successful `spawn()` attempt
   * used `--resume` on an ordinary fresh spawn (as opposed to
   * `resumeInPlace()`'s own same-pane relaunch) — set in `startProviders`'s
   * success branch, read-once like `lastResumeFailureDetail` above (the
   * same "nothing here is meant to be polled" contract). The reconcile
   * loop's respawn path (`src/daemon/loop.ts`) reads this immediately after
   * `herd.spawn(toSpawn, "respawn")` returns, to choose `respawnResumedComment`
   * over the ordinary `respawnComment` (both src/agents/respawn.ts) — see
   * that call site for why a boolean accessor, not a reason string, is
   * the right shape here: UNLIKE a resume's reason for FAILING (one of a
   * small closed set of English strings safe to surface directly), a
   * reason the PRIOR respawn-staleness decision wanted this issue
   * respawned at all is an unrelated concern already carried by `reason`/
   * `info.reason` in that loop — this accessor only needs to add "and by
   * the way, it came back resumed" on top of that, never replace it.
   */
  private readonly freshSpawnResumed = new Set<string>();
  lastFreshSpawnResumed(issue: string): boolean {
    return this.freshSpawnResumed.delete(issue);
  }

  constructor(
    private readonly herdr: DrovrClient,
    /** Where the daemon serves its MCP endpoint, so spawned agents can connect back. */
    private readonly mcpUrl: string,
    /** Injectable wait, for tests. */
    private readonly wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
    /**
     * BUTCHR-320: emits exactly one `SPAWN_TAG` outcome line per `spawn()`
     * call — see that method's own doc comment. Optional, following this
     * codebase's existing `log?: (line: string) => void` convention (e.g.
     * `AdmissionControllerDeps`, `ReconcileFailureDetectorDeps`); omitted,
     * spawn attempts are simply never logged (every caller/test before this
     * ticket).
     */
    private readonly log?: (line: string) => void,
    private readonly agent: AgentConfig = { provider: "claude" },
    private readonly availability: ProviderAvailabilityRegistry = processProviderAvailability,
    private readonly prepareWorkspace: (options: { provider: ManagedAgentProvider; cwd: string; unattended: true }) => unknown | Promise<unknown> = prepareFactoryWorkspace,
    /** Monotonic readiness clock; paired with the injected wait in tests. */
    private readonly monotonicNow: () => number = () => performance.now(),
    /**
     * BUTCHR-411 — the design decision the ticket calls out by name: how
     * `staleIssues()` sees a rule's MCP server bindings without HerdrHerd
     * itself holding any rule state (it is one flat instance shared by every
     * rule/provider — see src/daemon/index.ts). The caller resolves an
     * issue id to its rule's current `mcpServers` (or `undefined`); this
     * mirrors `roleOfAgent` in src/daemon/index.ts, the same
     * decode-then-look-up-by-ruleId shape that field already uses for a
     * different rule-level property. Optional and defaulting to "no
     * bindings for anyone" is exactly what keeps a rule that never opts into
     * `mcpServers` producing byte-identical expected argv to before this
     * ticket — the deploy-day fleet-wide-respawn hazard the ticket's own
     * survey flagged stays closed.
     */
    private readonly mcpBindingsOf?: (issue: string) => readonly McpServerBinding[] | undefined,
    /**
     * FACTORY-75 — this issue's CURRENTLY resolved `(model, effort)` pair
     * for the given provider, from the `modelPower`/`effort` two-axis
     * mechanism (src/resources/power-scale.ts): a rule's `agentPreferences`
     * entry (already pre-resolved at `loadRules()` time — see `AgentPreference`'s
     * own doc comment, src/rules/rules.ts, for why nothing downstream of
     * that needed to change). `undefined` for anything this daemon cannot
     * resolve (a legacy/bare-issue id, a rule since removed, or
     * one that sets neither `model`/`modelPower` nor `effort`/`effortPower`
     * for this provider) — `staleIssues()` below then skips the
     * comparison entirely, the same fail-safe "nothing to compare, so
     * nothing is stale" shape `mcpBindingsOf`'s own absence already has.
     * Called ONLY from `staleIssues()`, never from `spawn()` — a real
     * launch already gets its resolved agent straight from `spec.agents`
     * (`rule.agentPreferences`), so this seam
     * exists purely for the comparison side, unlike `mcpBindingsOf` above
     * (which augments a real spawn too).
     */
    private readonly resolvedAgentOf?: (issue: string, provider: ManagedAgentProvider) => { model?: string; effort?: AgentEffort } | undefined,
    private readonly rollout?:WorkerRollout,
    private readonly providerReadiness?:(provider:ManagedAgentProvider)=>Promise<ProviderReadiness>,
    /**
     * FACTORY-1041: test-injection seam for drovr's pre-launch TTY-readiness
     * gate — mirrors the `monotonicNow`/`wait` injection above. The pinned
     * `@brooswit/drovr` commit predates the gate entirely (see RECOVERY.md),
     * so neither direct `startManagedAgent` call site reads this today; it
     * exists so a unit test's fake pane never drives a real OS-level
     * canonical-TTY check once the pin advances past drovr PR #100
     * (`5d3d85e3ef8781f700d399ca0de6f09ef438ee11`) — see `claudeLaunchOptions`,
     * above, for how this reaches `startManagedAgent`. `undefined` (the
     * default) defers to drovr's own default real implementation, never a
     * safe-to-proceed override of its own.
     */
    private readonly checkCanonicalMode?: (shellPid: number) => Promise<CanonicalModeState>,
  ) {if(this.rollout)this.herdr=this.rollout.wrap(this.herdr);this.lifecycleFence=createLifecycleFence(this.herdr);this.herdr=this.lifecycleFence.client;}

  private withRuleLease<T>(issue:string,kind:'spawn'|'stop'|'resume'|'notify',lease:number|undefined,action:()=>Promise<T>):Promise<T>{
    const policy=this.ruleRuntime?.();
    if(!policy||kind==='stop'&&lease===undefined)return this.lifecycleFence.run(()=>{},action); // explicit freeze/human stops retain their authority
    const captured=lease??policy.generation();
    return this.lifecycleFence.run(()=>{const current=this.ruleRuntime?.();if(current!==policy||(kind==='spawn'?!policy.canAdmit(issue,captured):kind==='stop'?policy.protectStop(issue,captured):kind==='notify'?!policy.canNotify(issue,captured,captured):policy.protectRespawn(issue,captured)))throw Error('Rule authority changed before worker action');},action);
  }


  /** Automatic cleanup must preserve every workspace of a held transaction,
   * including an agentless source. Never use the explicit-human-stop exemption. */
  private withCleanupLease<T>(issue:string,action:()=>Promise<T>):Promise<T>{
    const policy=this.ruleRuntime?.(),lease=policy?.generation();
    return this.lifecycleFence.extend(()=>{if(this.ruleRuntime&&!policy)throw Error('Cleanup authority unavailable');if(this.refused.has(issue))throw Error('Known quota hold preserves cleanup workspace');if(policy&&(this.ruleRuntime?.()!==policy||policy.protectCleanup?.(issue,lease!)!==false))throw Error('Worker cleanup is protected or ownership/authority is uncertain');},action);
  }

  private async assertCleanupHolds(issue:string):Promise<void>{
    await instanceFreezeStore.assertRunnable(`butchr:${issue}`);
    try{lstatSync(join(workspaceDirFor(issue),'.butchr-stop-cause.json'));throw Error('Intentional-stop marker preserves cleanup workspace');}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
  }

  private lifecycle(issue: string): ManagedHerdrLifecycle {
    let lifecycle = this.lifecycles.get(issue);
    if (!lifecycle) {
      // FACTORY-118: `ensureWorkspaceDir`, not a bare `workspaceDirFor` —
      // claims (creates + stamps) the directory synchronously, right here,
      // the FIRST time any code path references this issue's lifecycle
      // (cached in `this.lifecycles` from then on). That is what closes the
      // two-different-colliding-short-names race for the spawn path
      // specifically: `startProviders` (below) calls `this.lifecycle(spec.key)`
      // well before its own `buildWorkspace` call, so without this, a
      // second colliding key's spawn interleaving in between could claim
      // the bare short name first, leaving THIS key's cached `cwd` pointing
      // at a directory a later `workspaceDirFor` recomputation would no
      // longer agree is free. See `ensureWorkspaceDir`'s own doc comment
      // (src/agents/workspace.ts) for why this is race-free without a lock.
      lifecycle = new ManagedHerdrLifecycle({
        client: this.herdr, cwd: ensureWorkspaceDir(issue),
        availability: this.availability, wait: this.wait,
        ...(this.rollout?.workerKey===issue&&this.rollout.continuationSpec()?{current:{paneId:this.rollout.continuationSpec()!.source.paneId,provider:this.rollout.continuationSpec()!.source.provider as "codex"|"claude"|"agy",cwd:this.rollout.continuationSpec()!.source.cwd}}:{}),
        // Temporary exact-worker recovery limit; every unfenced lifecycle keeps SDK defaults.
        ...(this.rollout?.workerKey === issue ? { transcriptLimits: { maxBytes: 64 * 1024 * 1024, maxChars: 64 * 1024 * 1024 } } : {}),
        startOptions: {
          readinessTimeoutMs: PANE_READINESS_TIMEOUT_MS, retryIntervalMs: PANE_READY_WAIT_MS,
          now: this.monotonicNow, wait: this.wait,
          ...(this.checkCanonicalMode ? { checkCanonicalMode: this.checkCanonicalMode } : {}),
        },
      });
      this.lifecycles.set(issue, lifecycle);
    }
    return lifecycle;
  }

  private async exclusive<T>(issue: string, action: () => Promise<T>): Promise<T> {
    const previous = this.operations.get(issue) ?? Promise.resolve();
    const pending = previous.catch(() => {}).then(action);
    this.operations.set(issue, pending);
    try { return await pending; }
    finally { if (this.operations.get(issue) === pending) this.operations.delete(issue); }
  }

  quotaBlocked(issue: string): boolean { return this.refused.has(issue); }

  /** Whether any agent working `resource` (a Jira key) is quota-blocked — the label/stall layer thinks in tickets, the herd in agents. */
  resourceQuotaBlocked(resource: string): boolean {
    for (const id of this.refused.keys()) if (id === resource || decodeAgentKey(id)?.resourceId === resource) return true;
    return false;
  }

  /**
   * Which providers' panes this herd observes for quota. Codex always: no
   * other watcher recognises its usage limit, and a Codex worker at its limit
   * otherwise sits idle on its fallback model forever. Claude only with an
   * ordered-provider configuration; otherwise the legacy session-limit
   * watcher owns Claude recovery (see watchSessionLimits' skipRecovery).
   */
  private observesQuota(provider: string | null | undefined): provider is "claude" | "codex" {
    if (provider === "codex") return true;
    return provider === "claude" && !!(this.agent.providers || this.agent.roleProviders);
  }

  async recoverQuota(spec: SpawnSpec): Promise<"not-refused" | "recovered" | "waiting"> {
    const ordered = !!(this.agent.providers || this.agent.roleProviders);
    // Without an ordered configuration, only a Codex worker is ours to
    // observe; a Claude-only configuration is left exactly as the legacy
    // watcher has it, without even a Herdr read.
    if (!ordered && this.agent.provider !== "codex" && !spec.agents?.some(p => p.harness === "codex")) return "not-refused";
    return this.exclusive(spec.key, async () => {
      let current: results.AgentInfo | undefined;
      try { current = await this.lifecycle(spec.key).resolveCurrent(); }
      catch { return "not-refused"; }
      if (!ordered && current?.agent !== "codex") return "not-refused";
      if (!current) { this.refused.delete(spec.key); return "not-refused"; }
      const observed = this.observesQuota(current.agent);
      if (current.pane_id !== this.refused.get(spec.key)?.pane || !observed || current.agent_status === "working") {
        this.refused.delete(spec.key);
      }
      if (!observed || (current.agent_status !== "idle" && current.agent_status !== "done")) return "not-refused";
      const refusal = this.observeQuota(spec.key, current, await this.readPane(current.pane_id));
      if (!refusal) return "not-refused";
      // Replacement re-runs selection from the TOP of the priority list:
      // a Codex worker at its limit goes back to Claude when Claude is
      // available; a Claude worker at its limit goes on to Codex.
      if(this.rollout)return 'waiting';
      const result = await this.startProviders(spec, current.pane_id);
      if (result.status === "success") this.log?.(`[provider-fallback] ${spec.key} recovered provider=${result.account.provider} pane=${result.value}`);
      return result.status === "success" ? "recovered" : "waiting";
    });
  }

  /** Desired preference changes use the same acknowledged transaction as quota handoff. */
  async reconcilePreferences(specIn:SpawnSpec,isCurrent:()=>boolean,change?:WorkerChange):Promise<WorkerChangeResult>{
    if(this.rollout&&specIn.key!==this.rollout.workerKey)return {status:'blocked',reason:'Worker is outside the explicit canary permit'};
    const spec=specIn;
    if(this.providerReadiness&&spec.agents?.length===1){const readiness=await this.providerReadiness(spec.agents[0]!.harness);if(!readiness.ready)return {status:'blocked',reason:readiness.reason??'Provider integration readiness unavailable; paid handoff blocked'};}
    let lifecycle:ManagedHerdrLifecycle|undefined,previousPane:string|undefined;
    const guard=()=>{if(!isCurrent())throw Error('Desired worker configuration was superseded or disabled');};
    const physical=()=>{const current=lifecycle?.current;return current?{paneId:current.paneId,provider:current.provider}:undefined;};
    const execute=()=>this.lifecycleFence.run(guard,()=>this.exclusive(spec.key,async():Promise<WorkerChangeResult>=>{
      guard();lifecycle=this.lifecycle(spec.key);const current=await lifecycle.resolveCurrent();guard();
      if(!current)return {status:'blocked',reason:'Current worker identity is unavailable'};
      previousPane=current.pane_id;
      if(current.agent_status!=='idle'&&current.agent_status!=='done')return {status:'blocked',reason:'Current worker is not idle or done',current:physical()};
      const result=await this.startProviders(spec,current.pane_id,'Desired rule launch preferences changed');guard();const applied=physical();
      if(result.status!=='success')return {status:'blocked',reason:result.status==='blocked'?result.reason:'No requested provider is available',current:applied,partial:result.status==='blocked'&&!!result.requiresInspection||!!applied&&applied.paneId!==previousPane};
      if(!result.attempted.length||!applied||applied.paneId===previousPane||applied.paneId!==result.value)return {status:'blocked',reason:'Drovr did not acknowledge a replacement worker',current:applied};
      return {status:'applied',current:applied};
    }));
    try{
      if(this.rollout){if(!change)return {status:'blocked',reason:'Canary requires exact source/deployment/config authority'};return await this.rollout.run(this.herdr,change,isCurrent,async()=>{await instanceFreezeStore.assertRunnable(`butchr:${spec.key}`);let stopMarker=false;try{lstatSync(join(workspaceDirFor(spec.key),'.butchr-stop-cause.json'));stopMarker=true;}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}if(this.refused.has(spec.key)||stopMarker)throw Error('Canary source has a known quota or intentional-stop hold');},execute,physical);}
      return await execute();
    }catch(error){const current=physical();return {status:'blocked',reason:error instanceof Error?error.message:'Worker handoff failed',current,partial:!!previousPane&&!!current&&current.paneId!==previousPane};}
  }

  private observeQuota(issue: string, current: results.AgentInfo, text: string): SessionLimitRefusal | null {
    // Only Drovr's measured classifiers (Claude's session/weekly limit,
    // Codex's usage-limit notice) establish pane quota. No inferred AGY
    // banners or launch-error strings enter availability.
    if (current.agent !== "claude" && current.agent !== "codex") return null;
    if (current.agent_status !== "idle" && current.agent_status !== "done") return null;
    const provider = current.agent as "claude" | "codex";
    const classified = classifyProviderQuotaText(provider, text, new Date());
    if (classified.kind !== "recognised") { this.refused.delete(issue); return null; }
    const refusal = { resetsAt: classified.resetsAt, raw: classified.raw };
    const previous = this.refused.get(issue);
    // Pin the original reset for this refusal incarnation, otherwise a
    // clock-only banner rolls into tomorrow as soon as its reset passes.
    if (previous?.pane === current.pane_id && previous.refusal.raw === refusal.raw) return previous.refusal;
    const account = { provider, accountId: "default" } as const;
    const outcome = this.availability.observePane(account, current.agent_status, text);
    if (outcome.kind !== "recognised") return null;
    const confirmed = { resetsAt: outcome.resetsAt, raw: outcome.raw };
    this.refused.set(issue, { pane: current.pane_id, provider: account.provider, refusal: confirmed });
    if (this.agent.providers || this.agent.roleProviders || provider === "codex") {
      this.log?.(`[provider-fallback] ${issue} provider=${account.provider} quota-blocked resetsAt=${confirmed.resetsAt ?? "unknown"}`);
    }
    return confirmed;
  }

  private async byIssue(): Promise<Map<string, { pane: string; cwd: string; status: string; launchPending: boolean }>> {
    const { agents } = await this.herdr.agent.list();
    const map = new Map<string, { pane: string; cwd: string; status: string; launchPending: boolean }>();
    const ambiguous = new Set<string>();
    for (const a of agents) {
      const cwd = a.cwd ?? null;
      const issue = agentIdOfWorkspacePath(cwd);
      if (!cwd || !issue || !a.pane_id) continue;
      const currentPane = this.lifecycles.get(issue)?.current?.paneId ?? (this.rollout?.workerKey===issue?this.rollout.continuationSpec()?.source.paneId:undefined);
      if (currentPane && a.pane_id !== currentPane) continue;
      // More than one live pane at one owned path is ambiguous. Do not let
      // iteration order silently choose which process Butchr controls.
      if (map.has(issue)) {
        map.delete(issue);
        ambiguous.add(issue);
      } else if (!ambiguous.has(issue)) {
        // FACTORY-491 (director evidence, FACTORY-467 comment 27815): a
        // pane whose claude launch is still pending is listed with
        // `agent: "claude"` and no `agent_session` yet — `launch_pending`
        // (herdr-sdk's own `AgentInfo.launch_pending`) is the wire signal
        // for that, read straight through with no reinterpretation.
        map.set(issue, { pane: a.pane_id, cwd, status: a.agent_status, launchPending: a.launch_pending === true });
      }
    }
    return map;
  }

  async ruleCensus():Promise<{ids:string[];complete:boolean;deadLifecyclePaneIds:readonly string[];deadLifecyclePanes:readonly {id:string;paneId:string}[]}>{
    const {agents}=await this.herdr.agent.list();const counts=new Map<string,number>();let complete=true;
    // FACTORY-1052 follow-up: bounded, transition-only diagnostic for WHY a
    // census came back incomplete — `inventoryComplete` (fed straight from
    // this return value, src/control-panel/rule-runtime.ts's `captureCensus`)
    // is a single GLOBAL flag gating `canObserve` for every provider/rule at
    // once, so a single incomplete census here fences discovery/admission
    // fleet-wide. Before this, there was no way to tell WHICH of the three
    // conditions below fired, or for which worker, without reading raw
    // Herdr state by hand during a live incident. `censusIncompleteReason`
    // records only the FIRST condition/id that flips `complete` false in
    // THIS call (never every offending id — stays bounded) and is logged
    // ONLY on a true→false or false→true edge, mirroring the existing
    // transition-only pattern in `createLoopHealth`'s STALE/recovered log
    // lines — never per-tick, never a full agent/inventory dump, never a
    // token or other secret (just a provider-qualified issue key).
    let censusIncompleteReason:string|undefined;
    for(const agent of agents){const id=agentIdOfWorkspacePath(agent.cwd??null);if(!id){if(agent.name?.startsWith(AGENT_PREFIX)){complete=false;censusIncompleteReason??=`unmapped butchr-prefixed agent pane (no issue id resolved from cwd)`;}continue;}counts.set(id,(counts.get(id)??0)+1);if(!agent.pane_id||agent.launch_pending){complete=false;censusIncompleteReason??=`${id}: ${!agent.pane_id?'no pane_id yet':'launch_pending'}`;}}
    for(const [id,count] of counts)if(count>1){
      const continuation=this.rollout?.workerKey===id?this.rollout.continuationSpec():undefined;
      const pair=agents.filter(a=>agentIdOfWorkspacePath(a.cwd??null)===id);
      const source=continuation&&pair.find(a=>a.pane_id===continuation.source.paneId),target=continuation&&pair.find(a=>a.pane_id===continuation.target.paneId);
      if(!continuation||count!==2||pair.length!==2||!source||!target||source.cwd!==continuation.source.cwd||source.agent!==continuation.source.provider||nativeSessionHash(source.agent_session)!==continuation.source.sessionHash||target.cwd!==continuation.target.cwd||target.agent!=='claude'||target.workspace_id!==continuation.target.workspaceId||target.terminal_id!==continuation.target.terminalId||nativeSessionHash(target.agent_session)!==continuation.target.sessionHash){complete=false;censusIncompleteReason??=`${id}: duplicate pane pair does not match an in-flight continuation`;}
    }
    // FACTORY-1052 follow-up: `deadLifecyclePaneIds` isolates condition (c)
    // ALONE (never (a)'s no-pane_id/launch_pending ids, never (b)'s
    // duplicate-continuation ids — those stay exactly as incomplete as
    // before, just never offered as cleanup candidates) for the across-tick
    // confirmation in `DeadPaneGuard` (src/control-panel/dead-pane-guard.ts).
    // This single successful `agent.list()` call is the one "fresh,
    // successful Herdr snapshot" that observation counts against — a
    // thrown/failed call never reaches this line at all, so a stale or
    // failed snapshot can never masquerade as a confirmation.
    const deadLifecyclePaneIds:string[]=[];
    const deadLifecyclePanes:{id:string;paneId:string}[]=[];
    for(const [id,lifecycle]of this.lifecycles)if(lifecycle.current?.paneId&&!counts.has(id)){counts.set(id,1);complete=false;censusIncompleteReason??=`${id}: locally tracked lifecycle pane not corroborated by Herdr's live list (stale-entry candidate)`;deadLifecyclePaneIds.push(id);deadLifecyclePanes.push({id,paneId:lifecycle.current.paneId});}
    if(complete!==this.lastRuleCensusComplete){if(this.lastRuleCensusComplete!==null)this.log?.(`  [census] inventory ${complete?'recovered: complete':'incomplete'}${complete?'':` — ${censusIncompleteReason??'reason not captured'}`}`);this.lastRuleCensusComplete=complete;}
    return {ids:[...counts.keys()],complete,deadLifecyclePaneIds,deadLifecyclePanes};
  }

  async runningIssues(): Promise<string[]> {
    return [...(await this.byIssue()).keys()];
  }

  async managedAgents(): Promise<ManagedHerdAgent[]> {
    return [...(await this.byIssue())].map(([issue, { pane, cwd, status }]) => ({ issue, pane, cwd, status }));
  }

  /**
   * The pane's own foreground provider, or `undefined` when it can't be
   * determined (herdr hiccup/pane gone, a starting shell, an exited process,
   * a pane blocked on a dialog) — shared by `staleIssues()` and `providerOf()`
   * so both trust exactly the same evidence.
   */
  private async providerOfPane(pane: string): Promise<{ provider: ManagedAgentProvider; proc: results.PaneProcessInfoProcess & { argv: string[] } } | undefined> {
    let info: results.PaneProcessInfo | undefined;
    try {
      info = (await this.herdr.pane.processInfo({ pane_id: pane }) as { process_info?: results.PaneProcessInfo }).process_info;
    } catch {
      return undefined; // herdr hiccup / pane gone — unknown
    }
    // foreground_processes/argv are both optional/nullable on the wire: a
    // shell still starting, a claude that already exited, or a pane
    // blocked on a dialog can all report none of this — every such gap is
    // UNKNOWN (a fresh respawn must never itself be respawned every poll —
    // the 7-leaked-workspaces shape, CHANGELOG 0.5.6).
    const proc = info?.foreground_processes?.find((p) => managedAgentProviderOfProcess(p));
    if (!proc?.argv) return undefined; // no claude in the foreground, or the matched claude reported no argv
    return { provider: managedAgentProviderOfProcess(proc)!, proc: proc as results.PaneProcessInfoProcess & { argv: string[] } };
  }

  async providerOf(issue: string): Promise<ManagedAgentProvider | null> {
    const entry = (await this.byIssue()).get(issue);
    if (!entry) return null;
    const found = await this.providerOfPane(entry.pane);
    return found?.provider ?? null;
  }

  async staleIssues(): Promise<StaleAgent[]> {
    // Reconciliation stops stale workers before spawning replacements.
    if (this.agent.provider === "codex" && this.agent.codexSpawnBlocked) return [];
    if (this.agent.provider === "agy" && this.agent.agySpawnBlocked) return [];
    const out: StaleAgent[] = [];
    for (const [issue, { pane, cwd, launchPending }] of await this.byIssue()) {
      if (this.refused.has(issue)) continue;
      if (!cwd) continue; // no cwd reported — can't build the expected argv — unknown, not stale
      const found = await this.providerOfPane(pane);
      if (!found) continue;
      const { provider, proc } = found;
      // issuetype/summary/parent don't matter here: --model and --effort
      // (the only things issuetype affects) are both deliberately excluded
      // from the comparison.
      if (provider === "agy" && this.agent.agySpawnBlocked) continue;
      const disabledMcpServers = this.agent.disabledMcpServers ?? workspaceIsolation(cwd);
      if (provider === "codex" && disabledMcpServers === undefined) {
        out.push({ issue, reason: "Codex MCP isolation inventory missing", observedArgv: proc.argv });
        continue;
      }
      const decoded = decodeAgentKey(issue);
      // BUTCHR-411: a rule-engine agent's mcpServers must come from the
      // RULE's CURRENT config, not a persisted file, or an admin removing a
      // binding from rules.json would never read as stale — see the
      // constructor's own doc comment on mcpBindingsOf for why this lookup
      // exists instead of caching the original spawn's SpawnSpec.
      const mcpServers = this.mcpBindingsOf?.(issue);
      // FACTORY-43: `spec.permissionMode`/`spec.strictMcpConfig` are two
      // OTHER fields a spawn can carry that this reconstruction used to drop
      // entirely — leaving an agent launched with a non-default permission
      // mode (or strictMcpConfig) permanently stale. Same
      // read-the-workspace-back shape `externalMcpServers` (in `expected`
      // below) uses: whatever buildWorkspace persisted at the real spawn is
      // what "expected" means here, never a value recomputed independently
      // of that spawn.
      const permissionMode = workspacePermissionMode(cwd);
      const strictMcpConfig = workspaceStrictMcpConfig(cwd);
      // FACTORY-108: same read-the-workspace-back shape as permissionMode/
      // strictMcpConfig above, for a Codex lizard agent's own
      // bypassApprovalsAndSandbox-dropping launch signal (SpawnSpec.lizardMode) —
      // without this, a lizard Codex agent's real (bypass-flag-less) argv
      // would forever mismatch a naively-recomputed "expected" argv that
      // still assumes the bypass flag, respawn-looping it forever.
      const lizardMode = workspaceLizardMode(cwd);
      const expected = spawnArgs({ key: issue, issuetype: "task", summary: "", parent: null, ...(decoded ? { resource: decoded.resourceId, externalMcpServers: workspaceExternalMcp(cwd) ?? [] } : {}), ...(mcpServers ? { mcpServers } : {}), ...(permissionMode !== undefined ? { permissionMode } : {}), ...(strictMcpConfig !== undefined ? { strictMcpConfig } : {}), ...(lizardMode !== undefined ? { lizardMode } : {}) }, cwd, { provider, ...(disabledMcpServers ? { disabledMcpServers } : {}) }, this.mcpUrl);
      const check = checkArgv(expected, proc.argv);
      if (!check.ok) {
        // FACTORY-470/472: a herdr-restored pane (this file's own
        // `isHerdrRestoredPane` doc comment has the full reasoning) is
        // resumable via the SAME full-flag `resumeInPlace()` path below,
        // regardless of which/how-many of butchr's flags its `checkArgv`
        // reason lists as missing — an identity match, not an allowlisted
        // field diff, so it is checked BEFORE (and independently of)
        // `staleArgvOutcome`'s allowlist just below.
        //
        // FACTORY-491 (director item 4, FACTORY-467 comment 27818): a pane
        // whose claude launch is still pending (`launchPending`, this
        // method's own loop variable — `byIssue()`'s doc comment has the
        // wire signal) is NOT restorable — its argv may already carry a
        // `--resume` matching the persisted id (e.g. butchr's OWN in-flight
        // launch, not yet re-registered) with none of butchr's flags landed
        // YET, which would otherwise misclassify a normal in-progress spawn
        // as a herdr restore. Checked before the identity match itself.
        //
        // FACTORY-491 (director item 5): gated behind the
        // `BUTCHR_RESTORED_RESUME` canary/kill switch — `restoredResumeEnabledFor`'s
        // own doc comment has the full policy. A rule-engine agent has no
        // stable name to gate on (`undefined` below), so only an "all" policy
        // ever reaches it.
        if (
          provider === "claude" &&
          !launchPending &&
          restoredResumeEnabledFor(this.agent.restoredResume ?? new Set(), undefined) &&
          isHerdrRestoredPane(proc.argv, workspaceSessionId(cwd))
        ) {
          // FACTORY-491 (director item 1): log the observed argv on every
          // restored-pane classification, so a future silent-no-op (a
          // launcher/herdr argv-shape change this parsing doesn't yet cover)
          // is diagnosable from the journal alone rather than inferred.
          this.log?.(`[herdr-restore] ${issue} classified as herdr-restored — observed argv: ${JSON.stringify(proc.argv)}`);
          out.push({
            issue,
            reason: `${RESTORED_PANE_STALE_REASON_PREFIX} after a host reset as a bare \`claude --resume\` (${check.reason.replace(/^argv lacks /, "")}) — relaunching on the same session with butchr's full flag set`,
            observedArgv: proc.argv,
            resumable: true,
          });
          continue;
        }
        // FACTORY-411/FACTORY-424 (classification doc, Finding 2, points 3
        // & 4): the SECOND push site that may ever set `resumable` — see
        // `staleArgvOutcome`'s own doc comment for the exact, deliberate
        // per-reason allowlist and the Claude-only reason rewrite.
        const { reason, resumable } = staleArgvOutcome(check.reason, provider);
        out.push({ issue, reason, observedArgv: proc.argv, resumable });
        continue;
      }
      // FACTORY-75: `--model`/`--effort` are deliberately excluded from
      // `checkArgv`/`checkManagedAgentArgv`'s own comparison just above
      // (this method's own top comment: "issuetype/summary/parent don't
      // matter here" — Drovr never diffs those two flags at all, for ANY
      // spec), so the two-axis (`modelPower`/`effort`) mechanism's own
      // auto-reconcile-on-change requirement needs its OWN comparison here:
      // whatever this workspace was ACTUALLY spawned with
      // (`workspaceModel`/`workspaceEffort`, read back from what
      // `buildWorkspace` persisted at spawn time) against what the
      // definition/rule CURRENTLY resolves to (`resolvedAgentOf`, live —
      // not persisted, so a definition/rule edit OR a table edit shipped in
      // a new daemon build is caught on the very next poll after whichever
      // of those actually took effect). `resolvedAgentOf` returning
      // `undefined` (nothing this daemon can resolve for this issue), or a
      // model/effort of `undefined` (this provider's own preference sets
      // neither), means nothing to compare — never flagged, the same
      // fail-safe shape `mcpBindingsOf`'s own absence already has.
      //
      // REVIEW FIX (PR #473, first review): a workspace spawned by a build
      // BEFORE this ticket never wrote `.butchr-model.json`/`.butchr-effort.json`
      // at all — `workspaceModel`/`workspaceEffort` return `undefined` for
      // every already-running managed session (tier-based, so `liveResolved.model`
      // is always defined) and every already-running rule agent whose
      // `agentPreferences` already set an explicit `model`/`effort` (unrelated
      // to `modelPower`/`effortPower`). Comparing that `undefined` directly
      // against `liveResolved.model` (always defined for those cases) would
      // flag EVERY one of them stale on the very first poll after deploy — a
      // fleet-wide mass restart, exactly the "unexpected behaviour change on
      // deploy" this ticket's own back-compat requirement forbids, and the
      // same bug SHAPE FACTORY-43 fixed (a stale-check expectation that does
      // not match what the previous launch actually persisted).
      //
      // Fixed by falling back to what `proc.argv` shows the process was
      // ACTUALLY launched with, when the persisted file is absent — Claude
      // always emits both `--model` and `--effort` unconditionally
      // (`agentLaunchConfig`'s claude branch: both fields are non-optional,
      // always resolved via a default), so `argvFlagValue` recovers the
      // real value with no `buildWorkspace` change needed for THIS build to
      // read back a PREVIOUS build's launch. Codex has no `--effort` flag at
      // all (its reasoning effort lives in `.codex/config.toml`, never
      // argv — see `codexReasoningEffortFlag`'s own doc comment,
      // src/resources/power-scale.ts) and `--model` only when explicitly
      // set; with NO persisted file and NO argv signal for Codex effort,
      // there is nothing to compare against, so `?? liveResolved.effort`
      // makes that comparison trivially equal (never flagged) rather than
      // guessing a value — the same "unknown, not stale" fail-safe this
      // file's own `staleIssues()` already uses for a pane that reports
      // nothing (see "no cwd reported" / "pane.process_info rejects" tests).
      // Once a respawn actually happens (this comparison flags a REAL
      // change, or any other reason), the NEW build's `buildWorkspace`
      // persists real values and every later poll compares persisted-vs-live
      // exactly as designed, with no more argv fallback needed.
      const liveResolved = this.resolvedAgentOf?.(issue, provider);
      if (liveResolved) {
        const persistedModel = workspaceModel(cwd) ?? argvFlagValue(proc.argv, "--model");
        // Claude's `--effort` value is always one of AgentEffort's own literals (agentLaunchConfig
        // never emits anything else) — safe to widen back to that type here.
        const observedClaudeEffort = provider === "claude" ? argvFlagValue(proc.argv, "--effort") as AgentEffort | undefined : undefined;
        const persistedEffort = workspaceEffort(cwd) ?? (provider === "claude" ? observedClaudeEffort : liveResolved.effort);
        const modelChanged = liveResolved.model !== undefined && liveResolved.model !== persistedModel;
        const effortChanged = liveResolved.effort !== undefined && liveResolved.effort !== persistedEffort;
        if (modelChanged || effortChanged) {
          out.push({
            issue,
            reason: `argv lacks --model/--effort matching the current definition/rule (model: ${persistedModel ?? "(default)"} -> ${liveResolved.model ?? persistedModel ?? "(default)"}, effort: ${persistedEffort ?? "(default)"} -> ${liveResolved.effort ?? persistedEffort ?? "(default)"})`,
            observedArgv: proc.argv,
            // FACTORY-314: this is the ONLY push site that can ever set
            // `resumable` — reached only after `checkArgv` above already
            // passed (`check.ok`, never the "Codex MCP isolation" or
            // `checkArgv` failure pushes) and only for Claude, the only
            // provider this ticket's `--resume` mechanism covers.
            resumable: provider === "claude",
          });
        }
      }
    }
    return out;
  }

  /**
   * BUTCHR-320 — one `SPAWN_TAG` outcome line per attempt, whatever the
   * outcome, from THIS one place (the design note on the ticket: the pane id
   * is known only here, and both the ordinary spawn loop and the respawn
   * loop in `reconcileNow` call this same method, so a single emit here
   * covers both by construction).
   *
   * THREE OUTCOMES, not two — the no-op early return below (an issue that
   * already has a live agent) is neither a success nor a failure: it
   * attempted nothing. Logging it as a success would inflate the attempt
   * count against (B)'s admitted count for no real work done; logging
   * nothing would make (A)'s total legitimately fall short of (B)'s whenever
   * this races (see below) — so it gets its OWN outcome, "noop", under the
   * SAME tag, and the cross-instrument check (falsifier 2) counts all three
   * outcomes as "attempts". Re-derived at this commit: BUTCHR-287's own
   * residency guard (residency-guard.ts) filters an already-resident
   * candidate out of `plan.spawn` BEFORE admission — but it consults a
   * DIFFERENT signal (a live process in the issue's own workspace directory)
   * than this check (`byIssue()`, i.e. `agent.list()`), and `plan.spawn`
   * itself is computed from an `agent.list()` snapshot taken once at the top
   * of `reconcileNow` — so a TOCTOU gap between that snapshot and this
   * method's own fresh `byIssue()` read (e.g. a concurrent respawn of the
   * same issue elsewhere) can still reach this early return. Neither guard
   * makes it unreachable; both are independent lines of defense.
   *
   * Success is logged after Drovr verifies the current worker remains
   * present and checks the measured Claude quota signal. Provider handoff
   * also requires an acknowledged native working summary before commit.
   * Idle/done alone does not prove kickoff was swallowed; it is not resent.
   *
   * FAILURE IS LOGGED WHATEVER THE COMPLAINT/LATCH STATE (hard constraint on
   * the ticket): this method's own `log` call is the ONLY place a failure is
   * recorded to the journal, entirely independent of
   * `reconcile-failure.ts`'s `ReconcileFailureTracker.isSpoken` latch (that
   * latch only ever gates whether a JIRA COMMENT is posted — see that
   * module's own doc comment, confirmed at this commit: `check()` calls
   * `isSpoken` before its own "not yet posting" log line, so a latched
   * episode produces no journal line there at all). This method never
   * consults that latch, so a failure is logged here every single time,
   * complaint-latched or not.
   *
   * BUTCHR-320 review fix (round 1): the no-op check's OWN `byIssue()` read
   * is inside the `try` below, not before it — see that line's own comment.
   * A rejecting `agent.list()` there used to reject `spawn()` having emitted
   * NO line at all, which is exactly the silent-failure defect this whole
   * ticket exists to close, surviving inside the fix for it: `attempts =
   * successes + failures + noops` did not hold whenever this raced, and a
   * `[spawn]`-derived failure count was a floor, not a count, the same shape
   * as finding (3)'s latched-complaint undercount. Measured to actually
   * reach zero lines on a rejecting `agent.list()`, at this method's
   * pre-fix shape, before this fix landed.
   */
  async spawn(spec: SpawnSpec, origin: SpawnOrigin = "spawn",ruleLease?:number): Promise<void> {
    this.rollout?.assertOrdinaryAllowed();
    return this.withRuleLease(spec.key,'spawn',ruleLease,()=>this.exclusive(spec.key, () => this.spawnExclusive(spec, origin)));
  }

  private async spawnExclusive(spec: SpawnSpec, origin: SpawnOrigin): Promise<void> {
    const issue = spec.key;
    try {
      // BUTCHR-320 review fix (round 1): the no-op check itself is inside
      // the try now, not before it. `byIssue()` is `agent.list()` with no
      // error handling of its own, and it is the THIRD OR LATER
      // `agent.list()` call of the poll (after `reconcileNow`'s own snapshot
      // and admission's `residency()` read), so a transient herdr hiccup
      // reaching exactly here — a first-class expected event in this
      // codebase, see `staleIssues()`'s own "herdr hiccup / pane gone —
      // unknown, not stale" and `MAX_IMPLAUSIBLE_POLLS`'s own doc comment —
      // used to reject `spawn()` having emitted NO line at all: a silent
      // failure surviving inside the very fix for silent failures. `return`
      // still exits the no-op path before the `catch` below, so the three
      // outcomes are unchanged; only a REJECTING `byIssue()` now falls
      // through to the same `failed` line every other failure gets.
      if ((await this.byIssue()).has(issue)) {
        this.ruleRuntime?.().spawnObservedExisting(issue);
        this.spawnRefusal.delete(issue);
        this.log?.(`${SPAWN_TAG} ${issue} noop — already has a live agent origin=${origin}`);
        return;
      }
      // FACTORY-916 (epic FACTORY-843, story FACTORY-850) — try resuming
      // this issue's prior Claude session BEFORE the ordinary multi-provider
      // spawn below. See `tryClaudeResume`'s own doc comment for why this
      // cannot live inside `startProviders`'s `prepare()` callback (the
      // ONLY place `AgentConfig.resumeSessionId` is consulted at all,
      // Drovr's own `ManagedAgentLaunch`/`buildAgentStartParams`, has no
      // session-id/resume concept for Claude whatsoever — verified against
      // the pinned 0.16.11 source). Attempted only when this spec's own
      // effective FIRST provider is claude — a rule whose ranked harness
      // preference tries something else first is unaffected, same as
      // `resumeInPlace`'s own Claude-only limitation — AND only when
      // `spec.ticketStatus` is present, i.e. this is a ticket-backed
      // jira-work-shaped spawn at all (`SpawnSpec.ticketStatus`'s own doc
      // comment, src/agents/workspace.ts, names this exact discriminator).
      // Without this second half, a query-level agent —
      // every `spec` throughout this codebase's EXISTING test suite
      // included, none of which ever had a reason to set `ticketStatus` —
      // would pay `tryClaudeResume`'s own `decideRespawnResume` call and,
      // overwhelmingly, its "no persisted session id" log line on EVERY
      // single ordinary spawn: harmless in production, but a noisy new
      // line that broke a long list of pre-existing pinned exact-log-array
      // assertions having nothing to do with this story (caught by CI,
      // fixed here rather than by touching any of those assertions).
      // FACTORY-930 review fix: snapshot this workspace's stop-cause record
      // BEFORE anything below can clear it — both `decideRespawnResume`
      // (called inside `tryClaudeResume`, src/agents/respawn.ts) and the
      // non-claude branch's own `clearStopCause` immediately below clear
      // the marker the moment a decision is MADE for this spawn() call,
      // not once a launch actually SUCCEEDS. If every launch attempted
      // below (a resume attempt, then the ordinary multi-provider
      // fallback) ultimately fails, `priorStopCause` is re-persisted
      // verbatim in the `result.status !== "success"` branch so a
      // deliberate stand_down survives to the NEXT spawn attempt instead
      // of being read as unintended by it — the defect this ticket exists
      // to close. Read exactly once, here: the restore point below never
      // re-reads current disk state, which would race a fresh marker a
      // concurrent stand_down might have written in the meantime.
      const priorStopCause = workspaceStopCause(workspaceDirFor(issue));
      if (this.firstProvider(spec) === "claude" && spec.ticketStatus !== undefined) {
        const paneId = await this.tryClaudeResume(spec);
        if (paneId) {
          this.spawnRefusal.delete(issue);
          this.log?.(`${SPAWN_TAG} ${issue} succeeded — pane ${paneId} origin=${origin} resumed=true`);
          return;
        }
      } else {
        // FACTORY-916 step 6: `tryClaudeResume` above already reads-then-
        // clears this workspace's stop-cause marker as part of ITS OWN
        // decision (`decideRespawnResume`, src/agents/respawn.ts) — but it
        // is never called at all for a spec whose first provider isn't
        // claude. The marker-staleness gap `clearStopCause`'s own doc
        // comment names is NOT Claude-specific (any butchr verb can record
        // it), only the RESUME mechanism is — so clear it here too,
        // unconditionally: this IS a spawn decision being made for this
        // workspace, the one precondition the doc comment requires. If the
        // fallback spawn immediately below fails, `priorStopCause` above
        // restores whatever this call just cleared.
        clearStopCause(workspaceDirFor(issue));
      }
      let result: Awaited<ReturnType<HerdrHerd["startProviders"]>>;
      try {
        result = await this.startProviders(spec);
      } catch (e) {
        // FACTORY-930: a provider rejection `startProviders`/`ManagedHerdrLifecycle.start()`
        // does not absorb into a `{status: "failed"}` (e.g. a non-retryable
        // `agent.start` error, see "a non-busy agent.start rejection is
        // never retried" in test/unit/herd.test.ts) reaches here as a
        // THROW, not a status — restore applies identically; this call
        // never launched anything either. Rethrown unchanged so the outer
        // catch's existing log-and-rethrow behaviour is untouched.
        if (priorStopCause) persistIntentionalStop(workspaceDirFor(issue), priorStopCause.reason, priorStopCause.at);
        throw e;
      }
      if (result.status !== "success") {
        // FACTORY-930: nothing below this point launched successfully —
        // neither a resume attempt (if one was even made; see
        // `priorStopCause`'s own comment above for why it is undefined
        // whenever a resume WAS attempted) nor this fresh fallback. Put
        // back exactly what was read before either could clear it, so a
        // stood-down workspace's marker outlives a failed spawn instead of
        // letting the next attempt misread it as unintended.
        if (priorStopCause) persistIntentionalStop(workspaceDirFor(issue), priorStopCause.reason, priorStopCause.at);
        this.spawnRefusal.set(issue, result.status === "blocked" ? result.reason : "providers exhausted");
        this.log?.(`${SPAWN_TAG} ${issue} waiting - ${result.status === "blocked" ? "handoff blocked" : "providers exhausted"} origin=${origin}`);
        if (result.status === "blocked") await this.clearVanishedWorker(issue, result.current?.paneId);
        return;
      }
      this.spawnRefusal.delete(issue);
      // FACTORY-75 visibility requirement: the resolved (model, effort)
      // pair this spawn intended (`spec.agents`, whatever
      // `specForSessionDefinition`/`rule.agentPreferences` resolved via the
      // two-axis mechanism, src/resources/power-scale.ts) rides on the SAME
      // journal line every other spawn outcome already gets — never a
      // separate log call that could land out of order with this one.
      const agentsNote = spec.agents?.length ? ` agents=${JSON.stringify(spec.agents)}` : "";
      this.log?.(`${SPAWN_TAG} ${issue} succeeded — pane ${result.value} origin=${origin}${agentsNote}`);
    } catch (e) {
      this.log?.(`${SPAWN_TAG} ${issue} failed origin=${origin} — ${(e as Error)?.message ?? e}`);
      throw e;
    }
  }

  /**
   * FACTORY-622 — the permanent-stall half of this ticket. When something
   * OUTSIDE butchr closes a managed workspace (a direct herdr
   * `workspace.close`, not butchr's own `stop()`), nothing tells
   * `ManagedHerdrLifecycle` about it. That class keeps its own private
   * "current worker" identity (`active`, pinned `@brooswit/drovr` source),
   * and butchr caches one instance per issue for the daemon's whole lifetime
   * (`this.lifecycles`). Its `start()` precondition — `!existing &&
   * this.active` -> `HandoffBlocked: "Current worker disappeared; refusing
   * implicit replacement"` — then refuses EVERY later ordinary spawn for that
   * issue, forever, because the only things that clear `active` are
   * `lifecycle.stop()` and losing the process. Confirmed live on 2026-10-02:
   * the director and genius managed sessions wedged at ~11:45 PDT and only a
   * `butchr.service` restart at 11:56 cleared it.
   *
   * FACTORY-426 closed the SAME wedge reached via `resumeInPlace` (see the
   * long comment in `resumeInPlaceExclusive`), and it closed it by routing
   * that path's empty-pane outcomes to `"failed"`, which `reconcileNow`
   * already follows with `herd.stop()` before its next `herd.spawn()`. That
   * fix cannot help here: this wedge is reached with no resume involved at
   * all — `reconcileNow` sees an issue that is desired and not running, calls
   * `herd.spawn()`, and `startProviders` returns `blocked` with nothing in
   * the reconcile path that treats a blocked spawn as a reason to stop
   * anything. So the clear has to happen here, at the blocked spawn itself.
   *
   * CAUSE-AGNOSTIC, BY DESIGN (the director's scope addition on this ticket,
   * 2026-10-03: "clear the cached worker identity whenever the pane/workspace
   * is gone, whatever the cause"). This is keyed on EVIDENCE ABOUT THE PANE,
   * never on the blocked reason string and never on how the pane came to be
   * empty: the SDK owns the wording of several distinct blocked reasons, and
   * the only question that decides whether the held identity is stale is
   * whether anything is actually there. So the same check covers an external
   * `workspace.close` (the original report), a `resumeInPlace` `"stuck"`
   * whose `/exit` emptied the pane afterwards (measured on v0.19.0:
   * admin-brooswit-nexus, 26 consecutive refusals after a 05:41:44 `"stuck"`,
   * cleared by hand with a freeze/unfreeze), and any later cause nobody has
   * seen yet.
   *
   * ONLY ON POSITIVE PROOF — the ticket's own second requirement, and the
   * reason this reads herdr twice instead of trusting one answer:
   *
   *   1. `pane.list()` is herdr ENUMERATING its panes, so the held pane being
   *      absent from a SUCCESSFUL enumeration is real evidence it is gone.
   *      That is the closed-workspace case.
   *   2. A pane herdr still lists can nevertheless be EMPTY — the bare shell
   *      a `/exit` leaves behind. `paneOccupancy` below answers that in three
   *      values rather than two, because the existing `providerOfPane` helper
   *      deliberately collapses "herdr hiccup" and "genuinely nothing there"
   *      into one `undefined` (see its own comment) and so cannot be used as
   *      proof of anything. Only its `"empty"` verdict clears.
   *
   * Every other outcome LEAVES THE STATE EXACTLY AS IT WAS and logs: a
   * `pane.list()` rejection, a `processInfo` rejection, and a `processInfo`
   * that simply reported no foreground data at all (a shell still starting
   * reports none, so absence of data is not absence of a process). Clearing
   * on any of those would discard a LIVE worker's identity and let the next
   * poll launch a second agent beside it — the same unknown-is-not-vacant
   * discipline `residency()`/`staleIssues()`/`paneVerdict()` already apply.
   *
   * THE EMPTY-BUT-LISTED CASE ALSO CLOSES THE PANE, the gone case does not:
   * an orphaned bare shell at this issue's own workspace is what the next
   * spawn would otherwise have to launch beside, and it is exactly what
   * `resumeInPlace`'s own `"failed"` route already closes (via
   * `closePaneDefensively`, reused here unchanged) before `reconcileNow`
   * stops and respawns. A close FAILURE is logged and swallowed there and
   * here for the same reason: the state repair below matters more than the
   * tidy-up, and it must not be lost to it.
   *
   * `this.lifecycle(issue).stop()` directly, NOT `this.stop(issue)`: we are
   * already inside `this.exclusive(issue, ...)` (via `spawn()`), and
   * `this.stop()` re-enters that same per-issue queue, which would chain this
   * call behind itself and deadlock. The lifecycle's own queue is keyed on
   * the client+cwd and is free by now (`start()` has returned), and with
   * nothing live at the pane its `stop()` closes nothing of its own —
   * `resolveCurrent()` finds no match — so it only clears `active` and the
   * native-session map, which is exactly and only what this needs.
   *
   * The next spawn is left to the next reconcile poll rather than retried
   * inline: `reconcileNow` will see this issue desired and not running within
   * one poll interval and call `spawn()` again, which now starts clean. That
   * keeps this method a state repair with no launch behaviour of its own,
   * and it is why the tests assert on a SECOND `spawn()` call succeeding
   * rather than on this one.
   */
  private async clearVanishedWorker(issue:string,pane:string|undefined):Promise<void>{
    try{await this.withCleanupLease(issue,()=>this.clearVanishedWorkerOwned(issue,pane));}catch(e){this.log?.(`WARNING: [cleanup] ${issue} preserved held/uncertain worker: ${String(e)}`);}
  }
  private async clearVanishedWorkerOwned(issue: string, pane: string | undefined): Promise<void> {
    if (!pane) return; // nothing was being held — a blocked result with no `current` is not this ticket's wedge
    let panes: readonly results.PaneInfo[];
    try {
      ({ panes } = await this.herdr.pane.list());
    } catch (e) {
      this.log?.(`WARNING: ${SPAWN_TAG} ${issue} held worker pane ${pane} after a blocked spawn, but pane.list() failed so herdr confirmed nothing — worker state left untouched: ${(e as Error)?.message ?? e}`);
      return;
    }
    let cause: string;
    if (!panes.some((p) => p.pane_id === pane)) {
      cause = `herdr no longer lists pane ${pane} (its workspace was closed outside butchr)`;
    } else {
      const occupancy = await this.paneOccupancy(pane);
      if (occupancy !== "empty") {
        this.log?.(`${SPAWN_TAG} ${issue} held worker pane ${pane} after a blocked spawn, but that pane is ${occupancy === "occupied" ? "still running a provider" : "of unknown occupancy"} — worker state left untouched`);
        return;
      }
      cause = `pane ${pane} is still listed but empty (its provider exited without butchr closing it)`;
      await this.closePaneDefensively(pane,issue);
    }
    try {
      await this.assertCleanupHolds(issue);await this.lifecycle(issue).stop();
    } catch (e) {
      this.log?.(`WARNING: ${SPAWN_TAG} ${issue} could not clear the worker state for vanished pane ${pane}; the next spawn may still be refused: ${(e as Error)?.message ?? e}`);
      return;
    }
    this.log?.(`${SPAWN_TAG} ${issue} cleared stale worker state — ${cause}, so the next spawn starts clean instead of being refused as an implicit replacement`);
  }

  /**
   * FACTORY-622: does `pane` currently have a managed-agent provider in its
   * foreground? THREE values, not two — `"unknown"` is a first-class answer
   * and the whole reason this exists alongside `providerOfPane`, which
   * returns the same `undefined` for a herdr rejection as for a genuinely
   * empty pane (deliberately, for its own callers — see its comment). Only
   * `clearVanishedWorker` needs the distinction, because it is the only
   * caller that DESTROYS state on the answer, and the ticket's own rule is
   * that a herdr error or timeout is never proof a pane is gone.
   *
   * `"empty"` requires a SUCCESSFUL `processInfo` that actually reported a
   * `foreground_processes` array with no provider in it. A missing or null
   * array is `"unknown"`, not empty: a shell that is still starting reports
   * none of this, and so does a pane blocked on a dialog.
   */
  private async paneOccupancy(pane: string): Promise<"occupied" | "empty" | "unknown"> {
    let info: results.PaneProcessInfo | undefined;
    try {
      info = (await this.herdr.pane.processInfo({ pane_id: pane }) as { process_info?: results.PaneProcessInfo }).process_info;
    } catch {
      return "unknown"; // herdr hiccup — says nothing about the pane
    }
    const foreground = info?.foreground_processes;
    if (!Array.isArray(foreground)) return "unknown"; // herdr reported no foreground data at all — absence of data is not absence of a process
    return foreground.some((p) => managedAgentProviderOfProcess(p)) ? "occupied" : "empty";
  }

  /**
   * FACTORY-95 review fix (round 1): `resolveDisplayLabels`'s tie-break is
   * the lexicographically SMALLEST key of a colliding group — a pure
   * function of the full key set, deliberately independent of spawn order
   * (see that function's own doc comment). That independence has a sharp
   * consequence at THIS call site: when the key about to spawn sorts
   * BEFORE an already-running colliding key, the incoming key is handed the
   * bare label while the running workspace still visibly carries that same
   * bare label from ITS OWN earlier spawn/relabel — two live workspaces
   * sharing one label until the next `relabelOwnedWorkspaces()` pass, which
   * only runs at daemon startup. FACTORY-90 is explicit that a collision
   * must be disambiguated, not left to share a label, so this cannot wait
   * for a restart.
   *
   * The fix: after resolving `key`'s own label against the full running
   * set, ALSO reasserts every OTHER running member of `key`'s own
   * collision group's own correct label — right now, via the SAME
   * `relabelRunningAgent` path `relabelOwnedWorkspaces` uses below.
   * Unconditional, not "only the ones that changed": both herdr calls are
   * plain, cheap overwrites, and reasserting a sibling whose label happens
   * to be unchanged costs nothing while never depending on trusting that
   * herdr's own stored value already agrees (it might not, e.g. after an
   * interrupted earlier attempt). This keeps the invariant "no two live
   * workspaces share a label" true at every instant, not just after a
   * restart, and keeps the spawn path and relabel-in-place path using the
   * literal same tie-break over the literal same kind of set — the "same
   * agent -> same label both ways" property `resolveDisplayLabels` promises
   * is what makes recomputing safe to do here.
   */
  private async labelFor(key: string): Promise<string> {
    const owned = await this.ownedWorkspaceIds();
    const running = [...owned.keys()];
    const keys = running.includes(key) ? running : [...running, key];
    const labels = resolveDisplayLabels(keys, this.log);
    const myBase = baseDisplayLabel(key);
    for (const other of running) {
      if (other === key || baseDisplayLabel(other) !== myBase) continue;
      const newLabel = labels.get(other);
      const workspaceId = owned.get(other);
      if (newLabel && workspaceId) await this.relabelRunningAgent(other, workspaceId, newLabel);
    }
    return labels.get(key) ?? key;
  }

  /** The provider `startProviders`' own `priority` list would try FIRST for `spec` — the exact precedence `providerOrder`/`spec.agents` already establish there, read-only here. */
  private firstProvider(spec: SpawnSpec): AgentProvider {
    const priority = spec.agents?.length ? [...new Set(spec.agents.map((p) => p.harness))] : providerOrder(this.agent, spec.issuetype);
    return priority[0] ?? this.agent.provider;
  }

  /**
   * FACTORY-916 (epic FACTORY-843, story FACTORY-850) — the spawn-path
   * resume attempt: `--resume <id>` onto a BRAND-NEW pane, for an issue
   * `decideRespawnResume` (src/agents/respawn.ts) cleared to resume.
   * Returns the new pane id on success, `undefined` on every other
   * outcome (the caller then falls through to the ordinary multi-provider
   * `startProviders` — ALWAYS a safe fallback: nothing here mutates
   * anything `startProviders` depends on until the real launch succeeds).
   *
   * WHY THIS CANNOT LIVE INSIDE `startProviders`'s OWN `prepare()`
   * CALLBACK, verified against the pinned `@brooswit/drovr` 0.16.11
   * source rather than assumed: `prepare()` returns `{launch:
   * ManagedAgentLaunch, env?, home?}`, and `ManagedHerdrLifecycle.start()`
   * feeds that `launch` straight into Drovr's OWN `buildAgentStartParams()`
   * (never butchr's `agentStartParams`, src/agents/argv.ts, which is the
   * ONLY function that reads `AgentConfig.resumeSessionId` at all). Drovr's
   * `ClaudeAgentLaunch` type has no session/resume field whatsoever, and
   * its `buildAgentStartParams` builds Claude's `args` from exactly
   * `[prompt, --model, --effort, --permission-mode, ...channels]` — no
   * unknown field on the launch object survives that translation. Setting
   * `AgentConfig.resumeSessionId` and returning it from `prepare()` (an
   * earlier version of this change did exactly that) compiles, but is a
   * complete no-op: the flag never reaches real argv. The ONLY existing
   * mechanism in this codebase that puts `--resume` on real argv is
   * `agentStartParams()` + raw `startManagedAgent()` — exactly what
   * `resumeInPlaceExclusive` (below in this file) already uses, bypassing
   * `ManagedHerdrLifecycle` entirely for the SAME reason. This method
   * reuses that SAME pair, for a NEW pane instead of `resumeInPlace`'s
   * reused one (a genuine crash/respawn has no live pane left to reuse).
   *
   * SAFE TO BYPASS `ManagedHerdrLifecycle` HERE, independently verified
   * against the pinned source rather than assumed: `resolveCurrent()`
   * (the class's own identity resolver) falls back to scanning
   * `agent.list()` for any agent at `this.options.cwd` whenever its
   * cached `active` identity is unset, and ADOPTS whatever single agent it
   * finds there as the new `active` — the same self-healing path that
   * already covers a fresh daemon start discovering agents it never
   * itself spawned. So a LATER `stop()`/`resolveCurrent()`/`resumeInPlace()`
   * call against this issue's cached `this.lifecycles` instance correctly
   * rediscovers the pane this method creates, with no bookkeeping of its
   * own required. (This also means the ordinary respawn loop's prior
   * `herd.stop(issue)` — always called before `herd.spawn(toSpawn,
   * "respawn")`, see `reconcileNow`, src/daemon/loop.ts — has already
   * cleared any stale `active` identity before this method ever runs.)
   */
  private async tryClaudeResume(spec: SpawnSpec): Promise<string | undefined> {
    await this.ensureFreezeWatch(spec.key);
    const selected: AgentConfig = { ...this.agent, provider: "claude" };
    const preference = spec.agents?.find((p) => p.harness === "claude");
    if (preference?.model) selected.model = preference.model;
    if (preference?.effort) selected.effort = preference.effort;
    const dir = buildWorkspace(spec, this.mcpUrl, "claude", selected.disabledMcpServers);
    // FACTORY-916 review fix: `prepareWorkspace`/`home` MUST resolve before
    // `decideRespawnResume` runs, not after — `claudeTranscriptExists`
    // (src/agents/workspace.ts) resolves
    // Claude's per-cwd project folder under `home` (defaulting to
    // `homedir()` when absent), the SAME override `startProviders`'s own
    // `prepare()` already threads through for its own post-launch
    // discovery. Computing the decision against the wrong (default) home
    // first — an earlier version of this method did exactly that — finds
    // no transcript under the WRONG home and silently falls back to
    // "transcript missing" even when a real one exists, caught by this
    // method's own regression test before this fix landed.
    const label = await this.labelFor(spec.key);
    const prepared = await this.prepareWorkspace({ provider: "claude", cwd: dir, unattended: true });
    const home = prepared && typeof prepared === "object" && "HOME" in prepared && typeof prepared.HOME === "string" ? prepared.HOME : undefined;
    const decision = decideRespawnResume({
      dir,
      ...(spec.resumeOnRespawn !== undefined ? { resumeOnRespawn: spec.resumeOnRespawn } : {}),
      ...(spec.ticketStatus !== undefined ? { ticketStatus: spec.ticketStatus } : {}),
      ...(spec.ticketLabels !== undefined ? { ticketLabels: spec.ticketLabels } : {}),
      ...(home !== undefined ? { home } : {}),
    });
    if (!decision.resumeSessionId) {
      // Every non-resume outcome logs its one greppable reason — DoD item
      // 3. `buildWorkspace` just above already wrote this workspace's
      // ordinary files (CLAUDE.md/brief.md/mcp.json/...) regardless of
      // this decision — the SAME call `startProviders`'s own `prepare()`
      // makes for every spawn attempt, resumed or not — so falling through
      // to the ordinary flow below costs nothing extra here.
      this.log?.(`${RESUME_TAG} ${spec.key} respawn-fresh — ${decision.reason}`);
      return undefined;
    }
    selected.resumeSessionId = decision.resumeSessionId;
    // UNLIKE `resumeInPlaceExclusive` (which does NOT call `buildWorkspace`
    // before its relaunch, only after confirming success — a reused pane's
    // files are already on disk from an earlier launch), `buildWorkspace`
    // above already wrote mcp.json and installed the veto hook as part of
    // its own ordinary full write — this IS a brand-new workspace, so
    // there is nothing stale to refresh a second time before launching.
    let paneId: string | undefined;
    try {
      const created = await this.herdr.workspace.create({ label, cwd: dir, ...(home ? { env: { HOME: home } } : {}) });
      const root = created.root_pane;
      paneId = typeof root === "string" ? root : root?.pane_id;
    } catch (e) {
      this.log?.(`${RESUME_TAG} ${spec.key} respawn-resume-failed — workspace create: ${(e as Error)?.message ?? e}`);
      return undefined;
    }
    if (!paneId) {
      this.log?.(`${RESUME_TAG} ${spec.key} respawn-resume-failed — workspace create returned no pane`);
      return undefined;
    }
    const params = agentStartParams(spec, dir, paneId, nameFor(spec.key), selected, this.mcpUrl);
    try {
      await startManagedAgent(this.herdr, params, claudeLaunchOptions(this.monotonicNow, this.wait, this.checkCanonicalMode));
    } catch (e) {
      await this.closePaneDefensively(paneId,spec.key);
      this.log?.(`${RESUME_TAG} ${spec.key} respawn-resume-failed — ${(e as Error)?.message ?? e}`);
      return undefined;
    }
    // Same post-launch liveness check `resumeInPlaceExclusive` uses before
    // trusting a herdr-accepted launch — herdr accepting a start only means
    // the process BEGAN; Claude can still exit immediately (an unavailable
    // model, a bad flag).
    await this.wait(RESUME_LAUNCH_VERIFY_MS);
    const launched = await this.providerOfPane(paneId);
    if (!launched || launched.provider !== "claude") {
      await this.closePaneDefensively(paneId,spec.key);
      this.log?.(`${RESUME_TAG} ${spec.key} respawn-resume-failed — no exit status captured`);
      return undefined;
    }
    this.refused.delete(spec.key);
    await this.reportFullAgentKey(spec.key);
    // The SAME id, on a BRAND-NEW pane — herdr's own pane-to-session
    // bookkeeping (see `startProviders`'s own `reportAgentSession` call,
    // FACTORY-720's doc comment) needs this new pairing exactly as much as
    // a freshly-discovered id would. `.butchr-session-id.json` itself is
    // deliberately left untouched: `decideRespawnResume` already read the
    // SAME id this launch just used, and a `--resume` relaunch keeps it
    // by definition — nothing to invalidate or rediscover (`resumeInPlaceExclusive`'s
    // own identical reasoning).
    await reportAgentSession({ herdr: this.herdr, log: this.log }, paneId, "claude", decision.resumeSessionId);
    this.freshSpawnResumed.add(spec.key);
    return paneId;
  }

  private async startProviders(spec: SpawnSpec, refusedPane?: string,reason?:string) {
    await this.ensureFreezeWatch(spec.key);
    const label = await this.labelFor(spec.key);
    // FACTORY-314 (PR #513 review fix): captured by `prepare()` below, purely
    // so a SUCCESSFUL Claude launch can discover its REAL session id
    // afterward (see the `result.status === "success"` block) — `prepare()`
    // is the only place that resolves `home`, and it isn't part of
    // `ManagedHerdrResult`, so there is nothing to read it back from otherwise.
    let preparedHome: string | undefined;
    // FACTORY-314 (epic review on PR #513, "trap 2"): the wall-clock instant
    // BEFORE the launch attempt begins — the lower bound `discoverClaudeSessionId`
    // filters candidate transcripts against, so a workspace directory that
    // already holds an OLDER transcript (a prior respawn of this SAME
    // issue) can never be silently mistaken for this launch's own. `Date.now()`,
    // not `this.monotonicNow()`: transcript timestamps are wall-clock, and
    // `monotonicNow` is deliberately unrelated to it (see that field's own
    // doc comment) — the two are never comparable.
    //
    // FACTORY-631/FACTORY-623/FACTORY-568 — considered and REJECTED:
    // `performance.timeOrigin + performance.now()` in place of `Date.now()`,
    // to give `launchStartedAt` the same sub-millisecond precision a
    // transcript's own `birthtimeMs` carries. Measured on this worker's own
    // checkout (Bun): `performance.timeOrigin + performance.now()` drifts
    // AHEAD of both `Date.now()` and the filesystem's own `birthtimeMs` —
    // the gap GROWS over the process lifetime (observed ~0.6ms at process
    // start, ~0.9ms after a handful of calls a few ms apart; the two clocks
    // are not the same clock). Using it here would make a newly-written,
    // genuinely-this-launch's-own transcript compare as `created < after`
    // — i.e. REJECTED — on EVERY call, strictly worse than the bug this
    // ticket fixes. `Date.now()` stays the source; `discoverClaudeSessionId`
    // itself (see its own doc comment, "MILLISECOND-GRANULARITY HAZARD")
    // carries the fix for the truncation this leaves behind.
    const launchStartedAt = Date.now();
    const ownedContinuation=this.rollout?.continuationRequest();
    const result = await this.lifecycle(spec.key).start({
      priority: (spec.agents?.length ? [...new Set(spec.agents.map((p) => p.harness))] : providerOrder(this.agent, spec.issuetype)).map(provider => ({ provider, accountId: "default" })),
      label,
      ...(refusedPane ? { replacePaneId: refusedPane } : {}),
      ...(reason ? {reason} : {}),
      ...(ownedContinuation?{continuation:ownedContinuation}:{}),
      // Ordinary replacements intentionally start fresh; explicit historical canary permits retain their own contract.
      ...(!this.rollout&&refusedPane?{historyMode:"fresh" as const}:{}),
      // BUTCHR-408 review fix: `spec`-aware, not the bare `kickoffFor`
      // reference — see `kickoffFor`'s own doc comment (src/agents/argv.ts)
      // for why a spec with `cwd` needs its OWN kickoff (told where to find
      // its generated CLAUDE.md/brief.md by ABSOLUTE path, then to `cd` into
      // its real working directory — the launched process itself still
      // starts at the ordinary bookkeeping directory, `workspaceDirFor`
      // below, independent of `provider`). Every other spec (no `cwd`) is
      // unaffected.
      kickoff: (provider) => this.rollout?WORKER_CANARY_KICKOFF:kickoffFor(provider, workspaceDirFor(spec.key), spec),
      prepare: async provider => {
        if(this.providerReadiness){const readiness=await this.providerReadiness(provider);if(!readiness.ready)throw new Error(readiness.reason??'Provider integration readiness unavailable; paid launch blocked');}
        const selected: AgentConfig = { ...this.agent, provider };
        if (provider !== this.agent.provider) delete selected.model;
        // A rule's own preference for this harness (its first entry naming it) overrides the global model.
        const preference = spec.agents?.find((p) => p.harness === provider);
        if (preference?.model) selected.model = preference.model;
        if (preference?.effort) selected.effort = preference.effort;
        if (provider === "codex" && selected.codexSpawnBlocked) throw new Error(selected.codexSpawnBlocked);
        if (provider === "agy" && selected.agySpawnBlocked) throw new Error(selected.agySpawnBlocked);
        const dir = buildWorkspace(spec, this.mcpUrl, provider, selected.disabledMcpServers);
        const launch = agentLaunchConfig(spec, dir, "pending", nameFor(spec.key), selected, this.mcpUrl);
        const prepared = await this.prepareWorkspace({ provider, cwd: dir, unattended: true });
        const home = prepared && typeof prepared === "object" && "HOME" in prepared && typeof prepared.HOME === "string"
          ? prepared.HOME : undefined;
        preparedHome = home;
        if(reason&&refusedPane){
          const source=await this.lifecycle(spec.key).resolveCurrent();
          if(!source||source.pane_id!==refusedPane)throw Error('Source worker identity changed during handoff preparation');
        }
        return { launch, ...(home ? { env: { HOME: home }, home } : {}) };
      },
    });
    if (result.status === "success") {
      if(result.attempted.length===0)this.ruleRuntime?.().spawnObservedExisting(spec.key);
      this.refused.delete(spec.key);
      if(!ownedContinuation)await this.reportFullAgentKey(spec.key);
      // FACTORY-314 (PR #513 review fix): a fresh Claude launch runs under
      // Claude's OWN auto-generated session id — nothing butchr passes
      // reaches the real launch argv (`ManagedHerdrLifecycle.start()` builds
      // its own `agent.start` params via Drovr's `buildAgentStartParams`,
      // which has no `--session-id` concept at all; see `agentStartParams`'s
      // own doc comment in src/agents/argv.ts for the ONE place that DOES,
      // never reached by this path). So the real id is discovered AFTER the
      // fact, from Claude's own transcript directory for this workspace
      // (`discoverClaudeSessionId`, src/agents/workspace.ts) — the newest
      // transcript for this cwd, right after a launch this method itself
      // just confirmed succeeded, is unambiguous. Persisted so a later
      // model/effort-only change can `--resume` it for real, instead of a
      // pre-minted id Claude never actually used.
      //
      // RETRIED, not a single check: MEASURED live against a real herdr
      // (throwaway workspace, real `HerdrHerd.spawn()`) that a single
      // discovery attempt immediately after `ManagedHerdrLifecycle.start()`
      // returns can race Claude's own transcript-file creation and find
      // nothing — `KICKOFF_VERIFY_MS` (drovr, ~12s) confirms the AGENT is
      // idle/alive, not that its transcript file has been written yet
      // (slower under MCP-connection retries, model cold-start, etc.). A
      // bounded poll closes this gap cheaply: the common case still returns
      // on the FIRST check (the file is usually already there).
      if(ownedContinuation){
        const {agent}=await this.herdr.agent.get(ownedContinuation.target.paneId);
        if(agent.pane_id!==ownedContinuation.target.paneId||agent.agent_session?.kind!=='id'||agent.agent_session.agent!=='claude'||nativeSessionHash(agent.agent_session)!==ownedContinuation.targetSessionHash)throw Error('Committed continuation native target changed');
        persistDiscoveredSessionId(workspaceDirFor(spec.key),agent.agent_session.value);
      } else if (result.account.provider === "claude") {
        const dir = workspaceDirFor(spec.key);
        // FACTORY-418 (fixed here, inside FACTORY-411's PR — see that
        // ticket for why it's routed through this story instead of its
        // own): invalidate BEFORE the discovery poll starts, not only in
        // the poll's failure branch below. An earlier launch of this SAME
        // workspace may have persisted a session id of its own; if a
        // daemon death or a non-ENOENT `discoverClaudeSessionId` error hits
        // mid-poll, control never reaches the `else` branch that used to be
        // the only place this ran, so that stale id (and its still-present
        // transcript, since `claudeTranscriptExists` is a bare existsSync)
        // would survive on disk. A LATER model/effort (or now
        // permissionMode/strictMcpConfig/mcpServers-channel) change would
        // then find it, find its transcript still sitting in the same
        // per-cwd project folder, and `--resume` it: a silent, confidently
        // wrong resume into a different, already-finished conversation,
        // reported as "PRESERVED". Clearing it as soon as a fresh launch is
        // confirmed successful — before the poll can be interrupted — means
        // the ONLY way a stale id survives this launch is if discovery
        // itself then succeeds and re-persists a fresh one.
        invalidatePersistedSessionId(dir);
        let discovered: string | undefined;
        for (let attempt = 0; attempt < SESSION_DISCOVERY_ATTEMPTS; attempt++) {
          discovered = discoverClaudeSessionId(dir, preparedHome, launchStartedAt);
          if (discovered || attempt === SESSION_DISCOVERY_ATTEMPTS - 1) break;
          await this.wait(SESSION_DISCOVERY_POLL_MS);
        }
        if (discovered) {
          persistDiscoveredSessionId(dir, discovered);
          // PR #678 review (BLOCKING): the startup sweep (`reportPersistedAgentSessions`,
          // ./report-agent-sessions.ts) reports a persisted id to herdr only
          // ONCE, at daemon start. Without this, a later respawn in this
          // SAME pane (model/effort change, crash-loop restart, an ordinary
          // relaunch) persists this NEW id on disk but leaves herdr still
          // holding whatever the last sweep saw — so the NEXT herdr restart
          // would confidently `--resume` a finished conversation instead of
          // this one. Reporting here, at the exact moment butchr itself
          // learns the new id, closes that gap. Same swallow-and-log
          // discipline as the sweep (`reportAgentSession` itself never
          // throws) — a failed report here must never read as a failed
          // spawn, which already succeeded.
          await reportAgentSession({ herdr: this.herdr, log: this.log }, result.value, "claude", discovered);
        }
        else {
          // Already invalidated above, before the poll began. Nothing left
          // to clear here — `workspaceSessionId` already fails safe to
          // `undefined`, so `resumeInPlace()`'s existing `if (!sessionId)
          // return "unresumable"` check catches this launch — an honest
          // fresh restart next time, never a wrong guess. Logged only.
          this.log?.(`WARNING: [spawn] ${spec.key} could not discover a native Claude session id after a successful launch — a later model/effort change will fall back to a fresh restart instead of resuming`);
        }
      }
    } else {
      if (result.status === "blocked") this.log?.(`[provider-fallback] ${spec.key} blocked: ${result.reason}`);
      const current = await this.lifecycle(spec.key).resolveCurrent();
      if ((current?.agent === "claude" || current?.agent === "codex") && (current.agent_status === "idle" || current.agent_status === "done")) {
        this.observeQuota(spec.key, current, await this.readPane(current.pane_id));
      }
    }
    return result;
  }

  /**
   * FACTORY-95: preserves the full agent key in herdr's own per-workspace
   * metadata bag, keyed by `FULL_AGENT_KEY_METADATA_FIELD` — the herdr-facing
   * label carries only the short display id (`labelFor` above), so this is
   * the one place the FULL key is retrievable from herdr for a given
   * workspace. `resolveCurrent()` re-resolves this agent's own live identity
   * (pane id AND `workspace_id`) rather than trusting anything cached — the
   * SAME re-resolution `startProviders`' own failure branch already does a
   * few lines up. Never throws and never logged as a SPAWN_TAG outcome: a
   * metadata-write hiccup must never read as a failed spawn (the agent is
   * already running) — logged as its own WARNING, swallowed, exactly like
   * `relabelOwnedWorkspaces` below treats the same two herdr calls.
   */
  private async reportFullAgentKey(key: string): Promise<void> {
    try {
      const current = await this.lifecycle(key).resolveCurrent();
      if (!current) return; // resolved away already (e.g. immediately stopped) — nothing to tag
      await this.herdr.workspace.reportMetadata({
        workspace_id: current.workspace_id,
        source: METADATA_SOURCE,
        tokens: { [FULL_AGENT_KEY_METADATA_FIELD]: key },
      });
    } catch (e) {
      this.log?.(`WARNING: [spawn] ${key} metadata report failed: ${(e as Error)?.message ?? e}`);
    }
  }

  /**
   * FACTORY-95 (implementing FACTORY-90): every currently-running,
   * butchr-owned workspace's own `workspace_id`, keyed by its REAL agent key
   * — derived from a pane's `cwd` via the shared `agentIdOfWorkspacePath`
   * (src/agents/workspace.ts), NEVER via herdr's own current label (that is
   * exactly the thing `relabelOwnedWorkspaces` below is about to change, so
   * it can never double as an identity source — the same ownership
   * discipline `reap.ts`'s `strandedCandidates` already documents for its
   * own, differently-scoped join). Deliberately its OWN small join over
   * `agent.list()`, not a `byIssue()` reuse: `byIssue()`'s map feeds the
   * public `managedAgents()`/`ManagedHerdAgent` shape, which has no
   * `workspaceId` field — duplicating this ambiguity-safe loop here keeps
   * that public contract unchanged. "Ambiguous" (more than one live pane at
   * one owned cwd) is dropped rather than guessed, same rule `byIssue()`
   * already applies for the identical reason.
   */
  private async ownedWorkspaceIds(): Promise<Map<string, string>> {
    const { agents } = await this.herdr.agent.list();
    const map = new Map<string, string>();
    const ambiguous = new Set<string>();
    for (const a of agents) {
      const key = agentIdOfWorkspacePath(a.cwd ?? null);
      if (!key || !a.workspace_id) continue;
      if (map.has(key)) { map.delete(key); ambiguous.add(key); }
      else if (!ambiguous.has(key)) map.set(key, a.workspace_id);
    }
    return map;
  }

  /**
   * FACTORY-95: renames one ALREADY-RUNNING agent's workspace and refreshes
   * its metadata — the one shared herdr-write path both `labelFor` above
   * (fixing up a spawn's OWN colliding siblings, right now, not at the next
   * restart) and `relabelOwnedWorkspaces` below (the full-fleet pass) use,
   * so the two can never diverge in what a "relabel" actually does on the
   * wire. Never throws: caught and logged as its own WARNING, exactly like
   * `reap.ts`'s own per-candidate fault isolation — one workspace's failure
   * must never block another's, or the caller that triggered it.
   */
  private async relabelRunningAgent(agentKey: string, workspaceId: string, label: string): Promise<void> {
    try {
      await this.herdr.workspace.rename({ workspace_id: workspaceId, label });
      await this.herdr.workspace.reportMetadata({
        workspace_id: workspaceId,
        source: METADATA_SOURCE,
        tokens: { [FULL_AGENT_KEY_METADATA_FIELD]: agentKey },
      });
    } catch (e) {
      this.log?.(`WARNING: [relabel] ${agentKey} failed: ${(e as Error)?.message ?? e}`);
    }
  }

  /**
   * FACTORY-95 (implementing FACTORY-90): relabels every currently-running,
   * butchr-owned herdr workspace to its short display label
   * (`resolveDisplayLabels`, src/rules/display-label.ts) and refreshes its
   * metadata with the full agent key — no agent restart, `workspace.rename`/
   * `workspace.reportMetadata` alone (`relabelRunningAgent` above).
   * Idempotent: safe to call repeatedly (today's only caller runs it once at
   * daemon startup — src/daemon/index.ts; `labelFor` above also calls
   * `relabelRunningAgent` directly, mid-spawn, for the narrower case of a
   * spawn's own colliding siblings) since both herdr calls are themselves
   * plain overwrites, never additive. Never throws: an overall failure (a
   * herdr hiccup on `agent.list()`) is logged and swallowed, and each
   * workspace's own rename/metadata failure is isolated by
   * `relabelRunningAgent` itself — the same fault isolation `reap.ts`'s own
   * `Reaper.check()` gives its per-candidate work, so one bad workspace
   * never blocks the rest.
   */
  async relabelOwnedWorkspaces(): Promise<void> {
    try {
      const owned = await this.ownedWorkspaceIds();
      if (!owned.size) return;
      const labels = resolveDisplayLabels([...owned.keys()], this.log);
      for (const [agentKey, workspaceId] of owned) {
        await this.relabelRunningAgent(agentKey, workspaceId, labels.get(agentKey) ?? agentKey);
      }
    } catch (e) {
      this.log?.(`WARNING: [relabel] detector error: ${(e as Error)?.message ?? e}`);
    }
  }

  private async readPane(paneId: string): Promise<string> {
    const r = await this.herdr.pane.read({ pane_id: paneId, source: "detection", strip_ansi: true } as Parameters<DrovrClient["pane"]["read"]>[0]);
    return (r as { read: { text: string } }).read.text;
  }

  async stop(issue: string,ruleLease?:number): Promise<void> {
    this.rollout?.assertOrdinaryAllowed();
    await this.withRuleLease(issue,'stop',ruleLease,()=>this.exclusive(issue, async () => {
      await this.lifecycle(issue).stop();
      this.freezeWatches.get(issue)?.close();this.freezeWatches.delete(issue);
      this.refused.delete(issue);
    }));
  }

  /**
   * Review finding (Wroos Bit, PR #840, exact head d6be9804): drovr's own
   * `stop()` unconditionally clears the lifecycle's `.active` even when
   * `resolveCurrent()`'s identity match misses and nothing gets closed —
   * the exact shape of a replacement that raced the stop call onto the
   * same cwd. Left alone, the lifecycle "forgets" that replacement until
   * some UNRELATED later call (`prompt`/`start`/`awaitLaunchSettled`)
   * happens to call `resolveCurrent()` again — `ruleCensus()`'s own
   * `lifecycle.current` read never triggers that refresh itself.
   *
   * This is deliberately NOT folded into `stop()` above and run
   * unconditionally for every caller: `resolveCurrent()`'s own cwd-fallback
   * re-adopts whatever `agent.list()` still reports at this cwd, which is
   * indistinguishable from the very pane `stop()` just asked herdr to
   * close if that close hasn't yet propagated through `agent.list()` —
   * calling it blindly right after every `stop()` would silently UNDO the
   * stop by re-adopting the same, now-closing pane as "current" again
   * (caught by `herd.test.ts`'s FACTORY-720 crash-loop-respawn regression,
   * which depends on a stale identity NOT surviving `stop()`).
   *
   * Only the dead-pane cleanup path in `reconcile-disabled-rules.ts` calls
   * this, after its own postcheck census has already shown something now
   * answers to this id's cwd.
   *
   * Showstopper review finding (Wroos Bit + task-review-opus, PR #840,
   * exact head 81925b01): the PRECEDING paragraph's claim — that the
   * precheck's earlier absence proves a later postcheck sighting can't be
   * the same pane `stop()` just targeted — is false. `ManagedHerdrLifecycle
   * .stop()`'s own `resolveCurrent()` is itself a fresh, independent
   * `agent.list()` call; the real sequence can be: precheck sees nothing
   * (`[]`) → stop()'s OWN resolveCurrent() sees the original pane P after
   * all (herdr list reads are not perfectly monotonic) → `pane.close(P)`
   * is issued and `.active` cleared → the postcheck runs before P's close
   * has propagated out of `agent.list()` and still sees P → naively
   * calling `resolveCurrent()` here would re-adopt P itself, undoing the
   * cleanup this whole mechanism exists to perform.
   *
   * `excludePaneId` closes this: callers pass the pane id the lifecycle
   * held IMMEDIATELY BEFORE `herd.stop()` was attempted (i.e. the pane
   * `stop()` targeted). This method does its OWN read-only `agent.list()`
   * peek first — never through `resolveCurrent()`, so it cannot itself
   * mutate `.active` — and only proceeds to the real, mutating
   * `resolveCurrent()` call when the live pane at this cwd is a pane_id
   * DIFFERENT from `excludePaneId`. A live pane that's absent, or that IS
   * `excludePaneId` (a stale sighting of the very pane just closed), is
   * left exactly as `stop()` left it: `.active` undefined, self-healing
   * later the same way any other caller's `resolveCurrent()` would.
   *
   * Showstopper review finding (John, 58378, exact head 09baa400): the
   * peek above and `resolveCurrent()` are each their OWN independent
   * `agent.list()` call — the world can flip between them (peek sees a
   * genuine replacement B → proceed → `resolveCurrent()`'s own read
   * instead sees `excludePaneId` again), and since `resolveCurrent()`'s
   * cwd-fallback branch (reached because `.active` is undefined going in)
   * has no identity-pinning of its own, it would adopt whatever IT sees,
   * regardless of what the peek saw. The guard must therefore bind to the
   * identity `resolveCurrent()` ACTUALLY selects — the mutation itself —
   * not to an earlier, separate read: its return value is inspected after
   * the call, and if it resolved to `excludePaneId` after all, that is
   * corrected immediately via the same lifecycle's own `stop()` (no new
   * rule lease — this merely completes the stop the caller was already
   * authorized to make, which the race undid, rather than making a new
   * policy decision). `lifecycle.stop()`'s own unconditional `.active =
   * undefined` guarantees the net result: `excludePaneId` can never be
   * left as this lifecycle's tracked current pane when this method
   * returns.
   *
   * Follow-up question (John, 58383): could this corrective `stop()`
   * close, or otherwise disturb, a genuine replacement B that's ALSO
   * visible by then? No — at the moment this corrective `stop()` runs,
   * `.active` is already `excludePaneId` (that's exactly why it's
   * triggered), so the `resolveCurrent()` INSIDE `stop()` takes the
   * identity-PINNED branch (`agents.find(a => a.pane_id ===
   * this.active.paneId && ...)`), not the cwd-fallback one — it looks for
   * `excludePaneId` specifically and ignores every other entry at that
   * cwd. B is therefore never matched, never closed, and never touched.
   * What IS true: B's identity is not adopted by this same call either —
   * after the corrective `stop()`, `.active` is `undefined`, and this
   * method returns without a further re-resolve. Re-resolving immediately
   * would itself take the cwd-fallback branch, which (if BOTH A and B are
   * still simultaneously listed at that exact instant) finds TWO matches
   * and throws `HandoffBlocked` on the ambiguity — a real failure mode
   * belonging to `ManagedHerdrLifecycle` itself, not one this method
   * should paper over by guessing which of two co-resident panes is
   * "right". B's identity is therefore deferred, not lost: it self-heals
   * exactly like any other untracked-but-live pane does, the next time
   * ANY caller's `resolveCurrent()` runs against a cwd that by then holds
   * only B.
   */
  async retainCurrent(issue: string, excludePaneId?: string): Promise<void> {
    const { agents } = await this.herdr.agent.list();
    const found = agents.find((a) => agentIdOfWorkspacePath(a.cwd ?? null) === issue);
    if (!found?.pane_id || found.pane_id === excludePaneId) return;
    const lifecycle = this.lifecycle(issue);
    const resolved = await lifecycle.resolveCurrent();
    if (excludePaneId !== undefined && resolved?.pane_id === excludePaneId) await lifecycle.stop();
  }

  /**
   * FACTORY-1052 follow-up: synchronous, read-only — the lifecycle's own
   * CACHED pane identity, exactly what `resolveCurrent()` matches against
   * and what `stop()` is about to target/clear. See the `Herd` interface's
   * own doc comment for why `paneFor()` (a live-list-filtered projection)
   * cannot serve this same purpose.
   */
  trackedPaneId(issue: string): string | undefined {
    return this.lifecycles.get(issue)?.current?.paneId;
  }

  async paneFor(issue: string): Promise<string | null> {
    return (await this.byIssue()).get(issue)?.pane ?? null;
  }

  /**
   * FACTORY-491 (director item 3) — defence in depth, not because a wedge
   * is live: `herd.stop()`'s own `resolveCurrent()` identity match
   * (pane_id AND cwd AND `agent === this.active.provider`, pinned
   * `@brooswit/drovr` source) is what `reconcileNow`'s fallthrough
   * normally relies on to close a pane before its fresh spawn, and that
   * match could in principle skip this exact pane — real herdr's own
   * behaviour (measured by admin-assembly, relayed via FACTORY-467 comment
   * 27770/27774) removes a bare-shell pane's `agent.list()` entry entirely
   * once `resumeInPlaceExclusive` confirms it empty, so `byIssue()` may no
   * longer even list it by the time the fallthrough runs. Called ONLY from
   * `resumeInPlaceExclusive`'s own `"failed"` return points, while `pane`
   * is still known with certainty from the entry `byIssue()` resolved at
   * the TOP of this call — never a general-purpose close, and never lets a
   * close failure mask the real `"failed"` outcome the caller still needs
   * to see (logged and swallowed, same fault-isolation shape as
   * `relabelRunningAgent`'s own catch, just above).
   */
  private async closePaneDefensively(pane:string,issue:string):Promise<void>{
    try {
      await this.withCleanupLease(issue,async()=>{
        await this.assertCleanupHolds(issue);if(this.ruleRuntime){const {pane:current}=await this.herdr.pane.get(pane);if(current.pane_id!==pane||agentIdOfWorkspacePath(current.cwd)!==issue)throw Error('Cleanup pane ownership changed');}
        await this.herdr.pane.close(pane);
      });
    } catch (e) {
      this.log?.(`WARNING: [herdr-restore] failed to close pane ${pane} defensively after a failed resume: ${(e as Error)?.message ?? e}`);
    }
  }

  /**
   * See the `Herd.resumeInPlace` interface doc for the full contract.
   * FACTORY-426: logs under `RESUME_TAG` exactly once per call, covering
   * all outcomes AND a thrown error uniformly — see that tag's own
   * doc comment for why this wrapper (rather than scattering `this.log?.()`
   * through `resumeInPlaceExclusive`'s many return points) is where this
   * lives: one call site can't miss a branch the way N scattered ones could.
   */
  async resumeInPlace(spec: SpawnSpec, ruleLease?:number): Promise<"resumed" | "deferred" | "stuck" | "unresumable" | "unresumable-transcript-gone" | "failed"> {
    this.rollout?.assertOrdinaryAllowed();
    const issue = spec.key;
    try {
      const outcome = await this.withRuleLease(issue,'resume',ruleLease,()=>this.exclusive(issue, () => this.resumeInPlaceExclusive(spec)));
      // FACTORY-525: non-destructive read (`.get`, not `lastResumeFailureDetail`)
      // — the caller (loop.ts) still needs to read-and-clear this same detail
      // itself once `resumeInPlace()` returns, to build its own respawn
      // comment; this line must not consume it first.
      const detail = outcome === "failed" ? this.resumeFailureDetail.get(issue) : undefined;
      this.log?.(`${RESUME_TAG} ${issue} ${outcome}${detail ? ` — ${detail}` : ""}`);
      return outcome;
    } catch (e) {
      this.log?.(`${RESUME_TAG} ${issue} threw — ${(e as Error)?.message ?? e}`);
      throw e;
    }
  }

  private async resumeInPlaceExclusive(spec: SpawnSpec): Promise<"resumed" | "deferred" | "stuck" | "unresumable" | "unresumable-transcript-gone" | "failed"> {
    const issue = spec.key;
    // FACTORY-525: cleared at the TOP of every attempt, not just on a
    // "failed" outcome — a stale detail from a PRIOR failed attempt must
    // never survive to be misread against a later attempt that never fails
    // (nothing below re-sets this on a non-"failed" outcome).
    this.resumeFailureDetail.delete(issue);
    // Routed through `this.exclusive` (above), the SAME per-issue queue
    // `spawn()`/`stop()` already use — a concurrent ordinary `herd.spawn()`
    // for this same issue (e.g. a reconcile poll landing mid-relaunch, which
    // would otherwise see a bare shell in `byIssue()` and treat this issue
    // as "desired but not running") simply queues behind this call and, once
    // it runs, finds the resumed agent already present (`spawnExclusive`'s
    // own no-op check) — it never reaches `ManagedHerdrLifecycle.start()` at
    // all, so FACTORY-300's `this.active`-can't-resolve `HandoffBlocked`
    // never triggers from this window. Verified with a fake-`Herd`
    // reconcile-path test (test/unit/herd.test.ts) that fires a concurrent
    // `spawn()` mid-window and asserts exactly this: no throw, no duplicate
    // pane, a plain no-op after the resume settles.
    const entry = (await this.byIssue()).get(issue);
    if (!entry) return "unresumable"; // no longer running — nothing to resume; the ordinary spawn loop picks it up
    const { pane, cwd, launchPending } = entry;
    const sessionId = workspaceSessionId(cwd);
    if (!sessionId) return "unresumable"; // pre-FACTORY-314 workspace (or genuinely unknown) — caller falls back to fresh-restart with an honest "session lost: session id could not be determined" reason
    const found = await this.providerOfPane(pane);
    if (!found || found.provider !== "claude") return "unresumable"; // this ticket's --resume mechanism covers Claude only
    // FACTORY-489 (FACTORY-312): `launchPending` has been on this entry all
    // along — `byIssue()` already threads it through (added by #570 for the
    // unrelated herdr-restored-pane classification) — and is deliberately
    // ADOPTED here, not newly discovered. It matters because neither of the
    // TWO gates just above can tell a launch-pending claude apart from a
    // genuinely ready one: `providerOfPane` is a pure OS-process check
    // (argv/name only), and `isIdle()` further below reads `agent_status`,
    // which is computed from screen state independently of the
    // managed-agent launch phase — a pane whose claude launch is still
    // pending can report `agent_status: "idle"`/`"done"` before its
    // `agent_session` has registered.
    //
    // Checked HERE, deliberately AFTER `providerOfPane` rather than before
    // it: `launchPending` can still read true for one detection pass after
    // the underlying claude process has already died — herdr clears the
    // managed agent (launch_pending goes false) once it observes the exit,
    // but a guard placed ahead of `providerOfPane` would return "deferred"
    // for that one pass, delaying the existing "unresumable" ->
    // stop()/spawn() recovery by a poll until herdr's bookkeeping catches
    // up. Placing this guard after `providerOfPane` closes that door first,
    // so the FACTORY-426 "no bare retry on an empty pane" floor holds
    // exactly, not merely probabilistically.
    //
    // The bound on this deferral is NOT uniform (source read of herdr at
    // the running version's tag, not a live measurement). herdr's Pending
    // launch phase is deadline-bounded — a start timeout, 30s default/300s
    // cap, after which herdr clears the managed agent itself — but its
    // Blocked phase has no deadline and relies on the promotion conjunction
    // instead, so a launch-pending deferral hit while the pane is Blocked
    // is not bounded by anything herdr guarantees. This does not resolve
    // "in practice"; it can persist.
    //
    // FACTORY-1037: bounded here instead, since herdr will not do it for us.
    // Keyed by pane, not just issue — a genuinely NEW pane for this same
    // issue (a respawn elsewhere between polls) must start its own clock,
    // never inherit a stale one from a pane that is no longer even this
    // entry's pane. Past LAUNCH_PENDING_STUCK_TIMEOUT_MS, "stuck" — the
    // existing non-destructive outcome ("do NOT relaunch onto it, do NOT
    // kill it ... a human likely needs to look, not just wait") is exactly
    // the right shape for a launch that never actually started and that no
    // safe automated recovery exists for: this was never a running Claude
    // process to begin with, only an upgrade from "wait forever" to "wait
    // generously, then say so."
    if (launchPending) {
      const tracked = this.launchPendingSince.get(issue);
      const since = tracked?.pane === pane ? tracked.since : this.monotonicNow();
      this.launchPendingSince.set(issue, { pane, since });
      if (this.monotonicNow() - since >= LAUNCH_PENDING_STUCK_TIMEOUT_MS) return "stuck";
      return "deferred";
    }
    this.launchPendingSince.delete(issue);
    // FACTORY-314 (PR #513 review fix): verify the id we are ABOUT TO RESUME
    // still has a real transcript before doing anything else — a stale or
    // corrupted persisted id must fail safe (an honest fresh restart) rather
    // than attempting to resume a conversation that no longer exists. Same
    // `home` resolution `spawnExclusive`'s own `prepare()` uses, since
    // that's what determines where Claude's transcripts actually live for
    // an isolated-HOME launch.
    const prepared = await this.prepareWorkspace({ provider: "claude", cwd, unattended: true });
    const home = prepared && typeof prepared === "object" && "HOME" in prepared && typeof prepared.HOME === "string" ? prepared.HOME : undefined;
    // FACTORY-470/472 (PR #560 review): a DISTINCT outcome from the three
    // `"unresumable"` returns above — those mean no id could ever be pinned
    // down at all; this one means the id WAS determined (it's `sessionId`,
    // right above) but its transcript specifically is gone. Conflating the
    // two produces a false "session id could not be determined" comment
    // when the id was never in doubt — only its transcript is.
    if (!claudeTranscriptExists(cwd, sessionId, home)) return "unresumable-transcript-gone";
    // Idle-only, race-closed as tightly as this SDK allows: two reads of the
    // SAME evidence (`agent_status`) back-to-back, immediately before acting
    // — see `Herd.resumeInPlace`'s own doc comment for why no finer
    // "a turn just started" signal exists here to close this tighter.
    const isIdle = async () => {
      const current = await this.lifecycle(issue).resolveCurrent().catch(() => undefined);
      return current?.agent_status === "idle" || current?.agent_status === "done";
    };
    if (!(await isIdle())) return "deferred";
    if (!(await isIdle())) return "deferred";
    await this.herdr.pane.sendText({ pane_id: pane, text: "/exit" } as Parameters<DrovrClient["pane"]["sendText"]>[0]);
    await this.herdr.pane.sendKeys({ pane_id: pane, keys: ["enter"] } as Parameters<DrovrClient["pane"]["sendKeys"]>[0]);
    // FACTORY-426 (epic review, comment 27460): from HERE ON, `/exit` has
    // been sent — the pane may already be empty, or become empty at any
    // point below. `ManagedHerdrLifecycle` (the class `spawnExclusive`'s
    // ORDINARY spawn path relies on, via `startProviders`/`lifecycle().start()`)
    // keeps its OWN private "current worker" identity, and `resumeInPlace`
    // never goes through that class at all (raw `pane.sendText`/`startManagedAgent`
    // instead, precisely so it can reuse the SAME pane) — so that identity is
    // NEVER updated here, success or failure. If a post-exit outcome below
    // returns "stuck" (a bare retry, no stop/spawn) or lets an error
    // propagate (reconcileNow's `failures.push(...); continue;` — ALSO a bare
    // retry) while the pane is ACTUALLY empty, nothing ever clears that stale
    // identity: `ManagedHerdrLifecycle.start()`'s own precondition
    // (`!existing && this.active` -> `HandoffBlocked: Current worker
    // disappeared; refusing implicit replacement`) then rejects every future
    // ordinary spawn attempt for this issue, forever — confirmed live
    // (FACTORY-73/FACTORY-394, FACTORY-312 comment 27407) as a genuine
    // permanent stall, not a hypothetical.
    //
    // THE FLOOR (verbatim from the epic's review): "resumeInPlace must never
    // return an outcome that leads to a bare retry while the pane is empty.
    // Before returning any non-'resumed' outcome from the post-exit region,
    // re-check the pane; if it is empty, the outcome must be one that routes
    // to stop-then-spawn — never 'stuck', never a propagated throw." `"failed"`
    // is that route: `reconcileNow`'s fallthrough for `"failed"`/`"unresumable"`
    // already calls `herd.stop(issue)` (a real `lifecycle(issue).stop()`,
    // which clears `ManagedHerdrLifecycle.active`) BEFORE `herd.spawn()` — the
    // exact reset an empty pane needs before the next launch attempt can
    // succeed instead of hitting the disappeared-worker guard. A pane that is
    // STILL occupied (by claude or anything else) is left alone exactly as
    // before: `"stuck"` there is a genuinely safe, non-destructive retry,
    // never a wedge, since nothing needs recovering.
    // FACTORY-525: `causedBy`, when given, is the error a relaunch attempt
    // ITSELF threw (herdr rejecting `startManagedAgent`) — the "herdr error"
    // half of this ticket's reason. Omitted, the pane simply came up empty
    // with nothing thrown (the exit-wait race below, or the post-launch
    // liveness check further down) — herdr exposes no exit code for a
    // pane's process, so "no exit status captured" is the honest ceiling,
    // not a gap in this check.
    const postExitOutcome = async (causedBy?: unknown): Promise<"stuck" | "failed"> => {
      if (await this.providerOfPane(pane)) return "stuck";
      await this.closePaneDefensively(pane,issue);
      this.resumeFailureDetail.set(issue, causedBy ? `herdr error: ${(causedBy as Error)?.message ?? causedBy}` : "no exit status captured");
      return "failed";
    };
    const deadline = this.monotonicNow() + RESUME_EXIT_TIMEOUT_MS;
    while (this.monotonicNow() < deadline && (await this.providerOfPane(pane))) {
      await this.wait(RESUME_EXIT_POLL_MS);
    }
    if (await this.providerOfPane(pane)) return await postExitOutcome(); // still occupied: a fresh read through the SAME shared decision point every other exit below uses, rather than a one-off inline check — a pane that finishes exiting between here and the read this performs correctly falls through to "failed" instead of repeating this file's own "stuck" verdict on an already-empty pane.
    const preference = spec.agents?.find((p) => p.harness === "claude");
    const selected: AgentConfig = { ...this.agent, provider: "claude", resumeSessionId: sessionId };
    if (preference?.model) selected.model = preference.model;
    if (preference?.effort) selected.effort = preference.effort;
    // FACTORY-312 review (26137, point 1): the argv is built from `cwd`
    // DIRECTLY — deliberately NOT via the FULL `buildWorkspace()` here,
    // before the relaunch is even attempted. Persisting the new model/effort
    // BEFORE knowing the relaunch succeeded would make a FAILED resume
    // indistinguishable from a healthy one on the very next poll (the
    // persisted-vs-live comparison would already "match", so a stuck-on-old-
    // flags agent would never be flagged again). Same shared builder
    // (`agentStartParams`, src/agents/argv.ts) a fresh launch and
    // `staleIssues()`'s own comparison use, so this relaunch's argv shape is
    // judged by the identical module that built it — the SAME pane_id as
    // before, never a new workspace/pane, unlike a fresh spawn.
    //
    // FACTORY-411/FACTORY-424 (classification doc, Finding 2, point 2): that
    // reasoning covers the staleness-BOOKKEEPING files (model/effort/
    // permission-mode/strict-mcp-config, never read by Claude itself, only
    // compared against by a LATER `staleIssues()` poll) — it does NOT cover
    // anything Claude reads as real file CONTENT on its very first
    // post-resume turn: `mcp.json`, and (FACTORY-1036) CLAUDE.md/brief.md/
    // ENVIRONMENT.md. The relaunched process's argv (built from `spec` just
    // below) already carries the new channel flag correctly regardless of
    // timing, but if `mcp.json`/CLAUDE.md/brief.md themselves are still OLD
    // content, the relaunch would silently start with stale tool bindings OR
    // stale instructions — the exact gap FACTORY-1036 closes (before it, only
    // mcp.json was refreshed here; CLAUDE.md/brief.md/ENVIRONMENT.md waited
    // for the full `buildWorkspace()` call below, AFTER the relaunch was
    // already confirmed alive — a resumed agent's entire first turn could run
    // against instructions as stale as its last successful launch). None of
    // these carry an anti-regression timing concern of their own (Claude
    // re-reads them fresh regardless of what `staleIssues()` believes), so
    // writing them early costs nothing and fixes the gap: a FAILED resume
    // leaves them pointing at the NEW content, same as it would once
    // `buildWorkspace()` runs again on this workspace's next successful
    // spawn/resume anyway.
    // FACTORY-625/FACTORY-1036: `writePreLaunchClaudeFiles` is the shared
    // pre-launch step for EVERYTHING in that previous paragraph, not
    // `writeClaudeMcpJson` alone — see its own doc comment
    // (src/agents/workspace.ts) for the full list and for what this does and
    // does not guarantee about the runtime actually reloading it. The veto
    // hook is installed here for the same reason: Claude reads it as real
    // file content on its first post-resume turn, and `buildWorkspace` does
    // not run until after the relaunch is verified — so installing any of
    // this only there would leave every resumed session unhooked, and running
    // on stale instructions, for its whole first turn.
    writePreLaunchClaudeFiles(cwd, spec, this.mcpUrl);
    const params = agentStartParams(spec, cwd, pane, nameFor(issue), selected, this.mcpUrl);
    try {
      await startManagedAgent(this.herdr, params, claudeLaunchOptions(this.monotonicNow, this.wait, this.checkCanonicalMode));
    } catch (e) {
      // FACTORY-314 (PR #513 review fix, live-tested against a real herdr):
      // MEASURED — the OLD claude process can still hold this pane's agent
      // name in herdr's own bookkeeping for a moment even after
      // `providerOfPane` above stopped seeing it in the foreground (a
      // narrow gap between "no longer the reported foreground process" and
      // "herdr has fully released the name"), so `agent.start` here can
      // genuinely reject with `agent_name_taken` even though every check
      // above passed.
      //
      // FACTORY-426 (epic review, comment 27460, required addition 1):
      // this used to return "stuck" unconditionally for `agent_name_taken`
      // and rethrow every OTHER error — both a bare retry (reconcileNow's
      // `continue` for "stuck", or its `failures.push(...); continue;` for a
      // propagated throw), and both wrong the instant this catch is reached:
      // by construction, `/exit` has ALREADY been confirmed to have emptied
      // this pane before `startManagedAgent` was even attempted (the check
      // just above this try/catch only falls through when the pane is
      // empty). So EVERY error here — `agent_name_taken` or anything else —
      // means the relaunch itself failed against a pane we already know is
      // vacated, never "we can't yet tell if it's safe to touch" the way the
      // exit-wait timeout's own "stuck" genuinely is. Routing through the
      // same `postExitOutcome()` decision point as every other exit in this
      // method keeps that one exception explicit: if something DID
      // materialize in the pane between the check above and now (any
      // provider, not just claude), this still safely reports "stuck"
      // instead of stopping something that showed up; otherwise (the
      // expected case) it reports "failed", which routes through
      // `reconcileNow`'s existing stop-then-spawn fallback — clearing
      // `ManagedHerdrLifecycle.active` via `herd.stop()` before the next
      // launch attempt, instead of leaving it stale forever.
      const outcome = await postExitOutcome(e); // FACTORY-525: `e` is the herdr rejection itself — recorded as this "failed" outcome's detail, never surfaced if the pane turns out occupied ("stuck" below, original error rethrown instead).
      if (outcome === "stuck") throw e; // pane unexpectedly occupied again — preserve the original error rather than mask it with a plain retry verdict; the caller still gets a "stuck"-shaped non-destructive path via the failures/notify wiring around thrown errors.
      return outcome; // "failed" — pane confirmed empty; the caller's stop-then-spawn fallback recovers it.
    }
    // FACTORY-312 review (26137, point 2): herdr accepting the launch only
    // means the PROCESS started — an unavailable model (Step 0.2: measured
    // exit 1, "issue with the selected model") or any other immediate
    // failure exits the pane back to a shell within seconds, and
    // `startManagedAgent`'s own readiness wait does not catch that (it only
    // retries herdr's `agent_pane_busy`, never checks the process stays
    // alive). A brief settle-and-verify closes that gap: if claude did not
    // stay up, this resume attempt FAILED — no loop, no empty pane left
    // behind (a claude process may still be there, exited to a fresh shell
    // prompt, which the caller's own eventual fresh spawn reclaims), and the
    // model/effort files are correctly left UNCHANGED (see the ordering note
    // above) — a real, distinct failure, not a "resumed".
    await this.wait(RESUME_LAUNCH_VERIFY_MS);
    const launched = await this.providerOfPane(pane);
    if (!launched || launched.provider !== "claude") {
      await this.closePaneDefensively(pane,issue);
      // FACTORY-525: herdr accepted the launch and nothing threw — Claude
      // just didn't stay up. herdr exposes no exit code for a pane's
      // process, so there is no number to report here; say so explicitly
      // rather than leaving this "failed" outcome's detail unset.
      this.resumeFailureDetail.set(issue, "no exit status captured");
      return "failed";
    }
    // Re-persists model/effort/permission-mode/etc. for THIS relaunch, ONLY
    // now that it's confirmed alive. Session id is untouched by
    // `buildWorkspace()` (it no longer manages that file at all — see
    // `discoverClaudeSessionId`/`persistDiscoveredSessionId`,
    // src/agents/workspace.ts): a `--resume` relaunch keeps the SAME id by
    // definition, so there is nothing to rediscover here. The very next
    // poll's `staleIssues()` then compares model/effort against these NEW
    // values and does not flag this agent stale again (FACTORY-43 no-loop).
    buildWorkspace(spec, this.mcpUrl, "claude", selected.disabledMcpServers);
    return "resumed";
  }

  /**
   * BUTCHR-245: this poll's stranded-and-owned workspace candidates — the
   * "thin method" seam `strandedCandidates` (reap.ts) needs no herdr I/O of
   * its own; this method supplies it, deliberately independent of
   * `byIssue()`/`agent.list()`-keyed state elsewhere in this class (the
   * ownership half of `strandedCandidates` never touches `agent.list()` at
   * all — see that function's own doc comment).
   */
  async strandedCandidates(): Promise<StrandedCandidate[]> {
    const [{ workspaces }, { panes }, { agents }] = await Promise.all([
      this.herdr.workspace.list(),
      this.herdr.pane.list(),
      this.herdr.agent.list(),
    ]);
    const policy=this.ruleRuntime?.(),lease=policy?.generation();return strandedCandidates(workspaces,panes,agents,workspaceRoot()).filter(c=>!this.ruleRuntime||policy?.protectCleanup?.(c.agentKey,lease!)===false);
  }

  /**
   * BUTCHR-287 — a live per-issue residency census, independent of
   * `agent.list()`: for each of `candidates`, whether a pane at that
   * issue's OWN workspace directory (`buildWorkspace()`'s convention,
   * checked by `panesFor` — residency-census.ts) currently shows a live
   * claude in its foreground, reusing the exact `processInfo`/`isClaude`
   * check `paneVerdict` already applies as the reaper's decisive safety
   * layer. `pane.list()` itself is one whole-herd read (herdr has no
   * narrower query); only the `processInfo` calls that follow are scoped
   * to `candidates` — see residency-guard.ts's own doc comment for why
   * that scoping is what keeps this cheap in the common case (an empty or
   * small `plan.spawn`).
   *
   * Deliberately NOT part of the `Herd` interface (mirrors
   * `strandedCandidates`/`closeStranded` above — herdr I/O with no
   * `ownsId` scoping need, since `candidates` already arrives pre-scoped
   * from the caller's own `desired` set): see src/agents/residency-guard.ts
   * for the per-poll orchestration that calls this. A `pane.list()` fetch
   * failure reports every candidate "unknown" rather than throwing — same
   * unknown-≠-vacant discipline `staleIssues()`/`paneVerdict()` already
   * apply, and it leaves the decision of what unknown means to the caller
   * (residency-guard.ts) rather than baking one in here.
   */
  async residency(candidates: readonly string[]): Promise<ReadonlyMap<string, ResidencyVerdict>> {
    const out = new Map<string, ResidencyVerdict>();
    if (!candidates.length) return out;
    let panes: readonly results.PaneInfo[];
    try {
      ({ panes } = await this.herdr.pane.list());
    } catch {
      for (const id of candidates) out.set(id, "unknown");
      return out;
    }
    const root = workspaceRoot();
    for (const id of candidates) {
      const owned = panesFor(id, panes, root);
      const verdicts = await Promise.all(owned.map((p) => this.paneVerdict(p.pane_id)));
      out.set(id, aggregateVerdict(verdicts));
    }
    return out;
  }

  /**
   * BUTCHR-287 — the minimal reusable shape of the census above: every
   * currently-RESIDENT issue key, with no candidate list supplied at all
   * (a whole-herd sweep, via `groupOwnedPanes` rather than `panesFor` —
   * residency-census.ts), built on the exact same primitives as
   * `residency()`. Exposed so a future consumer needing only "which issues
   * are alive right now" (e.g. BUTCHR-284's admission cap, whose own
   * `residency` dependency is already shaped `() => Promise<readonly
   * string[]>`) can point at it with a one-line change — NOT wired to
   * anything in this ticket; that wiring is a deliberate follow-up owned
   * elsewhere (see this ticket's own report for why).
   *
   * Throws rather than reporting an empty list on a `pane.list()` failure
   * (unlike `residency()` above, which reports "unknown" per candidate):
   * a bare `[]` here would be indistinguishable from "genuinely nothing is
   * resident" to a caller that only asked for resident KEYS with no
   * unknown channel to report into — exactly the confident-zero hazard
   * this whole ticket exists to close. A future caller must decide its own
   * fail-open/fail-safe behaviour on a rejection, not inherit a silent
   * zero from this method.
   */
  async residentIssues(): Promise<readonly string[]> {
    const { panes } = await this.herdr.pane.list();
    const grouped = groupOwnedPanes(panes, workspaceRoot());
    const out: string[] = [];
    for (const [issue, ownedPanes] of grouped) {
      const verdicts = await Promise.all(ownedPanes.map((p) => this.paneVerdict(p.pane_id)));
      if (aggregateVerdict(verdicts) === "resident") out.push(issue);
    }
    return out;
  }

  /**
   * BUTCHR-245: verify ONE stranded candidate is genuinely dead — the
   * decisive safety layer (reap.ts's own top comment names three; this is
   * layer 2). Reap only if `pane.processInfo` SUCCEEDS for every one of the
   * candidate's panes and NONE reports a claude process in its foreground
   * (`isClaude`, this file). A thrown call, a missing `process_info`, or an
   * empty `foreground_processes` are all UNKNOWN, never dead — same
   * unknown-≠-stale discipline `staleIssues()` above already applies, for
   * the same reason (a fresh respawn's pane, or a herdr hiccup, must never
   * read as proof of death). Never throws: a herdr rejection on the verify
   * OR the close resolves `false` — "not reaped this poll" — never
   * propagates into the caller's per-poll loop (`reap.ts`'s `createReaper`
   * additionally wraps this call too — belt and suspenders, matching this
   * ticket's own "each close catches its own rejection" requirement).
   */
  async closeStranded(candidate:StrandedCandidate):Promise<boolean>{
    candidate={...candidate,paneIds:[...candidate.paneIds]};
    try {
      return await this.withCleanupLease(candidate.agentKey,async()=>{
        const ownership=async()=>{const {workspaces}=await this.herdr.workspace.list(),{panes}=await this.herdr.pane.list();
          if(!workspaces.some(w=>w.workspace_id===candidate.workspaceId))return false;
          const owned=panes.filter(p=>p.workspace_id===candidate.workspaceId);
          return owned.length===candidate.paneIds.length&&new Set(candidate.paneIds).size===candidate.paneIds.length&&owned.every(p=>candidate.paneIds.includes(p.pane_id)&&agentIdOfWorkspacePath(p.cwd)===candidate.agentKey);
        };
        if(!await ownership())return false;
        const verdict=await this.workspaceVerdict(candidate.paneIds);if(verdict!=="dead")return false;
        await this.assertCleanupHolds(candidate.agentKey);if(!await ownership())return false;await this.herdr.workspace.close({workspace_id:candidate.workspaceId});return true;
      });
    } catch {
      return false;
    }
  }

  /** "dead" only if EVERY pane's own verdict is "dead" (see `paneVerdict`); a single "live" pane vetoes the whole workspace immediately, a single "unknown" pane makes the whole workspace "unknown" (never "dead") but does not short-circuit — every pane is still checked, since a LATER pane could still veto with "live". */
  private async workspaceVerdict(paneIds: readonly string[]): Promise<"live" | "dead" | "unknown"> {
    if (!paneIds.length) return "unknown"; // no panes reported for this workspace — nothing to verify against
    let allDead = true;
    for (const paneId of paneIds) {
      const v = await this.paneVerdict(paneId);
      if (v === "live") return "live";
      if (v === "unknown") allDead = false;
    }
    return allDead ? "dead" : "unknown";
  }

  /**
   * "dead" requires a SUCCESSFUL processInfo call reporting at least one
   * identified foreground process, none of which is claude (e.g. the
   * measured `fish`/`/usr/bin/fish` shape). Deliberately NOT "dead" for an
   * empty `foreground_processes` — herdr reporting the call succeeded but
   * found nothing there is not proof nothing is there; it's exactly as
   * unverifiable as a thrown call or a missing `process_info`.
   */
  private async paneVerdict(paneId: string): Promise<"live" | "dead" | "unknown"> {
    let info: results.PaneProcessInfo | undefined;
    try {
      info = (await this.herdr.pane.processInfo({ pane_id: paneId }) as { process_info?: results.PaneProcessInfo }).process_info;
    } catch {
      return "unknown";
    }
    const procs = info?.foreground_processes;
    if (!procs || procs.length === 0) return "unknown";
    return procs.some((p) => managedAgentProviderOfProcess(p)) ? "live" : "dead";
  }

  async nudge(issue: string, text: string, ruleLease?:number): Promise<NudgeResult> {
    return this.withRuleLease(issue,'notify',ruleLease,()=>this.exclusive(issue, async () => {
      const lifecycle = this.lifecycle(issue);
      try {
        await instanceFreezeStore.assertRunnable(`butchr:${issue}`);
        const prompted = await lifecycle.prompt(text);
        if (!prompted || prompted.agent_status === "blocked") return { delivered: false };
        // Codex accepts follow-ups in its native input path. Do not hold the
        // channel relay behind Claude's delayed quota-dialog observation.
        if (prompted.agent === "codex") return { delivered: true };
      } catch { return { delivered: false }; }
      await this.wait(NUDGE_VERIFY_MS);
      const current = await lifecycle.resolveCurrent().catch(() => undefined);
      if (current?.agent_status === "idle") {
        const screen = await this.readPane(current.pane_id).catch(() => "");
        const refusal = this.observeQuota(issue, current, screen);
        if (refusal) return { delivered: true, refusal };
        await this.herdr.pane.sendKeys({ pane_id: current.pane_id, keys: ["enter"] }).catch(() => {});
      }
      return { delivered: true };
    }));
  }
}

export { nameFor as agentNameFor };
