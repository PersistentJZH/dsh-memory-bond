import React from 'react';
import {AbsoluteFill, Audio, Sequence, staticFile, useCurrentFrame} from 'remotion';
import edit from '../edit.json';
import {cameraAt, ScreenCrop, sourceAt} from './Recording';
import './style.css';

function Masthead() {
  const mark = `url("${staticFile('memory-icon.svg')}")`;
  return <header>
    <div className="brand"><span className="brand-mark" style={{maskImage: mark, WebkitMaskImage: mark}} />DSH Memory Bond</div>
    <div className="descriptor">DeepSeek Harness 的本地优先记忆插件</div>
  </header>;
}

function Answer({src, camera, frame}) {
  return <>
    <div className="opening-title">
      <div className="topic">跨项目记忆</div>
      <h1>换了项目，<br /><span>还记得我？</span></h1>
    </div>
    <div className="answer-window">
      <div className="window-header">
        <div className="recorded-folder">
          <ScreenCrop src={src} camera={[16, 264, 1.8]} frame={frame} />
        </div>
        <span>新会话</span>
      </div>
      <div className="dialog">
        <ScreenCrop src={src} camera={camera} underline={edit.shots.answer.underline} frame={frame} />
      </div>
    </div>
  </>;
}

function Flashback({src, camera, frame}) {
  return <>
    <div className="flashback-title">
      <svg viewBox="0 0 50 44" aria-hidden="true"><path d="M5 18h23c10 0 16 5 16 14v5M16 7 5 18l11 11" /></svg>
      <h2>回到上个会话</h2>
    </div>
    <div className="recipe-window">
      <ScreenCrop src={src} camera={camera} underline={edit.shots.recipe.underline} frame={frame} />
    </div>
  </>;
}

export function Opening({preRollFrames = 0}) {
  const frame = Math.max(0, useCurrentFrame() - preRollFrames);
  const isAnswer = frame < edit.flashbackFrame;
  const shot = isAnswer ? edit.shots.answer : edit.shots.recipe;
  const src = sourceAt(frame, shot.sourceFrames);
  const camera = cameraAt(frame, shot.camera);
  const caption = edit.captions.find(cue => cue.from <= frame && frame < cue.to);
  return <AbsoluteFill className={isAnswer ? 'stage ink' : 'stage paper'}>
    <Masthead />
    {isAnswer ? <Answer {...{src, camera, frame}} /> : <Flashback {...{src, camera, frame}} />}
    {caption && <div className="subtitle">{caption.text}</div>}
    <Sequence from={preRollFrames} layout="none"><Audio src={staticFile('mix.wav')} /></Sequence>
  </AbsoluteFill>;
}
