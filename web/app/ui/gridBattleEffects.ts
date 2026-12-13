import { resolveElementStyle, resolveElementTheme, resolveProjectileStyle } from "../render/battleEffectStyles";
import type { BattleEvent, GridPoint, UnitState } from "../types/battle";

type ScreenPoint = { x: number; y: number };
type Palette = { ring: string; trail: string; core: string };
const centered = "translate(-50%, -50%)";
const normalAttackSkillType = 1;
const defenseLabels = { Miss: "未命中", Dodge: "闪避", Block: "格挡" } as const;
const targetIds = (targets: unknown) =>
  Array.isArray(targets) ? targets.map((target) => String(target.id)) : [];
const translate = (x: number, y: number) => `translate(${x}px, ${y}px)`;

type WeaponPose = [progress: number, reach: number, angle: number, lift: number, scale: number];
type WeaponMotion = {
  duration: number;
  contact: number;
  lunge: number;
  poses: WeaponPose[];
};

const weaponMotions = {
  sword: {
    duration: 370, contact: .46, lunge: .32,
    poses: [[0, .10, -1.35, 0, .86], [.23, .16, -1.38, 0, 1], [.46, .54, 0, 0, 1.1],
      [.72, .51, 1.15, 0, 1], [1, .27, 1.48, 0, .9]],
  },
  dagger: {
    duration: 225, contact: .34, lunge: .48,
    poses: [[0, .08, 0, 0, .9], [.16, -.12, -.13, 0, 1], [.34, .74, 0, 0, 1.04],
      [.52, .60, .04, 0, 1], [1, .13, .12, 0, .85]],
  },
  axe: {
    duration: 510, contact: .57, lunge: .26,
    poses: [[0, .03, -1.1, -2, .95], [.35, .08, -1.93, -22, 1.13], [.57, .53, 0, 0, 1.19],
      [.76, .58, .84, 7, 1.06], [1, .37, 1.03, 3, .94]],
  },
  fist: {
    duration: 195, contact: .31, lunge: .51,
    poses: [[0, .08, 0, 0, .85], [.14, -.10, 0, 0, .9], [.31, .81, 0, 0, 1.12],
      [.44, .69, 0, 0, 1], [1, .10, 0, 0, .86]],
  },
} satisfies Record<string, WeaponMotion>;

type Weapon = keyof typeof weaponMotions;

const meleeSkill = (unit: UnitState, id: unknown) => Array.isArray(unit.gridSkills)
  && unit.gridSkills.some((skill) => skill.id === Number(id) && skill.range === 1);
const weaponFor = (unit: UnitState): Weapon =>
  unit.classId === 10 ? "axe" : unit.classId === 3 ? "fist" : unit.classId === 1 ? "dagger" : "sword";

export class GridBattleEffects {
  private reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  private castingTargets = new Map<string, string[]>();
  private aliveByUnit = new Map<string, boolean>();

  constructor(private layer: HTMLElement, private tiles: HTMLButtonElement[]) {}

  clear() {
    this.layer.replaceChildren();
    this.castingTargets.clear();
    this.aliveByUnit.clear();
    for (const tile of this.tiles) {
      tile.querySelector(".grid-token")?.getAnimations({ subtree: true }).forEach((animation) => animation.cancel());
    }
  }

  setPaused(paused: boolean) {
    const animate = (animation: Animation) => paused ? animation.pause() : animation.play();
    this.layer.getAnimations({ subtree: true }).forEach(animate);
    for (const tile of this.tiles) {
      tile.querySelector(".grid-token")?.getAnimations({ subtree: true }).forEach(animate);
    }
  }

  private tile(point: GridPoint) {
    return this.tiles[(point.y - 1) * 8 + point.x - 1];
  }

  private center(tile: HTMLButtonElement): ScreenPoint {
    const board = this.layer.getBoundingClientRect();
    const rect = tile.getBoundingClientRect();
    return { x: rect.left + rect.width / 2 - board.left, y: rect.top + rect.height / 2 - board.top };
  }

  private effect(kind: string, point: ScreenPoint, frames: Keyframe[], duration: number, text = "", palette?: Palette, easing = "ease-out") {
    const element = document.createElement("span");
    element.className = "grid-effect";
    element.dataset.effect = kind;
    element.textContent = text;
    element.style.left = `${point.x}px`;
    element.style.top = `${point.y}px`;
    if (palette) {
      element.style.setProperty("--effect-core", palette.core);
      element.style.setProperty("--effect-ring", palette.ring);
      element.style.setProperty("--effect-trail", palette.trail);
    }
    this.layer.append(element);
    const animation = element.animate(frames, { duration, easing });
    animation.onfinish = () => element.remove();
    return element;
  }

  private showSkillName(tile: HTMLButtonElement, unit: UnitState, name: string, passive: boolean, reduced: boolean, speed: number) {
    if (!this.layer.clientWidth) return;
    const kind = passive ? "passive-name" : "skill-name";
    this.layer.querySelector(`[data-effect="${kind}"][data-caster="${CSS.escape(unit.id)}"]`)?.remove();

    const origin = this.center(tile);
    const palette = resolveElementStyle(resolveElementTheme("", name, unit.classId));
    const rise = "translate(-50%, -100%)";
    const label = this.effect(kind, origin, reduced ? [{ opacity: 1 }, { opacity: 1 }] : [
      { opacity: .9, transform: `${rise} translateY(2px)` },
      { offset: .18, opacity: 1, transform: rise },
      { offset: .76, opacity: 1, transform: `${rise} translateY(-4px)` },
      { opacity: 0, transform: `${rise} translateY(-7px)` },
    ], speed === 1 ? 1100 : 850, name, palette);
    label.dataset.caster = unit.id;
    const half = label.offsetWidth / 2 + 4;
    const x = Math.max(half, Math.min(this.layer.clientWidth - half, origin.x));
    let y = Math.max(label.offsetHeight + 10, origin.y - tile.offsetHeight / 2 - 2);
    // Keep a cast and a nearby passive readable when their popups share a row.
    const skillLabels = [...this.layer.querySelectorAll<HTMLElement>(".grid-effect:is([data-effect='skill-name'], [data-effect='passive-name'])")];
    for (const other of skillLabels) {
      if (other === label || Math.abs(x - other.offsetLeft) >= half + other.offsetWidth / 2
        || Math.abs(y - other.offsetTop) >= label.offsetHeight + 6) continue;
      const above = other.offsetTop - other.offsetHeight - 5;
      if (above >= label.offsetHeight + 10) y = above;
      else if (y + label.offsetHeight + 7 < this.layer.clientHeight - 3) y += label.offsetHeight + 7;
    }
    label.style.left = `${x}px`;
    label.style.top = `${y}px`;
  }

  private swingWeapon(unit: UnitState, source: HTMLButtonElement, origin: ScreenPoint, target: ScreenPoint, speed: number, palette: Palette) {
    const weapon = weaponFor(unit);
    const motion = weaponMotions[weapon];
    const dx = target.x - origin.x;
    const dy = target.y - origin.y;
    const angle = Math.atan2(dy, dx);
    const duration = speed === 1 ? motion.duration : Math.round(motion.duration * .7);
    const frames = motion.poses.map(([offset, reach, rotation, lift, scale]) => ({
      offset,
      transform: `${centered} ${translate(dx * reach, dy * reach + lift)} rotate(${angle + rotation}rad) scale(${scale})`,
      opacity: offset === 1 ? 0 : 1,
    }));
    this.effect("weapon", origin, frames, duration, "", palette, "linear").dataset.weapon = weapon;
    source.querySelector(".grid-token")?.animate([
      { transform: translate(0, 0) },
      { offset: motion.contact, transform: translate(dx * motion.lunge, dy * motion.lunge) },
      { transform: translate(0, 0) },
    ], { duration, easing: "linear" });
  }

  private weaponImpact(weapon: Weapon, origin: ScreenPoint, target: ScreenPoint, ms: number, palette: Palette) {
    const angle = Math.atan2(target.y - origin.y, target.x - origin.x);
    const rotation = weapon === "axe" ? angle + Math.PI / 2 : angle;
    const pose = (scale: number) => `${centered} rotate(${rotation}rad) scale(${scale})`;
    this.effect("weapon-impact", target, [
      { transform: pose(.48), opacity: .95 },
      { offset: .31, transform: pose(1), opacity: 1 },
      { transform: pose(1.35), opacity: 0 },
    ], ms, "", palette).dataset.impactWeapon = weapon;
  }

  private pulse(kind: string, location: ScreenPoint, duration: number, palette?: Palette) {
    this.effect(kind, location, [
      { opacity: .85, transform: `${centered} scale(.48)` },
      { offset: .25, opacity: .95 },
      { opacity: 0, transform: `${centered} scale(1.65)` },
    ], duration, "", palette);
  }

  play(events: BattleEvent[], units: UnitState[], speed: number) {
    const duration = (ms: number) => speed === 1 ? ms : ms * .55;
    const timelineDuration = (ms: number) => Math.max(65, ms * (65 / 80) / speed);
    const find = (id: unknown) => units.find((unit) => unit.id === String(id));
    const tileFor = (unit: UnitState | undefined) => unit?.gridPosition && this.tile(unit.gridPosition);
    const reduced = this.reducedMotion.matches;

    for (const { type, payload } of events) {
      if (type === "GridUnitMoved") {
        const path = [payload.from as GridPoint, ...(payload.path as GridPoint[])];
        const destination = this.tile(path[path.length - 1]);
        const token = destination?.querySelector(".grid-token");
        if (!token || reduced) continue;
        const end = this.center(destination);
        if (payload.teleport) {
          const palette = resolveElementStyle("ice");
          this.pulse("charge", this.center(this.tile(path[0])), duration(260), palette);
          this.pulse("charge", end, duration(260), palette);
          continue;
        }
        const frames = path.map((point) => {
          const position = this.center(this.tile(point));
          return { transform: translate(position.x - end.x, position.y - end.y) };
        });
        token.animate(frames, { duration: duration(path.length === 2 ? 170 : 260), easing: "ease-in-out" });
        continue;
      }

      if (type === "SpellAreaHit" && Array.isArray(payload.cells) && !reduced) {
        const palette = resolveElementStyle("fire");
        for (const point of payload.cells as GridPoint[]) {
          this.pulse("charge", this.center(this.tile(point)), timelineDuration(330), palette);
        }
        continue;
      }

      if (type === "SkillCastStarted" || type === "PassiveSkillTriggered") {
        const passive = type === "PassiveSkillTriggered";
        if (!passive) {
          this.castingTargets.set(String(payload.heroId), targetIds(payload.targets));
          if (payload.skillType === normalAttackSkillType) continue;
        }
        const caster = find(payload.heroId);
        const tile = tileFor(caster);
        const name = typeof payload.skillName === "string" ? payload.skillName.trim() : "";
        if (caster && tile && name) this.showSkillName(tile, caster, name, passive, reduced, speed);
        continue;
      }

      if (type === "SkillTimelineCompleted") {
        this.castingTargets.delete(String(payload.heroId));
        continue;
      }

      if (type === "SkillTimelineFrame") {
        if (reduced) continue;
        const caster = find(payload.heroId);
        const source = tileFor(caster);
        if (!source || !caster) continue;
        let origin = this.center(source);
        const effect = String(payload.effect ?? "");
        const name = String(payload.skillName ?? "");
        const theme = resolveElementTheme(effect, name, caster.classId);
        const palette = resolveElementStyle(theme);
        const melee = meleeSkill(caster, payload.skillId);
        const op = String(payload.op);
        const next = timelineDuration(Number(payload.nextFrameMs) || 280);
        const explicitTargets = targetIds(payload.targets);
        const targets = explicitTargets.length > 0 ? explicitTargets : op === "cast"
          ? this.castingTargets.get(caster.id) ?? []
          : [];

        if (op === "cast") {
          this.pulse("charge", origin, next, palette);
          const target = find(targets[0]);
          const targetTile = tileFor(target);
          if (melee && targetTile && target?.team !== caster.team) {
            const end = this.center(targetTile);
            source.querySelector(".grid-emblem")?.animate([
              { transform: translate(0, 0) },
              { offset: .65, transform: translate((origin.x - end.x) * .16, (origin.y - end.y) * .16) },
              { transform: translate(0, 0) },
            ], { duration: next, easing: "ease-in-out" });
          }
          continue;
        }

        const strike = op === "attack" || op === "damage" || op === "chain_damage"
          || (op === "effect" && /(?:^|_)execute\b/i.test(effect));
        let swung = false;
        for (const targetId of targets) {
          const defender = find(targetId);
          const tile = tileFor(defender);
          if (!tile || !defender || defender.team === caster.team) continue;
          const end = this.center(tile);
          const dx = end.x - origin.x;
          const dy = end.y - origin.y;
          const angle = Math.atan2(dy, dx);
          if (op === "projectile") {
            const style = resolveProjectileStyle(effect, name, caster.classId);
            if (effect === "magic_missile") {
              for (const arc of [-16, 0, 16]) {
                this.effect("orb", origin, [
                  { transform: centered },
                  { offset: .5, transform: `${centered} ${translate(dx * .5 - arc * Math.sin(angle), dy * .5 + arc * Math.cos(angle))}` },
                  { transform: `${centered} ${translate(dx, dy)}` },
                ], next, "", { ring: "#b3a4fb", trail: "#9b86ef", core: "#f0ebff" });
              }
              continue;
            }
            const arc = Math.min(style.arcHeight, Math.hypot(dx, dy) / 5);
            this.effect(style.kind, origin, [
              { transform: `${centered} rotate(${angle}rad)` },
              { offset: .45, transform: `${centered} ${translate(dx * .45, dy * .45 - arc)} rotate(${angle}rad)` },
              { transform: `${centered} ${translate(dx, dy)} rotate(${angle}rad)` },
            ], next, "", { ring: style.glow, trail: style.trail, core: style.core });
            if (effect === "conductive_arc") origin = end;
          } else if (strike && melee && !swung) {
            this.swingWeapon(caster, source, origin, end, speed, palette);
            swung = true;
          }
        }
        continue;
      }

      const damage = type === "DamageDealt" ? Number(payload.damage) || 0 : 0;
      const healing = type === "HealReceived" ? Number(payload.healAmount) || 0 : 0;
      const blocked = type === "DamageDealt" && payload.isBlocked === true;
      const defense = type === "Miss" || type === "Dodge" || type === "Block" ? type
        : blocked ? "Block" : null;
      if (damage <= 0 && healing <= 0 && !defense) continue;
      const target = find(payload.targetId ?? payload.heroId);
      const tile = tileFor(target);
      if (!target || !tile || !this.layer.clientWidth) continue;
      const impact = this.center(tile);
      const critical = damage > 0 && payload.isCrit === true;
      const kind = defense ? defense.toLowerCase() : healing > 0 ? "healing" : critical ? "critical" : "damage";
      const number = healing > 0 ? `+${healing}` : damage > 0 ? `−${damage}` : "";
      const prefix = defense ? defenseLabels[defense] : critical ? "暴击" : "";
      const feedback = [prefix, number].filter(Boolean).join(" ");
      if (!reduced && damage > 0) {
        tile.querySelector(".grid-emblem")?.animate([
          { filter: "brightness(2.5)", transform: "scale(.76)" },
          { offset: .38, transform: "scale(1.09)" },
          { filter: "brightness(1)", transform: "scale(1)" },
        ], { duration: duration(270), easing: "ease-out" });
        const attacker = find(payload.attackerId);
        const source = tileFor(attacker);
        if (attacker && source && attacker.team !== target.team && meleeSkill(attacker, payload.skillId)) {
          const weapon = weaponFor(attacker);
          const palette = resolveElementStyle(resolveElementTheme("", String(payload.skillName ?? ""), attacker.classId));
          this.weaponImpact(weapon, this.center(source), impact, duration(weapon === "axe" ? 390 : 290), palette);
        } else if (!critical || blocked) {
          this.pulse("impact", impact, duration(275));
        }
        if (critical && !blocked) this.pulse("crit-impact", impact, duration(275));
      } else if (!reduced && healing > 0) {
        this.pulse("support", impact, duration(540));
      }
      const recent = this.layer.querySelectorAll(`[data-feedback-target="${CSS.escape(target.id)}"]`).length;
      const offset = recent % 3;
      const position = {
        x: impact.x + (offset === 1 ? -8 : offset === 2 ? 8 : 0),
        y: impact.y + (offset ? 11 : 0),
      };
      const label = this.effect(kind, position, reduced ? [{ opacity: 1 }, { opacity: 1 }] : [
        { opacity: 1, transform: "translate(-50%, -75%)" },
        { offset: .68, opacity: 1, transform: "translate(-50%, -100%) translateY(-4px)" },
        { opacity: 0, transform: "translate(-50%, -100%) translateY(-10px)" },
      ], speed === 1 ? 800 : 620, feedback);
      label.dataset.feedbackTarget = target.id;
      const half = label.offsetWidth / 2 + 3;
      label.style.left = `${Math.max(half, Math.min(this.layer.clientWidth - half, position.x))}px`;
    }

    for (const unit of units) {
      const wasAlive = this.aliveByUnit.get(unit.id);
      this.aliveByUnit.set(unit.id, unit.isAlive);
      if (reduced || !wasAlive || unit.isAlive) continue;
      const tile = tileFor(unit);
      if (!tile) continue;
      tile.querySelector(".grid-token")?.animate([
        { opacity: 1, transform: "scale(1.05)" },
        { opacity: .4, transform: "translateY(4px) rotate(9deg) scale(.82)" },
        { opacity: .4, transform: "scale(1)" },
      ], { duration: duration(470) });
      this.pulse("defeat", this.center(tile), duration(400));
    }
  }
}
