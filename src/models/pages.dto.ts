import { z } from 'zod';

const slug = z
  .string()
  .max(80)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'use lower-case letters, numbers and single dashes');

/** What goes in the URL: /content/pages/<slug>. */
export const pageSlugSchema = slug;

export const submitChangeSchema = z.object({
  slug,
  title: z.string().trim().min(1).max(200),
  /** Markdown. Rendered by the public site, which only keeps a small safe set of tags. */
  body: z.string().min(1).max(200_000),
  /** The `blob` of the page when the editor opened it, or null when creating a new page. */
  baseBlob: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .nullable(),
});
export type SubmitChangeDto = z.infer<typeof submitChangeSchema>;

export const rejectChangeSchema = z.object({
  reason: z.string().trim().max(500).optional(),
});
export type RejectChangeDto = z.infer<typeof rejectChangeSchema>;
