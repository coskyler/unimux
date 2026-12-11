import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { desktopIconSvg } from "../../packages/ui/scripts/desktop-icon.mjs";

const require = createRequire(new URL("../../packages/ui/package.json", import.meta.url));
const { chromium } = require("@playwright/test");
const { createElement } = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { ArrowUpRight } = require("lucide-react");
const tokens = await readFile(new URL("../../packages/ui/src/design/tokens.css", import.meta.url), "utf8");

const size = 1024;
const steerSize = 480;
// Reuse the composer's glyph as one mask so the lighting crosses its joins cleanly.
const steer = renderToStaticMarkup(createElement(ArrowUpRight, {
  x: (size - steerSize) / 2, y: (size - steerSize) / 2,
  size: steerSize, strokeWidth: 3, color: "var(--app-icon-rim-light)",
}));

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" role="img" aria-labelledby="title desc">
<title id="title">Unimux — steer</title>
<desc id="desc">A centered bold northeast arrow in sculpted blue gradients, with an icy highlight along its shaft and arrowhead, on Unimux's grey canvas.</desc>
<style>${tokens}</style>
<defs>
  <mask id="steer-mask" maskUnits="userSpaceOnUse" x="0" y="0" width="1024" height="1024" style="mask-type:alpha">${steer}</mask>
  <linearGradient id="steer-body" gradientUnits="userSpaceOnUse" x1="392" y1="632" x2="632" y2="392">
    <stop offset="0" style="stop-color:var(--app-icon-mark-depth)"/>
    <stop offset=".2" style="stop-color:var(--accent)"/>
    <stop offset=".46" style="stop-color:var(--markdown-link)"/>
    <stop offset=".7" style="stop-color:var(--accent)"/>
    <stop offset="1" style="stop-color:var(--app-icon-mark-depth)"/>
  </linearGradient>
  <radialGradient id="shaft-light" gradientUnits="userSpaceOnUse" cx="0" cy="0" r="1" gradientTransform="translate(502 502) rotate(-45) scale(175 30)">
    <stop offset="0" style="stop-color:var(--app-icon-mark-highlight)" stop-opacity=".8"/>
    <stop offset=".48" style="stop-color:var(--markdown-link)" stop-opacity=".55"/>
    <stop offset="1" style="stop-color:var(--accent)" stop-opacity="0"/>
  </radialGradient>
  <radialGradient id="head-light" gradientUnits="userSpaceOnUse" cx="0" cy="0" r="1" gradientTransform="translate(550 395) rotate(-8) scale(115 43)">
    <stop offset="0" style="stop-color:var(--app-icon-mark-highlight)" stop-opacity=".95"/>
    <stop offset=".42" style="stop-color:var(--markdown-link)" stop-opacity=".75"/>
    <stop offset="1" style="stop-color:var(--accent)" stop-opacity="0"/>
  </radialGradient>
  <radialGradient id="arm-shade" gradientUnits="userSpaceOnUse" cx="0" cy="0" r="1" gradientTransform="translate(632 535) scale(42 125)">
    <stop offset="0" style="stop-color:var(--app-icon-mark-depth)" stop-opacity=".75"/>
    <stop offset="1" style="stop-color:var(--app-icon-mark-depth)" stop-opacity="0"/>
  </radialGradient>
</defs>
<rect width="${size}" height="${size}" style="fill:var(--canvas)"/>
<g mask="url(#steer-mask)">
  <rect width="${size}" height="${size}" fill="url(#steer-body)"/>
  <rect width="${size}" height="${size}" fill="url(#shaft-light)"/>
  <rect width="${size}" height="${size}" fill="url(#head-light)"/>
  <rect width="${size}" height="${size}" fill="url(#arm-shade)"/>
</g>
</svg>
`;

await writeFile(new URL("artwork.svg", import.meta.url), svg);
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: size, height: size }, deviceScaleFactor: 1 });
  await page.setContent(`<html><body style="margin:0">${svg}</body></html>`);
  await page.locator("body > svg").screenshot({ path: new URL("artwork.png", import.meta.url).pathname });
  const preview = await browser.newPage({ viewport: { width: 720, height: 260 }, deviceScaleFactor: 2 });
  const image = `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
  const dockSvg = desktopIconSvg(image);
  const dockImage = `data:image/svg+xml;base64,${Buffer.from(dockSvg).toString("base64")}`;
  await preview.setContent(`<html><head><style>${tokens}</style></head><body style="margin:0;background:var(--canvas);color:var(--text);font-family:var(--font-ui)">
    <p style="margin:20px 24px 0;font-size:12px;color:var(--text-muted)">macOS icon preview · Retina (2×)</p>
    <main style="display:flex;align-items:center;justify-content:space-evenly;height:210px">
      ${[32, 48, 64, 96, 128].map(points => `<figure style="margin:0;text-align:center"><img src="${dockImage}" width="${points}" height="${points}"/><figcaption style="margin-top:12px;font-size:12px;color:var(--text-muted)">${points} pt</figcaption></figure>`).join("")}
    </main></body></html>`);
  await preview.locator("img").evaluateAll(images => Promise.all(images.map(image => image.decode())));
  await preview.screenshot({ path: new URL("icon-preview.png", import.meta.url).pathname });
} finally {
  await browser.close();
}
console.log("Generated design/steer-icon/artwork.svg, artwork.png and icon-preview.png");
