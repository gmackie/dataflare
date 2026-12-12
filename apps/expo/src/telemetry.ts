import * as Sentry from '@sentry/react-native';
import { stationEnvironment } from './capture.ts';

const dsn = process.env.EXPO_PUBLIC_KVWN_DSN;
const environment = stationEnvironment(dsn);

if (environment) {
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
}
