import {Easing, interpolate} from 'remotion';

export const sourceWidth = 1280;
export const sourceHeight = 778;
export const clamp = {extrapolateLeft: 'clamp', extrapolateRight: 'clamp'};
export const smooth = {...clamp, easing: Easing.bezier(0.36, 0, 0.18, 1)};

function columnAt(frame, keys, column, options) {
  return interpolate(frame, keys.map(k => k[0]), keys.map(k => k[column]), options);
}

export function sourceFrameAt(frame, keys) {
  return Math.round(columnAt(frame, keys, 1, clamp));
}

export function cameraAt(frame, keys) {
  return [1, 2, 3].map(column => columnAt(frame, keys, column, smooth));
}

export function sampleWidth(scale) {
  return Math.round(sourceWidth * scale);
}

export function sampleHeight(width) {
  return Math.round(width * sourceHeight / sourceWidth);
}
