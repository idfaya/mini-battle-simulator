import type { Checkpoint, Provisions } from "./nativeExpedition";

export const campaignKey = "minibattle.camp.v1";
type RecordEntry = {
  result: "凯旋" | "撤回" | "落败";
  chapter: number; depth: number; wins: number; team: string[]; seed: number;
};
type Profile = {
  roster: number[]; pack: Provisions; wins: number; expanded: boolean; clears: number;
  attempts: number; history: RecordEntry[]; active?: Checkpoint;
};

export class Campaign {
  profile: Profile = {
    roster: [900005, 900001, 900007, 900002], pack: "food", wins: 0, expanded: false,
    clears: 0, attempts: 0, history: [],
  };
  warning = "";

  constructor() {
    try {
      const raw = localStorage.getItem(campaignKey);
      if (!raw) return;
      const saved: Profile = JSON.parse(raw);
      if (saved.roster.length !== 4 || !Array.isArray(saved.history)) throw new Error();
      this.profile = saved;
    } catch {
      this.warning = "本机存档无法读取，本次仅在页面内游玩";
    }
  }

  save(state: Checkpoint, retreat = false) {
    const p = this.profile;
    const previous = p.active?.victories ?? 0;
    p.wins += Math.max(0, state.victories - previous);
    p.expanded ||= state.chapter > 101;
    p.active = state;
    if (retreat || state.chapterResult) {
      const success = state.chapterResult?.success;
      p.attempts++;
      if (success) p.clears++;
      p.history.unshift({
        result: retreat ? "撤回" : success ? "凯旋" : "落败", chapter: state.chapter,
        depth: state.depth, wins: state.victories, team: state.party.map(hero => hero.name), seed: state.seed,
      });
      p.history.length = Math.min(p.history.length, 10);
      p.active = undefined;
    }
    if (!this.warning) {
      try { localStorage.setItem(campaignKey, JSON.stringify(p)); }
      catch { this.warning = "无法写入本机存档，关闭页面会丢失进度"; }
    }
  }
}
