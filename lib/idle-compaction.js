// Resume-time compaction uses durable conversation activity, not a provider TTL
// claim. No timer, credentials, or process-local last-seen timestamp is needed.
import { isExternalFoldEvent, isReferenceContextKind } from './source-provenance.js';
import { isReferencePrefixOnly, isSystemReminderOnly } from './instruction-source.js';

export function isUserInput(message) {
  if (message?.role !== 'user') return false;
  const kind = message.source?.kind;
  if (kind && kind !== 'user') return false;
  if (isReferenceContextKind(kind)) return false;
  if (message.externalFold === true) return false;
  if (isSystemReminderOnly(message)) return false;
  if (isReferencePrefixOnly(message)) return false;
  return true;
}

// Content-only gate for idle-resume *candidates*. The turn decision itself is
// structural (see idleResumeDue): a message counts as the turn trigger only if
// it was actually delivered through the inbox next-turn queue. This gate merely
// drops non-instruction payload noise, so an injected reminder / reference block
// can never be mistaken for conversational input even if it rode a next-turn.
function isPlainUserMessage(message) {
  if (message?.role !== 'user') return false;
  if (message.externalFold === true) return false;
  if (isSystemReminderOnly(message)) return false;
  if (isReferencePrefixOnly(message)) return false;
  return true;
}

const validTime = value => Number.isSafeInteger(value) && value >= 0;

/** Return the expired interval only at the first step of a new turn.
 *
 * The turn is detected structurally, independent of `source.kind`: the host
 * delivers waking input into the inbox `next-turn` queue and the first step of
 * a turn claims that queue (later steps claim `next-step`). So an incoming
 * payload message is this turn's trigger iff its id was inserted by an
 * `agent/inbox/spliced` whose `target === 'next-turn'`. Steer/inject go to
 * `next-step`, and the runtime context is projected after this hook, so neither
 * can fake a turn start. Coverage is therefore automatic for any source the host
 * delivers through followup (next-turn wakeup) — user, bot, team, schedule,
 * IM-bridge and custom plugin sources alike; no kind list to maintain.
 *
 * Deliberate boundary: a turn opened only by a next-step steer/inject (including
 * an idle `mode: 'steer'` wakeup) is not a next-turn wakeup, so it does NOT
 * trigger idle compaction — folding a mid-turn injection is exactly what we must
 * avoid. Plain sends, ACP, bot/agent-message/team-message and real scheduled tasks
 * all arrive via followup, so they remain covered.
 *
 * "Activity" (the other end of the idle gap) stays kind-aware via isUserInput so
 * that injected reminders / model-selection / time-context never refresh the
 * clock. Inbox inserts, startup events and runtime reminders must not refresh it,
 * and every timing/structural guard below is unchanged.
 */
export function idleResumeDue(session, messages, minutes, now = Date.now()) {
  if (!Number.isSafeInteger(minutes) || minutes <= 0 || !validTime(now)) return null;
  const candidates = (Array.isArray(messages) ? messages : []).filter(isPlainUserMessage);
  if (!candidates.length || !Number.isSafeInteger(session?.seq) || typeof session.eventAt !== 'function') return null;
  if (candidates.some(message => typeof message.id !== 'string' || !message.id)) return null;
  const candidateIds = new Set(candidates.map(message => message.id));
  const arrivals = new Map();
  let resumedTurn = false;
  let arrivedAt = now;
  let compactedAfterActivity = null;
  let lastActivity = null;
  for (let seq = session.seq - 1; seq >= 0; seq--) {
    const event = session.eventAt(seq);
    if (!event) continue;
    if (event.type === 'agent/inbox/spliced') {
      // Structural turn-open signal: only a next-turn insert can start a turn.
      // A next-step splice is a mid-turn steer/inject and must never anchor the
      // arrival (else an injected message could invent an idle gap).
      if (event.data?.target !== 'next-turn') continue;
      for (const message of event.data?.inserted ?? []) {
        if (!candidateIds.has(message.id)) continue;
        // Invalid/future arrival times cannot prove an idle interval.
        if (!validTime(event.time) || event.time > now) return null;
        arrivedAt = Math.min(arrivedAt, event.time);
        arrivals.set(message.id, event.time);
      }
      // Older inserts can only move this upper bound earlier. Once the gap is
      // too short, neither a requeue nor a missing arrival can make it expire.
      if (lastActivity && arrivedAt - lastActivity.time <= minutes * 60_000) return null;
      continue;
    }
    if (lastActivity) continue; // Older events can locate arrivals, not newer activity.
    if (event.type === 'compaction/end' && compactedAfterActivity === null) compactedAfterActivity = !event.data?.error;
    if (!resumedTurn) {
      if (event.type === 'turn/start') { resumedTurn = true; continue; }
      // Input injected during an active tool/model loop is not a resumed chat.
      if (['step/start', 'turn/end', 'assistant/message', 'tool/call', 'tool/result'].includes(event.type)) return null;
      continue;
    }
    if (isExternalFoldEvent(event, session)) continue;
    const activity = event.type === 'assistant/message' || event.type === 'tool/call' || event.type === 'tool/result' ||
      (event.type === 'user/message' && isUserInput(event.data));
    if (!activity) continue;
    // There has been no new conversation work since a successful compaction.
    if (compactedAfterActivity || !validTime(event.time)) return null;
    lastActivity = {seq, time:event.time};
    // A short (or backwards) interval is conclusive without scanning the older
    // log. Expired intervals still need the original inserts for every input.
    if (arrivedAt - lastActivity.time <= minutes * 60_000) return null;
  }
  // Structural membership: only payload messages actually delivered through the
  // next-turn queue count as this turn's trigger; next-step-only injections do
  // not. A next-turn trigger we cannot anchor (truncated log) simply yields no
  // fold rather than a guessed gap.
  if (arrivals.size === 0 || !lastActivity || lastActivity.time > arrivedAt) return null;
  const elapsedMs = arrivedAt - lastActivity.time;
  return elapsedMs > minutes * 60_000 ? { lastActivitySeq:lastActivity.seq, lastActivityAt:lastActivity.time, arrivedAt, elapsedMs } : null;
}
