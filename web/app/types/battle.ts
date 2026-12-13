export type TeamSide = "left" | "right";

export type BuffState = {
  buffId: number;
  name: string;
  stackCount: number;
  duration: number;
};

export type RoomSide = "north" | "east" | "south" | "west";
export type GridPoint = { x: number; y: number };

export type UnitState = {
  id: string;
  configId?: number;
  name: string;
  team: TeamSide;
  position: number;
  gridPosition?: GridPoint;
  gridMovement?: number;
  gridBasicAttacks?: number;
  gridMartialArts?: boolean;
  gridResistances?: string[];
  gridSkills?: { id: number; name: string; kind: number; cooldown: number; range?: number; approach?: number; description?: string }[];
  classId: number;
  className: string;
  classIcon: string;
  level: number;
  hp: number;
  maxHp: number;
  tempHp?: number;
  speed: number;
  initiativeRoll: number;
  initiativeMod: number;
  initiative: number;
  ac: number;
  hit: number;
  spellDC: number;
  saveCon: number;
  saveDex: number;
  saveWis: number;
  energy: number;
  maxEnergy: number;
  ultimateCharges: number;
  ultimateChargesMax: number;
  isAlive: boolean;
  isChanting: boolean;
  pendingSkillName: string | null;
  isConcentrating: boolean;
  concentrationSkillId: number | null;
  concentrationSkillName: string | null;
  buffs: BuffState[];
  actionBar: number;
  actionBarMax: number;
  ultimateReady: boolean;
  ultimateSkillName: string;
};

export type BattleResult = {
  winner: "left" | "right" | "draw";
  reason: string;
};

export type ActionOrderState = {
  id: string;
  name: string;
  team: TeamSide;
  classId: number;
  classIcon: string;
  progress: number;
  max: number;
  initiative: number;
  isAlive: boolean;
};

export type BattleSnapshot = {
  phase: "running" | "ended";
  gridWalls?: GridPoint[];
  gridWebs?: GridPoint[];
  gridGuardians?: GridPoint[];
  round: number;
  activeHeroId: string | null;
  leftTeam: UnitState[];
  rightTeam: UnitState[];
  actionOrder: ActionOrderState[];
  pendingCommands: number;
  reserveRemaining?: number;
  battleRules?: {
    refreshTurns: number;
    refreshOnClear: boolean;
    winRule: string;
    loseRule: string;
    bossId?: string | number | null;
    spawnOrder: string;
    totalSpawned: number;
  };
  result: BattleResult | null;
};

export type BattleEvent = {
  type: string;
  ts: number;
  payload: Record<string, unknown>;
};

export type BattleCommand = {
  type: "cast_ultimate";
  heroId: string;
};

export type BattleSetup = {
  level: number;
  heroCount: number;
  enemyCount: number;
  initialEnergy: number;
  speed: number;
  heroIds?: number[];
  enemyIds?: number[];
  enemyReserveIds?: number[];
  refreshTurns?: number;
  refreshOnClear?: boolean;
  winRule?: string;
  loseRule?: string;
  bossId?: string | number;
  spawnOrder?: string;
  buildFeatIds?: number[];
  buildFeatIdsByHero?: number[][];
  seed?: number;
  seedArray?: number[];
};

export type AnimationEvent =
  | {
      type: "damage";
      heroId: string;
      attackerId: string;
      skillName: string;
      value: number;
      critical: boolean;
      basicAttack?: boolean;
      preferSkillColor?: boolean;
    }
  | { type: "heal"; heroId: string; value: number }
  | { type: "miss"; heroId: string; text: string }
  | { type: "banner"; text: string; emphasis?: boolean }
  | {
      type: "skill_cast_started";
      heroId: string;
      heroName: string;
      skillName: string;
      skillType: number;
    }
  | {
      type: "passive_triggered";
      heroId: string;
      heroName: string;
      skillName: string;
      triggerType: string;
      extraInfo: string;
    }
  | {
      type: "combat_cue";
      heroId: string;
      targetId: string;
      sourceTargetId?: string;
      cue: "precise_attack" | "counter_queue" | "guard_counter_queue";
    }
  | {
      type: "timeline_started";
      heroId: string;
      heroName: string;
      skillName: string;
      totalFrames: number;
    }
  | {
      type: "timeline_frame";
      heroId: string;
      heroName: string;
      skillName: string;
      frame: number;
      frameIndex: number;
      op: string;
      effect: string;
      targetIds: string[];
      buffId?: number;
      statusEffect?: string;
      effectValue?: number;
    }
  | {
      type: "timeline_completed";
      heroId: string;
      heroName: string;
      skillName: string;
      totalFrames: number;
      totalDamage: number;
      succeeded: boolean;
    };
