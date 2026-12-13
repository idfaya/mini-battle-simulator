import type { BattleEvent, GridPoint, RoomSide, UnitState } from "../app/types/battle";
import type { RunMapNodeState, RunTeamMember } from "../app/types/roguelike";
import { palette, Surface } from "./surface";

const sides: RoomSide[] = ["north", "east", "south", "west"];
export const directions = { north: "北", east: "东", south: "南", west: "西" };
export const samePoint = (a?: GridPoint, b?: GridPoint) => a?.x === b?.x && a?.y === b?.y;

export function adjacentDoors(room: RunMapNodeState | undefined, nodes: RunMapNodeState[]) {
  const doors = new Map<RoomSide, RunMapNodeState>();
  if (room?.gridX == null || room.gridY == null) return doors;
  for (const node of nodes) {
    if (node.floor !== room.floor || !room.nextNodeIds.includes(node.id) || node.gridX == null || node.gridY == null) continue;
    const dx = node.gridX - room.gridX;
    const dy = node.gridY - room.gridY;
    if (Math.abs(dx) + Math.abs(dy) !== 1) continue;
    doors.set(dx === 1 ? "east" : dx === -1 ? "west" : dy === 1 ? "south" : "north", node);
  }
  return doors;
}

export type Token = { id: string; name: string; portrait: number; classId: number; hp: number; maxHp: number; side: "left" | "right"; point: GridPoint };
export function battleToken(unit: UnitState, point: GridPoint): Token {
  return {
    id: String(unit.id), name: unit.name, classId: unit.classId, portrait: unit.configId ?? 910002,
    hp: unit.hp, maxHp: unit.maxHp, side: unit.team, point,
  };
}

export function exploringTokens(team: RunTeamMember[], entry?: RoomSide): Token[] {
  return team.filter((unit) => !unit.isDead).map((unit, index) => {
    const across = (entry === "west" || entry === "east" ? [3, 4, 2, 5, 1, 6] : [4, 5, 3, 6, 2, 7])[index] ?? 1;
    const point = entry === "west" ? { x: 1, y: across } : entry === "east" ? { x: 8, y: across }
      : { x: across, y: entry === "north" ? 1 : 6 };
    return { id: String(unit.unitId ?? unit.heroId), name: unit.name, classId: unit.classId,
      portrait: unit.heroId, hp: unit.hp, maxHp: unit.maxHp, side: "left", point };
  });
}

export type Effects = {
  moves: Map<string, { from: GridPoint; to: GridPoint; at: number }>;
  cast?: { id: string; target?: string; label: string; melee: boolean; at: number };
  hit?: { id: string; amount: number; heal: boolean; at: number };
};

type BoardState = {
  doors: Map<RoomSide, RunMapNodeState>;
  tokens: Token[];
  walls: GridPoint[];
  forecast: GridPoint[];
  effects: Effects;
  time: number;
  entry?: RoomSide;
  selected?: string;
  pendingDoor?: number;
  priority?: number;
  prop?: string;
  deploy?: (point: GridPoint) => boolean;
  onTile?: (point: GridPoint, token?: Token) => void;
  onDoor?: (node: RunMapNodeState) => void;
};

export function drawBoard(surface: Surface, top: number, bottom: number, state: BoardState) {
  const { width, ctx } = surface;
  const size = Math.max(16, Math.floor(Math.min((width - 32) / 8, (bottom - top - 37) / 6)));
  const x = (width - size * 8) / 2;
  const y = top + Math.max(19, (bottom - top - size * 6) / 2);
  const center = (p: GridPoint) => ({ x: x + (p.x - 0.5) * size, y: y + (p.y - 0.5) * size });
  surface.rect(x - 13, y - 13, size * 8 + 26, size * 6 + 26, "#48505c", "#101722");
  for (let row = 1; row <= 6; row++) for (let col = 1; col <= 8; col++) {
    const point = { x: col, y: row };
    const wall = state.walls.some((p) => samePoint(p, point));
    const eligible = !wall && state.deploy?.(point);
    const token = state.tokens.find((unit) => unit.hp > 0 && samePoint(unit.point, point));
    const px = x + (col - 1) * size;
    const py = y + (row - 1) * size;
    const floor = (row + col) % 2 === 0 ? "#263241" : "#2c394a";
    surface.rect(px, py, size, size, wall ? "#65717c" : eligible ? "#304a4e" : floor, "#394a5d");
    if (wall) {
      surface.rect(px + 2, py + 4, size - 4, size - 10, "#617080", "#82919d");
      surface.rect(px + 2, py + size * 0.57, size - 4, 2, "#414b58");
    }
    if (state.forecast.some((p) => samePoint(p, point))) {
      ctx.strokeStyle = palette.teal;
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(px + size / 2, py + size / 2, size * 0.31, 0, Math.PI * 2); ctx.stroke();
    }
    if (state.onTile && (eligible || token)) {
      surface.hit(px, py, size, size, () => state.onTile?.(point, token));
    }
  }

  const doorRects: Record<RoomSide, [number, number, number, number]> = {
    north: [width / 2 - 24, y - 18, 48, 24],
    east: [x + size * 8 - 5, y + size * 3 - 24, 19, 48],
    south: [width / 2 - 24, y + size * 6 - 5, 48, 24],
    west: [x - 14, y + size * 3 - 24, 19, 48],
  };
  for (const side of sides) {
    const destination = state.doors.get(side);
    if (!destination) continue;
    const [dx, dy, dw, dh] = doorRects[side];
    const selected = destination.id === state.pendingDoor;
    const edge = selected ? palette.gold : side === state.entry ? palette.teal : "#b19b81";
    surface.rect(dx, dy, dw, dh, selected ? "#4d4135" : "#302d31", edge);
    surface.text(directions[side], dx + (dw - 12) / 2, dy + dh / 2, 12, edge, dw);
    if (destination.selectable && state.onDoor) {
      const w = Math.max(44, dw), h = Math.max(40, dh);
      const left = Math.max(0, Math.min(width - w, dx + (dw - w) / 2));
      surface.hit(left, dy + (dh - h) / 2, w, h, () => state.onDoor?.(destination));
    }
  }

  if (state.prop) {
    const box = { x: width / 2 - 43, y: y + size * 2.5 };
    surface.rect(box.x, box.y, 86, 32, "#34303b", "#836b59");
    surface.text(state.prop, box.x + 10, box.y + 16, 14, palette.gold, 70);
  }

  const positions = new Map<string, { x: number; y: number }>();
  for (const token of state.tokens) {
    if (token.hp <= 0) continue;
    const move = state.effects.moves.get(token.id);
    const time = move ? Math.min(1, (state.time - move.at) / 180) : 1;
    const actual = move && time < 1 ? {
      x: move.from.x + (move.to.x - move.from.x) * time,
      y: move.from.y + (move.to.y - move.from.y) * time,
    } : token.point;
    positions.set(token.id, center(actual));
  }
  const cast = state.effects.cast;
  const elapsed = cast ? state.time - cast.at : Infinity;
  const source = cast && positions.get(cast.id);
  const target = cast?.target && positions.get(cast.target);
  if (source && target && elapsed < 180 && !cast.melee) {
    ctx.strokeStyle = "#e6c7ff";
    ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(source.x, source.y); ctx.lineTo(target.x, target.y); ctx.stroke();
  }
  for (const token of state.tokens) {
    const at = positions.get(token.id);
    if (!at) continue;
    const priority = token.side === "right" && state.priority === token.portrait;
    const frame = token.id === state.selected || priority ? palette.gold : token.side === "left" ? palette.teal : palette.red;
    const icon = Math.floor(size * 0.7);
    const lunge = cast?.id === token.id && cast.melee && target && elapsed < 240
      ? Math.sin(Math.PI * elapsed / 240) * 0.28 : 0;
    const cx = at.x + (target ? target.x - at.x : 0) * lunge;
    const cy = at.y + (target ? target.y - at.y : 0) * lunge;
    surface.rect(cx - icon / 2 - 1, cy - icon * 0.59 - 1, icon + 2, icon + 2, "#18212b", frame);
    surface.portrait(token.portrait, cx - icon / 2, cy - icon * 0.59, icon, token.name, frame);
    surface.rect(cx - icon / 2, cy + icon * 0.43, icon, 4, "#381d24");
    surface.rect(cx - icon / 2, cy + icon * 0.43, icon * Math.min(1, token.hp / Math.max(1, token.maxHp)), 4, frame);
    if (priority) surface.text("◆", cx + 5, cy - icon * 0.75, 12, palette.gold, 14);
  }
  if (cast && source && target && cast.melee && elapsed >= 0 && elapsed < 260) {
    const angle = Math.atan2(target.y - source.y, target.x - source.x);
    const acting = state.tokens.find((unit) => unit.id === cast.id);
    const ratio = elapsed / 260;
    const reach = acting?.classId === 3 ? 8 : acting?.classId === 1 ? 12 : 19;
    ctx.save();
    ctx.translate(target.x, target.y);
    ctx.rotate(angle);
    ctx.strokeStyle = acting?.classId === 10 ? "#f9a55d" : "#f9e1a4";
    ctx.globalAlpha = 1 - ratio;
    ctx.lineWidth = acting?.classId === 10 ? 5 : 2;
    ctx.beginPath();
    if (acting?.classId === 1 || acting?.classId === 3) {
      ctx.moveTo(-reach, 0); ctx.lineTo(reach * 0.5, 0);
    } else {
      ctx.arc(-5, 0, reach, -1.6 + ratio * 0.8, 0.8 + ratio * 0.8);
    }
    ctx.stroke(); ctx.restore();
  }
  if (cast?.label && source && elapsed < 560) {
    surface.text(cast.label, Math.min(width - 108, Math.max(8, source.x - 24)), source.y - size * 0.67, 12, palette.gold, 101, 650);
  }
  const hit = state.effects.hit;
  const hitPosition = hit && positions.get(hit.id);
  if (hit && hitPosition && state.time - hit.at < 500) {
    const raised = (state.time - hit.at) * 0.024;
    surface.text(hit.heal ? `+${hit.amount}` : String(hit.amount), hitPosition.x - 8, hitPosition.y - size / 2 - raised, 15,
      hit.heal ? palette.teal : palette.red, 42, 700);
  }
}

export function describeEvent(event: BattleEvent) {
  const p = event.payload;
  if (event.type === "CombatLog" && typeof p.text === "string") return p.text;
  if (event.type === "SkillCastStarted" && p.heroName && p.skillName) return `${p.heroName} · ${p.skillName}`;
  if (event.type === "DamageDealt" && Number(p.damage) > 0) return `${p.targetName} 受到 ${p.damage} 伤害`;
  if (event.type === "HealReceived" && Number(p.healAmount) > 0) return `${p.targetName} 恢复 ${p.healAmount} 生命`;
  if (event.type === "HeroDied" && p.heroName) return `${p.heroName} 倒下`;
  return "";
}
