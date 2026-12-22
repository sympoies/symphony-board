import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("README pairs each preview with a matching light and dark WebP", async () => {
  const readme = new URL("../README.md", import.meta.url);
  const assetPrefix = "site/screenshots/";
  const html = await readFile(readme, "utf8");
  const screenshots = [...html.matchAll(/<picture>([\s\S]*?)<\/picture>/g)]
    .map(([, picture]) => picture)
    .filter((picture) => picture.includes(assetPrefix));
  assert.ok(screenshots.length > 0, "expected at least one theme-aware screenshot");

  for (const picture of screenshots) {
    const attributes = [...picture.matchAll(/<source media="\(prefers-color-scheme: (light|dark)\)" srcset="([^"]+)"/g)];
    assert.deepEqual(attributes.map(([, theme]) => theme).sort(), ["dark", "light"]);
    const paths = Object.fromEntries(attributes.map(([, theme, path]) => [theme, path]));
    for (const [theme, path] of Object.entries(paths)) {
      assert.ok(path.startsWith(assetPrefix) && path.endsWith(`-${theme}.webp`), path);
      const image = await readFile(new URL(path, readme));
      assert.equal(image.toString("ascii", 8, 12), "WEBP", path);
    }
    assert.equal(paths.light.replace(/-light\.webp$/, ""), paths.dark.replace(/-dark\.webp$/, ""));
    const fallback = picture.match(/<img\s+src="([^"]+)"\s+alt="([^"]+)"/);
    assert.equal(fallback?.[1], paths.light, "fallback needs light preview and descriptive alt text");
  }
});

test("Pages landing previews link to their dark image and share the 16:10 capture shape", async () => {
  const page = new URL("../site/index.html", import.meta.url);
  const html = await readFile(page, "utf8");
  assert.doesNotMatch(html, /-light\.webp/, "the page is dark in both system themes");
  const screenshots = html.match(/<img src="\.\/screenshots\//g) ?? [];
  assert.ok(screenshots.length > 0, "expected at least one screenshot");
  const previews = [...html.matchAll(/<a class="preview" href="([^"]+)">([\s\S]*?)<\/a>/g)];
  assert.equal(previews.length, screenshots.length, "every screenshot is a preview link");

  for (const [, href, body] of previews) {
    const [, src, width, height] = body.match(/<img src="([^"]+)"[^>]* width="(\d+)" height="(\d+)"/) ?? [];
    assert.equal(href, src, "without JavaScript the preview opens its own image");
    assert.match(src, /-dark\.webp$/);
    assert.equal(width * 10, height * 16, `${src} is 16:10`);
    const image = await readFile(new URL(src, page));
    // Lossless WebP packs width - 1 and height - 1 into 14 bits each from byte 21.
    assert.equal(image.toString("ascii", 12, 16), "VP8L", src);
    const size = image.readUInt32LE(21);
    assert.deepEqual([(size & 0x3fff) + 1, ((size >>> 14) & 0x3fff) + 1],
      [width * 2, height * 2], `${src} is a 2x capture`);
  }
});
