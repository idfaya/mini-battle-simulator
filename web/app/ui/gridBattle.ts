import { GridBattleAudio } from "./gridBattleAudio";
import { canDeploy as isDeploymentCell, flankDeployment } from "../game/grid";
import { GridBattleEffects } from "./gridBattleEffects";
import { AutoBattle, createHero } from "../game/combat";
import { resolveEncounter, type Encounter } from "../game/encounter";
import { generateChapter, sideToward } from "../game/dungeon";
import { catalog } from "../game/content";
import type { BattleEvent, BattleSnapshot, GridPoint, UnitState } from "../types/battle";
import { animatePassage, battleRoomView, coordinate, createGridPortrait, createGridRoom, createGridToken, gridPoints, roomSides, sameCell, type RoomSide } from "./gridRoom";
import type { RoomTheme, RunBattleSettlement } from "../types/roguelike";
import { formatBattleRewards } from "./expeditionMap";
import "./gridBattle.css";
import "./gameOutcome.css";

const resultNames = { left: "我方获胜", right: "敌方获胜", draw: "平局" };
const actionIntervalMs = 420;
const skillKinds: Record<number, string> = { 1: "基础", 2: "主动", 3: "限次", 4: "被动", 5: "反应", 6: "附赠动作" };
type Totals = { dealt: number; healed: number; received: number };

function listItem(text: string) {
  const row = document.createElement("li");
  row.textContent = text;
  return row;
}

function visibleCount(units: UnitState[]) {
  return units.filter((unit) => unit.isAlive).length;
}

function unitStatuses(unit: UnitState) {
  if (!unit.isAlive) return ["倒下"];
  const statuses = (Array.isArray(unit.buffs) ? unit.buffs : []).map((buff) =>
    `${buff.name || "状态"}${buff.stackCount > 1 ? ` ×${buff.stackCount}` : ""}${buff.duration > 0 ? ` · ${buff.duration}轮` : ""}`);
  if (unit.isChanting) statuses.push(`吟唱${unit.pendingSkillName ? ` · ${unit.pendingSkillName}` : ""}`);
  if (unit.isConcentrating) statuses.push(`专注${unit.concentrationSkillName ? ` · ${unit.concentrationSkillName}` : ""}`);
  return statuses;
}

function eventText(event: BattleEvent) {
  const { type, payload } = event;
  if (type === "CombatLog" && typeof payload.text === "string") return payload.text;
  if (type === "GridUnitMoved") {
    return `${payload.heroName}${payload.teleport ? "传送" : "移动"} ${coordinate(payload.from as GridPoint)} → ${coordinate(payload.to as GridPoint)}`;
  }
  if (type === "SkillCastStarted") {
    const targets = payload.targets as { name: string }[] | undefined;
    const names = Array.isArray(targets) ? targets.map(({ name }) => name).join("、") : "";
    return `${payload.heroName}施放「${payload.skillName}」${names ? ` → ${names}` : ""}`;
  }
  if (type === "DamageDealt" && Number(payload.damage) > 0) {
    return `${payload.targetName}受到 ${payload.damage} 点伤害`;
  }
  if (type === "HealReceived" && Number(payload.healAmount) > 0) {
    return `${payload.targetName}回复 ${payload.healAmount} 点生命`;
  }
  if ((type === "BuffAdded" || type === "BuffRemoved") && payload.targetName && payload.buffName) {
    return `${payload.targetName}${type === "BuffAdded" ? "获得" : "失去"}「${payload.buffName}」`;
  }
  if (type === "PassiveSkillTriggered" && payload.heroName && payload.skillName) {
    return `${payload.heroName}触发「${payload.skillName}」`;
  }
  if ((type === "Miss" || type === "Dodge" || type === "Block") && payload.targetName) {
    return `${payload.targetName}${type === "Block" ? "格挡" : type === "Dodge" ? "闪避" : "未被命中"}`;
  }
  if (type === "TurnSkipped" && payload.heroName && (payload.detail || payload.reason)) {
    return `${payload.heroName}跳过行动 · ${payload.detail || payload.reason}`;
  }
  return "";
}

type GridSession = {
  title: string;
  walls: GridPoint[];
  tacticalBrief?: string;
  tacticalTargetId?: number;
  roomTheme?: RoomTheme;
  stepMs?: number;
  doors: RoomSide[];
  entrySide?: RoomSide;
  useMapOrientation?: boolean;
  presets: Record<"rally" | "flank", GridPoint[]>;
  initial: BattleSnapshot;
  start: (deployment: GridPoint[]) => BattleSnapshot;
  preview: (deployment: GridPoint[]) => { events: BattleEvent[]; initial: BattleSnapshot };
  tick: () => { events: BattleEvent[]; snapshot: BattleSnapshot; settlement?: RunBattleSettlement };
  onContinue?: () => void;
};

export async function bootstrapGridBattle(container: HTMLElement, legacy = false, roomKey: string | null = null) {
  if (import.meta.env.DEV && legacy) {
    const { loadLegacyBattleHost } = await import("../lua/loadLegacyBattleHost");
    const host = await loadLegacyBattleHost();
    const setup = host.gridBattleSetup();
    return mountGridBattle(container, {
      title: "断墙伏击", doors: ["west", "east"], ...setup, stepMs: 65,
      initial: host.gridBattleStart(setup.presets.rally),
      start: (deployment) => host.gridBattleStart(deployment),
      preview: (deployment) => host.gridBattlePreview(deployment),
      tick: () => host.gridBattleTick(),
    });
  }
  const chapter = roomKey === "furnace" ? 102 : roomKey === "rift" ? 103 : undefined;
  const spellbook = roomKey === "spellbook";
  const classSpells = roomKey === "class-spells";
  const sampleSeed = 5;
  const sample = chapter ? generateChapter(catalog, sampleSeed, chapter, true)
    .flatMap((floor) => Object.values(floor.rooms).map((room) => ({ rooms: floor.rooms, room })))
    .find(({ room }) => room.payload.branchEncounter?.theme === roomKey) : undefined;
  const branch = sample?.room.payload.branchEncounter;
  const walls = [{ x: 4, y: 3 }, { x: 4, y: 4 }];
  const presets = {
    rally: [{ x: 2, y: 2 }, { x: 2, y: 1 }, { x: 1, y: 1 }, { x: 1, y: 2 }],
    flank: [{ x: 2, y: 2 }, { x: 2, y: 5 }, { x: 1, y: 6 }, { x: 1, y: 2 }],
  };
  if (classSpells) {
    presets.rally = [{ x: 2, y: 2 }, { x: 1, y: 1 }, { x: 2, y: 3 }, { x: 2, y: 4 }, { x: 1, y: 4 }, { x: 1, y: 3 }];
    presets.flank = flankDeployment(presets.rally, "west");
  }
  const level = chapter === 103 ? 4 : chapter === 102 ? 3 : 2;
  const party = classSpells ? [
    createHero(1, 900003, 5, [82000009]), createHero(2, 900002, 5, [82000008]),
    createHero(3, 900007, 5, [82000007]), createHero(4, 900009, 5, [82000005]),
    createHero(5, 900008, 5, [82000006]), createHero(6, 900004, 5, [82000010]),
  ] : spellbook ? [
    createHero(1, 900002, 3, [82000003]), createHero(2, 900003, 3),
    createHero(3, 900007, 2, [82000004]), createHero(4, 900005, 2, [80002006]),
  ] : [
    createHero(1, 900005, level, [80002006]), createHero(2, 900006, level, [80001013]),
    createHero(3, 900008, level, [80005013]), createHero(4, 900007, level, [80006012, 80006015]),
  ];
  const encounter: Encounter = sample && branch && chapter ? resolveEncounter(sample.room, branch.facing, sampleSeed, chapter) : {
    waves: [classSpells ? [910014, 910003, 910016, 910013, 910019] : spellbook ? [910014, 910016, 910008] : [910003, 910004, 910008]],
    layout: { entrySide: "west", walls, right: classSpells
      ? [{ x: 3, y: 2 }, { x: 3, y: 4 }, { x: 6, y: 1 }, { x: 6, y: 2 }, { x: 8, y: 4 }] : spellbook
      ? [{ x: 5, y: 2 }, { x: 6, y: 2 }, { x: 6, y: 3 }]
      : [{ x: 6, y: 2 }, { x: 6, y: 5 }, { x: 8, y: 2 }] },
    profile: { id: 101001, chapterId: 101, level: 2, initialEnergy: 0, gold: { min: 0, max: 0 },
      budget: { difficulty: "easy", pressureFactor: 0 } },
  };
  const setup = (deployment?: GridPoint[]) =>
    new AutoBattle(encounter, party, classSpells ? 101003 : spellbook ? 101091 : 101001,
      () => ({ stats: {}, resistances: new Set<string>() }), deployment);
  if (branch) {
    presets.rally = setup().snapshot().leftTeam.map((unit) => unit.gridPosition!);
    presets.flank = flankDeployment(presets.rally, branch.facing);
  }
  let battle = setup(presets.rally);
  return mountGridBattle(container, {
    title: classSpells ? "职业法术演练" : spellbook ? "法术演练" : branch?.title ?? "断墙伏击",
    doors: sample ? sample.room.neighbors.map((id) => sideToward(sample.room, sample.rooms[id])) : ["west", "east"],
    entrySide: classSpells || spellbook ? "west" : branch?.facing,
    roomTheme: branch?.theme,
    tacticalBrief: classSpells ? "光环稳住前排，火球术打击扎堆的敌人"
      : spellbook ? "用蛛网堵住前排，飞弹打断敌方专注" : branch?.brief,
    tacticalTargetId: branch?.target,
    walls: [...(encounter.layout.walls ?? [])], presets,
    initial: battle.snapshot(),
    start: (deployment) => {
      battle = setup(deployment);
      return battle.snapshot();
    },
    preview: (deployment) => {
      const preview = setup(deployment);
      const initial = preview.snapshot();
      const events = initial.actionOrder.flatMap(() => preview.tick().events);
      return { initial, events };
    },
    tick: () => battle.tick(),
  });
}

export function mountGridBattle(container: HTMLElement, session: GridSession) {
  const entrySide = session.entrySide ?? "west";
  const view = battleRoomView(session.useMapOrientation ? undefined : entrySide);
  const vertical = entrySide === "north" || entrySide === "south";
  const presetNames = vertical ? { rally: "西路集结", flank: "东西夹击" } : { rally: "北路集结", flank: "南北夹击" };
  const canDeploy = (point: GridPoint) => isDeploymentCell(point, entrySide);
  container.classList.add("grid-demo-host");
  const root = document.createElement("main");
  root.className = "grid-demo";
  root.innerHTML = `
    <header class="grid-heading">
      <div><h1 data-battle-title></h1></div>
      <div class="grid-heading-tools">
        <strong data-status role="status">正在载入战场</strong>
        <button type="button" data-fullscreen hidden aria-label="进入全屏">⛶</button>
      </div>
    </header>
    <p class="grid-instructions">击败敌方小队。点选英雄后可在高亮的部署区布阵。墙壁挡路和射线。</p>
    <div class="grid-layout">
      <section class="grid-map" aria-label="战场">
        <div class="grid-controls">
          <button type="button" data-preset="rally">${presetNames.rally}</button>
          <button type="button" data-preset="flank">${presetNames.flank}</button>
          <button type="button" data-preview disabled>预演首轮</button>
        </div>
        <div class="grid-field-footer">
          <div class="grid-action-banner"><span data-action-banner>选择阵型，准备开战</span></div>
          <div class="grid-team-strip"><span data-allies></span><span data-active></span><span data-enemies></span></div>
        </div>
      </section>
      <aside class="grid-sidebar">
        <h2>英雄小队</h2>
        <div class="grid-roster"></div>
        <div class="grid-actions">
          <button type="button" data-start disabled>开始自动战斗</button>
          <button type="button" data-view-report hidden>查看战报</button>
          <button type="button" data-reset hidden>返回部署</button>
          <button type="button" data-pause hidden>暂停</button>
          <button type="button" data-skip hidden>跳到结算</button>
          <button type="button" data-audio aria-pressed="false">声音关</button>
          <button type="button" data-details aria-expanded="false" aria-controls="grid-battle-details">详情</button>
          <label data-speed-label hidden>速度 <select aria-label="播放速度"><option value="1">1×</option><option value="2">2×</option><option value="4">4×</option></select></label>
        </div>
        <div class="grid-battle-details" id="grid-battle-details">
          <details class="grid-opening" hidden><summary>首轮行动</summary><ol data-opening></ol></details>
          <details class="grid-inspect" open>
            <summary>单位详情</summary>
            <div data-inspect aria-label="单位详情"></div>
          </details>
          <details class="grid-history" open>
            <summary>战斗记录</summary>
            <ol class="grid-log" aria-label="战斗记录" tabindex="0"></ol>
          </details>
        </div>
      </aside>
    </div>
    <dialog class="game-outcome grid-report-screen" aria-labelledby="grid-report-title">
      <header class="grid-report-heading">
        <h2 id="grid-report-title">战斗结算</h2>
      </header>
      <div class="grid-report-content">
        <section class="grid-result" hidden aria-label="战斗结算">
          <p data-result-reason></p>
          <p class="grid-report-rewards" data-result-rewards hidden></p>
          <table><thead><tr><th>英雄</th><th>生命</th><th>伤害</th><th>承伤</th><th>治疗</th></tr></thead>
          <tbody data-result-rows></tbody></table>
        </section>
      </div>
    </dialog>`;
  container.replaceChildren(root);
  root.querySelector<HTMLElement>("[data-battle-title]")!.textContent = session.title;

  const { walls, presets } = session;
  let deployment = presets.rally.slice();
  let snapshot = session.initial;
  let preset: keyof typeof presets | null = "rally";
  let selected = 0;
  let phase: "setup" | "running" | "finished" = "setup";
  let timer: number | undefined;
  let paused = false;
  let skipping = false;
  let audioEnabled = false;
  const audio = new GridBattleAudio();
  const totals = new Map<string, Totals>();
  const forecast = new Map<string, "left" | "right" | "both">();
  const forecastWebs = new Set<string>();
  const forecastBlast = new Set<string>();
  let inspectedId = snapshot.leftTeam[0]?.id;
  let inspectionSignature = "";
  let recordedRound = 0;
  let settlement: RunBattleSettlement | undefined;

  const status = root.querySelector<HTMLElement>("[data-status]")!;
  const { room, arena, board } = createGridRoom("战斗房间", session.doors, entrySide, view);
  if (session.roomTheme) room.dataset.theme = session.roomTheme;
  const effectsLayer = document.createElement("div");
  effectsLayer.className = "grid-effects";
  effectsLayer.setAttribute("aria-hidden", "true");
  arena.append(effectsLayer);
  root.querySelector(".grid-controls")?.after(room);
  const banner = root.querySelector<HTMLElement>("[data-action-banner]")!;
  if (session.entrySide) banner.textContent = session.tacticalBrief ?? `从${roomSides[entrySide]}门进入，选择阵型`;
  const compact = window.matchMedia("(max-width: 720px)");
  const layout = root.querySelector<HTMLElement>(".grid-layout")!;
  const details = root.querySelector<HTMLElement>(".grid-battle-details")!;
  const actions = root.querySelector<HTMLElement>(".grid-actions")!;
  const reportScreen = root.querySelector<HTMLDialogElement>(".grid-report-screen")!;
  const reportHeading = root.querySelector<HTMLElement>(".grid-report-heading")!;
  const headingTools = root.querySelector<HTMLElement>(".grid-heading-tools")!;
  const fullscreen = root.querySelector<HTMLButtonElement>("[data-fullscreen]")!;
  const detailsToggle = root.querySelector<HTMLButtonElement>("[data-details]")!;
  const unitDetails = root.querySelector<HTMLDetailsElement>(".grid-inspect")!;
  const reportContent = root.querySelector<HTMLElement>(".grid-report-content")!;
  const viewReport = root.querySelector<HTMLButtonElement>("[data-view-report]")!;
  const history = root.querySelector<HTMLDetailsElement>(".grid-history")!;
  if (compact.matches) history.open = false;
  const roster = root.querySelector<HTMLElement>(".grid-roster")!;
  const log = root.querySelector<HTMLOListElement>(".grid-log")!;
  const start = root.querySelector<HTMLButtonElement>("[data-start]")!;
  const reset = root.querySelector<HTMLButtonElement>("[data-reset]")!;
  const speed = root.querySelector<HTMLSelectElement>("select")!;
  const speedLabel = root.querySelector<HTMLElement>("[data-speed-label]")!;
  const pause = root.querySelector<HTMLButtonElement>("[data-pause]")!;
  const skip = root.querySelector<HTMLButtonElement>("[data-skip]")!;
  const audioToggle = root.querySelector<HTMLButtonElement>("[data-audio]")!;
  const preview = root.querySelector<HTMLButtonElement>("[data-preview]")!;
  const opening = root.querySelector<HTMLDetailsElement>(".grid-opening")!;
  const openingList = root.querySelector<HTMLOListElement>("[data-opening]")!;
  const inspection = root.querySelector<HTMLElement>("[data-inspect]")!;
  const allyCount = root.querySelector<HTMLElement>("[data-allies]")!;
  const enemyCount = root.querySelector<HTMLElement>("[data-enemies]")!;
  const activeUnit = root.querySelector<HTMLElement>("[data-active]")!;
  const report = root.querySelector<HTMLElement>(".grid-result")!;
  const reportRows = root.querySelector<HTMLTableSectionElement>("[data-result-rows]")!;
  const reportReason = root.querySelector<HTMLElement>("[data-result-reason]")!;
  const reportRewards = root.querySelector<HTMLElement>("[data-result-rewards]")!;
  const presetButtons = [...root.querySelectorAll<HTMLButtonElement>("[data-preset]")!];

  function syncFullscreen() {
    const label = document.fullscreenElement ? "退出全屏" : "进入全屏";
    fullscreen.setAttribute("aria-label", label);
    fullscreen.title = label;
  }

  if (document.fullscreenEnabled && typeof document.documentElement.requestFullscreen === "function") {
    fullscreen.hidden = false;
    fullscreen.addEventListener("click", async () => {
      try {
        if (document.fullscreenElement) await document.exitFullscreen();
        else await document.documentElement.requestFullscreen();
      } catch {
        // The battle already fills the available viewport when native fullscreen is unavailable.
      }
    });
    document.addEventListener("fullscreenchange", syncFullscreen);
    syncFullscreen();
  }

  function showDetails(show: boolean) {
    root.dataset.detailsOpen = String(show);
    detailsToggle.setAttribute("aria-expanded", String(show));
    if (show) details.scrollTop = 0;
  }

  detailsToggle.addEventListener("click", () => showDetails(root.dataset.detailsOpen !== "true"));
  let latestMove: { heroId: string; trail: GridPoint[] } | null = null;
  let latestCast: { heroId: string; targets: string[] } | null = null;
  const cells = gridPoints.map((point) => {
    const tile = document.createElement("button");
    tile.type = "button";
    tile.className = "grid-tile";
    tile.dataset.cell = coordinate(point);
    tile.dataset.wall = String(walls.some((wall) => sameCell(wall, point)));
    tile.dataset.deploy = String(canDeploy(point));
    tile.addEventListener("click", () => {
      if (phase === "setup" && canDeploy(point)) {
        const occupant = deployment.findIndex((entry) => sameCell(entry, point));
        if (occupant >= 0) {
          selected = occupant;
        } else {
          deployment[selected] = point;
          preset = null;
          clearForecast();
        }
        inspectedId = snapshot.leftTeam[selected]?.id;
      } else if (tile.dataset.unitId) {
        inspectedId = tile.dataset.unitId;
        unitDetails.open = true;
        showDetails(true);
      }
      render();
    });
    const screen = view.cell(point);
    return { tile, order: (screen.y - 1) * view.columns + screen.x };
  });

  board.append(...cells.slice().sort((a, b) => a.order - b.order).map(({ tile }) => tile));
  const tiles = cells.map(({ tile }) => tile);
  const effects = new GridBattleEffects(effectsLayer, tiles);
  const rosterButtons = snapshot.leftTeam.map((_, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.addEventListener("click", () => {
      if (phase === "setup") selected = index;
      inspectedId = snapshot.leftTeam[index]?.id;
      render();
    });
    roster.append(button);
    return button;
  });

  function renderUnit(tile: HTMLButtonElement, unit: UnitState | undefined) {
    tile.querySelector(".grid-token")?.remove();
    if (!unit) return;
    const token = createGridToken(unit, unit.isAlive);
    const statuses = unitStatuses(unit);
    if (unit.isAlive && statuses.length) {
      const marker = document.createElement("span");
      marker.className = "grid-state-marker";
      marker.textContent = unit.isChanting ? "吟" : unit.isConcentrating ? "专" : String(statuses.length);
      marker.title = statuses.join("、");
      token.append(marker);
    }
    tile.append(token);
  }

  function showReport(show: boolean) {
    if (reportScreen.open === show) return;
    layout.hidden = show;
    detailsToggle.hidden = show;
    viewReport.textContent = show ? "返回战场" : "查看战报";
    if (show) {
      reportHeading.append(status);
      reportScreen.append(actions);
      reportContent.append(history);
      showDetails(false);
      reportScreen.showModal();
      reportContent.scrollTop = 0;
    } else {
      reportScreen.close();
      headingTools.prepend(status);
      details.before(actions);
      details.append(history);
      details.scrollTop = 0;
    }
  }

  viewReport.addEventListener("click", () => {
    showReport(!reportScreen.open);
    viewReport.focus({ preventScroll: true });
  });
  reportScreen.addEventListener("cancel", (event) => {
    event.preventDefault();
    showReport(false);
    viewReport.focus({ preventScroll: true });
  });

  function render() {
    const setup = phase === "setup";
    const units = [...snapshot.leftTeam, ...snapshot.rightTeam];
    let statusLabel: string;
    if (setup) {
      statusLabel = "战前部署";
    } else if (snapshot.result) {
      statusLabel = `${resultNames[snapshot.result.winner]} · 第 ${snapshot.round} 轮`;
    } else {
      statusLabel = `${paused ? "已暂停" : skipping ? "正在结算" : "自动战斗"} · 第 ${Math.max(snapshot.round, 1)} 轮`;
    }
    if (status.textContent !== statusLabel) status.textContent = statusLabel;
    const phaseChanged = root.dataset.phase !== phase;
    root.dataset.phase = phase;
    start.hidden = phase === "running";
    start.disabled = false;
    if (phase === "finished") {
      start.textContent = !session.onContinue ? "重播当前布阵"
        : settlement?.rewardKind === "feat_levelup" ? "选择专长"
        : settlement?.rewardKind ? "领取奖励" : "继续探索";
    } else {
      start.textContent = "开始自动战斗";
    }
    reset.hidden = setup || !!session.onContinue;
    viewReport.hidden = phase !== "finished";
    speedLabel.hidden = phase !== "running" || skipping;
    pause.hidden = phase !== "running" || skipping;
    pause.textContent = paused ? "继续战斗" : "暂停";
    skip.hidden = phase !== "running" || skipping;
    preview.disabled = !setup;
    allyCount.textContent = `我方 ${visibleCount(snapshot.leftTeam)}/${snapshot.leftTeam.length}`;
    const reserve = snapshot.reserveRemaining ?? 0;
    enemyCount.textContent = `敌军 ${visibleCount(snapshot.rightTeam)}/${snapshot.rightTeam.length}${reserve > 0 ? ` · 后备 ${reserve}` : ""}`;
    const actor = units.find((unit) => unit.id === snapshot.activeHeroId);
    activeUnit.textContent = actor && phase === "running" ? `${actor.name}行动中` : "";
    report.hidden = !snapshot.result || setup;
    if (phaseChanged) {
      showReport(phase === "finished");
      if (phase === "finished") start.focus({ preventScroll: true });
    }
    for (const button of presetButtons) {
      button.disabled = !setup;
      button.setAttribute("aria-pressed", String(button.dataset.preset === preset));
    }
    board.dataset.preset = preset ?? "custom";
    for (const [index, point] of gridPoints.entries()) {
      const tile = tiles[index];
      const allies = snapshot.leftTeam.filter((unit, unitIndex) =>
        sameCell(setup ? deployment[unitIndex] : unit.gridPosition, point));
      const enemies = snapshot.rightTeam.filter((unit) => sameCell(unit.gridPosition, point));
      const nearby = [...allies, ...enemies];
      const unit = nearby.find((candidate) => candidate.isAlive) ?? nearby[0];
      tile.disabled = !unit && (!setup || !canDeploy(point));
      tile.dataset.unit = unit?.name ?? "";
      tile.dataset.unitId = unit?.id ?? "";
      tile.dataset.forecast = setup ? forecast.get(coordinate(point)) ?? "" : "";
      const webbed = setup ? forecastWebs.has(coordinate(point)) : snapshot.gridWebs?.some((cell) => sameCell(cell, point));
      const guarded = !setup && snapshot.gridGuardians?.some((cell) => sameCell(cell, point));
      const blast = setup && forecastBlast.has(coordinate(point));
      tile.toggleAttribute("data-web", Boolean(webbed));
      tile.toggleAttribute("data-guardians", Boolean(guarded));
      tile.toggleAttribute("data-blast", blast);
      tile.dataset.team = unit?.team ?? "";
      tile.dataset.alive = String(unit?.isAlive ?? false);
      const tacticalTarget = setup && unit?.team === "right" && unit.configId === session.tacticalTargetId
        && session.tacticalTargetId !== undefined;
      tile.toggleAttribute("data-tactical-target", tacticalTarget);
      tile.dataset.selected = String(unit?.id === inspectedId && (setup || Boolean(unit)));
      tile.dataset.active = String(phase === "running" && !!unit && unit.id === snapshot.activeHeroId);
      let action = "";
      if (unit && latestCast?.heroId === unit.id) action = "cast";
      else if (unit && latestCast?.targets.includes(unit.id)) action = "target";
      else if (unit && latestMove?.heroId === unit.id) action = "move";
      else if (latestMove?.trail.some((entry) => sameCell(entry, point))) action = "trail";
      tile.dataset.action = action;
      const terrain = tile.dataset.wall === "true" ? "石墙，阻挡通行" : "";
      tile.setAttribute("aria-label", [coordinate(point), terrain, webbed && "蛛网区域", guarded && "灵体卫士范围",
        blast && "火球术范围", unit?.name, tacticalTarget && "优先目标"].filter(Boolean).join(" "));
      const signature = unit && `${unit.id}:${unit.hp}:${unit.isAlive}:${unitStatuses(unit).join(",")}`;
      if (tile.dataset.contents !== (signature ?? "")) {
        tile.dataset.contents = signature ?? "";
        renderUnit(tile, unit);
      }
    }
    for (const [index, button] of rosterButtons.entries()) {
      const unit = snapshot.leftTeam[index];
      const point = setup ? deployment[index] : unit.gridPosition;
      button.textContent = `${unit.name} · ${point ? coordinate(point) : ""} · ${unit.hp}/${unit.maxHp}`;
      button.setAttribute("aria-pressed", String(unit.id === inspectedId));
    }
    const index = snapshot.leftTeam.findIndex((unit) => unit.id === inspectedId);
    const inspected = units.find((unit) => unit.id === inspectedId);
    if (inspected) renderInspection(inspected, setup && index >= 0 ? deployment[index] : inspected.gridPosition);
  }

  function renderInspection(unit: UnitState, point: GridPoint | undefined) {
    const signature = JSON.stringify([unit.id, unit.hp, unit.tempHp, unit.ac, unit.hit, unit.initiative,
      unitStatuses(unit), unit.gridSkills, unit.gridResistances, unit.gridMovement, unit.gridBasicAttacks, unit.gridMartialArts, unit.ultimateCharges, point]);
    if (signature === inspectionSignature) return;
    inspectionSignature = signature;
    const title = document.createElement("strong");
    title.textContent = `${unit.name} · ${unit.team === "left" ? "我方" : "敌军"}${point ? ` · ${coordinate(point)}` : ""}`;
    const attributes = document.createElement("p");
    attributes.textContent = `生命 ${unit.hp}/${unit.maxHp}${unit.tempHp ? ` +${unit.tempHp} 临时` : ""} · 护甲 ${unit.ac} · 先攻 ${unit.initiative}`;
    const statuses = document.createElement("p");
    statuses.textContent = [...unitStatuses(unit), ...(unit.gridResistances ?? []).map((kind) => `${kind}抗性`)].join("、");
    const skills = document.createElement("ul");
    for (const skill of Array.isArray(unit.gridSkills) ? unit.gridSkills : []) {
      const info = [skill.name, skillKinds[skill.kind] ?? "技能"];
      if (skill.range) info.push(`射程 ${skill.range} 格`);
      if (skill.approach) info.push(`接近 ${skill.approach} 格`);
      if (skill.cooldown > 0) info.push(`冷却 ${skill.cooldown} 轮`);
      const item = listItem(info.join(" · "));
      if (skill.description) {
        const description = document.createElement("small");
        description.textContent = skill.description;
        item.append(document.createElement("br"), description);
      }
      skills.append(item);
    }
    const identity = document.createElement("div");
    identity.className = "grid-inspect-identity";
    identity.dataset.team = unit.team;
    identity.dataset.alive = String(unit.isAlive);
    const summary = document.createElement("div");
    summary.append(title, attributes);
    identity.append(createGridPortrait(unit, unit.isAlive), summary);
    inspection.replaceChildren(identity);
    if (unit.gridMovement != null && unit.gridBasicAttacks != null) {
      const action = document.createElement("p");
      action.textContent = `移动 ${unit.gridMovement} 格/回合 · 基础普攻 ${unit.gridBasicAttacks} 击`;
      if (unit.gridMartialArts) action.textContent += " · 疾风连击";
      inspection.append(action);
    }
    if (statuses.textContent) inspection.append(statuses);
    if (skills.children.length) inspection.append(skills);
  }

  function clearForecast() {
    forecast.clear();
    forecastWebs.clear();
    forecastBlast.clear();
    if (phase === "setup" && !opening.hidden) banner.textContent = session.tacticalBrief ?? "选择阵型，准备开战";
    opening.hidden = true;
    opening.open = false;
    openingList.replaceChildren();
  }

  function stats(id: unknown) {
    const key = String(id ?? "");
    let entry = totals.get(key);
    if (!entry) {
      entry = { dealt: 0, received: 0, healed: 0 };
      totals.set(key, entry);
    }
    return entry;
  }

  function appendLog(text: string, type: string, skillId?: unknown) {
    const row = listItem(text);
    row.dataset.event = type;
    if (skillId) row.dataset.skillId = String(skillId);
    log.append(row);
  }

  function renderResult() {
    if (!snapshot.result) return;
    const { winner, reason } = snapshot.result;
    const summary = settlement?.summary;
    reportRewards.hidden = !summary?.won;
    reportRewards.textContent = summary?.won ? formatBattleRewards(summary) : "";
    reportReason.textContent = winner === "draw" ? reason : winner === "left" ? "敌军已全部倒下。" : "我方队伍已全部倒下。";
    reportRows.replaceChildren(...snapshot.leftTeam.map((unit) => {
      const { dealt, received, healed } = stats(unit.id);
      const row = document.createElement("tr");
      const values = [unit.name, unit.isAlive ? `${unit.hp}/${unit.maxHp}` : "倒下", dealt, received, healed];
      for (const [index, value] of values.entries()) {
        const cell = document.createElement(index === 0 ? "th" : "td");
        cell.textContent = String(value);
        row.append(cell);
      }
      return row;
    }));
  }

  function addEvents(events: BattleEvent[], previouslyAlive: Map<string, string>) {
    const recordScroller = compact.matches ? details : log;
    const followsLatest = history.open && recordScroller.scrollHeight - recordScroller.scrollTop - recordScroller.clientHeight < 40;
    for (const event of events) {
      const { payload } = event;
      if (event.type === "TurnStarted" && Number(payload.round) > recordedRound) {
        recordedRound = Number(payload.round);
        appendLog(`第 ${recordedRound} 轮`, "Round");
      }
      if (event.type === "DamageDealt") {
        const damage = Math.max(0, Number(payload.damage) || 0);
        stats(payload.attackerId).dealt += damage;
        stats(payload.targetId).received += damage;
      } else if (event.type === "HealReceived") {
        stats(payload.healerId).healed += Math.max(0, Number(payload.healAmount) || 0);
      }
      if (event.type === "GridUnitMoved") {
        const { heroId, from, path } = event.payload;
        latestMove = { heroId: String(heroId), trail: [from as GridPoint, ...(path as GridPoint[]).slice(0, -1)] };
        latestCast = null;
      }
      if (event.type === "SkillCastStarted") {
        const { heroId, targets } = event.payload;
        latestCast = {
          heroId: String(heroId),
          targets: Array.isArray(targets) ? targets.map(({ id }) => String(id)) : [],
        };
        latestMove = null;
      }
      const text = eventText(event);
      if (!text) continue;
      banner.textContent = text;
      appendLog(text, event.type, event.payload.skillId);
    }
    for (const unit of [...snapshot.leftTeam, ...snapshot.rightTeam]) {
      if (unit.isAlive) previouslyAlive.delete(unit.id);
    }
    for (const name of previouslyAlive.values()) appendLog(`${name}倒下`, "HeroDied");
    if (followsLatest) recordScroller.scrollTop = recordScroller.scrollHeight;
  }

  function stopPlayback() {
    window.clearInterval(timer);
    timer = undefined;
  }

  for (const button of presetButtons) {
    button.addEventListener("click", () => {
      preset = button.dataset.preset as keyof typeof presets;
      deployment = presets[preset].slice();
      clearForecast();
      render();
    });
  }
  preview.addEventListener("click", () => {
    clearForecast();
    const { events, initial } = session.preview(deployment);
    const sides = new Map([...initial.leftTeam, ...initial.rightTeam].map((unit) => [unit.id, unit.team]));
    for (const event of events) {
      if (event.type === "GridUnitMoved") {
        const side = sides.get(String(event.payload.heroId));
        const cell = coordinate(event.payload.to as GridPoint);
        if (side) forecast.set(cell, forecast.has(cell) && forecast.get(cell) !== side ? "both" : side);
      }
      if (Array.isArray(event.payload.cells)) {
        const zone = event.type === "SpellZoneCreated" ? forecastWebs : event.type === "SpellAreaHit" ? forecastBlast : undefined;
        for (const point of event.payload.cells as GridPoint[]) zone?.add(coordinate(point));
      }
      const text = eventText(event);
      if (text) openingList.append(listItem(text));
    }
    if (!openingList.children.length) openingList.append(listItem("首轮没有移动或施法。"));
    opening.hidden = false;
    opening.open = true;
    showDetails(true);
    banner.textContent = [
      forecastBlast.size && "焰纹标示火球术范围", forecastWebs.size && "织纹标示蛛网范围", "圆圈标示移动终点",
    ].filter(Boolean).join("，");
    render();
  });

  audioToggle.addEventListener("click", () => {
    audioEnabled = !audioEnabled;
    audioToggle.setAttribute("aria-pressed", String(audioEnabled));
    audioToggle.textContent = audioEnabled ? "声音开" : "声音关";
    void audio.setEnabled(audioEnabled);
  });

  function resumePlayback() {
    const playbackSpeed = Number(speed.value);
    timer = window.setInterval(() => {
      try {
        const events: BattleEvent[] = [];
        for (let step = 0; step < (skipping ? 16 : 1); step += 1) {
          const previous = new Map([...snapshot.leftTeam, ...snapshot.rightTeam].filter((unit) => unit.isAlive).map((unit) => [unit.id, unit.name]));
          const frame = session.tick();
          snapshot = frame.snapshot;
          addEvents(frame.events, previous);
          for (const event of frame.events) events.push(event);
          if (snapshot.result) {
            settlement = frame.settlement;
            phase = "finished";
            stopPlayback();
            renderResult();
            audio.finish(snapshot.result.winner === "left");
            break;
          }
        }
        render();
        if (!skipping) {
          effects.play(events, [...snapshot.leftTeam, ...snapshot.rightTeam], playbackSpeed);
          audio.playEvents(events);
        }
      } catch (error) {
        stopPlayback();
        pause.hidden = true;
        skip.hidden = true;
        status.textContent = session.onContinue ? "战斗运行失败，请重新载入本局" : "战斗运行失败，可返回部署后重试";
        console.error(error);
      }
    }, skipping ? 65 : (session.stepMs ?? actionIntervalMs) / playbackSpeed);
  }

  speed.addEventListener("change", () => {
    if (phase !== "running" || paused || skipping) return;
    stopPlayback();
    resumePlayback();
  });

  pause.addEventListener("click", () => {
    paused = !paused;
    effects.setPaused(paused);
    if (paused) stopPlayback();
    else resumePlayback();
    render();
  });

  skip.addEventListener("click", () => {
    stopPlayback();
    paused = false;
    skipping = true;
    effects.clear();
    render();
    resumePlayback();
  });

  function resetPresentation(label: string) {
    stopPlayback();
    paused = skipping = false;
    latestMove = latestCast = null;
    settlement = undefined;
    recordedRound = 0;
    totals.clear();
    clearForecast();
    showDetails(false);
    effects.clear();
    banner.textContent = label;
    log.replaceChildren();
    reportRows.replaceChildren();
  }

  start.addEventListener("click", () => {
    if (phase === "finished" && session.onContinue) {
      start.disabled = true;
      session.onContinue();
      return;
    }
    try {
      snapshot = session.start(deployment);
    } catch (error) {
      banner.textContent = "无法开始战斗，请检查部署后重试。";
      console.error(error);
      return;
    }
    resetPresentation("双方接敌");
    phase = "running";
    if (audioEnabled) void audio.setEnabled(true);
    render();
    resumePlayback();
  });
  reset.addEventListener("click", () => {
    resetPresentation("选择阵型，准备开战");
    snapshot = session.start(deployment);
    phase = "setup";
    render();
  });
  render();
  const entrance = entrySide && room.querySelector<HTMLElement>('[data-entry="true"]');
  if (entrance) void animatePassage(room, entrance, "arrive", '.grid-tile[data-team="left"] .grid-token');

  return { cleanup: () => {
    document.removeEventListener("fullscreenchange", syncFullscreen);
    reportScreen.close();
    stopPlayback();
    effects.clear();
    audio.dispose();
  } };
}
