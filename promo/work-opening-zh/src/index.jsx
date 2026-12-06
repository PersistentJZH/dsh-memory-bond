import React from 'react';
import {AbsoluteFill, Audio, Composition, Img, Sequence, interpolate, registerRoot, staticFile, useCurrentFrame} from 'remotion';
import edit from '../edit.json';
import './opening.css';

function ScreenShot({shot, frames}) {
  const local = useCurrentFrame();
  const frame = local + shot.from;
  const [left, top, width, height] = shot.crop;
  const scaleX = edit.width / width;
  const scaleY = edit.pictureHeight / height;
  return <div className="screen" style={{height: edit.pictureHeight}}>
    <Img className="screen-frame" src={staticFile(frames[local])} />
    {edit.accents.filter(a => frame >= a.from && frame < a.to).map(a => {
      const [x, y, w, h] = a.rect;
      const opacity = interpolate(frame, [a.from, a.from + 5, a.to - 5, a.to - 1], [0, 0.88, 0.88, 0], {extrapolateLeft: 'clamp', extrapolateRight: 'clamp'});
      return <div key={a.from} className="accent" style={{left: Math.round((x-left)*scaleX), top: Math.round((y-top)*scaleY),
        width: Math.max(2, Math.round(w*scaleX)), height: Math.max(2, Math.round(h*scaleY)), opacity}} />;
    })}
  </div>;
}

function Film({framesByShot, preRoll = 0, previewAudio = false}) {
  const frame = useCurrentFrame() - preRoll;
  const caption = edit.captions.find(c => frame >= c.from && frame < c.to);
  const shot = edit.shots.find(s => frame >= s.from && frame < s.to) ?? edit.shots[0];
  return <AbsoluteFill className="film">
    {edit.shots.map((s, i) => <Sequence key={s.from} from={s.from + preRoll} durationInFrames={s.to - s.from} name={s.project}>
      <ScreenShot shot={s} frames={framesByShot[i]} />
    </Sequence>)}
    <div className="caption-bar" style={{top: edit.pictureHeight}}>
      <div className="brand" style={{opacity: interpolate(frame,[64,80],[0,1],{extrapolateLeft:'clamp',extrapolateRight:'clamp'})}}>DSH Memory Bond</div>
      <div className="caption">{caption?.text}</div>
      <div className="project">{shot.media === 'original' ? '上个项目　' : ''}{shot.project}</div>
    </div>
    {previewAudio && <Sequence from={preRoll}><Audio src={staticFile('mix.wav')} /></Sequence>}
  </AbsoluteFill>;
}

function Root() {
  return <Composition id="WorkOpeningZH" component={Film} width={edit.width} height={edit.height}
    fps={edit.fps} durationInFrames={edit.frames}
    defaultProps={{framesByShot: [], preRoll: 0, previewAudio: false}}
    calculateMetadata={({props}) => ({durationInFrames: edit.frames + props.preRoll})} />;
}
registerRoot(Root);
