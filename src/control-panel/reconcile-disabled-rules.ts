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
 let running:readonly string[]=[];
 let deadLifecyclePaneIds:readonly string[]=[];
 try{const census=await herd.ruleCensus();running=census.ids;deadLifecyclePaneIds=census.deadLifecyclePaneIds??[];policy.census(census);}
 // A thrown/failed snapshot never reaches the dead-pane guard below at
 // all — it is not "confirmation of absence," it is simply not an
 // observation. The guard's own cross-tick tracking is untouched by it.
 catch(error){policy.census({ids:[],complete:false});throw error;}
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
 const deadPaneGuard=deadPaneGuards.get(herd)??new DeadPaneGuard();deadPaneGuards.set(herd,deadPaneGuard);
 // `id` reaching this loop means THIS SAME fresh census still lists it as
 // dead (the guard's `observe` only returns ids present in the candidate
 // set it was just handed) — a pane that reappeared, or a newer lifecycle
 // that now corroborates it, simply never arrives here; see
 // `dead-pane-guard.ts`'s own doc comment for why that is enough.
 for(const id of deadPaneGuard.observe(deadLifecyclePaneIds.filter(owns),now())){
  let work=pending.get(id);
  if(!work){
   work=(async()=>{await herd.stop(id);await onStopped?.(id);})();
   pending.set(id,work);
  }
  try{await work;}catch(error){failures.push({id,stage:'stop',error});}
  finally{if(pending.get(id)===work)pending.delete(id);}
 }
 return {failures,running};
}
