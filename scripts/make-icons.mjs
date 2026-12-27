#!/usr/bin/env node
// Draws all app icons from apps/web/public/icon.svg. Run it after changing that file:
//
//   node scripts/make-icons.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";

const publicDir = join(import.meta.dirname, "../apps/web/public");
const desktopDir = join(import.meta.dirname, "../apps/desktop/icons");
const rounded = readFileSync(join(publicDir, "icon.svg"), "utf8");
// Phones cut the corners themselves, so these fill the whole square.
const square = rounded.replace(/ rx="\d+"/, "");
if (square === rounded)
  throw new Error("icon.svg no longer has a rounded background to square off");
const letter = /<path[^>]* d="([^"]+)"/.exec(rounded)[1];

const ICONS = [
  { file: "icon-32.png", size: 32, svg: rounded },
  { file: "icon-192.png", size: 192, svg: rounded },
  { file: "icon-512.png", size: 512, svg: rounded },
  { file: "icon-maskable-512.png", size: 512, svg: square },
  { file: "apple-touch-icon.png", size: 180, svg: square },
];

// Apple's grid for Mac icons: 824 of 1024 points for the shape, and a shadow around it
const mac = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">
  <g transform="translate(100 100) scale(12.875)"
    style="filter: drop-shadow(0 0.8px 0.8px rgb(0 0 0 / 0.3))">${rounded
      .replace(/^.*?<svg[^>]*>/s, "")
      .replace("</svg>", "")
      .replace(/ rx="\d+"/, ' rx="14.4"')}</g>
</svg>`;
/** The types that these sizes have in an .icns file. */
const MAC_SIZES = {
  ic11: 32,
  ic12: 64,
  ic07: 128,
  ic13: 256,
  ic08: 256,
  ic14: 512,
  ic09: 512,
  ic10: 1024,
};

// macOS gives this the color of the menu bar, so the letter is a hole
const menuBar = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <mask id="hole"><rect width="64" height="64" fill="#fff"/><path d="${letter}"/></mask>
  <rect x="2" y="2" width="60" height="60" rx="14" mask="url(#hole)"/>
</svg>`;

const browser = await chromium.launch();
async function draw(svg, size) {
  const page = await browser.newPage({ viewport: { width: size, height: size } });
  await page.setContent(
    `<style>body{margin:0}svg{display:block;width:100vw;height:100vh}</style>${svg}`,
  );
  const png = await page.screenshot({ omitBackground: true });
  await page.close();
  return png;
}

/** An .icns file is a list of pictures, each with its type and length in front. */
function icns(pictures) {
  const part = (type, content) => {
    const head = Buffer.alloc(8);
    head.write(type, "latin1");
    head.writeUInt32BE(content.length + 8, 4);
    return Buffer.concat([head, content]);
  };
  return part("icns", Buffer.concat(pictures.map(([type, png]) => part(type, png))));
}

try {
  for (const { file, size, svg } of ICONS) {
    writeFileSync(join(publicDir, file), await draw(svg, size));
  }
  const pictures = [];
  for (const [type, size] of Object.entries(MAC_SIZES)) {
    pictures.push([type, await draw(mac, size)]);
  }
  writeFileSync(join(desktopDir, "mac.icns"), icns(pictures));
  writeFileSync(join(desktopDir, "menuBarTemplate.png"), await draw(menuBar, 18));
  writeFileSync(join(desktopDir, "menuBarTemplate@2x.png"), await draw(menuBar, 36));
} finally {
  await browser.close();
}
