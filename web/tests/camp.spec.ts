import { test, expect } from "playwright/test";
import type { NativeExpedition } from "../app/game/nativeExpedition";
import { campaignKey } from "../app/game/campaign";

test.use({ viewport: { width: 320, height: 640 }, isMobile: true, hasTouch: true });

test("choose a party, return, reload and withdraw without touching seeded runs", async ({ page }) => {
  await page.goto("/");
  const camp = page.locator(".frontier");
  const fits = async () => expect(await camp.evaluate(el => el.scrollHeight <= el.clientHeight + 1)).toBe(true);
  await fits();
  await camp.getByText("武僧").tap();
  await fits();
  await camp.getByText("游侠").tap();
  await camp.getByText("钱袋").tap();
  await camp.getByText("踏入山道").tap();
  await expect(page.locator(".expedition-status")).toContainText("140");
  await expect(page.locator(".expedition-status")).toContainText("游侠");
  await page.getByText("物资", { exact: true }).tap();
  await expect(page.getByText(/用餐 ×1/)).toBeDisabled();
  await page.getByText(/暂回营地/).tap();
  await expect(camp).toContainText("继续远征");
  await page.goto("/?seed=117");
  await expect(camp).toHaveCount(0);
  await page.goto("/");
  await camp.getByText("继续远征").tap();
  await expect(page.locator(".expedition-status")).toContainText("游侠");
  await page.reload();
  await camp.getByText("撤回队伍").tap();
  await camp.getByText("确认撤回").tap();
  await camp.getByText("远征纪事").tap();
  await expect(camp).toContainText("游侠");
  const seed = await page.evaluate(key => JSON.parse(localStorage.getItem(key)!).history[0].seed, campaignKey);
  await camp.getByText("重走这张地图").tap();
  await camp.getByText("重走 #" + seed).tap();
  expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key)!).active.seed, campaignKey)).toBe(seed);
  await page.reload();
  await camp.getByText("撤回队伍").tap();
  await camp.getByText("确认撤回").tap();
  await page.reload();
  await expect(camp).toContainText("远征纪事 · 2");
  await expect(camp).toContainText("踏入山道");
});

test("reload before and after a real battle preserves the room and counts the win once", async ({ page }) => {
  await page.addInitScript(() => { Date.now = () => 117; });
  await page.goto("/");
  const read = () => page.evaluate(key => JSON.parse(localStorage.getItem(key)!), campaignKey);
  const enter = async (id: number) => {
    await page.locator(`.grid-room-door[data-node-id="${id}"]`).tap();
    await page.locator("[data-enter-door]").tap();
    await expect.poll(async () => (await read()).active.current).toBe(id);
  };
  await page.getByText("踏入山道").tap();
  await enter(1003);
  await enter(1005);
  await page.getByRole("button", { name: "下楼", exact: true }).tap();
  await page.getByRole("dialog", { name: "楼梯" }).getByRole("button", { name: "下楼", exact: true }).tap();
  await enter(2004);
  await page.getByText("开始自动战斗").tap();
  await page.reload();
  await page.getByText("继续远征").tap();
  await page.getByText("开始自动战斗").tap();
  await page.getByRole("button", { name: "跳到结算" }).tap();
  await expect.poll(async () => (await read()).wins).toBe(1);
  const settled = await read();
  expect(settled.active.phase).not.toBe("battle");
  await page.reload();
  await page.getByText("继续远征").tap();
  expect(await read()).toEqual(settled);
});

test("each fifth floor fields its own boss after the guards, including after restore", async ({ page }) => {
  await page.goto("/");
  for (const [chapterId, boss] of [[101, 910006], [102, 910020], [103, 910007]]) {
    const result = await page.evaluate(async chapterId => {
      const game = (window as typeof window & { __miniBattleHost: NativeExpedition }).__miniBattleHost;
      await game.startRun({ chapterId, seed: 16, interactiveDeployment: true });
      const save = game.checkpoint();
      save.depth = 5;
      const room = Object.values(save.floors[4].rooms).find(room => room.roomType === "boss")!;
      save.current = room.neighbors[0];
      await game.restore(save);
      await game.choosePath(room.id);
      await game.enterNode();
      const before = await game.getRunSnapshot();
      const formation = before.battleSnapshot!.leftTeam.map(hero => hero.gridPosition!);
      const preview = game.previewRunGridBattle(formation);
      const after = await game.restore(JSON.parse(JSON.stringify(game.checkpoint())));
      return { waves: game.checkpoint().encounter!.waves, before, after, preview, replay: game.previewRunGridBattle(formation) };
    }, chapterId);
    expect(result.waves[0]).toHaveLength(2);
    expect(result.waves[1]).toContain(boss);
    expect(result.after).toEqual(result.before);
    expect(result.preview).toEqual(result.replay);
  }
});

test("food and rescue have separate charges and restore one fallen hero at a time", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const game = (window as typeof window & { __miniBattleHost: NativeExpedition }).__miniBattleHost;
    await game.startRun({ seed: 2, chapterId: 101, interactiveDeployment: true },
      { roster: [900005, 900007, 900008, 900003], pack: "rescue", expanded: true });
    const full = game.useSupply(true);
    const save = game.checkpoint();
    save.party[0].hp = save.party[1].hp = 0;
    await game.restore(save);
    const first = game.useSupply(true);
    const second = game.useSupply(true);
    const fallen = game.checkpoint().party[1].hp;
    const meal = game.useSupply(false);
    return { full, first, second, fallen, meal, food: game.checkpoint().food, alive: game.checkpoint().party.every(hero => hero.hp > 0) };
  });
  expect(result).toEqual({ full: false, first: true, second: false, fallen: 0, meal: true, food: 1, alive: true });
});
