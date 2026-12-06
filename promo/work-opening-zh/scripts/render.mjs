import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import ffprobe from '@ffprobe-installer/ffprobe';
import {ff, makeMix, measureMaster} from './mix.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);
const work = join(root, '.work');
const publicDir = join(work, 'public');
const gallery = join(publicDir, 'capture');
const temporary = join(work, 'decoded');
const picture = join(work, 'picture');
const out = join(root, 'out');
const edit = JSON.parse(readFileSync('edit.json', 'utf8'));
const duration = edit.frames / edit.fps;
const basename = 'DSH-Memory-Bond-工作篇-开头10秒';
for (const dir of [gallery, temporary, picture, out]) mkdirSync(dir, {recursive: true});

function probe(file) {
  return JSON.parse(execFileSync(ffprobe.path,
    ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], {encoding: 'utf8'}));
}

function prepareShot(shot, index) {
  const file = edit.media[shot.media];
  const input = probe(file).streams.find(s => s.codec_type === 'video');
  const [x, y, width, height] = shot.crop;
  const count = shot.to - shot.from;
  const end = shot.sourceFrame + count;
  if (!input || input.avg_frame_rate !== edit.fps + '/1' || end > Number(input.nb_frames) ||
      x < 0 || y < 0 || x + width > input.width || y + height > input.height || width < edit.width) {
    throw Error('Source or crop outside available native frames in shot ' + (index + 1));
  }
  // Crop and downsample once from the original Retina recording. The browser
  // draws these at their native output dimensions to keep CJK strokes intact.
  const filter = 'trim=start_frame=' + shot.sourceFrame + ':end_frame=' + end +
    ',setpts=PTS-STARTPTS,crop=' + [width, height, x, y].join(':') +
    ',scale=' + edit.width + ':' + edit.pictureHeight + ':flags=lanczos+accurate_rnd,setsar=1,format=rgb24';
  const prefix = 'shot-' + index + '-';
  ff(['-i', file, '-an', '-vf', filter, '-vsync', '0', '-threads', '3', '-compression_level', '2',
    '-start_number', '0', join(temporary, prefix + '%04d.png')]);
  const frames = [];
  for (let i = 0; i < count; i++) {
    const path = join(temporary, prefix + String(i).padStart(4, '0') + '.png');
    const hash = createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 24);
    const relative = 'capture/' + hash + '.png';
    if (existsSync(join(publicDir, relative))) rmSync(path);
    else renameSync(path, join(publicDir, relative));
    frames.push(relative);
  }
  return frames;
}

function stamp(frame) {
  const ms = Math.round(frame * 1000 / edit.fps);
  return new Date(ms).toISOString().slice(11,23).replace('.', ',');
}

let cursor = 0;
for (const shot of edit.shots) {
  if (shot.from !== cursor || shot.to <= shot.from) throw Error('Shot timeline contains a gap or overlap.');
  cursor = shot.to;
}
if (cursor !== edit.frames) throw Error('The shots must cover the composition.');
console.log('Preparing native DSH frames and separate audio tracks.');
const framesByShot = edit.shots.map(prepareShot);
const {mix, gapDb} = makeMix(edit, work, publicDir);
if (Math.abs(gapDb - edit.music.belowVoiceDb) > 0.1) throw Error('Music-to-voice level outside target.');
console.log('Voice over music: ' + gapDb.toFixed(2) + ' dB.');
const studio = process.argv.includes('--studio');
const preRoll = studio ? 0 : 5;
const props = join(work, 'props.json');
writeFileSync(props, JSON.stringify({framesByShot, preRoll, previewAudio: studio}));
const require = createRequire(import.meta.url);
const cli = join(dirname(require.resolve('@remotion/cli/package.json')), 'remotion-cli.js');
const assets = ['--public-dir=' + publicDir, '--props=' + props];
const chrome = process.env.REMOTION_BROWSER_EXECUTABLE ||
  (process.platform === 'darwin' && '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
const browser = chrome && existsSync(chrome) ? ['--browser-executable=' + chrome] : [];
if (studio) {
  execFileSync(process.execPath, [cli, 'studio', 'src/index.jsx', ...assets,
    ...(process.argv.includes('--no-open') ? ['--no-open'] : [])], {stdio: 'inherit'});
  process.exit(0);
}

const padding = String(edit.frames + preRoll - 1).length;
const frameName = (dir, n) => join(dir, 'element-' + String(n).padStart(padding, '0') + '.png');
function renderFrames(dir, extras) {
  execFileSync(process.execPath, [cli, 'render', 'src/index.jsx', 'WorkOpeningZH', dir, ...assets,
    ...browser, '--sequence', '--image-format=png', '--gl=swangle', '--muted', '--overwrite', ...extras], {stdio: 'inherit'});
}
renderFrames(picture, ['--concurrency=2']);
const pattern = join(picture, 'element-%0' + padding + 'd.png');

// Check every DSH picture against its independently decoded source. Only the
// small editorial underline and rule can differ. Catch a bad Chromium texture
// frame before it reaches the encoded master.
function renderFaults() {
  const w = 128, h = 66;
  const down = 'scale=' + w + ':' + h + ':flags=area,format=gray';
  const actual = ff(['-framerate', String(edit.fps), '-start_number', String(preRoll), '-i', pattern,
    '-vf', 'crop=' + edit.width + ':' + edit.pictureHeight + ':0:0,' + down,
    '-frames:v', String(edit.frames), '-f', 'rawvideo', 'pipe:1']);
  const refs = new Map();
  const faults = [];
  framesByShot.flat().forEach((name, frame) => {
    if (!refs.has(name)) refs.set(name, ff(['-i', join(publicDir, name), '-vf', down, '-frames:v', '1', '-f', 'rawvideo', 'pipe:1']));
    const source = refs.get(name);
    let changed = 0;
    for (let i = 0; i < w*h; i++) {
      if (Math.abs(source[i] - actual[frame*w*h + i]) > 7) changed++;
    }
    if (changed > w*h*0.02) faults.push(frame + preRoll);
  });
  return faults;
}
let faults = renderFaults();
for (const frame of faults) {
  const repair = join(work, 'repair-' + frame);
  renderFrames(repair, ['--concurrency=1', '--frames=' + Math.max(0,frame-4) + '-' + frame]);
  const source = [frameName(repair, frame), join(repair, 'element-' + frame + '.png')].find(existsSync);
  if (!source) throw Error('Could not identify rerendered frame ' + frame);
  copyFileSync(source, frameName(picture, frame));
}
if (faults.length && renderFaults().length) throw Error('Native-picture verification failed on rerender.');
console.log('Verified all ' + edit.frames + ' DSH picture frames.');

const mp4 = join(work, 'master.mp4');
ff(['-framerate', String(edit.fps), '-start_number', String(preRoll), '-i', pattern, '-i', mix,
  '-map', '0:v:0', '-map', '1:a:0', '-t', String(duration),
  '-vf', 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setsar=1',
  '-c:v','libx264','-preset','slow','-crf','13','-colorspace','bt709','-color_primaries','bt709',
  '-color_trc','bt709','-color_range','tv','-c:a','aac','-b:a','256k','-ar','48000','-ac','2',
  '-movflags','+faststart','-metadata','title=DSH Memory Bond 工作篇',mp4]);
const result = probe(mp4);
const v = result.streams.find(s => s.codec_type === 'video');
const a = result.streams.find(s => s.codec_type === 'audio');
if (v?.codec_name !== 'h264' || v.width !== edit.width || v.height !== edit.height ||
    Number(v.nb_frames) !== edit.frames || v.avg_frame_rate !== edit.fps + '/1' ||
    a?.codec_name !== 'aac' || a.channels !== 2 || Number(a.sample_rate) !== 48000 ||
    Math.abs(Number(result.format.duration) - duration) > 0.012) throw Error('Export does not match the timeline.');
const levels = measureMaster(mp4, edit.master);
renameSync(mp4, join(out, basename + '.mp4'));
copyFileSync(mix, join(out, 'mix.wav'));
for (const [src, dest] of [['voice-stem.wav','voice.wav'], ['music-stem.wav','music.wav']]) {
  ff(['-i', join(work, src), '-c:a','pcm_s24le', join(out, dest)]);
}
writeFileSync(join(out, 'captions.zh.srt'), edit.captions.map((c,i) =>
  (i+1) + '\n' + stamp(c.from) + ' --> ' + stamp(c.to) + '\n' + c.text + '\n').join('\n'));
console.log(JSON.stringify({duration, frames: edit.frames, gapDb, ...levels}));
console.log(join(out, basename + '.mp4'));
