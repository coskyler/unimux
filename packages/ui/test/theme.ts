import { expect, type Page } from "@playwright/test";

// Compare two independently recolored screenshots to avoid interpreting an
// accidental match between blended pixels as an unthemed surface.
export async function expectThemeRepaint(page: Page) {
  await page.evaluate(() => document.fonts.ready);
  const capture = () => page.screenshot({ animations: "disabled", scale: "css" });
  const original = await capture();
  const tokens = await page.evaluate(() => {
    const root = document.documentElement;
    const computed = getComputedStyle(root);
    return Array.from(computed).filter(name => name.startsWith("--") && CSS.supports("color", computed.getPropertyValue(name))).sort()
      .map(name => ({ name, value: root.style.getPropertyValue(name), priority: root.style.getPropertyPriority(name) }));
  });
  const colors = tokens.map(token => token.name);
  expect(colors).toContain("--canvas");
  expect(colors).toContain("--transparent");
  const screenshots = [original];
  try {
    for (const shift of [0, 120]) {
      await page.evaluate(({ colors, shift }) => {
        for (const [index, name] of colors.entries()) {
          const alpha = name === "--transparent" ? .1 : /glow|scrim|drop-fill/.test(name) ? .65 : 1;
          // Deliberately artificial palettes generated only for this test.
          const value = `hsl(${shift + index % 24} 80% ${50 + index % 23}% / ${alpha})`;
          document.documentElement.style.setProperty(name, value);
        }
      }, { colors, shift });
      screenshots.push(await capture());
    }
    const unchanged = await page.evaluate(async bytes => {
      const pictures = await Promise.all(bytes.map(async data => {
        const image = await createImageBitmap(new Blob([new Uint8Array(data)], { type: "image/png" }));
        const canvas = document.createElement("canvas");
        canvas.width = image.width;
        canvas.height = image.height;
        const context = canvas.getContext("2d")!;
        context.drawImage(image, 0, 0);
        image.close();
        return context.getImageData(0, 0, canvas.width, canvas.height);
      }));
      const [before, ...after] = pictures;
      const unchanged: { x: number; y: number; color: number[] }[] = [];
      if (!before) throw new Error("Missing original screenshot");
      if (after.some(image => image.width !== before.width || image.height !== before.height)) throw new Error("Screenshot size changed");
      for (let offset = 0; offset < before.data.length; offset += 4) {
        if (after.every(image => [0, 1, 2].every(channel => image.data[offset + channel] === before.data[offset + channel]))) {
          unchanged.push({ x: offset / 4 % before.width, y: Math.floor(offset / 4 / before.width), color: Array.from(before.data.slice(offset, offset + 3)) });
          if (unchanged.length === 10) break;
        }
      }
      return unchanged;
    }, screenshots.map(bytes => Array.from(bytes)));
    expect(unchanged, "Pixels that did not respond to either palette").toEqual([]);
  } finally {
    await page.evaluate(tokens => {
      for (const { name, value, priority } of tokens) {
        if (value) document.documentElement.style.setProperty(name, value, priority);
        else document.documentElement.style.removeProperty(name);
      }
    }, tokens);
  }
}
