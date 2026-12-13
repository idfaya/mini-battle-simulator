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
type Status = "Bless" | "Guard" | "Burn" | "Frost" | "Frozen" | "Stun" | "Mark" | "Blind" | "Vulnerable" | "Rage";
const statusNames: Record<Status, string> = {
  Bless: "祝福", Guard: "护卫", Burn: "燃烧", Frost: "寒霜", Frozen: "冻结", Stun: "震慑", Mark: "印记",
  Blind: "目盲", Vulnerable: "易伤", Rage: "狂暴",
};
type Unit = GridUnit & {
  name: string; configId: number; classId: number; level: number; maxHp: number; mods: AbilityModifiers;
  ac: number; hit: number; spellAttack: number; spellDC: number; saves: Record<"con" | "dex" | "wis", number>;
  extra: EffectParams; resistances: Set<string>; skills: SkillSpec[]; skillMods: Map<number, Record<string, Mod>>;
  classMods: Record<string, Mod>; conditions: Map<Status, { until: number; power: number }>;
  cooldowns: Map<number, number>; initiativeRoll: number; initiative: number; turnCount: number;
  tempHp: number; charges: Map<number, number>; type?: number; phase: number; firstHit: boolean;
};

const fire = new Set(["fire_bolt", "ash_burst", "flame_storm"]);
const cold = new Set(["frost_ray", "freezing_nova", "blizzard"]);
const lightning = new Set(["thunder_chain", "thunderstorm"]);
const savingThrows: Record<string, "con" | "dex" | "wis" | undefined> = {
  cleric_basic_spell: "dex", turn_undead: "wis", ash_burst: "dex", flame_storm: "dex",
  freezing_nova: "con", blizzard: "con", thunder_chain: "dex", thunderstorm: "dex",
};
const area = new Set(["ash_burst", "flame_storm", "freezing_nova", "blizzard", "thunderstorm", "arrow_rain", "turn_undead"]);
const once = new Set(["lay_on_hands", "harmonize", "arrow_rain", "second_wind_action"]);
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
      melee: classes[classId]?.role.isMelee ?? false, mods, extra, resistances,
      ac: (enemy ? Math.max(10, 10 + (mods.dex ?? 0) + enemy.AcBonus) : armorClass(classId, mods))
        + (extra.acDelta ?? 0) + passivesAc,
      hit: Math.max(0, proficiency + attackModifier(classId, mods) + combatPacing.attackRollBonus + (extra.rounds ? 0 : extra.hitDelta ?? 0)),
      spellAttack: Math.max(0, proficiency + spellModifier(classId, mods) + combatPacing.attackRollBonus + (extra.spellAttackDelta ?? 0)),
      spellDC: Math.max(10, 8 + proficiency + spellModifier(classId, mods) + combatPacing.spellDCBonus + (extra.spellDCDelta ?? 0)),
      saves: Object.fromEntries((["con", "dex", "wis"] as const).map((key) => [
        key, Math.max(0, (mods[key] ?? 0) + (saveProficient(classId, key) ? proficiency : 0)) + (extra.rounds ? 0 : extra.saveDelta ?? 0),
      ])) as Unit["saves"],
      skills: ids.flatMap((skillId) => skills[skillId] ?? []), skillMods, classMods,
      conditions: new Map(), cooldowns: new Map(), charges: new Map(), initiativeRoll,
      initiative: initiativeRoll + (mods.dex ?? 0), turnCount: 0, tempHp: extra.tempHp ?? 0,
      type: enemy?.MonsterType, phase: 1, firstHit: true,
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

  private apply(unit: Unit, status: Status, duration: number, power = 1) {
    if (!unit.isAlive) return;
    unit.conditions.set(status, { until: this.round + Math.max(1, duration), power });
    this.emit("BuffAdded", { targetId: String(unit.id), targetName: unit.name, buffName: statusNames[status] });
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
    if (this.grid.holdsPosition(unit)) return 0;
    const steps = 2 + Number(unit.classMods.gridMovementBonus ?? 0);
    return this.status(unit, "Frost") ? Math.max(1, Math.floor(steps / 2)) : steps;
  }

  private announceMove(unit: Unit, move?: GridMove) {
    if (move) this.emit("GridUnitMoved", { heroId: String(unit.id), heroName: unit.name, ...move });
  }

  private basic(unit: Unit) { return unit.skills.find((skill) => skill.skillType === 1)!; }
  private reach(unit: Unit, skill: SkillSpec) { return skill.range ?? (skill.mode === "attack" ? this.grid.basicRange(unit) : 6); }
  private healingTarget(unit: Unit, skill: SkillSpec) {
    return this.allies(unit).filter((ally) => this.grid.canReach(unit, ally, this.reach(unit, skill), true)
      && ally.hp < ally.maxHp).sort((a, b) => a.hp / a.maxHp - b.hp / b.maxHp || a.id - b.id)[0];
  }

  private select(unit: Unit) {
    const basic = this.basic(unit);
    const available = unit.skills.filter((skill) => skill.skillType !== 1 && skill.mode !== "passive"
      && (unit.cooldowns.get(skill.id) ?? 0) <= unit.turnCount
      && (!once.has(skill.effect) || (unit.charges.get(skill.id) ?? 0) < (1 + this.number(unit, skill.id, "secondWindCharges"))));
    for (const skill of available) {
      if (allyHeal.has(skill.effect)) {
        const candidate = this.healingTarget(unit, skill);
        if (candidate && candidate.hp / candidate.maxHp < 0.7) return { skill, targets: [candidate] };
      }
      if (selfHeal.has(skill.effect) && unit.hp / unit.maxHp < 0.6) return { skill, targets: [unit] };
    }
    for (const skill of available) {
      if (skill.effect === "sanctuary_prayer" && this.allies(unit).some((ally) => ally !== unit && !this.status(ally, "Bless"))) {
        return { skill, targets: this.allies(unit).filter((ally) => this.grid.canReach(unit, ally, 6, true)).slice(0, 3) };
      }
      if (protects.has(skill.effect) && !this.status(unit, "Guard") && this.allies(unit).length > 1
        && this.grid.enemyTargets(unit, true, 2)?.length) return { skill, targets: [unit] };
      if (skill.mode !== "attack") continue;
      const targets = this.targets(unit, skill);
      if (targets.length) return { skill, targets };
      if (skill.effect === "shadow_combo") {
        const targets = this.allTargets(unit).filter((enemy) => this.grid.approach(unit, enemy, 3));
        if (targets.length) {
          this.announceMove(unit, this.grid.approach(unit, targets[0], 3, true));
          return { skill, targets: targets.slice(0, 1) };
        }
      }
    }
    if (!this.targets(unit, basic).length) {
      this.announceMove(unit, this.grid.moveTowardEnemy(unit, this.reach(unit, basic), false, this.movement(unit)));
    }
    return { skill: basic, targets: this.targets(unit, basic) };
  }

  private allTargets(unit: Unit) { return (unit.isLeft ? this.right : this.left).filter((enemy) => enemy.isAlive); }

  private targets(unit: Unit, skill: SkillSpec): Unit[] {
    const ignores = Boolean(this.mod(unit, skill.id, "ignoreFrontProtection")) || area.has(skill.effect);
    const reachable = this.grid.enemyTargets(unit, ignores, this.reach(unit, skill)) ?? [];
    if (skill.effect === "turn_undead") return reachable.filter((other) => [910004, 910013, 910015].includes(other.configId)).slice(0, 3);
    if (this.mod(unit, skill.id, "prioritizeMarkedTargets")) {
      reachable.sort((a, b) => this.status(b, "Mark") - this.status(a, "Mark"));
    }
    if (!reachable.length) return [];
    const [first] = reachable;
    if (skill.effect === "thunder_chain") {
      const chain = [first];
      const limit = Math.max(1, 3 + this.number(unit, skill.id, "chainCountDelta"));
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

  private hit(unit: Unit, target: Unit, skill: SkillSpec, followup = false) {
    if (!target.isAlive) return;
    const effect = skill.effect;
    const save = savingThrows[effect];
    const damageKind = fire.has(effect) ? "fire" : cold.has(effect) ? "cold" : lightning.has(effect) ? "lightning"
      : (effect === "eldritch_blast" || skill.kind === "spell" || effect === "cleric_basic_spell") ? "spell" : "physical";
    if (damageKind === "physical" && !followup) {
      const protector = this.allies(target).find((ally) => ally !== target && this.status(ally, "Guard")
        && this.grid.canReach(ally, target, 2, true)
        && (this.reach(unit, skill) <= 1 || this.mod(ally, 80002005, "guardExtendsToRanged")));
      if (protector) target = protector;
    }

    const threatened = this.reach(unit, skill) > 1 && this.grid.enemyTargets(unit, false, 1)?.some((other) =>
      !this.status(other, "Stun") && !this.status(other, "Frozen"));
    const roll = this.random.integer(1, 20);
    const blind = this.status(unit, "Blind") || threatened;
    const attackRoll = blind && !save ? Math.min(roll, this.random.integer(1, 20)) : roll;
    const bless = this.status(unit, "Bless") + (this.round <= (unit.extra.rounds ?? 0) ? unit.extra.hitDelta ?? 0 : 0);
    const targetBless = this.status(target, "Bless") + (this.round <= (target.extra.rounds ?? 0) ? target.extra.saveDelta ?? 0 : 0);
    const critical = !save && (attackRoll >= 20 + this.number(unit, skill.id, "critThresholdDelta")
      || (Boolean(this.mod(unit, skill.id, "autoCritOnIncapacitated")) && Boolean(this.status(target, "Frozen") || this.status(target, "Stun"))));
    const avoided = save ? roll + target.saves[save] + targetBless >= unit.spellDC
      : !critical && (attackRoll === 1 || attackRoll + (damageKind === "physical" ? unit.hit : unit.spellAttack) + bless
        + (this.status(target, "Frost") ? this.number(unit, skill.id, "vsFrostBonusHit") : 0)
        < target.ac + this.status(target, "Guard") - this.status(target, "Vulnerable"));
    if (avoided && (!save || effect === "cleric_basic_spell" || effect === "turn_undead"
      || this.mod(target, 80001108, "evasion"))) {
      this.emit("Miss", { heroId: String(unit.id), targetId: String(target.id), targetName: target.name });
      if (!followup && this.has(target, 80002104) && this.grid.canReach(target, unit, 1)) {
        this.hit(target, unit, this.basic(target), true);
      }
      return;
    }

    const baseDice = String(this.mod(unit, skill.id, "weaponDiceOverride") ?? (skill.dice || classes[unit.classId]?.weapon?.weaponDice || "1d6"));
    let damage = this.dice(baseDice, critical) + (damageKind === "physical"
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
    if (followup) damage += addDice(80002109, "extraAttackBonusDice") + addDice(80004103, "extraAttackBonusDice");
    if (this.status(unit, "Rage")) damage += 2;
    if (avoided || target.resistances.has(damageKind)) damage = Math.floor(damage / 2);
    if (this.has(target, 80001108) && target.firstHit) damage = Math.floor(damage / 2);
    if (this.mod(target, 80001108, "flawlessFirstHitImmune") && target.firstHit) damage = 0;
    target.firstHit = false;
    damage = Math.max(0, damage - (target.extra.damageReduce ?? 0)
      - (damageKind === "physical" ? 0 : target.extra.spellDamageReduce ?? 0));
    this.damage(unit, target, damage, skill, critical);
    if (avoided) return;
    if (fire.has(effect) && (this.has(unit, 80007002) || effect !== "fire_bolt")) {
      this.apply(target, "Burn", 2 + this.number(unit, skill.id, "dotDurationDelta"), 2);
    }
    if (cold.has(effect)) this.apply(target, effect === "freezing_nova" ? "Frozen" : "Frost", 2);
    if (effect === "open_hand_strike" || effect === "turn_undead" || this.mod(unit, skill.id, "addDaze")) this.apply(target, "Stun", 2);
    if (effect === "snare_shot") this.apply(target, "Frost", 2);
    if (effect === "cunning_strike" || effect === "shadow_combo") this.apply(target, "Vulnerable", 2, 2);
    if (this.mod(unit, skill.id, "addBlind")) this.apply(target, "Blind", 2);
    if (effect === "shadow_shot" || this.has(unit, 80005101) || this.has(unit, 80009002)) this.apply(target, "Mark", 2);
    if (effect === "barbarian_heavy_strike" || this.has(unit, 80010101)) this.apply(unit, "Rage", 2 + this.number(unit, skill.id, "rageDurationDelta"));
    if (!target.isAlive) this.heal(unit, unit, addDice(skill.id, "onKillHealDice"));
    if (!followup && target.isAlive && this.status(target, "Guard") && this.has(target, 80002105)
      && this.grid.canReach(target, unit, 1)) this.hit(target, unit, this.basic(target), true);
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
    if (this.status(unit, "Burn")) this.damage(unit, unit, this.status(unit, "Burn"));
    if (!unit.isAlive || this.status(unit, "Stun") || this.status(unit, "Frozen")) {
      this.emit("TurnSkipped", { heroId: String(unit.id), heroName: unit.name, reason: "无法行动" });
      return;
    }
    this.grid.beginTurn(unit, this.movement(unit));
    const { skill, targets } = this.select(unit);
    if (targets.length) {
      const cast = { heroId: String(unit.id), heroName: unit.name, skillId: skill.id, skillName: skill.name,
        skillType: skill.skillType, targets: targets.map((target) => ({ id: String(target.id), name: target.name })) };
      this.emit("SkillCastStarted", cast);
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
      } else if (protects.has(skill.effect)) {
        this.apply(unit, "Guard", 2, 2);
      } else if (skill.effect === "sanctuary_prayer") {
        for (const target of targets) {
          this.apply(target, "Bless", 2);
          target.tempHp = Math.max(target.tempHp, this.number(unit, skill.id, "blessTempHpFlat") + (this.has(unit, 80006103) ? 3 : 0));
        }
      } else {
        for (const target of targets) {
          if (!unit.isAlive) break;
          this.hit(unit, target, skill);
        }
        if (unit.isAlive && (skill.skillType === 1 || skill.effect === "shadow_combo")) {
          const extra = Number(unit.classMods.gridBasicAttackBonus ?? 0) > 0
            || this.has(unit, 80002109) || this.has(unit, 80004103) || this.has(unit, 80003101);
          if (extra) {
            const basic = this.basic(unit);
            const target = this.targets(unit, basic)[0];
            if (target) this.hit(unit, target, basic, true);
          }
        }
      }
      this.emit("SkillTimelineCompleted", cast);
    }
    this.grid.endTurn(unit);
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
        else { ++this.round; this.fillInitiative(); }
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
      return {
        id: String(unit.id), configId: unit.configId, name: unit.name, team: unit.isLeft ? "left" : "right",
        position: unit.slot ?? 0, gridPosition: this.grid.position(unit), gridMovement: this.movement(unit),
        gridBasicAttacks: Number(unit.classMods.gridBasicAttackBonus ?? 0) > 0 ? 2 : 1,
        gridMartialArts: this.has(unit, 80003101),
        gridSkills: unit.skills.filter((skill) => skill.mode !== "passive").map((skill) => ({
          id: skill.id, name: skill.name, kind: skill.skillType, cooldown: skill.cooldown, range: this.reach(unit, skill),
        })),
        classId: unit.classId, className: heroClass?.role.name ?? "", classIcon: heroClass?.role.icon ?? "",
        level: unit.level, hp: unit.hp, maxHp: unit.maxHp, tempHp: unit.tempHp, speed: this.movement(unit),
        initiativeRoll: unit.initiativeRoll, initiativeMod: unit.mods.dex ?? 0, initiative: unit.initiative,
        ac: unit.ac + this.status(unit, "Guard"), hit: unit.hit, spellDC: unit.spellDC,
        saveCon: unit.saves.con, saveDex: unit.saves.dex, saveWis: unit.saves.wis,
        energy: 0, maxEnergy: 100, ultimateCharges: 0, ultimateChargesMax: 0,
        isAlive: unit.isAlive, isChanting: false, pendingSkillName: null, isConcentrating: false,
        concentrationSkillId: null, concentrationSkillName: null,
        buffs: [...unit.conditions].filter(([, value]) => value.until > this.round).map(([key, value]) => ({
          buffId: Object.keys(statusNames).indexOf(key) + 1, name: statusNames[key], duration: value.until - this.round, stackCount: value.power,
        })),
        actionBar: 0, actionBarMax: 1, ultimateReady: false, ultimateSkillName: "",
      };
    };
    const units = this.order.map(unitState);
    return {
      phase: this.result ? "ended" : "running", gridWalls: [...this.grid.terrain], round: this.round,
      activeHeroId: this.active ? String(this.active.id) : null, leftTeam: this.left.map(unitState), rightTeam: this.right.map(unitState),
      actionOrder: units.map((unit) => ({ id: unit.id, name: unit.name, team: unit.team, classId: unit.classId,
        classIcon: unit.classIcon, progress: 0, max: 1, initiative: unit.initiative, isAlive: unit.isAlive })),
      pendingCommands: 0, reserveRemaining: this.waves.reduce((sum, wave) => sum + wave.length, 0), result: this.result,
    };
  }
}
