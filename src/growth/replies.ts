import { excerpt, isVoiceExperience, type Experience } from './skills.js';

export function hasReply(event: Experience, id: string) {
  // A reaction received before a later fragment failed must remain withdrawable.
  return event.replyId === id || event.additionalReplyIds?.includes(id) ||
    event.voiceContext?.some(part => part.replyId === id) || event.chunkFeedback?.some(vote => vote.replyId === id);
}

// Voice clarifications can occur between two spoken answers.
export function keepPreviousAnswer(event: Experience) {
  if (event.replyId && event.answer !== undefined) {
    (event.voiceContext ??= []).push({ role: 'assistant', text: event.answer, replyId: event.replyId });
    delete event.answer;
  }
}

export function appendReply(event: Experience, replyId: string, content: string, additionalIds: string[] = []) {
  const answer = excerpt(content);
  const now = Date.now();
  if (isVoiceExperience(event)) {
    if (event.voiceContext?.some(turn => turn.replyId === replyId)) return false;
    if (event.replyId === replyId && event.answer === answer) return false;
    if (event.replyId !== replyId) keepPreviousAnswer(event);
    event.replyId = replyId;
    event.answer = answer;
  } else {
    // Multiple sends and Discord's automatic splits belong to one question.
    // Each excerpt is a single line so individual quotations remain identifiable.
    const ids = new Set(event.additionalReplyIds);
    const sends = event.answerIds ?? (event.replyId ? [event.replyId] : []);
    const times = event.answerTimes ?? sends.map(() => event.replyAt ?? event.signalAt ?? event.at);
    const answers = event.answer ? event.answer.split('\n') : sends.map(() => '');
    const index = sends.indexOf(replyId);
    if (index < 0) {
      if (ids.has(replyId)) return false;
      if (event.replyId) ids.add(replyId);
      else event.replyId = replyId;
      sends.push(replyId);
      times.push(now);
      answers.push(answer);
    } else {
      // Editing an existing send must not replace the other replies.
      if (answers[index] === answer) return false;
      answers[index] = answer;
      times[index] = now;
    }
    for (const id of additionalIds) if (id !== event.replyId) ids.add(id);
    if (ids.size) event.additionalReplyIds = [...ids];
    if (sends.length > 1) {
      event.answerIds = sends;
      event.answerTimes = times;
    }
    event.answer = answers.some(Boolean) ? answers.join('\n') : '';
  }
  event.replyAt = now;
  return true;
}

// One effective rating per question. The newest remaining reaction wins,
// including after removing one of two different emojis on the same message.
export function updateFeedback(event: Experience, replyId: string, value: 'up' | 'down', remove: boolean) {
  // Older single-message answers persisted just the effective rating.
  const votes: NonNullable<Experience['chunkFeedback']> = event.chunkFeedback ?? (event.feedback && event.replyId
    ? [{ replyId: event.replyId, value: event.feedback }] : []);
  const index = votes.findIndex(v => v.replyId === replyId && v.value === value);
  if (remove && index === -1) return false;
  if (!remove && index >= 0 && index === votes.length - 1) return false;
  if (index >= 0) votes.splice(index, 1);
  // Preserve the best available date for old ratings before a newer one hides them.
  for (const vote of votes) {
    if (vote.value === 'down') vote.at ??= event.downAt ?? event.signalAt ?? event.at;
  }
  if (!remove) votes.push({ replyId, value, at: Date.now() });
  event.chunkFeedback = votes;
  const latest = votes.at(-1);
  event.feedback = latest?.value;
  if (latest?.value === 'down') event.downAt = latest.at;
  else delete event.downAt;
  return true;
}
