// Renders the app icons (one colour per profile) to PNG with the preinstalled
// Playwright Chromium. Run after changing the design: npm run icons
import { createRequire } from 'node:module';
import { execSync } from 'node:child_process';

// Playwright is preinstalled globally in dev containers; fall back to a local install.
const require = createRequire(import.meta.url);
let pw;
try { pw = require('playwright'); } catch { pw = require(execSync('npm root -g').toString().trim() + '/playwright'); }
const { chromium } = pw;
import { fileURLToPath } from 'node:url';

const out = fileURLToPath(new URL('../public/icons/', import.meta.url));
const COLORS = { work: '#38d3ff', personal: '#ff5ea3' };

// Maskable icons keep the mark inside the central 80% safe zone.
const svg = (color, maskable) => {
  const s = maskable ? 0.62 : 0.78;
  const o = (1 - s) * 32;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="100%" height="100%">
  <rect width="64" height="64" ${maskable ? '' : 'rx="14"'} fill="#04070d"/>
  <g transform="translate(${o} ${o}) scale(${s})">
    <circle cx="32" cy="32" r="22" fill="none" stroke="${color}" stroke-width="3.5"/>
    <path d="M32 4v14M32 46v14M4 32h14M46 32h14" stroke="${color}" stroke-width="3"/>
    <circle cx="32" cy="32" r="8" fill="${color}"/>
  </g></svg>`;
};

const browser = await chromium.launch();
const page = await browser.newPage({ deviceScaleFactor: 1 });
for (const [profile, color] of Object.entries(COLORS)) {
  for (const [name, size, maskable] of [[`${profile}-192`, 192, false], [`${profile}-512`, 512, false], [`${profile}-maskable-512`, 512, true]]) {
    await page.setViewportSize({ width: size, height: size });
    await page.setContent(`<style>html,body{margin:0;background:transparent}</style>${svg(color, maskable)}`);
    await page.screenshot({ path: `${out}${name}.png`, omitBackground: true });
  }
}
await browser.close();
console.log('icons written to', out);
