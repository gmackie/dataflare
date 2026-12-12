/** Deployment policy, never supplied by an MCP client. */
import { z } from 'zod/v4';
import { hmacSha256Hex } from './hash.ts';

const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);
export const stageInput = z.strictObject({
  project: slug,
  stage: z.enum(['staging', 'production']),
});
export const observeTargets = z
  .array(
    stageInput.extend({
      app: slug,
      worker: slug,
      variable: z.string().regex(/^[A-Z][A-Z0-9_]{0,99}$/),
      events: z
        .array(z.string().regex(/^[a-z][a-z0-9_]{0,62}$/))
        .max(20)
        .default([]),
      routes: z.array(slug).min(1).max(20),
    }),
  )
  .max(50);
export type Target = z.infer<typeof observeTargets>[number];

export function destination(target: Target) {
  const { project, stage, worker, app, variable } = target;
  return { project, stage, worker, app, variable };
}

/** Domain-separated from one another and from the fleet-wide server key. */
export async function observeKey(root: string, target: Target, use: 'traces' | 'onboard') {
  const message = JSON.stringify(['dataflare:observe:v2', use, destination(target)]);
  return use + '.' + target.project + '.' + (await hmacSha256Hex(root, message));
}
