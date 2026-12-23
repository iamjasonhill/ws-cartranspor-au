import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'astro/config';
import sitemap from '@astrojs/sitemap';

import icon from 'astro-icon';

// https://astro.build/config
export default defineConfig({
  trailingSlash: 'always',
  vite: {
    plugins: [tailwindcss()],
  },
  site: 'https://cartransport.au',
  integrations: [
    sitemap({
      filter: (page) => !page.endsWith('/sitemap/'),
    }),
    icon(),
  ],
  // Optimize images automatically
  image: {
    service: {
      entrypoint: 'astro/assets/services/sharp',
    },
  },
  // Build output
  output: 'static',
  build: {
    // Inline stylesheets to eliminate render-blocking CSS requests (#67)
    inlineStylesheets: 'always',
  },
});
