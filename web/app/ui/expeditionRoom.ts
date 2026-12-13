import type { GridPoint } from "../types/battle";
import type { EventState, RunMapNodeState, RunSnapshot } from "../types/roguelike";
import { currentRoom, roomConnections, roomDirectionNames, roomTitle } from "./expeditionMap";
import { animatePassage, coordinate, createGridRoom, createGridToken, gridPoints, sameCell, type RoomSide } from "./gridRoom";

const formation: Record<RoomSide | "center", GridPoint[]> = {
  center: [{ x: 4, y: 3 }, { x: 5, y: 3 }, { x: 4, y: 4 }, { x: 5, y: 4 }],
  north: [{ x: 4, y: 2 }, { x: 5, y: 2 }, { x: 4, y: 1 }, { x: 5, y: 1 }],
  east: [{ x: 7, y: 3 }, { x: 7, y: 4 }, { x: 8, y: 3 }, { x: 8, y: 4 }],
  south: [{ x: 4, y: 5 }, { x: 5, y: 5 }, { x: 4, y: 6 }, { x: 5, y: 6 }],
  west: [{ x: 2, y: 3 }, { x: 2, y: 4 }, { x: 1, y: 3 }, { x: 1, y: 4 }],
};

const reservedEntryCells = Object.values(formation).flat();
const eventCandidates = gridPoints.slice().sort((a, b) =>
  (Math.abs(a.x - 4.5) + Math.abs(a.y - 2)) - (Math.abs(b.x - 4.5) + Math.abs(b.y - 2)));

const eventStyles: Record<string, [string, string]> = {
  broken_caravan: ["▣", "relic"],
  ember_shrine: ["♨", "ember"],
  sealed_armory: ["⚔", "relic"],
  frost_cairn: ["❄", "frost"],
  whispering_well: ["◎", "frost"],
  collapsed_mine_cart: ["▣", "relic"],
  magma_vent: ["♨", "ember"],
  ashen_library: ["▤", "ember"],
  chain_bridge: ["∞", "relic"],
  ember_forge: ["⚒", "ember"],
  void_mirror: ["◈", "rift"],
  bone_chapel: ["†", "relic"],
  starfall_crater: ["✷", "rift"],
  final_omen: ["◉", "rift"],
  ancient_rift: ["ϟ", "rift"],
};

type RoomProp = {
  kind: string;
  title: string;
  glyph: string;
  theme: string;
  state: string;
  open?: () => void;
};

export function stairActionLabel(stair: NonNullable<RunSnapshot["stairState"]>) {
  return stair.isHiddenEntrance ? "进入隐秘楼层" : stair.direction === "up" ? "上楼" : "下楼";
}

export function isRoomReward(snapshot: RunSnapshot) {
  const kind = snapshot.rewardState?.kind;
  return snapshot.phase === "reward" && (kind === "chest" || kind === "node_recruit");
}

function describeRoomProp(node: RunMapNodeState, snapshot: RunSnapshot, event?: EventState, open?: () => void): RoomProp | undefined {
  if (event && !isRoomReward(snapshot)) {
    const [glyph, theme] = eventStyles[event.code] ?? ["✦", "relic"];
    const tier = event.lastSkillCheck?.tier;
    const state = !event.result ? "pending"
      : tier === "success" || tier === "critSuccess" ? "success"
      : tier === "failure" || tier === "critFailure" ? "failure" : "resolved";
    return { kind: "event", title: event.title, glyph, theme, state, open };
  }
  if (snapshot.phase === "stair" && snapshot.stairState) {
    const stair = snapshot.stairState;
    return { kind: "stair", title: stairActionLabel(stair), glyph: stair.direction === "up" ? "↑" : "↓",
      theme: stair.isHiddenEntrance ? "rift" : "relic", state: "pending", open };
  }
  if (node.nodeType === "stair_up" || node.nodeType === "stair_down") {
    return { kind: "stair", title: roomTitle(node), glyph: node.nodeType === "stair_up" ? "↑" : "↓",
      theme: "relic", state: "resolved" };
  }
  if (snapshot.shopState || node.nodeType === "shop") {
    return { kind: "shop", title: snapshot.shopState?.name ?? "商人柜台", glyph: "⚖", theme: "relic",
      state: snapshot.phase === "shop" ? "pending" : "resolved", open };
  }
  if (node.nodeType === "camp") {
    return { kind: "camp", title: "营地篝火", glyph: "♨", theme: "ember", state: "resolved", open };
  }
  if (isRoomReward(snapshot) || node.nodeType === "equip" || node.nodeType === "recruit") {
    const recruit = snapshot.rewardState?.kind === "node_recruit" || node.nodeType === "recruit";
    const pending = isRoomReward(snapshot);
    const title = recruit ? (pending ? "待招募的旅人" : "旅人驻地") : (pending ? "战利品宝箱" : "空宝箱");
    return { kind: recruit ? "recruit" : "chest", title, glyph: recruit ? "♙" : "▣", theme: "relic",
      state: pending ? "pending" : "resolved", open };
  }
  if (node.nodeType === "battle_normal" || node.nodeType === "battle_elite" || node.nodeType === "boss") {
    return { kind: "battle", title: "战斗痕迹", glyph: "⚔", theme: "relic", state: "resolved" };
  }
}

function createRoomProp({ kind, title, glyph, theme, state, open }: RoomProp) {
  const prop = open ? document.createElement("button") : document.createElement("div");
  prop.className = kind === "event" ? "expedition-room-prop expedition-event-prop" : "expedition-room-prop";
  prop.dataset.roomProp = kind;
  prop.dataset.theme = theme;
  prop.dataset.propState = state;
  if (kind === "event") prop.dataset.eventState = state;
  if (prop instanceof HTMLButtonElement && open) {
    prop.type = "button";
    prop.setAttribute("aria-label", `${kind === "event" ? "查看事件" : "查看"}：${title}`);
    prop.addEventListener("click", open);
  }
  const symbol = document.createElement("span");
  symbol.className = "expedition-room-prop-symbol";
  symbol.setAttribute("aria-hidden", "true");
  symbol.textContent = glyph;
  const label = document.createElement("strong");
  label.textContent = title;
  prop.append(symbol, label);
  return prop;
}

export function renderExpeditionRoom(
  host: HTMLElement,
  snapshot: RunSnapshot,
  walls: readonly GridPoint[],
  arrival: RoomSide | undefined,
  animateArrival: boolean,
  selectedDoor: number | null,
  onSelect: (id: number) => void,
  event?: EventState,
  openProp?: () => void,
) {
  const node = currentRoom(snapshot);
  if (!node) {
    host.replaceChildren();
    host.hidden = true;
    return;
  }
  host.hidden = false;
  const connections = roomConnections(node, snapshot.map?.nodes ?? []);
  const { room, board } = createGridRoom("探索房间", [...connections.keys()], arrival);
  room.dataset.roomId = String(node.id);
  if (node.roomTheme) room.dataset.theme = node.roomTheme;

  for (const [side, destination] of connections) {
    const opening = room.querySelector<HTMLElement>(`[data-room-edge="${side}"] .grid-room-door`)!;
    opening.dataset.destination = String(destination.id);
    if (!destination.selectable || (snapshot.phase !== "map" && snapshot.phase !== "stair")) continue;
    const button = document.createElement("button");
    button.type = "button";
    button.className = opening.className;
    button.dataset.nodeId = opening.dataset.destination;
    if (side === arrival) button.dataset.entry = "true";
    button.setAttribute("aria-pressed", String(selectedDoor === destination.id));
    button.setAttribute("aria-label", `${roomDirectionNames[side]} · ${doorDestination(destination)}${side === arrival ? " · 队伍入口" : ""}`);
    button.append(...opening.childNodes);
    button.addEventListener("click", () => onSelect(destination.id));
    opening.replaceWith(button);
  }

  const living = snapshot.team.filter((unit) => !unit.isDead);
  const passable = [...formation[arrival ?? "center"], ...gridPoints].filter((point, index, points) =>
    points.findIndex((candidate) => sameCell(candidate, point)) === index && !walls.some((wall) => sameCell(wall, point)));
  const positions = passable.slice(0, living.length);
  const reserved = [...reservedEntryCells, ...walls, ...positions];
  const prop = describeRoomProp(node, snapshot, event, openProp);
  const propPoint = prop && eventCandidates.find((point) =>
    !reserved.some((blocked) => sameCell(blocked, point)));
  for (const point of gridPoints) {
    const tile = document.createElement("div");
    tile.className = "grid-tile";
    tile.dataset.cell = coordinate(point);
    tile.dataset.wall = String(walls.some((wall) => sameCell(wall, point)));
    const unit = living[positions.findIndex((p) => sameCell(p, point))];
    if (unit) {
      tile.dataset.unit = unit.name;
      tile.dataset.team = "left";
      tile.dataset.alive = "true";
      tile.append(createGridToken(unit, true));
    }
    if (prop && sameCell(propPoint, point)) tile.append(createRoomProp(prop));
    board.append(tile);
  }
  host.replaceChildren(room);

  const entryDoor = arrival && room.querySelector<HTMLElement>(`[data-room-edge="${arrival}"] .grid-room-door`);
  if (animateArrival && entryDoor) return animatePassage(room, entryDoor, "arrive");
}

export function doorDestination(node: RunMapNodeState) {
  return node.revealed ? roomTitle(node) : node.doorHint ?? "门后未知";
}
