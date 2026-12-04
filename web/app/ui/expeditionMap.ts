import type { LastBattleSummary, RunMapNodeState, RunNodeType, RunSnapshot } from "../types/roguelike";

export const roomDirectionNames = { north: "北门", east: "东门", south: "南门", west: "西门" } as const;
export type RoomDirection = keyof typeof roomDirectionNames;

const directions: Record<RoomDirection, readonly [number, number]> = {
  north: [0, -1], east: [1, 0], south: [0, 1], west: [-1, 0],
};

const roomMarks: Record<RunNodeType, readonly [string, string]> = {
  entrance: ["入", "入口"], empty: ["·", "空房"], event: ["事", "事件"],
  battle_normal: ["战", "遭遇"], battle_elite: ["精", "精英"],
  equip: ["箱", "宝箱"], shop: ["商", "商店"], camp: ["营", "营地"],
  boss: ["首", "首领"], recruit: ["募", "招募"],
  stair_up: ["↑", "上行楼梯"], stair_down: ["↓", "下行楼梯"],
};

export function currentRoom(snapshot: RunSnapshot) {
  return snapshot.map?.nodes.find((node) => node.id === snapshot.currentNodeId);
}

export function roomDirection(from: RunMapNodeState | undefined, to: RunMapNodeState): RoomDirection | undefined {
  if (from?.gridX == null || from.gridY == null || to.gridX == null || to.gridY == null || from.floor !== to.floor) {
    return undefined;
  }
  return (Object.keys(directions) as RoomDirection[]).find((side) => {
    const [dx, dy] = directions[side];
    return to.gridX === from.gridX! + dx && to.gridY === from.gridY! + dy;
  });
}

export function roomConnections(room: RunMapNodeState | undefined, nodes: RunMapNodeState[]) {
  const connections = new Map<RoomDirection, RunMapNodeState>();
  if (!room) return connections;
  const ids = new Set(room.nextNodeIds ?? []);
  for (const node of nodes) {
    if (!ids.has(node.id) || !Array.isArray(node.nextNodeIds) || !node.nextNodeIds.includes(room.id)) continue;
    const side = roomDirection(room, node);
    if (side) connections.set(side, node);
  }
  return connections;
}

export function roomTitle(node: RunMapNodeState | undefined) {
  return node?.title || (node ? roomMarks[node.nodeType]?.[1] : "") || "地牢";
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string) {
  const entry = document.createElement(tag);
  entry.className = className;
  if (text) entry.textContent = text;
  return entry;
}

export function renderExpeditionHeader(host: HTMLElement, snapshot: RunSnapshot) {
  const node = currentRoom(snapshot);
  const location = element("div", "expedition-location",
    `第 ${Math.max(1, snapshot.chapterId - 100)} 章 · ${snapshot.hiddenFloorActive ? "隐秘楼层" : `第 ${snapshot.currentFloorDepth ?? node?.floor ?? 1} 层`}`);
  const title = element("h1", "expedition-title", roomTitle(node));
  const heading = element("div", "expedition-heading");
  heading.append(location, title);

  const resources = element("div", "expedition-resources");
  resources.append(element("strong", "expedition-gold", `${snapshot.gold} 金币`),
    element("span", "expedition-level", `队伍 Lv${snapshot.partyLevel}`));

  const roster = element("div", "expedition-party");
  const units = Array.isArray(snapshot.team) ? snapshot.team : [];
  for (const unit of units) {
    const card = element("div", "expedition-party-member");
    card.dataset.dead = String(unit.isDead);
    const label = element("strong", "expedition-party-name", unit.name);
    const amount = element("span", "expedition-party-hp", unit.isDead ? "阵亡" : `${unit.hp}/${unit.maxHp}`);
    const health = element("meter", "expedition-hp-meter");
    health.min = 0;
    health.max = Math.max(1, unit.maxHp);
    health.value = unit.hp;
    health.setAttribute("aria-label", `${unit.name}生命`);
    card.append(label, amount, health);
    roster.append(card);
  }
  host.replaceChildren(heading, resources, roster);
}

export function renderRoomAtlas(host: HTMLElement, snapshot: RunSnapshot, selected: number | null) {
  const current = currentRoom(snapshot);
  host.replaceChildren();
  if (!current || !snapshot.map) return;
  const floor = snapshot.map.nodes.filter((node) => node.floor === current.floor && node.gridX != null && node.gridY != null);
  if (!floor.length) return;

  const map = element("div", "expedition-atlas");
  const width = current.floorGridW ?? Math.max(...floor.map((room) => room.gridX!));
  const height = current.floorGridH ?? Math.max(...floor.map((room) => room.gridY!));
  map.style.setProperty("--atlas-cols", String(width));
  map.style.setProperty("--atlas-rows", String(height));
  map.setAttribute("role", "img");
  map.setAttribute("aria-label", "本层地图，显示当前位置和已探索通路");

  const observed = floor.filter((node) => node.revealed || node.current || node.selectable);
  for (const room of observed) {
    const mark = roomMarks[room.nodeType];
    const cell = element("div", "expedition-atlas-cell", room.revealed ? mark?.[0] ?? "·" : "?");
    cell.style.gridColumn = String(room.gridX);
    cell.style.gridRow = String(room.gridY);
    cell.dataset.node = String(room.id);
    cell.dataset.state = room.current ? "here" : room.revealed ? "known" : "unknown";
    cell.dataset.selected = String(room.id === selected);
    cell.title = room.current ? `当前位置 · ${roomTitle(room)}` : room.revealed ? roomTitle(room) : "未探索";
    // A passage is only shown from a room the party has already seen.
    if (room.revealed || room.current) {
      for (const direction of roomConnections(room, observed).keys()) {
        cell.append(element("span", `expedition-atlas-link expedition-atlas-link--${direction}`));
      }
    }
    map.append(cell);
  }
  host.append(map);
  const visited = floor.filter((room) => room.visited).length;
  host.append(element("p", "expedition-atlas-note", `已探索 ${visited}/${floor.length} 间`));
}

export function renderBattleReceipt(snapshot: RunSnapshot) {
  const battle = snapshot.lastBattleSummary;
  if (!battle?.won || battle.battleNodeId !== snapshot.currentNodeId) return null;
  const receipt = element("p", "expedition-receipt");
  receipt.textContent = formatBattleRewards(battle);
  return receipt;
}

export function formatBattleRewards(battle: LastBattleSummary) {
  const parts = [`+${battle.earnedGold} 金币`, `+${battle.expReward ?? 0} 队伍经验`];
  if (battle.equipmentDropCount) parts.push(`${battle.equipmentDropCount} 件装备`);
  if (battle.blessingDropCount) parts.push(`${battle.blessingDropCount} 项祝福`);
  return parts.join(" · ");
}
