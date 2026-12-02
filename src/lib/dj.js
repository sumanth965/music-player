// DJ transition engine. Everything here is pure and measured: no tempo is
// better than an invented tempo, and no cue is guessed from nothing.

// Beyond ±8% per song time-stretching becomes audible even with pitch preservation.
export const MAX_TEMPO_SHIFT = .08;
export const TARGET_OVERLAP = 5;

// Conservative onset-envelope estimate with sub-frame lag refinement and beat phase.
export function estimateTempo(samples, sampleRate) {
  const hop = Math.max(1, Math.round(sampleRate / 100));
  const frameRate = sampleRate / hop;
  const raw = [];
  let previous = 0;
  for (let i = 0; i + hop < samples.length; i += hop) {
    let energy = 0;
    for (let j = i; j < i + hop; j++) energy += samples[j] ** 2;
    energy = Math.sqrt(energy / hop);
    raw.push(Math.max(0, energy - previous)); previous = energy;
  }
  if (raw.length < 800) return null;
  // A light symmetric blur keeps onsets that straddle two frames correlated
  // without moving their centre, so the phase estimate stays unbiased.
  // Log-compressed onset strength (as in standard beat trackers): hats and ghost
  // notes still count next to a dominant kick, so the beat is not just the bar.
  let peak = 0;
  for (const value of raw) if (value > peak) peak = value;
  const compressed = peak > 0 ? raw.map(value => Math.log1p(40 * value / peak)) : raw;
  const envelope = compressed.map((value, i) => .25 * (compressed[i - 1] || 0) + .5 * value + .25 * (compressed[i + 1] || 0));
  const minLag = Math.floor(frameRate * 60 / 182), maxLag = Math.ceil(frameRate * 60 / 60);
  const correlation = new Map();
  const ac = offset => {
    if (correlation.has(offset)) return correlation.get(offset);
    let dot = 0, left = 0, right = 0;
    for (let i = offset; i < envelope.length; i++) {
      dot += envelope[i] * envelope[i - offset]; left += envelope[i] ** 2; right += envelope[i - offset] ** 2;
    }
    const value = dot / (Math.sqrt(left * right) || 1);
    correlation.set(offset, value);
    return value;
  };
  // A beat is also confirmed by its bar repeat (four beats on): sparse patterns
  // (one kick a bar, snare on 2 and 4) pulse only weakly at the beat itself.
  const comb = offset => (ac(offset) + ac(4 * offset)) / 2;
  const scores = new Map();
  let best = 0, lag = 0;
  for (let offset = minLag - 1; offset <= maxLag + 1; offset++) {
    const score = Math.max(ac(offset), comb(offset));
    scores.set(offset, score);
    if (offset >= minLag && offset <= maxLag && score > best + .01) { best = score; lag = offset; }
  }
  if (best < .7) return null;
  // Parabolic interpolation around the peak recovers tempos between whole frames.
  const [a, b, c] = [scores.get(lag - 1), best, scores.get(lag + 1)];
  const curvature = a - 2 * b + c;
  let period = lag + (curvature < 0 ? Math.max(-.5, Math.min(.5, .5 * (a - c) / curvature)) : 0);
  // Refine against the repeat 16 or 32 beats on: the same peak, read that many
  // periods out, pins the period that many times more finely (a 0.1 BPM error is
  // nothing over 8 seconds, but 50 ms of drift over a 16-bar blend).
  for (const beats of [32, 16]) {
    const far = Math.round(period * beats);
    if (far + 2 >= envelope.length * .6) continue;
    let top = far, value = -Infinity;
    for (let offset = far - 2; offset <= far + 2; offset++) { const score = ac(offset); if (score > value) { value = score; top = offset; } }
    const [left, mid, right] = [ac(top - 1), value, ac(top + 1)];
    const bend = left - 2 * mid + right;
    const refined = (top + (bend < 0 ? Math.max(-.5, Math.min(.5, .5 * (left - right) / bend)) : 0)) / beats;
    if (Math.abs(refined / period - 1) < .01) { period = refined; break; }
  }
  // The beat position follows the loud hits (kick, snare), so phase uses the raw strength.
  const strength = raw.map((value, i) => .25 * (raw[i - 1] || 0) + .5 * value + .25 * (raw[i + 1] || 0));
  let phaseFrame = 0, strongest = -1;
  for (let k = 0; k < Math.round(period); k++) {
    let sum = 0;
    for (let n = 0; k + n * period < strength.length; n++) sum += strength[Math.round(k + n * period)] || 0;
    if (sum > strongest) { strongest = sum; phaseFrame = k; }
  }
  return { bpm: Math.round(6000 * frameRate / period) / 100, confidence: best, phase: phaseFrame / frameRate };
}

// Nearest octave equivalent: autocorrelation can hear a half- or double-time pulse.
function octaveTarget(outBpm, inBpm) {
  return [inBpm, inBpm / 2, inBpm * 2].reduce((best, bpm) => Math.abs(bpm / outBpm - 1) < Math.abs(best / outBpm - 1) ? bpm : best);
}

// Gaps above this share the stretch: song A speeds (or slows) halfway, song B
// enters at that same tempo and eases back to its own after the blend.
const SPLIT_ABOVE = .04;

// Blends run 5–32 seconds, as a DJ mixes: whole phrases, up to 16 bars, where the
// EQ shares the spectrum between two songs at full level. Online songs cannot be
// filtered, so their blends stop at 16 seconds.
export const MIN_BLEND = 5, MAX_BLEND = 32, ONLINE_MAX_BLEND = 16;

// Players that only accept coarse speed steps (e.g. 0.05): pick the pair of
// rates on that grid, each within the stretch bound, that lines the tempos up
// best (within 1 %), preferring the smallest total stretch.
function gridRates(outBpm, targetBpm, step) {
  const rates = [];
  for (let k = -Math.floor(MAX_TEMPO_SHIFT / step + 1e-9); k * step <= MAX_TEMPO_SHIFT + 1e-9; k++) rates.push(Math.round((1 + k * step) * 1000) / 1000);
  let best = null;
  for (const rate of rates)
    for (const inRate of rates) {
      const mismatch = Math.abs(outBpm * rate / (targetBpm * inRate) - 1);
      if (mismatch > .01) continue;
      const score = mismatch * 10 + Math.abs(rate - 1) + Math.abs(inRate - 1) + (inRate !== 1 ? .001 : 0);
      if (!best || score < best.score) best = { rate, inRate, score };
    }
  return best;
}

// Which song carries a tempo change: 'outgoing' (A slows or speeds into B's tempo
// before the blend), 'incoming' (A stays as it is; B enters at A's tempo and eases
// back to its own after) or 'split' (each moves half the way). A tempo change is
// least heard where nobody sings, so the timed lyrics decide: B's instrumental
// opening takes it, else A's instrumental ending; with voices on both sides each
// moves half as far. Unknown spans are not instrumental: then A, the song being
// heard, is left alone, as a DJ matches the incoming deck.
export function chooseBend({ outroSpan, introSpan, seconds = 8, ramp = 8, recover = 8 } = {}) {
  const known = value => Number.isFinite(value);
  if (known(introSpan) && introSpan >= seconds + recover * 0.5) return 'incoming';
  if (known(outroSpan) && outroSpan >= ramp + seconds * 0.5) return 'outgoing';
  if (known(introSpan)) return 'split';
  return 'incoming';
}

export function planTransition(outro, intro, target = TARGET_OVERLAP, { step = 0, bend = 'outgoing' } = {}) {
  const known = outro?.bpm > 0 && intro?.bpm > 0;
  const confident = known && outro.confidence >= .7 && intro.confidence >= .7;
  const targetBpm = known ? octaveTarget(outro.bpm, intro.bpm) : null;
  const ratio = targetBpm ? targetBpm / outro.bpm : 1;
  let rate = 1, inRate = 1, matched = false;
  if (confident && step > 0) {
    const pair = gridRates(outro.bpm, targetBpm, step);
    if (pair) ({ rate, inRate } = pair), matched = true;
  } else if (confident) {
    // Beyond SPLIT_ABOVE neither song bends alone.
    const share = Math.abs(ratio - 1) > SPLIT_ABOVE ? 'split' : bend;
    matched = share === 'split'
      ? Math.max(Math.abs(Math.sqrt(ratio) - 1), Math.abs(1 / Math.sqrt(ratio) - 1)) <= MAX_TEMPO_SHIFT + 1e-9
      : Math.abs(ratio - 1) <= MAX_TEMPO_SHIFT + 1e-9;
    if (matched) {
      rate = share === 'split' ? Math.sqrt(ratio) : share === 'outgoing' ? ratio : 1;
      inRate = share === 'split' ? 1 / Math.sqrt(ratio) : share === 'incoming' ? 1 / ratio : 1;
    }
  }
  const blendBpm = matched ? outro.bpm * rate : outro?.confidence >= .7 && outro.bpm > 0 ? outro.bpm : null;
  // Whole phrases at the shared blend tempo: the longest of 16, 8 or 4 bars that
  // fits the room (a ragged 15-bar blend never sounds deliberate); with no room
  // for a phrase, the longest whole bars that fit, never under 5 s.
  let seconds = Math.min(MAX_BLEND, Math.max(MIN_BLEND, target));
  if (blendBpm) {
    const bar = 240 / blendBpm, room = Math.min(MAX_BLEND, Math.max(MIN_BLEND, target)) + 1e-9;
    const phrase = [16, 8, 4].map(bars => bars * bar).find(length => length <= room && length >= MIN_BLEND - 1e-9);
    if (phrase) seconds = phrase;
    else {
      const bars = Math.floor(room / bar);
      seconds = bars * bar >= MIN_BLEND - 1e-9 ? bars * bar : Math.min(MAX_BLEND, Math.ceil(MIN_BLEND / bar - 1e-9) * bar);
    }
  }
  // A DJ rides the tempo fader over whole phrases, so the change is felt, not heard:
  // at least four bars of the blend tempo, about 0.6 % per second for larger
  // changes, never longer than twelve seconds.
  const bars = blendBpm ? (4 * 240) / blendBpm : 4;
  const easeFor = value => value !== 1 ? Math.min(12, Math.max(bars, Math.abs(value - 1) * 160)) : 0;
  return { rate, inRate, matched, seconds, rampSeconds: easeFor(rate), recoverSeconds: easeFor(inRate), targetBpm: matched ? targetBpm : null, blendBpm, beatSeconds: blendBpm ? 60 / blendBpm : null };
}

// Song B's rate after the blend: from the shared tempo back to its own.
export function recoverRate(elapsed, seconds, inRate) {
  if (!(seconds > 0)) return 1;
  return inRate + (1 - inRate) * smoothstep(elapsed / seconds);
}

// DJ-style overlap: the incoming song rises under a held outgoing song, then the
// outgoing one gives way. Both follow equal-power quarter-sine laws on offset,
// smoothed windows, so combined power never dips below one (no hole mid-blend).
// It rides the faders like a DJ, not a crossfade: song B comes up early, both
// songs play at full body through the middle (two thirds of the blend within
// 6 dB of full) while the EQ shares the spectrum, and song A leaves at the end.
// Longer blends give the shared middle a little more room. The sum is held
// within +1 dB, so the overlap never swells or sags.
export function blendCurve(progress, seconds = 8) {
  const p = Math.max(0, Math.min(1, progress));
  const long = Math.max(0, Math.min(1, (seconds - 8) / 16));
  const rise = .42 - .08 * long, leave = .58 + .08 * long;
  const incoming = smoothstep(p / rise), outgoing = smoothstep((p - leave) / (1 - leave));
  const out = Math.cos(outgoing * Math.PI / 2), into = Math.sin(incoming * Math.PI / 2);
  const scale = Math.min(1, Math.sqrt(1.26 / (out * out + into * into)));
  return [out * scale, into * scale];
}

export function equalPower(progress) {
  const phase = Math.max(0, Math.min(1, progress)) * Math.PI / 2;
  return [Math.cos(phase), Math.sin(phase)];
}

// The bass swap belongs on a downbeat: the bar line of song A nearest the middle
// of the blend (in wall time, at A's playback rate), kept within the middle 40%
// so each song still has the floor for a while. Without a grid: the midpoint.
export function swapTime({ now, seconds, outPosition, outGrid, rate = 1 }) {
  const middle = now + seconds / 2;
  if (!outGrid?.period || !(rate > 0)) return middle;
  const bar = outGrid.period * 4;
  const atMiddle = outPosition + (middle - now) * rate;
  const line = outGrid.origin + Math.round((atMiddle - outGrid.origin) / bar) * bar;
  const wall = now + (line - outPosition) / rate;
  return Math.min(now + seconds * .7, Math.max(now + seconds * .3, wall));
}

export function smoothstep(progress) {
  const p = Math.max(0, Math.min(1, progress));
  return p * p * (3 - 2 * p);
}

// Playback rate at `time` for a glide from 1 to `rate` starting at `rampStart`.
export function glideRate(time, rampStart, rampSeconds, rate) {
  if (time < rampStart) return 1;
  if (!(rampSeconds > 0)) return rate;
  return 1 + (rate - 1) * smoothstep((time - rampStart) / rampSeconds);
}

// Rate changes on media elements are applied in small steps (each one costs a
// resample). Snapping a glide to an even grid between its two ends keeps every
// step within `grain` and makes the last step land exactly on the target, instead
// of stalling one sub-grain step short of it.
export function gridRate(value, from, to, grain) {
  const span = to - from;
  const steps = Math.ceil(Math.abs(span) / grain - 1e-9);
  if (!steps) return to;
  const k = Math.min(steps, Math.max(0, Math.round(((value - from) / span) * steps)));
  return Number((from + (span * k) / steps).toFixed(6));
}

export function snapToBeat(time, grid) {
  if (!grid?.period) return time;
  return grid.origin + Math.round((time - grid.origin) / grid.period) * grid.period;
}

// Start the incoming deck so its next beat sounds when the outgoing deck's next beat does.
export function beatAlignedEntry({ introStart, inGrid, outPosition, outGrid, rate = 1, inRate = 1 }) {
  if (!inGrid?.period || !outGrid?.period) return introStart;
  const nextOut = outGrid.origin + Math.ceil((outPosition - outGrid.origin) / outGrid.period) * outGrid.period;
  // Wall-clock wait for song A's next beat, expressed in song B's media time.
  const wait = (nextOut - outPosition) / Math.max(.5, rate) * inRate;
  let beat = inGrid.origin + Math.ceil((introStart - inGrid.origin) / inGrid.period - 1e-9) * inGrid.period;
  while (beat - wait < Math.max(0, introStart - .15)) beat += inGrid.period;
  return beat - wait;
}

// Online playback has no PCM, so only genuinely timed vocals may move the cue.
export function planOnlineCue(duration, lines = [], seconds = TARGET_OVERLAP) {
  const natural = Math.max(0, duration - seconds - 1.5);
  let lastVocal = -Infinity;
  for (const line of lines || []) {
    const end = line.words?.length ? line.words.at(-1).end : line.end ?? line.time;
    if (Number.isFinite(end) && end > lastVocal) lastVocal = end;
  }
  const start = lastVocal >= duration - 30 && lastVocal + 1 <= natural ? lastVocal + 1 : natural;
  return { start, end: Math.min(duration, start + seconds), seconds, source: start === natural ? 'ending' : 'lyrics' };
}

export function quantizeRate(available, value) {
  if (!Array.isArray(available) || !available.length) return 1;
  return available.reduce((best, rate) => Math.abs(rate - value) < Math.abs(best - value) ? rate : best, 1);
}

export async function analyzeLocalTempo(file, context) {
  // Decode one file at a time; large files retain a plain crossfade.
  if (file.size > 32 * 1024 * 1024) return null;
  const buffer = await context.decodeAudioData(await file.arrayBuffer());
  return analyzeSamples(buffer.getChannelData(0), buffer.sampleRate);
}

// Loudness across the whole song, every tenth of a second: fine enough that a
// drop's best part starts when it lands, not on the nearest whole second.
const ENERGY_HOP = .1;
export function analyzeSamples(data, sampleRate) {
  const length = Math.min(data.length, sampleRate * 24);
  const introTempo = estimateTempo(data.subarray(0, length), sampleRate);
  const outroTempo = estimateTempo(data.subarray(data.length - length), sampleRate);
  const windowStart = (data.length - length) / sampleRate;
  const intro = introTempo && { ...introTempo, grid: { origin: introTempo.phase, period: 60 / introTempo.bpm } };
  const outro = outroTempo && { ...outroTempo, grid: { origin: windowStart + outroTempo.phase, period: 60 / outroTempo.bpm } };
  const mixStart = findMixPoint(data, sampleRate, TARGET_OVERLAP, outro?.grid);
  return { introStart: findIntroStart(data, sampleRate), mixStart, intro, outro, duration: data.length / sampleRate, levels: loudness(data, sampleRate, 0, 35), energy: { hop: ENERGY_HOP, levels: loudness(data, sampleRate, 0, data.length / sampleRate, ENERGY_HOP) }, exitLevel: average(loudness(data, sampleRate, mixStart, TARGET_OVERLAP)) };
}

// The exit a DJ would pick in the final 30 seconds: where the song's last
// full-energy section ends (after the last chorus, before any fade), on a
// 4-bar phrase when the beat is known, and early enough that the blend plays
// over music rather than the silent tail. Steady songs keep their natural ending.
export function findMixPoint(samples, sampleRate, seconds = TARGET_OVERLAP, grid = null) {
  const duration = samples.length / sampleRate;
  if (duration < 16) return Math.max(0, duration - seconds);
  const hop = .5;
  const levels = loudness(samples, sampleRate, 0, duration, hop);
  const sorted = [...levels].sort((a, b) => a - b);
  const floor = .1 * (sorted[Math.floor(sorted.length / 2)] || 0);
  let musicEnd = duration;
  for (let i = levels.length - 1; i >= 0; i--) if (levels[i] > floor) { musicEnd = Math.min(duration, (i + 1) * hop); break; }
  let latest = Math.min(duration - seconds, musicEnd - seconds * .6);
  let earliest = Math.max(duration * .72, duration - 30);
  if (latest < earliest) { latest = Math.max(0, duration - seconds); earliest = Math.min(earliest, latest); }
  // Full energy: the song's typical loud level (75th percentile), smoothed over 2 s.
  const loud = [...levels].filter(value => value > floor).sort((a, b) => a - b);
  const full = .93 * (loud[Math.floor(loud.length * .75)] || 0);
  let lastFull = latest;
  for (let i = levels.length - 1; i >= 0; i--) {
    const window = levels.slice(Math.max(0, i - 1), i + 3);
    if (window.reduce((sum, value) => sum + value, 0) / window.length >= full) { lastFull = (i + 1) * hop; break; }
  }
  const target = Math.min(latest, Math.max(earliest, lastFull));
  if (grid?.period) {
    const phrase = grid.period * 16;
    let best = null;
    for (let k = Math.ceil((earliest - grid.origin) / phrase - 1e-9); grid.origin + k * phrase <= latest + 1e-9; k++) {
      const time = grid.origin + k * phrase;
      if (best === null || Math.abs(time - target) < Math.abs(best - target) - 1e-9) best = time;
    }
    if (best !== null && Math.abs(best - target) <= phrase / 2 + 1e-9) return Math.round(best * 1000) / 1000;
  }
  return Math.round(target * 2) / 2;
}

// Skip silence and noise floors relative to the song's own intro loudness; keep soft music.
export function findIntroStart(samples, sampleRate) {
  const hop = Math.max(1, Math.floor(sampleRate * .05));
  const windowEnd = Math.min(samples.length, sampleRate * 30);
  const levels = [];
  for (let start = 0; start < windowEnd; start += hop) {
    let energy = 0;
    const end = Math.min(samples.length, start + hop);
    for (let i = start; i < end; i++) energy += samples[i] ** 2;
    levels.push(Math.sqrt(energy / Math.max(1, end - start)));
  }
  const reference = [...levels].sort((a, b) => a - b)[Math.floor(levels.length * .9)] || 0;
  // About -24 dB below the intro's loud passages, never below a hard floor.
  const threshold = Math.max(.008, reference * .06);
  const limit = Math.min(levels.length, Math.ceil(12 / (hop / sampleRate)));
  for (let index = 0; index < limit; index++) if (levels[index] > threshold) return Math.max(0, index * hop / sampleRate - .05);
  return 0;
}

// Jog-wheel style correction: a small, bounded rate offset that walks the incoming
// beat onto the outgoing beat. Only applied when both decks share a beat period.
// How far song B's beat sits ahead (+) or behind (−) song A's, in B's own media
// seconds, measured beat to beat: a grid read at half or double tempo still marks
// real beats. Null when the two tempos are not locked together.
export function phaseOffset({ inPosition, inGrid, outPosition, outGrid, outRate = 1, inRate = 1 }) {
  if (!inGrid?.period || !outGrid?.period) return null;
  const outPeriod = outGrid.period / Math.max(.5, outRate);
  const ratio = inGrid.period / Math.max(.5, inRate) / outPeriod;
  const octave = ratio > 1.5 ? 2 : ratio < .75 ? .5 : 1;
  if (Math.abs(ratio / octave - 1) > .03) return null;
  const inBeat = octave === 2 ? inGrid.period / 2 : inGrid.period;
  const outBeat = octave === .5 ? outGrid.period / 2 : outGrid.period;
  const phase = (position, origin, period) => (((position - origin) / period) % 1 + 1) % 1;
  let error = phase(inPosition, inGrid.origin, inBeat) - phase(outPosition, outGrid.origin, outBeat);
  if (error >= .5) error -= 1;
  if (error < -.5) error += 1;
  return Math.round(error * inBeat * 1e9) / 1e9;
}

// One short push closes a beat slip, as a DJ does on the platter: B runs 2% slow
// (ahead) or fast (behind) for exactly as long as the slip needs, then returns to
// the matched rate. Two rate changes instead of a continuous ride, which the
// browser's time-stretcher would turn into audible jumps. Each change briefly
// softens a kick, so only a slip heard as a flam (25 ms or more) is pushed.
const PUSH = .02;
export const SLIP = .025;
export function nudgePlan(offset, inRate = 1) {
  if (!Number.isFinite(offset) || Math.abs(offset) < SLIP) return null;
  return { rate: inRate * (1 - Math.sign(offset) * PUSH), seconds: Math.min(3, Math.abs(offset) / (inRate * PUSH)) };
}

// Best entry into song B: within its first 30 seconds, on a 4-bar phrase boundary
// when the beat is known, pick the section whose loudness best continues what
// song A is leaving with. Earlier is preferred, so intros are never skipped for
// a marginal gain, and unknown energy keeps B's natural start.
export function chooseEntry({ levels, hop = .5, introStart = 0, grid = null, targetLevel = null, maxSeconds = 30 }) {
  if (!(targetLevel > 0) || !levels?.length) return introStart;
  const span = 4;
  const levelAt = time => {
    const from = Math.max(0, Math.floor(time / hop)), to = Math.min(levels.length, Math.ceil((time + span) / hop));
    if (to <= from) return 0;
    let sum = 0;
    for (let i = from; i < to; i++) sum += levels[i];
    return sum / (to - from);
  };
  const candidates = [{ time: introStart, phrase: true }];
  if (grid?.period) {
    const bar = grid.period * 4;
    for (let k = Math.ceil((introStart - grid.origin) / bar - 1e-9); ; k++) {
      const time = grid.origin + k * bar;
      if (time > maxSeconds) break;
      if (time > introStart + 1e-6) candidates.push({ time, phrase: k % 4 === 0 });
    }
  } else {
    for (let time = Math.ceil(introStart / 2) * 2; time <= maxSeconds; time += 2) if (time > introStart) candidates.push({ time, phrase: true });
  }
  let best = candidates[0], lowest = Infinity;
  for (const candidate of candidates) {
    const score = Math.abs(Math.log((levelAt(candidate.time) + 1e-3) / (targetLevel + 1e-3))) + .015 * (candidate.time - introStart) + (candidate.phrase ? 0 : .1);
    if (score < lowest - 1e-9) { lowest = score; best = candidate; }
  }
  return Math.round(best.time * 1000) / 1000;
}

// Online, only genuinely timed lyrics reveal an instrumental intro: start song B
// so the blend completes a few seconds before its first sung line.
export function planOnlineEntry(lines = [], seconds = 5) {
  const first = (lines || []).find(line => Number.isFinite(line?.time))?.time;
  if (!(first > seconds + 10)) return 0;
  return Math.min(45, Math.round(first - seconds - 4));
}

// RMS per half second: a small loudness profile for choosing entry points.
export function loudness(samples, sampleRate, from, seconds, hop = .5) {
  const levels = [];
  const step = Math.max(1, Math.floor(sampleRate * hop));
  const end = Math.min(samples.length, Math.floor((from + seconds) * sampleRate));
  for (let start = Math.floor(from * sampleRate); start < end; start += step) {
    let sum = 0;
    const stop = Math.min(end, start + step);
    for (let i = start; i < stop; i++) sum += samples[i] ** 2;
    levels.push(Math.sqrt(sum / Math.max(1, stop - start)));
  }
  return levels;
}
const average = values => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;

// Auto blend length: the longest blend (up to 32 s, 16 s online) that fits both the room song A
// leaves after its last sung word and the room song B leaves before its first,
// so two voices never overlap; never shorter than 5 s. Unknown room is no limit.
export function adaptiveBlend({ outroSpan = Infinity, introSpan = Infinity } = {}, longest = MAX_BLEND) {
  const room = [outroSpan, introSpan].filter(value => Number.isFinite(value));
  return Math.max(MIN_BLEND, Math.min(longest, ...room));
}

// Online, only timed lyrics tell where the voices are: song A's instrumental tail
// after its last sung word, and song B's instrumental lead-in from its entry point.
export function vocalSpans({ duration, outLines = [], inLines = [], entry = 0 }) {
  let lastVocal = -Infinity;
  for (const line of outLines || []) {
    const end = line.words?.length ? line.words.at(-1).end : line.end ?? line.time;
    if (Number.isFinite(end) && end > lastVocal) lastVocal = end;
  }
  const opening = (inLines || []).find(line => Number.isFinite(line?.words?.[0]?.start ?? line?.time));
  const firstVocal = opening?.words?.[0]?.start ?? opening?.time;
  return {
    outroSpan: Number.isFinite(lastVocal) && duration > lastVocal ? Math.round((duration - lastVocal) * 1000) / 1000 : Infinity,
    introSpan: Number.isFinite(firstVocal) && firstVocal > entry ? Math.round((firstVocal - entry) * 1000) / 1000 : Infinity,
  };
}

// Camelot Wheel musical key mappings (Circle of Fifths representation)
const CAMELOT_MAP = {
  // Major keys (B mode)
  'b': '1B', 'b major': '1B', 'cb': '1B', 'cb major': '1B',
  'f#': '2B', 'f# major': '2B', 'gb': '2B', 'gb major': '2B',
  'c#': '3B', 'c# major': '3B', 'db': '3B', 'db major': '3B',
  'g#': '4B', 'g# major': '4B', 'ab': '4B', 'ab major': '4B',
  'd#': '5B', 'd# major': '5B', 'eb': '5B', 'eb major': '5B',
  'a#': '6B', 'a# major': '6B', 'bb': '6B', 'bb major': '6B',
  'f': '7B', 'f major': '7B',
  'c': '8B', 'c major': '8B',
  'g': '9B', 'g major': '9B',
  'd': '10B', 'd major': '10B',
  'a': '11B', 'a major': '11B',
  'e': '12B', 'e major': '12B',
  // Minor keys (A mode)
  'g#m': '1A', 'g# minor': '1A', 'abm': '1A', 'ab minor': '1A',
  'd#m': '2A', 'd# minor': '2A', 'ebm': '2A', 'eb minor': '2A',
  'a#m': '3A', 'a# minor': '3A', 'bbm': '3A', 'bb minor': '3A',
  'fm': '4A', 'f minor': '4A',
  'cm': '5A', 'c minor': '5A',
  'gm': '6A', 'g minor': '6A',
  'dm': '7A', 'd minor': '7A',
  'am': '8A', 'a minor': '8A',
  'em': '9A', 'e minor': '9A',
  'bm': '10A', 'b minor': '10A',
  'f#m': '11A', 'f# minor': '11A',
  'c#m': '12A', 'c# minor': '12A', 'dbm': '12A', 'db minor': '12A',
};

export function parseKeyToCamelot(rawKey) {
  if (!rawKey || typeof rawKey !== 'string') return null;
  const clean = rawKey.trim().toLowerCase().replace(/\s+/g, ' ');
  const camelotMatch = clean.toUpperCase().match(/^([1-9]|1[0-2])([AB])$/);
  if (camelotMatch) return { number: parseInt(camelotMatch[1], 10), mode: camelotMatch[2], code: `${camelotMatch[1]}${camelotMatch[2]}` };
  const mapped = CAMELOT_MAP[clean];
  if (!mapped) return null;
  const match = mapped.match(/^(\d+)([AB])$/);
  return { number: parseInt(match[1], 10), mode: match[2], code: mapped };
}

export function evaluateKeyCompatibility(keyA, keyB) {
  const cA = parseKeyToCamelot(keyA);
  const cB = parseKeyToCamelot(keyB);
  if (!cA || !cB) return null;
  const clockDiff = Math.abs(cA.number - cB.number);
  const distance = Math.min(clockDiff, 12 - clockDiff);
  const sameMode = cA.mode === cB.mode;

  if (sameMode && distance === 0) {
    return { score: 100, relationship: 'Exact key match (harmonic unison)', distance, camelotA: cA.code, camelotB: cB.code };
  }
  if (!sameMode && distance === 0) {
    return { score: 92, relationship: 'Relative Major/Minor modulation', distance, camelotA: cA.code, camelotB: cB.code };
  }
  if (sameMode && distance === 1) {
    return { score: 88, relationship: 'Adjacent key modulation (4th / 5th)', distance, camelotA: cA.code, camelotB: cB.code };
  }
  if (!sameMode && distance === 1) {
    return { score: 78, relationship: 'Diagonal key modulation (Energetic harmonic shift)', distance, camelotA: cA.code, camelotB: cB.code };
  }
  if (sameMode && distance === 2) {
    return { score: 62, relationship: 'Two-step whole-tone key modulation', distance, camelotA: cA.code, camelotB: cB.code };
  }
  const penalty = distance * 12 + (sameMode ? 0 : 8);
  return {
    score: Math.max(15, Math.round(70 - penalty)),
    relationship: 'Distant harmonic key (potential dissonance)',
    distance,
    camelotA: cA.code,
    camelotB: cB.code
  };
}

export function evaluateTrackCompatibility({ outgoing = {}, incoming = {}, blendSeconds = 8 } = {}) {
  const reasons = [];
  let tempoScore = 70;
  let tempoDetail = { matched: false, deltaPercent: 0, sharedBpm: null };

  const outBpm = Number(outgoing.bpm);
  const inBpm = Number(incoming.bpm);
  const hasTempo = outBpm > 0 && inBpm > 0;

  if (hasTempo) {
    const targetBpm = octaveTarget(outBpm, inBpm);
    const ratio = targetBpm / outBpm;
    const deltaPercent = Math.round(Math.abs(ratio - 1) * 1000) / 10;
    const matched = deltaPercent <= 16;
    tempoDetail = {
      matched,
      deltaPercent,
      targetBpm,
      ratio,
      sharedBpm: matched ? (deltaPercent <= 4 ? targetBpm : Math.round(outBpm * Math.sqrt(ratio) * 10) / 10) : null
    };

    if (deltaPercent <= 1) {
      tempoScore = 100;
      reasons.push(`Tempos are naturally aligned (${outBpm} vs ${inBpm} BPM, ${deltaPercent}% delta)`);
    } else if (deltaPercent <= 4) {
      tempoScore = Math.round(92 - (deltaPercent - 1) * 3);
      reasons.push(`Clean single-deck tempo stretch (${deltaPercent}% shift to ${targetBpm} BPM)`);
    } else if (deltaPercent <= 8) {
      tempoScore = Math.round(82 - (deltaPercent - 4) * 3);
      reasons.push(`Moderate tempo stretch (${deltaPercent}% shift within single deck bound)`);
    } else if (deltaPercent <= 16) {
      tempoScore = Math.round(65 - (deltaPercent - 8) * 2);
      reasons.push(`Split tempo glide across both decks (${deltaPercent}% total delta, shared beat)`);
    } else {
      tempoScore = Math.max(15, Math.round(40 - (deltaPercent - 16)));
      reasons.push(`Tempos diverge (${outBpm} vs ${inBpm} BPM, ${deltaPercent}% delta; cut or unquantized fade needed)`);
    }
  } else {
    reasons.push('Catalogue BPM unmeasured on one or both tracks (equal-power acoustic crossfade)');
  }

  const keyMatch = evaluateKeyCompatibility(outgoing.key, incoming.key);
  if (keyMatch) {
    reasons.push(`${keyMatch.relationship}: ${keyMatch.camelotA} → ${keyMatch.camelotB}`);
  }

  let vocalScore = 80;
  const outroSpan = Number(outgoing.outroSpan);
  const introSpan = Number(incoming.introSpan);
  const hasVocalData = Number.isFinite(outroSpan) && Number.isFinite(introSpan);

  if (hasVocalData) {
    if (outroSpan >= blendSeconds * 0.7 && introSpan >= blendSeconds * 0.7) {
      vocalScore = 100;
      reasons.push(`Clean vocal separation: ${Math.round(outroSpan)}s outro into ${Math.round(introSpan)}s intro (zero vocal clash)`);
    } else if (outroSpan >= 4 || introSpan >= 4) {
      vocalScore = 85;
      reasons.push(`Asymmetric vocal spacing (${Math.round(outroSpan)}s outro / ${Math.round(introSpan)}s intro; clean handoff)`);
    } else {
      vocalScore = 55;
      reasons.push('Tight vocal margins on both tracks (automatic vocal EQ ducking active)');
    }
  }

  let energyScore = 80;
  const exitLvl = Number(outgoing.exitLevel);
  const introLvl = Number(incoming.introLevel);
  if (exitLvl > 0 && introLvl > 0) {
    const energyRatio = Math.max(exitLvl, introLvl) / Math.min(exitLvl, introLvl);
    if (energyRatio <= 1.25) {
      energyScore = 95;
      reasons.push('Loudness and energy are closely matched across transition point');
    } else if (energyRatio <= 1.6) {
      energyScore = 80;
      reasons.push('Moderate energy transition between tracks');
    } else {
      energyScore = 60;
      reasons.push('Noticeable energy dynamic shift between outgoing and incoming sections');
    }
  }

  let totalScore;
  if (keyMatch) {
    totalScore = tempoScore * 0.40 + keyMatch.score * 0.30 + vocalScore * 0.18 + energyScore * 0.12;
  } else {
    totalScore = tempoScore * 0.55 + vocalScore * 0.27 + energyScore * 0.18;
  }

  const roundedScore = Math.min(100, Math.max(10, Math.round(totalScore)));
  let grade = 'C';
  if (roundedScore >= 90) grade = 'S';
  else if (roundedScore >= 80) grade = 'A';
  else if (roundedScore >= 68) grade = 'B';
  else if (roundedScore >= 50) grade = 'C';
  else grade = 'D';

  return {
    score: roundedScore,
    grade,
    tempo: tempoDetail,
    harmonic: keyMatch,
    reasons
  };
}
