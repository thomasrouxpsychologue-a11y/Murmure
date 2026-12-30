/**
 * Listening on /decoupe through a plain <audio> element. The picked file plays
 * directly; when the browser cannot read it, short clips come from the server.
 */

import { isAppleWebKit } from "./audio-file";
import type { CutSession } from "./cut-client";
import { PREVIEW_SECONDS } from "./cut-plan";

const CLIP_MS = PREVIEW_SECONDS * 1000;

/** A few silent samples, played inside the tap so iOS lets the element play later. */
function silentWav(): Blob {
  const b = new Uint8Array(44 + 800);
  const v = new DataView(b.buffer);
  const put = (o: number, s: string) => [...s].forEach((c, i) => (b[o + i] = c.charCodeAt(0)));
  put(0, "RIFF"); v.setUint32(4, b.length - 8, true); put(8, "WAVEfmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 8000, true); v.setUint32(28, 16000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  put(36, "data"); v.setUint32(40, 800, true);
  return new Blob([b], { type: "audio/wav" });
}

export type PlayerState = { playing: boolean; loading: boolean; error: string | null };

export class CutPlayer {
  private el: HTMLAudioElement;
  private url: string | null = null;
  private remote: boolean;
  private pos = 0;
  private clipStart = 0;
  private clipReady = false;
  private next: { start: number; blob: Promise<Blob> } | null = null;
  private stopAt: number | null = null;
  private gen = 0;
  private raf = 0;
  private unlocked = false;
  private dead = false;
  private expect: { at: number; since: number } | null = null;
  state: PlayerState = { playing: false, loading: false, error: null };

  constructor(
    private readonly session: CutSession,
    file: Blob,
    private readonly onState: (s: PlayerState) => void,
    private readonly onTime: (ms: number) => void,
  ) {
    this.el = document.createElement("audio");
    this.el.preload = "metadata";
    this.el.setAttribute("playsinline", "");
    const mime = session.info.playMime;
    // WebKit may accept Ogg and WebM yet ignore seeks in them.
    const unsure = isAppleWebKit() && /ogg|webm/.test(mime);
    this.remote = !mime || unsure || !this.el.canPlayType(mime);
    this.el.addEventListener("error", () => {
      if (this.dead || !this.url) return;
      if (!this.remote) this.fallBack();
      else if (this.clipReady) this.fail("Lecture impossible sur cet appareil.");
    });
    this.el.addEventListener("loadedmetadata", () => {
      if (!this.remote && this.pos > 0) this.seekLocal();
    });
    this.el.addEventListener("ended", () => this.ended());
    this.el.addEventListener("pause", () => {
      // Paused by the system (call, headphones).
      if (this.state.playing && !this.state.loading && !this.el.ended && this.el.paused && (!this.remote || this.clipReady)) this.pause();
    });
    if (!this.remote) this.setSource(file.type ? file : new Blob([file], { type: mime.split(";")[0] }));
  }

  private get duration() {
    return this.session.info.durationMs;
  }

  private set(s: Partial<PlayerState>) {
    this.state = { ...this.state, ...s };
    if (!this.dead) this.onState(this.state);
  }

  private setSource(b: Blob) {
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = URL.createObjectURL(b);
    this.el.src = this.url;
  }

  private fallBack() {
    const was = this.state.playing;
    this.remote = true;
    this.clipReady = false;
    this.expect = null;
    this.el.pause();
    if (was) void this.loadClip(this.pos);
  }

  private seekLocal() {
    this.el.currentTime = this.pos / 1000;
    this.expect = this.pos > 1500 ? { at: this.pos, since: Date.now() } : null;
  }

  /** True when the browser dropped a seek and plays from somewhere else. */
  private seekLost(): boolean {
    if (!this.expect) return false;
    const waited = Date.now() - this.expect.since;
    const off = this.el.currentTime * 1000 - this.expect.at;
    if (off > -1500 && off < waited + 1500) {
      this.expect = null;
      return false;
    }
    if (waited > 2000 && !this.el.seeking) {
      this.pos = this.expect.at;
      this.expect = null;
      this.fallBack();
    }
    return true;
  }

  private fail(error: string) {
    this.gen++;
    this.el.pause();
    cancelAnimationFrame(this.raf);
    this.set({ playing: false, loading: false, error });
  }

  get time() {
    return this.pos;
  }

  private read(): number {
    if (this.remote) return this.clipReady ? this.clipStart + this.el.currentTime * 1000 : this.pos;
    return this.el.readyState > 0 ? this.el.currentTime * 1000 : this.pos;
  }

  private tick = () => {
    if (!this.state.playing || this.dead) return;
    const lost = !this.remote && this.el.readyState > 0 && this.seekLost();
    if (!lost && !this.state.loading) {
      this.pos = Math.min(this.duration, this.read());
      if (this.stopAt !== null && this.pos >= this.stopAt) {
        this.pos = this.stopAt;
        this.halt();
        this.onTime(this.pos);
        return;
      }
      this.onTime(this.pos);
      if (this.remote && this.clipReady && !this.next && this.pos - this.clipStart > CLIP_MS - 12_000 && this.clipStart + CLIP_MS < this.duration) {
        const start = this.clipStart + CLIP_MS;
        const blob = this.session.preview(start);
        blob.catch(() => undefined);
        this.next = { start, blob };
      }
    }
    this.raf = requestAnimationFrame(this.tick);
  };

  private start() {
    const gen = this.gen;
    this.el.play().then(
      () => {
        this.unlocked = true;
      },
      (err: Error) => {
        if (gen !== this.gen || this.dead || err.name === "AbortError") return;
        if (!this.remote && err.name === "NotSupportedError") return this.fallBack();
        this.fail(err.name === "NotAllowedError" ? "Appuyez de nouveau sur Lecture." : "Lecture impossible sur cet appareil.");
      },
    );
  }

  private async loadClip(start: number) {
    const gen = ++this.gen;
    const hadClip = this.clipReady;
    this.clipReady = false;
    this.pos = start;
    this.set({ loading: true });
    if (hadClip) this.el.pause();
    const ahead = this.next?.start === start ? this.next.blob : null;
    this.next = null;
    try {
      const blob = await (ahead ?? this.session.preview(start));
      if (gen !== this.gen || this.dead) return;
      this.clipStart = start;
      this.setSource(blob);
      this.clipReady = true;
      this.set({ loading: false });
      this.start();
    } catch (err) {
      if (gen === this.gen && !this.dead) this.fail(err instanceof Error ? err.message : "Lecture impossible.");
    }
  }

  private ended() {
    if (!this.state.playing || this.state.loading) return;
    if (this.remote && this.clipReady && this.clipStart + CLIP_MS < this.duration - 200) {
      void this.loadClip(this.clipStart + CLIP_MS);
      return;
    }
    if (this.remote && !this.clipReady) return;
    this.pos = this.duration;
    this.halt();
    this.onTime(this.pos);
  }

  play(stopAt: number | null = null) {
    if (this.pos >= this.duration - 50) this.seek(0);
    this.stopAt = stopAt;
    this.gen++;
    this.set({ playing: true, loading: false, error: null });
    cancelAnimationFrame(this.raf);
    this.raf = requestAnimationFrame(this.tick);
    if (!this.remote) {
      if (this.el.readyState > 0) this.seekLocal();
      this.start();
      return;
    }
    if (this.clipReady && this.pos >= this.clipStart && this.pos < this.clipStart + CLIP_MS - 500) {
      this.el.currentTime = (this.pos - this.clipStart) / 1000;
      this.start();
      return;
    }
    if (!this.unlocked) {
      this.setSource(silentWav());
      this.el.play().then(() => (this.unlocked = true), () => undefined);
    }
    void this.loadClip(this.pos);
  }

  private halt() {
    this.gen++;
    this.stopAt = null;
    cancelAnimationFrame(this.raf);
    this.set({ playing: false, loading: false });
    this.el.pause();
  }

  pause() {
    if (this.state.playing && !this.state.loading && !this.expect) this.pos = Math.min(this.duration, this.read());
    this.halt();
    if (!this.dead) this.onTime(this.pos);
  }

  seek(ms: number) {
    this.pos = Math.max(0, Math.min(this.duration, ms));
    this.stopAt = null;
    this.onTime(this.pos);
    if (!this.remote) {
      if (this.el.readyState > 0) this.seekLocal();
      return;
    }
    if (this.clipReady && this.pos >= this.clipStart && this.pos < this.clipStart + CLIP_MS - 500) {
      this.el.currentTime = (this.pos - this.clipStart) / 1000;
    } else if (this.state.playing && this.pos < this.duration - 100) {
      void this.loadClip(this.pos);
    } else if (this.state.playing) {
      this.halt();
    }
  }

  destroy() {
    this.dead = true;
    this.gen++;
    cancelAnimationFrame(this.raf);
    this.el.pause();
    this.el.removeAttribute("src");
    this.el.load();
    if (this.url) URL.revokeObjectURL(this.url);
  }
}
