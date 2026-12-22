import { readFileSync } from "node:fs";

function iconPalette() {
  const css = readFileSync(new URL("../src/design/tokens.css", import.meta.url), "utf8");
  const root = css.slice(css.indexOf("{") + 1, css.indexOf("}"));
  const tokens = new Map([...root.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim()]));
  function resolve(name, seen = new Set()) {
    if (seen.has(name) || !tokens.has(name)) throw new Error(`Cannot resolve icon token ${name}`);
    return tokens.get(name).replace(/var\((--[\w-]+)\)/g, (_, token) => resolve(token, new Set([...seen, name])));
  }
  const scrim = /^rgb\(\s*(\d+)\s+(\d+)\s+(\d+)\s*\/\s*([\d.]+)%\s*\)$/.exec(resolve("--scrim"));
  if (!scrim) throw new Error("Expected an RGB scrim token with percentage opacity");
  return {
    light: resolve("--app-icon-rim-light"),
    tint: resolve("--app-icon-rim-tint"),
    shade: resolve("--app-icon-rim-shade"),
    shadow: `#${scrim.slice(1, 4).map(channel => Number(channel).toString(16).padStart(2, "0")).join("")}`,
    shadowOpacity: Number(scrim[4]) / 100,
  };
}

export function appIconSvg(platform) {
  const artwork = "data:image/png;base64," + readFileSync(new URL("../src-tauri/icons/source.png", import.meta.url)).toString("base64");
  const { light, tint, shade, shadow, shadowOpacity } = iconPalette();
  // iOS masks the opaque, full-bleed artwork. The Dock needs its own mask, margin and shadow.
  const ios = platform === "ios";
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"
    width="1024" height="1024" viewBox="${ios ? "0 0 100 100" : "-12 -12 124 124"}">
    <defs>
      <!-- Approximate the rounder continuous corners in Apple's current icon grid:
        https://developer.apple.com/design/resources/ -->
      <path id="tile-shape" d="M 34 0 H 66
        C 81 0 85.4 0 92.7 7.3 S 100 19 100 34 V 66
        C 100 81 100 85.4 92.7 92.7 S 81 100 66 100 H 34
        C 19 100 14.6 100 7.3 92.7 S 0 81 0 66 V 34
        C 0 19 0 14.6 7.3 7.3 S 19 0 34 0 Z"/>
      <clipPath id="tile"><use xlink:href="#tile-shape"/></clipPath>
      <filter id="tile-shadow" x="-20%" y="-20%" width="140%" height="150%">
        <feGaussianBlur stdDeviation="1.6"/>
      </filter>
      <filter id="bevel-softness" x="-10%" y="-10%" width="120%" height="120%">
        <feGaussianBlur stdDeviation=".5"/>
      </filter>
      <linearGradient id="face-light" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="${light}" stop-opacity=".09"/>
        <stop offset=".3" stop-color="${light}" stop-opacity="0"/>
        <stop offset=".65" stop-color="${shade}" stop-opacity="0"/>
        <stop offset="1" stop-color="${shade}" stop-opacity=".16"/>
      </linearGradient>
      <linearGradient id="rim-shade" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="${shade}" stop-opacity=".25"/>
        <stop offset=".45" stop-color="${shade}" stop-opacity=".12"/>
        <stop offset="1" stop-color="${shade}" stop-opacity=".7"/>
      </linearGradient>
      <linearGradient id="rim-reflection" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="${light}" stop-opacity=".95"/>
        <stop offset=".24" stop-color="${light}" stop-opacity=".48"/>
        <stop offset=".45" stop-color="${tint}" stop-opacity=".09"/>
        <stop offset=".6" stop-color="${tint}" stop-opacity=".04"/>
        <stop offset=".82" stop-color="${light}" stop-opacity=".23"/>
        <stop offset="1" stop-color="${light}" stop-opacity=".68"/>
      </linearGradient>
      <linearGradient id="rim-inner" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="${light}" stop-opacity=".34"/>
        <stop offset=".32" stop-color="${tint}" stop-opacity=".07"/>
        <stop offset=".65" stop-color="${tint}" stop-opacity="0"/>
        <stop offset="1" stop-color="${light}" stop-opacity=".23"/>
      </linearGradient>
    </defs>
    ${ios ? "<g>" : `<use xlink:href="#tile-shape" fill="${shadow}" opacity="${shadowOpacity * .75}" transform="translate(0 2)" filter="url(#tile-shadow)"/>
    <g clip-path="url(#tile)">`}
      <image width="100" height="100" xlink:href="${artwork}"/>
      <use xlink:href="#tile-shape" fill="url(#face-light)"/>
      <use xlink:href="#tile-shape" fill-opacity="0" stroke="url(#rim-shade)" stroke-width="3.8" filter="url(#bevel-softness)"/>
      <use xlink:href="#tile-shape" fill-opacity="0" stroke="url(#rim-inner)" stroke-width="1.6" filter="url(#bevel-softness)"/>
      <use xlink:href="#tile-shape" fill-opacity="0" stroke="url(#rim-reflection)" stroke-width="1.15"/>
      <use xlink:href="#tile-shape" fill-opacity="0" stroke="url(#rim-inner)" stroke-width=".4" transform="translate(.9 .9) scale(.982)"/>
    </g>
  </svg>`;
}
