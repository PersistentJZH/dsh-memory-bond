import {execFileSync} from 'node:child_process';
import {copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import ffprobe from '@ffprobe-installer/ffprobe';
import {ff, makeMix, measureMaster} from './mix.mjs';
import {tiledFrames} from './check-frames.mjs';
import {preparePixels} from './prepare-pixels.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);
const edit = JSON.parse(readFileSync('edit.json', 'utf8'));
const clear = process.argv.includes('--ui-clear');
const interfaceView = clear || process.argv.includes('--ui');
const view = clear ? 'interface-clear' : interfaceView ? 'interface' : 'editorial';
const work = interfaceView ? join(root, '.work', view) : join(root, '.work');
const publicDir = join(work, 'public');
const output = join(root, 'out');
for (const folder of [join(publicDir, 'frames'), output]) mkdirSync(folder, {recursive: true});

// Extract native frame numbers once. Remotion controls playback, frame holds,
// camera movement, highlights and subtitles over these lossless source frames.
console.log('正在准备原录屏帧和 48 kHz 混音…');
if (clear) {
  preparePixels(edit, publicDir);
} else {
  for (const shot of Object.values(edit.shots)) {
    const frames = shot.sourceFrames.map(key => key[1]);
    const first = Math.min(...frames), last = Math.max(...frames);
    const filter = `trim=start_frame=${first}:end_frame=${last + 1},setpts=PTS-STARTPTS,` +
      'crop=1280:778:0:0,scale=2560:1556:flags=lanczos,unsharp=5:5:0.18:3:3:0,format=rgb24';
    ff(['-i', 'kit/source/demo-zh.mp4', '-an', '-vf', filter, '-vsync', '0',
      '-start_number', String(first), '-compression_level', '2', '-threads', '3',
      join(publicDir, 'frames', '%04d.png')]);
  }
}
copyFileSync('assets/memory-icon.svg', join(publicDir, 'memory-icon.svg'));
const {mix, gapDb} = makeMix(edit, work, publicDir);
console.log(`口播段的人声与配乐 RMS 电平差为 ${gapDb.toFixed(2)} dB。`);

const require = createRequire(import.meta.url);
const cli = join(dirname(require.resolve('@remotion/cli/package.json')), 'remotion-cli.js');
const publicFlag = `--public-dir=${publicDir}`;
if (process.argv.includes('--studio')) {
  execFileSync(process.execPath, [cli, 'studio', 'src/index.jsx', publicFlag,
    `--props=${JSON.stringify({view, preRollFrames: 0})}`], {stdio: 'inherit'});
} else {
  // Allow the headless browser surfaces to finish their first paint before
  // frame zero. Only the subsequent, authored frames go to the H.264 encoder.
  const preRollFrames = 6;
  const picture = join(work, 'rendered-frames');
  mkdirSync(picture, {recursive: true});
  const chrome = process.env.REMOTION_BROWSER_EXECUTABLE ||
    (process.platform === 'darwin' && '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  const browser = chrome && existsSync(chrome) ? [`--browser-executable=${chrome}`] : [];
  const renderFrames = (dest, options) => execFileSync(process.execPath, [
    cli, 'render', 'src/index.jsx', 'OpeningZH', dest, publicFlag, ...browser,
    `--props=${JSON.stringify({preRollFrames, view})}`, '--sequence', '--image-format=png',
    '--gl=swangle', '--muted', '--overwrite', ...options,
  ], {stdio: 'inherit'});
  renderFrames(picture, ['--concurrency=3']);

  const name = clear ? 'dsh-memory-bond-opening-ui-clear-zh' :
    interfaceView ? 'dsh-memory-bond-opening-ui-zh' : 'dsh-memory-bond-opening-zh';
  const muxed = join(work, 'export.mp4');
  const digits = String(edit.frames + preRollFrames - 1).length;
  const pattern = join(picture, `element-%0${digits}d.png`);
  const headerY = interfaceView ? 24 : 58;
  let bad = tiledFrames(pattern, preRollFrames, edit.frames, edit.fps, headerY);
  for (let attempt = 0; bad.length && attempt < 3; attempt++) {
    for (const frame of bad) {
      const repair = join(work, `recapture-${frame}`);
      renderFrames(repair, [`--frames=${frame - 5}-${frame}`, '--concurrency=1']);
      const regenerated = readdirSync(repair).find(file => Number(/^element-(\d+)\.png$/.exec(file)?.[1]) === frame);
      if (!regenerated) throw new Error(`Missing recaptured frame ${frame}.`);
      copyFileSync(join(repair, regenerated), join(picture, `element-${String(frame).padStart(digits, '0')}.png`));
    }
    bad = tiledFrames(pattern, preRollFrames, edit.frames, edit.fps, headerY);
  }
  if (bad.length) throw new Error(`Chromium returned tiled frames: ${bad.join(', ')}`);
  ff(['-framerate', String(edit.fps), '-start_number', String(preRollFrames),
    '-i', pattern, '-i', mix, '-map', '0:v:0', '-map', '1:a:0',
    '-t', String(edit.frames / edit.fps), '-vf', 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setsar=1',
    '-c:v', 'libx264', '-crf', clear ? '12' : '16', '-preset', clear ? 'slow' : 'medium', '-color_range', 'tv',
    '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
    '-c:a', 'aac', '-b:a', '256k', '-ar', '48000', '-ac', '2', '-movflags', '+faststart',
    '-metadata', interfaceView ? 'title=DSH Memory Bond · DSH 界面版' : 'title=DSH Memory Bond · 开头试听', muxed]);
  const info = JSON.parse(execFileSync(ffprobe.path, ['-v', 'error', '-show_streams', '-show_format',
    '-of', 'json', muxed], {encoding: 'utf8'}));
  const video = info.streams.find(s => s.codec_type === 'video');
  const sound = info.streams.find(s => s.codec_type === 'audio');
  if (video?.width !== 1920 || video.height !== 1080 || video.codec_name !== 'h264' ||
      video.avg_frame_rate !== `${edit.fps}/1` || Number(video.nb_frames) !== edit.frames ||
      sound?.codec_name !== 'aac' || sound.channels !== 2 || Number(sound.sample_rate) !== 48000 ||
      Math.abs(Number(info.format.duration) - edit.frames / edit.fps) > 0.01) {
    throw new Error('Export does not match the requested duration, video or audio format.');
  }
  const levels = measureMaster(muxed, edit.master);
  console.log(`MP4 实测 ${levels.integratedLUFS} LUFS，${levels.truePeakDbTP} dBTP。`);
  renameSync(muxed, join(output, name + '.mp4'));
  copyFileSync(mix, join(output, name + '.wav'));
  console.log(join(output, name + '.mp4'));
}
