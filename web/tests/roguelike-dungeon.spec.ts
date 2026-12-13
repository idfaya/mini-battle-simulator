import { expect, test, type Page } from "playwright/test";
import type { ExpeditionEngine } from "../app/game/expeditionEngine";
import { expectOneScreen } from "./helpers/portrait-viewport";

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

async function enterFirstRoom(page: Page) {
  await page.locator('[data-node-id="1002"]').tap();
  const enter = page.locator("[data-enter-door]");
  await expectOneScreen(page, page.getByRole("group", { name: "探索房间" }), enter, page.locator(".expedition-door-guidance"));
  await enter.tap();
}

test("portrait expedition preserves map fog and resolves events in the room", async ({ page }) => {
  const errors: string[] = [];
  const luaRequests: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    if (/\/lua\/project\//.test(request.url())) luaRequests.push(request.url());
  });
  await page.goto("/?seed=5");

  const room = page.getByRole("group", { name: "探索房间" });
  await expect(room.locator("[data-cell]")).toHaveCount(48);
  await expect(room.locator(".grid-room-edge")).toHaveCount(4);
  await expect(room.locator(".grid-token")).toHaveCount(4);
  const portraits = room.locator("img.grid-portrait");
  await expect(portraits).toHaveCount(4);
  await expect.poll(() => portraits.evaluateAll((images) =>
    images.filter((image) => (image as HTMLImageElement).naturalWidth > 0).length)).toBe(4);
  const frame = (await room.boundingBox())!;
  expect(frame.width).toBe(page.viewportSize()!.width);
  expect(frame.height).toBeGreaterThan(page.viewportSize()!.height * .6);
  const mapToggle = page.getByText("本层地图", { exact: true });
  await expectOneScreen(page, room, mapToggle);
  const dock = (await page.locator("[data-enter-door]").boundingBox())!;
  expect(dock.y).toBeGreaterThan(frame.y + frame.height);
  expect(dock.y + dock.height).toBeGreaterThan(page.viewportSize()!.height - 30);
  const door = room.locator('[data-node-id="1002"]');
  await expect(door).toHaveAccessibleName(/门后未知/);
  const exitSide = await door.locator("..").getAttribute("data-room-edge");
  const opposite = { north: "south", east: "west", south: "north", west: "east" } as const;
  await mapToggle.tap();
  expect(await room.boundingBox()).toEqual(frame);
  await expect(page.locator('.expedition-atlas-cell[data-state="here"]')).toHaveCount(1);
  await expect(page.locator('.expedition-atlas-cell[data-state="unknown"]').first()).toHaveText("?");
  await expect(page.locator(".expedition-hp-meter")).toHaveCount(4);
  await expect(page.locator(".expedition-hp-meter").first()).toBeVisible();
  await expect(page.locator("canvas")).toBeHidden();
  for (const name of ["探索", "队伍", "物资", "记录"]) {
    await expect(page.getByRole("button", { name, exact: true })).toBeVisible();
  }

  await enterFirstRoom(page);
  const event = page.getByRole("dialog", { name: "霜寒石冢" });
  const backdropRoom = page.locator('[aria-label="探索房间"]');
  const prop = backdropRoom.locator(".expedition-event-prop");
  await expect(event).toBeVisible();
  await expect(backdropRoom).toHaveAttribute("data-room-id", "1002");
  await expect(backdropRoom).toHaveAttribute("data-entry-side", opposite[exitSide as keyof typeof opposite]);
  await expect(backdropRoom.locator("button.grid-room-door")).toHaveCount(0);
  await expect(prop).toHaveAttribute("data-theme", "frost");
  await expect(prop).toHaveAttribute("data-event-state", "pending");
  await expect(prop).toBeVisible();
  await expectOneScreen(page, backdropRoom, event);
  await event.getByRole("button", { name: "查看房间" }).tap();
  await expect(event).toBeHidden();
  await room.getByRole("button", { name: "查看事件：霜寒石冢" }).tap();
  await expect(event).toContainText(/检定.*DC/);
  await event.getByRole("button", { name: /离开/ }).tap();
  await expect(page.locator(".expedition-gold")).toHaveText("115 金币");
  await expect(event).toContainText("已选项：离开");
  await expect(prop).toHaveAttribute("data-event-state", "resolved");
  await event.locator(".run-stage-modal__actions button").tap();
  await expect(event).toBeHidden();
  await expect(page.locator(".run-direction-pad")).toBeVisible();
  await expect(room.getByRole("button").first()).toBeVisible();
  await expect(room.locator("div.expedition-event-prop")).toHaveAttribute("data-event-state", "resolved");
  expect(errors).toEqual([]);
  expect(luaRequests).toEqual([]);
});

test("a skill check updates both the popup and the event prop on a small phone", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto("/?seed=5");
  await enterFirstRoom(page);
  const event = page.getByRole("dialog", { name: "霜寒石冢" });
  const room = page.locator('[aria-label="探索房间"]');
  const prop = room.locator(".expedition-event-prop");
  await event.getByRole("button", { name: /调查符文/ }).tap();
  await expect(event).toContainText(/检定结果.*d20\(\d+\).*DC12/);
  await expect(prop).toHaveAttribute("data-event-state", /^(success|failure)$/);
  const next = event.locator(".run-stage-modal__actions button");
  await expectOneScreen(page, event, next);
  await next.tap();
  await expect(event).toBeHidden();
  await expect(page.getByRole("group", { name: /探索房间|战斗房间/ })).toBeVisible();
});

test("an event that starts a battle dismisses the popup before deployment", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto("/?seed=220");
  await page.locator('[data-node-id="1003"]').tap();
  await page.locator("[data-enter-door]").tap();
  const event = page.getByRole("dialog", { name: "低语之井" });
  await event.getByRole("button", { name: /倾听井底回声/ }).tap();
  await expect(event).toContainText("大失败");
  await expect(page.locator(".expedition-event-prop")).toHaveAttribute("data-event-state", "failure");
  await event.locator(".run-stage-modal__actions button").tap();
  await expect(page.locator("dialog.expedition-event-dialog[open]")).toHaveCount(0);
  const room = page.getByRole("group", { name: "战斗房间" });
  const start = page.getByRole("button", { name: "开始自动战斗" });
  await expectOneScreen(page, room, start);
  await start.tap();
  await expect(page.getByRole("status")).toHaveText(/自动战斗/);
});

test("portrait expedition reflects a shop purchase in the party resources", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto("/?seed=7");
  const entrance = (await page.getByRole("group", { name: "探索房间" }).boundingBox())!;
  expect(entrance.width).toBe(320);
  expect(entrance.height).toBeGreaterThan(320);
  await enterFirstRoom(page);

  const shop = page.locator(".run-stage-modal--shop");
  await expect(shop).toContainText("灰烬商人");
  const leave = shop.getByRole("button", { name: "离开商店" });
  const room = page.getByRole("group", { name: "探索房间" });
  await expect(room).toBeHidden();
  await expectOneScreen(page, shop, leave);
  await shop.getByRole("button", { name: "查看房间" }).tap();
  const counter = room.locator('button[data-room-prop="shop"]');
  await expectOneScreen(page, room, counter);
  await counter.tap();
  await expect(room).toBeHidden();
  await expectOneScreen(page, shop, leave);
  const goods = shop.locator(".run-shop-goods");
  expect(await goods.evaluate((list) => list.scrollHeight)).toBeGreaterThan(await goods.evaluate((list) => list.clientHeight));
  await goods.evaluate((list) => { list.scrollTop = list.scrollHeight; });
  await expectOneScreen(page, shop, leave);
  await goods.evaluate((list) => { list.scrollTop = 0; });
  const cloak = shop.getByRole("button", { name: /防护披风/ });
  await expect(cloak).toContainText("68G");
  await cloak.tap();
  await expect(cloak).toBeDisabled();
  await expect(cloak).toContainText("已售");
  await expect(page.locator(".expedition-gold")).toHaveText("32 金币");
  await leave.tap();
  await expect(page.locator(".run-direction-pad")).toBeVisible();
  await expect(room).toHaveAttribute("data-room-id", "1002");
  await expectOneScreen(page, room);
});

test("the squad enters an explored room at its east door after leaving west", async ({ page }) => {
  await page.goto("/?seed=1");
  await page.locator('[data-room-edge="west"] button').tap();
  const enter = page.getByRole("button", { name: "穿过西门" });
  await expectOneScreen(page, page.getByRole("group", { name: "探索房间" }), enter);
  await enter.tap();

  const room = page.getByRole("group", { name: "探索房间" });
  await expect(room).toHaveAttribute("data-entry-side", "east");
  await expect(room.locator('[data-room-edge="east"] [data-entry="true"]')).toBeVisible();
  await expect(room.locator('[data-cell^="G"] .grid-token, [data-cell^="H"] .grid-token')).toHaveCount(4);
});

test("south and north doors return to the same rooms in either direction", async ({ page }) => {
  await page.goto("/?seed=31");
  const room = page.getByRole("group", { name: "探索房间" });
  await expect(room).toHaveAttribute("data-room-id", "1001");
  await room.locator('[data-room-edge="south"] button[data-node-id="1003"]').tap();
  await page.getByRole("button", { name: "穿过南门" }).tap();
  await expect(room).toHaveAttribute("data-room-id", "1003");
  await expect(room).toHaveAttribute("data-entry-side", "north");
  const returnDoor = room.locator('[data-room-edge="north"] button[data-entry="true"]');
  await expect(returnDoor).toHaveAttribute("data-node-id", "1001");
  await expect(room.locator('[data-cell$="1"] .grid-token, [data-cell$="2"] .grid-token')).toHaveCount(4);
  await page.getByText("本层地图", { exact: true }).tap();
  await expect(page.locator('[data-node="1003"] .expedition-atlas-link--north')).toBeVisible();
  await expect(page.locator('[data-node="1001"] .expedition-atlas-link--south')).toBeVisible();
  await returnDoor.tap();
  await page.getByRole("button", { name: "穿过北门" }).tap();
  await expect(room).toHaveAttribute("data-room-id", "1001");
  await expect(room).toHaveAttribute("data-entry-side", "south");
});

test("portrait loot opens in a full-screen dialog and returns to the same room", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto("/?seed=7");
  await page.locator('[data-room-edge="west"] button').tap();
  await page.getByRole("button", { name: "穿过西门" }).tap();

  const loot = page.getByRole("dialog", { name: "收取战利品" });
  const collect = loot.getByRole("button", { name: "收下奖励" });
  await expectOneScreen(page, loot, collect);
  expect(await loot.boundingBox()).toEqual({ x: 0, y: 0, width: 320, height: 568 });
  await loot.getByRole("button", { name: "查看房间" }).tap();
  const chest = page.getByRole("group", { name: "探索房间" }).locator('button[data-room-prop="chest"]');
  await expectOneScreen(page, chest);
  await chest.tap();
  await expectOneScreen(page, loot, collect);
  await collect.tap();
  await expect(loot).toBeHidden();
  const room = page.getByRole("group", { name: "探索房间" });
  await expect(room).toHaveAttribute("data-room-id", "1004");
  await expectOneScreen(page, room);
});

test("the in-room stairs offer confirmation without advancing the floor", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto("/?seed=5");
  await enterFirstRoom(page);
  const event = page.getByRole("dialog", { name: "霜寒石冢" });
  await event.getByRole("button", { name: /离开/ }).tap();
  await event.locator(".run-stage-modal__actions button").tap();
  await page.locator('[data-node-id="1003"]').tap();
  await page.locator("[data-enter-door]").tap();

  const room = page.getByRole("group", { name: "探索房间" });
  const stairs = room.locator('button[data-room-prop="stair"]');
  await expectOneScreen(page, room, stairs);
  await stairs.tap();
  const confirmation = page.getByRole("dialog", { name: "楼梯" });
  await expect(confirmation).toContainText("阶梯通往下一层");
  await confirmation.getByRole("button", { name: "查看房间" }).tap();
  await expect(room).toHaveAttribute("data-room-id", "1003");
  await page.getByRole("button", { name: "下楼", exact: true }).tap();
  await confirmation.getByRole("button", { name: "下楼", exact: true }).tap();
  await expect(confirmation).toBeHidden();
  await expect(page.locator(".expedition-location")).toContainText("第 2 层");
});

test("camp rest shows its result at the campfire and returns to the same room", async ({ page }) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto("/?seed=7");
  const snapshot = () => page.evaluate(() =>
    (window as typeof window & { __miniBattleHost: ExpeditionEngine }).__miniBattleHost.getRunSnapshot());
  for (const step of [1004, 1009, 1006, "down", 2002, 2003, 2004, 2007, "down", 3003, 3006]) {
    if (step === "down") {
      const floor = (await snapshot()).currentFloorDepth ?? 1;
      await page.locator('button[data-room-prop="stair"]').tap();
      const stairs = page.getByRole("dialog", { name: "楼梯" });
      await stairs.getByRole("button", { name: "下楼", exact: true }).tap();
      await expect(stairs).toBeHidden();
      await expect(page.locator(".expedition-location")).toContainText(`第 ${floor + 1} 层`);
      continue;
    }
    await page.locator(`[data-node-id="${step}"]`).tap();
    await page.locator("[data-enter-door]").tap();
    await page.locator(`[data-room-id="${step}"]`).waitFor({ state: "attached" });
    const run = await snapshot();
    if (run.phase === "reward") await page.getByRole("button", { name: "收下奖励" }).tap();
    if (run.phase === "shop") await page.getByRole("button", { name: "离开商店" }).tap();
    if (run.phase === "event") {
      const event = page.getByRole("dialog", { name: run.eventState!.title });
      const safe = run.eventState!.options.find((option) => option.zeroRisk)!;
      await event.getByRole("button", { name: safe.label }).tap();
      await event.locator(".run-stage-modal__actions button").tap();
    }
  }
  const camp = page.getByRole("dialog", { name: "营地篝火" });
  await expect(camp).toContainText("全队回满并清状态");
  await camp.getByRole("button", { name: "查看房间" }).tap();
  const room = page.getByRole("group", { name: "探索房间" });
  const fire = room.locator('button[data-room-prop="camp"]');
  await expectOneScreen(page, room, fire);
  await fire.tap();
  await camp.getByRole("button", { name: "继续探索" }).tap();
  await expect(camp).toBeHidden();
  await expect(room).toHaveAttribute("data-room-id", "3006");
});
