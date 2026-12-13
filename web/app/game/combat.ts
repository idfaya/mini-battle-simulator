import { abilityModifier, armorClass, attackModifier, classHitDie, combatPacing, maxHp, pacedHp, proficiencyBonus, saveProficient, spellModifier, type AbilityModifiers } from "./ability5e";
import { classes, classBasics, enemies, feats, heroScores, heroes, skills, type EffectParams, type FeatEffect, type SkillSpec } from "./content";
import type { Encounter } from "./encounter";
import { BattleGrid, validateDeployment, type GridMove, type GridUnit } from "./grid";
import { SeededRandom } from "./rng";
import type { BattleEvent, BattleResult, BattleSnapshot, GridPoint, UnitState } from "../types/battle";

export type Hero = {
  id: number; configId: number; name: string; classId: number; level: number; hp: number; maxHp: number;
  modifiers: AbilityModifiers; ownedFeats: number[]; effects: FeatEffect[];
};

export function createHero(id: number, configId: number, level: number, specialSkills: number[] = []): Hero {
  const hero = heroes[configId];
  const classId = hero?.Class ?? 2;
  const scores = heroScores[configId] ?? {};
  const modifiers: AbilityModifiers = Object.fromEntries(Object.entries(scores).map(([ability, value]) => [ability, abilityModifier(Number(value))]));
  const hp = pacedHp(maxHp(level, classHitDie(classId), modifiers.con));
  const ownedFeats = [...(classes[classId]?.lv1FeatIds ?? [])];
  const effects = feats.filter((feat) => ownedFeats.includes(feat.id)).flatMap((feat) => feat.effects);
  for (const skill of specialSkills) effects.push({ type: "grant_skill", skill });
  return { id, configId, name: hero?.Name ?? "冒险者", classId, level, hp, maxHp: hp, modifiers, ownedFeats, effects };
}
type Mod = number | boolean | string;
type Status = "Guard" | "Burn" | "Frost" | "Frozen" | "Stun" | "Mark" | "Blind" | "Vulnerable" | "Rage"
  | "Shield" | "Command";
const statusNames: Record<Status, string> = {
  Guard: "护卫", Burn: "燃烧", Frost: "寒霜", Frozen: "冻结", Stun: "震慑", Mark: "印记",
  Blind: "目盲", Vulnerable: "易伤", Rage: "狂暴",
  Shield: "护盾术", Command: "命令术",
};
type Unit = GridUnit & {
  name: string; configId: number; classId: number; level: number; maxHp: number; mods: AbilityModifiers;
  ac: number; hit: number; spellAttack: number; spellDC: number; saves: Record<"str" | "con" | "dex" | "wis", number>;
  extra: EffectParams; resistances: Set<string>; skills: SkillSpec[]; skillMods: Map<number, Record<string, Mod>>;
  classMods: Record<string, Mod>; conditions: Map<Status, { until: number; power: number }>;
  cooldowns: Map<number, number>; initiativeRoll: number; initiative: number; turnCount: number;
  tempHp: number; charges: Map<number, number>; type?: number; phase: number; firstHit: boolean;
  reactionReady: boolean;
  webbed?: boolean;
  snared?: boolean;
  concentration?: { skill: SkillSpec; expires: number } & ({ targets: Set<number> } | { cells: GridPoint[] });
};
type HitKind = "action" | "extra" | "reaction";
const resistanceNames: Readonly<Record<string, string | undefined>> = {
  physical: "物理", spell: "法术", fire: "火焰", cold: "寒冷", lightning: "雷电", radiant: "光耀", necrotic: "黯蚀",
};

const fire = new Set(["fire_bolt", "ash_burst", "flame_storm", "ash_breath", "fireball"]);
const cold = new Set(["frost_ray", "freezing_nova", "blizzard"]);
const lightning = new Set(["thunder_chain", "thunderstorm", "conductive_arc"]);
const savingThrows: Record<string, "con" | "dex" | "wis" | undefined> = {
  cleric_basic_spell: "dex", turn_undead: "wis", ash_burst: "dex", flame_storm: "dex",
  freezing_nova: "con", blizzard: "con", thunder_chain: "dex", thunderstorm: "dex",
  ash_breath: "dex", conductive_arc: "dex", fireball: "dex", spirit_guardians: "wis",
};
const area = new Set(["ash_burst", "flame_storm", "freezing_nova", "blizzard", "thunderstorm", "arrow_rain", "turn_undead"]);
const once = new Set(["lay_on_hands", "harmonize", "arrow_rain", "second_wind_action", "magic_missile", "web_spell", "command_spell",
  "shield_of_faith", "ensnaring_strike", "spirit_guardians", "fireball", "misty_step", "hex_spell"]);
const allyHeal = new Set(["healing_word", "lay_on_hands"]);
const selfHeal = new Set(["second_wind_action", "harmonize"]);
const protects = new Set(["guard_stance", "guardian_aura"]);
const harmful: Status[] = ["Burn", "Frost", "Frozen", "Stun", "Mark", "Blind", "Vulnerable"];

function buildSkills(hero: Hero) {
  const ids = new Set<number>([classBasics[hero.classId] ?? 0]);
  const modifiers = new Map<number, Record<string, Mod>>();
  const classMods: Record<string, Mod> = {};
  for (const effect of hero.effects) {
    const skill = effect.skill ?? 0;
    if (effect.type === "grant_skill") ids.add(skill);
    if (effect.type === "replace_skill" && effect.newSkill) {
      if (effect.oldSkill) ids.delete(effect.oldSkill);
      ids.add(effect.newSkill);
    }
    if (effect.type === "modify_skill") {
      const values = modifiers.get(skill) ?? {};
      for (const [key, val] of Object.entries(effect.add ?? {})) {
        if (key === "classMods" && typeof val === "object") {
          Object.assign(classMods, val);
        } else if (typeof val === "number" && typeof values[key] === "number" && /Delta$|Bonus$/.test(key)) {
          values[key] = Number(values[key]) + val;
        } else if (typeof val !== "object") {
          values[key] = val;
        }
      }
      modifiers.set(skill, values);
    }
  }
  return { ids: [...ids], modifiers, classMods };
}

export class AutoBattle {
  private readonly random: SeededRandom;
  private readonly grid: BattleGrid<Unit>;
  private readonly left: Unit[];
  private readonly right: Unit[] = [];
  private readonly waves: number[][];
  private readonly moves: BattleEvent[] = [];
  private readonly order: Unit[] = [];
  private round = 1;
  private count = 0;
  private elapsed = 0;
  private active?: Unit;
  private result: BattleResult | null = null;

  constructor(private readonly encounter: Encounter, heroes: readonly Hero[], seed: number,
    bonuses: (hero: Hero) => { stats: EffectParams; resistances: Set<string> }, deployment?: GridPoint[]) {
    this.random = new SeededRandom(seed);
    this.waves = encounter.waves.map((wave) => [...wave]);
    this.left = heroes.filter((hero) => hero.hp > 0).map((hero, index) => {
      const build = buildSkills(hero);
      const extras = bonuses(hero);
      return this.unit(hero.id, hero.configId, hero.name, hero.classId, hero.level,
        hero.hp, hero.maxHp, hero.modifiers, true, index + 1, build.ids, extras.stats,
        build.modifiers, build.classMods, extras.resistances);
    });
    const opening = this.enemyWave(this.waves.shift() ?? []);
    this.right.push(...opening);
    const entry = encounter.layout.entrySide ?? "west";
    if (deployment) {
      const error = validateDeployment(deployment, this.left.length, entry);
      if (error) throw new Error(error);
    }
    this.grid = new BattleGrid({ ...encounter.layout, left: deployment }, this.left, this.right);
    this.fillInitiative();
    this.checkResult();
  }

  private unit(id: number, configId: number, name: string, classId: number, level: number, hp: number, maxHp: number,
    mods: AbilityModifiers, isLeft: boolean, slot: number, ids: number[], extra: EffectParams = {},
    skillMods = new Map<number, Record<string, Mod>>(), classMods: Record<string, Mod> = {}, resistances = new Set<string>()): Unit {
    const proficiency = isLeft ? proficiencyBonus(level) : 2;
    const enemy = enemies[configId];
    const initiativeRoll = this.random.integer(1, 20);
    const passivesAc = Number(skillMods.get(80002001)?.baseAcBonus ?? 0);
    return {
      id, configId, name, classId, level, hp, maxHp, isLeft, isAlive: hp > 0, slot,
      melee: classes[classId]?.role.isMelee ?? false, mods, extra,
      resistances: enemy?.Resistances ? new Set(enemy.Resistances) : resistances,
      ac: (enemy ? Math.max(10, 10 + (mods.dex ?? 0) + enemy.AcBonus) : armorClass(classId, mods))
        + (extra.acDelta ?? 0) + passivesAc,
      hit: Math.max(0, proficiency + attackModifier(classId, mods) + combatPacing.attackRollBonus + (extra.rounds ? 0 : extra.hitDelta ?? 0)),
      spellAttack: Math.max(0, proficiency + spellModifier(classId, mods) + combatPacing.attackRollBonus + (extra.spellAttackDelta ?? 0)),
      spellDC: Math.max(10, 8 + proficiency + spellModifier(classId, mods) + combatPacing.spellDCBonus + (extra.spellDCDelta ?? 0)),
      saves: Object.fromEntries((["str", "con", "dex", "wis"] as const).map((key) => [
        key, (mods[key] ?? 0) + (saveProficient(classId, key) ? proficiency : 0) + (extra.rounds ? 0 : extra.saveDelta ?? 0),
      ])) as Unit["saves"],
      skills: ids.flatMap((skillId) => skills[skillId] ?? []), skillMods, classMods,
      conditions: new Map(), cooldowns: new Map(), charges: new Map(), initiativeRoll,
      initiative: initiativeRoll + (mods.dex ?? 0), turnCount: 0, tempHp: extra.tempHp ?? 0,
      type: enemy?.MonsterType, phase: 1, firstHit: true, reactionReady: true,
    };
  }

  private enemyWave(ids: number[]) {
    return ids.map((id, i) => {
      const enemy = enemies[id];
      if (!enemy) throw new Error(`怪物数据缺失 ${id}`);
      const mods = Object.fromEntries(Object.entries(enemy.AbilityScores).map(([key, score]) => [key, abilityModifier(score)]));
      const hp = pacedHp(enemy.BaseHp);
      return this.unit(++this.count + 1000, id, enemy.EnemyName, enemy.Class, enemy.Level,
        hp, hp, mods, false, i + 1, enemy.SkillIDs.map((skill) => skill.skillId));
    });
  }

  private fillInitiative() {
    this.order.push(...[...this.left, ...this.right].filter((unit) => unit.isAlive)
      .sort((a, b) => b.initiative - a.initiative || (b.mods.dex ?? 0) - (a.mods.dex ?? 0) || a.id - b.id));
  }

  private emit(type: string, payload: Record<string, unknown>) {
    this.moves.push({ type, ts: this.elapsed, payload });
  }

  private allies(unit: Unit) { return (unit.isLeft ? this.left : this.right).filter((ally) => ally.isAlive); }
  private has(unit: Unit, id: number) { return unit.skills.some((skill) => skill.id === id); }
  private mod(unit: Unit, id: number, key: string) { return unit.skillMods.get(id)?.[key]; }
  private number(unit: Unit, id: number, key: string) { return Number(this.mod(unit, id, key) ?? 0); }
  private status(unit: Unit, status: Status) {
    const value = unit.conditions.get(status);
    return value && value.until > this.round ? value.power : 0;
  }

  private blessingDuration(unit: Unit) {
    let rounds = 0;
    for (const ally of this.allies(unit)) {
      const spell = ally.concentration;
      if (spell?.skill.effect === "sanctuary_prayer" && "targets" in spell && spell.targets.has(unit.id)) {
        rounds = Math.max(rounds, spell.expires - this.round);
      }
    }
    return rounds;
  }

  private targetedBy(caster: Unit, target: Unit, effect: string) {
    const spell = caster.concentration;
    return spell?.skill.effect === effect && "targets" in spell && spell.targets.has(target.id) ? spell : undefined;
  }

  private faithArmor(unit: Unit) {
    return this.allies(unit).some((caster) => this.targetedBy(caster, unit, "shield_of_faith")) ? 2 : 0;
  }

  private focus(unit: Unit, skill: SkillSpec, targets: Unit[], rounds: number) {
    unit.concentration = { skill, expires: this.round + rounds, targets: new Set(targets.map((target) => target.id)) };
    this.emit("CombatLog", { heroId: String(unit.id), skillId: skill.id, text: `${unit.name}开始专注 · ${skill.name}` });
  }

  private announceCast(unit: Unit, skill: SkillSpec, targets: Unit[]) {
    const cast = { heroId: String(unit.id), heroName: unit.name, skillId: skill.id, skillName: skill.name,
      skillType: skill.skillType, targets: targets.map((target) => ({ id: String(target.id), name: target.name })) };
    this.emit("SkillCastStarted", cast);
    return cast;
  }

  private buffModifier(unit: Unit, channel: "hitDelta" | "saveDelta") {
    const temporary = this.round <= (unit.extra.rounds ?? 0) ? unit.extra[channel] ?? 0 : 0;
    return temporary + (this.blessingDuration(unit) ? this.random.integer(1, 4) : 0);
  }

  private endConcentration(unit: Unit, reason: string) {
    const previous = unit.concentration;
    if (!previous) return;
    unit.concentration = undefined;
    this.emit("CombatLog", { heroId: String(unit.id), skillId: previous.skill.id,
      text: `${unit.name}的「${previous.skill.name}」专注结束 · ${reason}` });
  }

  private canReact(unit: Unit) {
    return unit.reactionReady && unit.isAlive && !this.status(unit, "Frozen") && !this.status(unit, "Stun");
  }

  private spendReaction(unit: Unit, name: string) {
    unit.reactionReady = false;
    this.emit("CombatLog", { heroId: String(unit.id), text: `${unit.name}消耗反应 · ${name}` });
  }

  private castShield(unit: Unit) {
    if (!this.canReact(unit)) return false;
    const shield = unit.skills.find((skill) => skill.effect === "shield_spell");
    if (!shield || unit.charges.has(shield.id)) return false;
    unit.charges.set(shield.id, 1);
    this.spendReaction(unit, shield.name);
    const cast = { heroId: String(unit.id), heroName: unit.name, skillId: shield.id, skillName: shield.name,
      skillType: shield.skillType, targets: [{ id: String(unit.id), name: unit.name }] };
    this.emit("SkillCastStarted", cast);
    this.emit("SkillTimelineFrame", { ...cast, op: "cast", effect: shield.effect, nextFrameMs: 240 });
    this.apply(unit, "Shield", 2, 5);
    this.emit("SkillTimelineCompleted", cast);
    return true;
  }

  private reactionAttack(unit: Unit, target: Unit) {
    const skill = this.basic(unit);
    this.emit("SkillTimelineFrame", {
      heroId: String(unit.id), skillId: skill.id, skillName: skill.name,
      op: "attack", effect: skill.effect, nextFrameMs: 240, targets: [{ id: String(target.id), name: target.name }],
    });
    this.hit(unit, target, skill, "reaction");
  }

  private guardCounter(protector: Unit, attacker: Unit) {
    if (protector.isAlive && this.has(protector, 80002105)
      && this.grid.canReach(protector, attacker, 2, true)
      && !this.status(protector, "Frozen") && !this.status(protector, "Stun")) {
      this.emit("CombatLog", { heroId: String(protector.id), text: `${protector.name}拦截后反击` });
      this.reactionAttack(protector, attacker);
    }
  }

  private apply(unit: Unit, status: Status, duration: number, power = 1) {
    if (!unit.isAlive) return;
    unit.conditions.set(status, { until: this.round + Math.max(1, duration), power });
    this.emit("BuffAdded", { targetId: String(unit.id), targetName: unit.name, buffName: statusNames[status] });
    if (status === "Frozen" || status === "Stun") this.endConcentration(unit, statusNames[status]);
  }

  private dice(expression?: string, critical = false) {
    if (!expression) return 0;
    let value = 0;
    for (const part of expression.match(/[+-]?(?:\d*d\d+|\d+)/gi) ?? []) {
      const die = /^([+-]?)(\d*)d(\d+)$/i.exec(part);
      if (!die) { value += Number(part); continue; }
      const replicas = Number(die[2] || 1) * (critical ? 2 : 1);
      for (let i = 0; i < replicas; ++i) value += this.random.integer(1, Number(die[3])) * (die[1] === "-" ? -1 : 1);
    }
    return value;
  }

  private movement(unit: Unit) {
    if (this.grid.holdsPosition(unit) || (unit.webbed && this.inCells(unit, this.webCells()))
      || (unit.snared && this.allTargets(unit).some((caster) => this.targetedBy(caster, unit, "ensnaring_strike")))) return 0;
    const steps = (enemies[unit.configId]?.GridMovement ?? 2) + Number(unit.classMods.gridMovementBonus ?? 0);
    return this.status(unit, "Frost") ? Math.max(1, Math.floor(steps / 2)) : steps;
  }

  private announceMove(unit: Unit, move?: GridMove) {
    if (move) this.emit("GridUnitMoved", { heroId: String(unit.id), heroName: unit.name, ...move });
  }

  private reactToStep(unit: Unit, from: GridPoint, to: GridPoint) {
    for (const enemy of this.allTargets(unit)) {
      if (!enemy.melee || !this.canReact(enemy)) continue;
      const point = this.grid.position(enemy);
      if (!point || Math.abs(from.x - point.x) + Math.abs(from.y - point.y) !== 1
        || Math.abs(to.x - point.x) + Math.abs(to.y - point.y) <= 1) continue;
      this.spendReaction(enemy, `对${unit.name}借机攻击`);
      this.reactionAttack(enemy, unit);
      if (!unit.isAlive) return false;
    }
    return true;
  }

  private basic(unit: Unit) { return unit.skills.find((skill) => skill.skillType === 1)!; }
  private reach(unit: Unit, skill: SkillSpec) { return skill.range ?? (skill.mode === "attack" ? this.grid.basicRange(unit) : 6); }
  private healingTarget(unit: Unit, skill: SkillSpec) {
    return this.allies(unit).filter((ally) => this.grid.canReach(unit, ally, this.reach(unit, skill), true)
      && ally.hp < ally.maxHp).sort((a, b) => a.hp / a.maxHp - b.hp / b.maxHp || a.id - b.id)[0];
  }

  private webCells() {
    return [...this.left, ...this.right].flatMap(({ concentration }) =>
      concentration && "cells" in concentration ? concentration.cells : []);
  }

  private inCells(unit: Unit, cells: GridPoint[]) {
    const point = this.grid.position(unit);
    return cells.some((cell) => point?.x === cell.x && point?.y === cell.y);
  }

  private webPlan(unit: Unit, skill: SkillSpec) {
    const enemies = this.grid.enemyTargets(unit, true, this.reach(unit, skill)) ?? [];
    const allies = this.allies(unit);
    const plans = enemies.map((enemy) => {
      const cells = this.grid.openCross(this.grid.position(enemy)!);
      return { skill, cells, targets: this.allTargets(unit).filter((target) => this.inCells(target, cells)) };
    });
    return plans.filter(({ cells, targets }) => targets.length >= 2 && !allies.some((ally) => this.inCells(ally, cells)))
      .sort((a, b) => b.targets.length - a.targets.length)[0];
  }

  private fireballPlan(unit: Unit, skill: SkillSpec) {
    const enemies = this.allTargets(unit);
    const allies = this.allies(unit);
    return this.grid.visibleCells(unit, this.reach(unit, skill)).map((origin) => {
      const cells = this.grid.areaFrom(origin, 2);
      return { skill, origin, cells, targets: enemies.filter((target) => this.inCells(target, cells)) };
    }).filter(({ cells, targets }) => targets.length >= 2 && !allies.some((ally) => this.inCells(ally, cells)))
      .sort((a, b) => b.targets.length - a.targets.length)[0];
  }

  private castBonus(unit: Unit) {
    for (const skill of unit.skills) {
      if (skill.mode !== "bonus") continue;
      const spent = unit.charges.has(skill.id);
      let cast: ReturnType<AutoBattle["announceCast"]>;
      if (skill.effect === "misty_step" && !spent) {
        const move = this.grid.teleportAway(unit, this.reach(unit, skill));
        if (!move) continue;
        cast = this.announceCast(unit, skill, [unit]);
        this.emit("GridUnitMoved", { heroId: String(unit.id), heroName: unit.name, ...move, teleport: true });
      } else if (skill.effect === "shield_of_faith" && !spent && !unit.concentration) {
        const target = this.allies(unit).filter((ally) => this.grid.canReach(unit, ally, this.reach(unit, skill), true)
          && !this.faithArmor(ally) && this.grid.enemyTargets(ally, true, 1)?.some((enemy) => enemy.melee))
          .sort((a, b) => a.hp / a.maxHp - b.hp / b.maxHp || a.id - b.id)[0];
        if (!target) continue;
        cast = this.announceCast(unit, skill, [target]);
        this.focus(unit, skill, [target], 3);
      } else if (skill.effect === "hex_spell") {
        const focus = unit.concentration;
        const transfer = focus?.skill.effect === skill.effect && "targets" in focus
          && !this.allTargets(unit).some((target) => focus.targets.has(target.id));
        if (!transfer && (spent || focus)) continue;
        const target = this.grid.enemyTargets(unit, true, this.reach(unit, skill))
          ?.filter((enemy) => transfer || enemy.hp >= 12).sort((a, b) => b.hp - a.hp || a.id - b.id)[0];
        if (!target) continue;
        cast = this.announceCast(unit, skill, [target]);
        if (transfer) {
          focus.targets.clear();
          focus.targets.add(target.id);
          this.emit("CombatLog", { heroId: String(unit.id), text: `${unit.name}将妖术转移给${target.name}` });
        } else {
          this.focus(unit, skill, [target], 3);
        }
      } else continue;
      unit.charges.set(skill.id, 1);
      this.emit("SkillTimelineCompleted", cast);
      return;
    }
  }

  private select(unit: Unit): { skill: SkillSpec; targets: Unit[]; cells?: GridPoint[]; origin?: GridPoint } {
    const basic = this.basic(unit);
    const beforeStep = (from: GridPoint, to: GridPoint) => this.reactToStep(unit, from, to);
    const available = unit.skills.filter((skill) => skill.skillType !== 1 && !["passive", "reaction", "bonus"].includes(skill.mode)
      && (unit.cooldowns.get(skill.id) ?? 0) <= unit.turnCount
      && (!once.has(skill.effect) || (unit.charges.get(skill.id) ?? 0) < (1 + this.number(unit, skill.id, "secondWindCharges"))));
    for (const skill of available) {
      if (allyHeal.has(skill.effect)) {
        const candidate = this.healingTarget(unit, skill);
        if (candidate && candidate.hp / candidate.maxHp < 0.7) return { skill, targets: [candidate] };
      }
      if (selfHeal.has(skill.effect) && unit.hp / unit.maxHp < 0.6) return { skill, targets: [unit] };
    }
    const fireball = available.find((skill) => skill.effect === "fireball");
    if (fireball) {
      const plan = this.fireballPlan(unit, fireball);
      if (plan) return plan;
    }
    const web = available.find((skill) => skill.effect === "web_spell");
    if (web && !unit.concentration) {
      const plan = this.webPlan(unit, web);
      if (plan) return plan;
    }
    for (const skill of available) {
      if (skill.effect === "spirit_guardians" && !unit.concentration
        && (this.grid.enemyTargets(unit, true, this.reach(unit, skill))?.length ?? 0) >= 2) return { skill, targets: [unit] };
      if (skill.effect !== "magic_missile" && skill.effect !== "command_spell" && skill.effect !== "ensnaring_strike") continue;
      if (skill.effect === "ensnaring_strike" && unit.concentration) continue;
      const targets = this.targets(unit, skill);
      if (targets.length) return { skill, targets };
    }
    for (const skill of available) {
      if (skill.effect === "sanctuary_prayer" && !unit.concentration) {
        const candidates = this.allies(unit).filter((ally) => !this.blessingDuration(ally)
          && this.grid.canReach(unit, ally, 4, true));
        const engaged = (ally: Unit) => Boolean(this.grid.enemyTargets(ally, true)?.length);
        const targets = candidates.map((ally) => ({ ally, engaged: Number(engaged(ally)) }))
          .sort((a, b) => b.engaged - a.engaged || a.ally.id - b.ally.id)
          .slice(0, 3).map((entry) => entry.ally);
        if (targets.some((ally) => ally !== unit)) return { skill, targets };
      }
      if (protects.has(skill.effect) && !this.status(unit, "Guard") && this.allies(unit).length > 1
        && this.grid.enemyTargets(unit, true, 2)?.length) return { skill, targets: [unit] };
      if (skill.mode !== "attack" || skill.effect === "ensnaring_strike") continue;
      const targets = this.targets(unit, skill);
      if (targets.length) return { skill, targets };
      if (skill.effect === "shadow_combo") {
        const targets = this.allTargets(unit).filter((enemy) => this.grid.approach(unit, enemy, 3));
        if (targets.length) {
          this.announceMove(unit, this.grid.approach(unit, targets[0], 3, true, beforeStep));
          return { skill, targets: unit.isAlive ? targets.slice(0, 1) : [] };
        }
      }
    }
    if (!this.targets(unit, basic).length) {
      this.announceMove(unit, this.grid.moveTowardEnemy(unit, this.reach(unit, basic), true, this.movement(unit), beforeStep));
    }
    return { skill: basic, targets: unit.isAlive ? this.targets(unit, basic) : [] };
  }

  private allTargets(unit: Unit) { return (unit.isLeft ? this.right : this.left).filter((enemy) => enemy.isAlive); }

  private targets(unit: Unit, skill: SkillSpec): Unit[] {
    const reachable = this.grid.enemyTargets(unit, true, this.reach(unit, skill)) ?? [];
    if (skill.effect === "ensnaring_strike") return reachable.filter((target) => target.melee && !this.grid.holdsPosition(target)).slice(0, 1);
    const hex = unit.concentration;
    if (hex?.skill.effect === "hex_spell" && "targets" in hex) {
      reachable.sort((a, b) => Number(hex.targets.has(b.id)) - Number(hex.targets.has(a.id)));
    }
    if (skill.effect === "turn_undead") return reachable.filter((other) => [910004, 910013, 910015].includes(other.configId)).slice(0, 3);
    if (skill.effect === "magic_missile" || skill.effect === "command_spell") {
      const contenders = skill.effect === "command_spell"
        ? reachable.filter((target) => target.type !== 1 && target.configId !== 910013 && !this.status(target, "Command")) : reachable;
      return contenders.sort((a, b) => Number(Boolean(b.concentration)) - Number(Boolean(a.concentration))
        || (skill.effect === "magic_missile" ? a.hp - b.hp : 0)).slice(0, 1);
    }
    if (this.mod(unit, skill.id, "prioritizeMarkedTargets")) {
      reachable.sort((a, b) => this.status(b, "Mark") - this.status(a, "Mark"));
    }
    if (!reachable.length) return [];
    const [first] = reachable;
    if (skill.effect === "ash_breath") {
      const origin = this.grid.position(unit)!;
      const lanes = new Map<string, Unit[]>();
      for (const target of reachable) {
        const point = this.grid.position(target)!;
        const dx = point.x - origin.x, dy = point.y - origin.y;
        if (dx && dy) continue;
        const direction = `${Math.sign(dx)},${Math.sign(dy)}`;
        const targets = lanes.get(direction) ?? [];
        targets.push(target);
        lanes.set(direction, targets);
      }
      return [...lanes.values()].sort((a, b) => b.length - a.length)[0] ?? [];
    }
    if (skill.effect === "thunder_chain" || skill.effect === "conductive_arc") {
      const chain = [first];
      const limit = skill.effect === "conductive_arc" ? 2 : Math.max(1, 3 + this.number(unit, skill.id, "chainCountDelta"));
      while (chain.length < limit) {
        const next = this.allTargets(unit).find((enemy) => !chain.includes(enemy) && this.grid.canChain(chain[chain.length - 1], enemy));
        if (!next) break;
        chain.push(next);
      }
      return chain;
    }
    if (area.has(skill.effect)) {
      const radius = Math.max(1, 2 + this.number(unit, skill.id, "aoeRadiusDelta"));
      return reachable.filter((enemy) => enemy === first || this.grid.inArea(first, enemy, true, true, radius));
    }
    if (skill.effect === "hunter_shot") return reachable.slice(0, 2 + this.number(unit, skill.id, "projectileCountDelta"));
    if (this.mod(unit, skill.id, "splitAdjacentTargets") || this.mod(unit, skill.id, "frontRowSplitTargets")) {
      return reachable.filter((enemy) => enemy === first || this.grid.inArea(first, enemy, true, false, 2)).slice(0, 2);
    }
    return [first];
  }

  private heal(unit: Unit, target: Unit, amount: number) {
    const points = Math.max(0, Math.min(target.maxHp - target.hp, amount + (unit.extra.healingBonus ?? unit.extra.healBonus ?? 0)));
    target.hp += points;
    if (points) this.emit("HealReceived", { healerId: String(unit.id), heroId: String(unit.id), targetId: String(target.id), targetName: target.name, healAmount: points });
  }

  private hit(unit: Unit, target: Unit, skill: SkillSpec, kind: HitKind = "action", coverOrigin = unit, blast?: GridPoint) {
    if (!target.isAlive) return;
    const effect = skill.effect;
    const save = savingThrows[effect];
    const damageKind = fire.has(effect) ? "fire" : cold.has(effect) ? "cold" : lightning.has(effect) ? "lightning"
      : effect === "spirit_guardians" ? "radiant"
      : (effect === "eldritch_blast" || skill.kind === "spell" || effect === "cleric_basic_spell") ? "spell" : "physical";
    let intercepted = false;
    if (damageKind === "physical" && kind !== "reaction" && !this.mod(unit, skill.id, "ignoreFrontProtection")) {
      const protector = this.allies(target).find((ally) => ally !== target && this.canReact(ally)
        && this.has(ally, 80002005) && this.status(ally, "Guard") && this.grid.canReach(ally, target, 1)
        && (this.reach(unit, skill) <= 1 || (this.mod(ally, 80002005, "guardExtendsToRanged")
          && this.grid.canReach(unit, ally, this.reach(unit, skill) + 1, true))));
      if (protector) {
        this.spendReaction(protector, `拦截对${target.name}的攻击`);
        target = protector;
        intercepted = true;
      }
    }

    const ranged = this.reach(unit, skill) > 1;
    const cover = ranged && (!save || save === "dex")
      ? (blast ? this.grid.coverFrom(blast, target) : this.grid.coverBetween(coverOrigin, target)) ?? 0 : 0;
    if (cover) this.emit("CombatLog", { targetId: String(target.id), text: `${target.name}获得半掩护 · ${save ? "敏捷豁免" : "护甲"} +${cover}` });
    const threatened = ranged && this.grid.enemyTargets(unit, false, 1)?.some((other) =>
      !this.status(other, "Stun") && !this.status(other, "Frozen"));
    const roll = this.random.integer(1, 20);
    const blind = this.status(unit, "Blind") || threatened;
    const attackRoll = blind && !save ? Math.min(roll, this.random.integer(1, 20)) : roll;
    const critical = !save && attackRoll !== 1 && (attackRoll >= 20 + this.number(unit, skill.id, "critThresholdDelta")
      || (Boolean(this.mod(unit, skill.id, "autoCritOnIncapacitated")) && Boolean(this.status(target, "Frozen") || this.status(target, "Stun"))));
    const blessing = save ? this.buffModifier(target, "saveDelta") : this.buffModifier(unit, "hitDelta");
    const attackTotal = attackRoll + (damageKind === "physical" ? unit.hit : unit.spellAttack) + blessing
      + (this.status(target, "Frost") ? this.number(unit, skill.id, "vsFrostBonusHit") : 0);
    const shield = this.status(target, "Shield");
    const armor = target.ac + cover + this.status(target, "Guard") + shield + this.faithArmor(target) - this.status(target, "Vulnerable");
    const shielded = !save && !critical && !shield && attackRoll !== 1
      && attackTotal >= armor && attackTotal < armor + 5 && this.castShield(target);
    const avoided = save ? roll + target.saves[save] + blessing + cover >= unit.spellDC
      : !critical && (attackRoll === 1 || attackTotal < armor || shielded);
    if (avoided && (!save || effect === "cleric_basic_spell" || effect === "turn_undead"
      || this.mod(target, 80001108, "evasion"))) {
      this.emit("Miss", { heroId: String(unit.id), targetId: String(target.id), targetName: target.name });
      if (intercepted) this.guardCounter(target, unit);
      else if (!save && kind !== "reaction" && this.canReact(target) && this.has(target, 80002104)
        && this.grid.canReach(target, unit, 1)) {
        this.spendReaction(target, "反击");
        this.reactionAttack(target, unit);
      }
      return;
    }

    const baseDice = String(this.mod(unit, skill.id, "weaponDiceOverride") ?? (skill.dice || classes[unit.classId]?.weapon?.weaponDice || "1d6"));
    const fixedDice = effect === "fireball" || effect === "spirit_guardians";
    let damage = this.dice(baseDice, critical) + (fixedDice ? 0 : damageKind === "physical"
      ? attackModifier(unit.classId, unit.mods) + (unit.extra.weaponDamageBonus ?? 0)
      : spellModifier(unit.classId, unit.mods));
    const addDice = (id: number, name: string) => this.dice(String(this.mod(unit, id, name) ?? ""), critical);
    damage += addDice(skill.id, "bonusDamageDice");
    if (effect === "vengeance_smite" || effect === "barbarian_heavy_strike") damage += this.dice("1d8", critical);
    if (this.has(unit, 80001101) && !this.mod(target, 80001108, "sneakAttackImmune")
      && (this.status(target, "Mark") || this.status(target, "Stun") || this.mod(unit, 80001101, "relaxedSneakStatus")
        || this.allies(unit).some((ally) => ally !== unit && this.grid.canReach(ally, target, 1, true)))) {
      damage += this.dice(`${1 + this.number(unit, 80001101, "sneakDiceCountDelta")}d6`, critical);
    }
    if (this.status(target, "Mark")) damage += this.dice(String(unit.classMods.vsMarkBonusDice ?? ""))
      + addDice(80005101, "markBonusDice");
    if (this.status(target, "Burn")) damage += addDice(skill.id, "vsBurningBonusDice");
    if (this.status(target, "Frost")) damage += addDice(skill.id, "vsFrostBonusDice");
    if (this.status(target, "Frozen")) damage += addDice(skill.id, "vsFrozenBonusDice");
    if (kind === "extra") damage += addDice(80002109, "extraAttackBonusDice") + addDice(80004103, "extraAttackBonusDice");
    if (this.status(unit, "Rage")) damage += 2;
    const resisted = target.resistances.has(damageKind);
    if (avoided || resisted) damage = Math.floor(damage / 2);
    if (fixedDice && avoided && resisted) damage = Math.floor(damage / 2);
    if (!save && this.targetedBy(unit, target, "hex_spell")) {
      const extra = this.dice("1d6", critical);
      const applied = target.resistances.has("necrotic") ? Math.floor(extra / 2) : extra;
      damage += applied;
      this.emit("CombatLog", { heroId: String(unit.id), targetId: String(target.id), text: `妖术附伤 · ${target.name} +${applied}` });
    }
    if (this.has(target, 80001108) && target.firstHit) damage = Math.floor(damage / 2);
    if (this.mod(target, 80001108, "flawlessFirstHitImmune") && target.firstHit) damage = 0;
    target.firstHit = false;
    damage = Math.max(0, damage - (target.extra.damageReduce ?? 0)
      - (damageKind === "physical" ? 0 : target.extra.spellDamageReduce ?? 0));
    this.damage(unit, target, damage, skill, critical);
    if (avoided) return;
    if (fire.has(effect) && effect !== "ash_breath" && effect !== "fireball" && (this.has(unit, 80007002) || effect !== "fire_bolt")) {
      this.apply(target, "Burn", 2 + this.number(unit, skill.id, "dotDurationDelta"), 2);
    }
    if (cold.has(effect)) this.apply(target, effect === "freezing_nova" ? "Frozen" : "Frost", 2);
    if (effect === "open_hand_strike" || effect === "turn_undead" || this.mod(unit, skill.id, "addDaze")) this.apply(target, "Stun", 2);
    if (effect === "snare_shot") this.apply(target, "Frost", 2);
    if (effect === "ensnaring_strike" && target.isAlive) {
      const total = this.random.integer(1, 20) + target.saves.str + this.buffModifier(target, "saveDelta");
      this.emit("CombatLog", { targetId: String(target.id),
        text: `${target.name}力量豁免 ${total} / DC ${unit.spellDC} · ${total < unit.spellDC ? "遭藤蔓束缚" : "挣脱藤蔓"}` });
      if (total < unit.spellDC) this.focus(unit, skill, [target], 2);
    }
    if (effect === "cunning_strike" || effect === "shadow_combo") this.apply(target, "Vulnerable", 2, 2);
    if (this.mod(unit, skill.id, "addBlind")) this.apply(target, "Blind", 2);
    if (effect === "shadow_shot" || this.has(unit, 80005101) || this.has(unit, 80009002)) this.apply(target, "Mark", 2);
    if (effect === "barbarian_heavy_strike" || this.has(unit, 80010101)) this.apply(unit, "Rage", 2 + this.number(unit, skill.id, "rageDurationDelta"));
    if (!target.isAlive) this.heal(unit, unit, addDice(skill.id, "onKillHealDice"));
    if (intercepted) this.guardCounter(target, unit);
  }

  private damage(source: Unit, target: Unit, amount: number, skill?: SkillSpec, critical = false) {
    const absorbed = Math.min(target.tempHp, amount);
    target.tempHp -= absorbed;
    const damage = Math.max(0, amount - absorbed);
    target.hp = Math.max(0, target.hp - damage);
    this.emit("DamageDealt", { heroId: String(source.id), attackerId: String(source.id), heroName: source.name,
      targetId: String(target.id), targetName: target.name, damage, skillId: skill?.id, skillName: skill?.name, isCrit: critical });
    if (!target.hp && target.isAlive) {
      target.isAlive = false;
      this.emit("HeroDied", { heroId: String(target.id), heroName: target.name });
      this.endConcentration(target, "倒下");
      for (const caster of [...this.left, ...this.right]) {
        if (this.targetedBy(caster, target, "ensnaring_strike") || this.targetedBy(caster, target, "shield_of_faith")) {
          this.endConcentration(caster, `${target.name}倒下`);
        }
      }
    } else if (amount > 0 && target.concentration) {
      const dc = Math.max(10, Math.floor(amount / 2));
      const roll = this.random.integer(1, 20);
      const total = roll + target.saves.con + this.buffModifier(target, "saveDelta");
      const text = `体质豁免 ${total} / DC ${dc}`;
      if (total < dc) this.endConcentration(target, text);
      else this.emit("CombatLog", { heroId: String(target.id), text: `${target.name}维持专注 · ${text}` });
    }
    if (target.configId === 910006 && target.isAlive) {
      const phase = target.hp / target.maxHp <= 0.4 ? 3 : target.hp / target.maxHp <= 0.7 ? 2 : 1;
      if (phase > target.phase) {
        target.phase = phase;
        target.spellDC += 1;
        this.emit("CombatLog", { text: phase === 2 ? "寒霜破裂，冰魔施法加强" : "冰魔进入寒霜狂暴" });
      }
    }
  }

  private takeTurn(unit: Unit) {
    this.emit("TurnStarted", { heroId: String(unit.id), heroName: unit.name, round: this.round });
    ++unit.turnCount;
    unit.firstHit = true;
    unit.reactionReady = true;
    unit.conditions.delete("Guard");
    unit.conditions.delete("Shield");
    const commanded = this.status(unit, "Command");
    unit.conditions.delete("Command");
    unit.webbed = false;
    unit.snared = false;
    if (this.status(unit, "Burn")) this.damage(unit, unit, this.status(unit, "Burn"));
    this.resolveStartOfTurnSpells(unit);
    if (!unit.isAlive || this.status(unit, "Stun") || this.status(unit, "Frozen")) {
      this.emit("TurnSkipped", { heroId: String(unit.id), heroName: unit.name, reason: "无法行动" });
      return;
    }
    if (commanded) {
      this.emit("TurnSkipped", { heroId: String(unit.id), heroName: unit.name, reason: "命令术 · 伏地" });
      return;
    }
    for (const caster of [...this.left, ...this.right]) {
      const web = caster.concentration;
      if (!web || !("cells" in web) || !this.inCells(unit, web.cells)) continue;
      const total = this.random.integer(1, 20) + unit.saves.dex + this.buffModifier(unit, "saveDelta");
      const held = total < caster.spellDC;
      this.emit("CombatLog", { heroId: String(unit.id), skillId: web.skill.id,
        text: `${unit.name}敏捷豁免 ${total} / DC ${caster.spellDC} · ${held ? "蛛网缠足" : "挣脱蛛网"}` });
      if (held) {
        unit.webbed = true;
        break;
      }
    }
    this.castBonus(unit);
    this.grid.beginTurn(unit, this.movement(unit));
    const { skill, targets, cells, origin: blast } = this.select(unit);
    if (targets.length) {
      const cast = this.announceCast(unit, skill, targets);
      if (skill.mode === "attack") {
        this.emit("SkillTimelineFrame", {
          ...cast, op: this.reach(unit, skill) === 1 ? "attack" : "projectile", effect: skill.effect, nextFrameMs: 240,
        });
      }
      unit.cooldowns.set(skill.id, unit.turnCount + Math.max(1, skill.cooldown + this.number(unit, skill.id, "cooldownDelta")));
      if (once.has(skill.effect)) unit.charges.set(skill.id, (unit.charges.get(skill.id) ?? 0) + 1);
      if (allyHeal.has(skill.effect) || selfHeal.has(skill.effect)) {
        const formula = String(this.mod(unit, skill.id, "healDiceOverride") ?? (skill.effect === "lay_on_hands" ? "2d8" : "1d8"));
        const people = skill.effect === "healing_word" && this.number(unit, skill.id, "healLowestCount") > 1
          ? this.allies(unit).filter((ally) => this.grid.canReach(unit, ally, 6, true)).sort((a, b) => a.hp / a.maxHp - b.hp / b.maxHp)
            .slice(0, this.number(unit, skill.id, "healLowestCount")) : targets;
        for (const target of people) {
          this.heal(unit, target, this.dice(formula) + unit.level + this.dice(String(this.mod(unit, skill.id, "bonusHealDice") ?? "")));
          if (skill.effect === "healing_word" || this.mod(unit, skill.id, "clearDebuffs") || this.mod(unit, skill.id, "cleanseDebuffs")) {
            const key = harmful.find((status) => this.status(target, status));
            if (key) target.conditions.delete(key);
          }
        }
      } else if (skill.effect === "magic_missile") {
        const [target] = targets;
        if (this.status(target, "Shield") || this.castShield(target)) {
          this.emit("CombatLog", { targetId: String(target.id), text: `${target.name}的护盾挡下魔法飞弹` });
        } else {
          const damage = this.dice("3d4+3");
          const resisted = target.resistances.has("force") ? Math.floor(damage / 2) : damage;
          this.damage(unit, target, Math.max(0, resisted - (target.extra.damageReduce ?? 0) - (target.extra.spellDamageReduce ?? 0)), skill);
        }
      } else if (skill.effect === "command_spell") {
        const [target] = targets;
        const total = this.random.integer(1, 20) + target.saves.wis + this.buffModifier(target, "saveDelta");
        const failed = total < unit.spellDC;
        this.emit("CombatLog", { targetId: String(target.id),
          text: `${target.name}感知豁免 ${total} / DC ${unit.spellDC} · ${failed ? "服从命令" : "抵抗命令"}` });
        if (failed) this.apply(target, "Command", 2);
      } else if (skill.effect === "spirit_guardians") {
        this.focus(unit, skill, [unit], 3);
      } else if (blast && cells) {
        this.emit("SpellAreaHit", { skillId: skill.id, effect: skill.effect, cells, origin: blast });
        for (const target of targets) this.hit(unit, target, skill, "action", unit, blast);
      } else if (cells) {
        unit.concentration = { skill, expires: this.round + 2, cells };
        this.emit("SpellZoneCreated", { skillId: skill.id, cells });
        this.emit("CombatLog", { heroId: String(unit.id), text: `${unit.name}开始专注 · ${skill.name}` });
      } else if (protects.has(skill.effect)) {
        this.apply(unit, "Guard", 2, 2);
      } else if (skill.effect === "sanctuary_prayer") {
        this.focus(unit, skill, targets, 3);
        for (const target of targets) {
          this.emit("BuffAdded", { targetId: String(target.id), targetName: target.name, buffName: "祝福" });
          target.tempHp = Math.max(target.tempHp, this.number(unit, skill.id, "blessTempHpFlat") + (this.has(unit, 80006103) ? 3 : 0));
        }
      } else {
        let origin = area.has(skill.effect) ? targets[0] : unit;
        for (const target of targets) {
          if (!unit.isAlive) break;
          this.hit(unit, target, skill, "action", origin);
          if (skill.effect === "conductive_arc") origin = target;
        }
        if (unit.isAlive && (skill.skillType === 1 || skill.effect === "shadow_combo")) {
          const extra = Number(unit.classMods.gridBasicAttackBonus ?? 0) > 0
            || this.has(unit, 80002109) || this.has(unit, 80004103) || this.has(unit, 80003101);
          if (extra) {
            const basic = this.basic(unit);
            const target = this.targets(unit, basic)[0];
            if (target) this.hit(unit, target, basic, "extra");
          }
        }
      }
      this.emit("SkillTimelineCompleted", cast);
    }
    this.grid.endTurn(unit);
  }

  private resolveStartOfTurnSpells(unit: Unit) {
    for (const caster of this.allTargets(unit)) {
      if (!unit.isAlive) break;
      const focus = caster.concentration;
      if (focus?.skill.effect === "spirit_guardians" && this.grid.canReach(caster, unit, this.reach(caster, focus.skill), true)) {
        this.hit(caster, unit, focus.skill);
      }
      if (!unit.isAlive) break;
      const vines = this.targetedBy(caster, unit, "ensnaring_strike");
      if (!vines) continue;
      const total = this.random.integer(1, 20) + unit.saves.str + this.buffModifier(unit, "saveDelta");
      if (total >= caster.spellDC) {
        this.endConcentration(caster, `${unit.name}挣脱藤蔓 · 力量豁免 ${total} / DC ${caster.spellDC}`);
      } else {
        unit.snared = true;
        this.emit("CombatLog", { targetId: String(unit.id), text: `${unit.name}仍被藤蔓束缚 · 力量豁免 ${total} / DC ${caster.spellDC}` });
        this.damage(caster, unit, this.dice("1d6"), vines.skill);
      }
    }
  }

  private checkResult() {
    if (!this.left.some((unit) => unit.isAlive)) {
      this.result = { winner: "right", reason: "小队全员倒下" };
    } else if (!this.right.some((unit) => unit.isAlive)) {
      if (!this.waves.length) {
        this.result = { winner: "left", reason: "敌军已全部倒下" };
      } else {
        const next = this.enemyWave(this.waves.shift()!);
        for (const unit of next) if (this.grid.registerSpawn(unit)) this.right.push(unit);
        this.emit("CombatLog", { text: "敌方增援进场" });
      }
    }
  }

  tick() {
    if (!this.result) {
      while (this.order.length && !this.order[0].isAlive) this.order.shift();
      if (!this.order.length) {
        if (this.round >= 36) this.result = { winner: "draw", reason: "达到战斗回合上限" };
        else {
          ++this.round;
          for (const unit of [...this.left, ...this.right]) {
            if (unit.concentration && unit.concentration.expires <= this.round) this.endConcentration(unit, "持续时间结束");
          }
          this.fillInitiative();
        }
      }
      if (!this.result) {
        this.elapsed += 80;
        this.active = this.order.shift();
        if (this.active) this.takeTurn(this.active);
        this.checkResult();
      }
    }
    return { events: this.moves.splice(0), snapshot: this.snapshot() };
  }

  snapshot(): BattleSnapshot {
    const unitState = (unit: Unit): UnitState => {
      const heroClass = classes[unit.classId];
      const buffs = [...unit.conditions].filter(([, value]) => value.until > this.round).map(([key, value]) => ({
        buffId: Object.keys(statusNames).indexOf(key) + 1, name: statusNames[key], duration: value.until - this.round, stackCount: value.power,
      }));
      for (const caster of [...this.allies(unit), ...this.allTargets(unit)]) {
        const spell = caster.concentration;
        if (!spell || !("targets" in spell) || !spell.targets.has(unit.id)) continue;
        const name = spell.skill.effect === "sanctuary_prayer" ? "祝福" : spell.skill.name;
        const duration = spell.expires - this.round;
        const existing = buffs.find((buff) => buff.buffId === spell.skill.id);
        if (existing) existing.duration = Math.max(existing.duration, duration);
        else buffs.push({ buffId: spell.skill.id, name, duration, stackCount: 1 });
      }
      return {
        id: String(unit.id), configId: unit.configId, name: unit.name, team: unit.isLeft ? "left" : "right",
        position: unit.slot ?? 0, gridPosition: this.grid.position(unit), gridMovement: this.movement(unit),
        gridBasicAttacks: Number(unit.classMods.gridBasicAttackBonus ?? 0) > 0 ? 2 : 1,
        gridMartialArts: this.has(unit, 80003101),
        gridResistances: [...unit.resistances].flatMap((kind) => resistanceNames[kind] ?? []),
        gridSkills: unit.skills.filter((skill) => skill.mode !== "passive").map((skill) => ({
          id: skill.id, name: skill.name, kind: skill.mode === "reaction" ? 5 : skill.mode === "bonus" ? 6 : skill.skillType,
          cooldown: skill.cooldown, range: this.reach(unit, skill),
          description: skill.description,
        })),
        classId: unit.classId, className: heroClass?.role.name ?? "", classIcon: heroClass?.role.icon ?? "",
        level: unit.level, hp: unit.hp, maxHp: unit.maxHp, tempHp: unit.tempHp, speed: this.movement(unit),
        initiativeRoll: unit.initiativeRoll, initiativeMod: unit.mods.dex ?? 0, initiative: unit.initiative,
        ac: unit.ac + this.status(unit, "Guard") + this.status(unit, "Shield") + this.faithArmor(unit), hit: unit.hit, spellDC: unit.spellDC,
        saveCon: unit.saves.con, saveDex: unit.saves.dex, saveWis: unit.saves.wis,
        energy: 0, maxEnergy: 100, ultimateCharges: 0, ultimateChargesMax: 0,
        isAlive: unit.isAlive, isChanting: false, pendingSkillName: null, isConcentrating: Boolean(unit.concentration),
        concentrationSkillId: unit.concentration?.skill.id ?? null, concentrationSkillName: unit.concentration?.skill.name ?? null,
        buffs,
        actionBar: 0, actionBarMax: 1, ultimateReady: false, ultimateSkillName: "",
      };
    };
    const units = this.order.map(unitState);
    const gridGuardians = [...this.left, ...this.right].flatMap((caster) => {
      const spell = caster.concentration;
      return spell?.skill.effect === "spirit_guardians" ? this.grid.visibleCells(caster, this.reach(caster, spell.skill)) : [];
    });
    return {
      phase: this.result ? "ended" : "running", gridWalls: [...this.grid.terrain],
      gridWebs: this.webCells(), gridGuardians, round: this.round,
      activeHeroId: this.active ? String(this.active.id) : null, leftTeam: this.left.map(unitState), rightTeam: this.right.map(unitState),
      actionOrder: units.map((unit) => ({ id: unit.id, name: unit.name, team: unit.team, classId: unit.classId,
        classIcon: unit.classIcon, progress: 0, max: 1, initiative: unit.initiative, isAlive: unit.isAlive })),
      pendingCommands: 0, reserveRemaining: this.waves.reduce((sum, wave) => sum + wave.length, 0), result: this.result,
    };
  }
}
