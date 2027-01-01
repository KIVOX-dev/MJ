/**
 * Builds every app and notification icon from the official GrowaLabs icon. The artwork is only scaled, never stretched or recoloured
 * (the Android status-bar badge is the one exception: Android itself shows only its outline in one colour).
 *   node scripts/make_icons.mjs            (needs "sharp"; it is installed in ../mobile)
 */
import { createRequire } from 'node:module';
const require = createRequire(new URL('../../mobile/package.json', import.meta.url));
const sharp = require('sharp');
const at = (p) => decodeURIComponent(new URL(`../public/${p}`, import.meta.url).pathname).replace(/^\/([A-Z]:)/i, '$1');
const src = await sharp(at('brand/growalabs-icon.png')).trim().png().toBuffer();
const clear = { r: 255, g: 255, b: 255, alpha: 0 };
const white = { r: 255, g: 255, b: 255, alpha: 1 };

async function icon(out, size, fill, background) {
  const inner = Math.round(size * fill);
  const art = await sharp(src).resize(inner, inner, { fit: 'contain', background: clear }).png().toBuffer();
  let img = sharp({ create: { width: size, height: size, channels: 4, background } }).composite([{ input: art, gravity: 'centre' }]);
  if (background.alpha) img = img.flatten({ background: white });
  await img.png().toFile(at(out));
}
await icon('logo.png', 216, 1, clear);
await icon('favicon-32.png', 32, 1, clear);
await icon('icon-192.png', 192, 0.76, white);
await icon('icon-512.png', 512, 0.76, white);
await icon('icon-maskable-512.png', 512, 0.56, white);
await icon('apple-touch-icon.png', 180, 0.7, white);
const mask = await sharp(src).resize(84, 84, { fit: 'contain', background: clear }).extend({ top: 6, bottom: 6, left: 6, right: 6, background: clear }).extractChannel('alpha').toBuffer();
await sharp({ create: { width: 96, height: 96, channels: 3, background: white } }).joinChannel(mask, { raw: undefined }).png().toFile(at('badge-96.png'));
