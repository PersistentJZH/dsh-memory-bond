import {execFileSync, spawnSync} from 'node:child_process';
import {join} from 'node:path';
import ffmpeg from '@ffmpeg-installer/ffmpeg';

const rate = 48000;

export function ff(args, options = {}) {
  return execFileSync(ffmpeg.path, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], {
    maxBuffer: 48 * 1024 * 1024,
    ...options,
  });
}

function loudness(input, master) {
  const filter = `loudnorm=I=${master.lufs}:TP=${master.truePeakDb}:LRA=11:print_format=json`;
  const result = spawnSync(ffmpeg.path, ['-hide_banner', '-nostats', '-nostdin', '-i', input,
    '-vn', '-af', filter, '-f', 'null', '-'], {encoding: 'utf8'});
  if (result.status !== 0) throw new Error(result.stderr);
  const report = result.stderr.match(/\{\s*"input_i"[\s\S]*?\}/);
  if (!report) throw new Error('FFmpeg did not return a loudness measurement.');
  return JSON.parse(report[0]);
}

function gainExpression(points) {
  let expression = String(points.at(-1)[1]);
  for (let i = points.length - 2; i >= 0; i--) {
    const [t0, v0] = points[i];
    const [t1, v1] = points[i + 1];
    const ramp = v0 === v1 ? v0 : `(${v0}+(${v1}-${v0})*clip((t-${t0})/(${t1}-${t0}),0,1))`;
    expression = `if(lt(t,${t1}),${ramp},${expression})`;
  }
  return `volume='exp(log(10)*(${expression})/20)':eval=frame`;
}

function stereoSamples(path) {
  const bytes = ff(['-i', path, '-c:a', 'pcm_f32le', '-f', 'f32le', 'pipe:1']);
  return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
}

// Use the same 20 ms windows of both stems. Scene holds and pauses do not
// count toward the requested voice-to-music difference.
function speakingLevels(voice, music) {
  if (voice.length !== music.length) throw new Error('Audio stem lengths differ.');
  const window = 2 * Math.round(0.02 * rate);
  const gatePower = 10 ** (-36 / 10);
  let voicePower = 0, musicPower = 0, count = 0;
  for (let i = 0; i + window <= voice.length; i += window) {
    let v = 0, m = 0;
    for (let j = i; j < i + window; j++) {
      v += voice[j] ** 2;
      m += music[j] ** 2;
    }
    if (v / window < gatePower) continue;
    voicePower += v;
    musicPower += m;
    count += window;
  }
  if (!count || !musicPower) throw new Error('No measurable dialogue or music.');
  return {
    voiceDb: 10 * Math.log10(voicePower / count),
    musicDb: 10 * Math.log10(musicPower / count),
  };
}

export function makeMix(edit, work, publicDir) {
  const duration = edit.frames / edit.fps;
  const samples = Math.round(duration * rate);
  const voice = join(work, 'voice-stem.wav');
  const music = join(work, 'music-envelope.wav');
  const bus = join(work, 'mix-before-master.wav');
  const mix = join(publicDir, 'mix.wav');
  const inputs = edit.voiceEdits.flatMap(cut => ['-i', cut.file]);
  const cuts = edit.voiceEdits.map((cut, i) => {
    const speed = cut.speed ?? 1;
    const fadeAt = ((cut.out - cut.in) / speed - 0.012).toFixed(5);
    const delay = Math.round(cut.at * rate);
    return `[${i}:a]atrim=start=${cut.in}:end=${cut.out},asetpts=PTS-STARTPTS,aresample=${rate},atempo=${speed},` +
      `afade=t=in:d=0.008,afade=t=out:st=${fadeAt}:d=0.012,adelay=${delay}S[v${i}]`;
  });
  const labels = cuts.map((_, i) => `[v${i}]`).join('');
  cuts.push(`${labels}amix=inputs=${cuts.length}:normalize=0,apad,atrim=end_sample=${samples},` +
    'highpass=f=68,equalizer=f=295:t=q:w=1.0:g=-1.9,equalizer=f=2250:t=q:w=0.95:g=1.25,' +
    'treble=f=7600:g=-1.9,acompressor=threshold=0.22:ratio=1.65:attack=7:release=80:knee=2.5,' +
    'pan=stereo|c0=c0|c1=c0[vo]');
  ff([...inputs, '-filter_complex', cuts.join(';'), '-map', '[vo]', '-c:a', 'pcm_f32le', voice]);

  const fade = edit.music.fadeOutSeconds;
  const bedFilter = [`aresample=${rate}`, `atrim=end_sample=${samples}`, 'asetpts=PTS-STARTPTS',
    gainExpression(edit.music.gainPointsDb), `afade=t=out:st=${duration - fade}:d=${fade}`].join(',');
  ff(['-i', edit.music.file, '-af', bedFilter, '-c:a', 'pcm_f32le', music]);

  const voiceSamples = stereoSamples(voice);
  const levels = speakingLevels(voiceSamples, stereoSamples(music));
  const trim = levels.voiceDb - levels.musicDb - edit.music.belowVoiceDb;
  const bed = join(work, 'music-stem.wav');
  ff(['-i', music, '-af', `volume=${trim.toFixed(5)}dB`, '-c:a', 'pcm_f32le', bed]);
  const measured = speakingLevels(voiceSamples, stereoSamples(bed));
  ff(['-i', voice, '-i', bed, '-filter_complex', 'amix=inputs=2:normalize=0', '-c:a', 'pcm_f32le', bus]);

  const pass = loudness(bus, edit.master);
  const master = `loudnorm=I=${edit.master.lufs}:TP=${edit.master.truePeakDb}:LRA=11:linear=true` +
    `:measured_I=${pass.input_i}:measured_TP=${pass.input_tp}:measured_LRA=${pass.input_lra}` +
    `:measured_thresh=${pass.input_thresh}:offset=${pass.target_offset},` +
    `aformat=sample_rates=${rate}:channel_layouts=stereo,atrim=end_sample=${samples}`;
  ff(['-i', bus, '-af', master, '-c:a', 'pcm_s24le', mix]);
  return {mix, gapDb: measured.voiceDb - measured.musicDb};
}

export function measureMaster(path, master) {
  const data = loudness(path, master);
  return {integratedLUFS: Number(data.input_i), truePeakDbTP: Number(data.input_tp)};
}
