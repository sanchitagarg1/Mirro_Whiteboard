import type * as Y from 'yjs';
import { z } from 'zod';
import { createObject, type OperationContext } from '../board/operations';
import { AI_PROVIDERS, type ViewportBox } from './jobs';
import { findFreeSpot, occupiedBoxes } from './place';

/**
 * Bonus 2, "Voice to stickies" (section 6): record in the browser, transcribe on the server, split into separate
 * ideas, preview, then add as stickies. The recording is uploaded once and kept only until its job is done.
 */
export const VOICE_LIMITS = {
  /** Longest recording the browser makes. */
  seconds: 60,
  /** Largest upload accepted (a minute of speech in WebM/Opus is well under 1 MB). */
  bytes: 10 * 1024 * 1024,
  ideas: 20,
} as const;

/** What the model returns when splitting a transcript: the separate ideas, each a short sticky's worth. */
export const voiceIdeasSchema = z.strictObject({
  ideas: z.array(z.string().trim().min(1).max(200)).max(VOICE_LIMITS.ideas),
});

/** What a voice job hands back to the person who recorded it (stored on the job, never applied by the server). */
export const voiceResultSchema = z.strictObject({
  transcript: z.string().max(5000),
  ideas: z.array(z.string().trim().min(1).max(200)).max(VOICE_LIMITS.ideas),
  /** Which provider transcribed it ("demo": a sample transcript, not the recording). */
  transcribedBy: z.enum(AI_PROVIDERS),
});
export type VoiceResult = z.infer<typeof voiceResultSchema>;

/** As stored on the job: the recording itself is in its own table. */
export interface VoiceInput {
  contentType: string;
  bytes: number;
}

const STICKY = { w: 200, h: 150 };
const GAP = 24;
const PER_ROW = 4;

/**
 * Adds the chosen ideas as stickies, in a grid in the free space nearest the person's view, as one change of theirs
 * (it is their edit, made with their origin, so Ctrl+Z removes them all at once). Returns the new ids.
 */
export function addIdeaStickies(
  doc: Y.Doc,
  ideas: readonly string[],
  near: ViewportBox,
  { origin, createdBy = null }: OperationContext & { createdBy?: string | null },
): string[] {
  const kept = ideas.map((idea) => idea.trim()).filter(Boolean);
  if (kept.length === 0) return [];
  return doc.transact(() => {
    const cols = Math.min(PER_ROW, kept.length);
    const rows = Math.ceil(kept.length / cols);
    const size = { w: cols * STICKY.w + (cols - 1) * GAP, h: rows * STICKY.h + (rows - 1) * GAP };
    const at = findFreeSpot(occupiedBoxes(doc), size, near);
    return kept.map((text, index) =>
      createObject(
        doc,
        {
          type: 'sticky',
          x: at.x + (index % cols) * (STICKY.w + GAP),
          y: at.y + Math.floor(index / cols) * (STICKY.h + GAP),
          w: STICKY.w,
          h: STICKY.h,
          text,
          color: 'yellow',
        },
        { origin, createdBy },
      ),
    );
  }, origin);
}
