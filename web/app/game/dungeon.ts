import type { RoomSide } from "../types/battle";
import type { RunNodeType } from "../types/roguelike";
import { SeededRandom } from "./rng";

type RoomType = Exclude<RunNodeType, "recruit">;
type Cell = { gridX: number; gridY: number };
type Door = { a: number; b: number };
const branchEncounters = {
  102: { battleId: 102005, theme: "furnace", title: "熔炉回廊", hint: "门后有撞铁声和灼热气流",
    brief: "分走两条炉道，绕过魔像先打喷灰蜥", target: 910018 },
  103: { battleId: 103005, theme: "rift", title: "裂隙观测室", hint: "门后传来跳跃的电弧声",
    brief: "分散推进，用石障切断构装的雷链", target: 910019 },
} as const;
type BranchEncounter = typeof branchEncounters[keyof typeof branchEncounters];

type RoomPayload = {
  battlePoolId?: number;
  eventId?: number;
  shopId?: number;
  campId?: number;
  battleId?: number;
  skeletonWatch?: { east: boolean; south: boolean };
  altarEntrySide?: RoomSide;
  branchEncounter?: BranchEncounter & { facing: RoomSide };
};

export type DungeonRoom = Cell & {
  id: number;
  roomType: RoomType;
  title: string;
  neighbors: number[];
  payload: RoomPayload;
};

export type FloorTemplate = {
  id: number;
  chapterId: number;
  floorIndex: number;
  gridW: number;
  gridH: number;
  roomCount: { min: number; max: number };
  extraDoorRatio: number;
  typeWeights: Partial<Record<RoomType, number>>;
  constraints: Partial<Record<"maxCamp" | "maxShop" | "maxElite" | "maxEvent", number>>;
  battlePoolIds: Partial<Record<RoomType, number>>;
  eventPoolIds?: readonly (number | { id: number; weight?: number })[];
  shopId?: number;
  campId?: number;
  isBoss: boolean;
  isHidden: boolean;
};

export type DungeonCatalog = {
  floors: readonly FloorTemplate[];
  events: readonly { id: number; chapterIds: readonly number[] }[];
};

export type DungeonFloor = {
  chapterId: number;
  floorDepth: number;
  floorIndex: number;
  templateId: number;
  isBossFloor: boolean;
  isHidden: boolean;
  gridW: number;
  gridH: number;
  rooms: Record<number, DungeonRoom>;
  doors: Door[];
  startRoomId: number;
  upStairRoomId?: number;
  downStairRoomId?: number;
  roomCount: number;
};

const offsets = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;
const roomTitles: Partial<Record<RoomType, string>> = {
  boss: "Boss", shop: "商店", camp: "营地", equip: "宝箱房", stair_up: "上楼梯", stair_down: "下楼梯",
  entrance: "入口", empty: "空房间",
};
const layerTitles: Partial<Record<RoomType, string>> = {
  battle_normal: "战斗", battle_elite: "精英", event: "事件",
};
const limitKey: Partial<Record<RoomType, keyof FloorTemplate["constraints"]>> = {
  camp: "maxCamp", shop: "maxShop", battle_elite: "maxElite", event: "maxEvent",
};
const key = (x: number, y: number) => `${x},${y}`;
export const sideToward = (from: Cell, to: Cell): RoomSide => to.gridX > from.gridX ? "east"
  : to.gridX < from.gridX ? "west" : to.gridY > from.gridY ? "south" : "north";

function maze(rng: SeededRandom, width: number, height: number, count: number, extraRatio: number) {
  const cells: Cell[] = [];
  const edges: Door[] = [];
  const frontier: number[] = [];
  const visited = new Map<string, number>();

  function add(x: number, y: number, from?: number) {
    const index = cells.length;
    cells.push({ gridX: x, gridY: y });
    frontier.push(index);
    visited.set(key(x, y), index);
    if (from !== undefined) edges.push({ a: from, b: index });
  }

  add(rng.integer(1, width), rng.integer(1, height));
  while (cells.length < count && frontier.length) {
    const pick = rng.integer(0, frontier.length - 1);
    const source = frontier[pick];
    const { gridX, gridY } = cells[source];
    const shuffled = [...offsets];
    for (let i = shuffled.length - 1; i > 0; --i) {
      const j = rng.integer(0, i);
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    const vacant = shuffled.find(([dx, dy]) => {
      const x = gridX + dx, y = gridY + dy;
      return x >= 1 && y >= 1 && x <= width && y <= height && !visited.has(key(x, y));
    });
    if (vacant) add(gridX + vacant[0], gridY + vacant[1], source);
    else frontier.splice(pick, 1);
  }

  if (cells.length !== count) return undefined;
  const existing = new Set(edges.map(({ a, b }) => key(Math.min(a, b), Math.max(a, b))));
  const candidates: Door[] = [];
  cells.forEach(({ gridX, gridY }, a) => {
    for (const [dx, dy] of offsets) {
      const b = visited.get(key(gridX + dx, gridY + dy));
      if (b !== undefined && b > a && !existing.has(key(a, b))) candidates.push({ a, b });
    }
  });
  const extra = Math.floor(edges.length * extraRatio);
  for (let i = 0; i < extra && candidates.length; ++i) {
    edges.push(candidates.splice(rng.integer(0, candidates.length - 1), 1)[0]);
  }
  return { cells, edges };
}

function distances(start: number, connections: (node: number) => readonly number[], excluded?: number) {
  const visited = new Map([[start, 0]]);
  const queue = [start];
  for (let head = 0; head < queue.length; ++head) {
    const current = queue[head];
    for (const neighbor of connections(current)) {
      if (neighbor === excluded || visited.has(neighbor)) continue;
      visited.set(neighbor, visited.get(current)! + 1);
      queue.push(neighbor);
    }
  }
  return visited;
}

function addNamedEncounter(floor: DungeonFloor) {
  if (floor.chapterId !== 101) return;
  const { rooms, startRoomId } = floor;
  for (const room of Object.values(rooms)) {
    if (room.roomType !== "battle_normal") continue;
    if (floor.floorDepth === 2 && room.neighbors.length === 2) {
      const [first, second] = room.neighbors.map((id) => rooms[id]);
      const [side, front] = first.gridY === room.gridY ? [first, second] : [second, first];
      if (side.gridY !== room.gridY || front.gridX !== room.gridX) continue;
      const reachable = distances(startRoomId, (node) => rooms[node].neighbors, room.id);
      if (!reachable.has(side.id) || !reachable.has(front.id)) continue;
      room.payload.battleId = 101005;
      room.payload.skeletonWatch = { east: side.gridX > room.gridX, south: front.gridY > room.gridY };
      room.title = "骷髅卫所";
      return;
    }
    if (floor.floorDepth === 3 && room.neighbors.length === 1) {
      const approach = rooms[room.neighbors[0]];
      room.payload.battleId = 101006;
      room.payload.altarEntrySide = approach.gridX > room.gridX ? "east" : approach.gridX < room.gridX ? "west"
        : approach.gridY > room.gridY ? "south" : "north";
      room.title = "暗影祭坛";
      return;
    }
  }
}

function addBranchEncounter(floors: DungeonFloor[], chapterId: number) {
  const encounter = branchEncounters[chapterId as keyof typeof branchEncounters];
  if (!encounter) return;
  for (const { rooms, startRoomId, downStairRoomId } of floors.slice(1, 3)) {
    if (downStairRoomId === undefined) continue;
    const connections = (id: number) => rooms[id].neighbors;
    const distance = distances(startRoomId, connections);
    const candidates = Object.values(rooms).filter((room) => room.roomType === "battle_normal")
      .sort((a, b) => a.neighbors.length - b.neighbors.length || distance.get(b.id)! - distance.get(a.id)! || a.id - b.id);
    for (const room of candidates) {
      const bypass = distances(startRoomId, connections, room.id);
      if (!bypass.has(downStairRoomId)) continue;
      const [approach] = room.neighbors.filter((id) => bypass.has(id))
        .sort((a, b) => bypass.get(a)! - bypass.get(b)!).map((id) => rooms[id]);
      const facing = sideToward(room, approach);
      room.title = encounter.title;
      room.payload.battleId = encounter.battleId;
      room.payload.branchEncounter = { ...encounter, facing };
      return;
    }
  }
}

function generateFloor(
  seed: number, depth: number, chapterId: number, template: FloorTemplate, eligibleEvents: ReadonlySet<number>,
  previousEvents: ReadonlySet<number>, earlierShops: number, hasUp: boolean, hasDown: boolean, wrapProduct: boolean,
): DungeonFloor {
  const { gridW, gridH, isBoss } = template;
  const minRooms = Math.max(1, Math.floor(template.roomCount.min));
  let topology: ReturnType<typeof maze>;
  let rng: SeededRandom | undefined;
  for (let attempt = 1; attempt <= 24; ++attempt) {
    rng = new SeededRandom(seed + depth * 7919 + template.id * 17 + attempt * 9973, 48_271, 0, wrapProduct);
    const size = Math.min(gridW * gridH, rng.integer(minRooms, Math.max(minRooms, Math.floor(template.roomCount.max))));
    topology = maze(rng, gridW, gridH, size, template.extraDoorRatio);
    if (topology) break;
  }
  if (!topology || !rng) throw new Error(`第 ${depth} 层生成失败`);
  const random = rng;
  const { cells, edges } = topology;
  const adjacency: number[][] = cells.map(() => []);
  for (const { a, b } of edges) { adjacency[a].push(b); adjacency[b].push(a); }
  const dist = distances(0, (index) => adjacency[index]);
  let down: number | undefined;
  if (hasDown && cells.length > 1) {
    down = 0;
    for (let i = 1; i < cells.length; ++i) {
      if (dist.get(i)! > dist.get(down)!) down = i;
    }
  }
  const optional = cells.map((_, i) => i).filter((i) => i !== 0 && i !== down);
  const boss = isBoss ? rng.pick(optional.length ? optional : [0]) : undefined;
  const camp = !isBoss && template.floorIndex === 3 && (template.campId ?? 0) > 0 ? rng.pick(optional) : undefined;
  const counts: Partial<Record<RoomType, number>> = { camp: camp === undefined ? 0 : 1 };
  const roomId = (index: number) => depth * 1000 + index + 1;
  const usedEvents = new Set(previousEvents);
  const eventPool = (template.eventPoolIds ?? []).map((entry) => typeof entry === "number" ? { id: entry, weight: 1 }
    : { id: entry.id, weight: Math.max(1, Math.floor(entry.weight ?? 1)) })
    .filter((entry) => eligibleEvents.has(entry.id)).sort((a, b) => a.id - b.id);
  const types = (Object.keys(template.typeWeights) as RoomType[]).sort();
  const rooms: Record<number, DungeonRoom> = {};
  cells.forEach((cell, index) => {
    const availableEvents = eventPool.filter(({ id }) => !usedEvents.has(id));
    let type: RoomType;
    if (index === 0 && hasUp && index !== down) type = "stair_up";
    else if (index === down) type = "stair_down";
    else if (index === boss) type = "boss";
    else if (index === camp) type = "camp";
    else {
      const weighted = types.map((roomType) => {
        const constraint = limitKey[roomType];
        const limit = constraint ? template.constraints[constraint] ?? Infinity : Infinity;
        const available = (counts[roomType] ?? 0) < limit
          && (roomType !== "shop" || earlierShops < 2) && (roomType !== "event" || availableEvents.length > 0);
        return { roomType, weight: available ? template.typeWeights[roomType] ?? 0 : 0 };
      }).filter(({ weight }) => weight > 0);
      type = random.weightedPick(weighted, ({ weight }) => weight)?.roomType ?? "empty";
      counts[type] = (counts[type] ?? 0) + 1;
    }
    let payload: RoomPayload = {};
    if (type === "event") {
      const event = random.weightedPick(availableEvents, ({ weight }) => weight);
      if (event) { usedEvents.add(event.id); payload.eventId = event.id; }
      else type = "empty";
    } else if (type === "shop") payload.shopId = template.shopId;
    else if (type === "camp") payload.campId = template.campId;
    else if (type === "battle_normal" || type === "battle_elite" || type === "boss") payload.battlePoolId = template.battlePoolIds[type];
    if (index === 0 && !hasUp && index !== boss && index !== down) {
      type = "entrance";
      payload = {};
    }
    const id = roomId(index);
    rooms[id] = {
      ...cell, id, roomType: type, payload, neighbors: adjacency[index].map(roomId),
      title: roomTitles[type] ?? `第${depth}层${layerTitles[type]}`,
    };
  });
  const result = {
    chapterId, floorDepth: depth, floorIndex: template.floorIndex, templateId: template.id, isBossFloor: isBoss,
    isHidden: template.isHidden, gridW, gridH, rooms, doors: edges.map(({ a, b }) => ({ a: roomId(a), b: roomId(b) })),
    startRoomId: roomId(0), upStairRoomId: hasUp ? roomId(0) : undefined, downStairRoomId: down === undefined ? undefined : roomId(down),
    roomCount: cells.length,
  };
  addNamedEncounter(result);
  return result;
}

function eventIds(catalog: DungeonCatalog, chapterId: number) {
  return new Set(catalog.events.filter((event) => event.chapterIds.includes(chapterId)).map((event) => event.id));
}

export function generateChapter(catalog: DungeonCatalog, seed: number, chapterId: number, wrapProduct = false) {
  const templates = catalog.floors.filter((template) => template.chapterId === chapterId && !template.isHidden)
    .sort((a, b) => a.floorIndex - b.floorIndex);
  if (!templates.length) throw new Error(`没有章节 ${chapterId} 的楼层配置`);
  const allowed = eventIds(catalog, chapterId);
  const used = new Set<number>();
  let shops = 0;
  const floors = templates.map((template, index) => {
    const result = generateFloor(seed, index + 1, chapterId, template, allowed, used, shops,
      index !== 0, index + 1 < templates.length && !template.isBoss, wrapProduct);
    for (const { payload, roomType } of Object.values(result.rooms)) {
      if (payload.eventId) used.add(payload.eventId);
      if (roomType === "shop") ++shops;
    }
    return result;
  });
  addBranchEncounter(floors, chapterId);
  return floors;
}

export function generateHiddenFloor(catalog: DungeonCatalog, seed: number, chapterId: number, wrapProduct = false) {
  const template = catalog.floors.find(({ id, isHidden }) => id === 10901 && isHidden);
  if (!template) throw new Error("没有隐藏层配置");
  return generateFloor(seed, 9, chapterId, template, eventIds(catalog, chapterId), new Set(), 0, true, false, wrapProduct);
}
