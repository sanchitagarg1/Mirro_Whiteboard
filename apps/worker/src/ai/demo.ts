import type { z } from 'zod';
import { demoCritique } from './demo-critique';
import { demoDiagram } from './demo-diagram';
import { demoSummary } from './demo-summary';
import type { GraphEdgeForModel, GraphNodeForModel, ObjectForModel, StickyForModel, ThemeForMerge } from './prompts';
import type { AiProvider, Generated, Prompt } from './provider';

/** What the demo provider is asked to do: the same request as the prompt, as data. */
export type DemoTask =
  | { kind: 'cluster'; stickies: StickyForModel[] }
  | { kind: 'merge-themes'; themes: ThemeForMerge[] }
  | { kind: 'diagram'; prompt: string }
  | { kind: 'summary'; objects: ObjectForModel[] }
  | { kind: 'critique'; nodes: GraphNodeForModel[]; edges: GraphEdgeForModel[] }
  | { kind: 'voice-ideas'; transcript: string };

/**
 * The built-in provider (section 6), used only when no API key is set, so every AI flow can be tried locally and in
 * tests. It is deterministic: the same notes always give the same themes. It never sees a key and never calls out.
 * The interface labels its results "Demo AI, no key set".
 */
export function demoProvider(): AiProvider {
  return {
    name: 'demo',
    model: 'built-in',
    async generate<T>(schema: z.ZodType<T>, prompt: Prompt): Promise<Generated<T>> {
      const value = answer(prompt.task);
      return { value: schema.parse(value), provider: 'demo', model: 'built-in' };
    },
  };
}

const MAX_THEMES = 8;

/** Groups notes by the words they share: the word most notes have becomes a theme, then the next, and so on. */
export function demoCluster(stickies: readonly StickyForModel[]) {
  const words = stickies.map((sticky) => keywords(sticky.text));
  const unplaced = new Set(stickies.map((_, index) => index));
  const themes: Array<{ label: string; reason: string; aliases: string[] }> = [];
  while (themes.length < MAX_THEMES) {
    const counts = new Map<string, number>();
    for (const index of unplaced) for (const word of words[index] ?? []) counts.set(word, (counts.get(word) ?? 0) + 1);
    const best = [...counts]
      .filter(([, count]) => count >= 2)
      .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0))[0];
    if (!best) break;
    const [word] = best;
    const members = [...unplaced].filter((index) => words[index]?.has(word));
    for (const index of members) unplaced.delete(index);
    themes.push({
      label: capitalise(word).slice(0, 40),
      reason: `Notes that mention "${word}".`,
      aliases: members.map((index) => stickies[index]?.alias ?? ''),
    });
  }
  return { themes };
}

/** Merges themes with the same label (ignoring case), largest first, at most 12. */
export function demoMerge(themes: readonly ThemeForMerge[]) {
  const groups = new Map<string, { label: string; reason: string; themes: string[]; size: number }>();
  for (const theme of themes) {
    const key = theme.label.toLowerCase();
    const group = groups.get(key) ?? { label: theme.label, reason: theme.reason, themes: [], size: 0 };
    group.themes.push(theme.id);
    group.size += theme.size;
    groups.set(key, group);
  }
  return {
    groups: [...groups.values()]
      .sort((a, b) => b.size - a.size || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0))
      .slice(0, 12)
      .map(({ label, reason, themes }) => ({ label, reason, themes })),
  };
}

const STOP_WORDS = new Set(
  `the and for are but not you all any can had her was one our out has his how its may new now old see two who
  did get let put say she too use that with have this will your from they want been more when were what them than
  then into just like some time very also only over such make most must even much need should would could there
  their about which these those after other because while where again being both each few many same here why yes
  does done ever every still upon onto off per via etc lot lots really thing things maybe before`.split(/\s+/),
);

/** The words of a note that can name a theme: three letters or more, not filler, plurals folded ("users" = "user"). */
export function keywords(text: string): Set<string> {
  const found = new Set<string>();
  for (const raw of text.toLowerCase().match(/\p{L}[\p{L}\p{N}'-]*/gu) ?? []) {
    let word = raw.replace(/'s$/, '').replace(/^['-]+|['-]+$/g, '');
    if (word.length > 4 && word.endsWith('s') && !word.endsWith('ss')) word = word.slice(0, -1);
    if (word.length >= 3 && !STOP_WORDS.has(word)) found.add(word);
  }
  return found;
}

const capitalise = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

/** The demo's answer for each kind of request. */
function answer(task: DemoTask): unknown {
  switch (task.kind) {
    case 'cluster':
      return demoCluster(task.stickies);
    case 'merge-themes':
      return demoMerge(task.themes);
    case 'diagram':
      return demoDiagram(task.prompt);
    case 'summary':
      return demoSummary(task.objects);
    case 'critique':
      return demoCritique(task.nodes, task.edges);
    case 'voice-ideas':
      return demoIdeas(task.transcript);
  }
}

/** The demo's split of a transcript: one idea per sentence, without leading filler ("We should", "Let's", "Maybe"). */
export function demoIdeas(transcript: string) {
  const ideas = transcript
    .split(/(?<=[.!?])\s+|\n+/)
    .map((sentence) =>
      sentence
        .replace(/^(we should|let's|let us|maybe|i think|also|and)\s+/i, '')
        .replace(/[.!?]+$/, '')
        .trim(),
    )
    .filter((idea) => idea.length > 0)
    .map((idea) => (idea.charAt(0).toUpperCase() + idea.slice(1)).slice(0, 200));
  return { ideas: ideas.slice(0, 20) };
}
