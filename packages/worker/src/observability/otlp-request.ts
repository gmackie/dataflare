/**
 * What the OTLP endpoints share: reading the request body, and deciding which project each
 * resource (service) belongs to.
 *
 * A resource goes to a project by, in order: the X-Dataflare-Project header (which applies to
 * the whole request), its `dataflare.project` attribute, a project listing its `service.name`
 * in the `services` setting, then the project whose id is the service name (without a -web,
 * -api, -app, -worker, -onebox, -server or -console suffix). Previews (-beta, -staging,
 * -preview, -pr-N) and unknown services map to no project and are dropped.
 */

import type { D1Database } from '../env.ts';
import { HttpError } from '../http.ts';
import { getProject, listProjects } from '../projects.ts';
import type { OtlpSource } from './otlp-parse.ts';

const PREVIEW = /-(beta|staging|preview|pr-\d+)$/;
const SUFFIX = /-(web|api|app|worker|onebox|server|console)$/;

/** Map a resource to its project, or null to drop it. */
export type ProjectResolver = (source: OtlpSource) => string | null;

async function serviceResolver(db: D1Database): Promise<ProjectResolver> {
  const projects = await listProjects(db);
  const ids = new Set(projects.map((p) => p.id));
  const explicit = new Map<string, string>();
  for (const p of projects) for (const s of p.settings.services ?? []) explicit.set(s, p.id);
  return ({ service, project }) => {
    if (project && ids.has(project)) return project;
    const named = explicit.get(service);
    if (named) return named;
    if (PREVIEW.test(service)) return null;
    if (ids.has(service)) return service;
    const base = service.replace(SUFFIX, '');
    return ids.has(base) ? base : null;
  };
}

async function headerProject(db: D1Database, header: string | null): Promise<string | null> {
  if (!header) return null;
  if (await getProject(db, header)) return header;
  throw new HttpError(
    404,
    `Unknown project "${header}"`,
    'Create it first, or leave X-Dataflare-Project out to route by service.name.',
  );
}

/** How this request's resources map to projects. */
export async function projectResolver(request: Request, db: D1Database): Promise<ProjectResolver> {
  const forced = await headerProject(db, request.headers.get('X-Dataflare-Project'));
  return forced ? () => forced : serviceResolver(db);
}

/** The request's JSON, gunzipped when the exporter compressed it (the OTLP default). */
async function readBody(request: Request): Promise<unknown> {
  const encoding = (request.headers.get('Content-Encoding') ?? 'identity').toLowerCase();
  if (encoding !== 'identity' && encoding !== 'gzip')
    throw new HttpError(
      415,
      `Content-Encoding ${encoding} is not supported`,
      'Send gzip or no compression.',
    );
  const stream =
    encoding === 'gzip' && request.body
      ? request.body.pipeThrough(new DecompressionStream('gzip'))
      : request.body;
  const text = await new Response(stream).text().catch(() => {
    throw new HttpError(400, 'The body could not be decompressed');
  });
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'The body is not JSON');
  }
}

/** The body of an OTLP/HTTP export. Only the JSON encoding is taken; protobuf answers 415. */
export async function readOtlp(request: Request): Promise<unknown> {
  const type = request.headers.get('Content-Type') ?? '';
  if (!type.includes('json'))
    throw new HttpError(
      415,
      'Only OTLP/HTTP with JSON encoding is supported',
      'Set OTEL_EXPORTER_OTLP_PROTOCOL=http/json, or encoding: json on a collector otlphttp exporter.',
    );
  return readBody(request);
}

/** Refuse an export with more records than one request may carry. */
export function checkBatchSize(total: number, limit: number, what: 'spans' | 'log records') {
  if (total > limit)
    throw new HttpError(
      413,
      `At most ${limit} ${what} per request`,
      what === 'spans'
        ? 'Lower the exporter batch size (OTEL_BSP_MAX_EXPORT_BATCH_SIZE, or send_batch_max_size on a collector).'
        : 'Lower the exporter batch size (OTEL_BLRP_MAX_EXPORT_BATCH_SIZE, or send_batch_max_size on a collector).',
    );
}

/**
 * Give each resource's records to `take` with their project. Returns how many records had no
 * project and were dropped.
 */
export function routeResources<R extends OtlpSource>(
  resources: R[],
  resolve: ProjectResolver,
  size: (resource: R) => number,
  take: (resource: R, project: string) => void,
): number {
  let rejected = 0;
  for (const resource of resources) {
    const project = resolve(resource);
    if (project) take(resource, project);
    else rejected += size(resource);
  }
  return rejected;
}
