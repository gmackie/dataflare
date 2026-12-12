/**
 * A Model Context Protocol server over Streamable HTTP, stateless.
 *
 * POST to `/mcp` for JSON or an event stream with progress and the final result.
 * Clients that can only speak stdio use the CLI bridge, `dataflare mcp`, which forwards to this endpoint.
 *
 * Spec: https://modelcontextprotocol.io/specification
 */

import { GLASS_VERSION, upgradeMessage } from '@dataflare/core/version';
import { z } from 'zod/v4';
import type { Scope } from '../auth.ts';
import { describeIssues, HttpError, isValidationError, json } from '../http.ts';
import type { GlassService } from '../service.ts';
import { panel, panelHtml } from './app.ts';
import { TOOLS, TOOLS_BY_NAME } from './tools.ts';

const onboarding = new Set([
  'capture_event',
  'verify_events',
  'list_onboarding_targets',
  'plan_trace_project',
  'ensure_trace_project',
  'onboard_trace_project',
  'verify_trace_project',
]);
const guide =
  'Call list_onboarding_targets, then plan_trace_project with the returned project and stage. Use onboard_trace_project for approved delivery. Check delivery=confirmed, then verify_trace_project after the application rollout. Use capture_event for approved verification events and verify_events to check receipt. Never request or display a key.';
const SUPPORTED_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const MAX_TEXT = 100_000;

export const INSTRUCTIONS = `Dataflare is the analytics for this product: web analytics, product analytics, session replay, feature flags and A/B tests, stored in the user's own Cloudflare account.
- For an app-specific product decision, call "list_product_questions", then "get_product_question" for its skill or "run_product_question" for an answer.
- Start with "overview" for a period, then "list_events" for exact event names before querying.
- Properties: built-in columns (path, browser, country, utm_source…), event properties ("plan" or "props.plan"), person properties ("person.plan").
- Times: ISO dates or relative offsets like "-30d"; ranges end at "now" by default.
- To debug a user problem: query_funnel or query_trends with a breakdown → list_replays (with_errors) → summarise_replay.
- To add tracking: "instrument" returns the exact code. Name events object_action in snake_case past tense.
- Every result includes the SQL that ran and a dashboard link; quote them when reporting back.
- If overview or /health reports upgradeAvailable, tell the user to run \`npx @gmacko/dataflare-cli@latest upgrade\` — do not try to upgrade yourself.`;

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const rpcError = (id: JsonRpcRequest['id'], code: number, message: string) => ({
  jsonrpc: '2.0',
  id: id ?? null,
  error: { code, message },
});
const rpcResult = (id: JsonRpcRequest['id'], result: unknown) => ({ jsonrpc: '2.0', id, result });

let schemaCache:
  | {
      name: string;
      title: string;
      description: string;
      inputSchema: unknown;
      annotations: object;
    }[]
  | null = null;

function toolList() {
  schemaCache ??= TOOLS.map((t) => {
    const schema = z.toJSONSchema(t.input, { io: 'input', unrepresentable: 'any' }) as Record<
      string,
      unknown
    >;
    delete schema.$schema;
    return {
      name: t.name,
      title: t.title,
      description: t.description,
      inputSchema: { type: 'object', ...schema },
      ...([
        'list_events',
        'plan_trace_project',
        'verify_trace_project',
        'verify_events',
        'onboard_trace_project',
      ].includes(t.name)
        ? { _meta: { ui: { resourceUri: panel.uri } } }
        : {}),
      annotations: {
        title: t.title,
        readOnlyHint: t.scope === 'read',
        openWorldHint: onboarding.has(t.name),
      },
    };
  });
  return schemaCache;
}

const toolError = (text: string) => ({ content: [{ type: 'text', text }], isError: true });

async function callTool(
  service: GlassService,
  scope: Scope,
  params: Record<string, unknown> | undefined,
) {
  const name = String(params?.name ?? '');
  const tool = TOOLS_BY_NAME.get(name);
  if (scope === 'onboard' && !onboarding.has(name)) return toolError('Outside this MCP grant.');
  if (!tool) return toolError(`Unknown tool "${name}".`);
  if (tool.scope === 'admin' && scope !== 'admin' && scope !== 'onboard') {
    return toolError(
      `"${name}" changes data and needs the admin key; this connection uses the read-only key.`,
    );
  }
  try {
    recordToolActor(service, name, params?.arguments);
    const result = await tool.run(service, params?.arguments ?? {});
    return toolResult(result);
  } catch (err) {
    // Tool errors go back to the model as readable text so it can correct itself.
    if (onboarding.has(name))
      return toolError(
        'Observe request failed. Check stage approval, project and Worker assignment.',
      );
    return toolError(toolErrorMessage(err));
  }
}

/** Attribute audited writes to this tool call; SQL tools record their query. */
function recordToolActor(service: GlassService, name: string, args: unknown): void {
  if (!service.auditActor) return;
  const sqlText = (args as { query?: unknown } | undefined)?.query;
  service.setActor({
    ...service.auditActor,
    operation: `tool:${name}`,
    detail: typeof sqlText === 'string' ? sqlText : JSON.stringify(args ?? {}),
  });
}

function toolResult(result: unknown) {
  let text = JSON.stringify(result, null, 2);
  if (text.length > MAX_TEXT)
    text = `${text.slice(0, MAX_TEXT)}\n… (truncated; narrow the query or lower limits)`;
  const structured = result && typeof result === 'object' && !Array.isArray(result);
  return {
    content: [{ type: 'text', text }],
    ...(structured ? { structuredContent: result } : {}),
  };
}

function toolErrorMessage(err: unknown): string {
  if (err instanceof HttpError) return `${err.message}${err.hint ? ` Hint: ${err.hint}` : ''}`;
  if (isValidationError(err)) return `Invalid arguments — ${describeIssues(err)}`;
  return err instanceof Error ? err.message : String(err);
}

async function initialize(msg: JsonRpcRequest, service: GlassService, scope: Scope) {
  const requested = String(msg.params?.protocolVersion ?? '');
  if (scope === 'onboard')
    return rpcResult(msg.id, {
      protocolVersion: SUPPORTED_VERSIONS.includes(requested) ? requested : SUPPORTED_VERSIONS[0],
      capabilities: { tools: {}, resources: {} },
      serverInfo: { name: 'glass', version: GLASS_VERSION },
      instructions: guide,
    });
  const health = await service.health();
  const instructions =
    health.upgradeAvailable && health.latest
      ? `${INSTRUCTIONS}\n- UPGRADE NEEDED: ${upgradeMessage(health.version, health.latest)}`
      : INSTRUCTIONS;
  return rpcResult(msg.id, {
    protocolVersion: SUPPORTED_VERSIONS.includes(requested) ? requested : SUPPORTED_VERSIONS[0],
    capabilities: { tools: { listChanged: false }, resources: {} },
    serverInfo: {
      name: 'glass',
      title: 'Dataflare Analytics',
      version: GLASS_VERSION,
    },
    instructions: guide + '\n' + instructions,
  });
}

async function handleMessage(msg: JsonRpcRequest, service: GlassService, scope: Scope) {
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string')
    return rpcError(msg?.id, -32600, 'Invalid JSON-RPC request');
  if (msg.id === undefined) return null;
  if (typeof msg.id !== 'string' && typeof msg.id !== 'number')
    return rpcError(null, -32600, 'Invalid request id');
  switch (msg.method) {
    case 'initialize':
      return initialize(msg, service, scope);
    case 'ping':
      return rpcResult(msg.id, {});
    case 'tools/list':
      return rpcResult(msg.id, {
        tools: toolList().filter((t) =>
          scope === 'onboard'
            ? onboarding.has(t.name)
            : scope === 'admin' || TOOLS_BY_NAME.get(t.name)?.scope === 'read',
        ),
      });
    case 'tools/call':
      return rpcResult(msg.id, await callTool(service, scope, msg.params));
    case 'resources/list':
      return rpcResult(msg.id, { resources: [panel] });
    case 'resources/templates/list':
      return rpcResult(msg.id, { resourceTemplates: [] });
    case 'resources/read':
      return msg.params?.uri === panel.uri
        ? rpcResult(msg.id, { contents: [{ ...panel, text: panelHtml }] })
        : rpcError(msg.id, -32002, 'Unknown resource');
    case 'prompts/list':
      return rpcResult(msg.id, { prompts: [] });
    default:
      return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
  }
}

function stream(request: Request, msg: JsonRpcRequest, service: GlassService, scope: Scope) {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (data: unknown) =>
        controller.enqueue(
          encoder.encode('event: message\ndata: ' + JSON.stringify(data) + '\n\n'),
        );
      const token = (msg.params?._meta as { progressToken?: unknown })?.progressToken;
      const progress = (progress: number) => {
        if (typeof token === 'string' || typeof token === 'number')
          send({
            jsonrpc: '2.0',
            method: 'notifications/progress',
            params: { progressToken: token, progress, total: 1 },
          });
      };
      progress(0);
      const result = await handleMessage(msg, service, scope);
      if (request.signal.aborted) {
        controller.close();
        return;
      }
      progress(1);
      send(result);
      controller.close();
    },
  });
  return new Response(body, {
    headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' },
  });
}

function shouldStream(request: Request, msg: JsonRpcRequest) {
  const accept = request.headers.get('Accept') ?? '';
  return (
    msg?.id !== undefined &&
    accept.includes('text/event-stream') &&
    (!accept.includes('application/json') ||
      (msg.params?._meta as { progressToken?: unknown })?.progressToken !== undefined)
  );
}

export async function handleMcp(
  request: Request,
  service: GlassService,
  scope: Scope,
): Promise<Response> {
  const protocol = request.headers.get('MCP-Protocol-Version');
  if (protocol && !SUPPORTED_VERSIONS.includes(protocol))
    return json(rpcError(null, -32600, 'Unsupported MCP protocol version'), { status: 400 });
  if (request.method !== 'POST')
    return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json(rpcError(null, -32700, 'Parse error'), { status: 400 });
  }
  if (!Array.isArray(body) && shouldStream(request, body as JsonRpcRequest))
    return stream(request, body as JsonRpcRequest, service, scope);
  const messages = (Array.isArray(body) ? body : [body]) as JsonRpcRequest[];
  const responses = [];
  for (const m of messages) {
    const r = await handleMessage(m, service, scope);
    if (r) responses.push(r);
  }
  if (responses.length === 0) return new Response(null, { status: 202 });
  return json(Array.isArray(body) ? responses : responses[0]);
}
