import { defineConfig } from 'cf/config';

export default defineConfig(async () => {
  const config = new URL('.generated/cloudflare.config.ts', import.meta.url);
  return (await import(config.href)).default;
});
