import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const TEXT = ["ink", "muted", "blue", "green", "red", "attention"];
const BACKGROUNDS = ["surface", "canvas", "line", "blue-soft"];
const MINIMUM_CONTRAST = 4.5;
const MINIMUM_FONT_SIZE = 10;

async function stylesheet(): Promise<string> {
  return readFile(new URL("../src/ui/styles.css", import.meta.url), "utf8");
}

function tokens(css: string, selector: string): Map<string, string> {
  const start = css.indexOf(`${selector} {`);
  assert.ok(start >= 0, `Missing ${selector}`);
  const block = css.slice(start, css.indexOf("}", start));
  return new Map(
    [...block.matchAll(/--([a-z-]+):\s*(#[0-9a-f]{6});/g)].map(match => [match[1], match[2]]),
  );
}

function luminance(colour: string): number {
  const channel = (offset: number) => {
    const value = Number.parseInt(colour.slice(offset, offset + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrast(first: string, second: string): number {
  const [light, dark] = [luminance(first), luminance(second)].sort((a, b) => b - a);
  return (light + 0.05) / (dark + 0.05);
}

test("the contrast formula matches known values", () => {
  assert.equal(contrast("#000000", "#ffffff"), 21);
  assert.equal(contrast("#ffffff", "#ffffff"), 1);
  assert.equal(Math.round(contrast("#767676", "#ffffff") * 100) / 100, 4.54);
});

test("every text colour reaches 4.5 to 1 on every background in both themes", async () => {
  const css = await stylesheet();
  for (const [theme, selector] of [
    ["light", ":root"],
    ["dark", ':root[data-theme="dark"]'],
  ]) {
    const palette = tokens(css, selector);
    for (const text of TEXT)
      for (const background of BACKGROUNDS) {
        const foreground = palette.get(text);
        const behind = palette.get(background);
        assert.ok(foreground && behind, `${theme} theme lacks ${text} or ${background}`);
        const ratio = contrast(foreground, behind);
        assert.ok(
          ratio >= MINIMUM_CONTRAST,
          `${theme}: ${text} ${foreground} on ${background} ${behind} is ${ratio.toFixed(2)} to 1`,
        );
      }
  }
});

test("the dark theme applies from the system setting when the host names no theme", async () => {
  const css = await stylesheet();
  assert.match(css, /@media \(prefers-color-scheme: dark\) \{\s*:root:not\(\[data-theme\]\) \{/);
  assert.deepEqual(
    [...tokens(css, ":root:not([data-theme])")],
    [...tokens(css, ':root[data-theme="dark"]')],
  );
});

test("no text is set below 10 pixels, muted text is not faded further, and nothing uses !important", async () => {
  const css = await stylesheet();
  const sizes = [...css.matchAll(/font-size:\s*([0-9.]+)px/g)].map(match => Number(match[1]));
  assert.ok(sizes.length > 20);
  assert.deepEqual(
    sizes.filter(size => size < MINIMUM_FONT_SIZE),
    [],
  );
  assert.equal(css.includes("!important"), false);
  for (const selector of [".delta > span", ".breakdown h2 > span"]) {
    const start = css.indexOf(`${selector} {`);
    assert.ok(start >= 0, selector);
    assert.equal(css.slice(start, css.indexOf("}", start)).includes("opacity"), false, selector);
  }
});
