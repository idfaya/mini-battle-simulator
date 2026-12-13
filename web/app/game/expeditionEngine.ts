import type { BattleEvent, BattleSnapshot, GridPoint } from "../types/battle";
import type { RunActionResponse, RunBattleSettlement, RunSnapshot } from "../types/roguelike";

export type ExpeditionOptions = {
  chapterId: number;
  seed: number;
  interactiveDeployment: boolean;
};

type BattleFrame = {
  events: BattleEvent[];
  snapshot: BattleSnapshot;
  settlement?: RunBattleSettlement;
};

export interface ExpeditionEngine {
  startRun(options: ExpeditionOptions): Promise<RunSnapshot>;
  getRunSnapshot(): Promise<RunSnapshot>;
  choosePath(roomId: number): Promise<RunActionResponse>;
  enterNode(): Promise<RunActionResponse>;
  chooseEventOption(optionId: number): Promise<RunActionResponse>;
  continueEvent(): Promise<RunActionResponse>;
  chooseReward(index: number): Promise<RunActionResponse>;
  shopBuy(goodsId: number): Promise<RunActionResponse>;
  shopRefresh(): Promise<RunActionResponse>;
  shopLeave(): Promise<RunActionResponse>;
  campChoose(actionId: number): Promise<RunActionResponse>;
  stairUse(): Promise<RunActionResponse>;
  stairLeave(): Promise<RunActionResponse>;
  deployRunGridBattle(deployment: GridPoint[]): BattleSnapshot;
  previewRunGridBattle(deployment: GridPoint[]): { events: BattleEvent[]; initial: BattleSnapshot };
  tickRunGridBattle(): BattleFrame;
}
