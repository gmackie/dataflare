import { defineWranglerConfig } from 'wrangler/experimental-config';

export default defineWranglerConfig(async () => {
  const config = new URL('.generated/wrangler.config.ts', import.meta.url);
  return (await import(config.href)).default;
});
