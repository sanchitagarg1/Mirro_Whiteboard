import type { SummaryOutput } from '@mirro/shared';
import { demoCluster, keywords } from './demo';
import type { ObjectForModel } from './prompts';

const DECISION = /\b(decided|decision|agreed|approved|we will go with|final)\b/i;
const QUESTION = /\?\s*$|^\s*(q:|question\b)/i;
/** Asks for something: a to-do word, a leading imperative ("Fix the login bug"), an @mention, or will/must/should. */
const ACTION =
  /^\s*(todo|to do|action|task|fix|add|update|write|send|create|review|ship|call|email|schedule|prepare|check|follow up)\b|@\p{L}|\b(will|needs? to|must|should)\b/iu;
const OWNER =
  /@([\p{L}][\p{L}\p{N}_-]*)|\bowner:\s*([\p{L}][\p{L}\p{N} _-]*?)(?=[,.;]|$)|^\s*([\p{Lu}][\p{Ll}]+) (?:will|to)\b/u;
const DUE =
  /\b(?:by|due|before)\s+((?:mon|tues|wednes|thurs|fri|satur|sun)day|tomorrow|today|next week|end of (?:day|week|month)|\d{1,2}[/.-]\d{1,2}(?:[/.-]\d{2,4})?|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]* \d{1,2})\b/i;

/**
 * The demo provider's summaries (no key set). Deterministic: themes from the words notes share, decisions from
 * notes that say so, questions from notes ending in "?", action items from notes that ask for something, with an
 * owner only from "@name", "Owner: name" or "Name will ..." written on the note, and a due date only if written.
 */
export function demoSummary(objects: readonly ObjectForModel[]): SummaryOutput {
  const counts = new Map<string, number>();
  for (const object of objects) for (const word of keywords(object.text)) counts.set(word, (counts.get(word) ?? 0) + 1);
  const common = [...counts]
    .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1))
    .slice(0, 3)
    .map(([word]) => word);
  const clip = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, 200);

  const themes = demoCluster(objects.map(({ alias, text }) => ({ alias, text }))).themes.map((theme) => ({
    text: `${theme.label}: ${theme.aliases.length} notes`,
    sources: theme.aliases,
  }));
  const decisions = objects
    .filter((o) => DECISION.test(o.text))
    .map((o) => ({ text: clip(o.text), sources: [o.alias] }));
  const openQuestions = objects
    .filter((o) => QUESTION.test(o.text))
    .map((o) => ({ text: clip(o.text), sources: [o.alias] }));
  const actionItems = objects
    .filter((o) => !QUESTION.test(o.text) && !DECISION.test(o.text) && ACTION.test(o.text))
    .map((o) => {
      const owner = OWNER.exec(o.text);
      const due = DUE.exec(o.text);
      return {
        task: clip(o.text),
        owner: owner ? (owner[1] ?? owner[2] ?? owner[3] ?? '').trim() || null : null,
        due: due?.[1] ?? null,
        sources: [o.alias],
      };
    });

  const notes = `${objects.length} ${objects.length === 1 ? 'note' : 'notes'}`;
  const voted = objects
    .filter((o) => (o.votes ?? 0) > 0)
    .sort((a, b) => (b.votes ?? 0) - (a.votes ?? 0))
    .slice(0, 2);
  const mostVoted = voted.length
    ? ` Most votes: ${voted.map((o) => `"${clip(o.text).slice(0, 60)}" (${o.votes})`).join(', ')}.`
    : '';
  return {
    overview:
      (common.length
        ? `${notes} on the board. The words that come up most: ${common.join(', ')}.`
        : `${notes} on the board.`) + mostVoted,
    themes: themes.slice(0, 8),
    decisions: decisions.slice(0, 10),
    openQuestions: openQuestions.slice(0, 10),
    actionItems: actionItems.slice(0, 15),
  };
}
