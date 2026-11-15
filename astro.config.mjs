import { defineConfig } from 'astro/config';
import sitemap from '@astrojs/sitemap';

export default defineConfig({
  site: 'https://kencode16.github.io',
  // 樣式一律輸出成外部 CSS 檔，不內嵌 <style>，CSP 才能用嚴格的 style-src 'self'
  build: { inlineStylesheets: 'never' },
  integrations: [
    sitemap({
      i18n: {
        defaultLocale: 'zh',
        locales: { zh: 'zh-Hant-TW', en: 'en' },
      },
    }),
  ],
});
