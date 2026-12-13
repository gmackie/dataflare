/** Llavero agent API. All destinations come from reviewed policy. No response body leaves here. */
import { sha256Hex } from '@dataflare/core/hash';
import { destination, observeKey, type Target } from '@dataflare/core/observe';
import { z } from 'zod/v4';
import type { Env } from '../env.ts';

type State = 'issuing' | 'ready' | 'sending' | 'confirmed';
interface Entry {
  state: State;
  version_id: string | null;
  key_digest: string;
}
const root = 'https://keys.gmac.io/api/llavero/agent/';
const version = z.object({ id: z.string().min(1).max(200), credential: z.string() });
const binding = z.object({ id: z.string(), credential: z.string(), destination: z.string() });
const receipt = z.object({
  binding: z.string(),
  credential: z.string(),
  destination: z.string(),
  versionId: z.string(),
  status: z.string(),
});

function policy(target: Target) {
  const { app, stage, variable, project } = destination(target);
  const credential = app + '-' + stage + '-dataflare-traces';
  return {
    project,
    credential,
    id: credential + '-forgegraph',
    destination: 'forgegraph-stage-secret:' + app + '/' + stage + '/' + variable,
  };
}

type Policy = ReturnType<typeof policy>;

function client(env: Env) {
  const headers = new Headers({
    'Content-Type': 'application/json',
    Accept: 'application/json',
    Authorization: 'Bearer ' + env.GLASS_LLAVERO_TOKEN,
  });
  if (env.GLASS_LLAVERO_ACCESS_ID || env.GLASS_LLAVERO_ACCESS_SECRET) {
    if (!env.GLASS_LLAVERO_ACCESS_ID || !env.GLASS_LLAVERO_ACCESS_SECRET)
      throw new Error('Incomplete Access configuration');
    headers.set('CF-Access-Client-Id', env.GLASS_LLAVERO_ACCESS_ID);
    headers.set('CF-Access-Client-Secret', env.GLASS_LLAVERO_ACCESS_SECRET);
  }
  return async (path: string, body?: object): Promise<unknown> => {
    const r = await fetch(root + path, {
      method: body ? 'POST' : 'GET',
      headers,
      // workerd rejects 'error'. Return redirects to the !ok check without forwarding secrets.
      redirect: 'manual',
      signal: AbortSignal.timeout(8000),
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!r.ok) throw new Error('Llavero request failed');
    return r.json();
  };
}

type Client = ReturnType<typeof client>;

async function preflight(api: Client, p: Policy) {
  const { bindings } = z.object({ bindings: z.array(binding) }).parse(await api('bindings'));
  const matches = bindings.filter(
    (b) => b.credential === p.credential || b.id === p.id || b.destination === p.destination,
  );
  const b = matches[0];
  if (
    matches.length !== 1 ||
    !b ||
    b.id !== p.id ||
    b.credential !== p.credential ||
    b.destination !== p.destination
  )
    return false;
  const { credentials } = z
    .object({
      credentials: z.array(
        z.object({
          ref: z.string(),
          retrievableBy: z.array(z.string()),
          latestVersion: version.nullable(),
          versions: z.number(),
        }),
      ),
    })
    .parse(await api('credentials'));
  const c = credentials.find((c) => c.ref === p.credential);
  return c && c.retrievableBy.length === 0 ? c : false;
}

async function entry(env: Env, project: string) {
  return env.DB.prepare(
    'SELECT state, version_id, key_digest FROM trace_delivery WHERE project = ?',
  )
    .bind(project)
    .first<Entry>();
}

async function transition(env: Env, p: Policy, from: State, to: State, id: string) {
  const result = await env.DB.prepare(
    'UPDATE trace_delivery SET state = ?, version_id = ?, updated_at = ? WHERE project = ? AND state = ?',
  )
    .bind(to, id, Date.now(), p.project, from)
    .run();
  return result.meta.changes === 1;
}

// Claim before intake. If the response is lost we cannot prove which version was written.
// Leave the claim for reconciliation instead of guessing "latest" or rotating on retry.
async function issue(env: Env, api: Client, p: Policy, value: string, digest: string) {
  const claim = await env.DB.prepare(
    "INSERT INTO trace_delivery (project,state,key_digest,updated_at) VALUES (?, 'issuing', ?, ?) ON CONFLICT (project) DO NOTHING",
  )
    .bind(p.project, digest, Date.now())
    .run();
  if (!claim.meta.changes) return;
  const result = z
    .object({ version })
    .parse(await api('credentials/' + p.credential + '/versions', { value }));
  if (result.version.credential !== p.credential) return;
  await transition(env, p, 'issuing', 'ready', result.version.id);
}

function matchesReceipt(r: z.infer<typeof receipt>, p: Policy, id: string) {
  return (
    r.binding === p.id &&
    r.credential === p.credential &&
    r.destination === p.destination &&
    r.versionId === id &&
    r.status === 'delivered'
  );
}

async function confirm(env: Env, api: Client, p: Policy, row: Entry, write: boolean) {
  const id = row.version_id;
  if (!id) return 'reconciliation_required';
  if (row.state === 'ready' && !write) return 'ready';
  const send = write && row.state === 'ready' && (await transition(env, p, 'ready', 'sending', id));
  // A timeout or uncertain receipt must never cause an automatic second write.
  const records = send
    ? [
        z.object({ receipt }).parse(await api('bindings/' + p.id + '/deliver', { versionId: id }))
          .receipt,
      ]
    : z.object({ receipts: z.array(receipt) }).parse(await api('receipts')).receipts;
  if (!records.some((r) => matchesReceipt(r, p, id))) return 'reconciliation_required';
  if (row.state !== 'confirmed') await transition(env, p, 'sending', 'confirmed', id);
  return 'confirmed';
}

async function reconcile(env: Env, target: Target, write: boolean) {
  const p = policy(target);
  const api = client(env);
  const current = await preflight(api, p);
  if (!current) return 'binding_required';
  const value = await observeKey(env.GLASS_ADMIN_KEY!, target, 'traces');
  const digest = await sha256Hex(value);
  let row = await entry(env, p.project);
  if (!row) {
    if (current.latestVersion || current.versions !== 0) return 'conflict';
    if (!write) return 'missing';
    await issue(env, api, p, value, digest);
    row = await entry(env, p.project);
  } else if (row.version_id && row.version_id !== current.latestVersion?.id) return 'conflict';
  if (!row) return 'reconciliation_required';
  if (row.key_digest !== digest) return 'conflict';
  return confirm(env, api, p, row, write);
}

export async function traceDelivery(env: Env, target: Target, write: boolean) {
  if (!env.GLASS_LLAVERO_TOKEN) return 'unconfigured';
  try {
    return await reconcile(env, target, write);
  } catch {
    return 'unconfirmed';
  }
}
