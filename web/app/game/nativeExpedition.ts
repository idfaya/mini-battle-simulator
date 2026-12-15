import { classHitDie, maxHp, pacedHp, type AbilityModifiers } from "./ability5e";
import { AutoBattle, createHero, type Hero } from "./combat";
import { catalog, classes, data, events, feats, heroes, trinkets, type EffectParams, type EventOutcome, type Feat, type Item } from "./content";
import { generateChapter, generateHiddenFloor, type DungeonFloor, type DungeonRoom } from "./dungeon";
import { encounterXp, resolveEncounter, roomLayout, type Encounter } from "./encounter";
import type { ExpeditionEngine, ExpeditionOptions } from "./expeditionEngine";
import { SeededRandom } from "./rng";
import type { BattleEvent, GridPoint, RoomSide } from "../types/battle";
import type {
  EventState, LastBattleSummary, RewardOption, RewardState, RunActionResponse, RunPhase, RunSnapshot, ShopState,
} from "../types/roguelike";

const accepted = (): RunActionResponse => ({ accepted: true });
const rejected = (reason: string): RunActionResponse => ({ accepted: false, reason });
const copy = <T>(data: T): T => JSON.parse(JSON.stringify(data)) as T;
const opposite: Record<RoomSide, RoomSide> = { north: "south", south: "north", east: "west", west: "east" };
const roomSide = (from: DungeonRoom, to: DungeonRoom): RoomSide => from.gridX > to.gridX ? "east"
  : from.gridX < to.gridX ? "west" : from.gridY > to.gridY ? "south" : "north";
const levelForXp = (xp: number) => data.thresholds.filter((threshold) => xp >= threshold).length;

export type Provisions = "food" | "gold" | "rescue";
export type Departure = { roster: number[]; pack: Provisions; expanded: boolean };
export type Checkpoint = ReturnType<NativeExpedition["checkpoint"]>;

export class NativeExpedition implements ExpeditionEngine {
  private floors: DungeonFloor[] = [];
  private party: Hero[] = [];
  private phase: RunPhase = "map";
  private chapter = 101;
  private seed = 1;
  private random = new SeededRandom(1);
  private depth = 1;
  private current = 0;
  private entry?: RoomSide;
  private next?: number;
  private cleared = new Set<number>();
  private visited = new Set<number>();
  private shops = new Map<number, ShopState>();
  private equipment: Item[] = [];
  private blessings: Item[] = [];
  private trophies: Item[] = [];
  private gold = 100;
  private food = 1;
  private xp = 0;
  private levelsPending = 0;
  private message = "";
  private eventState: EventState | null = null;
  private eventBattle?: number;
  private pendingChest = false;
  private pendingRecruit = false;
  private reward: RewardState | null = null;
  private rewardFeats: { hero: Hero; feat: Feat }[] = [];
  private encounter?: Encounter;
  private battle?: AutoBattle;
  private battleSeed = 1;
  private deployed = false;
  private summary: LastBattleSummary | null = null;
  private chapterResult: RunSnapshot["chapterResult"] = null;
  private pendingBoss = false;
  private hidden?: DungeonFloor;
  private hiddenRoute?: { depth: number; roomId: number; doorId: number };
  private hiddenDone = false;

  private rescues = 0;
  private victories = 0;
  private journal: string[] = [];

  private note(text: string) {
    this.journal.unshift(`第${this.chapter - 100}章 · ${this.depth}层　${text}`);
    this.journal.length = Math.min(this.journal.length, 32);
  }

  useSupply(rescue: boolean) {
    if (this.phase !== "map" && this.phase !== "stair") return false;
    if (rescue) {
      if (!this.rescues || !this.party.some(hero => hero.hp <= 0)) return false;
      this.rescues--;
      this.rest(0, 0.6);
      this.message = "救援包扶起了一名队友";
    } else {
      if (!this.food || !this.party.some(hero => hero.hp < hero.maxHp)) return false;
      this.food--;
      this.rest(0.35, 0.3);
      this.message = "消耗一份食物，小队已休整";
    }
    this.note(this.message);
    return true;
  }

  private persistentFields() {
    return {
      floors: this.floors, party: this.party, phase: this.phase, chapter: this.chapter, seed: this.seed,
      depth: this.depth, current: this.current, entry: this.entry, equipment: this.equipment,
      blessings: this.blessings, trophies: this.trophies, gold: this.gold, food: this.food, xp: this.xp,
      levelsPending: this.levelsPending, message: this.message, eventState: this.eventState,
      eventBattle: this.eventBattle, pendingChest: this.pendingChest, pendingRecruit: this.pendingRecruit,
      reward: this.reward, battleSeed: this.battleSeed, summary: this.summary, chapterResult: this.chapterResult,
      pendingBoss: this.pendingBoss, hidden: this.hidden, hiddenRoute: this.hiddenRoute, hiddenDone: this.hiddenDone,
      rescues: this.rescues, victories: this.victories, journal: this.journal,
    };
  }

  // Battles resume at deployment, before the first action.
  checkpoint() {
    const encounter = this.phase === "battle" ? this.encounter : undefined;
    return {
      ...this.persistentFields(),
      random: this.random.currentState, cleared: [...this.cleared], visited: [...this.visited], shops: [...this.shops],
      rewardFeats: this.reward?.kind === "feat_levelup"
        ? this.rewardFeats.map(({ hero, feat }) => ({ heroId: hero.id, featId: feat.id })) : [],
      encounter: encounter && { ...encounter, layout: { ...encounter.layout, holdRight: [...(encounter.layout.holdRight ?? [])] } },
    };
  }

  async restore(save: Checkpoint) {
    const { random, cleared, visited, shops, rewardFeats, encounter } = save;
    // Only restore known data fields. Missing optional fields must clear previous values.
    const fields = Object.keys(this.persistentFields()) as (keyof Checkpoint)[];
    Object.assign(this, Object.fromEntries(fields.map(key => [key, save[key]])));
    this.random = new SeededRandom(random);
    this.cleared = new Set(cleared);
    this.visited = new Set(visited);
    this.shops = new Map(shops);
    this.rewardFeats = rewardFeats.map(({ heroId, featId }) => {
      const hero = this.party.find(h => h.id === heroId);
      const feat = feats.find(f => f.id === featId);
      if (!hero || !feat) throw new Error("专长存档不兼容");
      return { hero, feat };
    });
    this.next = undefined;
    this.deployed = false;
    this.encounter = encounter && { ...encounter, layout: { ...encounter.layout, holdRight: new Set(encounter.layout.holdRight) } };
    this.battle = this.phase === "battle" ? this.createBattle() : undefined;
    return this.getRunSnapshot();
  }

  async startRun(options: ExpeditionOptions, departure?: Departure) {
    this.victories = 0;
    this.journal = [];
    this.rescues = departure?.pack === "rescue" ? 1 : 0;
    this.seed = options.seed;
    this.random = new SeededRandom(this.seed);
    this.chapter = options.chapterId;
    this.xp = 0;
    this.levelsPending = 0;
    this.gold = data.chapters[this.chapter]?.startGold ?? 100;
    this.food = data.chapters[this.chapter]?.startFood ?? 1;
    this.equipment = [];
    this.blessings = [];
    this.trophies = [];
    this.chapterResult = null;
    if (departure?.pack === "gold") this.gold += 40;
    if (departure?.pack === "food") this.food++;
    if (departure?.expanded) this.food++;
    const selection = departure?.roster ?? [900005, 900001, 900007, 900002, 900008, 900009].slice(0, data.chapters[this.chapter]?.initialHeroCount ?? 4);
    if (departure && (selection.length !== 4 || new Set(selection).size !== 4 || selection.some(id => !heroes[id]))) {
      throw new Error("请选择四名不同的英雄");
    }
    this.party = selection.map((id, index) => createHero(index + 1, id, 1));
    this.openChapter();
    return this.getRunSnapshot();
  }

  private openChapter() {
    this.floors = generateChapter(catalog, this.seed, this.chapter, true);
    this.depth = 1;
    this.current = this.floors[0].startRoomId;
    this.visited = new Set([this.current]);
    this.cleared = new Set();
    this.shops = new Map();
    this.hidden = undefined;
    this.hiddenRoute = undefined;
    this.hiddenDone = false;
    this.entry = undefined;
    this.battle = undefined;
    this.encounter = undefined;
    this.eventState = null;
    this.eventBattle = undefined;
    this.pendingBoss = false;
    this.rewardFeats = [];
    this.summary = null;
    this.reward = null;
    this.pendingRecruit = false;
    this.pendingChest = false;
    this.next = undefined;
    this.phase = "map";
    this.message = "";
  }

  private floor() {
    return this.depth === 9 && this.hidden ? this.hidden : this.floors[this.depth - 1];
  }

  private room() { return this.floor().rooms[this.current]; }

  private rest(percent: number, revivePercent = 0, single = false) {
    const dead = revivePercent > 0 ? this.party.find((hero) => hero.hp <= 0) : undefined;
    const pool = single ? this.party.filter((hero) => hero.hp > 0).sort((a, b) => a.hp / a.maxHp - b.hp / b.maxHp).slice(0, 1) : this.party;
    for (const hero of pool) if (hero.hp > 0) hero.hp = Math.min(hero.maxHp, hero.hp + Math.floor(hero.maxHp * percent));
    if (dead) dead.hp = Math.max(1, Math.floor(dead.maxHp * revivePercent));
  }

  private exitRoom() {
    this.cleared.add(this.current);
    this.eventState = null;
    this.eventBattle = undefined;
    this.phase = "map";
  }

  async choosePath(roomId: number) {
    if ((this.phase !== "map" && this.phase !== "stair") || !this.room().neighbors.includes(roomId)) {
      this.next = undefined;
      return rejected("room_unreachable");
    }
    this.next = roomId;
    return accepted();
  }

  async enterNode() {
    if (!this.next || (this.phase !== "map" && this.phase !== "stair")) return rejected("room_not_selected");
    const previous = this.room();
    this.current = this.next;
    this.next = undefined;
    const here = this.room();
    this.entry = roomSide(previous, here);
    if (!this.visited.has(this.current)) this.note(here.title);
    this.visited.add(this.current);
    this.message = "";
    this.summary = null;
    this.eventState = null;
    this.battle = undefined;
    this.encounter = undefined;

    if (here.roomType === "stair_up" || here.roomType === "stair_down") {
      this.phase = "stair";
    } else if (here.roomType === "shop") {
      if (!this.shops.has(here.id)) this.shops.set(here.id, this.makeShop(here.payload.shopId ?? 101001));
      this.phase = "shop";
    } else if (this.cleared.has(here.id)) {
      this.phase = "map";
    } else if (here.roomType === "battle_normal" || here.roomType === "battle_elite" || here.roomType === "boss") {
      if (here.roomType === "boss" && this.chapter === 101 && this.depth === 5) this.rest(0.35, 0.5);
      this.openBattle();
    } else if (here.roomType === "event") {
      const event = events[here.payload.eventId ?? 0];
      if (event) this.eventState = { ...copy(event), chapterId: this.chapter };
      this.phase = event ? "event" : "map";
    } else if (here.roomType === "equip") {
      this.pendingChest = true;
      this.offerReward();
    } else if (here.roomType === "camp") {
      this.rest(1, 1);
      this.message = "营地安息，全队回满并清状态";
      this.exitRoom();
    } else this.exitRoom();
    return accepted();
  }

  private switchFloor(depth: number, roomId: number) {
    this.depth = depth;
    this.current = roomId;
    this.entry = undefined;
    this.visited.add(roomId);
    this.next = undefined;
    this.phase = "stair";
  }

  async stairUse() {
    if (this.phase !== "stair") return rejected("not_in_stair");
    if (this.depth === 9 && this.hiddenRoute) {
      this.switchFloor(this.hiddenRoute.depth, this.hiddenRoute.doorId);
      return accepted();
    }
    if (this.hidden && this.current === this.hiddenRoute?.doorId) {
      this.switchFloor(9, this.hidden.startRoomId);
      return accepted();
    }
    const down = this.room().roomType === "stair_down";
    const destination = this.depth + (down ? 1 : -1);
    const floor = this.floors[destination - 1];
    const target = floor && (down ? floor.upStairRoomId : floor.downStairRoomId);
    if (!target) return rejected("no_stair");
    this.switchFloor(destination, target);
    return accepted();
  }

  async stairLeave() {
    if (this.phase !== "stair") return rejected("not_in_stair");
    this.exitRoom();
    return accepted();
  }

  async campChoose(_id: number) {
    return rejected("营地已自动休整");
  }

  async chooseEventOption(optionId: number) {
    if (this.phase !== "event" || !this.eventState || this.eventState.result) return rejected("event_unavailable");
    const event = events[this.eventState.id];
    const option = event?.options.find((value) => value.id === optionId);
    if (!option) return rejected("invalid_option");
    const price = option.costValue ?? 0;
    if (option.costType === "gold" && this.gold < price) return rejected("not_enough_gold");
    if (option.costType === "gold") this.gold -= price;
    let outcome: EventOutcome = option;
    if (option.skillCheck) {
      const { ability, dc, results } = option.skillCheck;
      const key = (ability === "athletics" ? "str" : ability === "perception" ? "wis" : "int") as keyof AbilityModifiers;
      const actor = this.party.filter((hero) => hero.hp > 0).sort((a, b) => (b.modifiers[key] ?? 0) - (a.modifiers[key] ?? 0))[0];
      const modifier = actor?.modifiers[key] ?? 0;
      const roll = this.random.integer(1, 20);
      const total = roll + modifier;
      const tier = roll === 20 ? "critSuccess" : roll === 1 ? "critFailure" : total >= dc ? "success" : "failure";
      this.eventState.lastSkillCheck = { ability, roll, modifier, total, dc, tier, heroName: actor?.name };
      outcome = results[tier] ?? option;
    }
    const summary = this.applyOutcome(outcome);
    this.note(option.label + " · " + summary);
    const check = this.eventState.lastSkillCheck;
    this.eventState.result = {
      title: "事件结果", optionLabel: option.label, summary,
      actionLabel: this.eventBattle ? "进入战斗" : "继续探索",
      details: check ? [`${check.heroName ?? "小队"} · d20(${check.roll}) + ${check.modifier} = ${check.total} / DC${check.dc}`] : [],
    };
    return accepted();
  }

  private grant(items: Item[], item?: Item) {
    if (!item) return;
    const index = items.findIndex((old) => old.id === item.id
      || Boolean(item.mutuallyExclusiveGroup && item.mutuallyExclusiveGroup === old.mutuallyExclusiveGroup));
    if (index < 0) items.push(item);
    else items[index] = item;
  }

  private applyOutcome({ resultType, result }: EventOutcome) {
    if (resultType === "grant_gold") {
      const gold = result.gold ?? result.goldDelta ?? 0;
      this.gold = Math.max(0, this.gold + gold);
      return gold > 0 ? `获得 ${gold} 金币` : "事件已结束";
    }
    if (resultType === "team_heal_pct") {
      this.rest(result.value ?? result.healPct ?? 0.25);
      return "小队生命已恢复";
    }
    if (resultType === "revive_one") {
      this.rest(0, result.healPct ?? 0.5);
      return "一名倒下的队友已复活";
    }
    if (resultType === "grant_equipment") {
      const item = data.equipment[result.equipmentId ?? 0];
      this.grant(this.equipment, item);
      return item ? `获得 ${item.name}` : "事件已结束";
    }
    if (resultType === "grant_blessing") {
      const item = data.blessings[result.blessingId ?? 0];
      this.grant(this.blessings, item);
      return item ? `获得 ${item.name}` : "事件已结束";
    }
    if (resultType === "trigger_battle") {
      this.eventBattle = result.battleId;
      return "敌人靠近了";
    }
    if (resultType === "unlock_hidden_floor") {
      if (!this.hidden) {
        const floor = this.floor();
        const door = this.room().neighbors.map((id) => floor.rooms[id])
          .find((next) => next.roomType === "empty" || (next.roomType !== "boss" && next.roomType !== "stair_down" && next.roomType !== "stair_up"));
        if (door) {
          this.hidden = generateHiddenFloor(catalog, this.seed, this.chapter, true);
          this.hiddenRoute = { depth: this.depth, roomId: this.current, doorId: door.id };
          door.roomType = "stair_down";
          door.title = "隐藏层入口";
          door.payload = {};
          return "裂隙打开了相邻房间的隐藏楼梯";
        }
      }
      return "裂隙恢复了平静";
    }
    return "事件已结束";
  }

  async continueEvent() {
    if (this.phase !== "event" || !this.eventState?.result) return rejected("event_unresolved");
    const encounter = this.eventBattle;
    this.eventState = null;
    this.eventBattle = undefined;
    if (encounter) this.openBattle(encounter);
    else this.exitRoom();
    return accepted();
  }

  private makeShop(shopId: number): ShopState {
    const shop = data.shops[shopId] ?? data.shops[101001]!;
    const basePrice = Math.min(...shop.stock.flatMap((id) => {
      const item = data.goods[id];
      return item?.goodsType === "equipment" && item.rarity === "common" ? [item.price] : [];
    }));
    return { shopId, name: shop.name, refreshCost: shop.refreshCost, maxRefresh: shop.maxRefresh, refreshCount: 0,
      goods: shop.stock.flatMap((id) => {
        const good = data.goods[id];
        if (!good) return [];
        const item = good.goodsType === "equipment" ? data.equipment[good.refId ?? 0] : data.blessings[good.refId ?? 0];
        const type = good.payload?.effectType;
        const name = item?.name ?? (type === "revive_one" ? "复活卷轴" : type === "remove_one_curse" ? "净化药剂" : "治疗药水");
        return [{ goodsId: id, goodsType: good.goodsType, refId: good.refId, name, description: item?.description,
          price: type === "revive_one" ? (Number.isFinite(basePrice) ? basePrice : 68) * (this.chapter >= 103 ? 4 : 3) : good.price,
          rarity: good.rarity, sold: false }];
      }) };
  }

  async shopBuy(goodsId: number) {
    const sold = this.shops.get(this.current)?.goods.find((item) => item.goodsId === goodsId);
    const good = data.goods[goodsId];
    if (this.phase !== "shop" || !sold || !good) return rejected("not_in_shop");
    if (sold.sold) return rejected("already_sold");
    if (this.gold < sold.price) return rejected("not_enough_gold");
    if (good.payload?.effectType === "revive_one" && this.party.every((hero) => hero.hp > 0)) return rejected("no_fallen_hero");
    this.gold -= sold.price;
    sold.sold = true;
    if (good.goodsType === "equipment") this.grant(this.equipment, data.equipment[good.refId ?? 0]);
    else if (good.goodsType === "blessing") this.grant(this.blessings, data.blessings[good.refId ?? 0]);
    else if (good.payload?.effectType === "revive_one") this.rest(0, good.payload.healPct ?? 0.5);
    else if (good.payload?.effectType === "team_heal_pct") this.rest(good.payload.value ?? good.payload.healPct ?? 0.3);
    else if (good.payload?.effectType === "remove_one_curse") {
      const curse = this.blessings.findIndex((blessing) => blessing.effectType.startsWith("curse"));
      if (curse >= 0) this.blessings.splice(curse, 1);
    }
    this.message = `已购买 ${sold.name}`;
    this.note(this.message);
    return accepted();
  }

  async shopRefresh() {
    const shop = this.shops.get(this.current);
    if (this.phase !== "shop" || !shop || shop.refreshCount >= shop.maxRefresh) return rejected("refresh_unavailable");
    if (this.gold < shop.refreshCost) return rejected("not_enough_gold");
    this.gold -= shop.refreshCost;
    const next = this.makeShop(shop.shopId);
    next.refreshCount = shop.refreshCount + 1;
    this.shops.set(this.current, next);
    return accepted();
  }

  async shopLeave() {
    if (this.phase !== "shop") return rejected("not_in_shop");
    this.phase = "map";
    return accepted();
  }

  private bonuses(hero: Hero) {
    const stats: EffectParams = {};
    const resistances = new Set<string>();
    for (const item of [...this.equipment, ...this.blessings, ...this.trophies]) {
      if (item.params?.classIds && !item.params.classIds.includes(hero.classId)) continue;
      for (const [field, value] of Object.entries(item.params ?? {})) {
        if (typeof value === "number") {
          const numeric = stats as Record<string, number | undefined>;
          numeric[field] = (numeric[field] ?? 0) + value;
        }
      }
      if (item.effectType === "team_damage_resistance" && item.params.damageKind) resistances.add(item.params.damageKind);
    }
    return { stats, resistances };
  }

  private openBattle(fixed?: number) {
    this.encounter = resolveEncounter(this.room(), this.entry ?? "west", this.seed, this.chapter, fixed);
    this.battleSeed = this.random.integer(1, 2147483646);
    this.deployed = false;
    this.battle = this.createBattle();
    this.phase = "battle";
  }

  private createBattle(deployment?: GridPoint[]) {
    if (!this.encounter) throw new Error("当前没有战斗");
    return new AutoBattle(this.encounter, this.party, this.battleSeed, (hero) => this.bonuses(hero), deployment);
  }

  deployRunGridBattle(deployment: GridPoint[]) {
    if (this.phase !== "battle" || this.deployed) throw new Error("当前无法部署");
    this.battle = this.createBattle(deployment);
    this.deployed = true;
    return this.battle.snapshot();
  }

  previewRunGridBattle(deployment: GridPoint[]) {
    if (this.phase !== "battle" || this.deployed) throw new Error("当前无法预演");
    const preview = this.createBattle(deployment);
    const initial = preview.snapshot();
    const events: BattleEvent[] = [];
    for (let i = 0; i < initial.actionOrder.length; ++i) events.push(...preview.tick().events);
    return { initial, events };
  }

  tickRunGridBattle() {
    if (!this.battle) throw new Error("当前没有战斗");
    if (!this.deployed) return { events: [], snapshot: this.battle.snapshot() };
    const frame = this.battle.tick();
    if (frame.snapshot.result && this.phase === "battle") this.settle(frame.snapshot);
    return { ...frame, settlement: frame.snapshot.result ? { summary: this.summary ?? undefined, rewardKind: this.reward?.kind } : undefined };
  }

  private settle(snapshot: ReturnType<AutoBattle["snapshot"]>) {
    const encounter = this.encounter!;
    const winner = snapshot.result?.winner;
    const size = snapshot.leftTeam.length;
    for (const unit of snapshot.leftTeam) {
      const hero = this.party.find((member) => String(member.id) === unit.id);
      if (hero) hero.hp = unit.hp;
    }
    this.summary = { won: winner === "left", earnedGold: 0, expReward: 0, battleNodeId: this.current,
      result: snapshot.result ?? undefined };
    if (winner !== "left") {
      this.note(this.room().title + " · 落败");
      this.phase = "failed";
      this.chapterResult = { success: false, reason: snapshot.result?.reason ?? "team_wipe" };
      return;
    }
    const { min, max } = encounter.profile.gold;
    const gold = this.random.integer(min, max);
    const exp = Math.round(encounterXp(encounter.waves.flat(), size) * (this.chapter === 101 ? 2.3 : 2));
    this.summary.earnedGold = gold;
    this.summary.expReward = exp;
    this.victories++;
    this.note(this.room().title + " · 胜利 +" + gold + " 金");
    this.gold += gold;
    const previousLevel = levelForXp(this.xp);
    this.xp += exp;
    this.levelsPending += levelForXp(this.xp) - previousLevel;
    this.rest(data.chapters[this.chapter]?.postBattleRest.healPct ?? 0.2);
    this.cleared.add(this.current);
    if (this.room().roomType === "boss") {
      const trophy = trinkets.find((item) => Number(String(item.id).slice(0, 3)) === this.chapter && !this.trophies.some(({ id }) => id === item.id));
      if (trophy) this.grant(this.trophies, trophy);
      if (this.depth === 9) {
        this.hiddenDone = true;
        const second = trinkets.find((item) => Number(String(item.id).slice(0, 3)) === this.chapter && !this.trophies.some(({ id }) => id === item.id));
        if (second) this.grant(this.trophies, second);
      } else this.pendingBoss = true;
      this.pendingChest = true;
    } else if (this.room().roomType === "battle_elite") this.pendingChest = true;
    this.offerReward();
  }

  private featOptions() {
    const available: { hero: Hero; feat: Feat }[][] = [];
    for (const hero of this.party) {
      if (!hero.hp) continue;
      const owned = new Set(hero.ownedFeats);
      const eligible = feats.filter((feat) => feat.classId === hero.classId && feat.level > hero.level && !owned.has(feat.id)
        && (feat.level === 3 ? feat.trunk === "T1" || feat.treeSlot === "T1"
          : feat.level === 5 ? feat.trunk === "T2" || feat.treeSlot === "T2" : feat.level === 10 ? feat.isCapstone
          : !feat.isCapstone && !["R", "T1", "T2"].includes(feat.treeSlot ?? ""))
        && (!feat.prerequisites?.length || (feat.requireAllPrerequisites
          ? feat.prerequisites.every((id) => owned.has(id)) : feat.prerequisites.some((id) => owned.has(id)))));
      const level = Math.min(...eligible.map((feat) => feat.level));
      const nearest = eligible.filter((feat) => feat.level === level).map((feat) => ({ hero, feat }));
      if (nearest.length) available.push(nearest);
    }
    const choices: { hero: Hero; feat: Feat }[] = [];
    while (available.length && choices.length < 3) {
      const list = available.splice(this.random.integer(0, available.length - 1), 1)[0];
      const item = this.random.pick(list);
      if (item) choices.push(item);
    }
    return choices;
  }

  private offerReward() {
    this.reward = null;
    if (this.levelsPending > 0) {
      this.rewardFeats = this.featOptions();
      if (this.rewardFeats.length) {
        this.reward = { kind: "feat_levelup", groupId: 0, pendingLevels: this.levelsPending,
          options: this.rewardFeats.map(({ hero, feat }) => ({ featId: feat.id, heroId: hero.configId, rosterId: hero.id,
            heroName: hero.name, classId: hero.classId, level: feat.level, featName: feat.name, featDescription: feat.description,
            tier: feat.tier ?? "small", isSubclassCore: feat.isSubclassCore ?? false })) };
      } else this.levelsPending = 0;
    }
    if (!this.reward && this.pendingChest) {
      const items = Object.values(data.equipment).filter((item): item is Item => Boolean(item && !this.equipment.some(({ id }) => id === item.id)));
      const item = this.random.pick(items);
      const options: RewardOption[] = item
        ? [{ rewardType: "equipment", refId: item.id, label: item.name, description: item.description ?? "收取装备" },
          { rewardType: "gold", value: 40, label: "40 金币", description: "收下金币" }]
        : [{ rewardType: "gold", value: 40, label: "40 金币", description: "收下金币" }];
      this.reward = this.room().roomType === "equip"
        ? { kind: "chest", groupId: 0, options: [options[0]] }
        : { kind: "loot", groupId: 0, options };
    }
    if (this.reward) { this.phase = "reward"; return; }
    if (this.pendingBoss) {
      this.pendingBoss = false;
      const prize = data.chapters[this.chapter]?.chapterClearRewards;
      if (this.chapter === 103) {
        this.chapterResult = { success: true, reason: "三章首领均已击败", gold: this.gold };
        this.phase = "chapter_result";
        return;
      }
      this.gold += prize?.gold ?? 90;
      this.rest(prize?.healPct ?? 1, 0.5);
      ++this.chapter;
      this.openChapter();
      const candidates = Object.values(heroes).filter((hero) => hero && !this.party.some((old) => old.classId === hero.Class));
      if (this.party.length < (prize?.targetTeamSize ?? this.party.length) && candidates.length) {
        this.pendingRecruit = true;
        this.reward = { groupId: 0, kind: "recruit", options: candidates.slice(0, 3).flatMap((hero) => hero ? [
          { rewardType: "recruit", refId: hero.AllyID, label: hero.Name, description: (classes[hero.Class]?.lv1FeatIds ?? []).map(id => feats.find(feat => feat.id === id)?.name).join(" · ") },
        ] : []) };
        this.phase = "reward";
      }
      return;
    }
    this.phase = "map";
  }

  async chooseReward(index: number) {
    if (this.phase !== "reward" || !this.reward) return rejected("no_reward");
    if (this.reward.kind === "feat_levelup") {
      const choice = this.rewardFeats[index - 1];
      if (index !== 0 && !choice) return rejected("invalid_reward");
      if (choice) {
        const { hero, feat } = choice;
        const hp = pacedHp(maxHp(feat.level, classHitDie(hero.classId), hero.modifiers.con));
        hero.hp += Math.max(0, hp - hero.maxHp);
        hero.maxHp = hp;
        this.note(hero.name + " · " + feat.name);
        hero.level = feat.level;
        hero.ownedFeats.push(feat.id);
        hero.effects.push(...feat.effects);
      }
      --this.levelsPending;
    } else {
      const option = this.reward.options[index - 1] as RewardOption | undefined;
      if (!option) return rejected("invalid_reward");
      this.note("获得 " + option.label);
      if (option.rewardType === "gold") this.gold += option.value ?? 0;
      if (option.rewardType === "equipment") this.grant(this.equipment, data.equipment[option.refId ?? 0]);
      if (option.rewardType === "recruit" && option.refId && this.pendingRecruit) {
        this.party.push(createHero(this.party.length + 1, option.refId, Math.max(1, Math.floor(this.party.reduce((total, hero) => total + hero.level, 0) / this.party.length))));
      }
      this.pendingChest = false;
      this.pendingRecruit = false;
      this.cleared.add(this.current);
    }
    this.offerReward();
    return accepted();
  }

  async getRunSnapshot(): Promise<RunSnapshot> {
    const activeFloor = this.floor();
    const here = this.room();
    const currentLevel = levelForXp(this.xp);
    const entry = this.entry;
    const available = this.phase === "map" || this.phase === "stair" ? here.neighbors : [];
    const floors = this.hidden ? [...this.floors, this.hidden] : this.floors;
    const boss = [
      { name: "冰魔", hint: "留意冰魔的两次寒霜强化" },
      { name: "灰烬咏者", hint: "分散站位，贴近守卫避开火球" },
      { name: "雷霆领主", hint: "分开后排，避免雷链连击" },
    ][this.chapter - 101];
    const nodes = floors.flatMap((floor) => Object.values(floor.rooms).map((room) => {
      const visited = this.visited.has(room.id);
      const current = room.id === this.current;
      const selectable = available.includes(room.id);
      const watch = room.payload.skeletonWatch;
      const altar = room.payload.altarEntrySide;
      const branch = room.payload.branchEncounter;
      const showTactics = current && this.phase === "battle";
      return {
        id: room.id, floor: floor.floorDepth, lane: room.id % 1000, gridX: room.gridX, gridY: room.gridY,
        floorGridW: floor.gridW, floorGridH: floor.gridH, nodeType: room.roomType,
        title: visited ? (room.roomType === "boss" && !floor.isHidden ? boss.name : room.title) : "", visited, current, selectable, revealed: visited, titleVisible: visited,
        nextNodeIds: [...room.neighbors], isHiddenFloor: floor.isHidden,
        doorHint: !visited && selectable ? branch?.hint ?? (altar ? "门后传来低声祷告" : watch
          ? room.gridX === here.gridX ? "门后有骨甲碰撞声" : "门后能听见弓弦声" : undefined) : undefined,
        tacticalBrief: showTactics ? branch?.brief ?? (room.roomType === "boss" && !floor.isHidden ? boss.hint : altar ? "绕石柱，先压制治疗祭司" : watch
          ? entry === "east" || entry === "west" ? "侧门 · 绕墙先打弓手" : "正门 · 让前排顶住窄口" : undefined) : undefined,
        tacticalTargetId: showTactics ? branch?.target ?? (altar ? 910016 : undefined) : undefined,
        roomTheme: visited ? branch?.theme : undefined,
        roomWalls: visited && branch ? roomLayout(room, branch.facing).walls : undefined,
      };
    }));
    const stairs = this.phase === "stair" ? {
      direction: here.roomType === "stair_up" ? "up" as const : "down" as const,
      nodeId: this.current, currentFloorDepth: this.depth, isHiddenEntrance: this.hiddenRoute?.doorId === this.current,
    } : null;
    const equipment = this.equipment.map((item) => ({ equipmentId: item.id, name: item.name, rarity: item.rarity,
      code: item.code, slot: item.slot, effectType: item.effectType, effectDescription: item.description }));
    return {
      phase: this.phase, chapterId: this.chapter, currentFloorDepth: this.depth, roomEntrySide: entry, currentNodeId: this.current,
      hiddenFloorInjected: Boolean(this.hidden), hiddenFloorActive: activeFloor.isHidden, hiddenFloorCleared: this.hiddenDone,
      hiddenFloorStairRoomId: this.hiddenRoute?.doorId,
      maxHeroCount: data.chapters[this.chapter]?.initialHeroCount ?? 4, partyLevel: currentLevel, partyExp: this.xp,
      levelProgressExp: this.xp - data.thresholds[currentLevel - 1],
      nextLevelExp: (data.thresholds[currentLevel] ?? data.thresholds[currentLevel - 1]) - data.thresholds[currentLevel - 1],
      gold: this.gold, food: this.food, lastActionMessage: this.message,
      map: { chapterId: this.chapter, floorCount: this.floors.length, startNodeId: this.floors[0].startRoomId,
        bossNodeId: nodes.find((room) => room.nodeType === "boss")?.id ?? 0, nodes,
        edges: nodes.flatMap(({ id, nextNodeIds }) => nextNodeIds.map((toNodeId) => ({ fromNodeId: id, toNodeId }))) },
      team: this.party.map((hero) => ({ heroId: hero.configId, rosterId: hero.id, name: hero.name, classId: hero.classId,
        buildSummary: hero.ownedFeats.flatMap(id => feats.find(feat => feat.id === id)?.name ?? []),
        unitId: String(hero.id), level: hero.level, star: 1, hp: hero.hp, maxHp: hero.maxHp, isDead: hero.hp <= 0 })),
      bench: [], equipments: equipment, blessings: this.blessings.map((item) => ({
        blessingId: item.id, code: item.code, name: item.name, rarity: item.rarity, description: item.description,
      })), trinkets: this.trophies.map((item) => ({
        trinketId: item.id, code: item.code, name: item.name, rarity: item.rarity, description: item.description,
      })),
      eventState: this.eventState ? copy(this.eventState) : null, shopState: this.phase === "shop" ? copy(this.shops.get(this.current)!) : null,
      campState: null, stairState: stairs, rewardState: this.reward ? copy(this.reward) : null,
      lastBattleSummary: this.summary ? copy(this.summary) : null,
      battleSnapshot: this.phase === "battle" ? this.battle?.snapshot() ?? null : null,
      chapterResult: this.chapterResult ? copy(this.chapterResult) : null,
      debug: { availableNextNodeIds: [...available] },
    };
  }
}
