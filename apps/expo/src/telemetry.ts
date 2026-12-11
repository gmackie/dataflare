import * as Sentry from '@sentry/react-native';
import { createDataflare } from 'dataflare-native';
import Constants from 'expo-constants';
import { Platform } from 'react-native';

const dsn = process.env.EXPO_PUBLIC_KVWN_DSN;
const station = /^https:\/\/[a-f0-9]{32}@kvwn(-staging)?\.gmac\.io\/[1-9]\d*\/?$/.exec(dsn ?? '');

if (station) {
  const environment = station[1] ? 'staging' : 'production';
  Sentry.init({
    dsn,
    environment,
    enableAutoSessionTracking: true,
    sendDefaultPii: false,
    maxBreadcrumbs: 0,
    attachScreenshot: false,
    attachViewHierarchy: false,
    tracesSampleRate: 0,
    beforeSend(event) {
      delete event.request;
      delete event.user;
      delete event.extra;
      delete event.breadcrumbs;
      return event;
    },
  });

  if (process.env.EXPO_PUBLIC_DATAFLARE !== 'off') {
    const analytics = createDataflare({
      project: environment === 'staging' ? 'dataflare-staging' : 'dataflare',
      platform: { os: Platform.OS, osVersion: Platform.Version },
      app: { version: Constants.expoConfig?.version },
      identify: false,
      flushIntervalMs: 0,
    });
    analytics.track('app_opened', { surface: 'mobile' });
    void analytics.flush();
  }
}
