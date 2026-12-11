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
    await herd.stop(id,lease);
    // Review finding (Wroos Bit, PR #840, 58359/58356): drovr's real
    // `stop()` (58319/58355) resolves successfully whether or not it
    // actually found a matching pane to close — a bare "didn't throw" is
    // not evidence a pane was closed, and `onStopped` is wired in
    // production to an UNCONDITIONAL label purge (`purgeStoppedAgentLabels`,
    // 58357) whose own premise is "a successful stop is authoritative
    // evidence this daemon owned the pane". That premise fails exactly
    // when a replacement appeared in the stop-attempt's own race window.
    // One more fresh census, immediately after the stop attempt and
    // before reporting it, closes that window down to the time between
    // this call and the one `herd.stop()` just made — if the id is live
    // again (the replacement, or anything else), this never reports a
    // stop that didn't happen.
    if(herd.ruleCensus){
     const recheck=await herd.ruleCensus();
     if(recheck.ids.includes(id))return;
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
