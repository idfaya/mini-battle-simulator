import type { BattleEvent } from "../types/battle";

const cues = {
  swing: { wave: "triangle", start: 210, end: 92, duration: .11, volume: .085 },
  shot: { wave: "triangle", start: 720, end: 330, duration: .12, volume: .065 },
  hit: { wave: "triangle", start: 138, end: 52, duration: .14, volume: .11 },
  heal: { wave: "sine", start: 392, end: 659, duration: .3, volume: .085 },
  win: { wave: "sine", start: 392, end: 784, duration: .54, volume: .085 },
  end: { wave: "triangle", start: 262, end: 131, duration: .45, volume: .075 },
} as const;

export class GridBattleAudio {
  private context?: AudioContext;
  private enabled = false;

  async setEnabled(enabled: boolean) {
    this.enabled = enabled;
    if (!enabled) return;
    try {
      this.context ??= new AudioContext();
      await this.context.resume();
    } catch {
      this.enabled = false;
    }
  }

  private play(key: keyof typeof cues) {
    const context = this.context;
    if (!this.enabled || context?.state !== "running") return;
    const cue = cues[key];
    const now = context.currentTime;
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = cue.wave;
    oscillator.frequency.setValueAtTime(cue.start, now);
    oscillator.frequency.exponentialRampToValueAtTime(cue.end, now + cue.duration);
    gain.gain.setValueAtTime(.001, now);
    gain.gain.exponentialRampToValueAtTime(cue.volume, now + .014);
    gain.gain.exponentialRampToValueAtTime(.001, now + cue.duration);
    oscillator.connect(gain).connect(context.destination);
    oscillator.start();
    oscillator.stop(now + cue.duration);
  }

  playEvents(events: BattleEvent[]) {
    if (events.some(({ type }) => type === "HealReceived")) this.play("heal");
    else if (events.some(({ type }) => type === "DamageDealt")) this.play("hit");
    else if (events.some(({ type, payload }) => type === "SkillTimelineFrame" && payload.op === "projectile")) this.play("shot");
    else if (events.some(({ type, payload }) => type === "SkillTimelineFrame" && payload.op === "attack")) this.play("swing");
  }

  finish(won: boolean) {
    this.play(won ? "win" : "end");
  }

  dispose() {
    void this.context?.close();
  }
}
