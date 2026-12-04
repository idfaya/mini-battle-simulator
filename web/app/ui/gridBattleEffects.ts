import { resolveElementStyle, resolveElementTheme, resolveProjectileStyle } from "../render/battleEffectStyles";
import type { BattleEvent, GridPoint, UnitState } from "../types/battle";

type ScreenPoint = { x: number; y: number };
type Palette = { ring: string; trail: string; core: string };
const centered = "translate(-50%, -50%)";
const targetIds = (targets: unknown) =>
  Array.isArray(targets) ? targets.map((target) => String(target.id)) : [];
const translate = (x: number, y: number) => `translate(${x}px, ${y}px)`;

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

  private effect(kind: string, point: ScreenPoint, frames: Keyframe[], duration: number, text = "", palette?: Palette) {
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
    const animation = element.animate(frames, { duration, easing: "ease-out" });
    animation.onfinish = () => element.remove();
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
        const frames = path.map((point) => {
          const position = this.center(this.tile(point));
          return { transform: translate(position.x - end.x, position.y - end.y) };
        });
        token.animate(frames, { duration: duration(path.length === 2 ? 170 : 260), easing: "ease-in-out" });
        continue;
      }

      if (type === "SkillCastStarted") {
        this.castingTargets.set(String(payload.heroId), targetIds(payload.targets));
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
        const origin = this.center(source);
        const effect = String(payload.effect ?? "");
        const name = String(payload.skillName ?? "");
        const theme = resolveElementTheme(effect, name, caster.classId);
        const palette = resolveElementStyle(theme);
        const melee = (caster.classId >= 1 && caster.classId <= 4) || caster.classId === 10;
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
            const arc = Math.min(style.arcHeight, Math.hypot(dx, dy) / 5);
            this.effect(style.kind, origin, [
              { transform: `${centered} rotate(${angle}rad)` },
              { offset: .45, transform: `${centered} ${translate(dx * .45, dy * .45 - arc)} rotate(${angle}rad)` },
              { transform: `${centered} ${translate(dx, dy)} rotate(${angle}rad)` },
            ], next, "", { ring: style.glow, trail: style.trail, core: style.core });
          } else if (strike && melee) {
            source.querySelector(".grid-token")?.animate([
              { transform: translate(dx * .09, dy * .09) },
              { offset: .21, transform: translate(dx * .68, dy * .68) },
              { transform: translate(0, 0) },
            ], { duration: duration(270), easing: "ease-out" });
            this.effect(theme === "slash" ? "slash" : "clash", end, [
              { opacity: .95, transform: `${centered} rotate(${angle + .8}rad) scale(.45)` },
              { offset: .28, opacity: 1 },
              { opacity: 0, transform: `${centered} rotate(${angle + .8}rad) scale(1.5)` },
            ], duration(235), "", palette);
          }
        }
        continue;
      }

      const damage = type === "DamageDealt" ? Number(payload.damage) || 0 : 0;
      const healing = type === "HealReceived" ? Number(payload.healAmount) || 0 : 0;
      const miss = type === "Miss" || type === "Dodge";
      if (damage <= 0 && healing <= 0 && !miss) continue;
      const tile = tileFor(find(payload.targetId ?? payload.heroId));
      if (!tile) continue;
      const impact = this.center(tile);
      const kind = healing > 0 ? "healing" : damage > 0 ? (payload.isCrit ? "critical" : "damage") : "miss";
      const number = healing > 0 ? `+${healing}` : damage > 0 ? `−${damage}` : "未命中";
      if (!reduced && damage > 0) {
        tile.querySelector(".grid-emblem")?.animate([
          { filter: "brightness(2.5)", transform: "scale(.76)" },
          { offset: .38, transform: "scale(1.09)" },
          { filter: "brightness(1)", transform: "scale(1)" },
        ], { duration: duration(270), easing: "ease-out" });
        this.pulse(payload.isCrit ? "crit-impact" : "impact", impact, duration(275));
      } else if (!reduced && healing > 0) {
        this.pulse("support", impact, duration(540));
      }
      this.effect(kind, impact, reduced ? [{ opacity: 1 }, { opacity: 1 }] : [
        { opacity: 1, transform: "translate(-50%, -80%) scale(1.2)" },
        { offset: .65, opacity: 1, transform: "translate(-50%, -145%) scale(1)" },
        { opacity: 0, transform: "translate(-50%, -190%) scale(.95)" },
      ], duration(720), number);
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
