import type { GridPoint, RoomSide } from "../types/battle";
import { GRID_WIDTH as gridWidth, GRID_HEIGHT as gridHeight } from "../game/grid";

export const roomSides = { north: "北", east: "东", south: "南", west: "西" } as const;
export type { RoomSide } from "../types/battle";

export const gridPoints = Array.from({ length: gridWidth * gridHeight }, (_, index) => ({
  x: index % gridWidth + 1,
  y: Math.floor(index / gridWidth) + 1,
}));
export const coordinate = (point: GridPoint) => `${String.fromCharCode(64 + point.x)}${point.y}`;
export const sameCell = (a: GridPoint | undefined, b: GridPoint) => a?.x === b.x && a.y === b.y;

// Keep north up by default. Standalone battles can place their entry edge at the bottom.
export function battleRoomView(entrySide?: RoomSide) {
  const sides = Object.keys(roomSides) as RoomSide[];
  const turns = entrySide ? (sides.indexOf("south") - sides.indexOf(entrySide) + sides.length) % sides.length : 0;
  const sideways = turns % 2 === 1;
  return {
    columns: sideways ? gridHeight : gridWidth,
    rows: sideways ? gridWidth : gridHeight,
    wallEdge: (side: RoomSide) => sides[(sides.indexOf(side) + turns) % sides.length],
    cell: ({ x, y }: GridPoint): GridPoint => {
      if (turns === 1) return { x: gridHeight + 1 - y, y: x };
      if (turns === 2) return { x: gridWidth + 1 - x, y: gridHeight + 1 - y };
      if (turns === 3) return { x: y, y: gridWidth + 1 - x };
      return { x, y };
    },
  };
}

export function createGridRoom(label: string, doors: RoomSide[], entrySide?: RoomSide, view?: ReturnType<typeof battleRoomView>) {
  const room = document.createElement("div");
  room.className = "grid-room";
  room.setAttribute("role", "group");
  room.setAttribute("aria-label", label);
  if (entrySide) room.dataset.entrySide = entrySide;
  for (const side of Object.keys(roomSides) as RoomSide[]) {
    const edge = document.createElement("div");
    edge.className = "grid-room-edge";
    edge.dataset.roomEdge = side;
    edge.dataset.wallEdge = view?.wallEdge(side) ?? side;
    const hasDoor = doors.includes(side);
    edge.dataset.open = String(hasDoor);
    if (hasDoor) {
      const door = document.createElement("span");
      door.className = "grid-room-door";
      door.setAttribute("role", "img");
      if (side === entrySide) door.dataset.entry = "true";
      door.setAttribute("aria-label", `${roomSides[side]}门，${side === entrySide ? "队伍入口" : "通往相邻房间"}`);
      const label = document.createElement("span");
      label.setAttribute("aria-hidden", "true");
      label.textContent = `${roomSides[side]}门`;
      door.append(label);
      edge.append(door);
    } else {
      edge.setAttribute("role", "img");
      edge.setAttribute("aria-label", `${roomSides[side]}侧石墙`);
    }
    room.append(edge);
  }
  for (const corner of ["nw", "ne", "sw", "se"]) {
    const stone = document.createElement("div");
    stone.className = "grid-room-corner";
    stone.dataset.corner = corner;
    stone.setAttribute("aria-hidden", "true");
    room.append(stone);
  }
  const arena = document.createElement("div");
  arena.className = "grid-arena";
  const board = document.createElement("div");
  board.className = "grid-board";
  board.setAttribute("role", "group");
  const columns = view?.columns ?? gridWidth;
  const rows = view?.rows ?? gridHeight;
  board.setAttribute("aria-label", `${columns} 列 ${rows} 行`);
  board.style.setProperty("--room-columns", String(columns));
  board.style.setProperty("--room-rows", String(rows));
  if (view) room.dataset.view = "portrait";
  arena.append(board);
  room.append(arena);
  return { room, arena, board };
}

const portraits = import.meta.glob<string>("../assets/grid-portraits/*.webp", {
  eager: true,
  import: "default",
  query: "?inline",
});
const heroPortraitsByClass = [0, 900006, 900005, 900001, 900009, 900008, 900007, 900002, 900003, 900004, 900010];
const roleGlyphs: Record<number, string> = { 1: "刃", 2: "盾", 5: "弓", 6: "✦" };

type PortraitUnit = { classId: number; configId?: number; heroId?: number; team?: "left" | "right" };

export function createGridPortrait(unit: PortraitUnit, alive: boolean) {
  const emblem = document.createElement("span");
  emblem.className = "grid-emblem";
  emblem.textContent = alive ? (roleGlyphs[unit.classId] ?? "✧") : "×";
  emblem.setAttribute("aria-hidden", "true");
  if (!alive) emblem.dataset.defeated = "true";

  const configId = unit.configId ?? unit.heroId;
  const portraitId = configId === 910020 ? 910005 : configId && portraits[`../assets/grid-portraits/${configId}.webp`] ? configId
    : unit.team === "right" ? 910002 : heroPortraitsByClass[unit.classId];
  const src = portraits[`../assets/grid-portraits/${portraitId}.webp`];
  if (src) {
    const image = document.createElement("img");
    image.className = "grid-portrait";
    image.alt = "";
    image.decoding = "async";
    image.draggable = false;
    image.dataset.portraitId = String(configId === 910020 ? configId : portraitId);
    image.addEventListener("error", () => image.remove(), { once: true });
    image.src = src;
    emblem.append(image);
  }
  return emblem;
}

export function createGridToken(unit: PortraitUnit & { name: string; hp: number; maxHp: number }, alive: boolean) {
  const token = document.createElement("span");
  token.className = "grid-token";
  const emblem = createGridPortrait(unit, alive);
  const name = document.createElement("strong");
  name.textContent = unit.name;
  const maxHp = Math.max(1, unit.maxHp);
  const hp = alive ? Math.max(0, Math.min(maxHp, unit.hp)) : 0;
  const bar = document.createElement("span");
  bar.className = "grid-health";
  bar.setAttribute("role", "meter");
  bar.setAttribute("aria-label", `${unit.name}生命`);
  bar.setAttribute("aria-valuemin", "0");
  bar.setAttribute("aria-valuemax", String(maxHp));
  bar.setAttribute("aria-valuenow", String(hp));
  bar.setAttribute("aria-valuetext", `${hp} / ${maxHp}`);
  const fill = document.createElement("span");
  fill.className = "grid-health-fill";
  fill.style.width = `${100 * hp / maxHp}%`;
  bar.append(fill);
  token.append(emblem, name, bar);
  return token;
}

export async function animatePassage(
  room: HTMLElement, door: HTMLElement, direction: "arrive" | "leave", tokens = ".grid-token",
) {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const threshold = door.getBoundingClientRect();
  if (!threshold.width || !threshold.height) return;
  const animations = Array.from(room.querySelectorAll<HTMLElement>(tokens), (token, index) => {
    const rect = token.getBoundingClientRect();
    const x = threshold.left + (threshold.width - rect.width) / 2 - rect.left;
    const y = threshold.top + (threshold.height - rect.height) / 2 - rect.top;
    const crossing = { transform: `translate(${x}px, ${y}px) scale(.68)`, opacity: 0 };
    const inRoom = { transform: "translate(0,0)", opacity: 1 };
    return token.animate(direction === "leave" ? [inRoom, crossing] : [crossing, inRoom], {
      duration: direction === "leave" ? 240 : 310,
      delay: index * 28,
      easing: "ease-in-out",
      fill: "both",
    });
  });
  await Promise.allSettled(animations.map((animation) => animation.finished));
  for (const animation of animations) animation.cancel();
}
