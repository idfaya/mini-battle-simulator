import type { RoomSide } from "../types/battle";
import type { DungeonRoom } from "./dungeon";
import type { GridLayout } from "./grid";
import { data, enemies, type BattleProfile } from "./content";
import rules from "./expeditionRules.json";
import { SeededRandom } from "./rng";

export type Encounter = { waves: number[][]; layout: GridLayout; profile: BattleProfile; bossId?: number };
const list = (a?: number[]) => Array.isArray(a) ? a : [];

export function encounterXp(ids: number[], party: number) {
  const n = Math.max(1, ids.length);
  const index = n <= 2 ? n - 1 : Math.min(8, Math.ceil(n / 2));
  const shift = party < 3 ? 1 : party >= 6 ? -1 : 0;
  const multiplier = 1 + 0.5 * Math.min(8, Math.max(0, index + shift));
  return Math.floor(ids.reduce((sum, id) => sum + (enemies[id]?.XP ?? 0), 0) * multiplier);
}

export function roomLayout(room: DungeonRoom, side: RoomSide): GridLayout {
  const branch = room.payload.branchEncounter;
  if (branch) {
    const facing = branch.facing;
    const vertical = facing === "north" || facing === "south";
    const point = (x: number, y: number) => ({ x: facing === "east" ? 9 - x : x, y: facing === "north" ? 7 - y : y });
    if (branch.battleId === 102005) {
      return vertical
        ? { entrySide: side, walls: [point(3, 3), point(3, 4), point(6, 3), point(6, 4)],
          right: [point(4, 4), point(4, 3)], holdRight: new Set([0]) }
        : { entrySide: side, walls: [point(4, 4), point(5, 4), point(6, 4)],
          right: [point(5, 3), point(6, 3)], holdRight: new Set([0]) };
    }
    return vertical
      ? { entrySide: side, walls: [point(4, 3), point(6, 4)],
        right: [point(5, 4), point(5, 3)], holdRight: new Set([1]) }
      : { entrySide: side, walls: [point(4, 3), point(5, 4)],
        right: [point(4, 4), point(6, 3)], holdRight: new Set([1]) };
  }
  const watch = room.payload.skeletonWatch;
  if (watch) {
    const point = (x: number, y: number) => ({ x: watch.east ? x : 9 - x, y: watch.south ? y : 7 - y });
    return {
      entrySide: side, walls: [1, 2, 3, 5, 6].map((x) => point(x, 3)),
      right: [point(4, 3), point(3, 1), point(5, 1)], holdRight: new Set([0]),
    };
  }
  if (room.payload.altarEntrySide) {
    const vertical = side === "north" || side === "south";
    const point = (x: number, y: number) => ({ x: side === "east" ? 9 - x : x, y: side === "north" ? 7 - y : y });
    return {
      entrySide: side, walls: vertical ? [point(3, 3), point(6, 3)] : [point(4, 2), point(4, 5)],
      right: vertical ? [point(4, 3), point(2, 2), point(6, 2)] : [point(4, 3), point(6, 2), point(6, 5)],
      holdRight: new Set([2]),
    };
  }
  return { entrySide: side, walls: [{ x: 4, y: 3 }, { x: 4, y: 4 }] };
}

function draft(poolId: number, count: number, seed: number) {
  const candidates = data.wavePools[poolId]?.entries ?? [];
  const rng = new SeededRandom(seed, 16807, 0, true);
  let bossId: number | undefined;
  const waves = Array.from({ length: count }, (_, index) => {
    const last = index + 1 === count;
    const picked = rng.weightedPick(candidates, (entry) => entry.weight);
    let wave = data.waveTemplates[picked?.templateId ?? 0];
    if (Boolean(wave?.mustBeLastWave) !== last) {
      const fallback = candidates.find(({ templateId }) => Boolean(data.waveTemplates[templateId]?.mustBeLastWave) === last);
      if (fallback) wave = data.waveTemplates[fallback.templateId];
    }
    const profile = data.formations[wave?.formationProfileId ?? 0];
    if (!wave || !profile) throw new Error(`遭遇波次配置缺失 ${poolId}`);
    const counts = new Map<number, number>();
    const ids: number[] = [];
    function draw(id: number | undefined, n: number, cap = profile?.maxSameEnemy ?? 2) {
      const pool = data.pickPools[id ?? 0]?.entries ?? [];
      for (let i = 0; i < n; i++) {
        const eligible = pool.filter(({ enemyId }) => (counts.get(enemyId) ?? 0) < cap);
        const enemy = rng.weightedPick(eligible.length ? eligible : pool, (entry) => entry.weight)?.enemyId;
        if (enemy) {
          counts.set(enemy, (counts.get(enemy) ?? 0) + 1);
          ids.push(enemy);
        }
      }
    }
    draw(wave.frontPoolId, profile.frontSlots ?? 0);
    draw(wave.backPoolId, profile.backSlots ?? 0);
    if (wave.mustIncludeBoss && last) {
      const at = ids.length;
      draw(wave.bossPoolId, 1, 1);
      bossId = ids[at];
      draw(wave.guardPoolId, rng.integer(profile.guardCountMin ?? 0, profile.guardCountMax ?? profile.guardCountMin ?? 0));
    } else if (!last && wave.reinforcePoolId) draw(wave.reinforcePoolId, 1);
    return ids;
  });
  return { waves, bossId };
}

export function resolveEncounter(room: DungeonRoom, side: RoomSide, seed: number, chapterId: number, fixedId?: number): Encounter {
  const layout = roomLayout(room, side);
  const fixed = fixedId ?? room.payload.battleId;
  if (fixed) {
    const battle = data.battles[fixed];
    const profile = data.battleProfiles[fixed];
    if (!battle || !profile) throw new Error(`遭遇配置缺失 ${fixed}`);
    const waves = battle.waveGroupIds.map((id) => {
      const group = data.groups[id];
      if (!group) throw new Error(`敌群配置缺失 ${id}`);
      return [...list(group.front), ...list(group.back), ...list(group.elite), ...list(group.boss ? [group.boss] : []), ...list(group.guards)];
    });
    return { waves, layout, profile, bossId: battle.bossId };
  }

  const base = seed * 1009 + chapterId * 9176 + room.id * 131;
  const pool = data.battlePools[room.payload.battlePoolId ?? 0];
  const pick = <T extends { weight: number }>(items: T[], offset: number) =>
    new SeededRandom(base + offset, 69621, 12345, true).weightedPick(items, (entry) => entry.weight);
  const template = data.battleTemplates[pick(pool?.entries ?? [], 1)?.battleTemplateId ?? 0];
  const profile = data.battleProfiles[pick(template?.battleEntries ?? [], 2)?.battleId ?? 0];
  if (!template || !profile) throw new Error(`遭遇池配置缺失 ${room.payload.battlePoolId}`);

  const count = new SeededRandom(base + 3, 69621, 12345, true).integer(template.waveCountMin, template.waveCountMax);
  const partySize = data.chapters[chapterId]?.initialHeroCount ?? 4;
  const { difficulty, pressureFactor } = profile.budget;
  const threshold = rules.budgets[Math.max(1, Math.min(20, profile.level)) - 1][difficulty];
  const pressure = pressureFactor > -0.95 && pressureFactor < 0.95 ? 1 + pressureFactor : pressureFactor;
  const target = Math.max(1, Math.round(threshold * partySize * 2 * Math.max(0.05, pressure)));
  const options = Array.from({ length: 10 }, (_, index) => {
    const result = draft(template.waveGroupPoolId, count, base + 4 + index * 7919);
    const xp = encounterXp(result.waves.flat(), partySize);
    const ratio = xp / target;
    return { result, score: Math.abs(1 - ratio) * (ratio > 1 ? 1.25 : 1), xp };
  });
  const best = options.reduce((chosen, candidate) => candidate.score < chosen.score
    || (Math.abs(candidate.score - chosen.score) < 0.0001 && candidate.xp < chosen.xp) ? candidate : chosen).result;
  return { ...best, layout, profile, bossId: template.bossEnemyId ?? best.bossId };
}
