export const DICTATION_SAMPLE_RATE = 16000;

/** Area-average across device samples, carrying fractional bins between parts. */
function resample(parts: Int16Array[], deviceRate: number): Int16Array[] {
  if (deviceRate <= DICTATION_SAMPLE_RATE) return parts;
  const output: Int16Array[] = [];
  let filled = 0, sum = 0;
  // Use integer units: one input sample spans 16000 units, one output
  // sample spans deviceRate units. This avoids phase drift at 44.1 kHz.
  for (const part of parts) {
    const converted = new Int16Array(Math.floor((filled + part.length * DICTATION_SAMPLE_RATE) / deviceRate));
    let dest = 0;
    for (let i = 0; i < part.length; i++) {
      const used = Math.min(DICTATION_SAMPLE_RATE, deviceRate - filled);
      sum += part[i] * used;
      filled += used;
      if (filled === deviceRate) {
        converted[dest++] = Math.round(sum / filled);
        filled = DICTATION_SAMPLE_RATE - used;
        sum = part[i] * filled;
      }
    }
    if (converted.length) output.push(converted);
  }
  if (filled) output.push(Int16Array.of(Math.round(sum / filled)));
  return output;
}

/** Encode an absolute PCM range without allocating a contiguous copy of the recording. */
export function encodeDictationWav(parts: Int16Array[], deviceRate: number, start: number, end: number): Blob {
  const selected: Int16Array[] = [];
  let offset = 0;
  for (const part of parts) {
    if (offset >= end) break;
    if (offset + part.length > start) {
      selected.push(part.subarray(Math.max(0, start - offset), Math.min(part.length, end - offset)));
    }
    offset += part.length;
  }
  const pcm = resample(selected, deviceRate);
  const dataBytes = pcm.reduce((n, part) => n + part.byteLength, 0);
  const rate = Math.min(DICTATION_SAMPLE_RATE, deviceRate);
  const header = new ArrayBuffer(44);
  const view = new DataView(header);
  const tag = (index: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(index + i, text.charCodeAt(i));
  };
  tag(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  tag(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, 'data');
  view.setUint32(40, dataBytes, true);
  // Recorder storage uses ordinary ArrayBuffers on little-endian Electron platforms.
  return new Blob([header, ...(pcm as BlobPart[])], { type: 'audio/wav' });
}
