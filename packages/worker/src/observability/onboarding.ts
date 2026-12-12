import { timingSafeEqual } from '@dataflare/core/hash';
import { observeKey, observeTargets, type Target } from '@dataflare/core/observe';
import type { Env } from '../env.ts';
import { HttpError } from '../http.ts';
import { getProject } from '../projects.ts';
import { bucketOf } from '../stores/telemetry-d1.ts';
import { otlpEndpoints } from './otlp.ts';

export function approvedTargets(env: Env): Target[] {
  if (!env.GLASS_OBSERVE_TARGETS || !env.GLASS_PUBLIC_URL) return [];
  try {
    const targets = observeTargets.parse(JSON.parse(env.GLASS_OBSERVE_TARGETS));
    const unique = (keys: string[]) => new Set(keys).size === targets.length;
    if (
      unique(targets.map((t) => t.project)) &&
      unique(targets.map((t) => t.worker)) &&
      unique(targets.map((t) => t.app + '/' + t.stage)) &&
      targets.every((t) => new Set(t.routes).size === t.routes.length)
    )
      return targets;
  } catch {
    /* Fail closed on invalid policy. */
  }
  throw new HttpError(503, 'Review deployment trace targets');
}

export function approved(env: Env, project: string) {
  const target = approvedTargets(env).find((t) => t.project === project);
  if (!target) throw new HttpError(403, 'Target disabled', 'Review the deployment allowlist.');
  return target;
}

/** Only called on the corresponding endpoint. Never an API, log, or fleet credential. */
export async function observeGrant(request: Request, env: Env, use: 'onboard' | 'traces') {
  const token = request.headers.get('Authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1];
  if (!token?.startsWith(use + '.') || !env.GLASS_ADMIN_KEY) return;
  const target = approved(env, token.split('.')[1] ?? '');
  if (!timingSafeEqual(token, await observeKey(env.GLASS_ADMIN_KEY, target, use)))
    throw new HttpError(401, 'Invalid Observe credential');
  if (use === 'traces') {
    if (request.headers.get('X-Dataflare-Project') !== target.project)
      throw new HttpError(403, 'Trace project mismatch');
    await requireAssignment(env, target);
  }
  return target;
}

async function requireAssignment(env: Env, target: Target) {
  const { project, worker } = target;
  if ((await getProject(env.DB, project))?.settings.worker !== worker)
    throw new HttpError(404, 'Ensure the trace project and Worker assignment first');
  return project;
}

export async function verifyReceipt(env: Env, target: Target, to = Date.now()) {
  const project = await requireAssignment(env, target);
  const from = bucketOf(to - 3_600_000);
  const endpoints = await otlpEndpoints(env.DB, project, from, to, undefined, { service: project });
  const rows = await Promise.all(
    target.routes.map(async (route) => {
      const metric = endpoints.find((e) => e.name === route);
      if (!metric) return null;
      const row = await env.DB.prepare(
        `SELECT json_extract(attributes, '$."http.response.status_code"') AS code FROM spans
       WHERE project = ? AND service = ? AND name = ? AND parent_id = '' AND start_ms >= ? AND start_ms < ?
       ORDER BY start_ms DESC LIMIT 1`,
      )
        .bind(project, project, route, from, to)
        .first<{ code: unknown }>();
      const code = row?.code;
      const sample =
        typeof code === 'number' && Number.isInteger(code) && code >= 100 && code <= 599
          ? { 'http.response.status_code': code }
          : null;
      return {
        route,
        requests: metric.requests,
        errors: metric.errors,
        nonErrors: metric.requests - metric.errors,
        latencyMs: metric.latency,
        sample,
      };
    }),
  );
  return { from, to, received: rows.some(Boolean), routes: rows.filter(Boolean) };
}
