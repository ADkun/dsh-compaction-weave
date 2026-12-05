import {collectWorkReport, renderWorkReport} from './work-report.js';
// Keep committed working notes byte-for-byte and compact only subsequent old
// work, provided it can free enough space. Real capacity and revised requirements
// always take priority over cache reuse. No provider cache hit is assumed here.
import {selectCompactableRange,toolPairingBalancedBefore,collectInstructionMessages,selectSessionMemory} from './region.js';
import { resolveEffectivePreserveUserTokens, resolveMaxSingleQuoteTokens, resolvePreserveQuoteByteLimits } from './config.js';
import { estimateHostHeuristicMessage, approxTokens } from './meter.js';
import {planContinuationMemory,residentConstraints} from './continuation.js';
import { collectProgressFacts, renderProgressFacts } from './progress-facts.js';
import { CHECKPOINT_PREAMBLE, SUMMARY_TARGET_CHARS, detectLanguage } from './prompt.js';
import {traceStageSync} from './stage-trace.js';

function estimateSummaryProseTokens(session, spanSeqs, policy) {
  const cap = Number.isFinite(policy?.maxTokens) && policy.maxTokens > 0 ? policy.maxTokens : 8192;
  let lang = policy?.language === 'zh' || policy?.language === 'en' ? policy.language : 'auto';
  if (lang === 'auto') {
    let sample = '';
    const step = Math.max(1, Math.floor(spanSeqs.length / 6));
    for (let i = 0; i < spanSeqs.length && sample.length < 1200; i += step) {
      const msg = session.deriveEventMessage?.(session.eventAt?.(spanSeqs[i]));
      const text = Array.isArray(msg?.content)
        ? msg.content.filter((b) => b?.type === 'text').map((b) => b.text).join(' ')
        : (typeof msg?.content === 'string' ? msg.content : '');
      if (text) sample += text.slice(0, 300);
    }
    lang = detectLanguage(sample);
  }
  if (lang === 'zh') {
    const cjkWeight =
      typeof policy?.summaryCjkTokensPerChar === 'number' && Number.isFinite(policy.summaryCjkTokensPerChar)
        ? policy.summaryCjkTokensPerChar
        : 0.75;
    return Math.min(cap, Math.max(1000, Math.ceil(SUMMARY_TARGET_CHARS * cjkWeight)));
  }
  return Math.min(cap, Math.max(750, Math.ceil((SUMMARY_TARGET_CHARS / 3.2) * 1.25)));
}

export function estimateDynamicCheckpointComponents(session, spanSeqs, policy, reportTokens, precomputedSelection = null, spec = null) {
  const cap = Number.isFinite(policy?.maxTokens) && policy.maxTokens > 0 ? policy.maxTokens : 8192;
  const estimatedProseTokens = Math.min(cap, estimateSummaryProseTokens(session, spanSeqs, policy) + 400);
  const preambleTokens = approxTokens(CHECKPOINT_PREAMBLE) + 120;
  const effectivePreserveTokens = resolveEffectivePreserveUserTokens({ policy, spec });
  const maxSingleQuoteTokens = resolveMaxSingleQuoteTokens({ policy, effectivePreserveTokens });
  const { maxBytes: preserveMaxBytes, maxSingleQuoteBytes } = resolvePreserveQuoteByteLimits({ policy, effectivePreserveTokens });
  let preservedTokens = 0;
  let memSel = precomputedSelection;
  if (!memSel) {
    try {
      memSel = selectSessionMemory(session, spanSeqs, {
        maxMessages: policy?.preserveRecentMessages,
        maxTokens: effectivePreserveTokens,
        ...(Number.isFinite(preserveMaxBytes) ? { maxBytes: preserveMaxBytes } : {}),
        ...(Number.isFinite(maxSingleQuoteTokens) ? { maxSingleQuoteTokens } : {}),
        ...(Number.isFinite(maxSingleQuoteBytes) ? { maxSingleQuoteBytes } : {}),
        approxTokens,
      });
    } catch {
      preservedTokens = effectivePreserveTokens;
    }
  }
  if (memSel) {
    for (const item of memSel?.preserved ?? []) {
      preservedTokens += approxTokens(item?.text ?? '') + 24;
    }
  }
  let progressTokens = 0;
  try {
    const progressFacts = collectProgressFacts(session, spanSeqs);
    const progressText = progressFacts?.facts?.length ? renderProgressFacts(progressFacts) : '';
    progressTokens = progressText ? approxTokens(progressText) : 0;
  } catch {
    progressTokens = 120;
  }
  const deterministicRequiredTokens = preambleTokens + preservedTokens + progressTokens + (reportTokens || 0);
  // Optional tails (up to 24KiB file reinjection / disk-liveness notices) can be shed locally
  // against localCheckpointBudgetTokens, so mandatory floor stays deterministic-only.
  const optionalTailFloorTokens = 0;
  const expectedCheckpoint = estimatedProseTokens + deterministicRequiredTokens + optionalTailFloorTokens;
  return {
    expectedCheckpoint,
    estimatedProseTokens,
    deterministicRequiredTokens,
    optionalTailFloorTokens,
  };
}

export function estimateOpenTurnCheckpointMargin(policy, spec = null) {
  const cap = Number.isFinite(policy?.maxTokens) && policy.maxTokens > 0 ? policy.maxTokens : 8192;
  const effectivePreserve = resolveEffectivePreserveUserTokens({ policy, spec });
  const threshold = Number.isFinite(spec?.thresholdTokens) && spec.thresholdTokens > 0 ? spec.thresholdTokens : 24000;
  const proseEst = Math.min(cap, Math.max(1000, Math.min(2800, Math.floor(threshold * 0.12))));
  const preambleEst = approxTokens(CHECKPOINT_PREAMBLE) + 120;
  return proseEst + preambleEst + effectivePreserve;
}

export function selectCachePreservingRange(session, measurement, retainTokens, policy, targetTokens, {continuation=false, dynamicEstimate=false, spec=null, protectOpenTurn=true} = {}) {
  if(policy.cachePreservePrefix===false)return null;
  const nodes=session.surface?.nodes??[];
  const traceOutcome = {
    estimateMode: dynamicEstimate === true ? 'dynamic' : 'fixed',
  };
  return traceStageSync(
    'selectCachePreservingRange',
    { surfaceLen: nodes.length, continuation: Boolean(continuation), estimateMode: traceOutcome.estimateMode },
    () => {
      const maxCheckpoints = policy.cacheMaxCheckpoints ?? 4;
      const checkpoints=nodes.map((seq,index)=>({seq,index,event:session.eventAt(seq)})).filter(n=>n.event?.data?.source?.kind==='compact-checkpoint');
      if(!checkpoints.length){
        traceOutcome.reason = 'no-checkpoint';
        traceOutcome.checkpoints = 0;
        return null;
      }
      if(checkpoints.length>=maxCheckpoints){
        traceOutcome.reason = 'checkpoint-cap';
        traceOutcome.checkpoints = checkpoints.length;
        traceOutcome.limit = maxCheckpoints;
        return null;
      }
      const firstIndex=checkpoints.at(-1).index+1;
      const base=selectCompactableRange(session,measurement,retainTokens,{
        protectOpenTurn: protectOpenTurn === true && !continuation,
        minStartIdx: firstIndex,
        currentTotalTokens: measurement?.totalTokens,
        targetTokens,
        minimumReductionRatio: policy?.minimumReductionRatio,
        estimatedCheckpointMargin: estimateOpenTurnCheckpointMargin(policy, spec),
      });
      if(!base){
        traceOutcome.reason = 'no-base-range';
        traceOutcome.checkpoints = checkpoints.length;
        return null;
      }
      const endIndex=nodes.indexOf(base.end);
      if(firstIndex>endIndex){
        traceOutcome.reason = 'no-post-checkpoint-span';
        return null;
      }
      const cost=new Map(measurement.pricedBySeq??[]);
      for(const item of measurement.nodes??[])if(typeof item==='object'&&Number.isFinite(item.tokens??item.heuristicTokens))cost.set(item.seq,item.tokens??item.heuristicTokens);
      const tokens=seq=>cost.get(seq)??estimateHostHeuristicMessage(session.deriveEventMessage(session.eventAt(seq)));
      const latestReport=collectWorkReport(session,nodes.slice(firstIndex,endIndex+1));
      // This interval follows the LAST checkpoint, so any report is a direct
      // assistant event. It costs nothing when it remains in the untouched prefix.
      const reportIndex=latestReport?nodes.indexOf(latestReport.seq,firstIndex):-1;
      const reportTokens=latestReport?approxTokens(renderWorkReport(latestReport)):0;
      const useDynamic = dynamicEstimate === true && !continuation;
      const effectivePreserveTokens = resolveEffectivePreserveUserTokens({ policy, spec });
      const baseCheckpoint=(policy.maxTokens??8192)+effectivePreserveTokens;
      const dynamicCap = Number.isFinite(policy?.maxTokens) && policy.maxTokens > 0 ? policy.maxTokens : 8192;
      const minDynamicFloor = useDynamic ? Math.min(dynamicCap, estimateSummaryProseTokens(session, nodes.slice(firstIndex, endIndex + 1), policy) + 400) + approxTokens(CHECKPOINT_PREAMBLE) + 120 : baseCheckpoint;
      const savingNeeded=Math.max(policy.cacheMinSavingsTokens??4096,Number.isFinite(targetTokens)?measurement.totalTokens-targetTokens:measurement.totalTokens*(policy.minimumReductionRatio??0.2));
      if(!toolPairingBalancedBefore(session,nodes[firstIndex])){
        let postCheckpointAvailable = 0;
        for(let i=firstIndex;i<=endIndex;i++) postCheckpointAvailable += tokens(nodes[i]);
        const expected = useDynamic
          ? estimateDynamicCheckpointComponents(session, nodes.slice(firstIndex, endIndex + 1), policy, latestReport ? reportTokens : 0, null, spec).expectedCheckpoint
          : baseCheckpoint + (latestReport ? reportTokens : 0);
        traceOutcome.reason = 'unbalanced';
        traceOutcome.candidateTokens = Math.round(postCheckpointAvailable);
        traceOutcome.expectedCheckpointTokens = Math.round(expected);
        traceOutcome.savingNeededTokens = Math.round(savingNeeded);
        return null;
      }
      let selection;
      const globalSelection=()=>selection??=(selectSessionMemory(session,nodes,{maxMessages:Infinity,maxTokens:Infinity}));
      const requirements=continuation?new Map(residentConstraints(globalSelection().active,session).map(m=>[m.seq,m])):null;
      const included=[];
      let available=0,footprint=null,footprintDirty=true,latestAllowed=endIndex,conflictsChecked=false;
      let lastExpectedCheckpoint = useDynamic ? minDynamicFloor : baseCheckpoint;
      let lastDynamicMeta = null;
      let sawUnbalancedWithEnoughSaving = false;
      let sawInsufficientSaving = false;
      let sawRetiredTightened = false;
      for(let index=endIndex;index>=firstIndex;index--){
        available+=tokens(nodes[index]);
        if(requirements?.has(nodes[index])){included.push(requirements.get(nodes[index]));footprintDirty=true;}
        if(index===reportIndex)footprintDirty=true;
        const report=index<=reportIndex?latestReport:null;
        const currentReportTokens = report ? reportTokens : 0;
        let expectedCheckpoint= (useDynamic ? minDynamicFloor : baseCheckpoint) + currentReportTokens;
        if(index>latestAllowed){
          sawRetiredTightened = true;
          lastExpectedCheckpoint = expectedCheckpoint;
          continue;
        }
        if(available-expectedCheckpoint<savingNeeded){
          sawInsufficientSaving = true;
          lastExpectedCheckpoint = expectedCheckpoint;
          continue;
        }
        if(!toolPairingBalancedBefore(session,nodes[index])){
          sawUnbalancedWithEnoughSaving = true;
          lastExpectedCheckpoint = expectedCheckpoint;
          continue;
        }
        if(useDynamic){
          const dyn = estimateDynamicCheckpointComponents(session, nodes.slice(index, endIndex + 1), policy, currentReportTokens, null, spec);
          expectedCheckpoint = dyn.expectedCheckpoint;
          lastDynamicMeta = dyn;
          lastExpectedCheckpoint = expectedCheckpoint;
          if(available-expectedCheckpoint<savingNeeded){
            sawInsufficientSaving = true;
            continue;
          }
        } else {
          lastExpectedCheckpoint = expectedCheckpoint;
        }
        if(continuation){
          try{
            if(footprintDirty){footprint=planContinuationMemory([...included].reverse(),policy,{workReport:report});footprintDirty=false;}
            expectedCheckpoint=Math.max(expectedCheckpoint,footprint.reservedTokens);
            lastExpectedCheckpoint = expectedCheckpoint;
          }catch(error){
            // Earlier starts only add active source requirements (and possibly the
            // latest report), so an already oversized envelope cannot shrink again.
            if(error.code==='CONTINUATION_REQUIREMENTS_TOO_LARGE'){
              traceOutcome.reason = 'continuation-envelope';
              traceOutcome.candidateTokens = Math.round(available);
              traceOutcome.expectedCheckpointTokens = Math.round(expectedCheckpoint);
              traceOutcome.savingNeededTokens = Math.round(savingNeeded);
              return null;
            }
            throw error;
          }
          if(available-expectedCheckpoint<savingNeeded){
            sawInsufficientSaving = true;
            continue;
          }
        }
        if(!conflictsChecked){
          const prefixSources=new Set(collectInstructionMessages(session,nodes.slice(0,index)).map(m=>m.seq));
          const retired=globalSelection().decisions.filter(d=>['cancelled','superseded'].includes(d.reason)&&prefixSources.has(d.seq));
          const positions=new Map(nodes.map((seq,position)=>[seq,position]));
          for(const decision of retired){
            const position=positions.get(decision.seq);
            // A retired source carried by an older checkpoint requires a merge.
            if(position===undefined||position<firstIndex){
              traceOutcome.reason = 'retired-prefix';
              traceOutcome.candidateTokens = Math.round(available);
              traceOutcome.expectedCheckpointTokens = Math.round(expectedCheckpoint);
              traceOutcome.savingNeededTokens = Math.round(savingNeeded);
              return null;
            }
            latestAllowed=Math.min(latestAllowed,position);
          }
          conflictsChecked=true;
          // A revision within new work only needs to include its old source; the
          // stable checkpoint can stay. Shrinking the prefix adds no new conflict.
          if(index>latestAllowed){
            sawRetiredTightened = true;
            continue;
          }
        }
        traceOutcome.outcome = 'selected';
        traceOutcome.candidateTokens = Math.round(available);
        traceOutcome.expectedCheckpointTokens = Math.round(expectedCheckpoint);
        traceOutcome.savingNeededTokens = Math.round(savingNeeded);
        if (lastDynamicMeta) {
          traceOutcome.estimatedProseTokens = lastDynamicMeta.estimatedProseTokens;
          traceOutcome.deterministicRequiredTokens = lastDynamicMeta.deterministicRequiredTokens;
          traceOutcome.optionalTailFloorTokens = lastDynamicMeta.optionalTailFloorTokens;
        }
        return {start:nodes[index],end:base.end};
      }
      if (useDynamic && !lastDynamicMeta) {
        const dyn = estimateDynamicCheckpointComponents(session, nodes.slice(firstIndex, endIndex + 1), policy, latestReport ? reportTokens : 0, null, spec);
        lastExpectedCheckpoint = dyn.expectedCheckpoint;
        lastDynamicMeta = dyn;
      }
      traceOutcome.reason = sawUnbalancedWithEnoughSaving
        ? 'unbalanced'
        : (sawRetiredTightened && !sawInsufficientSaving ? 'retired-prefix' : 'insufficient-saving');
      traceOutcome.candidateTokens = Math.round(available);
      traceOutcome.expectedCheckpointTokens = Math.round(lastExpectedCheckpoint);
      traceOutcome.savingNeededTokens = Math.round(savingNeeded);
      if (lastDynamicMeta) {
        traceOutcome.estimatedProseTokens = lastDynamicMeta.estimatedProseTokens;
        traceOutcome.deterministicRequiredTokens = lastDynamicMeta.deterministicRequiredTokens;
        traceOutcome.optionalTailFloorTokens = lastDynamicMeta.optionalTailFloorTokens;
      }
      return null;
    },
    (r) => ({ ok: Boolean(r), ...traceOutcome, ...(r ? { startSeq: r.start, endSeq: r.end } : {}) }),
  );
}
