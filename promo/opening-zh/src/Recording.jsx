import React from 'react';
import {AbsoluteFill, Img, interpolate, staticFile} from 'remotion';
import {sampleHeight, sampleWidth, smooth, sourceFrameAt, sourceHeight, sourceWidth} from './framing.mjs';
export {cameraAt, smooth} from './framing.mjs';

export function sourceAt(frame, keys) {
  const n = sourceFrameAt(frame, keys);
  return staticFile(`frames/${String(n).padStart(4, '0')}.png`);
}

function Underline({drawing, frame, scaleX = 1, scaleY = 1}) {
  if (!drawing) return null;
  const progress = interpolate(frame, drawing.frames, [0, 1], smooth);
  if (progress <= 0) return null;
  const [x, y, w, h] = drawing.rect;
  return <div style={{
    position: 'absolute', left: x * scaleX, top: y * scaleY,
    width: w * scaleX * progress, height: h * scaleY, borderRadius: h * scaleY,
    background: drawing.color ?? '#b18a45', opacity: 0.84,
  }} />;
}

// Camera coordinates and underline rectangles use the original 1280-wide image.
export function ScreenCrop({src, camera, underline, frame}) {
  const [x, y, scale] = camera;
  return <AbsoluteFill style={{overflow: 'hidden'}}>
    <div style={{
      position: 'absolute', width: 1280, height: 778,
      transformOrigin: '0 0',
      transform: `scale(${scale}) translate(${-x}px, ${-y}px)`,
    }}>
      <Img src={src} style={{display: 'block', width: 1280, height: 778}} />
      <Underline drawing={underline} frame={frame} />
    </div>
  </AbsoluteFill>;
}

// FFmpeg has already sampled this frame for this camera scale. Integer offsets
// and the image's intrinsic dimensions preserve its pixels during composition.
export function PixelCrop({sourceFrame, camera, underline, frame}) {
  const [x, y, scale] = camera;
  const width = sampleWidth(scale), height = sampleHeight(width);
  const scaleX = width / sourceWidth, scaleY = height / sourceHeight;
  const src = staticFile(`frames/${width}-${String(sourceFrame).padStart(4, '0')}.png`);
  return <AbsoluteFill style={{overflow: 'hidden'}}>
    <div style={{
      position: 'absolute', left: -Math.round(x * scaleX), top: -Math.round(y * scaleY), width, height,
    }}>
      <Img src={src} style={{display: 'block', width, height}} />
      <Underline drawing={underline} frame={frame} scaleX={scaleX} scaleY={scaleY} />
    </div>
  </AbsoluteFill>;
}
