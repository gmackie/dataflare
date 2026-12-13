import { DAY_MS } from '@dataflare/core/time';
import { z } from 'zod/v4';
import type { Env } from '../env.ts';
import { HttpError, readJson } from '../http.ts';
import { getProject, PROJECT_ID } from '../projects.ts';
import { getPolicy } from '../student-mode.ts';

export const launchScope = z.strictObject({ project: z.string().regex(PROJECT_ID) });
const launch = launchScope.extend({
  app: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  platform: z.enum(['ios', 'android']),
  channel: z.enum(['store', 'beta', 'internal']),
});

function checkNativeRequest(request: Request) {
  if (
    new URL(request.url).search ||
    ['origin', 'authorization', 'cookie', 'referer'].some((h) => request.headers.has(h))
  )
    throw new HttpError(
      403,
      'Send an anonymous native launch without credentials or browser context.',
    );
  if (request.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json')
    throw new HttpError(415, 'Send a JSON launch counter.');
  if (Number(request.headers.get('content-length')) > 256)
    throw new HttpError(413, 'Launch counter exceeds 256 bytes.');
}

// Public, like browser ingest. Never treat the reported channel as proof of an install.
export async function countLaunch(env: Env, request: Request, now: number) {
  checkNativeRequest(request);
  const parsed = launch.safeParse(await readJson(request, 256));
  if (!parsed.success) throw new HttpError(400, 'Send only project, app, platform and channel.');
  const { project, app, platform, channel } = parsed.data;
  const approved = env.GLASS_MOBILE_COUNTERS?.split(',').map((s) => s.trim());
  if (
    !approved?.includes([project, app, channel].join(':')) ||
    !(await getProject(env.DB, project))
  )
    throw new HttpError(403, 'This app and release channel are not enabled for anonymous counts.');
  await getPolicy(env.DB, project);
  const day = Math.floor(now / DAY_MS) * DAY_MS;
  await env.DB.prepare(`INSERT INTO mobile_launch_counts(project,app,platform,channel,day_ms)
    VALUES(?,?,?,?,?) ON CONFLICT(project,day_ms,app,platform,channel)
    DO UPDATE SET launches=launches+1`)
    .bind(project, app, platform, channel, day)
    .run();
}

export async function launchReport(env: Env, project: string, now: number) {
  const policy = await getPolicy(env.DB, project);
  const days = Math.min(7, policy?.retention_days ?? 7, Number(env.GLASS_RETENTION_DAYS) || 7);
  const { results } =
    await env.DB.prepare(`SELECT day_ms,app,platform,channel,launches FROM mobile_launch_counts
    WHERE project=? AND day_ms>=? ORDER BY day_ms DESC,app,platform,channel`)
      .bind(project, now - days * DAY_MS)
      .all();
  return {
    project,
    days,
    counts: results,
    summary:
      'Anonymous launch counts by UTC day. Reports can repeat and cannot establish unique users or installs.',
  };
}
