"""Original Memory Bond electronic score. python score.py --seconds 38.4 --out music.wav"""
import argparse
from pathlib import Path
import numpy as np
from scipy import signal
from scipy.io import wavfile

RATE = 48000
BEAT = .70
ORIGIN = .09
CHORDS = [(38,[57,61,64,66]), (42,[57,61,64,68]),
          (35,[57,61,62,66]), (40,[56,59,61,66])]
HOOK = [(0,69,.13,.86,-.15),(.46,73,.15,.77,.10),(.98,71,.32,.87,.20)]
CLOSE = [(0,68,.20,.64,-.13),(.72,71,.21,.68,.07),(1.5,69,.29,.82,.08)]

def envelope(t, attack, hold, release):
    return (1-np.exp(-(t/attack)**1.5))*np.exp(-np.maximum(t-hold,0)**1.18/release**1.18)

def oscillator(note, length):
    t=np.arange(round(length*RATE))/RATE
    return t, 2*np.pi*(440*2**((note-69)/12))*t

def compose(duration=12.30):
    if duration < 5: raise ValueError('Choose at least 5 seconds.')
    n=round(duration*RATE)
    rng=np.random.default_rng(27)
    layers={k:np.zeros((n,2)) for k in ('harmony','sub','pulse','theme','kit')}
    def add(layer, when, x, pan=0):
        start=round(RATE*when)
        if start>=n:return
        a=np.cos(np.pi*(pan+1)/4); b=np.sin(np.pi*(pan+1)/4)
        y=x[:,None]*np.array([a,b])*1.4142
        count=min(len(x),n-start)
        layers[layer][start:start+count]+=y[:count]
    def motif(at,notes,level=1):
        for offset,note,length,g,side in notes:
            t,p=oscillator(note,length+.48)
            z=.81*np.sin(p+.49*np.exp(-t/.13)*np.sin(2*p))+.18*np.sin(2*p+.15)+.12*np.exp(-t/.21)*np.sin(3*p+.32)
            e=envelope(t,.024,length,.135)*(.75+.25*np.exp(-t/.14))
            x=level*g*z*e
            add('theme',at+offset*BEAT,x,side)
            add('theme',at+offset*BEAT+.195,x*.115,-side-.08)
    # Leave space for a resolving chord and a short tail.
    bars=max(1,int((duration-.70-ORIGIN)//(4*BEAT)))
    for bar in range(bars+1):
        final=bar==bars
        root,pitches=CHORDS[0 if final else bar%4]
        base=ORIGIN+bar*4*BEAT
        length=.30 if final else 2.63
        for j,note in enumerate(pitches):
            t,p=oscillator(note,length+.86)
            for side in [-1,1]:
                detune=2**((side*(1.5+j*.37))/1200)
                z=p*detune+.024*np.sin(t*4+.7*j)
                warm=np.sin(z+.34*j)+.21*np.sin(2*z+.38)+.115*np.sin(3*z+.21*j)+.045*np.sin(5*z)
                add('harmony',base+.008*j,warm*envelope(t,.17+.02*j,length,.29)*.20*(1-.07*j),side*(.30+.11*j))
        bass=[(0,root,.45,.92)] if final else [(0,root,.72,1),(1.75,root+12,.21,.63),(2.5,root+7,.43,.67),(3.46,root+12,.22,.54)]
        for off,note,length,velocity in bass:
            t,p=oscillator(note,length+.36)
            z=np.sin(p)+.38*np.sin(2*p+.18)+.19*np.sin(3*p)+.07*np.sin(4*p)
            add('sub',base+off*BEAT,z*envelope(t,.016,length,.12)*velocity)
        if final:continue
        for k,step in enumerate([.5,1.25,2.0,2.75,3.25,3.75]):
            if bar==bars-1 and step>=3:continue
            note=pitches[[0,1,3,1,2,0][k]]-(12 if k in (0,3) else 0)
            t,p=oscillator(note,.34)
            z=.73*np.sin(p)+.28*np.exp(-t/.065)*np.sin(2*p+.32)+.16*np.exp(-t/.08)*np.sin(3*p+.2)
            e=(1-np.exp(-t/.010))*np.exp(-t/.062)
            add('pulse',base+step*BEAT+([0,.010,-.004,.009,0,.012][k]),z*e*[.73,.47,.8,.63,.38,.49][k],[-.27,.19,.33,-.26,.18,.23][k])
        for step,level in [(0,1),(2.54,.64)]:
            t=np.arange(round(.28*RATE))/RATE
            p=2*np.pi*(48*t+4.20*(1-np.exp(-t/.029)))
            x=(1-np.exp(-t/.003))*np.exp(-t/.066)*(np.sin(p)+.13*np.sin(2*p))
            add('kit',base+step*BEAT,x*level*.9)
        for step in [1.,3.]:
            t=np.arange(round(.11*RATE))/RATE
            z=.85*np.sin(2*np.pi*(215*t+1.02*(1-np.exp(-t/.010))))+.25*np.sin(2*np.pi*610*t)
            add('kit',base+step*BEAT+.009,z*(1-np.exp(-t/.0028))*np.exp(-t/.021)*.54,.15)
        for step in [.5,1.5,2.5,3.5]:
            t=np.arange(round(.052*RATE))/RATE
            noise=signal.sosfilt(signal.butter(2,[1350,4700],fs=RATE,btype='bandpass',output='sos'),rng.normal(0,1,len(t)))
            add('kit',base+step*BEAT+.008,noise*(1-np.exp(-t/.0019))*np.exp(-t/.0075)*.14,-.34 if step<2 else .31)
    for bar in range(bars):
        if bar%4==0:motif(ORIGIN+bar*4*BEAT+.035,HOOK,1 if bar==0 else .78)
        elif bar%4==2:motif(ORIGIN+bar*4*BEAT+.10,HOOK,.92)
    motif(ORIGIN+(bars*4-1.5)*BEAT,CLOSE,.93)
    levels={'harmony':-23,'sub':-21.9,'pulse':-25.8,'theme':-23.0,'kit':-26.6}
    bed=np.zeros((n,2))
    for label,lev in levels.items():
        x=layers[label]
        bed+=x*10**(lev/20)/np.sqrt(np.mean(x[:min(round(11.2*RATE),n)]**2))
    return signal.sosfilt(signal.butter(2,[43,6700],fs=RATE,btype='bandpass',output='sos'),bed,axis=0)

if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--seconds',type=float,default=38.4)
    parser.add_argument('--out',type=Path,default=Path('music.wav'))
    args=parser.parse_args()
    music=compose(args.seconds)
    t=np.arange(len(music))/RATE
    music*=(np.clip(t/.022,0,1)*np.clip((args.seconds-t)/.71,0,1)**1.28)[:,None]
    music*=.70/np.max(np.abs(music))
    wavfile.write(args.out,RATE,np.round(music*32767).astype(np.int16))
