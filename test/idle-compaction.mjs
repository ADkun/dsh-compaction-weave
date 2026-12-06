import assert from 'node:assert/strict';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {idleResumeDue} from '../lib/idle-compaction.js';
import {WeaveCompactionEngine} from '../lib/engine.js';
import {resolveConfig} from '../lib/config.js';

const rows=[];
async function test(name,fn){try{await fn();rows.push({name,pass:true});}catch(error){rows.push({name,pass:false,error:error.message,stack:error.stack});}}
const MINUTE=60000, now=100*MINUTE;
const input={id:'new-user',role:'user',source:{kind:'user'},content:[{type:'text',text:'Continue with the current file.'}]};
const event=(type,time,data={})=>({type,time,data});
const user=(time,id='old-user',kind='user')=>event('user/message',time,{id,role:'user',source:{kind},content:[{type:'text',text:'Earlier instruction.'}]});
const assistant=time=>event('assistant/message',time,{message:{id:'reply',role:'assistant',source:{kind:'model'},content:[{type:'text',text:'Earlier response.'}]}});
const arrival=(time,messages=[input])=>event('agent/inbox/spliced',time,{target:'next-turn',start:0,inserted:messages});
const stepInject=(time,messages=[input])=>event('agent/inbox/spliced',time,{target:'next-step',start:0,inserted:messages});
function session(events){
  const log=events.map((e,seq)=>({...e,seq}));
  return {id:'idle-fixture',seq:log.length,eventAt:seq=>log[seq],surface:{nodes:log.filter(e=>e.type.endsWith('/message')).map(e=>e.seq)}};
}
const resumed=(last=now-31*MINUTE)=>session([user(last-10),assistant(last),event('turn/end',last+1),arrival(now),event('turn/start',now,{turn:2})]);

await test('strict-threshold-and-disabled',()=>{
  assert.equal(idleResumeDue(resumed(),[input],0,now),null);
  assert.equal(idleResumeDue(resumed(now-30*MINUTE),[input],30,now),null);
  assert.equal(idleResumeDue(resumed(now-29*MINUTE),[input],30,now),null);
  assert.equal(idleResumeDue(resumed(),[input],30,now).elapsedMs,31*MINUTE);
});
await test('turn-sources-are-structural-not-kind',()=>{
  // Turn detection stays structural ("delivered via next-turn", not a kind
  // allowlist). Real user sources fold with no opt-in; non-user sources are the
  // same structural signal but gated behind idleNonUserMicrocompact, and behave
  // identically once that opt-in is enabled.
  for(const kind of ['user',undefined]){
    const src=kind===undefined?undefined:{kind};
    assert.equal(idleResumeDue(resumed(),[{...input,source:src}],30,now).elapsedMs,31*MINUTE,(kind??'undefined')+' (real user) via next-turn opens a turn');
  }
  for(const kind of ['agent-message','team-message','schedule','wechat','plugin:foo','some-custom']){
    assert.equal(idleResumeDue(resumed(),[{...input,source:{kind}}],30,now),null,kind+' is opt-in, disabled by default');
    assert.equal(idleResumeDue(resumed(),[{...input,source:{kind}}],30,now,{allowNonUser:true}).elapsedMs,31*MINUTE,kind+' via next-turn opens a turn once opted in');
  }
});
await test('next-step-injection-does-not-open-a-turn',()=>{
  // Same kind as an agent-message turn, but inserted into next-step (steer/inject
  // mid-turn). Structurally it is not a turn opener, so it must not fold.
  const s=session([user(now-90*MINUTE),assistant(now-89*MINUTE),event('turn/end',now-89*MINUTE+1),stepInject(now),event('turn/start',now)]);
  assert.equal(idleResumeDue(s,[{...input,source:{kind:'agent-message'}}],30,now,{allowNonUser:true}),null);
});
await test('turn-trigger-within-threshold-does-not-fire',()=>{
  for(const kind of ['user','agent-message','schedule']){
    assert.equal(idleResumeDue(resumed(now-29*MINUTE),[{...input,source:{kind}}],30,now,{allowNonUser:true}),null,kind+' within threshold must not fold');
  }
});
await test('turn-trigger-still-rejects-non-instruction-content',()=>{
  for(const kind of ['user','agent-message','schedule']){
    assert.equal(idleResumeDue(resumed(),[{...input,source:{kind},content:[{type:'text',text:'<system-reminder>note</system-reminder>'}]}],30,now,{allowNonUser:true}),null,kind+' reminder-only');
    assert.equal(idleResumeDue(resumed(),[{...input,source:{kind},externalFold:true}],30,now,{allowNonUser:true}),null,kind+' externalFold');
    assert.equal(idleResumeDue(resumed(),[{...input,source:{kind},content:[{type:'text',text:'=== 长期记忆 ===\n一些记忆内容'}]}],30,now,{allowNonUser:true}),null,kind+' reference-prefix-only');
    assert.equal(idleResumeDue(resumed(),[{...input,role:'tool',source:{kind}}],30,now,{allowNonUser:true}),null,kind+' wrong role');
  }
});
await test('runtime-context-payload-alone-does-not-fold',()=>{
  // A runtime-context block never rides next-turn; without a next-turn insert it
  // is not a turn trigger even though its payload content looks like plain text.
  const s=session([user(now-90*MINUTE),assistant(now-89*MINUTE),event('turn/end',now-89*MINUTE+1),event('turn/start',now)]);
  assert.equal(idleResumeDue(s,[{id:'rctx',role:'user',source:{kind:'runtime-context'},content:[{type:'text',text:'system context'}]}],30,now),null);
});
await test('next-step-only-turn-does-not-trigger-idle',()=>{
  // S2 Deliberate boundary (NOT a bug): a turn opened only by a next-step
  // steer/inject — e.g. an idle mode:'steer' wakeup — has no next-turn insert,
  // so even with a real >threshold gap since last activity it must NOT fold.
  const s=session([user(now-90*MINUTE),assistant(now-89*MINUTE),event('turn/end',now-89*MINUTE+1),stepInject(now),event('turn/start',now)]);
  assert.equal(idleResumeDue(s,[{...input,source:{kind:'user'}}],30,now),null);
});
await test('canceled-next-turn-insert-never-qualifies',()=>{
  // A next-turn splice whose outcome is 'canceled' delivered nothing; even for a
  // real user message it must not anchor an idle turn.
  const s=session([user(now-32*MINUTE),assistant(now-31*MINUTE),event('turn/end',now-31*MINUTE+1),
    event('agent/inbox/spliced',now,{target:'next-turn',outcome:'canceled',start:0,inserted:[input]}),event('turn/start',now)]);
  assert.equal(idleResumeDue(s,[input],30,now),null);
  // A normal (outcome undefined) delivery still qualifies.
  const ok=session([user(now-32*MINUTE),assistant(now-31*MINUTE),event('turn/end',now-31*MINUTE+1),arrival(now),event('turn/start',now)]);
  assert.equal(idleResumeDue(ok,[input],30,now).elapsedMs,31*MINUTE);
});
await test('passive-and-retry-kinds-are-never-candidates',()=>{
  // Internal/passive kinds never count as a conversational arrival, even when a
  // host routes them through next-turn with the non-user opt-in enabled.
  for(const kind of ['retry','compact-checkpoint','runtime-context','plan-mode','skill-catalog','model-selection']){
    const m={...input,source:{kind}};
    const s=session([user(now-90*MINUTE),assistant(now-89*MINUTE),event('turn/end',now-89*MINUTE+1),arrival(now,[m]),event('turn/start',now)]);
    assert.equal(idleResumeDue(s,[m],30,now,{allowNonUser:true}),null,kind+' must be excluded from candidates');
  }
});
await test('mixed-user-and-nonuser-batch-is-a-human-cold-resume',()=>{
  // Guardrail A: a batch with any real user message is treated as human; it folds
  // with no opt-in and arrivedAt is the earliest arrival across the whole batch.
  const u={...input,id:'real',source:{kind:'user'}};
  const b={...input,id:'bot',source:{kind:'agent-message'}};
  const s=session([user(now-32*MINUTE),assistant(now-31*MINUTE),event('turn/end',now-31*MINUTE+1),arrival(now,[u,b]),event('turn/start',now)]);
  const due=idleResumeDue(s,[u,b],30,now);
  assert.ok(due,'mixed batch with a real user message folds without opt-in');
  assert.equal(due.nonUser,false);
  assert.equal(due.elapsedMs,31*MINUTE);
});
await test('earlier-splice-of-same-id-caps-arrival-against-requeue',()=>{
  // Guardrail B: an earlier next-step splice of the same id caps arrivedAt at its
  // original insert time, so a later next-turn requeue cannot forge a wider gap.
  const s=session([user(0),assistant(10*MINUTE),event('turn/end',10*MINUTE+1),
    stepInject(20*MINUTE,[input]),arrival(now,[input]),event('turn/start',now)]);
  assert.equal(idleResumeDue(s,[input],30,now),null,'earliest splice 20m - last activity 10m = 10m gap must not fold');
});
await test('non-user-cold-resume-is-opt-in',()=>{
  const m={...input,id:'bot',source:{kind:'agent-message'}};
  const s=session([user(now-90*MINUTE),assistant(now-89*MINUTE),event('turn/end',now-89*MINUTE+1),arrival(now,[m]),event('turn/start',now)]);
  assert.equal(idleResumeDue(s,[m],30,now),null,'disabled by default');
  assert.equal(idleResumeDue(s,[m],30,now,{allowNonUser:true}).nonUser,true,'opted in: non-user fold');
});
await test('new-conversation-never-compacts',()=>{
  assert.equal(idleResumeDue(session([arrival(now),event('turn/start',now)]),[input],30,now),null);
});
await test('missing-or-invalid-arrival-does-not-guess-from-wall-clock',()=>{
  for(const time of [undefined,null,'2000',NaN,Infinity,-1,now+1]){
    assert.equal(idleResumeDue(session([assistant(0),arrival(time),event('turn/start',now)]),[input],30,now),null);
  }
  assert.equal(idleResumeDue(session([assistant(0),event('turn/start',now)]),[input],30,now),null);
  assert.equal(idleResumeDue(resumed(),[{...input,id:undefined}],30,now),null);
});
await test('last-assistant-and-tool-time-reset-conversation-gap',()=>{
  for(const type of ['assistant/message','tool/result','tool/call']){
    const s=session([user(now-60*MINUTE),event(type,now-MINUTE),arrival(now),event('turn/start',now)]);
    assert.equal(idleResumeDue(s,[input],30,now),null);
  }
});
await test('first-step-only-and-no-open-turn',()=>{
  for(const tail of ['step/start','assistant/message','tool/result','tool/call','turn/end']){
    const s=session([user(0),event('turn/start',MINUTE),event(tail,2*MINUTE),arrival(now)]);
    assert.equal(idleResumeDue(s,[input],30,now),null);
  }
  assert.equal(idleResumeDue(session([user(0),arrival(now)]),[input],30,now),null);
});
await test('startup-reminders-and-model-selection-do-not-refresh-clock',()=>{
  const s=session([user(0),assistant(MINUTE),event('session/end-seed',now),user(now,'reminder','time-context'),event('model/selected',now),arrival(now),event('turn/start',now)]);
  assert.equal(idleResumeDue(s,[input],30,now).lastActivityAt,MINUTE);
});
await test('invalid-last-activity-does-not-fall-back-to-older-time',()=>{
  for(const t of [undefined,null,'2000',NaN,Infinity,-1,now+1]){
    const s=session([user(0),assistant(t),arrival(now),event('turn/start',now)]);
    assert.equal(idleResumeDue(s,[input],30,now),null);
  }
});
await test('time-spent-waiting-in-inbox-does-not-trigger',()=>{
  const s=session([assistant(MINUTE),arrival(2*MINUTE),event('turn/start',now)]);
  assert.equal(idleResumeDue(s,[input],30,now),null);
  const queuedWhileBusy=session([user(0),arrival(2*MINUTE),assistant(3*MINUTE),event('turn/end',4*MINUTE),event('turn/start',now)]);
  assert.equal(idleResumeDue(queuedWhileBusy,[input],30,now),null);
});
await test('requeue-keeps-original-arrival-time-across-failed-turns',()=>{
  const s=session([assistant(MINUTE),arrival(2*MINUTE),event('turn/start',2*MINUTE),
    event('agent/inbox/spliced',2*MINUTE,{target:'next-turn',start:0,removedCount:1,inserted:[]}),
    arrival(50*MINUTE),event('turn/end',50*MINUTE),event('turn/start',now)]);
  assert.equal(idleResumeDue(s,[input],30,now),null);
});
await test('earliest-input-in-a-batch-bounds-idle-time',()=>{
  const other={...input,id:'other'};
  const s=session([assistant(MINUTE),arrival(2*MINUTE,[input]),arrival(now,[other]),event('turn/start',now)]);
  assert.equal(idleResumeDue(s,[input,other],30,now),null);
});
await test('successful-compaction-without-new-work-is-not-repeated',()=>{
  const events=[user(0),event('compaction/end',2*MINUTE,{compactionId:'weave-previous'}),arrival(now),event('turn/start',now)];
  assert.equal(idleResumeDue(session(events),[input],30,now),null);
  events[1].data.error='failed';assert.ok(idleResumeDue(session(events),[input],30,now));
  events[1].data.error=undefined;events.splice(2,0,assistant(3*MINUTE));assert.ok(idleResumeDue(session(events),[input],30,now));
});
await test('partial-compaction-does-not-hide-a-later-failure',()=>{
  const s=session([user(0),event('compaction/end',MINUTE),event('compaction/end',2*MINUTE,{error:'failed second chunk'}),arrival(now),event('turn/start',now)]);
  assert.ok(idleResumeDue(s,[input],30,now));
});
await test('reopened-session-has-the-same-decision-without-process-state',()=>{
  const a=resumed(), b=session(Array.from({length:a.seq},(_,i)=>JSON.parse(JSON.stringify(a.eventAt(i)))));
  assert.deepEqual(idleResumeDue(a,[input],30,now),idleResumeDue(b,[input],30,now));
});
await test('recent-and-exact-threshold-history-stop-at-latest-activity',()=>{
  for(const gap of [MINUTE,30*MINUTE]){
    const s=session([...Array.from({length:10000},()=>assistant(0)),assistant(now-gap),event('turn/end',now-gap),arrival(now),event('turn/start',now)]);
    let reads=0;const read=s.eventAt;s.eventAt=seq=>{reads++;return read(seq);};
    assert.equal(idleResumeDue(s,[input],30,now),null);assert.equal(reads,4);
  }
});
await test('expired-latest-arrival-still-checks-original-requeue-time',()=>{
  const s=session([assistant(MINUTE),arrival(2*MINUTE),event('turn/start',2*MINUTE),event('turn/end',3*MINUTE),arrival(now),event('turn/start',now)]);
  assert.equal(idleResumeDue(s,[input],30,now),null);
});
await test('short-gap-does-not-require-old-missing-arrivals-to-prove-no-trigger',()=>{
  const other={...input,id:'not-found'},s=session([assistant(now-MINUTE),arrival(now),event('turn/start',now)]);
  assert.equal(idleResumeDue(s,[input,other],30,now),null);
});

async function fixture({auto=false,minutes=30,kind='user',nonUserOptIn=false}={}){
  const hooks=new Map(),ctx={provide(){},on:(name,fn)=>hooks.set(name,fn),logger:{info(){},warn(){}}};
  const engine=new WeaveCompactionEngine(ctx,{...resolveConfig({auto,archiveDir:join(await mkdtemp(join(tmpdir(),'weave-idle-')),'archive')}).config,idleCompactionMinutes:minutes,idleNonUserMicrocompact:nonUserOptIn});
  const msg=kind==='user'?input:{...input,source:{kind}};
  const t=Date.now(),s=session([user(t-32*MINUTE),assistant(t-31*MINUTE),arrival(t,[msg]),event('turn/start',t,{turn:2})]);
  const inbox={nextStep:[],nextTurn:[],prepend(target,message){assert.equal(target,'next-step');this.nextStep.unshift(message);}};
  const agent={session:s,inbox},controller=new AbortController(),calls=[];
  engine.recoverPending=async()=>({recovered:0});
  engine._guardRequestBudget=async()=>calls.push('guard');
  engine.compactIfNeeded=async()=>{calls.push('pressure');return null;};
  engine._compactManual=async(...args)=>{calls.push('idle');assert.equal(args[4],true);assert.deepEqual(args[5],{idle:true});return {compactionId:'test'};};
  return {engine,agent,controller,calls,async call(messages=[msg]){return hooks.get('agent/pre-step')({agent,signal:controller.signal,messages},async()=>{calls.push('main');return {kind:'enter'};});}};
}
await test('idle-independent-of-pressure-auto-and-awaited-before-main',async()=>{
  const f=await fixture();let release;
  f.engine._compactManual=async()=>{f.calls.push('idle-start');await new Promise(r=>release=r);f.calls.push('idle-end');return {compactionId:'test'};};
  const pending=f.call();await new Promise(r=>setTimeout(r,10));assert.deepEqual(f.calls,['idle-start']);release();await pending;
  assert.deepEqual(f.calls,['idle-start','idle-end','guard','main']);
});
await test('pressure-can-still-run-after-idle',async()=>{
  const f=await fixture({auto:true});await f.call();assert.deepEqual(f.calls,['idle','pressure','guard','main']);
});
await test('disabled-idle-preserves-old-hook-behavior',async()=>{
  const f=await fixture({minutes:0});await f.call();assert.deepEqual(f.calls,['main']);
});
await test('non-user-cold-resume-runs-only-zero-llm',async()=>{
  // Opt-in off (default): a non-user next-turn does not fold at all.
  const off=await fixture({kind:'agent-message',nonUserOptIn:false});
  await off.call();assert.deepEqual(off.calls,['main'],'non-user disabled: no idle compaction');
  // Opt-in on: only the 0-LLM microcompact branch runs; contextCollapse (Tier 2)
  // and the full LLM idle summary (Tier 3) are never reached.
  const on=await fixture({kind:'agent-message',nonUserOptIn:true});
  let collapse=0;on.engine._runContextCollapse=async()=>{collapse+=1;return null;};
  await on.call();
  assert.equal(collapse,0,'contextCollapse skipped for non-user');
  assert.ok(!on.calls.includes('idle'),'full LLM idle summary skipped for non-user');
  assert.deepEqual(on.calls,['guard','main'],'non-user runs microcompact path only, then proceeds');
  // Control: a real user cold resume is unchanged and still reaches the LLM idle summary.
  const real=await fixture({kind:'user'});
  await real.call();assert.ok(real.calls.includes('idle'),'real user still runs the full idle summary');
});
await test('idle-failure-blocks-and-restores-input-once-in-order',async()=>{
  const f=await fixture(),second={...input,id:'second'};f.engine._compactManual=async()=>{throw Object.assign(new Error('bad summary'),{code:'CONSTRAINT_LOST'});};
  const old=f.agent.session;
  f.agent.session=session([...Array.from({length:old.seq-1},(_,i)=>old.eventAt(i)),arrival(Date.now(),[second]),old.eventAt(old.seq-1)]);
  await assert.rejects(f.call([input,second]),e=>e.code==='COMPACTION_AUTOMATIC_BLOCKED');
  await assert.rejects(f.call([input,second]));assert.deepEqual(f.agent.inbox.nextStep,[input,second]);assert.deepEqual(f.calls,[]);
});
await test('idle-cancellation-keeps-claimed-input-and-does-not-count-as-failure',async()=>{
  const f=await fixture(),error=Object.assign(new Error('cancelled'),{name:'AbortError'});
  f.engine._compactManual=async()=>{f.controller.abort(error);throw error;};
  await assert.rejects(f.call(),e=>e===error);assert.deepEqual(f.agent.inbox.nextStep,[input]);assert.equal(f.engine._failures.get(f.agent.session.id)??0,0);assert.deepEqual(f.calls,[]);
});
await test('cancellation-after-compaction-during-budget-check-retains-input',async()=>{
  const f=await fixture(),error=Object.assign(new Error('cancel at request gate'),{name:'AbortError'});
  f.engine._guardRequestBudget=async()=>{f.controller.abort(error);throw error;};
  await assert.rejects(f.call(),e=>e===error);assert.deepEqual(f.agent.inbox.nextStep,[input]);assert.deepEqual(f.calls,['idle']);
});
await test('silent-cancellation-during-final-check-cannot-enter-main',async()=>{
  const f=await fixture(),error=Object.assign(new Error('cancel at request gate'),{name:'AbortError'});
  f.engine._guardRequestBudget=async()=>{f.controller.abort(error);};
  await assert.rejects(f.call(),e=>e===error);assert.deepEqual(f.agent.inbox.nextStep,[input]);assert.deepEqual(f.calls,['idle']);
});
await test('idle-honors-persisted-breaker-without-new-summary-call',async()=>{
  const f=await fixture();f.engine.sessionState.update(f.agent.session.id,s=>({...s,failures:3,stopped:true}));
  await f.call();assert.deepEqual(f.calls,['guard','main']);assert.equal(f.agent.inbox.nextStep.length,0);
});
await test('no-shrinkable-history-allows-main-after-budget-check',async()=>{
  const f=await fixture();f.engine._compactManual=async()=>null;await f.call();assert.deepEqual(f.calls,['guard','main']);
});
console.log(JSON.stringify({passed:rows.filter(r=>r.pass).length,failed:rows.filter(r=>!r.pass).length,results:rows},null,2));
if(rows.some(r=>!r.pass))process.exitCode=1;
