import Constants from 'expo-constants';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';
import { createMobileUsage } from './capture.ts';

const app = Constants.expoConfig;
export const mobileRelease = {
  version: app?.version,
  build: Constants.platform?.ios?.buildNumber ?? app?.ios?.buildNumber,
};
export const { usage: mobileUsage, flush: flushUsage } = createMobileUsage(
  {
    dsn: process.env.EXPO_PUBLIC_KVWN_DSN,
    worker: process.env.EXPO_PUBLIC_DATAFLARE_WORKER_URL,
    collection: process.env.EXPO_PUBLIC_DATAFLARE,
    analytics: process.env.EXPO_PUBLIC_DATAFLARE_ANALYTICS,
    dev: __DEV__,
    channel: process.env.EXPO_PUBLIC_DATAFLARE_CHANNEL,
  },
  {
    platform: {
      os: Platform.OS,
      osVersion: Platform.Version,
      device: Platform.OS === 'ios' && Platform.isPad ? 'tablet' : 'mobile',
    },
    app: mobileRelease,
    // SecureStore accepts dots, letters, numbers, dashes and underscores in its keys.
    storage: {
      getItem: (key) => SecureStore.getItemAsync(key.replaceAll(':', '.')),
      setItem: (key, value) =>
        SecureStore.setItemAsync(key.replaceAll(':', '.'), value, {
          keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
        }),
      removeItem: (key) => SecureStore.deleteItemAsync(key.replaceAll(':', '.')),
    },
  },
);
