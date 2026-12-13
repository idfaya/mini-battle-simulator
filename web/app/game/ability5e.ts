export type Ability = "str" | "dex" | "con" | "int" | "wis" | "cha";
export type AbilityModifiers = Partial<Record<Ability, number>>;
type Save = "str" | "con" | "dex" | "wis";

type Profile = {
  attack: Ability;
  spell?: Ability;
  hitDie: number;
  saves: readonly Save[];
  armor: (modifiers: AbilityModifiers) => number;
};

const armor = (base: number) => ({ dex = 0 }: AbilityModifiers) => base + dex;
const mediumArmor = ({ dex = 0 }: AbilityModifiers) => 13 + Math.min(2, dex);
const profiles: Readonly<Partial<Record<number, Profile>>> = {
  1: { attack: "dex", hitDie: 8, saves: ["dex"], armor: armor(11) },
  2: { attack: "str", hitDie: 10, saves: ["str", "con", "wis"], armor: () => 17 },
  3: { attack: "dex", spell: "wis", hitDie: 8, saves: ["str", "con", "dex"], armor: ({ dex = 0, wis = 0 }) => 10 + dex + wis },
  4: { attack: "str", spell: "cha", hitDie: 10, saves: ["con"], armor: mediumArmor },
  5: { attack: "dex", spell: "wis", hitDie: 10, saves: ["str", "dex", "wis"], armor: armor(12) },
  6: { attack: "str", spell: "wis", hitDie: 8, saves: ["wis"], armor: mediumArmor },
  7: { attack: "int", spell: "int", hitDie: 6, saves: ["wis"], armor: armor(10) },
  8: { attack: "int", spell: "int", hitDie: 6, saves: ["con", "wis"], armor: armor(10) },
  9: { attack: "int", spell: "int", hitDie: 6, saves: ["dex", "wis"], armor: armor(10) },
  10: { attack: "str", hitDie: 12, saves: ["str", "con"], armor: ({ dex = 0, con = 0 }) => 10 + dex + con },
};

export const combatPacing = { attackRollBonus: 2, spellDCBonus: 1, hpMultiplier: 1.25 } as const;
export const pacedHp = (hp = 1) => Math.max(1, Math.floor(hp * combatPacing.hpMultiplier));

export function abilityModifier(score = 10) {
  return Math.floor((Math.max(1, Math.min(30, Math.floor(score))) - 10) / 2);
}

export function attackModifier(classId: number, stats: AbilityModifiers = {}) {
  return stats[profiles[classId]?.attack ?? "str"] || 0;
}

export function spellModifier(classId: number, stats: AbilityModifiers = {}) {
  const profile = profiles[classId];
  return profile ? stats[profile.spell ?? profile.attack] || 0 : 0;
}

export function saveProficient(classId: number, save: Save) {
  return profiles[classId]?.saves.includes(save) ?? false;
}

export function armorClass(classId: number, stats: AbilityModifiers = {}) {
  return profiles[classId]?.armor(stats) ?? (10 + (stats.dex ?? 0));
}

export const classHitDie = (classId: number) => profiles[classId]?.hitDie ?? 8;

export function maxHp(level: number, hitDie: number, constitution = 0) {
  const levels = Math.max(1, Math.min(20, Math.floor(level)));
  const averageHitDie = Math.max(1, Math.floor(hitDie / 2 + 1));
  return Math.max(1, hitDie + constitution + (levels - 1) * Math.max(1, averageHitDie + constitution));
}

export function proficiencyBonus(level: number) {
  const capped = Math.max(1, Math.min(20, level));
  return 2 + Math.floor((capped - 1) / 4);
}
