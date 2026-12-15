// Print a QR code in the terminal so it can be checked with a real phone camera.
//
//   npm run qr                      a sample joining URL
//   npm run qr -- "any text here"   your own text (up to 213 bytes)
//
// Dark modules are black on a white quiet zone, drawn with half-block
// characters so every module is square. Use a terminal with a dark theme and
// enough room (about 50 columns by 30 rows), and zoom out if it wraps.

import { encode } from '../public/qr.js';

const text = process.argv[2] ?? 'https://wheel-of-who.example.workers.dev/j/ugvMaLhygbWu?t=BrrNO0YGvS8XMlBVjr3B04';
const border = 4;
const qr = encode(text);

const BLACK = 30;
const WHITE = 97;
const colour = (dark) => (dark ? BLACK : WHITE);
const lines = [];
for (let y = -border; y < qr.size + border; y += 2) {
  let line = '';
  for (let x = -border; x < qr.size + border; x++) {
    // Upper half = foreground, lower half = background.
    line += `\x1b[${colour(qr.get(x, y))};${colour(qr.get(x, y + 1)) + 10}m▀`;
  }
  lines.push(line + '\x1b[0m');
}
console.log(lines.join('\n'));
console.log(`\nversion ${qr.version} (${qr.size}x${qr.size} modules), error correction ${qr.ecLevel}, mask ${qr.mask}, ${new TextEncoder().encode(text).length} bytes`);
console.log(text);
