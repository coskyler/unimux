import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");
const tokens = await readFile(new URL("../src/design/tokens.css", import.meta.url), "utf8");
const artwork = await readFile(new URL("../src-tauri/icons/source.svg", import.meta.url), "utf8");
const output = new URL("../../../docs/media/", import.meta.url);
const width = 1600;
const height = 192;
const markSize = 64;
const gap = 24;
const fontSize = 100;
const browser = await chromium.launch({ headless: true });

try {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
  const metrics = await page.evaluate(fontSize => {
    const context = document.createElement("canvas").getContext("2d");
    context.font = `400 ${fontSize}px "Helvetica Neue", Helvetica, Arial, sans-serif`;
    const text = context.measureText("unimux");
    return { width: text.width, ascent: text.actualBoundingBoxAscent, descent: text.actualBoundingBoxDescent };
  }, fontSize);
  const start = (width - markSize - gap - metrics.width) / 2;
  const centerY = height / 2;
  // Crop to the mark's painted bounds, retaining the icon's original masks and lighting.
  const arrow = artwork
    .replace(/^<svg[^>]*>/, `<svg xmlns="http://www.w3.org/2000/svg" x="${start}" y="${centerY - markSize / 2}" width="${markSize}" height="${markSize}" viewBox="382 382 260 260" aria-hidden="true">`)
    .replace(/<style>[\s\S]*?<\/style>/, "")
    .replace(/<title[\s\S]*?<\/title>\s*<desc[\s\S]*?<\/desc>/, "")
    .replace('<rect width="1024" height="1024" style="fill:var(--canvas)"/>', "");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="banner-title banner-desc">
<title id="banner-title">unimux</title>
<desc id="banner-desc">A sculpted blue steer arrow beside the white unimux wordmark on a compact grey banner.</desc>
<style>${tokens}</style>
<defs>
  <clipPath id="banner-clip"><rect width="${width}" height="${height}" rx="36"/></clipPath>
  <linearGradient id="banner-rim" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" style="stop-color:var(--app-icon-rim-light)" stop-opacity=".25"/>
    <stop offset=".36" style="stop-color:var(--app-icon-rim-tint)" stop-opacity=".035"/>
    <stop offset=".7" style="stop-color:var(--app-icon-rim-tint)" stop-opacity=".015"/>
    <stop offset="1" style="stop-color:var(--app-icon-rim-light)" stop-opacity=".16"/>
  </linearGradient>
</defs>
<g clip-path="url(#banner-clip)">
  <rect width="${width}" height="${height}" style="fill:var(--canvas)"/>
  ${arrow}
  <text x="${start + markSize + gap}" y="${centerY + (metrics.ascent - metrics.descent) / 2}" style="fill:var(--app-icon-rim-light);font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;font-size:${fontSize}px;font-weight:400">unimux</text>
  <rect x=".5" y=".5" width="${width - 1}" height="${height - 1}" rx="35.5" style="fill:var(--transparent)" stroke="url(#banner-rim)"/>
</g>
</svg>
`;
  await writeFile(new URL("banner.svg", output), svg);
  await page.setContent(`<html><body style="margin:0;background:var(--transparent)">${svg}</body></html>`);
  await page.evaluate(() => document.fonts.ready);
  const png = await page.locator("body > svg").screenshot({ path: new URL("banner.png", output).pathname, omitBackground: true });
  const alpha = await page.evaluate(async source => {
    const image = new Image();
    image.src = source;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext("2d");
    context.drawImage(image, 0, 0);
    const right = image.width - 1;
    const bottom = image.height - 1;
    return [[0, 0], [right, 0], [0, bottom], [right, bottom], [image.width / 2, image.height / 2]].map(([x, y]) => context.getImageData(x, y, 1, 1).data[3]);
  }, `data:image/png;base64,${png.toString("base64")}`);
  if (alpha.some((value, index) => value !== (index === 4 ? 255 : 0))) throw new Error("Expected transparent corners and an opaque banner center");
  console.log(`Generated docs/media/banner.svg and banner.png (${width}×${height}).`);
} finally {
  await browser.close();
}
