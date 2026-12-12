import { defineConfig } from 'astro/config';

export default defineConfig({
  site: 'https://neria.dev',
  build: { assets: 'assets/build' },
  devToolbar: { enabled: false },
});
