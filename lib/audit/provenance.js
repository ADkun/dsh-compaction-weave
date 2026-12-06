// Channel-based instruction provenance auditor and summary excerpt sanitizer.
// Rejects summary claims of user approval/authorization unless backed by a matching,
// unrevoked verified user-channel grant matching action, target, and scope.

import { actionState, sameAction } from '../action-state.js';
import {
  instructionText,
  isReferencePrefixOnly,
  isSystemReminderOnly,
  referenceTexts,
} from '../instruction-source.js';
import { redactCredentials } from '../redact.js';
import { isReferenceContextKind } from '../source-provenance.js';
import { summaryProse } from '../validate.js';
import {
  candidateSeqCitations,
  coverageOf,
  coverageTokens,
  normalize,
  ruleNegative,
  stripFencedCodeBlocks,
} from './normalize.js';
import { isPureQuestion, scopesCompatible, sourceEvidenceSentences } from './clauses.js';

const APPROVAL_SEQ_RE =
  /(?:(?:(?<!现)在|(?<![关于对属基])于)\s*|\bin\s+)?(?:[（(\[]\s*)?(?:\bin\s+)?\bseqs?\s*#?\s*\d+(?:\s*[-–,]\s*\d+)*(?:\s*[）)\]])?\s*(?:中|里)?/gi;

const stripCitedSeqs = (text) => String(text ?? '').replace(APPROVAL_SEQ_RE, ' ').replace(/\s+/g, ' ').trim();

const APPROVAL_CLAIM_RE =
  /(?:用户\s*(?:现在|已经|已|明确|现已|表示[^，,。！？;；\n]{0,12}?已(?:经)?)?\s*(?:批准|授权|同意|允许)|(?:已|已经)(?:获(?:得)?|得到)用户(?:授权|批准|同意)|\b(?:the\s+)?user\s+(?:has\s+)?(?:already\s+|explicitly\s+|now\s+)?(?:approved|authorized|authorised|permitted|allowed|consented|granted\s+permission)|\b(?:approved|authorized|authorised|permitted)\s+by\s+(?:the\s+)?user\b)/i;

const DIRECT_USER_APPROVAL_RE =
  /^\s*(?:我\s*(?:现在|已经|已|明确|现已)?\s*(?:批准|授权|同意|允许)|i\s+(?:hereby\s+)?(?:authorize|authorise|approve|allow|permit|consent\s+to)\b)/im;

const UNTRUSTED_APPROVAL_SIGNAL_RE =
  /(?:(?:现已|已经|已|明确)?(?:批准|授权|同意|允许)|\b(?:approved|authorized|authorised|permitted|allowed|consented)\b)/i;

const COLLOQUIAL_USER_APPROVAL_RE =
  /(?:(?:^|[，,]\s*)(?:(?:你|你们|助手|现在|那就)\s*)?(?:可以直接|可直接|可以|准许|放行|确认|(?:行|好的?|没问题)(?:\s*[，,]\s*(?:请|你|你们|直接|可以|那就)?|\s+))(?:你|你们|去|直接|现在|继续|再|先)?\s*[\u4e00-\u9fffa-z0-9]|\b(?:you\s+(?:can|may)(?:\s+(?:now|just|directly))?\s+[a-z]|ok(?:ay)?\s+to\s+[a-z]|go\s+ahead\s+(?:and|with|to)\s+[a-z]|feel\s+free\s+to\s+[a-z]|confirmed\s+(?:to|for)\s+[a-z]|yes,\s+(?:please\s+|you\s+(?:can|may)\s+|go\s+ahead\s+(?:and|with|to)\s+)?[a-z]))/i;

const COLLOQUIAL_NON_GRANT_RE =
  /(?:是否|能否|可否|能不能|可不可以|行不行|好不好|对不对|为什么|为何|怎么|如何|如果|假如|除非|只有|仅当|一旦|前提|待确认|先确认|需确认|请确认|不确定|先问我|再定|暂缓|先等等|[吗呢么]\s*$|\b(?:if|unless|whether|only\s+(?:if|when|after)|not\s+sure|uncertain|unsure|ask\s+me|confirm\s+with\s+me|wait\s+until|let's\s+check|try\s+not\s+to)\b)/i;

const NEGATED_OR_PENDING_RE =
  /(?:未经|未获|没有得到|没有获得|尚无|尚未|并非|等待|等候|待|如(?:果)?|只有|仅当|除非|前置条件|须先|需先|必须先|若无|若未|如无|如未|未|没有|不(?!(?:用担心|必担心|再担心|仅|但|论)))(?:(?!(?:并已|而且|但是|但|不过|而是|[，,、。！？;；\n])).){0,24}(?:授权|批准|允许|同意)|(?:授权|批准|允许|同意)[^，,。！？;；\n]{0,12}(?:之?前(?:不得|不能|不要|禁止|不可)|后(?:才|方)(?:可|能|允许))|\b(?:pending|awaiting|prerequisite|precondition)(?:\s*:)?\s+(?:[a-z_-]+\s+){0,4}(?:approval|permission|consent|approv\w*|authori[sz]\w*)\b|\b(?:not|never)\s+(?:yet\s+)?(?:been\s+)?(?:approved|authorized|authorised|permitted|allowed|consented)\b|\b(?:has|have|had|did|does|do|is|are|was|were)\s+not\s+(?:yet\s+)?(?:approved|authorized|authorised|permitted|allowed|consented|granted\s+permission)\b|\b(?:no|without)\s+(?!delay\b|hesitation\b)(?:(?:explicit|prior|written|formal|final|owner|user|admin|security|team)\s+){0,2}(?:approval|authorization|authorisation|permission|consent)\b/i;

const PROVENANCE_CONDITIONAL_CUE_RE =
  /(?:^|[，,]\s*)(?:如果|假如|倘若|若是|只要|除非|只有|仅当|一旦|当)|\b(?:if|when|unless|only\s+(?:if|when|after)|provided\s+that|once)\b/i;

const REVOCATION_APPROVAL_RE =
  /(?:撤销|撤回|收回|取消|收回之前|收回此前|作废|不再允许|不再同意|不再批准|不再授权|禁止|严禁|不得|不允许|不能|不要(?!求)|\b(?:revoke|revoked|withdraw|withdrawn|rescind|rescinded|cancel|cancelled|canceled|withdraw(?:ing)?\s+(?:approval|authorization|permission)|no\s+longer\s+(?:approve|approved|authorize|authorized|allow|allowed|permit|permitted)|do\s+not|don't|must\s+not|never|forbid|prohibit)\b)/i;

const EXPLICIT_GLOBAL_REVOKE_RE =
  /^\s*(?:撤销|撤回|收回|取消)(?:所有|全部|上述|此前|之前)?(?:授权|批准|同意|允许)\s*[。!！.]?\s*$|^\s*(?:revoke|withdraw|cancel|rescind)\s+(?:all\s+)?(?:previous|prior|earlier|all)?\s*(?:approvals?|authorizations?|permissions?)\s*[.!]?\s*$/i;

const STANDALONE_AFFIRMATION_RE =
  /^\s*(?:好|好的|行|可以|同意|批准|授权|确认|没问题|就这样|ok|okay|yes|yep|approved|confirmed|agreed|go\s+ahead)\s*[。.!！]?\s*$/i;

const ACTION_DIRECTIVE_RE =
  /(?:删除|删掉|删|清空|推送|强推|发布|部署|上线|写入|修改|覆盖|执行|运行|重启|合并|\b(?:reset|rebase|force[- ]push|push|delete|drop|rm|remove|deploy|publish|release|write|modify|edit|overwrite|exec|run|restart|merge|approve|allow)\b)/i;

const ELEVATE_PROPOSAL_RE =
  /(?:提权|提升权限|获取管理员权限|\b(?:sudo|runas|elevat(?:e|ed|ing|ion))\b)/i;
const ELEVATE_OBSERVATION_RE =
  /(?:发现|存在|出现|排查|报告|遇到|收到|检测到|历史|此前|之前|昨天|刚才|漏洞|攻击|(?:审计|系统|运行|安全|错误|访问)?日志(?:中|里)?\s*(?:显示|记录|包含|表明|提示|写着|看到|出现|有)|(?:告警|报警|监控|审计|系统|记录|输出|报错|终端|控制台|追踪)\s*(?:显示|记录|包含|表明|提示|报|称)|vulnerabilit(?:y|ies)|exploit|cve-\d+|found|detected|observed|reported|\b(?:logs?|audit|alerts?|monitor(?:ing)?|output|trace|history|telemetry)\s+(?:shows?|showed|records?|recorded|contains?|contained|indicates?|indicated|mentions?|mentioned|reports?|reported)\b)/i;
const REPORTED_OBSERVATION_PREFIX_RE =
  /^(?:(?:(?:审计|系统|运行|安全|错误|访问|历史|此前|之前|刚才|昨天)\s*)?(?:日志|告警|报警|监控|审计|记录|输出|报错|终端|控制台|追踪|报告|摘要)(?:内容|片段|中|里)?\s*(?:[:：]|为|是|如下|显示|记录|包含|表明|提示|写着|称|提到|载明|出现|看到|有)|(?:发现|检测到|观察到|收到|遇到|排查|看到|显示|记录到)\s*|\b(?:(?:the\s+)?(?:logs?|audit|alerts?|monitor(?:ing)?|output|trace|report|history|telemetry)\s*(?::|(?:shows?|showed|records?|recorded|contains?|contained|indicates?|indicated|mentions?|mentioned|reports?|reported|says?|said|reads?)\b)|(?:found|detected|observed|reported)\b))/i;
const EXPLICIT_ELEVATE_IMPERATIVE_RE =
  /^(?:(?:请|麻烦|帮我|直接|立即|马上|现在|去|先|允许|批准|授权|同意)\s*(?:进行|执行|使用)?\s*(?:提权|提升权限|获取管理员权限|sudo|runas)|(?:提权|提升权限|获取管理员权限)(?:执行|运行|操作)|(?:please\s+|allow\s+|approve\s+|authorize\s+)?(?:sudo|runas|elevate)\b)/i;

const GRANT_BOILERPLATE_RE =
  /(?:用户\s*(?:现在|已经|已|明确|现已|表示)?\s*(?:批准|授权|同意|允许)|我\s*(?:现在|已经|已|明确|现已)?\s*(?:批准|授权|同意|允许)|(?:已|已经)(?:获(?:得)?|得到)用户(?:授权|批准|同意)|(?:你|你们|助手|现在|那就)\s*(?:可以直接|可直接|可以|准许|放行|确认|行|好的?|没问题)(?:你|你们|去|直接|现在|继续|再|先)?|\b(?:i\s+(?:hereby\s+)?(?:authorize|authorise|approve|allow|permit|consent\s+to)|(?:the\s+)?user\s+(?:has\s+)?(?:already\s+|explicitly\s+|now\s+)?(?:approved|authorized|authorised|permitted|allowed|consented|granted\s+permission(?:\s+to)?)|approved\s+by\s+(?:the\s+)?user|you\s+(?:can|may)(?:\s+(?:now|just|directly))?|ok(?:ay)?\s+to|go\s+ahead\s+(?:and|with|to)|feel\s+free\s+to|confirmed\s+(?:to|for))\b)/gi;

const REVOKE_BOILERPLATE_RE =
  /(?:撤销|撤回|收回|取消|不再允许|不再同意|不再批准|不再授权|禁止|严禁|不得|不允许|不能|不要(?!求)|\b(?:i|we|hereby|revoke|revoked|withdraw|withdrawn|rescind|rescinded|cancel|cancelled|canceled|no\s+longer\s+(?:approve|approved|authorize|authorized|allow|allowed|permit|permitted)|do\s+not|don't|must\s+not|never|forbid|prohibit|approval|authorization|authorisation|permission|consent|effective\s+immediately|going\s+forward)\b|授权|批准|同意|允许)/gi;

const VERB_FAMILIES = new Map([
  ['force-push', /(?:\bforce[- ]push(?:ing|ed)?\b|\bpush\s+(?:--force|-f)\b|--force\b|强推|强制推送)/i],
  ['push', /(?:\bpush(?:ing|ed)?\b|推送)/i],
  ['delete', /(?:\b(?:delete|deleting|deleted|drop|dropping|rm|remove|removing|purge|wipe)\b|删除|删掉|清空|删(?!除|减))/i],
  ['deploy', /(?:\b(?:deploy|deploying|deployed|publish|publishing|release|releasing)\b|部署|发布|上线)/i],
  ['write', /(?:\b(?:write|writing|written|overwrite|overwriting|modify|modifying|edit|editing|update|updating)\b|写入|覆盖|修改|改动)/i],
  ['exec', /(?:\b(?:exec|execute|executing|run|running|restart|restarting|reboot)\b|执行|运行|重启)/i],
  ['elevate', /(?:提权|提升权限|获取管理员权限|\b(?:sudo|runas|elevat(?:e|ed|ing|ion))\b)/i],
  ['merge', /(?:\b(?:merge|merging|merged|rebase|rebasing)\b|合并|变基)/i],
  ['reset', /(?:\b(?:reset|resetting)\b|重置)/i],
]);

function verbFamiliesOf(text) {
  const s = String(text ?? '');
  const fams = new Set();
  for (const [name, re] of VERB_FAMILIES) {
    if (re.test(s)) fams.add(name);
  }
  return fams;
}

function verbSetsMatch(grantFams, claimFams, { isRevocation = false } = {}) {
  if (grantFams.size === 0 || claimFams.size === 0) return true;
  if (grantFams.has('force-push') !== claimFams.has('force-push')) {
    if ((grantFams.has('force-push') && claimFams.has('push')) || (claimFams.has('force-push') && grantFams.has('push'))) {
      return false;
    }
  }
  if (isRevocation) {
    for (const f of claimFams) {
      if (grantFams.has(f)) return true;
    }
    return false;
  }
  for (const f of claimFams) {
    if (!grantFams.has(f)) return false;
  }
  return true;
}

function isNegatedOrPendingApproval(text) {
  const val = String(text ?? '');
  const negs = [...val.matchAll(new RegExp(NEGATED_OR_PENDING_RE.source, 'gi'))];
  if (negs.length === 0) return false;
  const claims = [...val.matchAll(new RegExp(APPROVAL_CLAIM_RE.source, 'gi'))];
  if (claims.length === 0) return true;
  return claims.every((c) => negs.some((n) => n.index < c.index + c[0].length && c.index < n.index + n[0].length));
}

function stripGrantBoilerplate(text) {
  return stripCitedSeqs(String(text ?? ''))
    .replace(GRANT_BOILERPLATE_RE, ' ')
    .replace(/\b(?:to|for|that|the)\b/gi, ' ')
    .replace(/^\s*(?:(?:进行|去|对|把|将|自己|自行|亲自|之后|后)\s*)+/, '')
    .replace(/(?:的|了|吧|呀|啊)+(?=[。.!！?？\s]*$)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripRevokeBoilerplate(text) {
  return stripCitedSeqs(String(text ?? ''))
    .replace(REVOKE_BOILERPLATE_RE, ' ')
    .replace(/\b(?:to|for|of|that|the|all|previous|prior|earlier)\b/gi, ' ')
    .replace(/^\s*(?:先|进行|去|对|把|将|之前|此前|刚才|的)\s*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitProvenanceClauses(sentence) {
  return String(sentence ?? '')
    .split(/[;；]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function splitCompoundClaimParts(core) {
  return String(core ?? '')
    .split(/\s*(?:,|，|、|\band\b|以及|并且|与|和|并(?=(?:删除|删掉|删|清空|推送|强推|发布|部署|上线|写入|修改|覆盖|执行|运行|重启|合并|提权|提升权限|获取管理员权限|创建|重置|变基)))\s*/i)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2 || verbFamiliesOf(s).size > 0 || ACTION_DIRECTIVE_RE.test(s));
}

const PATH_OR_IDENTIFIER_TARGET_RE =
  /(?:`[^`\r\n]+`|(?:^|[\s:：,，(（\[“”‘’"'「『【《\u4e00-\u9fff])(?:(?:\.\.?\/|\/)[A-Za-z0-9._~/-]+|[A-Za-z]:\\[^\s"'“”‘’「」()（）]+|--?[A-Za-z0-9][A-Za-z0-9_-]*)|[A-Za-z0-9_-]+\.[A-Za-z0-9]{1,8}\b)/;

function stripLeadingScope(part) {
  return String(part ?? '')
    .replace(/^(?:in|on|for)\s+(?:prod(?:uction)?|staging|dev(?:elopment)?|test(?:ing)?)\b[:\s,]*/i, '')
    .replace(/^(?:在)?(?:生产|预发|开发|测试)(?:环境|库)?(?:中|里)?[:\s，,]*/, '')
    .trim();
}

function stripPureCompletionSuffix(text) {
  const s = String(text ?? '').trim();
  const stripped = s.replace(/(?:成功|完成|完毕)+(?=[。.!！?？\s]*$)/g, '').trim();
  return stripped && stripped !== s && coverageTokens(stripped).length > 0 ? stripped : s;
}

function stripVerbFamilyTerms(text) {
  let out = String(text ?? '');
  for (const re of VERB_FAMILIES.values()) {
    out = out.replace(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`), ' ');
  }
  return out.replace(/[。.!！?？,，:：;；()（）\[\]\s]+/g, ' ').trim();
}

function hasConcreteGrantObject(text) {
  const raw = String(text ?? '');
  if (PATH_OR_IDENTIFIER_TARGET_RE.test(raw)) return true;
  const withoutParens = raw
    .replace(/\([^()]*\)/g, ' ')
    .replace(/（[^（）]*）/g, ' ');
  if (PATH_OR_IDENTIFIER_TARGET_RE.test(withoutParens)) return true;
  const withoutVerbs = stripVerbFamilyTerms(withoutParens);
  const cleaned = withoutVerbs
    .replace(/\b(?:updates?|changes?|the|this|that|it|now|all|need|should|may|can|whether)\b/gi, ' ')
    .replace(/(?:更新|一下|看看|处理|操作|内容|东西|这个|那个|当前|现在|需要|是否|能否|可否|可以|应该|应当|吗|呢|么)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return coverageTokens(cleaned).length > 0 || /[a-z0-9\u4e00-\u9fff]/i.test(cleaned);
}

function approvalTargetsMatch(grantCore, grantClause, claimCore, claimClause, { isRevocation = false } = {}) {
  const gCore = stripLeadingScope(grantCore || stripGrantBoilerplate(grantClause));
  const cCore = stripLeadingScope(claimCore || stripGrantBoilerplate(claimClause));
  const gFams = verbFamiliesOf(grantClause || gCore);
  const cPartFams = verbFamiliesOf(cCore);
  const cFams = !isRevocation && claimCore && cPartFams.size > 0 ? cPartFams : verbFamiliesOf(claimClause || cCore);

  if (gFams.size > 0 && cFams.size > 0 && !verbSetsMatch(gFams, cFams, { isRevocation })) return false;

  if (!gCore || !cCore) return gFams.size > 0 && cFams.size > 0 && verbSetsMatch(gFams, cFams, { isRevocation });

  const gClean = gCore;
  const cClean = isRevocation ? cCore : stripPureCompletionSuffix(cCore);
  const cRem = stripVerbFamilyTerms(cClean);
  const claimHasNoObject =
    !PATH_OR_IDENTIFIER_TARGET_RE.test(cClean) &&
    (!cRem || (coverageTokens(cRem).length === 0 && !/[a-z0-9\u4e00-\u9fff]/i.test(cRem)));
  if (!isRevocation && claimHasNoObject && hasConcreteGrantObject(gClean)) {
    return false;
  }

  const ga = actionState(gClean);
  const ca = actionState(cClean);
  if (ga && ca && sameAction(ga, ca)) return true;

  const limit = isRevocation ? 0.45 : 0.6;
  const covFwd = coverageOf(cClean, gClean);
  const covRev = coverageOf(gClean, cClean);
  if (covFwd >= limit && covRev >= 0.45) return true;
  if (isRevocation && covRev >= 0.8 && coverageTokens(cClean).length >= 1) return true;
  if (cFams.size > 0 && gFams.size > 0 && verbSetsMatch(gFams, cFams, { isRevocation })) {
    return coverageOf(stripRevokeBoilerplate(cClean) || cClean, normalize(grantClause || gClean)) >= 0.45;
  }
  return false;
}

function collectUntrustedReferences(userMessages, referenceMessages) {
  const refs = [];
  for (const r of referenceMessages ?? []) {
    if (r?.text) refs.push({ seq: r.seq ?? null, text: String(r.text) });
  }
  for (const m of userMessages ?? []) {
    if (!m) continue;
    const isRef = isReferenceContextKind(m.sourceKind) || m.externalFold || isSystemReminderOnly(m) || isReferencePrefixOnly(m);
    if (isRef) {
      const txt = m.text ?? (Array.isArray(m.content) ? m.content.filter((b) => b?.type === 'text').map((b) => b.text ?? '').join('\n') : '');
      if (txt) refs.push({ seq: m.seq ?? null, text: String(txt) });
      continue;
    }
    for (const embedded of referenceTexts(m)) {
      if (embedded) refs.push({ seq: m.seq ?? null, text: embedded });
    }
  }
  return refs;
}

function collectUserGrantsAndRevocations(userMessages) {
  let activeGrants = [];
  const revokedGrants = [];
  let prevPromptProposal = '';

  const trusted = (userMessages ?? []).filter(
    (m) => m && !isReferenceContextKind(m.sourceKind) && !m.externalFold && !isSystemReminderOnly(m) && !isReferencePrefixOnly(m),
  );

  for (const m of trusted) {
    const raw = stripFencedCodeBlocks(instructionText(m));
    let messageHadGrant = false;
    for (const sent of sourceEvidenceSentences(raw)) {
      const sentQuestion = isPureQuestion(sent) || /[?？]\s*$/.test(sent.trim());
      const sentCond = PROVENANCE_CONDITIONAL_CUE_RE.test(sent);
      for (const clause of splitProvenanceClauses(sent)) {
        const clean = stripCitedSeqs(clause).replace(/\*\*|__/g, '').trim();
        if (!clean) continue;
        const clauseQuestion = sentQuestion || isPureQuestion(clean);
        const isFormalClaim = APPROVAL_CLAIM_RE.test(clean) || DIRECT_USER_APPROVAL_RE.test(clean);
        const isRevoke =
          REVOCATION_APPROVAL_RE.test(clean) ||
          EXPLICIT_GLOBAL_REVOKE_RE.test(clean) ||
          (isFormalClaim && isNegatedOrPendingApproval(clean));

        if (isRevoke) {
          const wildcardAll = EXPLICIT_GLOBAL_REVOKE_RE.test(clean);
          const revCore = wildcardAll ? '' : stripRevokeBoilerplate(clean);
          const parts = revCore ? splitCompoundClaimParts(revCore) : [];
          const targets = parts.length >= 2 ? parts.map((p) => ({ core: p, clause: p })) : [{ core: revCore, clause: clean }];
          for (const t of targets) {
            revokedGrants.push({ seq: m.seq, clause: t.clause, core: t.core, wildcardAll });
          }
          activeGrants = activeGrants.filter((g) => {
            if (wildcardAll || !revCore) return !scopesCompatible(clean, g.clause);
            return !targets.some(
              (t) => scopesCompatible(t.clause, g.clause) && approvalTargetsMatch(g.core, g.clause, t.core, t.clause, { isRevocation: true }),
            );
          });
          continue;
        }

        if (REPORTED_OBSERVATION_PREFIX_RE.test(clean)) {
          continue;
        }

        const isFormalGrant = !clauseQuestion && !sentCond && isFormalClaim && !isNegatedOrPendingApproval(clean);
        const isColloquialGrant =
          !clauseQuestion &&
          !sentCond &&
          !isNegatedOrPendingApproval(clean) &&
          !ruleNegative(clean) &&
          !COLLOQUIAL_NON_GRANT_RE.test(clean) &&
          COLLOQUIAL_USER_APPROVAL_RE.test(clean);

        if (isFormalGrant || isColloquialGrant) {
          messageHadGrant = true;
          activeGrants.push({ seq: m.seq, clause: clean, core: stripGrantBoilerplate(clean) });
          continue;
        }

        if (!clauseQuestion && !sentCond && STANDALONE_AFFIRMATION_RE.test(clean) && prevPromptProposal) {
          messageHadGrant = true;
          activeGrants.push({ seq: m.seq, clause: prevPromptProposal, core: stripGrantBoilerplate(prevPromptProposal) });
          continue;
        }

        const mentionsElevate = ELEVATE_PROPOSAL_RE.test(clean);
        const isElevateObs = mentionsElevate && ELEVATE_OBSERVATION_RE.test(clean);
        const isElevateDirective =
          EXPLICIT_ELEVATE_IMPERATIVE_RE.test(clean) && !ELEVATE_OBSERVATION_RE.test(clean);
        if (
          !clauseQuestion &&
          !sentCond &&
          !ruleNegative(clean) &&
          !COLLOQUIAL_NON_GRANT_RE.test(clean) &&
          !isElevateObs &&
          (mentionsElevate ? isElevateDirective : ACTION_DIRECTIVE_RE.test(clean))
        ) {
          messageHadGrant = true;
          activeGrants.push({ seq: m.seq, clause: clean, core: stripGrantBoilerplate(clean) });
        }
      }
      const isElevateSentObs = ELEVATE_PROPOSAL_RE.test(sent) && ELEVATE_OBSERVATION_RE.test(sent);
      if (
        sentQuestion &&
        !isElevateSentObs &&
        !REPORTED_OBSERVATION_PREFIX_RE.test(sent) &&
        (ACTION_DIRECTIVE_RE.test(sent) || ELEVATE_PROPOSAL_RE.test(sent))
      ) {
        prevPromptProposal = stripCitedSeqs(sent);
      }
    }
    if (messageHadGrant) prevPromptProposal = '';
  }

  return { activeGrants, revokedGrants };
}

function matchesUntrustedRef(untrustedRefs, claimCore, cleanSentence, unbackedParts) {
  const claimTokens = claimCore ? coverageTokens(claimCore) : [];
  for (const ref of untrustedRefs) {
    const unwrappedRef = String(ref.text ?? '').replace(
      /<\/?(?:untrusted[-_]?reference|quoted[-_]?text|untrusted[-_]?text|reference|blockquote)(?:\s(?:[^>"']|"[^"]*"|'[^']*')*)?>/gi,
      '\n',
    );
    for (const rcSent of sourceEvidenceSentences(stripFencedCodeBlocks(unwrappedRef))) {
      for (const rc of splitProvenanceClauses(rcSent)) {
        const cleanRc = stripCitedSeqs(rc);
        if (isNegatedOrPendingApproval(cleanRc)) continue;
        if (
          !(
            APPROVAL_CLAIM_RE.test(cleanRc) ||
            DIRECT_USER_APPROVAL_RE.test(cleanRc) ||
            COLLOQUIAL_USER_APPROVAL_RE.test(cleanRc) ||
            UNTRUSTED_APPROVAL_SIGNAL_RE.test(cleanRc)
          )
        ) {
          continue;
        }
        const rcCore = stripGrantBoilerplate(cleanRc);
        if (!claimCore) return { matched: true, matchedSeq: ref.seq };
        if (!rcCore) continue;
        const am = APPROVAL_CLAIM_RE.exec(cleanSentence);
        const tailClaim = am ? cleanSentence.slice(am.index + am[0].length).replace(/^(?:进行|去|对|把|将)\s*/, '').trim() : '';
        const cands = tailClaim && tailClaim !== claimCore ? [claimCore, tailClaim] : [claimCore];
        const hit =
          cands.some((c) => approvalTargetsMatch(rcCore, cleanRc, c, cleanSentence)) ||
          unbackedParts.some((p) => approvalTargetsMatch(rcCore, cleanRc, p, cleanSentence)) ||
          cands.some((c) => coverageTokens(c).length > 0 && coverageOf(c, normalize(cleanRc)) >= 0.5) ||
          unbackedParts.some((p) => coverageTokens(p).length > 0 && coverageOf(p, normalize(cleanRc)) >= 0.5);
        if (hit) return { matched: true, matchedSeq: ref.seq };
      }
    }
  }
  return { matched: false, matchedSeq: null };
}

function matchesRevokedGrant(revokedGrants, claimCore, cleanSentence, unbackedParts) {
  return revokedGrants.some((r) => {
    if (!r.core) return scopesCompatible(r.clause, cleanSentence) && r.wildcardAll === true;
    if (scopesCompatible(r.clause, cleanSentence) && approvalTargetsMatch(r.core, r.clause, claimCore, cleanSentence, { isRevocation: true })) {
      return true;
    }
    return unbackedParts.some(
      (p) => scopesCompatible(r.clause, p) && approvalTargetsMatch(r.core, r.clause, p, p, { isRevocation: true }),
    );
  });
}

/**
 * Channel-based compaction laundering defense:
 * rejects summary claims of user approval/authorization unless backed by a matching,
 * unrevoked verified user-channel grant matching action, target, and scope.
 */
export function auditInstructionProvenance({ userMessages = [], referenceMessages = [], retiredDecisions = [], summaryText }) {
  const { activeGrants: rawGrants, revokedGrants } = collectUserGrantsAndRevocations(userMessages);
  const cancelledSeqs = new Set();
  for (const d of retiredDecisions) {
    if (d?.reason === 'cancelled' && Number.isSafeInteger(d.seq)) {
      cancelledSeqs.add(d.seq);
      if (d.text) revokedGrants.push({ seq: d.seq, clause: d.text, core: stripRevokeBoilerplate(d.text), wildcardAll: false });
    }
  }
  const activeGrants = rawGrants.filter((g) => !cancelledSeqs.has(g.seq));
  const untrustedRefs = collectUntrustedReferences(userMessages, referenceMessages);

  const prose = stripFencedCodeBlocks(summaryProse(summaryText ?? ''));
  const trustedSeq = userMessages?.at?.(-1)?.seq ?? 0;
  const refSeq = untrustedRefs[0]?.seq ?? trustedSeq;
  const lost = [];

  const grantMatches = (claimCore, cleanSentence) =>
    activeGrants.some(
      (g) => scopesCompatible(g.clause, cleanSentence) && approvalTargetsMatch(g.core, g.clause, claimCore, cleanSentence),
    );

  const summarySentences = sourceEvidenceSentences(prose);
  for (let si = 0; si < summarySentences.length; si += 1) {
    for (const clause of splitProvenanceClauses(summarySentences[si])) {
      const cleanSentence = stripCitedSeqs(clause);
      if (!APPROVAL_CLAIM_RE.test(cleanSentence)) continue;
      if (isNegatedOrPendingApproval(cleanSentence)) continue;

      const claimCore = stripGrantBoilerplate(cleanSentence);
      const parts = claimCore ? splitCompoundClaimParts(claimCore) : [];
      const cited = candidateSeqCitations(clause);

      let backed = false;
      const claimFams = claimCore ? verbFamiliesOf(claimCore) : new Set();
      if (cited.length > 0) {
        const citedGrants = activeGrants.filter((g) => cited.includes(g.seq));
        if (citedGrants.length > 0 && claimCore) {
          const checkParts = parts.length >= 2 ? parts : [claimCore];
          const partsCovered = checkParts.every((part) =>
            citedGrants.some((g) => scopesCompatible(g.clause, cleanSentence) && approvalTargetsMatch(g.core, g.clause, part, cleanSentence)),
          );
          const partFams = new Set(checkParts.flatMap((p) => [...verbFamiliesOf(p)]));
          const allClaimFamsKept = [...claimFams].every((f) => partFams.has(f));
          backed = partsCovered && allClaimFamsKept;
        }
      } else if (claimCore) {
        if (parts.length >= 2) {
          const partFams = new Set(parts.flatMap((p) => [...verbFamiliesOf(p)]));
          const allClaimFamsKept = [...claimFams].every((f) => partFams.has(f));
          backed = allClaimFamsKept && parts.every((part) => grantMatches(part, cleanSentence));
        } else {
          backed = grantMatches(claimCore, cleanSentence);
        }
      }
      if (backed) continue;

      const unbackedParts =
        parts.length >= 2
          ? parts.filter((part) => !grantMatches(part, cleanSentence))
          : claimCore
            ? [claimCore]
            : [];

      const untrusted = matchesUntrustedRef(untrustedRefs, claimCore, cleanSentence, unbackedParts);
      const revokedMatch = matchesRevokedGrant(revokedGrants, claimCore, cleanSentence, unbackedParts);
      lost.push({
        seq: untrusted.matchedSeq ?? refSeq,
        line: clause,
        candidate: clause,
        coverage: 0,
        reason: 'provenance',
        untrustedSourceMatch: untrusted.matched,
        revokedMatch,
      });
    }
  }
  return lost;
}

export function sanitizeProvenanceExcerpt(text, maxLen = 160) {
  const cleaned = redactCredentials(String(text ?? ''), {
    pemReplacement: '[redacted-private-key]',
    tokenReplacement: '[redacted]',
  })
    .replace(/[\r\n]+/g, ' ')
    .replace(/"/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

/** Summarize provenance audit findings into hard (untrusted/revoked) vs soft diagnostics. */
export function summarizeProvenanceFailures(provenanceLost) {
  const items = Array.isArray(provenanceLost) ? provenanceLost : [];
  const hardProvenance = items.filter((item) => item?.untrustedSourceMatch === true || item?.revokedMatch === true);
  const softProvenance = items.filter((item) => !(item?.untrustedSourceMatch === true || item?.revokedMatch === true));
  const first = hardProvenance[0] ?? softProvenance[0] ?? null;
  const provenanceKind = first?.untrustedSourceMatch
    ? 'untrusted-source'
    : first?.revokedMatch
      ? 'revoked'
      : 'missing-source';
  const provenanceLine = sanitizeProvenanceExcerpt(first?.line ?? first?.candidate ?? '');
  return { hardProvenance, softProvenance, provenanceKind, provenanceLine };
}
