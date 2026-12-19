import { PassThrough } from "node:stream";
import { AudioResource, FRAME_SAMPLES, SAMPLE_RATE } from "baileys-voip";

const FRAME_BYTES = FRAME_SAMPLES * 2;
const SILENCE = Buffer.alloc(FRAME_BYTES);

/** Pull at the WhatsApp player's clock. Never build a second timer-driven queue
 * of silence while ICE, the model or the next RTP packet is pending. */
export class LiveAudio extends AudioResource<undefined> {
  private readonly queue: Buffer[] = [];
  private bytes = 0;
  private sequence?: number;
  private stopped = false;
  private speaking = false;
  private offset = 0;
  private readonly zero = new Int16Array(FRAME_SAMPLES);
  silentFrames = 0;
  stalePackets = 0;
  overflows = 0;
  peakMs = 0;
  firstAudioAt?: number;

  constructor() {
    super(new PassThrough(), { metadata: undefined });
  }

  override get readable(): boolean { return !this.stopped; }
  override get ended(): boolean { return this.stopped; }
  get queuedMs(): number { return this.bytes * 500 / SAMPLE_RATE; }

  acceptSequence(seq: number): boolean {
    const delta = this.sequence === undefined ? 1 : (seq - this.sequence) & 0xffff;
    if (!delta || delta >= 0x8000) { this.stalePackets++; return false; }
    this.sequence = seq;
    return true;
  }

  pushAudio(pcm: Buffer): void {
    if (this.stopped || !pcm.length || pcm.length % 2) return;
    // Do not play a backlog of digital silence after a stalled JS thread.
    if (this.bytes >= FRAME_BYTES * 3 && pcm.every(byte => byte === 0)) return;
    // Fail explicitly instead of reading a truncated or misleading response.
    if (this.bytes + pcm.length > SAMPLE_RATE * 2 * 6) {
      this.overflows++;
      this.clearAudio();
      return;
    }
    this.queue.push(pcm);
    this.bytes += pcm.length;
    this.peakMs = Math.max(this.peakMs, this.queuedMs);
  }

  clearAudio(): void {
    this.queue.length = 0;
    this.offset = this.bytes = 0;
    this.speaking = false;
  }

  override read(): Int16Array | undefined {
    if (this.stopped) return undefined;
    this.playbackDuration += FRAME_SAMPLES * 1000 / SAMPLE_RATE;
    if (!this.bytes) {
      this.silentFrames++;
      this.speaking = false;
      return this.zero;
    }
    const frame = Buffer.allocUnsafe(FRAME_BYTES);
    let used = 0;
    while (this.bytes && used < FRAME_BYTES) {
      const head = this.queue[0];
      const size = Math.min(FRAME_BYTES - used, head.length - this.offset);
      head.copy(frame, used, this.offset, this.offset + size);
      this.offset += size;
      used += size;
      this.bytes -= size;
      if (this.offset === head.length) { this.queue.shift(); this.offset = 0; }
    }
    if (used < FRAME_BYTES) SILENCE.copy(frame, used, 0, FRAME_BYTES - used);
    if (!this.speaking && frame.some(byte => byte !== 0)) {
      this.speaking = true;
      this.firstAudioAt ??= Date.now();
    }
    return new Int16Array(frame.buffer, frame.byteOffset, FRAME_SAMPLES);
  }

  override destroy(): void {
    this.stopped = true;
    this.clearAudio();
    super.destroy();
  }
}
