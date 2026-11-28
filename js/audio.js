/* αtmos — the audio engine: the audio context and the limiter on the master output, the fade curves,
   decoding a sound, each sound's chain of effects, scheduling and looping, playing and stopping,
   previews, and the WAV export. Moved here from the single app.js line for line, without changes. */

const AC = window.AudioContext || window.webkitAudioContext;
const ctx = new AC();
const master = ctx.createGain();
limitTo(ctx, master);
/* A gentle limiter between the master volume and the output, for playback and for exported files
   alike. With many sounds at once their levels add up and the peaks would crackle; this holds down
   only what goes above -3 dB and leaves everything below as it is. The browser's compressor adds
   some loudness of its own to make up for what it takes away; the gain after it removes exactly
   that, so a quiet mix comes out at the level it went in. */
function limitTo(context, from) {
  const THRESHOLD = -3, RATIO = 20;
  const lim = context.createDynamicsCompressor();
  lim.threshold.value = THRESHOLD; lim.knee.value = 0; lim.ratio.value = RATIO;
  lim.attack.value = 0.003; lim.release.value = 0.25;
  const trim = context.createGain();
  trim.gain.value = Math.pow(10, THRESHOLD * (1 - 1 / RATIO) * 0.6 / 20);
  from.connect(lim); lim.connect(trim); trim.connect(context.destination);
}

/* curves for smooth (equal-power) fades */
const N = 64, CIN = new Float32Array(N), COUT = new Float32Array(N);
for (let i = 0; i < N; i++) { const x = i / (N - 1); CIN[i] = Math.sin(x * Math.PI / 2); COUT[i] = Math.cos(x * Math.PI / 2); }
const scaled = (base, k) => { if (k === 1) return base; const c = new Float32Array(N); for (let i = 0; i < N; i++) c[i] = base[i] * k; return c; };

function loadBuffer(path) {
  if (buffers.has(path)) return buffers.get(path);
  // keep the promise, so a file used by several sounds is decoded only once
  const p = readFile(path).then(f => f.arrayBuffer()).then(ab => ctx.decodeAudioData(ab));
  buffers.set(path, p);
  p.catch(() => { if (buffers.get(path) === p) buffers.delete(path); });
  return p;
}

/* ---------- audio: chain and scheduling ---------- */
function effectiveGain(t) {
  const anySolo = cur && cur.tracks.some(x => x.solo);
  if (t.muted || (anySolo && !t.solo)) return 0;
  return t.volume;
}
/* ---------- effects ---------- */
/* The lines of the table. ("Echo" is gone: an echo belongs to a place, and the spaces carry it now. A file that has an
   amount of it keeps it, unused.) "How it moves" holds two saved amounts: `movement` (it wanders around its place, all the
   time) and `trajectory` (it passes by, each time it plays); only one of them is ever at work. */
const FILTERS = [
  ['reverb', 'Space'],
  ['muffled', 'Behind a'],
  ['underwater', 'Underwater'],
  ['waves', 'Rise and fall'],
  ['movement', 'How it moves']
];
/* Every amount is saved from 0 to 100. The first seven are the effects themselves (`echo` and `thin` are kept for
   old files, unused); the rest shape them, and their defaults are what the effect did before it could be shaped,
   so a file without them sounds as it always did. */
const FX_DEFAULTS = { reverb: 0, echo: 0, muffled: 0, thin: 0, waves: 0, movement: 0, trajectory: 0,
  reverbLength: 50, reverbDirect: 100, reverbWait: 0, reverbBright: 100, underwater: 0, underwaterSway: 50, wavesSpeed: 50, moveSpeed: 50, passWay: 100 };
const FX_MAIN = ['reverb', 'muffled', 'underwater', 'waves', 'movement', 'trajectory'];
/* Spaces: what a place gives back of a sound. Each is drawn as the answer of that place to one clap (an "impulse
   response"), made of up to four things:
   - the tail: countless reflections fused into a wash that dies away. rt = seconds for it to die away completely,
     pre = the silence before it, dark = how much sooner its highs die than its lows (rock, earth, leaves),
     tail = how much of it there is (1 in a closed place, little under an open sky);
   - er: a few reflections off the nearest walls, in the first 80 ms;
   - flutter: the sound thrown back and forth between two facing walls, every `every` seconds, each time `keep` of
     the time before, starting at `g`;
   - echoes: whole returns of the sound from far walls, [seconds, how loud, which side (-1 left, 1 right), how blurred
     in ms]; scatter: many faint ones at random, as off the trunks of a wood.
   `group` is where it stands in the list. The labels are said after "As in"; `say` is what the writer reads beside
   the choice: what the place sounds like, then the scenes it is for. */
// the three kinds of echo are no longer offered. The names stay, for the files that carry them
const ECHOES = { near: 1, valley: 1, mountain: 1 };
const SPACE_GROUPS = { in: 'Indoors', under: 'Under ground', out: 'Outdoors' };
const SPACES = {
  room:      { group: 'in',    label: 'a room', say: 'A short ring, close around you: a bedroom, a study, a cabin',          rt: 0.5, pre: 0.004, dark: 0.50, er: 6 },
  bigroom:   { group: 'in',    label: 'a large room', say: 'A fuller ring, about a second long: a tavern, a parlour, a schoolroom',    rt: 1.1, pre: 0.008, dark: 0.45, er: 6 },
  hall:      { group: 'in',    label: 'a great hall', say: 'Wide and soft, and it lingers: a castle hall, a station, a ballroom',    rt: 2.6, pre: 0.025, dark: 0.35, er: 4 },
  cathedral: { group: 'in',    label: 'a cathedral', say: 'It rings on and on, filling the air: a church, a temple, a great nave',     rt: 6.5, pre: 0.060, dark: 0.25, er: 3 },
  corridor:  { group: 'in',    label: 'a corridor', say: 'Quick rebounds between two walls: a passage, a stairwell, a prison',      rt: 1.4, pre: 0.006, dark: 0.30, er: 4, tail: 0.7, flutter: { every: 0.024, keep: 0.82, n: 22, g: 0.5 } },
  cellar:    { group: 'under', label: 'a cellar', say: 'Short, dark and close: a cellar, a crypt, a dungeon',        rt: 1.0, pre: 0.005, dark: 0.85, er: 12 },
  cave:      { group: 'under', label: 'a cave', say: 'Long and dark, off the rock all around: caves and caverns',          rt: 4.5, pre: 0.012, dark: 0.75, er: 14 },
  tunnel:    { group: 'under', label: 'a tunnel', say: 'Long, with a rebound that keeps coming: a mine, a sewer, an underpass',        rt: 3.2, pre: 0.010, dark: 0.55, er: 8, tail: 0.75, flutter: { every: 0.041, keep: 0.88, n: 40, g: 0.42 } },
  street:    { group: 'out',   label: 'a narrow street', say: 'Dry rebounds that die at once: an alley, a village lane', rt: 0.6, pre: 0.012, dark: 0.30, er: 3, tail: 0.35, flutter: { every: 0.036, keep: 0.72, n: 12, g: 0.7 } },
  square:    { group: 'out',   label: 'a town square', say: 'Two or three quick returns off the housefronts: a square, a courtyard, a market',   rt: 1.3, pre: 0.030, dark: 0.40, er: 2, tail: 0.35, echoes: [[0.16, 0.45, -0.6, 3], [0.23, 0.35, 0.7, 4], [0.37, 0.2, -0.2, 6]] },
  forest:    { group: 'out',   label: 'a forest', say: 'Soft and short, with no clear echo: a wood, a thick garden',        rt: 0.9, pre: 0.020, dark: 0.70, er: 0, tail: 0.6, scatter: { n: 14, from: 0.03, to: 0.28, g: 0.25 } },
  canyon:    { group: 'out',   label: 'a canyon', say: 'Five echoes close together, from one side then the other: a gorge, a quarry',        rt: 2.8, pre: 0.080, dark: 0.50, er: 2, tail: 0.35, echoes: [[0.42, 0.55, 0.7, 3], [0.8, 0.4, -0.7, 5], [1.2, 0.28, 0.5, 7], [1.62, 0.19, -0.4, 9], [2.05, 0.12, 0.3, 11]] },
  mountains: { group: 'out',   label: 'the mountains', say: 'A silence, then three or four far echoes, each one fainter: a shout from the peaks, a high valley',   rt: 3.6, pre: 0.250, dark: 0.60, er: 0, tail: 0.15, echoes: [[0.95, 0.5, -0.7, 5], [1.75, 0.32, 0.8, 8], [2.7, 0.19, -0.3, 12], [3.4, 0.11, 0.5, 15]] }
};
const irCache = new Map();
/* The space is shaped by hand (the places to choose from are gone): a plain tail as long as "Length" says, with a few
   walls in it, its tone and its wait set on the sound's own send. Lengths go in steps of 5, from 0.3 to 8 seconds, so
   sounds with the same length ring in the same place and the audio thread carries one space for each length in use. */
const lenStep = v => Math.round((v ?? 50) / 5) * 5;
const lenSec = v => 0.3 * Math.pow(8 / 0.3, v / 100);
const lenOf = sec => Math.max(0, Math.min(100, 100 * Math.log(sec / 0.3) / Math.log(8 / 0.3)));
function impulse(context, type = 'cathedral') {
  const L = /^len(\d+)$/.exec(type);
  const sp = L ? { rt: lenSec(+L[1]), pre: 0.004, dark: 0.4, er: 6 } : SPACES[type] || SPACES.cathedral, sr = context.sampleRate, key = sr + type;
  if (irCache.has(key)) return irCache.get(key);
  const pre = Math.round(sp.pre * sr), far = sp.echoes ? sp.echoes[sp.echoes.length - 1][0] + 0.4 : 0;
  const tailLen = Math.round(sp.rt * 1.05 * sr), len = pre + Math.max(tailLen, Math.round(far * sr));
  const b = new AudioBuffer({ length: len, numberOfChannels: 2, sampleRate: sr });
  const ch = [b.getChannelData(0), b.getChannelData(1)];
  // the tail, with the nearest walls in it
  let energy = 0;
  for (let c = 0; c < 2; c++) {
    const d = ch[c];
    let y = 0;
    for (let i = pre; i < pre + tailLen; i++) {
      const x = (i - pre) / sr;
      const env = Math.exp(-6.9 * x / sp.rt);                       // -60 dB at the end of the tail
      const k = Math.max(0.04, 0.9 - sp.dark * 0.85 * (x / sp.rt) - sp.dark * 0.1); // highs die away before lows
      y += k * ((Math.random() * 2 - 1) - y);
      d[i] = y * env;
    }
    // early reflections: small "taps" off the walls in the first ~80 ms
    for (let r = 0; r < sp.er; r++) {
      const at = pre + Math.round((0.004 + Math.random() * 0.075) * sr);
      if (at < len) d[at] += (Math.random() < 0.5 ? -1 : 1) * (0.5 + Math.random() * 0.5) * (1 - r / (sp.er + 1));
    }
    for (let i = 0; i < len; i++) energy += d[i] * d[i];
  }
  // predictable tail volume: as loud as the sound that made it in a closed place, less under an open sky.
  // The two ears together, so nothing that comes from one side is evened out
  const norm = (sp.tail === undefined ? 1 : sp.tail) / Math.sqrt(energy / 2 || 1);
  for (let c = 0; c < 2; c++) for (let i = 0; i < len; i++) ch[c][i] *= norm;
  /* one return of the sound: a short blurred burst (a wall is rough, it does not answer with a click), as loud as
     `g`, more on one side than the other, the far ear a moment later; the more blurred, the duller */
  const back = (sec, g, side, blur) => {
    const n = Math.max(2, Math.round(blur / 1000 * sr)), k = Math.max(0.15, Math.min(0.9, 0.9 - blur * 0.05));
    for (let c = 0; c < 2; c++) {
      const farEar = (side < 0) === (c === 1), at = pre + Math.round((sec + (farEar ? 0.0006 * Math.abs(side) : 0)) * sr);
      const lvl = g * Math.SQRT2 * Math.sqrt((1 + (c ? side : -side)) / 2), burst = new Float32Array(n);
      let y = 0, e = 0;
      for (let j = 0; j < n; j++) { y += k * ((j ? Math.random() * 2 - 1 : 1) * Math.exp(-4 * j / n) - y); burst[j] = y; e += y * y; }
      const s = lvl / Math.sqrt(e || 1);
      for (let j = 0; j < n && at + j < len; j++) ch[c][at + j] += burst[j] * s;
    }
  };
  if (sp.flutter) for (let i = 0; i < sp.flutter.n; i++) back(sp.flutter.every * (i + 1), sp.flutter.g * Math.pow(sp.flutter.keep, i), i % 2 ? 0.8 : -0.8, 1 + i * 0.3);
  if (sp.scatter) for (let i = 0; i < sp.scatter.n; i++) { const u = Math.random(); back(sp.scatter.from + u * (sp.scatter.to - sp.scatter.from), sp.scatter.g * (1 - 0.7 * u), Math.random() * 2 - 1, 3 + u * 6); }
  if (sp.echoes) sp.echoes.forEach(e => back(...e));
  irCache.set(key, b); return b;
}
/* The spaces are shared. A space is the costliest thing a sound can carry: a long cathedral costs the audio thread
   about five times what placing the sound does, and with one for each sound a composition of twenty filled the whole
   thread, so that the browser began to drop sounds. Now each kind of place rings once, for all the sounds sent into it
   (per output: the playback and an export each have their own). A sound's amount of space is how much of it it sends. */
function spaceBus(dest, type) {
  const all = dest.spaces || (dest.spaces = new Map());
  if (all.has(type)) return all.get(type);
  const context = dest.context, b = { in: context.createGain() };
  b.ring = () => {
    b.conv = context.createConvolver(); b.conv.normalize = false; b.conv.buffer = impulse(context, type);
    b.tail = context.createGain(); b.in.connect(b.conv); b.conv.connect(b.tail); b.tail.connect(dest);
  };
  b.ring(); all.set(type, b); return b;
}
// and the first reflections around a placed sound, too short to be a room, are one line for all of them
function roomBus(dest) {
  if (dest.room) return dest.room;
  const context = dest.context, r = context.createGain(), conv = context.createConvolver();
  conv.normalize = false; conv.buffer = firstReflections(context); r.connect(conv); conv.connect(dest);
  return dest.room = r;
}
function setReverbType(t, n = t.nodes) {
  // what was sent to the old place rings out there; from now on it goes to the new one
  const bus = spaceBus(n.dest, 'len' + lenStep(t.fx.reverbLength));
  if (n.space === bus) return;
  if (n.space) try { n.revTone.disconnect(n.space.in); } catch (e) {}
  n.revTone.connect(bus.in); n.space = bus;
}
/* Stopping by hand means silence: the space still ringing is cut short too.
   Only where the writer presses stop (the composition's button, or a sound's own): a sound that ends by itself
   keeps its tail, which is the whole point of it. Each place's old line is thrown away and a new, empty one takes its
   place, so nothing of what was cut comes back at the next play. Only one sound plays when its own stop is pressed
   (the composition is not playing then), so what is cut is only its own. `silent`: nothing can be heard at this
   moment (the whole mix has already faded), so the old line goes at once; otherwise it fades for an instant. */
function cutTails(silent, dest = master) {
  if (!dest.spaces) return;
  dest.spaces.forEach(b => {
    const old = { conv: b.conv, tail: b.tail };
    try { b.in.disconnect(old.conv); } catch (e) {}
    const drop = () => { try { old.tail.disconnect(); old.conv.disconnect(); } catch (e) {} };
    if (silent) drop(); else { old.tail.gain.setTargetAtTime(0, ctx.currentTime, 0.012); setTimeout(drop, 150); }
    b.ring();
  });
}
/* ---------- where a sound is ----------
   A sound is placed around the listener's head: to the left or right, ahead or behind, near or far.
   It is done the way the ear does it (the browser's binaural panner, "HRTF"): each ear gets the sound a little later,
   quieter and duller than the other, as a head in the way would make it. It needs headphones to be heard fully.
   To that are added what tells distance and front from back: a far sound is quieter, duller, and more of its
   space than of itself; one behind is duller than one ahead, as the
   ear's own shape makes it. And every placed sound has the first few reflections of a room around it, too short to
   be heard as a room: they are what puts a sound out there, not inside the head.
   In the middle of the grid a sound is not a point at all: it is "all around you", the recording as it is, in stereo.
   Anywhere else it is wholly a point, however near.
   The measures behind these numbers: .dev/hrtf-probe.js */
const FIELD = 10;        // metres from the listener to the edge of the grid
const NEAR = 3;          // nearer than this, a sound is no louder: the first third of the grid is "close"
const CLOSE = 1.5;       // and nothing comes nearer than this to the middle of the head
const ROLLOFF = 0.93;    // the edge of the grid is 10 dB quieter than close by, its corners 13
const HRTF_GAIN = 2;     // the binaural panner comes out about 5 dB quieter than the sound that went in, more for a wide recording
const LAP = 1 / 12;      // a sound that wanders goes and comes back in 12 seconds, or goes once round
const EDGE = 0.3;        // a sound heard on its own starts again where it began: it dips for this long, so the way back is unheard
const distGain = d => NEAR / (NEAR + ROLLOFF * (Math.max(d, NEAR) - NEAR));
/* "Passing by" moves the sound across each time it plays. A seamless loop never plays again, so there is nothing
   to pass: the effect is left out of it, its amount kept for when the loop is no longer seamless. */
const noPassing = t => t.mode === 'loop' && t.seamless;
const passing = t => (t.fx.trajectory || 0) > 0 && !noPassing(t);
const wandering = t => passing(t) ? 0 : (t.fx.movement || 0);
const fxCount = t => ['reverb', 'muffled', 'underwater', 'waves'].filter(k => t.fx[k] > 0).length + (passing(t) || wandering(t) ? 1 : 0);
/* where the sound is, in metres around the head: x to the right, y up, z behind (the browser's own axes).
   `s` is how much of a point it is: 0 all around you, 1 a point in a place. */
function placeOf(t) {
  let x = t.pos.x, y = t.pos.y, r = Math.hypot(x, y);
  /* There is no height: measured (.dev/place-probe.js), the browser's binaural panner gives a sound above or below
     you the same as one at the level of your ears, so a height could only be faked with tone, and was not heard as
     one. A height saved in a file is kept there, unused. */
  const wander = wandering(t);
  // a sound that wanders has to be somewhere to wander from: left on the listener, it starts three metres ahead
  if (wander && r < 0.3) { if (r < 0.01) { x = 0; y = 0.3; } else { x *= 0.3 / r; y *= 0.3 / r; } r = 0.3; }
  const over = r < 0.05, s = passing(t) || over ? 0 : 1;
  const d = Math.max(CLOSE, r * FIELD), el = 0;
  const th = over ? 0 : Math.atan2(x, y), rh = d;
  // `back`: -1 straight ahead, 0 to the side or overhead, 1 straight behind
  return { s, d, th, rh, back: over ? 0 : -Math.cos(th), x: rh * Math.sin(th), y: d * Math.sin(el), z: -rh * Math.cos(th) };
}
const binaural = context => {
  const p = context.createPanner();
  p.panningModel = 'HRTF'; p.distanceModel = 'inverse'; p.refDistance = NEAR; p.rolloffFactor = ROLLOFF;
  return p;
};
/* front from back, in tone, as the ear's own shape tells them (the "directional bands" found by Blauert): a sound
   ahead is lifted around 4 kHz, one behind loses that band and is lifted around 1.2 kHz instead. Two bands, not a
   dimming of all the highs, so a sound behind you is told by its colour and not by being quieter. `back`: -1 straight
   ahead, 1 straight behind; in dB */
const rearGain = b => b < 0 ? -3 * b : -7 * b;          // the band around 4 kHz: +3 ahead, -7 behind
const backGain = b => Math.max(0, b) * 4;               // the band around 1.2 kHz: up to +4 behind
const toneBands = context => {
  const hi = context.createBiquadFilter(), lo = context.createBiquadFilter();
  hi.type = 'peaking'; hi.frequency.value = 4000; hi.Q.value = 0.9;
  lo.type = 'peaking'; lo.frequency.value = 1200; lo.Q.value = 1.1; hi.connect(lo);
  return { hi, lo };
};
// how fast "Rise and fall" breathes and a sound wanders: 50 is how it was before (9 and 12 seconds), each end four times that
const speedK = v => Math.pow(4, ((v ?? 50) - 50) / 50);
// how far a sound wanders to either side of its place: the amount in degrees, up to 170; 100 is all the way round
const swayOf = v => Math.min(v, 99) / 100 * 170 * Math.PI / 180;
/* the first reflections of a room, for both ears: a few short taps in the first 60 ms, each from its own side (the
   far ear gets it a moment later and weaker), each a little duller than the one before */
const roomCache = new Map();
function firstReflections(context) {
  const sr = context.sampleRate;
  if (roomCache.has(sr)) return roomCache.get(sr);
  const b = new AudioBuffer({ length: Math.round(0.07 * sr), numberOfChannels: 2, sampleRate: sr });
  const taps = [[7, .5, -1], [11, .42, 1], [17, -.36, -.6], [23, .3, .7], [31, -.24, -1], [39, .2, 1], [47, -.15, -.4], [58, .12, .5]];
  taps.forEach(([ms, g, side], i) => {
    for (let c = 0; c < 2; c++) {
      const far = (side < 0) === (c === 1), d = b.getChannelData(c);
      const at = Math.round((ms / 1000 + (far ? 0.0006 * Math.abs(side) : 0)) * sr), k = g * (far ? 1 - 0.6 * Math.abs(side) : 1);
      // each tap is smeared over a few samples, more for the later ones: that is its dullness
      const w = 2 + i; for (let j = 0; j < w; j++) d[at + j] += k * (1 - j / w) / (w / 2 + 0.5);
    }
  });
  roomCache.set(sr, b); return b;
}
// the ear's data is read the first time a binaural panner is made: have it ready before the first sound needs it
binaural(ctx);
// one channel out of two, as a point in space has: left and right are mixed before the sound is placed
const toPoint = (context, level) => { const g = context.createGain(); g.channelCount = 1; g.channelCountMode = 'explicit'; g.gain.value = level; return g; };
function buildChain(t, context, dest) {
  const n = {};
  n.gain = context.createGain(); n.gain.gain.value = effectiveGain(t);
  // where a sound passing by sends its first reflections: past the head of the chain, so it carries the volume itself
  n.passRoom = context.createGain(); n.passRoom.gain.value = effectiveGain(t); n.passRoom.connect(roomBus(dest)); n.gain.passRoom = n.passRoom;
  n.lp = context.createBiquadFilter(); n.lp.type = 'lowpass'; n.lp.Q.value = 0.5;
  n.trem = context.createGain();
  n.dry = context.createGain();
  n.revSend = context.createGain();
  n.revWait = context.createDelay(0.3); n.revTone = context.createBiquadFilter(); n.revTone.type = 'lowpass'; n.revTone.Q.value = 0.5;
  n.revSend.connect(n.revWait); n.revWait.connect(n.revTone);
  n.out = context.createGain(); n.dest = dest;
  // what rings on after the sound (its space) is not placed: a space is all around, and that is what makes the
  // placed sound seem to be out there in it
  n.gain.connect(n.lp); n.lp.connect(n.trem);
  n.trem.connect(n.dry);
  // the sound itself goes two ways, mixed by where it is: as it is (all around you), and as a point in a place
  n.wide = context.createGain(); n.dry.connect(n.wide); n.wide.connect(n.out);
  n.point = toPoint(context, 0);
  n.air = context.createBiquadFilter(); n.air.type = 'lowpass'; n.air.Q.value = 0.5;
  { const tb = toneBands(context); n.rear = tb.hi; n.back = tb.lo; }
  n.panner = binaural(context);
  // after the panner, what makes a sound that circles you an "8D" one: a wider swing from ear to ear than the
  // panner gives (it leaves the far ear only 12 dB quieter), and a dip as it goes behind you. Still for any other sound
  n.orbit = context.createStereoPanner(); n.orbitGain = context.createGain();
  n.point.connect(n.air); n.air.connect(n.rear); n.back.connect(n.panner); n.panner.connect(n.orbit); n.orbit.connect(n.orbitGain); n.orbitGain.connect(n.out);
  n.room = context.createGain(); n.back.connect(n.room); n.room.connect(roomBus(dest));
  n.trem.connect(n.revSend); setReverbType(t, n);
  n.out.connect(dest);
  // a slow oscillator for "Rise and fall" (volume)
  n.tremLfo = context.createOscillator(); n.tremLfo.frequency.value = 0.11; n.tremDepth = context.createGain();
  n.tremLfo.connect(n.tremDepth); n.tremDepth.connect(n.trem.gain); n.tremLfo.start();
  n.fxIn = n.lp;
  applyFx(t, n, context, true);
  return n;
}
/* A sound that wanders turns around the listener, at the distance it was put: a little or widely to either side of
   its place, or all the way round. The place is an angle; two slow waves give its sine and cosine, which four gains
   turn into the left-right and ahead-behind of the panner. Built only for a sound that wanders. */
function wanderRig(n, context) {
  if (n.mv) return n.mv;
  const m = { src: {}, on: null }, g = () => { const x = context.createGain(); x.gain.value = 0; return x; };
  m.sin = context.createOscillator(); m.sin.frequency.value = LAP;
  m.cos = context.createOscillator(); m.cos.frequency.value = LAP;
  m.cos.setPeriodicWave(context.createPeriodicWave(new Float32Array([0, 1]), new Float32Array([0, 0])));
  // all the way round: the angle keeps growing, so its sine and cosine are the two waves themselves
  m.src.round = [m.sin, m.cos];
  // to either side: the angle swings as wide as `width` makes it (its gain is the half-width over a half turn), and
  // its sine and cosine are read off a curve
  {
    const S = context.createWaveShaper(), C = context.createWaveShaper(), N = 513, cs = new Float32Array(N), cc = new Float32Array(N);
    for (let i = 0; i < N; i++) { const v = Math.PI * (i / (N - 1) * 2 - 1); cs[i] = Math.sin(v); cc[i] = Math.cos(v); }
    S.curve = cs; C.curve = cc; m.width = context.createGain(); m.sin.connect(m.width); m.width.connect(S); m.width.connect(C);
    m.src.sway = [S, C];
  }
  m.busS = context.createGain(); m.busC = context.createGain();
  m.xS = g(); m.xC = g(); m.zS = g(); m.zC = g();
  m.busS.connect(m.xS); m.busS.connect(m.zS); m.busC.connect(m.xC); m.busC.connect(m.zC);
  m.xS.connect(n.panner.positionX); m.xC.connect(n.panner.positionX);
  m.zS.connect(n.panner.positionZ); m.zC.connect(n.panner.positionZ);
  // how far behind it is at each moment, read off a curve as the tone that tells front from back
  m.bS = g(); m.bC = g(); m.busS.connect(m.bS); m.busC.connect(m.bC);
  m.rear = context.createWaveShaper(); { const N = 257, c = new Float32Array(N); for (let i = 0; i < N; i++) c[i] = rearGain(i / (N - 1) * 2 - 1); m.rear.curve = c; }
  m.bS.connect(m.rear); m.bC.connect(m.rear); m.rear.connect(n.rear.gain);
  m.back = context.createWaveShaper(); { const N = 257, c = new Float32Array(N); for (let i = 0; i < N; i++) c[i] = backGain(i / (N - 1) * 2 - 1); m.back.curve = c; }
  m.bS.connect(m.back); m.bC.connect(m.back); m.back.connect(n.back.gain);
  /* 8D, only for a sound that circles you: the side it is on also pans it (as far as ORBIT_PAN towards that ear), and
     behind you it is a little quieter (ORBIT_DIP); `o8` turns both on (1) or off (0) */
  m.pS = g(); m.pC = g(); m.busS.connect(m.pS); m.busC.connect(m.pC); m.pS.connect(n.orbit.pan); m.pC.connect(n.orbit.pan);
  m.dip = context.createWaveShaper(); { const N = 257, c = new Float32Array(N); for (let i = 0; i < N; i++) c[i] = -ORBIT_DIP * Math.max(0, i / (N - 1) * 2 - 1); m.dip.curve = c; }
  m.o8 = g(); m.bS.connect(m.dip); m.bC.connect(m.dip); m.dip.connect(m.o8); m.o8.connect(n.orbitGain.gain);
  m.sin.start(); m.cos.start();
  // where the turning is: the grid draws the sound from it. Its speed can change, so the turn so far is kept
  m.t0 = context.currentTime; m.ph0 = 0; m.hz = LAP;
  m.phase = now => m.ph0 + 2 * Math.PI * m.hz * (now - m.t0);
  return n.mv = m;
}
const ORBIT_PAN = 0.7, ORBIT_DIP = 0.3, ORBIT_SPACE = 0.15;
const wanderKind = v => !v ? null : v >= 100 ? 'round' : 'sway';
function applyFx(t, n = t.nodes, context = ctx, now) {
  const f = k => (t.fx[k] || 0) / 100;
  const set = (param, v) => { if (now) param.value = v; else param.setTargetAtTime(v, context.currentTime, 0.08); };
  // where it is
  const p = placeOf(t), kind = wanderKind(wandering(t));
  if (p.s > 0 && !n.placed) { n.dry.connect(n.point); n.placed = true; }
  set(n.wide.gain, Math.cos(p.s * Math.PI / 2));
  set(n.point.gain, Math.sin(p.s * Math.PI / 2) * HRTF_GAIN);
  set(n.air.frequency, 20000 * Math.pow(4500 / 20000, Math.max(0, Math.min(1, (p.d - NEAR) / (FIELD * 1.41 - NEAR)))));
  set(n.panner.positionY, p.y);
  if (kind || n.mv) {
    const m = wanderRig(n, context);
    if (m.on !== kind) {
      if (m.on) { try { m.src[m.on][0].disconnect(m.busS); m.src[m.on][1].disconnect(m.busC); } catch (e) {} }
      if (kind) { m.src[kind][0].connect(m.busS); m.src[kind][1].connect(m.busC); }
      m.on = kind;
    }
    if (kind === 'sway') set(m.width.gain, swayOf(wandering(t)) / Math.PI);
    const hz = LAP * speedK(t.fx.moveSpeed);
    if (hz !== m.hz) { const at = context.currentTime; m.ph0 = m.phase(at); m.t0 = at; m.hz = hz; m.sin.frequency.setValueAtTime(hz, at); m.cos.frequency.setValueAtTime(hz, at); }
    const a = kind ? p.rh : 0;
    set(m.xS.gain, a * Math.cos(p.th)); set(m.xC.gain, a * Math.sin(p.th));
    set(m.zS.gain, a * Math.sin(p.th)); set(m.zC.gain, -a * Math.cos(p.th));
    set(m.bS.gain, kind ? Math.sin(p.th) : 0); set(m.bC.gain, kind ? -Math.cos(p.th) : 0);
    const o8 = kind === 'round' ? 1 : 0;
    set(m.pS.gain, o8 * ORBIT_PAN * Math.cos(p.th)); set(m.pC.gain, o8 * ORBIT_PAN * Math.sin(p.th)); set(m.o8.gain, o8);
  }
  set(n.panner.positionX, kind ? 0 : p.x); set(n.panner.positionZ, kind ? 0 : p.z);
  set(n.rear.gain, kind ? 0 : rearGain(p.back)); set(n.back.gain, kind ? 0 : backGain(p.back));
  set(n.room.gain, 0.2 * Math.sqrt(distGain(p.d)));
  // the further a sound is, the more of what reaches you is its space
  const wet = passing(t) ? 0.8 : 1 - p.s + p.s * Math.sqrt(distGain(p.d));
  // Behind something, a sound loses its brightness: the thicker the thing, the more. ("Thin", which took its weight away
  // to make it seem far or high, is gone: the grid does that now. A file that carries an amount of it keeps it, unused.)
  // Underwater is more than a thicker wall: what is left of the sound rings on one low note, and that note sways
  // slowly, as water moving over the ears makes it.
  const under = f('underwater') > 0, u = f('underwater');
  set(n.lp.frequency, Math.min(20000 * Math.pow(250 / 20000, f('muffled')), under ? 1500 * Math.pow(350 / 1500, u) : 20000));
  set(n.lp.Q, under ? 3 + 8 * u : 0.5);
  if (under || n.sway) {
    if (!n.sway) {
      n.sway = [[0.31, 0], [0.83, 0]].map(([hz]) => { const o = context.createOscillator(), g = context.createGain(); o.frequency.value = hz; g.gain.value = 0; o.connect(g); g.connect(n.lp.detune); o.start(); return { o, g }; });
    }
    const sw = under ? f('underwaterSway') * 2 : 0;   // 50 is how it swayed before: in cents, about a fifth of an octave each way
    set(n.sway[0].g.gain, 260 * sw); set(n.sway[1].g.gain, 120 * sw);
  }
  // a sound that circles you has a little space of its own (part of the 8D sound), more if the space is turned up
  set(n.revSend.gain, Math.max(f('reverb'), wanderKind(wandering(t)) === 'round' ? ORBIT_SPACE : 0) * 1.6 * wet);
  setReverbType(t, n);
  // how much of the sound itself stays beside its space (100: as much as the amount of space leaves), how long the
  // place waits before it answers (up to a quarter of a second), and how bright it answers (from 800 Hz up)
  set(n.dry.gain, (1 - f('reverb') * 0.65) * (t.fx.reverbDirect ?? 100) / 100);
  set(n.revWait.delayTime, 0.25 * f('reverbWait'));
  set(n.revTone.frequency, 800 * Math.pow(25, (t.fx.reverbBright ?? 100) / 100));
  set(n.trem.gain, 1 - f('waves') * 0.45);
  set(n.tremDepth.gain, f('waves') * 0.45);
  set(n.tremLfo.frequency, 0.11 * speedK(t.fx.wavesSpeed));
}
function disposeChain(n) {
  try { n.tremLfo.stop(); if (n.mv) { n.mv.sin.stop(); n.mv.cos.stop(); } if (n.sway) n.sway.forEach(x => x.o.stop()); } catch (e) {}
  [n.out, n.revSend, n.revTone, n.room, n.passRoom].forEach(x => { try { x.disconnect(); } catch (e) {} });
}
function refreshGains() {
  if (!cur) return;
  cur.tracks.forEach(t => {
    t.nodes.gain.gain.setTargetAtTime(effectiveGain(t), ctx.currentTime, 0.05);
    t.nodes.passRoom.gain.setTargetAtTime(effectiveGain(t), ctx.currentTime, 0.05);
    if (t.el) t.el.classList.toggle('off', effectiveGain(t) === 0);
  });
  updateWhyOff(); updateLive();
}
function updateLive() {
  if (!cur) return;
  cur.tracks.forEach(t => {
    if (!t.el) return;
    t.el.classList.toggle('live', playing && t.mode === 'loop' && !!t.buffer && effectiveGain(t) > 0);
    if (!playing) t.el.classList.remove('hit');
    // gold means "this is sounding now": "only this" wears it only while the mix is actually playing
    const s = t.el.querySelector('.only');
    if (s) s.classList.toggle('sounding', t.solo && playing);
  });
  updateSoloNote(); updateMeta();
}
function fadeLen(t, d) {
  // Continuous: the chosen fade, or else a 10 ms join so the jump from the last sample to the first one does not click
  if (t.mode === 'loop') return Math.min(t.crossfade ? Math.max(0.01, t.fade) : 0.01, d / 3);
  // At intervals / Random: soft start and end (at least 20 ms, to avoid clicks)
  return Math.min(Math.max(0.02, t.hitFade || 0), d / 2.05);
}
/* Seamless loop: trims the silence, picks the cut point that sounds most like the start
   and blends the tail into the start, so the end of the sound flows exactly into its beginning. */
const SEAM_JOIN = 3;   // seconds over which the end is blended into the start (less for a short sound): the same for every loop
function makeSeamless(buf, fadeSec) {
  const sr = buf.sampleRate, C = buf.numberOfChannels, len = buf.length;
  const ch = []; for (let c = 0; c < C; c++) ch.push(buf.getChannelData(c));
  const thr = 0.003;
  const loud = i => { for (let c = 0; c < C; c++) if (Math.abs(ch[c][i]) > thr) return true; return false; };
  let a = 0, b = len - 1;
  while (a < len && !loud(a)) a++;
  while (b > a && !loud(b)) b--;
  /* A recording often fades in and out on its own. Left in, a short join falls inside those fades and the loop
     sinks and comes back. So each end is trimmed further, for as long as the sound keeps rising towards its usual
     level (within 3 dB of the middle one): a fade, not a quiet moment between two events, which is left alone.
     Never more than a fifth of the sound or 5 seconds at either end, and only if enough is left. */
  const win = Math.round(0.2 * sr), nW = Math.floor((b - a + 1) / win);
  if (nW >= 10) {
    const lv = new Float32Array(nW);
    for (let w = 0; w < nW; w++) { let e = 0; for (let c = 0; c < C; c++) { const d = ch[c]; for (let i = a + w * win, n = i + win; i < n; i++) e += d[i] * d[i]; } lv[w] = e; }
    const usual = Float32Array.from(lv).sort()[nW >> 1] / 2, most = Math.min(Math.floor(nW / 5), 25);
    let i = 0, j = nW - 1;
    while (i < most && lv[i] < usual && lv[i + 1] > lv[i]) i++;
    while (nW - 1 - j < most && lv[j] < usual && lv[j - 1] > lv[j]) j--;
    const a2 = a + i * win, b2 = j < nW - 1 ? a + (j + 1) * win - 1 : b;
    if (b2 - a2 + 1 >= sr * 1.5) { a = a2; b = b2; }
  }
  const L = b - a + 1;
  if (L < sr * 1.5) return null;
  const X = Math.max(Math.round(0.05 * sr), Math.round(Math.min(fadeSec, L / sr / 4) * sr));
  const mono = new Float32Array(L);
  for (let i = 0; i < L; i++) { let v = 0; for (let c = 0; c < C; c++) v += ch[c][a + i]; mono[i] = v / C; }
  const W = Math.min(4096, X);
  let headE = 0; for (let k = 0; k < W; k++) headE += mono[k] * mono[k];
  const S = Math.min(Math.round(3 * sr), Math.round(L * 0.2), L - 2 * X - 1);
  let E = L, best = -Infinity;
  for (let e = L - Math.max(0, S); S > 0 && e <= L; e += 128) {
    const o = e - X; let dot = 0, en = 0;
    for (let k = 0; k < W; k++) { const v = mono[o + k]; dot += v * mono[k]; en += v * v; }
    const corr = dot / Math.sqrt(en * headE + 1e-12);
    const sameLoudness = 1 - Math.min(1, Math.abs(Math.log((en + 1e-9) / (headE + 1e-9))) / 4);
    const score = corr * 0.6 + sameLoudness * 0.4;
    if (score > best) { best = score; E = e; }
  }
  const N = E - X;
  const out = new AudioBuffer({ length: N, numberOfChannels: C, sampleRate: sr });
  for (let c = 0; c < C; c++) {
    const src = ch[c], dst = out.getChannelData(c), base = E - 2 * X;
    dst.set(src.subarray(a + X, a + E - X), 0);
    for (let k = 0; k < X; k++) {
      const x = (k / X) * Math.PI / 2;
      dst[base + k] = src[a + E - X + k] * Math.cos(x) + src[a + k] * Math.sin(x);
    }
  }
  return out;
}
const isSeamless = t => t.mode === 'loop' && t.seamless && t.loopBuf;
function applySeamless(t) {
  if (!t.buffer) return;
  t.loopBuf = t.seamless ? makeSeamless(t.buffer, SEAM_JOIN) : null;
  if (t.seamless && !t.loopBuf) { t.seamless = false; toast('This sound is too short to loop seamlessly. It needs at least 1.5 seconds without silence.', { kind: 'warn', ms: 5000 }); }
  if (playing && t.st) resetTrack(t, ctx.currentTime + 0.05);
  retest(t);
}
// a sound being listened to on its own starts again, so what is heard is the sound as it has just been set
function retest(t) { if (t.pv) { stopTrackTest(t); trackTest(t); } }
// remembers when each repeat starts, to draw the progress bar
function noteHit(t, start, dur, loop) { (t.hits = t.hits || []).push({ start, dur, loop }); if (t.hits.length > 4) t.hits.shift(); }
/* Passing by: on every repeat the sound crosses from one side of the listener to the other, on an arc around them at
   the distance it was given: from all the way left to all the way right (ahead of the listener or behind, as it was
   put). It starts on one side as the sound starts and reaches the other as the sound ends. */
const TRAJ = { lr: 'Left to right', rl: 'Right to left', pp: 'Back and forth' };   // "from below to above" and back are gone with height: a file that has them passes left to right
// one crossing: which way, and how much of the way (by chance, not always the whole of it)
function crossing(t) {
  // how much of the way: from half of it to all of it
  let dir = t.trajDir, k = 0.5 + 0.5 * (t.fx.passWay ?? 100) / 100;
  if (t.trajRand) { dir = Math.random() < 0.5 ? 'lr' : 'rl'; k *= 0.6 + Math.random() * 0.4; }
  else if (dir === 'pp') { t.ppFlip = !t.ppFlip; dir = t.ppFlip ? 'lr' : 'rl'; }
  return { dir, k };
}
// where a crossing is, from its start (u = 0) to its end (u = 1), and how far behind and how high for its tone
function crossAt(g, c, u) {
  const v = (u * 2 - 1) * c.k;
  const a = (c.dir === 'lr' ? v : -v) * Math.PI / 2;
  return { x: g.d * Math.sin(a), y: 0, z: -g.side * g.d * Math.cos(a), back: -g.side * Math.cos(a) };
}
/* connects the source to its destination, going (if needed) through a place that moves while the sound plays.
   A sound crosses once in the time it lasts, however long: it starts on one side and arrives as it ends. A sound
   listened to on its own repeats without end: a crossing is laid out for each of its repeats, for half an hour, and
   where one ends on one side and the next begins on the other the sound dips for a moment, so the way back is not
   heard as a movement. What was laid out is kept on the node (`pass`), for the grid to draw where the sound is. */
function trajConnect(t, context, node, dest, when, d, loopLen, roomDest) {
  if (!passing(t)) { node.connect(dest); return null; }
  const r = Math.hypot(t.pos.x, t.pos.y);
  const g = { d: Math.max(CLOSE, r * FIELD), th: r < 0.05 ? 0 : Math.atan2(t.pos.x, t.pos.y), side: t.pos.y < 0 ? -1 : 1 };
  const fade = context.createGain(), m = toPoint(context, HRTF_GAIN), tb = toneBands(context), rear = tb.hi, p = binaural(context);
  const room = context.createGain();
  room.gain.value = 0.2 * Math.sqrt(distGain(g.d));
  const each = loopLen || d, times = loopLen ? Math.min(600, Math.ceil(1800 / each)) : 1;
  const N = 65, edge = Math.min(EDGE, each / 8), line = (pts, f) => Float32Array.from(pts, f), list = [];
  let last = null;
  for (let i = 0; i < times; i++) {
    const a = Math.max(when + i * each, 0), c = crossing(t), len = each - 0.002;
    list.push(c);
    const pts = Array.from({ length: N }, (_, j) => crossAt(g, c, j / (N - 1)));
    p.positionX.setValueCurveAtTime(line(pts, q => q.x), a, len);
    p.positionY.setValueCurveAtTime(line(pts, q => q.y), a, len);
    p.positionZ.setValueCurveAtTime(line(pts, q => q.z), a, len);
    rear.gain.setValueCurveAtTime(line(pts, q => rearGain(q.back)), a, len);
    tb.lo.gain.setValueCurveAtTime(line(pts, q => backGain(q.back)), a, len);
    if (last && Math.hypot(last.x - pts[0].x, last.y - pts[0].y, last.z - pts[0].z) > 0.5) {
      fade.gain.setValueAtTime(1, a - edge); fade.gain.linearRampToValueAtTime(0, a - 0.005);
      fade.gain.setValueAtTime(0, a); fade.gain.linearRampToValueAtTime(1, a + edge / 4);
    }
    last = pts[N - 1];
  }
  node.connect(fade); fade.connect(m); m.connect(rear); tb.lo.connect(p); p.connect(dest);
  tb.lo.connect(room); room.connect(roomDest);
  p.pass = { when, each, list };
  // once the play is over, all of this is unplugged: left connected it would go on working, silent, for good,
  // and a sound passing by every few seconds would pile up a new set at each play until the browser drops sounds
  p.drop = () => [node, fade, m, rear, tb.lo, p, room].forEach(x => { try { x.disconnect(); } catch (e) {} });
  return p;
}
function playOne(t, context, dest, when, sources) {
  if (isSeamless(t)) {
    const src = context.createBufferSource(); src.buffer = t.loopBuf; src.loop = true;
    src.connect(dest);
    src.start(when);
    if (sources) { sources.add(src); src.onended = () => sources.delete(src); noteHit(t, when, Infinity, t.loopBuf.duration); }
    return;
  }
  let rate = 1, level = 1;
  if (t.mode !== 'loop' && t.varyPitch) rate = 1 + (Math.random() * 2 - 1) * 0.07;
  if (t.mode !== 'loop' && t.varyVol) level = 0.65 + Math.random() * 0.35;
  const d = t.buffer.duration / rate, F = fadeLen(t, d);
  const src = context.createBufferSource(); src.buffer = t.buffer; src.playbackRate.value = rate;
  const env = context.createGain();
  if (F > 0) {
    env.gain.setValueAtTime(0, when);
    env.gain.setValueCurveAtTime(scaled(CIN, level), when, F);
    env.gain.setValueCurveAtTime(scaled(COUT, level), when + d - F, F);
  } else env.gain.value = level;
  src.connect(env); const tp = trajConnect(t, context, env, dest, when, d, 0, dest.passRoom);
  src.start(when);
  // when it ends, what was built for this play is unplugged; the first reflections (70 ms) are let ring out first
  src.onended = () => {
    if (sources) sources.delete(src);
    try { env.disconnect(); } catch (e) {}
    if (tp) { if (context === ctx) setTimeout(tp.drop, 200); else tp.drop(); }
  };
  if (sources) { sources.add(src); noteHit(t, when, d, 0); if (tp) t.hits[t.hits.length - 1].pass = tp.pass; }
  return d;
}
const avgGap = t => t.per / Math.max(1, t.count);
/* Random: the sound never overlaps itself. The chosen frequency is the silence between one play and the next,
   counted from the moment the sound ends: on average period / times, whatever the length of the sound.
   The pause is never shorter than 0.4 of that (so the sound does not come straight back) nor longer than 3 times it,
   and it is drawn from two throws instead of one, which makes very short pauses rare. */
function randomPause(t) {
  const a = avgGap(t), g = -(Math.log(1 - Math.random()) + Math.log(1 - Math.random())) / 2;
  return Math.max(1, a * Math.min(3, 0.4 + 0.6 * g));
}
function firstTime(t, now) {
  if (t.mode === 'loop') return now;
  if (t.mode === 'random') return now + Math.random() * avgGap(t);
  return now;
}
function nextAfter(t, when, d) {
  if (isSeamless(t)) return Infinity;
  if (t.mode === 'loop') { const D = t.buffer.duration; return when + Math.max(0.05, D - fadeLen(t, D)); }
  if (t.mode === 'random') return when + d + randomPause(t);
  return when + Math.max(0.1, t.every);
}
function pump(t, st, context, dest, until, live) {
  // if the computer was asleep, don't catch up on the missed repeats (they would all fire at once): carry on from now
  if (live && st.next < context.currentTime) st.next = context.currentTime + 0.05;
  while (st.next < until) {
    const when = st.next;
    const d = playOne(t, context, dest, when, st.sources) || t.buffer.duration;
    if (live && t.mode !== 'loop') flash(t, when);
    st.lastEnd = when + d;
    st.next = nextAfter(t, when, d);
  }
}
function flash(t, when) {
  setTimeout(() => {
    if (!t.el) return;
    t.el.classList.add('hit'); updateMeta();
    // the stroke stays while the sound is heard, then lifts
    setTimeout(() => { if (t.el) { t.el.classList.remove('hit'); updateMeta(); } }, Math.max(900, Math.min(12000, t.buffer ? t.buffer.duration * 1000 : 400)));
  }, Math.max(0, (when - ctx.currentTime) * 1000));
}
function stopSources(t) { if (t.st) t.st.sources.forEach(s => { try { s.stop(); } catch (e) {} }); }
function resetTrack(t, now) { stopSources(t); t.hits = []; t.st = t.buffer ? { next: firstTime(t, now), sources: new Set() } : null; }
function tick() {
  if (!cur) return;
  const until = ctx.currentTime + LOOKAHEAD;
  cur.tracks.forEach(t => {
    if (!t.st || !t.buffer) return;
    // a hiccup on one sound must not stop the others
    try { pump(t, t.st, ctx, t.nodes.gain, until, true); } catch (e) { t.st.next = ctx.currentTime + 1; }
  });
  $('clock').textContent = fmt(ctx.currentTime - startedAt);
}
async function start() {
  if (!cur || !cur.tracks.some(t => t.buffer)) { toast('Add a sound first', { kind: 'info' }); return; }
  cur.tracks.forEach(stopTrackTest);   // stop the previews, or they would play over the mix
  stopPreview();
  setLib(false);
  stopToken++;
  await ctx.resume();
  master.gain.cancelScheduledValues(ctx.currentTime);
  master.gain.setValueAtTime(cur.volume, ctx.currentTime);
  const now = ctx.currentTime + 0.1;
  startedAt = now;
  cur.tracks.forEach(t => resetTrack(t, now));
  playing = true;
  clearInterval(timer); timer = setInterval(tick, 250); tick();
  setPlayUI();
}
function stop() {
  playing = false; clearInterval(timer);
  const token = ++stopToken, c = cur;
  master.gain.setTargetAtTime(0, ctx.currentTime, 0.08);
  setTimeout(() => {
    if (token !== stopToken) return;
    if (c) c.tracks.forEach(t => { stopSources(t); t.st = null; });
    cutTails(true);
    master.gain.cancelScheduledValues(ctx.currentTime);
    master.gain.setValueAtTime(c ? c.volume : 0.8, ctx.currentTime);
  }, 450);
  setPlayUI();
}
function hardStop() {
  playing = false; clearInterval(timer); stopToken++;
  if (cur) cur.tracks.forEach(t => { stopSources(t); t.st = null; });
  setPlayUI();
}
/* where each sound is in its own time, said under its name */
let progRAF = null;
const baseDur = t => t.missing ? 'missing' : t.buffer ? fmt(t.buffer.duration) : '…';
function updateProg(t, now) {
  if (!t.el) return;
  const lab = t.el.querySelector('.dur');
  let txt = baseDur(t);
  const h = t.pv || (playing ? (t.hits || []).filter(x => x.start <= now).pop() : null);
  if (h) {
    const e = now - h.start;
    if (e < 0) { /* about to start */ }
    else if (h.loop) { const pos = e % h.loop; txt = `${fmt(pos)} / ${fmt(h.loop)}`; }
    else if (e < h.dur) { txt = `${fmt(e)} / ${fmt(h.dur)}`; }
  }
  if (lab.textContent !== txt) lab.textContent = txt;
  // a sound that comes back now and then says when it is next due
  // and where it is, on the grid in its settings, for a sound that moves
  paintLive(t, now, h && now >= h.start && (h.loop || now - h.start < h.dur) ? h : null);
  const nx = t.el.querySelector('.next');
  if (!nx) return;
  let when = '';
  if (playing && !t.pv && t.mode !== 'loop' && t.st && effectiveGain(t) > 0 && !(h && now - h.start < h.dur)) {
    const s = t.st.next - now;
    if (s > 1.5 && s < 36000) when = s < 60 ? `next in about ${Math.max(5, Math.round(s / 5) * 5)} seconds` : `next in about ${plural(Math.round(s / 60), 'minute', 'minutes')}`;
  }
  if (nx.textContent !== when) nx.textContent = when;
}
function progLoop() {
  if (cur) { const now = ctx.currentTime; cur.tracks.forEach(t => updateProg(t, now)); }
  progRAF = (playing || (cur && cur.tracks.some(x => x.pv))) ? requestAnimationFrame(progLoop) : null;
}
function setPlayUI() {
  if (playing && !progRAF) progRAF = requestAnimationFrame(progLoop);
  if (!playing && cur) cur.tracks.forEach(t => updateProg(t, ctx.currentTime));
  // the icons are SVGs: the attribute has to change, not the property
  $('icoPlay').toggleAttribute('hidden', playing); $('icoStop').toggleAttribute('hidden', !playing);
  $('playBtn').classList.toggle('playing', playing);
  $('immPlay').classList.toggle('playing', playing);
  $('vEditor').classList.toggle('playing', playing);
  $('imm').classList.toggle('playing', playing);
  setPlayState();
  $('playBtn').setAttribute('aria-label', playing ? 'Stop' : 'Play');
  $('immIcoPlay').toggleAttribute('hidden', playing); $('immIcoStop').toggleAttribute('hidden', !playing);
  $('immPlay').setAttribute('aria-label', playing ? 'Stop' : 'Play');
  if (!playing) $('clock').textContent = '0:00';
  updateLive();
}

/* ---------- previews ---------- */
let pv = null, pvTok = 0;   // preview in progress: { key, btn, stop }
function setPvBtn(b, on) { const g = b.querySelector('.pglyph') || b; g.innerHTML = on ? ICO.stop : ICO.play; b.classList.toggle('on', on); b.title = on ? 'Stop' : 'Listen'; b.setAttribute('aria-pressed', on); }
function stopPreview() {
  pvTok++;
  if (!pv) return;
  const p = pv; pv = null;
  try { p.stop(); } catch (e) {}
  if (p.btn) setPvBtn(p.btn, false);
}
// Library previews use a lightweight player: it starts at once, even with long files,
// and doesn't keep the decoded audio in memory.
async function togglePreview(path, btn) {
  const key = 'lib:' + path;
  if (pv && pv.key === key) { stopPreview(); return; }
  stopPreview();
  const tok = pvTok;
  let url;
  try { url = URL.createObjectURL(await readFile(path)); } catch (e) { toast('Couldn\'t read this file'); return; }
  if (tok !== pvTok) { URL.revokeObjectURL(url); return; }   // something else was chosen meanwhile
  const a = new Audio(url); a.volume = 0.8;
  pv = { key, btn, stop: () => { a.pause(); a.removeAttribute('src'); URL.revokeObjectURL(url); } }; setPvBtn(btn, true);
  a.onended = () => { if (pv && pv.key === key) stopPreview(); };
  a.play().catch(() => { if (pv && pv.key === key) { stopPreview(); toast('Couldn\'t play this file'); } });
}
function toggleFsPreview(s, btn) {
  const key = 'fs:' + s.id;
  if (pv && pv.key === key) { stopPreview(); return; }
  stopPreview();
  const a = new Audio(s.previews['preview-hq-mp3']); a.volume = 0.8;
  a.play().catch(() => { toast('Couldn\'t play this sound from Freesound. Check your internet connection.', { kind: 'warn' }); stopPreview(); });
  pv = { key, btn, stop: () => { a.pause(); a.removeAttribute('src'); } }; setPvBtn(btn, true);
  a.onended = () => { if (pv && pv.key === key) stopPreview(); };
}
/* Preview of a single sound: the ▶ button lights up, press it again to stop.
   It goes through the sound's own volume, position and filters, so you can adjust them while listening
   (even when the sound is muted or another one is soloed). */
function setTestBtn(t, el = t.el) {
  const b = el && el.querySelector('.test');
  if (!b) return;
  b.classList.toggle('on', !!t.pv);
  b.querySelector('.pglyph').innerHTML = t.pv ? ICO.stop : ICO.play;
  b.title = t.pv ? 'Stop' : t.buffer ? 'Listen to this sound on its own, over and over, while you adjust it' : t.missing ? 'The file is missing' : 'Getting it ready…';
  // said out loud as well as shown, for anyone listening to the page rather than looking at it
  b.setAttribute('aria-pressed', !!t.pv);
  b.setAttribute('aria-label', t.pv ? 'Stop listening to this sound on its own' : 'Listen to this sound on its own');
}
function stopTrackTest(t) {
  if (!t.pv) return;
  const p = t.pv; t.pv = null;
  try { p.src.stop(); } catch (e) {}
  setTimeout(() => { try { p.g.disconnect(); p.gr.disconnect(); } catch (e) {} if (p.tp) p.tp.drop(); }, 100);
  // its space stops with it, unless the composition is playing and the same lines carry its sound there
  if (!playing) cutTails();
  setTestBtn(t);
  updateProg(t, ctx.currentTime);
}
function trackTest(t) {
  if (t.pv) { stopTrackTest(t); return; }
  if (!t.buffer || !cur) return;
  cur.tracks.forEach(x => { if (x !== t) stopTrackTest(x); });
  ctx.resume();
  const g = ctx.createGain(); g.gain.value = t.volume;
  g.connect(t.nodes.fxIn);
  const seam = isSeamless(t), buf = seam ? t.loopBuf : t.buffer;
  const src = ctx.createBufferSource(), when = ctx.currentTime + 0.02;
  src.buffer = buf;
  // The preview repeats until you stop it. While you are adjusting volume, position or an effect,
  // the sound has to still be there — otherwise every change means pressing play again.
  src.loop = true;
  // its first reflections, at the volume of the preview (which plays past the head of the chain, so even when muted)
  const gr = ctx.createGain(); gr.gain.value = t.volume; gr.connect(roomBus(t.nodes.dest));
  const tp = seam ? (src.connect(g), null) : trajConnect(t, ctx, src, g, when, buf.duration, buf.duration, gr);
  src.start(when);
  t.pv = { src, g, gr, tp, start: when, dur: Infinity, loop: buf.duration, pass: tp && tp.pass };
  src.onended = () => { if (tp && tp.osc) try { tp.osc.stop(); } catch (e) {} if (t.pv && t.pv.src === src) stopTrackTest(t); };
  setTestBtn(t);
  if (!progRAF) progRAF = requestAnimationFrame(progLoop);
}

/* ---------- WAV export ---------- */
function encodeWav(ab) {
  const ch = ab.numberOfChannels, len = ab.length, sr = ab.sampleRate, bytes = len * ch * 2;
  const v = new DataView(new ArrayBuffer(44 + bytes));
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + bytes, true); str(8, 'WAVE'); str(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, ch, true); v.setUint32(24, sr, true);
  v.setUint32(28, sr * ch * 2, true); v.setUint16(32, ch * 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, bytes, true);
  const data = []; for (let c = 0; c < ch; c++) data.push(ab.getChannelData(c));
  let o = 44;
  for (let i = 0; i < len; i++) for (let c = 0; c < ch; c++) {
    const s = Math.max(-1, Math.min(1, data[c][i]));
    v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true); o += 2;
  }
  return new Blob([v], { type: 'audio/wav' });
}
/* Renders sounds into an offline context the way they are played: each repeat is laid out a few seconds before it is
   heard, not all of them at the start, so what one play builds is gone again before the next ones pile up. */
function renderOffline(off, tracks, dest, secs) {
  const STEP = 2;
  const all = tracks.filter(t => t.buffer).map(t => ({ t, ch: buildChain(t, off, dest), st: { next: firstTime(t, 0), sources: null } }));
  const feed = until => all.forEach(x => pump(x.t, x.st, off, x.ch.gain, Math.min(until, secs), false));
  feed(STEP * 2);
  for (let k = 1; k * STEP < secs; k++) off.suspend(k * STEP).then(() => { feed((k + 2) * STEP); off.resume(); });
  renderOffline.started = performance.now();
  return off.startRendering();
}
/* ---------- how hard the browser works ----------
   The browser does not say how busy its audio is, so it is measured: a moment after each change the composition is
   played silently, off the speakers, for a second and a half, and the time that took is set against the time it
   lasts. 100% is all the time there is: past it, sounds break up or drop out. A little under it already leaves no
   room for anything else the computer does. */
const LOAD_SECS = 1.5, LOAD_HEAVY = 0.6, LOAD_OVER = 0.85;
let loadTimer = 0, loadRun = 0, loadNow = null;
const loadLevel = v => v == null ? '' : v >= LOAD_OVER ? 'over' : v >= LOAD_HEAVY ? 'heavy' : 'calm';
const LOAD_WORD = { calm: 'calm', heavy: 'heavy', over: 'too much' };
function queueLoad(delay = 1500) { clearTimeout(loadTimer); loadTimer = setTimeout(measureLoad, delay); }
async function measureLoad() {
  const c = cur, run = ++loadRun;
  if (!c || !c.tracks.some(t => t.buffer)) { showLoad(null); return; }
  try {
    const sr = ctx.sampleRate, off = new OfflineAudioContext(2, Math.ceil(LOAD_SECS * sr), sr), m = off.createGain(); limitTo(off, m);
    const done = renderOffline(off, c.tracks, m, LOAD_SECS), t0 = renderOffline.started;
    await done;
    if (run === loadRun && cur === c) showLoad((performance.now() - t0) / (LOAD_SECS * 1000));
  } catch (e) { if (run === loadRun) showLoad(null); }
}
function showLoad(v) {
  loadNow = v; const el = $('loadBtn'); if (!el) return;
  const lv = loadLevel(v), pct = v == null ? null : Math.min(999, Math.round(v * 100)), lit = v == null ? 0 : Math.min(10, Math.ceil(v * 10));
  el.dataset.level = lv;
  el.querySelectorAll('.load-ticks i').forEach((x, i) => x.classList.toggle('on', i < lit));
  $('loadVal').textContent = pct == null ? '–' : pct + '%';
  el.setAttribute('aria-label', pct == null ? 'Audio load: not measured yet' : `Audio load: ${pct}%, ${LOAD_WORD[lv]}`);
}
async function exportMix() {
  if (!cur || !cur.tracks.some(t => t.buffer)) { toast('Add a sound first', { kind: 'info' }); return; }
  const c = cur, title = $('title').value.trim() || 'Untitled';
  const btn = $('exBtn'), st = $('exStatus'), busy = $('exBusy');
  btn.disabled = true; st.textContent = ''; busy.hidden = false;
  await new Promise(r => setTimeout(r, 30));
  try {
    const secs = +$('exDur').value * 60, sr = ctx.sampleRate, vol = c.volume;
    const off = new OfflineAudioContext(2, Math.ceil(secs * sr), sr);
    const m = off.createGain(); limitTo(off, m);
    if ($('exFade').checked) {
      const f = Math.min(4, secs / 4);
      m.gain.setValueAtTime(0, 0); m.gain.linearRampToValueAtTime(vol, f);
      m.gain.setValueAtTime(vol, secs - f); m.gain.linearRampToValueAtTime(0, secs);
    } else m.gain.value = vol;
    const rendered = await renderOffline(off, c.tracks, m, secs);
    const p = await freeName(DIR.exports, slug(title), '.wav');
    await writeFile(p, encodeWav(rendered));
    const where = `Saved in your folder: exports › ${p.split('/').pop()}`;
    // it may have finished after you left the composition: say so wherever you are now
    if (cur === c) st.textContent = where; else toast(`“${title}” exported to your exports folder`);
  } catch (e) {
    if (cur === c) st.textContent = 'Couldn\'t create the file. Try a shorter length.';
    else toast(`Couldn't export “${title}”. Open it and try a shorter length.`, { kind: 'warn' });
  }
  busy.hidden = true;
  btn.disabled = false;
}
