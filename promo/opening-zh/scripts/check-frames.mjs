import {ff} from './mix.mjs';

// A Chromium capture can occasionally tile its viewport. The same brand mark
// then recurs across the header. Look for a second pixel-matched copy within
// the *same frame*, so normal camera and caption changes remain independent.
export function tiledFrames(pattern, first, count, fps, headerY = 58) {
  const width = 480, height = 16, patchStart = 26, patchWidth = 96;
  const pixels = ff(['-framerate', String(fps), '-start_number', String(first), '-i', pattern,
    '-frames:v', String(count), '-vf', `crop=1920:64:0:${headerY},scale=480:16:flags=area,format=gray`,
    '-f', 'rawvideo', 'pipe:1']);
  if (pixels.length !== width * height * count) throw new Error('Incomplete rendered frame sequence.');
  const bad = [];
  for (let n = 0; n < count; n++) {
    const profile = new Float32Array(width);
    const start = n * width * height;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) profile[x] += pixels[start + y * width + x] / height;
    }
    const mark = profile.subarray(patchStart, patchStart + patchWidth);
    if (Math.max(...mark) - Math.min(...mark) < 20) continue;
    for (let offset = 110; offset + patchStart + patchWidth < width; offset++) {
      let error = 0;
      for (let x = 0; x < patchWidth; x++) error += Math.abs(mark[x] - profile[patchStart + offset + x]);
      if (error / patchWidth < 1.5) {
        bad.push(first + n);
        break;
      }
    }
  }
  return bad;
}
