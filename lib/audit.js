// Thin facade exposing the compact deterministic audit kernel exports.
// Zero LLM calls; operates on summaryProse() so verbatim Section 6 cannot mask prose reversals.

export {
  coverageOf,
  negationsOf,
  stripExplicitValueCorrection,
} from './audit/normalize.js';
export { scalarRequirement } from './audit/numeric.js';
export {
  extractConstraintLines,
  sourceConstraintEvidence,
  sourceEvidenceSentences,
  sourceEvidenceSentencesLegacyQuoteSplit,
} from './audit/clauses.js';
export { auditCompaction } from './audit/compaction.js';
export {
  auditInstructionProvenance,
  summarizeProvenanceFailures,
} from './audit/provenance.js';
