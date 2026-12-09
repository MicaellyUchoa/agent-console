/**
 * Conversa por voz: the mic stays open, and each time you stop talking what you
 * said goes out as one recording. No button, no Enter.
 *
 * Speech is told from silence by loudness against a floor that follows the
 * room's own noise. A few hundred milliseconds before the onset are kept, so the
 * first syllable is not clipped. While the console is reading a reply aloud the
 * bar is raised, so its own voice coming back through the mic does not count as
 * you; talking over it on purpose still does, and stops the reading.
 */

export type ListenState = "ouvindo" | "falando";

type Options = {
  onSegment: (wav: Blob) => void;
  onState: (state: ListenState) => void;
  /** True while a reply is being read aloud. */
  isPlaying: () => boolean;
  /** You started talking while a reply was being read. */
  onBargeIn: () => void;
  /** How long a pause ends what you were saying. */
  silenceMs?: number;
};

const FRAME = 2048;
const PREROLL_FRAMES = 8;
const ONSET_FRAMES = 3;
const ONSET_FRAMES_WHILE_PLAYING = 6;
const MIN_SPEECH_MS = 400;
const MAX_SEGMENT_MS = 60_000;

export class Listener {
  private stream?: MediaStream;
  private context?: AudioContext;
  private processor?: ScriptProcessorNode;
  private source?: MediaStreamAudioSourceNode;
  private flush?: () => void;

  constructor(private readonly options: Options) {}

  async start(): Promise<void> {
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    this.context = new AudioContext();
    this.source = this.context.createMediaStreamSource(this.stream);
    // Deprecated but everywhere, and enough for loudness and a copy of the samples.
    this.processor = this.context.createScriptProcessor(FRAME, 1, 1);
    const rate = this.context.sampleRate;
    const frameMs = (FRAME / rate) * 1000;
    const silenceFrames = Math.ceil((this.options.silenceMs ?? 900) / frameMs);

    let floor = 0.005;
    let loud = 0;
    let quiet = 0;
    let speaking = false;
    let preroll: Float32Array[] = [];
    let segment: Float32Array[] = [];

    const finish = () => {
      const voiced = segment.length - quiet;
      if (voiced * frameMs >= MIN_SPEECH_MS) this.options.onSegment(toWav(segment, rate));
      segment = [];
      speaking = false;
      quiet = 0;
      this.options.onState("ouvindo");
    };
    this.flush = () => speaking && finish();

    this.processor.onaudioprocess = (event) => {
      const samples = new Float32Array(event.inputBuffer.getChannelData(0));
      let sum = 0;
      for (const s of samples) sum += s * s;
      const level = Math.sqrt(sum / samples.length);
      const playing = this.options.isPlaying();
      const bar = Math.max(0.012, floor * 3) * (playing ? 2.5 : 1);

      if (!speaking) {
        if (level < bar) floor = floor * 0.95 + level * 0.05;
        preroll.push(samples);
        if (preroll.length > PREROLL_FRAMES) preroll.shift();
        loud = level > bar ? loud + 1 : 0;
        if (loud >= (playing ? ONSET_FRAMES_WHILE_PLAYING : ONSET_FRAMES)) {
          speaking = true;
          segment = preroll;
          preroll = [];
          quiet = 0;
          if (playing) this.options.onBargeIn();
          this.options.onState("falando");
        }
        return;
      }

      segment.push(samples);
      quiet = level < bar * 0.7 ? quiet + 1 : 0;
      if (quiet >= silenceFrames || segment.length * frameMs > MAX_SEGMENT_MS) finish();
    };

    this.source.connect(this.processor);
    // The node only runs while connected to an output; it writes nothing to it.
    this.processor.connect(this.context.destination);
    this.options.onState("ouvindo");
  }

  /** `send` turns the mic off mid-sentence without losing what was already said. */
  stop(send = false): void {
    if (send) this.flush?.();
    this.flush = undefined;
    this.processor?.disconnect();
    this.source?.disconnect();
    this.stream?.getTracks().forEach((t) => t.stop());
    void this.context?.close();
    this.processor = undefined;
    this.source = undefined;
    this.stream = undefined;
    this.context = undefined;
  }
}

function toWav(frames: Float32Array[], rate: number): Blob {
  const length = frames.reduce((n, f) => n + f.length, 0);
  const buffer = new ArrayBuffer(44 + length * 2);
  const view = new DataView(buffer);
  const text = (offset: number, s: string) => [...s].forEach((c, i) => view.setUint8(offset + i, c.charCodeAt(0)));
  text(0, "RIFF");
  view.setUint32(4, 36 + length * 2, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, length * 2, true);
  let offset = 44;
  for (const frame of frames) {
    for (const s of frame) {
      view.setInt16(offset, Math.max(-1, Math.min(1, s)) * 0x7fff, true);
      offset += 2;
    }
  }
  return new Blob([buffer], { type: "audio/wav" });
}

/** What whisper invents out of breathing and room noise. */
const PHANTOMS = /^(obrigad[oa]|tchau|legendas?.*|amara\.org.*|inscreva-se.*|\.+|…|\[.*\]|\(.*\)|música|risos)[.!]?$/i;

export function isPhantom(text: string): boolean {
  const t = text.trim();
  return t.length < 2 || PHANTOMS.test(t);
}

/**
 * Where a reply being streamed can be cut and read so far: after the last whole
 * sentence, never inside a code block that is still open.
 */
export function readableCut(text: string): number {
  let end = -1;
  const re = /[.!?:;](\s|$)|\n/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) end = m.index + 1;
  if (end < 0) return 0;
  const fences = text.slice(0, end).split("```").length - 1;
  if (fences % 2 === 1) return text.slice(0, end).lastIndexOf("```");
  return end;
}
