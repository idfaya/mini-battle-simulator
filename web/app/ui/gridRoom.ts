import type { GridPoint, RoomSide } from "../types/battle";

export const roomSides = { north: "北", east: "东", south: "南", west: "西" } as const;
export type { RoomSide } from "../types/battle";

const gridWidth = 8;
const gridHeight = 6;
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
  board.setAttribute("aria-label", `${view?.columns ?? gridWidth} 列 ${view?.rows ?? gridHeight} 行`);
  if (view) {
    room.dataset.view = "portrait";
    board.style.setProperty("--battle-columns", String(view.columns));
    board.style.setProperty("--battle-rows", String(view.rows));
  }
  arena.append(board);
  room.append(arena);
  return { room, arena, board };
}

export function createGridToken(unit: { name: string; classId: number; hp: number; maxHp: number }, alive: boolean) {
  const roleGlyphs: Record<number, string> = { 1: "刃", 2: "盾", 5: "弓", 6: "✦" };
  const token = document.createElement("span");
  token.className = "grid-token";
  const emblem = document.createElement("span");
  emblem.className = "grid-emblem";
  emblem.textContent = alive ? (roleGlyphs[unit.classId] ?? "✧") : "×";
  emblem.setAttribute("aria-hidden", "true");
  const name = document.createElement("strong");
  name.textContent = unit.name;
  const bar = document.createElement("meter");
  bar.min = 0;
  bar.max = Math.max(1, unit.maxHp);
  bar.value = unit.hp;
  bar.setAttribute("aria-label", `${unit.name}生命`);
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
