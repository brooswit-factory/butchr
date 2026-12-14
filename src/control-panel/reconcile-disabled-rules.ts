import type {ReconcileFailure} from '../agents/reconcile-failure.js';
import type {Herd} from '../agents/herd.js';
import {DeadPaneGuard} from './dead-pane-guard.js';

const stopping = new WeakMap<Herd, Map<string, Promise<void>>>();
const deadPaneGuards = new WeakMap<Herd, DeadPaneGuard>();
/**
 * Configuration reconciliation runs even when discovery is fenced by the
 * last rule being OFF — and, per FACTORY-1052's follow-up, this is ALSO
 * now the one place a dead-lifecycle pane (condition (c): a worker whose
 * own lifecycle claims a live pane that fresh, successful Herdr snapshots
 * no longer corroborate) can be cleaned up while admission stays fenced.
 * `now` is injectable for tests; defaults to the real clock.
 */
export async function reconcileDisabledRules(herd:Herd, owns:(id:string)=>boolean, onStopped?:(id:string)=>void|Promise<void>, now:()=>number=Date.now):Promise<{failures:ReconcileFailure[];running:readonly string[]}> {
 const policy=herd.ruleRuntime?.();
 if(!policy)return {failures:[],running:[]};
 if(!herd.ruleCensus){policy.census({ids:[],complete:false});return {failures:[],running:[]};}
 const deadPaneGuard=deadPaneGuards.get(herd)??new DeadPaneGuard();deadPaneGuards.set(herd,deadPaneGuard);
 let running:readonly string[]=[];
 // Review finding (John, 58694): a `Herd` that only ever offered
 // `deadLifecyclePaneIds` (no `deadLifecyclePanes`) — every fixture from
 // before this follow-up — still needs a coherent pane identity per id for
 // `DeadPaneGuard.observe()`'s new signature. A synthetic `paneId` equal to
 // the bare id itself reproduces exactly the old, identity-blind behaviour
 // for those fixtures (the same string every observation, so repeated
 // sightings under the same id still accumulate grace exactly as before);
 // it is never a real pane id and never compared against one.
 let deadLifecyclePanes:readonly {id:string;paneId:string}[]=[];
 try{
  const census=await herd.ruleCensus();running=census.ids;
  deadLifecyclePanes=census.deadLifecyclePanes??(census.deadLifecyclePaneIds??[]).map((id)=>({id,paneId:id}));
  policy.census(census);
 }
 // Review finding (task-review-opus): a thrown/failed snapshot is not a
 // confirmation of absence, but it is NOT a no-op for the guard either —
 // it is an UNKNOWN that must invalidate any in-progress count, or a
 // later success could silently become "the second confirmation" across
 // an unobserved gap. `reset()` clears every tracked candidate so the
 // next successful observation, for anyone, starts a fresh first count.
 catch(error){policy.census({ids:[],complete:false});deadPaneGuard.reset();throw error;}
 // Same fallback as the top-level census above, reused by the precheck
 // below so a `deadLifecyclePaneIds`-only `Herd` gets the identical
 // synthetic pane identity at both read sites.
 const panesOf=(c:{deadLifecyclePaneIds?:readonly string[];deadLifecyclePanes?:readonly {id:string;paneId:string}[]}):readonly {id:string;paneId:string}[]=>c.deadLifecyclePanes??(c.deadLifecyclePaneIds??[]).map((id)=>({id,paneId:id}));
 const lease=policy.generation(),failures:ReconcileFailure[]=[];
 const pending=stopping.get(herd)??new Map<string,Promise<void>>();stopping.set(herd,pending);
 for(const id of policy.disabledWorkers(lease).filter(owns)){
  let work=pending.get(id);
  if(!work){
   work=(async()=>{
    // HerdrHerd rechecks this same numeric lease at every effectful RPC after asynchronous waits.
    if(policy.protectStop(id,lease))return;
    await herd.stop(id,lease);
    await onStopped?.(id);
   })();
   pending.set(id,work);
  }
  try{await work;}catch(error){failures.push({id,stage:'stop',error});}
  finally{if(pending.get(id)===work)pending.delete(id);}
 }
 // `id` reaching this loop means THIS SAME fresh census still lists it as
 // dead (the guard's `observe` only returns ids present in the candidate
 // set it was just handed) — a pane that reappeared, or a newer lifecycle
 // that now corroborates it, simply never arrives here; see
 // `dead-pane-guard.ts`'s own doc comment for why that is enough to bind
 // the DECISION. Review finding (Wroos Bit, PR #840): the decision alone
 // is not enough to bind the ACTION — the original cut called the
 // UNLEASED `herd.stop(id)`, the same bypass `withRuleLease` reserves for
 // an explicit human/operator stop, which skips `policy.protectStop`
 // entirely. A lifecycle that became current again (or newly protected —
 // mid-handoff, a fresh lease, anything `protectStop` exists to guard)
 // in the gap between this observation and the actual RPC was therefore
 // identity-bound at the drovr pane layer (confirmed separately — see
 // 58319) but NOT at the rule-authority layer. Passing `lease` here puts
 // this exactly on the same footing as the disabled-workers loop just
 // above: `protectStop` is re-checked, under the CURRENT policy/lease, at
 // the moment of action, not the moment of decision.
 // Showstopper finding (Wroos Bit, PR #840 comment, exact head 2ddf1490):
 // `ruleCensus()` is a GLOBAL inventory snapshot, not a per-id one — a
 // thrown action-time precheck for one candidate says nothing in
 // isolation about any OTHER candidate's own precheck in the same tick,
 // but the prior cut cleared only the one id whose precheck happened to
 // throw. Two eligible candidates A and B in the same tick, with A's
 // precheck throwing and B's succeeding moments later, let B be stopped
 // and reported on grace that accumulated before a failed, UNKNOWN
 // snapshot — exactly the cross-unknown-gap confirmation the top-level
 // census's own `reset()` exists to prevent. `inventoryInvalidated`,
 // scoped to this one `reconcileDisabledRules` call, makes a thrown
 // precheck invalidate the WHOLE guard (not just the one id) and stop
 // processing any OTHER not-yet-started candidate from this same
 // observation — exactly mirroring what a thrown top-level census above
 // already does for the entire function.
 let inventoryInvalidated=false;
 for(const {id,paneId} of deadPaneGuard.observe(deadLifecyclePanes.filter((p)=>owns(p.id)),now())){
  if(inventoryInvalidated)break;
  let work=pending.get(id);
  if(!work){
   work=(async()=>{
    if(policy.protectStop(id,lease))return;
    // Review finding (John, 58360): drovr's real `stop()` (58319/58355)
    // unconditionally clears the lifecycle's own `.active` the instant
    // it is called, whether or not it finds anything live to close — so
    // merely suppressing the REPORT after the fact (the first cut of
    // this fix, 58361) still lets a replacement's identity get cleared
    // from this lifecycle's own bookkeeping. A fresh census immediately
    // before the attempt — never attempting `herd.stop()` at all when
    // the id is live again — is what actually preserves replacement
    // state at the effect boundary.
    //
    // MUST check `deadLifecyclePaneIds`, NOT `ids`: `ruleCensus()`'s own
    // lifecycle-staleness branch ADDS a stale id to `counts` (hence to
    // `ids`) specifically so a still-dead candidate keeps being named —
    // `ids.includes(id)` is therefore ALWAYS true for a genuine candidate
    // regardless of whether a replacement exists, and checking it here
    // would silently abort every real candidate (an earlier cut of this
    // fix had exactly this bug — caught by direct testing, never shipped
    // past draft). `deadLifecyclePaneIds` is the one field that actually
    // answers "is the STALENESS condition still active for this id" —
    // false the moment a replacement's own agents-array presence makes
    // `counts.has(id)` true again, true for as long as it is genuinely,
    // still only, the stale lifecycle claiming it.
    //
    // `complete` is NOT checked here: this exact id's own still-active
    // staleness is what keeps the AGGREGATE `complete` false up to this
    // point — demanding `complete:true` before ever attempting a stop
    // would reject every genuine candidate too.
    if(herd.ruleCensus){
     // Review finding (task-review-opus, PR #840 comment, exact head
     // 23cbf2c6): a THROWN precheck is, exactly like a thrown top-level
     // census, an UNKNOWN rather than a confirmation of absence — but
     // unlike the top-level census's own try/catch (which calls
     // `deadPaneGuard.reset()`), this per-id precheck previously had no
     // catch of its own: the throw propagated straight out to the outer
     // `try{await work;}catch(error){failures.push(...)}` below, which
     // records the failure but never touches the guard, leaving this id's
     // already-confirmed grace entry intact for the next successful tick
     // to resume from.
     //
     // Showstopper finding (Wroos Bit, exact head 2ddf1490): clearing only
     // THIS id (the prior cut) is not enough — `ruleCensus()` is a single
     // GLOBAL snapshot, so a failure reading it casts doubt on every
     // OTHER candidate this same tick was about to act on too, not just
     // this one. `reset()` (the whole guard) plus `inventoryInvalidated`
     // (stopping any further candidate in THIS tick's loop from even
     // starting) is what actually matches the top-level census catch's
     // own invariant: every failed read invalidates in-progress
     // confirmation for every candidate, never just the one that happened
     // to be unlucky enough to hit the failing call.
     let precheck;
     try{precheck=await herd.ruleCensus();}
     catch(error){deadPaneGuard.reset();inventoryInvalidated=true;throw error;}
     const stillTracked=panesOf(precheck).find((p)=>p.id===id);
     // Review finding (John, 58694): checking the bare id alone is not
     // enough any more — it would let a BRAND NEW, independently-arrived
     // candidate under this same id (one that has never itself completed
     // a grace period) borrow the stop this id's PRIOR pane already earned
     // grace for. The precheck must reconfirm the SAME tracked pane id
     // `deadPaneGuard.observe()` actually granted grace to, not merely
     // that "some" candidate still answers to this id. A mismatch here —
     // same id, different (or no) pane — is a genuine contradiction of
     // the confirmation that made `id` eligible, so it explicitly clears
     // this id's accumulated grace rather than leaving it to be silently
     // reused by whatever candidate shows up under this id next.
     if(!stillTracked||stillTracked.paneId!==paneId){deadPaneGuard.clear(id);return;}
    }
    // Showstopper finding (Wroos Bit + task-review-opus, exact head
    // 81925b01): this precheck's absence does NOT prove a later postcheck
    // sighting can't be the exact pane `herd.stop()` targets below —
    // `herd.stop()`'s own internal `resolveCurrent()` is itself a fresh,
    // independent `agent.list()` call, so the real pane can reappear
    // there, get closed, and then still be visible in the postcheck while
    // its close propagates. Capturing the targeted pane's identity HERE,
    // immediately before the attempt, is what lets `retainCurrent` below
    // tell "a stale sighting of the pane we just closed" apart from "a
    // genuine replacement" — see `HerdrHerd.retainCurrent`'s own doc
    // comment. `trackedPaneId`, NOT `paneFor`: by now this id's own
    // lifecycle-staleness condition (the reason it's a candidate at all)
    // means a fresh snapshot does NOT corroborate the cached identity,
    // so `paneFor()`'s live-list-filtered projection would already read
    // back nothing — only the lifecycle's own still-cached identity
    // (unaffected until `herd.stop()` actually runs) has the value worth
    // excluding.
    const targetedPane=herd.trackedPaneId?.(id);
    await herd.stop(id,lease);
    // Second check, AFTER the attempt and before reporting it: drovr's
    // `stop()` resolves successfully whether or not it actually found a
    // matching pane to close — a bare "didn't throw" is not evidence a
    // pane was closed, and `onStopped` is wired in production to an
    // UNCONDITIONAL label purge (`purgeStoppedAgentLabels`, 58357) whose
    // own premise is "a successful stop is authoritative evidence this
    // daemon owned the pane". Here `complete` IS required: by now this
    // id's own lifecycle no longer claims a pane (`herd.stop()` just
    // cleared it), so unlike the precheck, this id itself can no longer
    // be the reason for an incomplete census — a `complete:false`
    // postcheck therefore reflects a DIFFERENT, unrelated uncertainty
    // (per John's 58360, an UNKNOWN, not a confirmed absence) and, like
    // a thrown census (`DeadPaneGuard.reset()`, above), must stay
    // side-effect-free rather than being treated as license to report.
    if(herd.ruleCensus){
     const postcheck=await herd.ruleCensus();
     if(!postcheck.complete||postcheck.ids.includes(id)){
      // Suppressing the report here is not enough on its own — drovr's
      // `stop()` already cleared this id's lifecycle `.active`
      // unconditionally, so without this, the lifecycle itself "forgets"
      // a genuine replacement that raced the stop RPC until some
      // unrelated later call happens to re-resolve it. `targetedPane`
      // (captured above, before `herd.stop()` ran) is passed through as
      // `excludePaneId` so `retainCurrent` can tell a genuine replacement
      // apart from a stale/lagging sighting of the exact pane this call
      // just targeted — see `HerdrHerd.retainCurrent`'s own doc comment
      // for why `postcheck.ids.includes(id)` alone is NOT sufficient
      // proof (the showstopper this fixes). A `complete:false` postcheck
      // (the other branch of this condition) means the id itself is
      // absent, so there is nothing to retain — `retainCurrent` is
      // skipped, matching `resolveCurrent()`'s own no-op-when-nothing-
      // found behaviour.
      if(postcheck.ids.includes(id))await herd.retainCurrent?.(id,targetedPane);
      return;
     }
    }
    await onStopped?.(id);
   })();
   pending.set(id,work);
  }
  try{await work;}catch(error){failures.push({id,stage:'stop',error});}
  finally{if(pending.get(id)===work)pending.delete(id);}
 }
 return {failures,running};
}
