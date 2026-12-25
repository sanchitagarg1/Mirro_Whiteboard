import { type AiProviderName, type ClusterOutput, clusterOutputSchema } from '@mirro/shared';
import { z } from 'zod';
import { clusterPrompt, mergeThemesPrompt, type StickyForModel } from './prompts';
import type { AiProvider } from './provider';

/** What the model returns when merging the themes of several batches. */
export const mergeOutputSchema = z.strictObject({
  groups: z
    .array(
      z.strictObject({
        label: z.string().trim().min(1).max(60),
        reason: z.string().trim().max(240),
        themes: z.array(z.string().max(12)).max(200),
      }),
    )
    .max(12),
});

/** Stickies per model call. Larger selections are clustered batch by batch, then the themes are merged. */
export const CLUSTER_BATCH_SIZE = 60;

/**
 * Section 6 (a). One call for a normal selection. For a large one: a call per batch, then one call that merges the
 * batches' themes into at most 12. Aliases a model invents, or takes from another batch, are dropped here; the server
 * then puts every sticky left out into "Other".
 */
export async function clusterStickies(
  stickies: readonly StickyForModel[],
  provider: AiProvider,
  { signal, batchSize = CLUSTER_BATCH_SIZE }: { signal?: AbortSignal; batchSize?: number } = {},
): Promise<{ output: ClusterOutput; provider: AiProviderName }> {
  const batches: StickyForModel[][] = [];
  for (let i = 0; i < stickies.length; i += batchSize) batches.push(stickies.slice(i, i + batchSize));

  const found: ClusterOutput['themes'] = [];
  let used: AiProviderName = provider.name;
  for (const batch of batches) {
    const answer = await provider.generate(clusterOutputSchema, clusterPrompt(batch), { signal });
    used = answer.provider;
    const allowed = new Set(batch.map((sticky) => sticky.alias.toLowerCase()));
    for (const theme of answer.value.themes) {
      const aliases = theme.aliases.filter((alias) => allowed.has(alias.trim().toLowerCase()));
      if (aliases.length > 0) found.push({ ...theme, aliases });
    }
  }
  if (batches.length === 1) return { output: { themes: found }, provider: used };

  const listed = found.map((theme, index) => ({
    id: `t${index + 1}`,
    label: theme.label,
    reason: theme.reason,
    size: theme.aliases.length,
  }));
  const merged = await provider.generate(mergeOutputSchema, mergeThemesPrompt(listed), { signal });
  const byId = new Map(listed.map((theme, index) => [theme.id, found[index]]));
  const taken = new Set<string>();
  const themes = merged.value.groups
    .map((group) => ({
      label: group.label,
      reason: group.reason,
      aliases: group.themes.flatMap((id) => {
        const key = id.trim().toLowerCase();
        if (taken.has(key)) return [];
        taken.add(key);
        return byId.get(key)?.aliases ?? [];
      }),
    }))
    .filter((theme) => theme.aliases.length > 0);
  return { output: clusterOutputSchema.parse({ themes }), provider: merged.provider };
}
