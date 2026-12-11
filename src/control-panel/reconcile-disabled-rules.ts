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
 let deadLifecyclePaneIds:readonly string[]=[];
 try{const census=await herd.ruleCensus();running=census.ids;deadLifecyclePaneIds=census.deadLifecyclePaneIds??[];policy.census(census);}
 // Review finding (task-review-opus): a thrown/failed snapshot is not a
 // confirmation of absence, but it is NOT a no-op for the guard either —
 // it is an UNKNOWN that must invalidate any in-progress count, or a
 // later success could silently become "the second confirmation" across
 // an unobserved gap. `reset()` clears every tracked candidate so the
 // next successful observation, for anyone, starts a fresh first count.
 catch(error){policy.census({ids:[],complete:false});deadPaneGuard.reset();throw error;}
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
 for(const id of deadPaneGuard.observe(deadLifecyclePaneIds.filter(owns),now())){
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
     const precheck=await herd.ruleCensus();
     if(!(precheck.deadLifecyclePaneIds??[]).includes(id))return;
    }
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
     if(!postcheck.complete||postcheck.ids.includes(id))return;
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
