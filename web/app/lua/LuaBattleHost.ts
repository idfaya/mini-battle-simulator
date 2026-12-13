import * as fengari from "fengari";
import type { ExpeditionEngine } from "../game/expeditionEngine";
import type { BattleCommand, BattleEvent, BattleSnapshot, GridPoint } from "../types/battle";
import type { RunActionResponse, RunBattleSettlement, RunLiteSnapshot, RunSnapshot } from "../types/roguelike";
import { normalizeEvent } from "./eventBridge";

const { lua, lauxlib, lualib, to_jsstring, to_luastring } = fengari;
const cacheNonce =
  typeof import.meta !== "undefined" && import.meta.env && import.meta.env.DEV
    ? String(Date.now())
    : "";
const assetUrl = (path: string) => {
  const base = typeof document !== "undefined" ? document.baseURI : window.location.href;
  const url = new URL(path, base);
  // Avoid stale cached lua assets during local development.
  if (cacheNonce) {
    url.searchParams.set("v", cacheNonce);
  }
  return url;
};

type LuaManifest = {
  entry: string;
  modules: Array<{ path: string; moduleName: string }>;
};

async function readWebSource(path: string) {
  const response = await fetch(assetUrl(`lua/project/${path}`), { cache: "no-store" });
  if (!response.ok) throw new Error(`无法载入 Lua 资源 ${path} (${response.status})`);
  return response.text();
}

export class LuaBattleHost implements ExpeditionEngine {
  private L: lua.State;

  private static readLuaString(value: unknown): string {
    if (typeof value === "string") {
      return value;
    }
    if (value == null) {
      return "";
    }
    return to_jsstring(value as Parameters<typeof to_jsstring>[0]);
  }

  static async create(readSource = readWebSource): Promise<LuaBattleHost> {
    const host = new LuaBattleHost();
    await host.bootstrap(readSource);
    return host;
  }

  private constructor() {
    this.L = lauxlib.luaL_newstate();
    lualib.luaL_openlibs(this.L);
  }

  private async bootstrap(readSource: (path: string) => string | Promise<string>) {
    const manifest = JSON.parse(await readSource("manifest.json")) as LuaManifest;
    await Promise.all(
      manifest.modules.map(async (module) => {
        const source = await readSource(module.path);
        this.preloadModule(module.moduleName, source);
      }),
    );

    const entrySource = await readSource(manifest.entry);
    this.runChunk(entrySource, manifest.entry);
  }

  private assertOk(status: number, context: string) {
    if (status !== lua.LUA_OK) {
      const error = LuaBattleHost.readLuaString(lua.lua_tostring(this.L, -1));
      lua.lua_pop(this.L, 1);
      throw new Error(`${context}: ${error}`);
    }
  }

  private preloadModule(moduleName: string, source: string) {
    lua.lua_getglobal(this.L, to_luastring("package"));
    lua.lua_getfield(this.L, -1, to_luastring("preload"));

    const loadStatus = lauxlib.luaL_loadstring(this.L, to_luastring(source));
    this.assertOk(loadStatus, `load module ${moduleName}`);

    lua.lua_setfield(this.L, -2, to_luastring(moduleName));
    lua.lua_pop(this.L, 2);
  }

  private runChunk(source: string, filename: string) {
    const status = lauxlib.luaL_loadstring(this.L, to_luastring(source));
    this.assertOk(status, `load ${filename}`);
    this.assertOk(lua.lua_pcall(this.L, 0, 0, 0), `exec ${filename}`);
  }

  private callApi<T>(name: string, payload?: unknown): T {
    lua.lua_getglobal(this.L, to_luastring("MiniBattleWebApi"));
    lua.lua_getfield(this.L, -1, to_luastring(name));

    const jsonPayload = payload === undefined ? "" : JSON.stringify(payload);
    lua.lua_pushstring(this.L, to_luastring(jsonPayload));

    this.assertOk(lua.lua_pcall(this.L, 1, 1, 0), `call MiniBattleWebApi.${name}`);

    const raw = LuaBattleHost.readLuaString(lua.lua_tostring(this.L, -1));
    lua.lua_pop(this.L, 2);
    return JSON.parse(raw) as T;
  }

  gridBattleSetup() {
    return this.callApi<{ walls: GridPoint[]; presets: Record<"rally" | "flank", GridPoint[]> }>("grid_battle_setup");
  }

  gridBattleStart(deployment: GridPoint[]) {
    return this.callApi<BattleSnapshot>("grid_battle_start", deployment);
  }

  gridBattlePreview(deployment: GridPoint[]) {
    return this.callApi<{ events: BattleEvent[]; initial: BattleSnapshot }>("grid_battle_preview", deployment);
  }

  gridBattleTick() {
    return this.callApi<{ events: BattleEvent[]; snapshot: BattleSnapshot }>("grid_battle_tick");
  }

  deployRunGridBattle(deployment: GridPoint[]) {
    return this.callApi<BattleSnapshot>("deploy_run_grid_battle", { deployment, preview: false });
  }

  previewRunGridBattle(deployment: GridPoint[]) {
    return this.callApi<{ events: BattleEvent[]; initial: BattleSnapshot }>("deploy_run_grid_battle", { deployment, preview: true });
  }

  tickRunGridBattle() {
    return this.callApi<{ events: BattleEvent[]; snapshot: BattleSnapshot; settlement?: RunBattleSettlement }>("tick_run_grid_battle");
  }

  async initBattle(config?: unknown): Promise<BattleSnapshot> {
    return this.callApi<BattleSnapshot>("init_battle", config);
  }

  async tick(deltaMs: number): Promise<{ events: BattleEvent[]; snapshot: BattleSnapshot }> {
    const events = this.callApi<BattleEvent[]>("tick", { deltaMs }).map(normalizeEvent);
    const snapshot = this.callApi<BattleSnapshot>("get_snapshot");
    return { events, snapshot };
  }

  async queueCommand(command: BattleCommand): Promise<boolean> {
    const result = this.callApi<{ accepted: boolean }>("queue_command", command);
    return result.accepted;
  }

  async restart(config?: unknown): Promise<BattleSnapshot> {
    return this.callApi<BattleSnapshot>("restart_battle", config);
  }

  async startRun(config?: unknown): Promise<RunSnapshot> {
    return this.callApi<RunSnapshot>("start_run", config);
  }

  async tickRun(deltaMs: number): Promise<{ events: BattleEvent[]; snapshot: RunLiteSnapshot }> {
    // 单次 fengari↔JS 调用同时拿到事件流与战斗段所需的 lite 快照，
    // 避免每帧再走一次 get_run_snapshot 全量序列化。
    const result = this.callApi<{ events: BattleEvent[]; snapshot: RunLiteSnapshot }>("tick_run_combined", {
      deltaMs,
    });
    return {
      events: (result.events ?? []).map(normalizeEvent),
      snapshot: result.snapshot,
    };
  }

  async getRunSnapshot(): Promise<RunSnapshot> {
    return this.callApi<RunSnapshot>("get_run_snapshot");
  }

  async choosePath(nodeId: number): Promise<RunActionResponse> {
    return this.callApi<RunActionResponse>("choose_path", { nodeId });
  }

  async enterNode(): Promise<RunActionResponse> {
    return this.callApi<RunActionResponse>("enter_node");
  }

  async chooseReward(index: number): Promise<RunActionResponse> {
    // 当 rewardState.kind === "feat_levelup" 时，会路由到
    // roguelike/feat_picker.lua 的 FeatPicker.Pick(state, index)；其它 reward
    // kind 走 RoguelikeReward.ApplyReward。两条路径在 Lua 侧统一由
    // RoguelikeRun.ChooseReward 分发。
    return this.callApi<RunActionResponse>("choose_reward", { index });
  }

  async chooseEventOption(optionId: number): Promise<RunActionResponse> {
    return this.callApi<RunActionResponse>("choose_event_option", { optionId });
  }

  async continueEvent(): Promise<RunActionResponse> {
    return this.callApi<RunActionResponse>("continue_event");
  }

  async shopBuy(goodsId: number): Promise<RunActionResponse> {
    return this.callApi<RunActionResponse>("shop_buy", { goodsId });
  }

  async shopRefresh(): Promise<RunActionResponse> {
    return this.callApi<RunActionResponse>("shop_refresh");
  }

  async shopLeave(): Promise<RunActionResponse> {
    return this.callApi<RunActionResponse>("shop_leave");
  }

  async promoteBenchHero(benchRosterId: number): Promise<RunActionResponse> {
    return this.callApi<RunActionResponse>("promote_bench_hero", { benchRosterId });
  }

  async swapBenchWithTeam(benchRosterId: number, teamRosterId: number): Promise<RunActionResponse> {
    return this.callApi<RunActionResponse>("swap_bench_with_team", { benchRosterId, teamRosterId });
  }

  async campChoose(actionId: number): Promise<RunActionResponse> {
    return this.callApi<RunActionResponse>("camp_choose", { actionId });
  }

  async stairUse(): Promise<RunActionResponse> {
    return this.callApi<RunActionResponse>("stair_use");
  }

  async stairLeave(): Promise<RunActionResponse> {
    return this.callApi<RunActionResponse>("stair_leave");
  }

  async queueRunBattleCommand(command: BattleCommand): Promise<boolean> {
    const result = this.callApi<{ accepted: boolean }>("queue_run_battle_command", command);
    return result.accepted;
  }

  async playCard(cardUid: string, targetId?: string): Promise<RunActionResponse> {
    const result = this.callApi<RunActionResponse>("play_card", { cardUid, targetId });
    return {
      ...result,
      events: (result.events ?? []).map(normalizeEvent),
    };
  }

  async endTurn(): Promise<RunActionResponse> {
    const result = this.callApi<RunActionResponse>("end_turn", {});
    return {
      ...result,
      events: (result.events ?? []).map(normalizeEvent),
    };
  }

  async restartRun(config?: unknown): Promise<RunSnapshot> {
    return this.callApi<RunSnapshot>("restart_run", config);
  }
}
