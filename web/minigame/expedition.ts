import type { ExpeditionEngine } from "../app/game/expeditionEngine";
import type { BattleEvent, BattleSnapshot, GridPoint } from "../app/types/battle";
import { canDeploy, flankDeployment } from "../app/game/grid";
import type { FeatOption, RewardOption, RunActionResponse, RunBattleSettlement, RunMapNodeState, RunSnapshot } from "../app/types/roguelike";
import { adjacentDoors, battleToken, describeEvent, directions, drawBoard, exploringTokens, samePoint, type Effects } from "./board";
import { palette, Surface, type Platform } from "./surface";

type Action = () => void;
type Row = { label: string; detail?: string; action?: Action };
type Panel = "map" | "party" | "report" | "unit" | "preview" | "eventRoom";
const basicSkills = new Set([80001011, 80002001, 80003011, 80004011, 80005011, 80006011, 80007001, 80008001, 80009001, 80010011]);
const roomProp = { event: "调查", shop: "商店", camp: "营火", equip: "宝箱", stair_up: "上楼梯", stair_down: "下楼梯" } as const;
const chapterNames: Record<number, string> = { 101: "霜缚山道", 102: "灰烬幽谷", 103: "深渊王座" };

export class Expedition {
  private readonly view: Surface;
  private readonly pinnedSeed: number;
  private host?: ExpeditionEngine;
  private run?: RunSnapshot;
  private battle?: BattleSnapshot;
  private settlement?: RunBattleSettlement;
  private battleMode: "setup" | "playing" | "done" = "setup";
  private deployment: GridPoint[] = [];
  private rally: GridPoint[] = [];
  private forecast: GridPoint[] = [];
  private forecastText: string[] = [];
  private effects: Effects = { moves: new Map() };
  private pendingDoor?: number;
  private selected?: string;
  private panel?: Panel;
  private logs: string[] = [];
  private scroll = 0;
  private scrollMax = 0;
  private ticking = false;
  private paused = false;
  private fast = false;
  private busy = false;
  private message = "";
  private nextTick = 0;
  private seed = 0;

  constructor(platform: Platform & { getLaunchOptionsSync?: () => { query?: Record<string, string> } }) {
    const seed = Number(platform.getLaunchOptionsSync?.().query?.seed);
    this.pinnedSeed = Number.isInteger(seed) && seed > 0 && seed < 2147483647 ? seed : 0;
    this.view = new Surface(platform, () => this.render(), (distance) => {
      this.scroll = Math.max(0, Math.min(this.scrollMax, this.scroll - distance));
      this.render();
    });
  }

  async load(create: () => Promise<ExpeditionEngine>) {
    this.render();
    try {
      this.host = await create();
    } catch (error) {
      this.message = "游戏资源加载失败，请重新打开。";
      console.error(error);
    }
    this.render();
  }

  private currentRoom() { return this.run?.map?.nodes?.find((node) => node.id === this.run?.currentNodeId); }

  private refresh(next: RunSnapshot) {
    this.run = next;
    this.pendingDoor = undefined;
    this.scroll = 0;
    this.panel = undefined;
    if (next.phase === "battle" && next.battleSnapshot) {
      this.battle = next.battleSnapshot;
      this.battleMode = "setup";
      this.settlement = undefined;
      this.rally = next.battleSnapshot.leftTeam.map((unit) => {
        if (!unit.gridPosition) throw new Error("英雄缺少部署点");
        return { ...unit.gridPosition };
      });
      this.selectPreset(false);
      this.logs = [];
      this.effects = { moves: new Map() };
    } else {
      this.battle = undefined;
    }
    this.render();
  }

  private act(operation: () => Promise<RunActionResponse>) {
    if (this.busy) return;
    this.busy = true;
    this.message = "";
    void operation().then(async (response) => {
      if (!response.accepted) {
        this.message = ({
          not_enough_gold: "金币不足",
          insufficient_gold: "金币不足",
          already_sold: "已售出",
        })[response.reason ?? ""] ?? "当前无法执行这个操作";
      }
      this.refresh(await this.host!.getRunSnapshot());
    }).catch((error) => {
      this.message = "操作失败，请重试";
      console.error(error);
    }).finally(() => { this.busy = false; this.render(); });
  }

  private restart() {
    if (this.busy || !this.host) return;
    this.busy = true;
    this.message = "";
    this.seed = this.pinnedSeed || Math.max(1, Date.now() % 2147483647);
    void this.host.startRun({ seed: this.seed, chapterId: 101, interactiveDeployment: true }).then((next) => {
      this.logs = [];
      this.refresh(next);
    }).catch((error) => {
      this.message = "无法开启远征，请重试";
      console.error(error);
    }).finally(() => { this.busy = false; this.render(); });
  }

  private chooseDoor(node: RunMapNodeState) {
    this.pendingDoor = node.id;
    this.message = "";
    this.render();
  }

  private enterDoor() {
    if (!this.pendingDoor) return;
    const id = this.pendingDoor;
    this.act(async () => {
      const choice = await this.host!.choosePath(id);
      return choice.accepted ? this.host!.enterNode() : choice;
    });
  }

  private show(panel?: Panel) {
    this.panel = panel;
    this.scroll = 0;
    this.render();
  }

  private canDeploy(point: GridPoint) {
    return canDeploy(point, this.run?.roomEntrySide ?? "west");
  }

  private selectPreset(flank: boolean) {
    this.deployment = flank ? flankDeployment(this.rally, this.run?.roomEntrySide ?? "west")
      : this.rally.map((point) => ({ ...point }));
    this.selected = undefined;
    this.forecast = [];
    this.render();
  }

  private selectTile(point: GridPoint, tokenId?: string) {
    if (!this.battle) return;
    const ally = this.battle.leftTeam.findIndex((unit) => String(unit.id) === tokenId);
    if (ally >= 0) {
      this.selected = tokenId;
    } else if (tokenId) {
      this.selected = tokenId;
      this.show("unit");
      return;
    } else if (this.selected && this.canDeploy(point)) {
      const index = this.battle.leftTeam.findIndex((unit) => String(unit.id) === this.selected);
      if (index >= 0 && !this.deployment.some((slot) => samePoint(slot, point))) {
        this.deployment[index] = point;
        this.forecast = [];
      }
    }
    this.render();
  }

  private preview() {
    try {
      const { events } = this.host!.previewRunGridBattle(this.deployment);
      this.forecast = events.flatMap((event) => event.type === "GridUnitMoved" && event.payload.to
        ? [event.payload.to as GridPoint] : []);
      this.forecastText = events.map((event) => event.type === "GridUnitMoved"
        ? `${event.payload.heroName} 移动` : describeEvent(event)).filter(Boolean);
      this.show("preview");
    } catch (error) {
      this.message = "预演失败，请重新布阵";
      console.error(error);
      this.render();
    }
  }

  private startFight() {
    try {
      this.battle = this.host!.deployRunGridBattle(this.deployment);
      this.battleMode = "playing";
      this.paused = false;
      this.fast = false;
      this.nextTick = 0;
      this.message = "";
      this.render();
      this.scheduleTick();
    } catch (error) {
      this.message = "当前站位无法开战";
      console.error(error);
      this.render();
    }
  }

  private scheduleTick() {
    if (this.ticking || this.battleMode !== "playing") return;
    this.ticking = true;
    setTimeout(() => {
      this.ticking = false;
      if (this.battleMode !== "playing") return;
      try {
        const now = Date.now();
        if (this.view.visible && !this.paused && now >= this.nextTick) {
          for (let i = 0; i < (this.fast ? 12 : 1); i++) {
            const frame = this.host!.tickRunGridBattle();
            const previous = this.battle;
            this.battle = frame.snapshot;
            for (const event of frame.events ?? []) this.handleEvent(event, now, previous);
            if (frame.snapshot.result) {
              this.settlement = frame.settlement;
              this.battleMode = "done";
              this.scroll = 0;
              this.panel = undefined;
              break;
            }
          }
          this.nextTick = now + (this.fast ? 20 : 235);
        }
        if (this.view.visible && !this.paused) this.render();
      } catch (error) {
        this.paused = true;
        this.message = "战斗运行异常";
        console.error(error);
        this.render();
      }
      if (!this.paused) this.scheduleTick();
    }, this.view.visible ? 28 : 250);
  }

  private handleEvent(event: BattleEvent, now: number, previous?: BattleSnapshot) {
    const p = event.payload;
    const line = describeEvent(event);
    if (line) {
      this.logs.push(line);
      if (this.logs.length > 300) this.logs.shift();
    }
    if (this.fast) return;
    if (event.type === "GridUnitMoved" && p.from && p.to) {
      this.effects.moves.set(String(p.heroId), { from: p.from as GridPoint, to: p.to as GridPoint, at: now });
    } else if (event.type === "SkillCastStarted") {
      const id = String(p.heroId);
      const units = [...(previous?.leftTeam ?? []), ...(previous?.rightTeam ?? [])];
      const source = units.find((unit) => String(unit.id) === id);
      const targetId = (p.targets as { id?: string; heroId?: string }[] | undefined)?.[0];
      const target = units.find((unit) => String(unit.id) === String(targetId?.id ?? targetId?.heroId));
      const first = source?.gridPosition;
      const second = target?.gridPosition;
      const melee = Boolean(first && second && Math.abs(first.x - second.x) + Math.abs(first.y - second.y) === 1
        && source && [1, 2, 3, 4, 10].includes(source.classId));
      const skillId = Number(p.skillId);
      this.effects.cast = {
        id, target: target && String(target.id), melee,
        label: basicSkills.has(skillId) ? "" : String(p.skillName ?? ""), at: now,
      };
    } else if (event.type === "DamageDealt" || event.type === "HealReceived") {
      const heal = event.type === "HealReceived";
      const amount = Number(heal ? p.healAmount : p.damage);
      if (amount > 0 && (heal || this.effects.cast?.label)) {
        this.effects.hit = { id: String(p.targetId), amount, heal, at: now };
      }
    }
  }

  private render() {
    if (!this.view?.visible) return;
    const v = this.view;
    v.begin();
    this.scrollMax = 0;
    const run = this.run;
    if (!run) { this.home(); return; }
    if (this.panel) { this.renderPanel(); return; }
    if (this.battle) {
      if (this.battleMode === "done") this.renderSettlement();
      else this.renderBattle();
      return;
    }
    if (run.phase !== "map" && run.phase !== "stair") {
      this.renderPhase();
      return;
    }
    this.renderRoom();
  }

  private home() {
    const v = this.view;
    const w = v.width;
    v.text("MINIBATTLE", 22, v.top + 23, 15, palette.gold, w - 44, 700);
    v.text("地牢远征", 20, v.top + 72, 34, palette.ink, w - 40, 750);
    v.wrapped("穿过迷雾中的门，布阵迎战，带队伍走出地牢。", 22, v.top + 113, w - 44, 16);
    const block = Math.floor(Math.min(66, (w - 66) / 4));
    [900005, 900001, 900007, 900002].forEach((id, index) => {
      v.portrait(id, 23 + index * (block + 7), v.top + 166, block, "旅", palette.gold);
    });
    v.button(this.host ? "开始远征" : this.message ? "加载失败" : "正在加载", 16, v.bottom - 51, w - 32, 48,
      this.host && !this.busy ? () => this.restart() : undefined, true);
    if (this.message) v.text(this.message, 20, v.bottom - 72, 14, palette.red, w - 40);
  }

  private heading(title: string, caption?: string) {
    const v = this.view;
    v.text(title, 15, v.top + 17, 22, palette.ink, v.width - 30, 700);
    if (caption) v.text(caption, 16, v.top + 43, 13, palette.gold, v.width - 32);
  }

  private roomCaption() {
    const run = this.run!;
    return `${chapterNames[run.chapterId] ?? "地牢"} · 第 ${run.currentFloorDepth ?? 1} 层   等级 ${run.partyLevel}   ${run.gold} 金`;
  }

  private renderRoom(inspectEvent = false) {
    const v = this.view;
    const run = this.run!;
    const node = this.currentRoom();
    const nodes = run.map?.nodes ?? [];
    const doors = adjacentDoors(node, nodes);
    const title = node?.title || "地牢房间";
    this.heading(title, this.roomCaption());
    const bottom = v.bottom;
    const controls = inspectEvent ? 68 : run.phase === "stair" ? 151 : 116;
    drawBoard(v, v.top + 62, bottom - controls, {
      doors, tokens: exploringTokens(run.team, run.roomEntrySide), entry: run.roomEntrySide,
      prop: node ? roomProp[node.nodeType as keyof typeof roomProp] : undefined,
      walls: [], forecast: [], effects: { moves: new Map() }, time: Date.now(),
      pendingDoor: this.pendingDoor, onDoor: inspectEvent ? undefined : (destination) => this.chooseDoor(destination),
    });
    if (inspectEvent) {
      v.button("返回事件", 12, bottom - 49, v.width - 24, 42, () => this.show());
      return;
    }
    const pending = nodes.find((entry) => entry.id === this.pendingDoor);
    const direction = [...doors].find(([, destination]) => destination.id === pending?.id)?.[0];
    v.text(this.message || (pending
      ? pending.revealed ? pending.title : pending.doorHint || "门后未知"
      : run.lastActionMessage || "点选房门，查看门后的线索"), 16, bottom - controls + 14, 13,
    this.message ? palette.red : palette.muted, v.width - 32);
    if (run.phase === "stair") {
      const label = run.stairState?.direction === "up" ? "上楼" : "下楼";
      this.twoButtons(bottom - 113, label, () => this.act(() => this.host!.stairUse()),
        "路过", () => this.act(() => this.host!.stairLeave()));
    }
    v.button(direction ? `穿过${directions[direction]}门` : "选择房门", 12, bottom - 77, v.width - 24, 37,
      pending && !this.busy ? () => this.enterDoor() : undefined, true);
    this.twoButtons(bottom - 35, "本层地图", () => this.show("map"), "队伍与物资", () => this.show("party"));
  }

  private renderBattle() {
    const v = this.view;
    const battle = this.battle!;
    const room = this.currentRoom();
    const setup = this.battleMode === "setup";
    this.heading(room?.title || "地牢遭遇", setup ? room?.tacticalBrief || "点选英雄，再点高亮格调整站位"
      : `第 ${Math.max(1, battle.round)} 轮 · ${this.paused ? "已暂停" : "自动战斗"}`);
    const tokens = [
      ...battle.leftTeam.flatMap((unit, index) => {
        const point = setup ? this.deployment[index] : unit.gridPosition;
        return point ? [battleToken(unit, point)] : [];
      }),
      ...battle.rightTeam.flatMap((unit) => unit.gridPosition ? [battleToken(unit, unit.gridPosition)] : []),
    ];
    const bottom = v.bottom;
    drawBoard(v, v.top + 62, bottom - (setup ? 163 : 112), {
      doors: adjacentDoors(room, this.run?.map?.nodes ?? []), tokens,
      walls: battle.gridWalls ?? [], entry: this.run?.roomEntrySide,
      forecast: setup ? this.forecast : [], effects: this.effects, time: Date.now(),
      selected: this.selected, priority: setup ? room?.tacticalTargetId : undefined,
      deploy: setup ? (p) => this.canDeploy(p) : undefined,
      onTile: setup ? (p, token) => this.selectTile(p, token?.id) : undefined,
    });
    const alive = (units: BattleSnapshot["leftTeam"]) => units.filter((unit) => unit.isAlive).length;
    const status = this.message || (setup ? "布阵后可预演首轮" : this.logs[this.logs.length - 1] || "双方正在接敌");
    v.text(status, 16, bottom - (setup ? 144 : 94), 13, this.message ? palette.red : palette.muted, v.width - 32);
    v.text(`我方 ${alive(battle.leftTeam)}   敌方 ${alive(battle.rightTeam)}`, 16, bottom - (setup ? 121 : 73), 13,
      palette.teal, v.width - 32);
    if (setup) {
      this.twoButtons(bottom - 101, "集中布阵", () => this.selectPreset(false), "两翼布阵", () => this.selectPreset(true));
      this.twoButtons(bottom - 58, "预演首轮", () => this.preview(), "开始自动战斗", () => this.startFight(), true);
    } else {
      this.twoButtons(bottom - 45, this.paused ? "继续战斗" : "暂停", () => {
        this.paused = !this.paused;
        this.render();
        this.scheduleTick();
      }, "跳到结算", () => { this.fast = true; this.paused = false; this.scheduleTick(); }, true);
    }
  }

  private twoButtons(y: number, left: string, onLeft: Action, right: string, onRight: Action, primary = false) {
    const v = this.view;
    const leftWidth = (v.width - 31) / 2;
    v.button(left, 12, y, leftWidth, 34, this.busy ? undefined : onLeft);
    v.button(right, 19 + leftWidth, y, leftWidth, 34, this.busy ? undefined : onRight, primary);
  }

  private renderSettlement() {
    const v = this.view;
    const winner = this.battle?.result?.winner;
    const summary = this.settlement?.summary;
    this.heading("战斗结算", winner === "left" ? "我方获胜" : winner === "draw" ? "战斗平局" : "我方落败");
    const rows = (this.battle?.leftTeam ?? []).map((unit) => ({
      label: unit.name, detail: `生命 ${Math.max(0, unit.hp)} / ${unit.maxHp}`,
    }));
    if (summary?.won) rows.unshift({ label: "本场收益", detail: `${summary.earnedGold} 金币 · ${summary.expReward ?? 0} 队伍经验` });
    this.list(rows, v.top + 66, v.bottom - 58);
    this.twoButtons(v.bottom - 46, "查看战报", () => this.show("report"), "继续远征",
      () => void this.host!.getRunSnapshot().then((next) => this.refresh(next)), true);
  }

  private list(rows: Row[], top: number, bottom: number) {
    const v = this.view;
    const height = 68;
    const span = Math.max(0, bottom - top);
    this.scrollMax = Math.max(0, rows.length * height - span);
    this.scroll = Math.min(this.scroll, this.scrollMax);
    const ctx = v.ctx;
    ctx.save(); ctx.beginPath(); ctx.rect(12, top, v.width - 24, span); ctx.clip();
    rows.forEach((row, index) => {
      const y = top + index * height - this.scroll;
      if (y + height <= top || y >= bottom) return;
      v.rect(12, y + 2, v.width - 24, height - 6, palette.panel, palette.border);
      v.text(row.label, 24, y + 20, 15, row.action ? palette.gold : palette.ink, v.width - 48, 650);
      if (row.detail) v.wrapped(row.detail, 24, y + 40, v.width - 48, 12, palette.muted, 2);
      if (row.action && !this.busy) {
        const from = Math.max(top, y + 2);
        const to = Math.min(bottom, y + height - 4);
        v.hit(12, from, v.width - 24, Math.max(0, to - from), row.action);
      }
    });
    ctx.restore();
    if (this.scrollMax) {
      const marker = Math.max(13, span * span / (rows.length * height));
      v.rect(v.width - 6, top + (span - marker) * this.scroll / this.scrollMax, 2, marker, palette.gold);
    }
  }

  private renderPhase() {
    const v = this.view;
    const run = this.run!;
    const bottom = v.bottom;
    let title = "远征";
    let rows: Row[] = [];
    let action: Row | undefined;
    let sheetTop = v.top;
    if (run.phase === "event" && run.eventState) {
      const state = run.eventState;
      this.renderRoom(true);
      v.clearHits();
      v.rect(0, 0, v.width, v.height, "#0f1822b0");
      sheetTop = v.top + Math.min(108, (bottom - v.top) * 0.2);
      v.rect(8, sheetTop, v.width - 16, bottom - sheetTop + 1, palette.background, palette.border);
      title = state.title;
      if (state.result) {
        rows = [ { label: state.result.title, detail: state.result.summary },
          ...(state.result.details ?? []).map((detail) => ({ label: detail })) ];
        action = { label: state.result.actionLabel || "继续", action: () => this.act(() => this.host!.continueEvent()) };
      } else {
        rows = state.options.map((option) => ({
          label: option.label,
          detail: option.zeroRisk ? "零风险" : option.skillCheck ? `检定 DC ${option.skillCheck.dc}` : undefined,
          action: () => this.act(() => this.host!.chooseEventOption(option.id)),
        }));
      }
    } else if (run.phase === "shop" && run.shopState) {
      const shop = run.shopState;
      title = shop.name || "商店";
      rows = shop.goods.map((goods) => ({
        label: `${goods.name} · ${goods.sold ? "已售出" : goods.price + " 金"}`,
        detail: goods.description,
        action: !goods.sold && run.gold >= goods.price ? () => this.act(() => this.host!.shopBuy(goods.goodsId)) : undefined,
      }));
      if (shop.refreshCount < shop.maxRefresh) rows.push({
        label: `补货 · ${shop.refreshCost} 金`, action: run.gold >= shop.refreshCost ? () => this.act(() => this.host!.shopRefresh()) : undefined,
      });
      action = { label: "离开商店", action: () => this.act(() => this.host!.shopLeave()) };
    } else if (run.phase === "reward" && run.rewardState) {
      const feat = run.rewardState.kind === "feat_levelup";
      title = feat ? "队伍升级" : "领取战利品";
      rows = run.rewardState.options.map((option, i) => {
        const f = option as FeatOption;
        const r = option as RewardOption;
        return {
          label: feat ? `${f.heroName} · ${f.featName || f.cardName || "选择专长"}` : r.label,
          detail: feat ? f.featDescription : r.description,
          action: () => this.act(() => this.host!.chooseReward(i + 1)),
        };
      });
      if (feat) action = { label: "跳过本次升级", action: () => this.act(() => this.host!.chooseReward(0)) };
    } else if (run.phase === "camp" && run.campState) {
      title = run.campState.name;
      rows = run.campState.actions.map((option) => ({
        label: option.label, detail: option.reason,
        action: option.available ? () => this.act(() => this.host!.campChoose(option.id)) : undefined,
      }));
    } else {
      title = run.chapterResult?.success ? "远征胜利" : "远征结束";
      if (run.lastActionMessage) rows = [{ label: run.lastActionMessage }];
      action = { label: "开启新远征", action: () => this.restart() };
    }
    if (run.phase === "event") {
      v.text(title, 20, sheetTop + 25, 21, palette.ink, v.width - 128, 700);
      v.button("查看房间", v.width - 105, sheetTop + 10, 85, 31, () => this.show("eventRoom"));
    } else this.heading(title, this.roomCaption());
    this.list(rows, sheetTop + 59, bottom - (action ? 65 : 10));
    if (action) v.button(action.label, 12, bottom - 48, v.width - 24, 42, this.busy ? undefined : action.action, true);
    if (this.message) v.text(this.message, 16, bottom - 58, 12, palette.red, v.width - 32);
  }

  private renderPanel() {
    const v = this.view;
    const run = this.run!;
    const bottom = v.bottom;
    const unit = [...(this.battle?.leftTeam ?? []), ...(this.battle?.rightTeam ?? [])]
      .find((entry) => String(entry.id) === this.selected);
    if (this.panel === "eventRoom") {
      this.renderRoom(true);
      return;
    }
    switch (this.panel) {
      case "map": {
        this.heading("本层地图", this.roomCaption());
        const room = this.currentRoom();
        const nodes = (run.map?.nodes ?? []).filter((entry) => entry.floor === room?.floor);
        const cols = room?.floorGridW ?? 4;
        const rows = room?.floorGridH ?? 4;
        const cell = Math.floor(Math.min((v.width - 32) / cols, (bottom - v.top - 140) / rows));
        const startX = (v.width - cols * cell) / 2;
        const startY = v.top + 72;
        const points = new Map(nodes.map((entry) => [entry.id, {
          x: startX + ((entry.gridX ?? 1) - 1) * cell,
          y: startY + ((entry.gridY ?? 1) - 1) * cell,
        }]));
        for (const entry of nodes) {
          const p = points.get(entry.id)!;
          for (const id of entry.nextNodeIds) {
            const other = points.get(id);
            if (!other || id < entry.id) continue;
            const ctx = v.ctx;
            ctx.strokeStyle = "#536779";
            ctx.lineWidth = 4;
            ctx.beginPath();
            ctx.moveTo(p.x + cell / 2, p.y + cell / 2);
            ctx.lineTo(other.x + cell / 2, other.y + cell / 2);
            ctx.stroke();
          }
        }
        for (const entry of nodes) {
          const p = points.get(entry.id)!;
          const mark = entry.current ? "所在房间" : entry.revealed ? entry.title : "？";
          v.rect(p.x + 5, p.y + 5, cell - 10, cell - 10, entry.current ? "#3e5b5f" : palette.panel, palette.border);
          v.text(mark, p.x + 10, p.y + cell / 2, 12, entry.current ? palette.teal : palette.ink, cell - 20);
        }
        break;
      }
      case "party": {
        this.heading("队伍与物资", this.roomCaption());
        const inventory = [
          ...run.team.map((member) => ({
            label: `${member.name} · Lv${member.level}`, detail: `生命 ${member.hp}/${member.maxHp}${member.isDead ? " · 已倒下" : ""}`,
          })),
          ...(run.equipments ?? []).map((equip) => ({ label: equip.name, detail: equip.effectDescription })),
          ...(run.blessings ?? []).map((blessing) => ({ label: blessing.name, detail: blessing.description })),
          ...(run.trinkets ?? []).map((trinket) => ({ label: trinket.name, detail: trinket.description })),
        ];
        this.list(inventory, v.top + 61, bottom - 62);
        break;
      }
      case "unit":
        this.heading(unit?.name ?? "单位详情", unit ? `生命 ${unit.hp}/${unit.maxHp} · 移动 ${unit.gridMovement ?? 0} 格` : undefined);
        this.list((unit?.gridSkills ?? []).map((skill) => ({
          label: skill.name, detail: skill.range ? `射程 ${skill.range} 格` : undefined,
        })), v.top + 61, bottom - 62);
        break;
      case "preview":
        this.heading("预演首轮", "圆圈标出首轮的移动终点");
        this.list(this.forecastText.map((label) => ({ label })), v.top + 61, bottom - 62);
        break;
      case "report":
        this.heading("战报", "上滑查看后续记录");
        this.list(this.logs.map((label) => ({ label })), v.top + 61, bottom - 62);
        break;
    }
    v.button("返回", 12, bottom - 49, v.width - 24, 42, () => this.show());
  }
}
