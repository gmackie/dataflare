import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Dataflare } from '../src/client.ts';
import type { GlassOptions, WireEvent } from '../src/types.ts';

test('only session events with valid active IDs can pivot into a trace', () => {
  const events = new EventTarget();
  Object.assign(globalThis, {
    window: events,
    document: { referrer: '', title: 'Checkout' },
    location: new URL('https://shop.test/'),
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
  });
  function capture(traceContext: GlassOptions['traceContext'], cookieless = false) {
    const seen: WireEvent[] = [];
    const sdk = new Dataflare().init({
      project: 'shop',
      host: '/analytics',
      autocapture: false,
      flags: false,
      replay: false,
      webExperiments: false,
      persistence: cookieless ? 'cookieless' : 'localStorage',
      traceContext,
      beforeSend(event) {
        seen.push(event);
        return null;
      },
    });
    sdk.capture('checkout', { step: 2 });
    return seen[0]!;
  }
  const traceId = 'af'.repeat(16),
    spanId = 'bc'.repeat(8);
  const valid = capture(() => ({ traceId, spanId }));
  assert.ok(valid.session_id);
  assert.deepEqual(valid.props, { step: 2, $trace_id: traceId, $span_id: spanId });
  assert.deepEqual(capture(() => ({ traceId, spanId }), true).props, { step: 2 });
  assert.deepEqual(capture(() => ({ traceId, spanId: '0'.repeat(16) })).props, { step: 2 });
  assert.deepEqual(capture(() => ({ traceId: 'bad', spanId })).props, { step: 2 });
  assert.deepEqual(
    capture(() => {
      throw new Error('no active scope');
    }).props,
    { step: 2 },
  );
});
