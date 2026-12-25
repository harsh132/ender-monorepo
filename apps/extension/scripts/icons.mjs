// After exporting a new logo.svg, run CHROME=<Chromium executable> bun scripts/icons.mjs.
// The extension manifest and web favicon need PNGs even though the UI uses the SVG.
import { readFileSync, writeFileSync } from 'node:fs';
import puppeteer from 'puppeteer-core';

const manifest = JSON.parse(readFileSync(new URL('../public/manifest.json', import.meta.url), 'utf8'));
const icons = { ...manifest.icons, ...manifest.action.default_icon };
const logo = readFileSync(new URL('../logo.svg', import.meta.url), 'utf8');
const browser = await puppeteer.launch({ executablePath: process.env.CHROME });
try {
  const page = await browser.newPage();
  for (const [size, file] of Object.entries(icons)) {
    const png = await page.evaluate(async (svg, size) => {
      const image = new Image();
      image.src = 'data:image/svg+xml,' + encodeURIComponent(svg);
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = size;
      canvas.getContext('2d').drawImage(image, 0, 0, size, size);
      return canvas.toDataURL().split(',')[1];
    }, logo, Number(size));
    writeFileSync(new URL('../public/' + file, import.meta.url), Buffer.from(png, 'base64'));
  }
} finally {
  await browser.close();
}
