import type { LuaBattleHost } from "./lua/LuaBattleHost";
import type { ExpeditionEngine } from "./game/expeditionEngine";
import { Campaign } from "./game/campaign";
import { createCamp, renderCampaign } from "./ui/camp";
import { NativeExpedition } from "./game/nativeExpedition";
import { flankDeployment } from "./game/grid";
import { CanvasRenderer } from "./render/CanvasRenderer";
import { BattleStore } from "./state/battleStore";
import { RunStore } from "./state/runStore";
import type { BattleSetup, GridPoint } from "./types/battle";
import type { RunSnapshot } from "./types/roguelike";
import { bootstrapGridBattle, mountGridBattle } from "./ui/gridBattle";
import { createControls, renderControls } from "./ui/domControls";
import { roomConnections } from "./ui/expeditionMap";
import { createRunControls, renderRunControls } from "./ui/runControls";

const BATTLE_ENTRANCE_HOLD_MS = 760;

export type AppHandle = {
  cleanup: () => void;
};

export async function bootstrapApp(container: HTMLElement): Promise<AppHandle> {
  const params = new URLSearchParams(window.location.search);
  const mode = params.get("mode");
  const standaloneBattleMode = import.meta.env.DEV && mode === "battle-debug";
  const useLegacy = import.meta.env.DEV && (standaloneBattleMode || params.get("engine") === "lua");
  if (mode && (["auto-battle", "battle", "single-battle", "single"].includes(mode)
    || (mode === "battle-debug" && !standaloneBattleMode))) {
    return bootstrapGridBattle(container, useLegacy, params.get("encounter"));
  }

  const shell = document.createElement("div");
  shell.className = "shell";

  const stage = document.createElement("div");
  stage.className = "stage";

  const diagnostics = document.createElement("pre");
  diagnostics.className = "diagnostics";
  diagnostics.textContent = "正在初始化 Roguelike 第一章运行时...";
  stage.append(diagnostics);

  const panelHost = document.createElement("div");
  panelHost.className = "hud";

  shell.append(stage, panelHost);
  container.replaceChildren(shell);

  const legacyHost = useLegacy ? await (await import("./lua/loadLegacyBattleHost")).loadLegacyBattleHost() : undefined;
  const host = legacyHost ?? new NativeExpedition();
  const renderer = standaloneBattleMode ? new CanvasRenderer() : undefined;
  if (typeof window !== "undefined") {
    (
      window as typeof window & {
        __miniBattleHost?: ExpeditionEngine;
        __miniBattleRenderer?: CanvasRenderer;
      }
    ).__miniBattleHost = host;
    (window as typeof window & { __miniBattleRenderer?: CanvasRenderer }).__miniBattleRenderer = renderer;
  }
  const runStore = new RunStore();

  diagnostics.remove();
  stage.append(renderer?.canvas ?? document.createElement("canvas"));

  const cleanupCallbacks: Array<() => void> = [];
  let cleanedUp = false;
  const isActive = () => !cleanedUp;
  const registerCleanup = (callback: () => void) => {
    cleanupCallbacks.push(callback);
  };
  const cleanup = () => {
    if (cleanedUp) {
      return;
    }
    cleanedUp = true;
    while (cleanupCallbacks.length > 0) {
      const callback = cleanupCallbacks.pop();
      callback?.();
    }
  };

  const syncMobileBattleStageHeight = () => {
    const mobilePortrait = window.matchMedia("(max-width: 720px) and (orientation: portrait)").matches;
    const shellScreen = shell.dataset.screen ?? "";
    const isBattleScreen = shellScreen === "battle";
    if (!mobilePortrait || !isBattleScreen) {
      shell.style.height = "";
      shell.style.maxHeight = "";
      stage.style.height = "";
      stage.style.maxHeight = "";
      return;
    }

    const appStyles = window.getComputedStyle(container);
    const appPaddingTop = Number.parseFloat(appStyles.paddingTop || "0") || 0;
    const appPaddingBottom = Number.parseFloat(appStyles.paddingBottom || "0") || 0;
    const viewportHeight = Math.floor(window.visualViewport?.height ?? window.innerHeight);
    const shellHeight = Math.max(160, viewportHeight - appPaddingTop - appPaddingBottom);
    const panelRect = panelHost.getBoundingClientRect();
    const shellStyles = window.getComputedStyle(shell);
    const shellGap = Number.parseFloat(shellStyles.rowGap || shellStyles.gap || "0") || 0;
    const availableHeight = Math.floor(shellHeight - panelRect.height - shellGap);
    const clampedHeight = Math.max(120, availableHeight);
    shell.style.height = `${shellHeight}px`;
    shell.style.maxHeight = `${shellHeight}px`;
    stage.style.height = `${clampedHeight}px`;
    stage.style.maxHeight = `${clampedHeight}px`;
  };

  const scheduleMobileBattleStageSync = () => {
    window.requestAnimationFrame(syncMobileBattleStageHeight);
  };

  const resizeObserver = new ResizeObserver(() => {
    scheduleMobileBattleStageSync();
  });
  resizeObserver.observe(shell);
  resizeObserver.observe(panelHost);
  registerCleanup(() => {
    resizeObserver.disconnect();
  });
  if (typeof window.visualViewport !== "undefined") {
    const viewport = window.visualViewport;
    viewport.addEventListener("resize", scheduleMobileBattleStageSync);
    viewport.addEventListener("scroll", scheduleMobileBattleStageSync);
    registerCleanup(() => {
      viewport.removeEventListener("resize", scheduleMobileBattleStageSync);
      viewport.removeEventListener("scroll", scheduleMobileBattleStageSync);
    });
  }
  window.addEventListener("resize", scheduleMobileBattleStageSync);
  registerCleanup(() => {
    window.removeEventListener("resize", scheduleMobileBattleStageSync);
  });

  try {
    if (standaloneBattleMode && legacyHost && renderer) {
      await bootstrapStandaloneBattle(
        legacyHost,
        renderer,
        panelHost,
        new BattleStore(),
        shell,
        scheduleMobileBattleStageSync,
        registerCleanup,
        isActive,
        {
          singleBattleMode: false,
          params,
        },
      );
      return { cleanup };
    }

    await bootstrapRunMode(
      container,
      host,
      panelHost,
      stage,
      runStore,
      shell,
      registerCleanup,
      isActive,
      params,
      legacyHost,
    );
    return { cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

async function bootstrapStandaloneBattle(
  host: LuaBattleHost,
  renderer: CanvasRenderer,
  panelHost: HTMLDivElement,
  store: BattleStore,
  shell: HTMLDivElement,
  syncMobileBattleStageHeight: () => void,
  registerCleanup: (callback: () => void) => void,
  isActive: () => boolean,
  options?: {
    singleBattleMode?: boolean;
    params?: URLSearchParams;
  },
) {
  const readIdList = (value: string | null): number[] =>
    (value ?? "")
      .split(/[,\s]+/)
      .map((part) => Number(part.trim()))
      .filter((value) => Number.isFinite(value) && value > 0)
      .slice(0, 6);
  const readNestedIdList = (value: string | null): number[][] =>
    (value ?? "")
      .split("|")
      .map((group) =>
        group
          .split(/[,\s]+/)
          .map((part) => Number(part.trim()))
          .filter((entry) => Number.isFinite(entry) && entry > 0)
          .slice(0, 12),
      )
      .filter((group) => group.length > 0)
      .slice(0, 6);

  const queryHeroIds = readIdList(options?.params?.get("heroes") ?? null);
  const queryEnemyIds = readIdList(options?.params?.get("enemies") ?? null);
  const queryEnemyReserveIds = readIdList(options?.params?.get("enemyReserve") ?? options?.params?.get("reserveEnemies") ?? null);
  const buildFeatIds = readIdList(options?.params?.get("buildFeats") ?? options?.params?.get("fighterFeats") ?? null);
  const buildFeatIdsByHero = readNestedIdList(options?.params?.get("buildFeatsByHero") ?? options?.params?.get("fighterFeatsByHero") ?? null);
  const singleHeroIds = queryHeroIds.length > 0 ? queryHeroIds : [900005, 900001, 900007, 900002];
  const singleEnemyIds = queryEnemyIds.length > 0 ? queryEnemyIds : [910004, 910002, 910003];
  const setup: BattleSetup = {
    level: Number(options?.params?.get("level")) || 1,
    heroCount: options?.singleBattleMode ? singleHeroIds.length : 6,
    enemyCount: options?.singleBattleMode ? singleEnemyIds.length : 6,
    initialEnergy: options?.singleBattleMode ? 90 : 80,
    speed: 1,
    heroIds: options?.singleBattleMode ? singleHeroIds : undefined,
    enemyIds: options?.singleBattleMode ? singleEnemyIds : undefined,
    enemyReserveIds: options?.singleBattleMode && queryEnemyReserveIds.length > 0 ? queryEnemyReserveIds : undefined,
    refreshTurns: options?.singleBattleMode ? Number(options?.params?.get("refreshTurns")) || undefined : undefined,
    refreshOnClear:
      options?.singleBattleMode && options?.params?.has("refreshOnClear")
        ? options?.params?.get("refreshOnClear") !== "false"
        : undefined,
    winRule: options?.singleBattleMode ? options?.params?.get("winRule") ?? undefined : undefined,
    loseRule: options?.singleBattleMode ? options?.params?.get("loseRule") ?? undefined : undefined,
    bossId: options?.singleBattleMode ? options?.params?.get("bossId") ?? undefined : undefined,
    spawnOrder: options?.singleBattleMode ? options?.params?.get("spawnOrder") ?? undefined : undefined,
    buildFeatIds: options?.singleBattleMode && buildFeatIds.length > 0 ? buildFeatIds : undefined,
    buildFeatIdsByHero:
      options?.singleBattleMode && buildFeatIdsByHero.length > 0 ? buildFeatIdsByHero : undefined,
    seed: options?.singleBattleMode ? Number(options?.params?.get("seed")) || 101001 : undefined,
  };
  let speed = setup.speed;
  let autoUltimate = options?.singleBattleMode === true;
  let battleIntroHoldUntil = performance.now() + BATTLE_ENTRANCE_HOLD_MS;

  const toRuntimeConfig = (nextSetup: BattleSetup) => ({
    level: nextSetup.level,
    heroCount: nextSetup.heroCount,
    enemyCount: nextSetup.enemyCount,
    initialEnergy: nextSetup.initialEnergy,
    heroIds: nextSetup.heroIds,
    enemyIds: nextSetup.enemyIds,
    enemyReserveIds: nextSetup.enemyReserveIds,
    refreshTurns: nextSetup.refreshTurns,
    refreshOnClear: nextSetup.refreshOnClear,
    winRule: nextSetup.winRule,
    loseRule: nextSetup.loseRule,
    bossId: nextSetup.bossId,
    spawnOrder: nextSetup.spawnOrder,
    buildFeatIds: nextSetup.buildFeatIds,
    buildFeatIdsByHero: nextSetup.buildFeatIdsByHero,
    seed: nextSetup.seed,
    seedArray: nextSetup.seedArray,
  });

  const castUltimate = async (heroId: string) => {
    await host.queueCommand({ type: "cast_ultimate", heroId });
  };

  const controls = createControls(
    castUltimate,
    async (nextSetup) => {
      Object.assign(setup, nextSetup);
      speed = setup.speed;
      const snapshot = await host.restart(toRuntimeConfig(setup));
      store.setSnapshot(snapshot);
      battleIntroHoldUntil = performance.now() + BATTLE_ENTRANCE_HOLD_MS;
    },
    (nextSpeed) => {
      speed = nextSpeed;
      setup.speed = nextSpeed;
    },
    (enabled) => {
      autoUltimate = enabled;
    },
    setup,
    autoUltimate,
  );
  panelHost.replaceChildren(controls.root);
  shell.dataset.screen = controls.root.dataset.screen ?? "battle";
  syncMobileBattleStageHeight();

  const initialSnapshot = await host.initBattle(toRuntimeConfig(setup));
  store.setSnapshot(initialSnapshot);
  battleIntroHoldUntil = performance.now() + BATTLE_ENTRANCE_HOLD_MS;

  let rafId: number | null = null;
  let lastBattleControlsSignature = "";
  registerCleanup(() => {
    if (rafId != null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  });

  let lastFrame = performance.now();
  let inFlight = false;
  const frame = async (now: number) => {
    if (!isActive()) {
      return;
    }
    const delta = Math.min(120, now - lastFrame);
    lastFrame = now;
    if (now >= battleIntroHoldUntil && !inFlight) {
      inFlight = true;
      const { events, snapshot } = await host.tick(delta * speed);
      inFlight = false;
      if (!isActive()) {
        return;
      }
      store.appendEvents(events);
      store.setSnapshot(snapshot);
      if (autoUltimate && !snapshot.result && snapshot.pendingCommands === 0 && !snapshot.activeHeroId) {
        const readyUnit = snapshot.leftTeam.find((unit) => unit.isAlive && unit.ultimateReady);
        if (readyUnit) {
          await castUltimate(readyUnit.id);
        }
      }
    }
    renderer.renderBattle(store.getState(), now);
    renderControls(controls, store.getState().snapshot, store.getState().log, castUltimate);
    syncMobileBattleStageHeight();
    store.clearTransient(now);
    if (isActive()) {
      rafId = requestAnimationFrame(frame);
    }
  };

  renderer.renderBattle(store.getState(), performance.now());
  renderControls(controls, store.getState().snapshot, store.getState().log, castUltimate);
  syncMobileBattleStageHeight();
  rafId = requestAnimationFrame(frame);
}

async function bootstrapRunMode(
  container: HTMLElement,
  host: ExpeditionEngine,
  panelHost: HTMLDivElement,
  stage: HTMLDivElement,
  runStore: RunStore,
  shell: HTMLDivElement,
  registerCleanup: (callback: () => void) => void,
  isActive: () => boolean,
  params: URLSearchParams,
  legacyHost?: LuaBattleHost,
) {
  const pinnedRunSeed = Number(params.get("seed"));
  const hasPinnedRunSeed = Number.isFinite(pinnedRunSeed) && pinnedRunSeed > 0;
  const native = !hasPinnedRunSeed && host instanceof NativeExpedition ? host : undefined;
  const campaign = native ? new Campaign() : undefined;
  const allocateRunSeed = () => Math.max(1, Math.floor(Date.now() % 2147483647));
  let runSeed = hasPinnedRunSeed ? pinnedRunSeed : allocateRunSeed();
  const runConfig = () => ({ chapterId: 101, seed: runSeed, interactiveDeployment: true });
  container.classList.add("expedition-host");
  shell.classList.add("expedition-shell");
  stage.hidden = true;
  let encounter: AppHandle | null = null;
  const encounterHost = document.createElement("div");
  encounterHost.className = "grid-run-host";

  function closeEncounter() {
    encounter?.cleanup();
    encounter = null;
    encounterHost.remove();
    container.classList.remove("grid-demo-host");
    shell.hidden = false;
  }

  function syncRunSnapshot(snapshot: RunSnapshot, settled = false) {
    if (native && campaign && !settled && isActive()) campaign.save(native.checkpoint());
    if (!isActive()) return;
    const previous = runStore.getState().snapshot;
    runStore.setSnapshot(snapshot);
    const initial = snapshot.battleSnapshot;
    if (snapshot.phase !== "battle" || !initial) {
      renderRunControls(runControls, snapshot, runStore.getState().logs);
      if (native && campaign && camp) {
        if (snapshot.chapterResult) camp.ending();
        else renderCampaign(runControls.infoPanel, runControls.logList, campaign, native.checkpoint(), async rescue => {
          if (native.useSupply(rescue)) syncRunSnapshot(await native.getRunSnapshot());
        }, camp.home);
      }
      if (previous?.phase !== snapshot.phase || previous?.currentNodeId !== snapshot.currentNodeId) {
        container.scrollTop = 0;
      }
      return;
    }
    if (encounter) return;
    if (runControls.eventDialog.open) runControls.eventDialog.close();

    const rally = initial.leftTeam.map((unit): GridPoint => {
      if (!unit.gridPosition) throw new Error("遭遇缺少部署位置");
      return unit.gridPosition;
    });
    const entrySide = snapshot.roomEntrySide;
    const flank = flankDeployment(rally, entrySide ?? "west");
    const node = snapshot.map?.nodes.find((entry) => entry.id === snapshot.currentNodeId);
    const walls = Array.isArray(initial.gridWalls) ? initial.gridWalls : [];
    if (node) {
      runControls.roomView = `${snapshot.chapterId}:${node.id}`;
      runControls.encounterTerrain.set(runControls.roomView, walls);
    }
    shell.hidden = true;
    container.classList.add("grid-demo-host");
    container.append(encounterHost);
    container.scrollTop = 0;
    encounter = mountGridBattle(encounterHost, {
      title: node?.title ?? "地牢遭遇",
      tacticalBrief: node?.tacticalBrief,
      tacticalTargetId: node?.tacticalTargetId,
      roomTheme: node?.roomTheme,
      stepMs: legacyHost ? 65 : undefined,
      doors: [...roomConnections(node, snapshot.map?.nodes ?? []).keys()],
      entrySide,
      useMapOrientation: true,
      walls,
      presets: { rally, flank },
      initial,
      start: (deployment) => host.deployRunGridBattle(deployment),
      preview: (deployment) => host.previewRunGridBattle(deployment),
      tick: () => {
        const frame = host.tickRunGridBattle();
        if (frame.snapshot.result && native && campaign) campaign.save(native.checkpoint());
        return frame;
      },
      onContinue: () => {
        void host.getRunSnapshot().then((next) => {
          if (!isActive()) return;
          closeEncounter();
          runControls.setScreen("map");
          syncRunSnapshot(next, true);
        }).catch((error) => {
          const button = encounterHost.querySelector<HTMLButtonElement>("[data-start]");
          if (button) button.disabled = false;
          console.error(error);
        });
      },
    });
  }

  const runControls = createRunControls({
    onMoveToNode: async (nodeId) => {
      const choice = await host.choosePath(nodeId);
      if (!choice.accepted) return false;
      const entry = await host.enterNode();
      if (!entry.accepted) return false;
      syncRunSnapshot(await host.getRunSnapshot());
      return true;
    },
    onChooseEventOption: async (optionId) => {
      const result = await host.chooseEventOption(optionId);
      if (!result.accepted) throw new Error(result.reason ?? "事件选择失败");
      syncRunSnapshot(await host.getRunSnapshot());
    },
    onContinueEvent: async () => {
      const result = await host.continueEvent();
      if (!result.accepted) throw new Error(result.reason ?? "事件结算失败");
      syncRunSnapshot(await host.getRunSnapshot());
    },
    onChooseReward: async (index) => {
      const result = await host.chooseReward(index);
      if (!result.accepted) throw new Error(result.reason ?? "奖励选择失败");
      syncRunSnapshot(await host.getRunSnapshot());
    },
    onShopBuy: async (goodsId) => {
      await host.shopBuy(goodsId);
      syncRunSnapshot(await host.getRunSnapshot());
    },
    onShopRefresh: async () => {
      await host.shopRefresh();
      syncRunSnapshot(await host.getRunSnapshot());
    },
    onShopLeave: async () => {
      await host.shopLeave();
      syncRunSnapshot(await host.getRunSnapshot());
    },
    onPromoteBenchHero: async (benchRosterId) => {
      await legacyHost?.promoteBenchHero(benchRosterId);
      syncRunSnapshot(await host.getRunSnapshot());
    },
    onSwapBenchWithTeam: async (benchRosterId, teamRosterId) => {
      await legacyHost?.swapBenchWithTeam(benchRosterId, teamRosterId);
      syncRunSnapshot(await host.getRunSnapshot());
    },
    onCampChoose: async (actionId) => {
      await host.campChoose(actionId);
      syncRunSnapshot(await host.getRunSnapshot());
    },
    onStairUse: async () => {
      await host.stairUse();
      syncRunSnapshot(await host.getRunSnapshot());
    },
    onStairLeave: async () => {
      await host.stairLeave();
      syncRunSnapshot(await host.getRunSnapshot());
    },
    onRestart: async () => {
      if (camp) return camp.home();
      if (!hasPinnedRunSeed) {
        runSeed = allocateRunSeed();
      }
      const restarted = await host.startRun(runConfig());
      runStore.clearLogs();
      runControls.roomView = null;
      runControls.encounterTerrain.clear();
      runControls.roomEvents.clear();
      syncRunSnapshot(restarted);
    },
  });
  const camp = campaign && native ? createCamp(container, campaign, async (resume, seed) => {
    const profile = campaign.profile;
    runSeed = seed ?? allocateRunSeed();
    const run = resume && profile.active
      ? await native.restore(structuredClone(profile.active))
      : await native.startRun(runConfig(), profile);
    runStore.clearLogs();
    runControls.roomView = null;
    runControls.pendingDoorId = null;
    runControls.encounterTerrain.clear();
    runControls.roomEvents.clear();
    runControls.setScreen("map");
    syncRunSnapshot(run);
  }) : undefined;
  panelHost.replaceChildren(runControls.root);
  registerCleanup(() => {
    camp?.remove();
    closeEncounter();
    container.classList.remove("expedition-host");
  });
  if (camp) camp.home();
  else syncRunSnapshot(await host.startRun(runConfig()));
}
