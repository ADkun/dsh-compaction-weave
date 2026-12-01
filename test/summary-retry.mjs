import assert from 'node:assert/strict';
import {isOutputTokenTruncationError,summarizeWithChain} from '../lib/summary.js';
import {retryableSummaryError,waitForSummaryRetry} from '../lib/summary-retry.js';
import {WeaveCompactionEngine} from '../lib/engine.js';
const results=[];async function test(name,fn){try{await fn();results.push({name,pass:true});}catch(error){results.push({name,pass:false,error:error.message,stack:error.stack});}}
const err=(code,extras={})=>Object.assign(new Error(code),{code,...extras});
const timeout=()=>err('SUMMARY_TIMEOUT',{timeoutMs:5000});
function fixture(respond,options={}){
 const calls=[];const args={ctx:{llm:{async *stream(o){calls.push(o);const r=respond(calls.length,o);if(r instanceof Error)throw r;if(r==='partial-reset'){yield {type:'text-delta',text:'REJECTED_PARTIAL'};throw err('ECONNRESET');}yield {type:'text-delta',text:r};yield {type:'usage',usage:{inputTokens:12,outputTokens:3}};yield {type:'finish',kind:'stop'};}}},agent:{session:{id:'retry-fixture'}},input:{messages:[{role:'user',content:[{type:'text',text:'Stable source. Never change production data.'}]}]},chain:{targets:[{provider:'fixture',model:'test'}]},options:{maxTokens:1024,timeoutMs:5000,language:'en',retryDelayMs:0,...options},signal:new AbortController().signal};return {args,calls};
}
for(const code of ['SUMMARY_TIMEOUT','TIMEOUT','TRANSPORT','UND_ERR_BODY_TIMEOUT','ECONNRESET','EAI_AGAIN','EMPTY_SUMMARY'])await test(code+'-two-failures-then-success',async()=>{
 const f=fixture(n=>n<3?err(code,{timeoutMs:5000}):'accepted');const r=await summarizeWithChain(f.args);assert.equal(r.rawText,'accepted');assert.equal(f.calls.length,3);assert.equal(f.calls[0].maxTokens,1024);
});
for(const retryCount of [0,1,2,4])await test('configured-retry-count-'+retryCount,async()=>{
 const f=fixture(()=>timeout(),{retryCount});await assert.rejects(summarizeWithChain(f.args),e=>e.code==='SUMMARY_TIMEOUT'&&e.summaryAttempts===retryCount+1&&e.summaryAttemptLimit===retryCount+1&&e.summaryRetryExhausted);assert.equal(f.calls.length,retryCount+1);
});
await test('default-is-three-total-attempts',async()=>{const f=fixture(()=>err('ECONNRESET'));await assert.rejects(summarizeWithChain(f.args),e=>e.summaryAttempts===3);assert.equal(f.calls.length,3);});
await test('partial-response-not-merged-into-next-attempt',async()=>{const f=fixture(n=>n===1?'partial-reset':'accepted');const r=await summarizeWithChain(f.args);assert.equal(r.rawText,'accepted');assert.equal(f.calls.length,2);assert.deepEqual(f.calls[0].messages,f.calls[1].messages);});
await test('content-retry-keeps-source-prefix-and-supplies-repair-feedback',async()=>{
 const f=fixture(n=>n<3?'invalid':'accepted',{validate:r=>({ok:r.rawText==='accepted',code:'CONSTRAINT_LOST',message:'Retain production constraint',audit:{lost:[{seq:1,line:'Never change production data.',reason:'coverage'}]}})});
 const r=await summarizeWithChain(f.args);assert.equal(r.rawText,'accepted');assert.equal(f.calls.length,3);assert.deepEqual(f.calls[0].messages[0],f.calls[2].messages[0]);assert.match(JSON.stringify(f.calls[1].messages.at(-1)),/CONSTRAINT_LOST|Retain production constraint/);
});
await test('fallback-and-repair-share-one-attempt-limit',async()=>{const f=fixture(()=> 'invalid',{validate:()=>({ok:false,code:'CONSTRAINT_POLARITY_LOST',message:'opposite meaning'})});f.args.chain.targets.push({provider:'fallback',model:'test'});await assert.rejects(summarizeWithChain(f.args),e=>e.summaryAttempts===3);assert.deepEqual(f.calls.map(x=>x.provider),['fixture','fallback','fixture']);});
await test('zero-retries-disables-correction-too',async()=>{const f=fixture(()=> 'invalid',{retryCount:0,validate:()=>({ok:false,code:'CONSTRAINT_LOST'})});await assert.rejects(summarizeWithChain(f.args));assert.equal(f.calls.length,1);});
for(const status of [401,403,400,404,422])await test('http-'+status+'-does-not-retry',async()=>{const f=fixture(()=>err('HTTP_ERROR',{status}));await assert.rejects(summarizeWithChain(f.args));assert.equal(f.calls.length,1);});
for(const status of [408,429,502,503])await test('http-'+status+'-retries',async()=>{const f=fixture(n=>n===1?err('HTTP_ERROR',{status}):'accepted');assert.equal((await summarizeWithChain(f.args)).rawText,'accepted');assert.equal(f.calls.length,2);});
for(const callback of ['beforeRequest','afterRequest'])await test(callback+'-storage-error-never-retried',async()=>{const disk=err('ENOSPC');const f=fixture(()=> 'accepted',{[callback]:()=>{throw disk;}});await assert.rejects(summarizeWithChain(f.args),e=>e===disk);assert.equal(f.calls.length,callback==='beforeRequest'?0:1);});
await test('exhausted-persistent-budget-stops-before-a-new-provider-call',async()=>{const budget=err('CONTINUATION_CALL_BUDGET');const f=fixture(()=>timeout(),{beforeRequest:()=>{if(f.calls.length)throw budget;}});await assert.rejects(summarizeWithChain(f.args),e=>e===budget);assert.equal(f.calls.length,1);});
await test('cancellation-during-backoff-is-prompt-and-keeps-reason',async()=>{const controller=new AbortController(),cancel=err('ABORTED');const f=fixture(()=>err('ECONNRESET'),{retryDelayMs:30000});f.args.signal=controller.signal;const pending=summarizeWithChain(f.args);setTimeout(()=>controller.abort(cancel),15);const start=performance.now();await assert.rejects(pending,e=>e===cancel);assert.ok(performance.now()-start<1500);assert.equal(f.calls.length,1);});
await test('configured-delay-actually-separates-requests',async()=>{const times=[];const f=fixture(n=>{times.push(performance.now());return n===1?err('ECONNRESET'):'accepted';},{retryDelayMs:40});await summarizeWithChain(f.args);assert.ok(times[1]-times[0]>=30);});
await test('source-audit-unavailable-does-not-retry',async()=>{const f=fixture(()=> 'accepted',{validate:()=>{throw err('AUDIT_UNAVAILABLE');}});await assert.rejects(summarizeWithChain(f.args));assert.equal(f.calls.length,1);});
await test('exhausted-content-loop-cannot-start-an-outer-loop',async()=>{const f=fixture(()=>err('SUMMARY_STRUCTURE_INVALID'));let e;try{await summarizeWithChain(f.args);}catch(error){e=error;}assert.equal(f.calls.length,3);assert.equal(WeaveCompactionEngine.prototype._isRecoverable.call({},e),false);});
await test('max-tokens-exits-without-same-param-retry-and-stays-l6-recoverable',async()=>{const f=fixture(()=>err('MAX_TOKENS'));let e;try{await summarizeWithChain(f.args);}catch(error){e=error;}assert.equal(f.calls.length,1);assert.equal(e?.recoverable,true);assert.equal(e?.summaryRetryExhausted,false);assert.equal(WeaveCompactionEngine.prototype._isRecoverable.call({},e),true);});
await test('wrapped-network-error-classified',()=>assert.equal(retryableSummaryError(new Error('opaque',{cause:err('ECONNRESET')})),true));
await test('already-cancelled-delay-does-not-wait',async()=>{const reason=err('ABORTED');await assert.rejects(waitForSummaryRetry(30000,1,AbortSignal.abort(reason)),e=>e===reason);});
await test('wrapped-authentication-error-is-not-treated-as-network-retry',()=>assert.equal(retryableSummaryError(err('NETWORK_ERROR',{cause:err('HTTP_ERROR',{status:401})})),false));
await test('provider-aborted-stream-retries-without-caller-cancellation',async()=>{const f=fixture(n=>n===1?err('ABORTED'):'accepted');assert.equal((await summarizeWithChain(f.args)).rawText,'accepted');assert.equal(f.calls.length,2);});
for(const providerCode of ['TIMEOUT','TRANSPORT'])await test('actual-provider-'+providerCode+'-finish-retries-and-keeps-original-source',async()=>{const f=fixture(()=> 'accepted');let calls=0;f.args.ctx.llm.stream=async function*(o){f.calls.push(o);calls++;if(calls<3){yield {type:'finish',reason:{kind:'error',failure:{code:providerCode,message:providerCode==='TIMEOUT'?'Request timed out.':'Connection error.'}}};return;}yield {type:'text-delta',text:'accepted'};yield {type:'finish',reason:{kind:'stop'}};};assert.equal((await summarizeWithChain(f.args)).rawText,'accepted');assert.equal(calls,3);assert.deepEqual(f.calls[0].messages,f.calls[2].messages);});
await test('provider-timeout-exhaustion-is-bounded-and-visible',async()=>{const f=fixture(()=>err('TIMEOUT'));await assert.rejects(summarizeWithChain(f.args),e=>e.summaryAttempts===3&&e.summaryRetryExhausted&&e.cause?.code==='TIMEOUT');assert.equal(f.calls.length,3);});
await test('sdk-request-timeout-class-and-message-are-retryable',()=>{assert.equal(retryableSummaryError(Object.assign(new Error('Connection error'),{name:'APIConnectionTimeoutError'})),true);assert.equal(retryableSummaryError(new Error('Request timed out.')),true);assert.equal(retryableSummaryError(err('TIMEOUT',{status:401})),false);});
await test('b05-incomplete-max-tokens-thinking-starvation-mutates-effort-and-maxTokens-and-recovers',async()=>{
 const f=fixture(()=>'accepted',{maxTokens:8192,summaryReasoningEffort:'auto',primary:{provider:'fixture',model:'test',reasoningEffort:'low'}});
 f.args.ctx.llm.stream=async function*(o){
  f.calls.push(o);
  if(f.calls.length===1){
   yield {type:'reasoning-delta',text:'thinking'};
   yield {type:'finish',reason:{kind:'error',failure:{code:'INCOMPLETE',message:'max-tokens'}}};
   return;
  }
  yield {type:'text-delta',text:'accepted'};
  yield {type:'finish',reason:{kind:'stop'}};
 };
 const res=await summarizeWithChain(f.args);
 assert.equal(res.rawText,'accepted');
 assert.equal(res.maxTokens,16384);
 assert.equal(f.calls.length,2);
 assert.equal(f.calls[0].reasoningEffort,'low');
 assert.equal(f.calls[0].maxTokens,8192);
 assert.equal(f.calls[1].reasoningEffort,'none');
 assert.equal(f.calls[1].maxTokens,16384);
 assert.equal(f.args.options.maxTokens,8192);
});
await test('b05-persistent-incomplete-max-tokens-exhausts-mutation-and-stays-l6-recoverable',async()=>{
 const f=fixture(()=>'accepted',{maxTokens:8192,summaryReasoningEffort:'auto',primary:{provider:'fixture',model:'test',reasoningEffort:'low'}});
 f.args.ctx.llm.stream=async function*(o){
  f.calls.push(o);
  yield {type:'finish',reason:{kind:'error',failure:{code:'INCOMPLETE',message:'max-tokens'}}};
 };
 let e;try{await summarizeWithChain(f.args);}catch(error){e=error;}
 assert.equal(f.calls.length,3);
 assert.equal(f.calls[0].reasoningEffort,'low');
 assert.equal(f.calls[0].maxTokens,8192);
 assert.equal(f.calls[1].reasoningEffort,'none');
 assert.equal(f.calls[1].maxTokens,16384);
 assert.equal('reasoningEffort' in f.calls[2],false);
 assert.equal(f.calls[2].maxTokens,32768);
 assert.equal(e?.recoverable,true);
 assert.equal(e?.summaryRetryExhausted,false);
 assert.equal(WeaveCompactionEngine.prototype._isRecoverable.call({},e),true);
});
await test('b05-truncation-escalation-respects-model-maxOutputTokens-cap',async()=>{
 const f=fixture(()=>'accepted',{maxTokens:8192,summaryReasoningEffort:'auto',primary:{provider:'fixture',model:'test',reasoningEffort:'low'}});
 f.args.ctx.llm.resolveModelInfo=async()=>({id:'test',provider:'fixture',maxOutputTokens:12288,reasoning:{efforts:['low','none']}});
 f.args.ctx.llm.stream=async function*(o){
  f.calls.push(o);
  if(f.calls.length===1){
   yield {type:'finish',reason:{kind:'incomplete',failure:{code:'INCOMPLETE',message:'max-tokens'}}};
   return;
  }
  yield {type:'text-delta',text:'accepted'};
  yield {type:'finish',reason:{kind:'stop'}};
 };
 const res=await summarizeWithChain(f.args);
 assert.equal(res.rawText,'accepted');
 assert.equal(f.calls.length,2);
 assert.equal(f.calls[1].reasoningEffort,'none');
 assert.equal(f.calls[1].maxTokens,12288);
});
await test('non-truncation-incomplete-reasons-excluded-and-fail-without-retry',async()=>{
 assert.equal(isOutputTokenTruncationError(err('MAX_TOKENS')),true);
 assert.equal(isOutputTokenTruncationError(Object.assign(new Error('max-tokens'),{code:'INCOMPLETE'})),true);
 assert.equal(isOutputTokenTruncationError(Object.assign(new Error('max_output_tokens reached'),{code:'INCOMPLETE'})),true);
 assert.equal(isOutputTokenTruncationError(Object.assign(new Error('length'),{code:'INCOMPLETE'})),true);
 assert.equal(isOutputTokenTruncationError(Object.assign(new Error('content_filter'),{code:'INCOMPLETE'})),false);
 assert.equal(isOutputTokenTruncationError(Object.assign(new Error('safety'),{code:'INCOMPLETE'})),false);
 assert.equal(isOutputTokenTruncationError(Object.assign(new Error('refusal'),{code:'INCOMPLETE'})),false);
 assert.equal(isOutputTokenTruncationError(Object.assign(new Error('max-tokens'),{code:'INCOMPLETE',status:400})),false);
 const f=fixture(()=>'accepted',{maxTokens:8192,summaryReasoningEffort:'auto',primary:{provider:'fixture',model:'test',reasoningEffort:'low'}});
 f.args.ctx.llm.stream=async function*(o){
  f.calls.push(o);
  yield {type:'finish',reason:{kind:'error',failure:{code:'INCOMPLETE',message:'content_filter'}}};
 };
 let e;try{await summarizeWithChain(f.args);}catch(error){e=error;}
 assert.equal(f.calls.length,1);
 assert.equal(e?.recoverable,false);
 assert.equal(WeaveCompactionEngine.prototype._isRecoverable.call({},e),false);
});
console.log(JSON.stringify({passed:results.filter(x=>x.pass).length,failed:results.filter(x=>!x.pass).length,results},null,2));if(results.some(x=>!x.pass))process.exitCode=1;
