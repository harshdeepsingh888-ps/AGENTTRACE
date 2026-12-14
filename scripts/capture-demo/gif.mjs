// Encodes the demo's frames as a looping GIF with gifenc (pure JS, so no
// ffmpeg on Windows or Linux). One palette for every frame, so colors do
// not flicker between frames. Each frame after the first carries only the
// pixels that changed: the rest are transparent and the previous frame
// shows through, which keeps a frame where only the cursor moved to a few
// hundred bytes.

/** Index 255 is kept for "unchanged since the last frame". */
const TRANSPARENT = 255;

/** About 50,000 pixels of each frame go into choosing the palette. */
const SAMPLES_PER_FRAME = 50_000;

/** Every `step`-th pixel of every frame, as one RGBA buffer. */
function samplePixels(frames) {
  const parts = frames.map(({ width, height, data }) => {
    const step = Math.max(1, Math.floor((width * height) / SAMPLES_PER_FRAME));
    const count = Math.floor((width * height) / step);
    const sample = new Uint8Array(count * 4);
    for (let index = 0; index < count; index += 1) {
      sample.set(data.subarray(index * step * 4, index * step * 4 + 4), index * 4);
    }
    return sample;
  });
  const all = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    all.set(part, offset);
    offset += part.length;
  }
  return all;
}

/**
 * @param {Array<{ width: number, height: number, data: Uint8Array, delay: number }>} frames
 *   RGBA frames of one size; `delay` is how long each shows, in ms.
 * @returns {Promise<Uint8Array>} the GIF, looping forever
 */
export async function encodeGif(frames) {
  // gifenc's main file is CommonJS, so its functions are on the default export.
  const { GIFEncoder, quantize, applyPalette } = (await import("gifenc")).default;
  const [{ width, height }] = frames;
  if (frames.some((frame) => frame.width !== width || frame.height !== height)) {
    throw new Error("Every GIF frame must have the same size");
  }

  const palette = quantize(samplePixels(frames), TRANSPARENT, { format: "rgb565" });
  while (palette.length <= TRANSPARENT) {
    palette.push([255, 0, 255]);
  }

  const gif = GIFEncoder();
  let shown;
  for (const [index, frame] of frames.entries()) {
    const indexed = applyPalette(frame.data, palette.slice(0, TRANSPARENT), "rgb565");
    let pixels = indexed;
    if (shown === undefined) {
      shown = indexed.slice();
    } else {
      pixels = new Uint8Array(indexed.length);
      for (let pixel = 0; pixel < indexed.length; pixel += 1) {
        if (indexed[pixel] === shown[pixel]) {
          pixels[pixel] = TRANSPARENT;
        } else {
          pixels[pixel] = indexed[pixel];
          shown[pixel] = indexed[pixel];
        }
      }
    }
    gif.writeFrame(pixels, width, height, {
      palette: index === 0 ? palette : undefined,
      delay: frame.delay,
      repeat: 0,
      transparent: index > 0,
      transparentIndex: TRANSPARENT,
      dispose: 1,
    });
  }
  gif.finish();
  return gif.bytes();
}
