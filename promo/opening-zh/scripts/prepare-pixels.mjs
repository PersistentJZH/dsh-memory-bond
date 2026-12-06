import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {cameraAt, sampleHeight, sampleWidth, sourceFrameAt, sourceHeight, sourceWidth} from '../src/framing.mjs';
import {ff} from './mix.mjs';

// Group consecutive source frames with the same scale. Holds reuse one PNG.
// Each PNG is sampled directly from the original recording at delivery size.
export function preparePixels(edit, publicDir) {
  const layout = JSON.parse(readFileSync('interface.json', 'utf8'));
  const clearShots = JSON.parse(readFileSync('interface-clear.json', 'utf8'));
  const needed = new Map();
  for (let f = 0; f < edit.frames; f++) {
    const shot = f < edit.flashbackFrame ? 'answer' : 'recipe';
    const n = sourceFrameAt(f, edit.shots[shot].sourceFrames);
    const zoom = cameraAt(f, clearShots[shot].camera)[2];
    for (const width of [sampleWidth(layout.shellScale), sampleWidth(zoom)]) {
      if (!needed.has(width)) needed.set(width, new Set());
      needed.get(width).add(n);
    }
  }
  for (const [width, sourceFrames] of needed) {
    const frames = [...sourceFrames].sort((a, b) => a - b);
    for (let i = 0; i < frames.length; i++) {
      const first = frames[i];
      while (i + 1 < frames.length && frames[i + 1] === frames[i] + 1) i++;
      const last = frames[i];
      const filter = [
        `trim=start_frame=${first}:end_frame=${last + 1}`, 'setpts=PTS-STARTPTS',
        `crop=${sourceWidth}:${sourceHeight}:0:0`,
        `scale=${width}:${sampleHeight(width)}:flags=lanczos+accurate_rnd+full_chroma_int`,
        'format=yuv444p', 'unsharp=5:5:0.58:3:3:0', 'format=rgb24', 'setsar=1',
      ].join(',');
      ff(['-i', 'kit/source/demo-zh.mp4', '-an', '-vf', filter, '-vsync', '0',
        '-frames:v', String(last - first + 1), '-start_number', String(first),
        '-compression_level', '2', '-threads', '3', join(publicDir, 'frames', `${width}-%04d.png`)]);
    }
  }
}
