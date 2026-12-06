import React from 'react';
import {Composition, registerRoot} from 'remotion';
import edit from '../edit.json';
import {Opening} from './Opening';
import {InterfaceOpening} from './InterfaceOpening';

function Film({view, preRollFrames}) {
  if (view === 'interface' || view === 'interface-clear') {
    return <InterfaceOpening preRollFrames={preRollFrames} clear={view === 'interface-clear'} />;
  }
  return <Opening preRollFrames={preRollFrames} />;
}

function Root() {
  return <Composition
    id="OpeningZH"
    component={Film}
    defaultProps={{preRollFrames: 0, view: 'editorial'}}
    durationInFrames={edit.frames}
    calculateMetadata={({props}) => ({durationInFrames: edit.frames + props.preRollFrames})}
    fps={edit.fps}
    width={1920}
    height={1080}
  />;
}

registerRoot(Root);
