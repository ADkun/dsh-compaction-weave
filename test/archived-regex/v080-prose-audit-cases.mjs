/**
 * Archived free-prose NLP & compound-provenance regression cases (Step 2 A1 Physical Subtraction).
 *
 * Moved here from active offline unit suites so `npm test` enforces deterministic hard redlines
 * (explicit `key=val`, boolean switches, `--flag`/`--no-flag`, exact short prohibitions,
 * `<untrusted_reference>`/`<quoted_text>` channel isolation, and single-unit provenance revocations)
 * rather than locking down excised natural-language heuristics.
 *
 * Categories preserved for reference:
 * 1. Cross-clause / prepositional / conditionParts scope heuristics & multi-clause semicolon inheritance:
 *    - `test/issue12-conditional-peer.mjs` (full file moved to `test/archived-regex/issue12-conditional-peer.mjs`)
 *    - `test/v071-audit-architecture.mjs` (`If admin`, `Yesterday`, `fix2-enclosing-sentence-polarity`, `fix3-peer-number-ownership`, `obsAudit`, `mixed-polarity-compound`, `lexical-without-skips`)
 *    - `test/v060-audit-hardening.mjs` (`enScopeSwap`, `cnScopeSwap`, `declSentenceScope`, `For db / For cache`, `6Astra and_conflict`, `P1-5 Keep deleting / mixedFlip`)
 * 2. Prose inequality wording equivalences, English contractions, double-negation & inflected verb guesswork:
 *    - `test/v070-r3-prerelease-fixes.mjs` (`b04-unfenced-guttered-code`, `r3-audit-and-memory-policy-precision-fixes`)
 *    - `test/v060-hardening-regressions.mjs` (`P1-8-modal-bounds`, `review-P1-chinese-prohibited-lower-and-upper-bounds`, `fresh-P1-6-versions/comma-flags`, `fresh-P1-7-shared-framing-index`, `codex-prohibitive-to-avoid`)
 *    - `test/v060-audit-hardening.mjs` (`P1-8 dblNeg`, `P1-9 10-20s & kebab-case-2`, `Self P1-2 & P2-1`, `6Astra P2-01 enabled/disabled`, `cannot/can't/...` contractions, `P1-7 strict open/closed`, `P1-7 7 FNs/4 FPs`, `P2-1 enable/disable`, `P2-2 must not exceed`)
 *    - `test/wave4-audit-hardening.mjs`, `test/astra-review-fixes.mjs`, `test/v070-p0-audit-realworld.mjs`, `test/v071-community-and-scale.mjs`, `test/wave3-audit-hardening.mjs`, `test/w3-audit-storage.mjs`, `test/issue11-fixes.mjs`, `test/issue16-17-audit-and-storage.mjs`, `test/wave1-security-hardening.mjs`, `test/hotfix-v043.mjs`
 * 3. Compound multi-clause provenance laundering, trailing companion & colloquial paraphrase/bare-verb attribution:
 *    - `test/issue8-provenance-narrowing.mjs` (`seq 5585` paren/outer-label/visibility prose guessing; kept `untrusted-channel-and-revoked-grants-remain-hard-blocked`, `progressive-non-qualifying`, `compound-split-laundering`)
 *    - `test/v060-hardening-regressions.mjs` (`P1-8-negated-revocation`, `review-P1-explicit-non-all-withdrawal`, `goal-round2-P1-4`, `goal-round2-codex-P2-4`, `goal-round3-P1-3`, Parts 2-4 of `goal-round3-codex-all-5`, Parts 1-3b of `goal-round3-codex-followup`)
 *    - `test/v060-audit-hardening.mjs` (`numEscalation`, `issue11Short`, `Review C1 validSeqFollow`, `P1-1 trail`, `1da260d P1-1 standalone colloquial cancel` & `P1-2 long-summary Disabling`, plus `--host` V4 `禁止停用 TLS`/`不要启用 TLS` antonym pair replaced by deterministic `禁止删除生产数据库`/`删除生产数据库`)
 * 4. Host integration free-prose NLP cases (`test/integration/independent.mjs` archived in Step 6 D/E):
 *    - `Q05a` bare unlabeled prose coverage (`Output format: JSON` vs `'hello'`)
 *    - `Q37` explicit condition clause stripping (`Only deploy release if tests pass` -> `Deploy release.`)
 *    - `Q38` bare omitted-number prose (`30 days` -> `days.`)
 *    - `Q46` >90-char long prohibition (`Do not delete ` + `production `.repeat(100))
 *    - `audit-corpus.json` 7 removed NLP entries (`short-en`, `range`, `direction-en`, `direction-cn`, `double-negation`, `double-cn`, `exception`; while `short-cn`, `unit-en`, `unit-cn` remain active in `Q43`/`Q44`)
 */

export const ARCHIVED_V080_STEP2_A1_CATEGORIES = [
  'condition-parts-and-prepositional-scope-swaps',
  'prose-inequality-contractions-and-double-negation',
  'compound-clause-provenance-and-parenthetical-guessing',
  'unfenced-nonprose-block-heuristics',
];
