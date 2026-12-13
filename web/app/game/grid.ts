import type { GridPoint, RoomSide } from "../types/battle";

export const GRID_WIDTH = 8;
export const GRID_HEIGHT = 6;

const offsets = [[1, 0], [0, -1], [0, 1], [-1, 0]] as const;
const opposite: Record<RoomSide, RoomSide> = { north: "south", south: "north", west: "east", east: "west" };
const vertical = (side: RoomSide) => side === "north" || side === "south";
const cell = ({ x, y }: GridPoint) => (y - 1) * GRID_WIDTH + x;
const distance = (a: GridPoint, b: GridPoint) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
const boardCells = Array.from({ length: GRID_WIDTH * GRID_HEIGHT }, (_, index) =>
  ({ x: index % GRID_WIDTH + 1, y: Math.floor(index / GRID_WIDTH) + 1 }));

function inside(point: GridPoint) {
  return Number.isInteger(point.x) && Number.isInteger(point.y)
    && point.x >= 1 && point.x <= GRID_WIDTH && point.y >= 1 && point.y <= GRID_HEIGHT;
}

function depth(point: GridPoint, side: RoomSide) {
  if (side === "east") return GRID_WIDTH + 1 - point.x;
  if (side === "north") return point.y;
  if (side === "south") return GRID_HEIGHT + 1 - point.y;
  return point.x;
}

export function canDeploy(point: GridPoint, side: RoomSide) {
  return inside(point) && depth(point, side) <= 2;
}

export function validateDeployment(points: readonly GridPoint[], count: number, side: RoomSide) {
  if (points.length !== count) return "请选择每名存活英雄的站位";
  const occupied = new Set<number>();
  for (const point of points) {
    if (!point || !canDeploy(point, side)) return "站位须在我方部署区内";
    const key = cell(point);
    if (occupied.has(key)) return "部署格不能重复占用";
    occupied.add(key);
  }
  return null;
}

export function flankDeployment(rally: readonly GridPoint[], entry: RoomSide) {
  const lanes = vertical(entry) ? [2, 7, 1, 8, 3, 6] : [2, 5, 1, 6, 3, 4];
  return rally.map((point, i) => vertical(entry)
    ? { x: lanes[i] ?? point.x, y: point.y }
    : { x: point.x, y: lanes[i] ?? point.y });
}

export type GridUnit = {
  id: number;
  isLeft: boolean;
  isAlive: boolean;
  isDead?: boolean;
  hp: number;
  melee: boolean;
  slot?: number;
};

export type GridLayout = {
  entrySide?: RoomSide;
  walls?: readonly GridPoint[];
  left?: readonly GridPoint[];
  right?: readonly GridPoint[];
  holdRight?: ReadonlySet<number>;
};

export type GridMove = { from: GridPoint; to: GridPoint; path: GridPoint[] };
type BeforeStep = (from: GridPoint, to: GridPoint) => boolean;

function fromEdge(side: RoomSide, column: number, row: number): GridPoint {
  if (side === "east") return { x: GRID_WIDTH + 1 - column, y: row };
  if (side === "north") return { x: row, y: column };
  if (side === "south") return { x: row, y: GRID_HEIGHT + 1 - column };
  return { x: column, y: row };
}

const alive = (unit: GridUnit) => unit.isAlive && !unit.isDead && unit.hp > 0;

export class BattleGrid<T extends GridUnit> {
  readonly terrain: readonly GridPoint[];
  readonly entrySide: RoomSide;
  private readonly positions = new Map<number, GridPoint>();
  private readonly walls: Set<number>;
  private readonly held = new Set<number>();
  private readonly teams: { left: T[]; right: T[] };
  private turn?: { id: number; remaining: number };

  constructor(layout: GridLayout, left: readonly T[], right: readonly T[]) {
    this.entrySide = layout.entrySide ?? "west";
    this.terrain = layout.walls?.map((point) => ({ ...point })) ?? [];
    this.walls = new Set(this.terrain.map(cell));
    this.teams = { left: [...left], right: [...right] };
    left.forEach((unit, i) => this.positions.set(unit.id, this.spawnPoint(unit, i, layout.left?.[i])));
    right.forEach((unit, i) => {
      this.positions.set(unit.id, this.spawnPoint(unit, i, layout.right?.[i]));
      if (layout.holdRight?.has(i)) this.held.add(unit.id);
    });
  }

  position(unit: T) {
    const point = this.positions.get(unit.id);
    return point && { ...point };
  }

  holdsPosition(unit: T) { return this.held.has(unit.id); }
  basicRange(unit: T) { return unit.melee ? 1 : 5; }

  distance(unit: T, target: T) {
    const a = this.positions.get(unit.id);
    const b = this.positions.get(target.id);
    return a && b ? distance(a, b) : undefined;
  }

  private side(unit: T) { return unit.isLeft ? this.entrySide : opposite[this.entrySide]; }
  private team(unit: T) { return unit.isLeft ? this.teams.left : this.teams.right; }
  private enemies(unit: T) { return unit.isLeft ? this.teams.right : this.teams.left; }

  private spawnPoint(unit: T, index: number, explicit?: GridPoint): GridPoint {
    const slot = unit.slot ?? index + 1;
    return explicit ? { ...explicit } : fromEdge(this.side(unit), slot <= 3 ? 2 : 1, [2, 3, 5][((slot - 1) % 3 + 3) % 3]);
  }

  private occupancy(exclude?: number) {
    const occupied = new Map<number, number>();
    for (const unit of [...this.teams.left, ...this.teams.right]) {
      const point = this.positions.get(unit.id);
      if (point && unit.id !== exclude && alive(unit)) occupied.set(cell(point), unit.id);
    }
    return occupied;
  }

  registerSpawn(unit: T) {
    const existing = this.positions.get(unit.id);
    const occupied = this.occupancy(unit.id);
    const slot = existing ?? this.spawnPoint(unit, 0);
    const claim = (point: GridPoint) => {
      const key = cell(point);
      if (this.walls.has(key) || occupied.has(key)) return false;
      this.positions.set(unit.id, point);
      if (!existing) this.team(unit).push(unit);
      return true;
    };
    if (claim(slot)) return true;
    const side = this.side(unit);
    const columns = vertical(side) ? GRID_HEIGHT : GRID_WIDTH;
    const rows = vertical(side) ? GRID_WIDTH : GRID_HEIGHT;
    for (let column = 1; column <= columns; ++column) {
      for (let row = 1; row <= rows; ++row) {
        if (claim(fromEdge(side, column, row))) return true;
      }
    }
    return false;
  }

  private traceSight(origin: GridPoint, target: GridPoint, occupied: ReadonlyMap<number, number> | undefined, caster: number) {
    let { x, y } = origin;
    const dx = Math.abs(target.x - x), dy = Math.abs(target.y - y);
    const sx = Math.sign(target.x - x), sy = Math.sign(target.y - y);
    let ix = 0, iy = 0;
    let cover = 0;
    while (ix < dx || iy < dy) {
      const crossX = (2 * ix + 1) * dy, crossY = (2 * iy + 1) * dx;
      if (crossX <= crossY) { x += sx; ++ix; }
      if (crossY <= crossX) { y += sy; ++iy; }
      if (x === target.x && y === target.y) break;
      const key = cell({ x, y });
      if (this.walls.has(key)) return undefined;
      const obstacle = occupied?.get(key);
      if (obstacle !== undefined && obstacle !== caster) cover = 2;
    }
    return cover;
  }

  private hasSight(origin: GridPoint, target: GridPoint, blocked: ReadonlyMap<number, number> | undefined, caster: number) {
    return this.traceSight(origin, target, blocked, caster) === 0;
  }

  coverBetween(unit: T, target: T) {
    const from = this.positions.get(unit.id);
    const to = this.positions.get(target.id);
    return from && to ? this.traceSight(from, to, this.occupancy(), unit.id) : undefined;
  }

  coverFrom(origin: GridPoint, target: T) {
    const to = this.positions.get(target.id);
    return to ? this.traceSight(origin, to, this.occupancy(), 0) : undefined;
  }

  areaFrom(origin: GridPoint, range: number) {
    return boardCells.filter((point) => distance(origin, point) <= range && !this.walls.has(cell(point))
      && this.hasSight(origin, point, undefined, 0));
  }

  visibleCells(unit: T, range: number) {
    const origin = this.positions.get(unit.id);
    return origin ? this.areaFrom(origin, range) : [];
  }

  teleportAway(unit: T, range: number) {
    const origin = this.positions.get(unit.id);
    const threats = this.enemies(unit).filter((enemy) => enemy.melee && alive(enemy))
      .flatMap((enemy) => this.positions.get(enemy.id) ?? []);
    if (!origin || !threats.some((point) => distance(origin, point) === 1)) return undefined;
    const occupied = this.occupancy();
    const choices = this.visibleCells(unit, range).filter((point) => !occupied.has(cell(point)))
      .map((point) => ({ point, gap: Math.min(...threats.map((enemy) => distance(enemy, point))) }))
      .filter(({ gap }) => gap > 1)
      .sort((a, b) => b.gap - a.gap || distance(origin, a.point) - distance(origin, b.point));
    const to = choices[0]?.point;
    if (!to) return undefined;
    this.positions.set(unit.id, to);
    return structuredMove({ from: origin, to, path: [to] });
  }

  openCross(center: GridPoint) {
    return [center, ...offsets.map(([dx, dy]) => ({ x: center.x + dx, y: center.y + dy }))]
      .filter((point) => inside(point) && !this.walls.has(cell(point)));
  }

  canReach(unit: T, other: T, range: number, ignoreUnits = false) {
    const from = this.positions.get(unit.id);
    if (!from) return undefined;
    const to = this.positions.get(other.id);
    return Boolean(to && distance(from, to) <= range
      && this.hasSight(from, to, ignoreUnits ? undefined : this.occupancy(), unit.id));
  }

  canChain(unit: T, target: T) { return this.canReach(unit, target, 3, true); }

  inArea(anchor: T, unit: T, includeRow: boolean, includeColumn: boolean, radius: number) {
    const from = this.positions.get(anchor.id);
    if (!from) return undefined;
    const to = this.positions.get(unit.id);
    if (!to) return false;
    const sideways = vertical(this.entrySide);
    const row = sideways ? from.y === to.y : from.x === to.x;
    const lane = sideways ? from.x === to.x : from.y === to.y;
    return ((includeRow && row) || (includeColumn && lane))
      && distance(from, to) <= radius && this.hasSight(from, to, undefined, anchor.id);
  }

  isBehindFrontline(unit: T) {
    const point = this.positions.get(unit.id);
    if (!point) return undefined;
    const side = this.side(unit);
    return this.team(unit).some((ally) => {
      const slot = this.positions.get(ally.id);
      return slot && alive(ally) && depth(slot, side) > depth(point, side);
    });
  }

  enemyTargets(unit: T, ignoreUnits = false, range = this.basicRange(unit)) {
    const origin = this.positions.get(unit.id);
    if (!origin) return undefined;
    const occupied = ignoreUnits ? undefined : this.occupancy();
    return this.enemies(unit).flatMap((enemy) => {
      const target = this.positions.get(enemy.id);
      if (!target || !alive(enemy)) return [];
      const gap = distance(origin, target);
      return gap <= range && this.hasSight(origin, target, occupied, unit.id) ? [{ enemy, gap }] : [];
    }).sort((a, b) => a.gap - b.gap || a.enemy.id - b.enemy.id).map(({ enemy }) => enemy);
  }

  beginTurn(unit: T, allowance: number) {
    if (this.positions.has(unit.id)) this.turn = { id: unit.id, remaining: allowance };
  }

  endTurn(unit: T) {
    if (this.turn?.id === unit.id) this.turn = undefined;
  }

  private available(unit: T, limit: number) {
    if (this.held.has(unit.id)) return 0;
    return this.turn?.id === unit.id ? Math.min(limit, this.turn.remaining) : limit;
  }

  private commit(unit: T, move?: GridMove, beforeStep?: BeforeStep) {
    if (!move) return undefined;
    let from = move.from;
    const path: GridPoint[] = [];
    for (const point of move.path) {
      if (beforeStep && !beforeStep(from, point)) break;
      this.positions.set(unit.id, point);
      path.push(point);
      from = point;
    }
    if (!path.length) return undefined;
    if (this.turn?.id === unit.id) this.turn.remaining -= path.length;
    return structuredMove({ from: move.from, to: from, path });
  }

  moveTowardEnemy(unit: T, range = this.basicRange(unit), ignoreUnits = false, allowance = 2, beforeStep?: BeforeStep) {
    const origin = this.positions.get(unit.id);
    const steps = this.available(unit, allowance);
    if (!origin || steps < 1) return undefined;
    const targets = this.enemies(unit).filter(alive).flatMap((enemy) => this.positions.get(enemy.id) ?? []);
    return this.commit(unit, this.pathToAttack(unit, origin, targets, range, ignoreUnits, steps, GRID_HEIGHT * GRID_WIDTH), beforeStep);
  }

  approach(unit: T, target: T, allowance: number, commit = false, beforeStep?: BeforeStep) {
    const origin = this.positions.get(unit.id);
    const end = this.positions.get(target.id);
    const steps = this.available(unit, allowance);
    if (!origin || !end || !alive(target) || steps < 1) return undefined;
    const gap = distance(origin, end);
    if (gap <= 1 || gap > steps + 1) return undefined;
    const move = this.pathToAttack(unit, origin, [end], 1, false, steps, steps);
    return commit ? this.commit(unit, move, beforeStep) : move && structuredMove(move);
  }

  private pathToAttack(unit: T, origin: GridPoint, targets: GridPoint[], range: number, ignoreUnits: boolean, budget: number, searchLimit: number) {
    if (!targets.length) return undefined;
    const occupied = this.occupancy();
    const queue: { point: GridPoint; steps: number; move: GridPoint[] }[] = [{ point: origin, steps: 0, move: [] }];
    const seen = new Set([cell(origin)]);
    for (let head = 0; head < queue.length; ++head) {
      const { point, steps, move } = queue[head];
      if (steps && targets.some((target) => distance(point, target) <= range
        && this.hasSight(point, target, ignoreUnits ? undefined : occupied, unit.id))) {
        return { from: origin, to: move[move.length - 1], path: move };
      }
      if (steps >= searchLimit) continue;
      for (const [dx, dy] of offsets) {
        const next = { x: point.x + dx, y: point.y + dy };
        const key = cell(next);
        if (!inside(next) || seen.has(key) || this.walls.has(key) || occupied.has(key)) continue;
        seen.add(key);
        queue.push({ point: next, steps: steps + 1, move: steps < budget ? [...move, next] : move });
      }
    }
    return undefined;
  }
}

function structuredMove({ from, to, path }: GridMove): GridMove {
  return { from: { ...from }, to: { ...to }, path: path.map((point) => ({ ...point })) };
}
