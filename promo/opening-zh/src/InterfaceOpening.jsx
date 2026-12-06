import React from 'react';
import {AbsoluteFill, Audio, interpolate, Sequence, staticFile, useCurrentFrame} from 'remotion';
import edit from '../edit.json';
import layout from '../interface.json';
import clearShots from '../interface-clear.json';
import {cameraAt, PixelCrop, ScreenCrop, smooth, sourceAt} from './Recording';
import {sourceFrameAt} from './framing.mjs';
import './interface.css';

function ProjectCue({frame, cue}) {
  const [left, top, w, h] = cue.rect;
  const [appear, drawn, fade, gone] = cue.frames;
  if (frame < appear || frame >= gone) return null;
  const scale = layout.shellScale;
  return <div style={{
    position: 'absolute', left: left * scale, top: top * scale,
    height: h * scale, borderRadius: 3, backgroundColor: '#4570ba',
    width: w * scale * interpolate(frame, [appear, drawn], [0, 1], smooth),
    opacity: interpolate(frame, [fade, gone], [0.85, 0], smooth),
  }} />;
}

export function InterfaceOpening({preRollFrames = 0, clear = false}) {
  const frame = Math.max(0, useCurrentFrame() - preRollFrames);
  const shot = frame < edit.flashbackFrame ? 'answer' : 'recipe';
  const view = clear ? {...layout[shot], ...clearShots[shot]} : layout[shot];
  const sourceKeys = edit.shots[shot].sourceFrames;
  const Crop = clear ? PixelCrop : ScreenCrop;
  const picture = clear ? {sourceFrame: sourceFrameAt(frame, sourceKeys)} : {src: sourceAt(frame, sourceKeys)};
  const cue = edit.captions.find(c => c.from <= frame && frame < c.to);
  const mark = `url("${staticFile('memory-icon.svg')}")`;
  return <AbsoluteFill className="interface-film">
    <div className="interface-screen" style={{height: layout.uiHeight}}>
      <Crop {...picture} camera={[0, 0, layout.shellScale]} frame={frame} />
      <div className={'interface-pane ' + shot} style={{
        left: layout.sidebarSourceWidth * layout.shellScale, top: view.paneTop,
      }}>
        <Crop {...picture} camera={cameraAt(frame, view.camera)} underline={view.underline} frame={frame} />
      </div>
      <ProjectCue frame={frame} cue={view.projectCue} />
    </div>
    <div className="interface-footer" style={{top: layout.uiHeight}}>
      <div className="interface-credit">
        <span className="interface-mark" style={{maskImage: mark, WebkitMaskImage: mark}} />
        DSH Memory Bond
      </div>
      {cue && <div className="interface-subtitle">{cue.text}</div>}
    </div>
    <Sequence from={preRollFrames} layout="none"><Audio src={staticFile('mix.wav')} /></Sequence>
  </AbsoluteFill>;
}
