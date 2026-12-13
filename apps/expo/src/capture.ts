import { createAppUsage } from '@dataflare/core/app-usage';
import { createDataflare, type DataflareNativeConfig } from 'dataflare-native';

export function stationEnvironment(dsn?: string) {
  const station = /^https:\/\/[a-f0-9]{32}@kvwn(-staging)?\.gmac\.io\/[1-9]\d*\/?$/.exec(dsn ?? '');
  if (station) return station[1] ? 'staging' : 'production';
}

interface Build {
  dsn?: string;
  worker?: string;
  collection?: string;
  analytics?: string;
  dev: boolean;
  channel?: string;
}

function policy(build: Build) {
  const stage = stationEnvironment(build.dsn);
  if (build.collection === 'off' || build.analytics === 'off') return;
  // A bad DSN must never silently send a staging build to the production project.
  if (build.dsn && !stage) return;
  const full =
    build.worker?.replace(/\/+$/, '') === 'https://observe.gmac.io' ||
    build.analytics === 'verification';
  if (!stage && !full) return;
  return { full, project: stage === 'staging' ? 'dataflare-staging' : 'dataflare' };
}

export function createMobileUsage(
  build: Build,
  config: Pick<DataflareNativeConfig, 'platform' | 'app' | 'storage' | 'fetch'>,
) {
  const route = policy(build);
  const channel = build.channel;
  const client =
    route && config.platform.os === 'ios'
      ? createDataflare({
          ...config,
          app: {
            ...config.app,
            channel:
              channel === 'production' ||
              channel === 'testflight' ||
              channel === 'internal' ||
              channel === 'simulator'
                ? channel
                : config.app?.channel,
          },
          project: route.project,
          identify: false,
          storage: route.full ? config.storage : undefined,
          flushIntervalMs: route.full ? 10000 : 0,
        })
      : undefined;
  const usage = createAppUsage(
    'ios',
    build.dev || build.analytics === 'verification' ? 'verification' : 'usage',
    (event, props) => {
      if (!client) return;
      if (event === 'app_opened') {
        // A DSN alone permits only a transient open. Never send connection state.
        client.track(event, route?.full ? props : { surface: 'mobile', traffic: props.traffic });
        void client.flush();
      } else if (route?.full) {
        if (event === '$pageview') client.screen(String(props.screen), props);
        else client.track(event, props);
      }
    },
  );
  return {
    usage,
    flush: () => client?.flush() ?? Promise.resolve(),
    shutdown: () => client?.shutdown(),
  };
}
