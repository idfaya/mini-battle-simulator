import classesJson from "../../../config/data/classes.json";
import enemiesJson from "../../../config/data/enemies.json";
import eventsJson from "../../../config/data/events.json";
import floorsJson from "../../../config/data/floors.json";
import heroesJson from "../../../config/data/heroes.json";
import skillsJson from "../../../config/data/skills.json";
import trinketsJson from "../../../config/data/trinkets.json";
import overrides from "./expeditionRules.json";
import type { Ability } from "./ability5e";
import type { DungeonCatalog } from "./dungeon";

type Table<T> = Readonly<Record<number, T | undefined>>;
type Weight = { weight: number };
type Entry<T> = { entries: (T & Weight)[] };
export type SkillSpec = {
  id: number; name: string; classId: number; skillType: number; cooldown: number; skillCost: number; effect: string;
  mode: string; range?: number; dice?: string; kind?: string; description?: string;
};
export type FeatEffect = { type: string; skill?: number; oldSkill?: number; newSkill?: number;
  add?: Record<string, number | boolean | string | Record<string, number | boolean | string>> };
export type Feat = {
  id: number; classId: number; level: number; name: string; description: string; tier?: "small" | "medium" | "high";
  choiceGroup?: string; isSubclassCore?: boolean; treeSlot?: string; trunk?: string;
  isCapstone?: boolean; prerequisites?: number[]; requireAllPrerequisites?: boolean; effects: FeatEffect[];
};
export type EffectParams = Partial<{
  classIds: number[]; acDelta: number; hitDelta: number; weaponDamageBonus: number; spellDCDelta: number;
  spellAttackDelta: number; saveDelta: number; healingBonus: number; healBonus: number;
  damageReduce: number; spellDamageReduce: number; tempHp: number; rounds: number; damageKind: string;
}>;
export type Item = { id: number; code: string; name: string; description?: string; rarity: string;
  slot?: string; effectType: string; params: EffectParams; mutuallyExclusiveGroup?: string };
type Group = { front?: number[]; back?: number[]; elite?: number[]; guards?: number[]; boss?: number };
type WaveTemplate = { formationProfileId: number; frontPoolId?: number; backPoolId?: number; reinforcePoolId?: number;
  bossPoolId?: number; guardPoolId?: number; mustIncludeBoss?: boolean; mustBeLastWave?: boolean };
export type BattleProfile = { id: number; chapterId: number; level: number; initialEnergy: number;
  gold: { min: number; max: number }; budget: { difficulty: "easy" | "medium" | "hard" | "deadly"; pressureFactor: number } };
export type EventOutcome = {
  resultType: string;
  result: Partial<{ gold: number; value: number; goldDelta: number; healPct: number; battleId: number;
    equipmentId: number; blessingId: number; rewardGroupId: number }>;
};
export type EventOption = EventOutcome & {
  id: number; label: string; zeroRisk?: boolean; costType?: string; costValue?: number;
  skillCheck?: { ability: string; dc: number; results: Record<string, EventOutcome> };
};

const index = <T>(values: readonly T[], key: (value: T) => number): Table<T> =>
  Object.fromEntries(values.map((value) => [key(value), value]));

export const catalog: DungeonCatalog = { floors: floorsJson, events: eventsJson };
export const heroes = index(heroesJson, (hero) => hero.AllyID);
export const enemies = index(enemiesJson, (enemy) => enemy.ID);
export const classes = index(classesJson, (data) => data.classId);
export const events = index(eventsJson as unknown as {
  id: number; chapterIds: number[]; code: string; title: string; kind: string; options: EventOption[];
}[], (event) => event.id);
export const skills: Table<SkillSpec> = index(skillsJson.map((data) => ({
  id: data.id, name: data.name, classId: data.classId, skillType: data.skillType, cooldown: data.cooldown,
  skillCost: data.skillCost, effect: data.execution?.type ?? data.symbol,
  mode: data.rules.gridMode, range: data.rules.gridRange, dice: data.rules.damageDice, kind: data.rules.kind,
  description: data.tags?.some((tag) => tag === "monster" || tag === "tactical_spell") ? data.description : undefined,
})), (skill) => skill.id);
export const classBasics = Object.fromEntries(Object.values(skills).filter((skill) => skill?.skillType === 1)
  .map((skill) => [skill!.classId, skill!.id])) as Table<number>;
export const heroScores: Table<Record<Ability, number>> = {
  900001: { str: 10, dex: 16, con: 14, int: 8, wis: 14, cha: 10 },
  900002: { str: 8, dex: 14, con: 12, int: 16, wis: 10, cha: 10 },
  900003: { str: 8, dex: 14, con: 12, int: 16, wis: 10, cha: 10 },
  900004: { str: 8, dex: 14, con: 12, int: 16, wis: 10, cha: 10 },
  900005: { str: 16, dex: 12, con: 14, int: 8, wis: 12, cha: 10 },
  900006: { str: 10, dex: 16, con: 14, int: 10, wis: 10, cha: 12 },
  900007: { str: 10, dex: 12, con: 14, int: 10, wis: 16, cha: 10 },
  900008: { str: 10, dex: 16, con: 13, int: 10, wis: 14, cha: 10 },
  900009: { str: 16, dex: 10, con: 14, int: 8, wis: 10, cha: 14 },
  900010: { str: 16, dex: 12, con: 16, int: 8, wis: 12, cha: 10 },
};
export const trinkets = trinketsJson as Item[];
export const feats = overrides.feats as Feat[];
export const data = {
  thresholds: overrides.thresholds,
  chapters: overrides.chapters as Table<{ name: string; initialHeroCount: number; startGold: number; startFood: number;
    postBattleRest: { healPct: number }; chapterClearRewards: { gold: number; healPct: number; targetTeamSize?: number } }>,
  shops: overrides.shops as Table<{ name: string; refreshCost: number; maxRefresh: number; stock: number[] }>,
  goods: overrides.goods as Table<{ id: number; goodsType: string; refId?: number; code?: string; price: number; rarity: string;
    payload?: { effectType: string; healPct?: number; value?: number } }>,
  formations: overrides.formations as Table<{ frontSlots?: number; backSlots?: number; maxSameEnemy?: number; guardCountMin?: number; guardCountMax?: number }>,
  pickPools: overrides.pickPools as Table<Entry<{ enemyId: number }>>,
  wavePools: overrides.wavePools as Table<Entry<{ templateId: number }>>,
  waveTemplates: overrides.waveTemplates as Table<WaveTemplate>,
  battlePools: overrides.battlePools as Table<Entry<{ battleTemplateId: number }>>,
  battleTemplates: overrides.battleTemplates as Table<{ waveCountMin: number; waveCountMax: number; waveGroupPoolId: number;
    battleEntries: ({ battleId: number } & Weight)[]; refreshTurns: number; refreshOnClear: boolean; bossEnemyId?: number }>,
  battleProfiles: overrides.battleProfiles as Table<BattleProfile>,
  battles: overrides.battles as Table<{ waveGroupIds: number[]; bossId?: number; refreshTurns?: number; refreshOnClear?: boolean }>,
  groups: overrides.groups as unknown as Table<Group>,
  equipment: overrides.equipment as Table<Item>,
  blessings: overrides.blessings as Table<Item>,
};
