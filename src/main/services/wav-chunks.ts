/** Lossless PCM WAV partitioning at sustained quiet pauses for long dictation. */
import { analyzeSpeech } from '../../shared/speech-gate';
import type { ClientSpeechMeta } from '../engines/whisper';

export interface WavChunk {
  audio: Buffer;
  startMs: number;
  endMs: number;
  speechMeta?: ClientSpeechMeta;
  /** Local core interval; surrounding audio is shared decoding context. */
  ownership?: { startMs: number; endMs: number };
}

/**
 * Only PCM16 mono is partitioned. Quiet cuts retain samples exactly once.
 * Forced cuts include context on both sides, reconciled using shared text and
 * word timestamps. No continuous utterance can grow without bound.
 */
export function splitLongWav(audio: Buffer, meta?: ClientSpeechMeta): WavChunk[] | null {
  if (audio.length < 44 || audio.toString('ascii', 0, 4) !== 'RIFF'
    || audio.toString('ascii', 8, 12) !== 'WAVE') return null;
  let format: Buffer | undefined;
  let data: Buffer | undefined;
  for (let offset = 12; offset + 8 <= audio.length;) {
    const id = audio.toString('ascii', offset, offset + 4);
    const length = audio.readUInt32LE(offset + 4);
    if (offset + 8 + length > audio.length) return null;
    if (id === 'fmt ') format = audio.subarray(offset + 8, offset + 8 + length);
    if (id === 'data') data = audio.subarray(offset + 8, offset + 8 + length);
    offset += 8 + length + length % 2;
  }
  if (!format || format.length < 16 || !data || data.length % 2 !== 0
    || format.readUInt16LE(0) !== 1 || format.readUInt16LE(2) !== 1
    || format.readUInt16LE(12) !== 2 || format.readUInt16LE(14) !== 16) return null;
  const sampleRate = format.readUInt32LE(4);
  if (sampleRate < 8000 || sampleRate > 192000) return null;
  const sampleCount = data.length / 2;
  if (sampleCount / sampleRate <= 30) return null;

  // Copy samples rather than assuming the WAV data chunk has aligned storage.
  const pcm = new Int16Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) pcm[i] = data.readInt16LE(i * 2);
  const analysis = analyzeSpeech(pcm, sampleRate);
  // Much stricter than the speech-presence gate: only a sustained quiet floor,
  // never a mere gap between its voiced intervals, qualifies for a cut.
  const quietRms = Math.min(0.003, Math.max(0.0005, analysis.noiseFloor * 1.5));
  const frame = Math.max(1, Math.round(sampleRate * 0.01));
  // A normal inter-phrase pause can be considerably shorter than 700 ms.
  // Keep at least 160 ms of measured quiet on each side of the cut.
  const minQuietSamples = Math.ceil(sampleRate * 0.32);
  const candidates: number[] = [];
  let quietStart = -1;
  const finishQuietRun = (end: number) => {
    if (quietStart >= 0 && end - quietStart >= minQuietSamples) candidates.push(Math.floor((quietStart + end) / 2));
    quietStart = -1;
  };
  for (let offset = 0; offset < sampleCount; offset += frame) {
    const end = Math.min(sampleCount, offset + frame);
    let energy = 0;
    for (let i = offset; i < end; i++) energy += (pcm[i] / 32768) ** 2;
    if (Math.sqrt(energy / (end - offset)) <= quietRms) {
      if (quietStart < 0) quietStart = offset;
    } else finishQuietRun(offset);
  }
  finishQuietRun(sampleCount);

  const cuts = [0];
  const forced = new Set<number>();
  const target = sampleRate * 24;
  const minimum = sampleRate * 15;
  // Prefer a genuine pause. A 24-second core plus three seconds of context
  // on each side stays within a 30-second decoding window even without pauses.
  while (sampleCount - cuts[cuts.length - 1] > sampleRate * 27) {
    const start = cuts[cuts.length - 1];
    const options = candidates.filter((cut) => cut >= start + minimum && cut <= start + target);
    const cut = options.length ? options[options.length - 1] : quietestBoundary(pcm, start + target, sampleRate);
    if (!options.length) forced.add(cut);
    cuts.push(cut);
  }
  if (cuts.length === 1) return null;
  cuts.push(sampleCount);

  return cuts.slice(0, -1).map((ownedStart, index) => {
    const ownedEnd = cuts[index + 1];
    const start = Math.max(0, ownedStart - (forced.has(ownedStart) ? sampleRate * 3 : 0));
    const end = Math.min(sampleCount, ownedEnd + (forced.has(ownedEnd) ? sampleRate * 3 : 0));
    const startMs = start / sampleRate * 1000;
    const endMs = end / sampleRate * 1000;
    const payload = data!.subarray(start * 2, end * 2);
    const header = Buffer.alloc(44);
    header.write('RIFF'); header.writeUInt32LE(36 + payload.length, 4); header.write('WAVEfmt ', 8);
    header.writeUInt32LE(16, 16); format!.copy(header, 20, 0, 16);
    header.write('data', 36); header.writeUInt32LE(payload.length, 40);
    return {
      audio: Buffer.concat([header, payload]), startMs, endMs,
      ownership: forced.has(ownedStart) || forced.has(ownedEnd) ? {
        startMs: (ownedStart - start) / sampleRate * 1000,
        endMs: (ownedEnd - start) / sampleRate * 1000,
      } : undefined,
      speechMeta: speechMetaWithin(meta, startMs, endMs),
    };
  });
}

export function speechMetaWithin(meta: ClientSpeechMeta | undefined, startMs: number, endMs: number) {
  if (!meta) return undefined;
  const intervalsMs = meta.intervalsMs
    .filter(([s, e]) => s < endMs && e > startMs)
    .map(([s, e]): [number, number] => [Math.max(s, startMs) - startMs, Math.min(e, endMs) - startMs]);
  return intervalsMs.length ? {
    intervalsMs, startMs: Math.max(0, meta.startMs - startMs), endMs: Math.min(endMs, meta.endMs) - startMs,
  } : undefined;
}

// Even with a steady background hum, prefer a word boundary for both the
// overlapping decode and its independent recovery path. A nearly flat
// signal offers no acoustic evidence, so keep the nominal boundary.
function quietestBoundary(pcm: Int16Array, target: number, sampleRate: number): number {
  const width = Math.round(sampleRate * 0.12);
  let best = target, lowest = Infinity, highest = 0;
  for (let end = target; end >= target - sampleRate * 1.5; end -= width) {
    let energy = 0;
    for (let i = end - width; i < end; i++) energy += pcm[i] ** 2;
    if (energy < lowest) { lowest = energy; best = end - Math.floor(width / 2); }
    highest = Math.max(highest, energy);
  }
  return lowest < highest / 2 ? best : target;
}

/** Rebuild disjoint original PCM from the canonical WAVs emitted above. */
export function ownedWav(chunks: WavChunk[]): Buffer {
  const header = Buffer.from(chunks[0].audio.subarray(0, 44));
  const bytesPerMs = header.readUInt32LE(28) / 1000;
  const payloads = chunks.map(({ audio, ownership }) => ownership
    ? audio.subarray(44 + Math.round(ownership.startMs * bytesPerMs / 2) * 2,
      44 + Math.round(ownership.endMs * bytesPerMs / 2) * 2)
    : audio.subarray(44));
  const length = payloads.reduce((sum, p) => sum + p.length, 0);
  header.writeUInt32LE(length + 36, 4);
  header.writeUInt32LE(length, 40);
  return Buffer.concat([header, ...payloads]);
}
