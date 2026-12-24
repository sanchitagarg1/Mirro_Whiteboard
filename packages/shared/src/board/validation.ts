import { z } from 'zod';
import { OBJECT_TYPES } from './types';
import { isValidZ } from './z-order';

/**
 * Input rules for creating and changing objects (section 1). The API returns 400 with the Zod message when they
 * fail. Rules that depend on the document (does the parent exist, is it a frame) are checked by the operations.
 *
 * Zod 4's z.number() already rejects NaN and Infinity, which covers "reject non-finite values".
 */
export const LIMITS = {
  /** Far beyond any real board, small enough that sums of coordinates stay exact. */
  coordinate: 1e9,
  text: 20_000,
  id: 64,
} as const;

const coordinate = z.number().min(-LIMITS.coordinate).max(LIMITS.coordinate);
const objectRef = z.string().min(1).max(LIMITS.id).nullable();
const color = z
  .string()
  .regex(/^(#[0-9a-fA-F]{6}|[a-z][a-z0-9-]{0,31})$/, 'expected #rrggbb or a colour name such as "yellow"');
const zValue = z.string().max(64).refine(isValidZ, 'invalid z value');
const text = z.string().max(LIMITS.text);

/** Shapes need a non-negative size. A connector's w and h may be negative: the line can point in any direction. */
function sizeRule(
  value: { type?: string | undefined; w?: number | undefined; h?: number | undefined },
  ctx: z.RefinementCtx,
) {
  if (value.type === undefined || value.type === 'connector') return;
  for (const key of ['w', 'h'] as const) {
    const size = value[key];
    if (size !== undefined && size < 0) {
      ctx.addIssue({ code: 'custom', path: [key], message: `${key} must be 0 or more for a ${value.type}` });
    }
  }
}

/**
 * POST body. Unknown keys are dropped rather than rejected (section 1 only defines PATCH strictly), and an `id` in
 * the body is ignored: the server creates every id (section 6, "The server creates all ids").
 */
export const createObjectInputSchema = z
  .object({
    type: z.enum(OBJECT_TYPES),
    x: coordinate,
    y: coordinate,
    w: coordinate,
    h: coordinate,
    text: text.default(''),
    color: color.nullable().optional(),
    z: zValue.optional(),
    parentId: objectRef.optional(),
    from: objectRef.optional(),
    to: objectRef.optional(),
    locked: z.boolean().optional(),
  })
  .superRefine(sizeRule);

export type CreateObjectInput = z.output<typeof createObjectInputSchema>;

/**
 * PATCH body: only the fields sent are changed. Strict: `id`, `createdBy` and any unknown key are rejected
 * (section 1: "Reject changes to id and unknown or non-finite values"). An empty body is rejected too.
 */
export const objectPatchSchema = z
  .strictObject({
    type: z.enum(OBJECT_TYPES).optional(),
    x: coordinate.optional(),
    y: coordinate.optional(),
    w: coordinate.optional(),
    h: coordinate.optional(),
    text: text.optional(),
    color: color.nullable().optional(),
    z: zValue.optional(),
    parentId: objectRef.optional(),
    from: objectRef.optional(),
    to: objectRef.optional(),
    locked: z.boolean().optional(),
  })
  .refine((patch) => Object.keys(patch).length > 0, {
    message: 'nothing to change: send at least one field',
    // Only when nothing else is wrong: `{"id": "x"}` should report the forbidden key, not also "nothing to change".
    when: (payload) => payload.issues.length === 0,
  })
  .superRefine(sizeRule);

export type ObjectPatch = z.output<typeof objectPatchSchema>;
