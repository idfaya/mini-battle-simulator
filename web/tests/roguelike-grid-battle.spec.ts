import { expect, test, type Page } from "playwright/test";
import { expectOneScreen } from "./helpers/portrait-viewport";
import type { ExpeditionEngine } from "../app/game/expeditionEngine";

function snapshot(page: Page) {
  return page.evaluate(() => {
    const host = (window as typeof window & { __miniBattleHost: ExpeditionEngine }).__miniBattleHost;
    return host.getRunSnapshot();
  });
}

test("the second-floor regular encounter ends after the first group", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 680 });
  await page.goto("/?seed=117");
  const enter = async (id: number) => {
    await page.locator(`.grid-room-door[data-node-id="${id}"]`).click();
    await page.locator("[data-enter-door]").click();
    await expect.poll(async () => (await snapshot(page)).currentNodeId).toBe(id);
  };
  await enter(1003);
  await enter(1005);
  await page.getByRole("button", { name: "下楼", exact: true }).click();
  await page.getByRole("dialog", { name: "楼梯" }).getByRole("button", { name: "下楼", exact: true }).click();
  await enter(2004);
  const { battleSnapshot } = await snapshot(page);
  expect(battleSnapshot?.rightTeam).toHaveLength(4);
  expect(battleSnapshot?.reserveRemaining).toBe(0);
  await page.getByRole("button", { name: "开始自动战斗" }).click();
  await page.getByRole("button", { name: "跳到结算" }).click();
  const result = page.getByRole("dialog", { name: "战斗结算" });
  await expect(result.getByRole("status")).toHaveText(/我方获胜 · 第 3 轮/);
  await expect(result).not.toContainText("敌方增援进场");
});

for (const encounter of [
  { key: "furnace", title: "熔炉回廊", priority: "喷灰蜥", portraits: [910017, 910018], skill: "喷灰吐息" },
  { key: "rift", title: "裂隙观测室", priority: "雷针构装", portraits: [910019], skill: "传导电弧" },
]) {
  test(`${encounter.title} fits a phone and resolves with the new monsters`, async ({ browser }) => {
    const page = await browser.newPage({ viewport: { width: 320, height: 680 }, isMobile: true, hasTouch: true });
    try {
      await page.goto(`/?mode=auto-battle&encounter=${encounter.key}`);
      const room = page.getByRole("group", { name: "战斗房间" });
      const start = page.getByRole("button", { name: "开始自动战斗" });
      await expect(page.getByRole("heading", { name: encounter.title })).toBeVisible();
      await expect(room).toHaveAttribute("data-theme", encounter.key);
      await expect(room.locator('[data-cell]')).toHaveCount(48);
      const priority = room.getByRole("button", { name: new RegExp(`${encounter.priority}.*优先目标`) });
      await expect(priority).toBeVisible();
      for (const portrait of encounter.portraits) {
        const image = room.locator(`img[data-portrait-id="${portrait}"]`);
        await expect(image).toBeVisible();
        expect(await image.evaluate((node: HTMLImageElement) => node.decode().then(() => node.naturalWidth))).toBe(104);
      }
      await expectOneScreen(page, room, start);
      await priority.tap();
      await page.getByRole("button", { name: "详情", exact: true }).tap();
      await expect(page.locator("[data-inspect]")).toContainText("敏捷豁免");
      await page.getByRole("button", { name: "详情", exact: true }).tap();
      await page.getByRole("button", { name: "预演首轮" }).tap();
      await expect(page.locator("[data-opening] li").first()).toBeAttached();
      await start.tap();
      await page.getByRole("button", { name: "跳到结算" }).tap();
      const result = page.getByRole("dialog", { name: "战斗结算" });
      await expect(result.getByRole("status")).toHaveText(/我方获胜/, { timeout: 20_000 });
      await expect(result).toContainText(encounter.skill);
    } finally {
      await page.close();
    }
  });
}

test("a dungeon encounter uses grid deployment and returns to Run progression", async ({ page }) => {
  test.setTimeout(75_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/?seed=1");
  await expect(page.locator(".run-direction-pad")).toBeVisible();
  const before = await snapshot(page);
  await expect(page.getByText("本层地图", { exact: true })).toBeVisible();
  await expect(page.locator(".expedition-party-member")).toHaveCount(before.team.length);
  expect(before.team.length).toBeGreaterThan(0);
  await expect(page.locator(".expedition-hp-meter").first()).toBeInViewport();
  const enter = page.locator("[data-enter-door]");
  await expect(enter).toBeDisabled();
  const attempted = new Set<number>();

  for (let moves = 0; moves < 10; moves += 1) {
    const current = await snapshot(page);
    if (current.phase === "battle") break;
    if (current.phase === "reward") {
      await page.locator(".run-stage-modal button").first().click();
      continue;
    }
    const adjacent = (current.map?.nodes ?? []).filter((node) => node.selectable && !attempted.has(node.id));
    const next = adjacent.find((node) => node.nodeType === "battle_normal")
      ?? adjacent.find((node) => node.nodeType === "empty" || node.nodeType === "equip")
      ?? adjacent.find((node) => node.nodeType === "battle_elite");
    if (!next) throw new Error(`No test route from node ${current.currentNodeId}`);
    attempted.add(next.id);
    const door = page.locator(`[data-node-id="${next.id}"]`);
    if (!next.revealed) await expect(door).toHaveAccessibleName(/门后未知/);
    await door.click();
    await expect(door).toHaveAttribute("aria-pressed", "true");
    expect((await snapshot(page)).currentNodeId).toBe(current.currentNodeId);
    await expect(enter).toBeInViewport();
    await enter.click();
    await expect.poll(async () => (await snapshot(page)).currentNodeId).toBe(next.id);
  }

  const start = page.getByRole("button", { name: "开始自动战斗" });
  await expect(start).toBeVisible();
  const battlefield = page.getByRole("group", { name: "战斗房间" });
  await expect(battlefield.locator("[data-cell]")).toHaveCount(48);
  await expect(battlefield.locator(".grid-room-edge")).toHaveCount(4);
  await expect(battlefield.locator('[data-cell][data-wall="true"]')).toHaveCount(2);
  await expect(page.locator(".shell")).toBeHidden();
  const encounter = await snapshot(page);
  const nodes = encounter.map?.nodes ?? [];
  const room = nodes.find((node) => node.id === encounter.currentNodeId)!;
  const connected = nodes.filter((node) => node.floor === room.floor && room.nextNodeIds.includes(node.id));
  const edges = Object.entries({ north: [0, -1], east: [1, 0], south: [0, 1], west: [-1, 0] });
  let openCount = 0;
  for (const [side, [dx, dy]] of edges) {
    const open = connected.some((node) => node.gridX === room.gridX! + dx && node.gridY === room.gridY! + dy);
    if (open) openCount += 1;
    await expect(battlefield.locator(`[data-room-edge="${side}"]`)).toHaveAttribute("data-open", String(open));
  }
  expect(openCount).toBeGreaterThan(0);
  await expect(battlefield.locator(".grid-room-door")).toHaveCount(openCount);
  expect(encounter.cardBattle ?? null).toBeNull();
  const names = encounter.battleSnapshot?.leftTeam.map((unit) => unit.name);
  expect(names?.length).toBeGreaterThan(0);

  const vertical = encounter.roomEntrySide === "north" || encounter.roomEntrySide === "south";
  await page.getByRole("button", { name: vertical ? "东西夹击" : "南北夹击" }).click();
  await page.getByRole("button", { name: "预演首轮" }).click();
  await expect(page.locator("[data-opening] li").first()).toBeVisible();
  await start.click();
  const deployed = await snapshot(page);
  expect(deployed.battleSnapshot?.leftTeam.map((unit) => unit.name)).toEqual(names);
  const secondPosition = deployed.battleSnapshot?.leftTeam[1]?.gridPosition;
  expect(vertical ? secondPosition?.x : secondPosition?.y).toBe(vertical ? 7 : 5);
  await page.getByRole("button", { name: "跳到结算" }).click();
  const result = page.getByRole("dialog", { name: "战斗结算" });
  await expect(result).toBeVisible({ timeout: 35_000 });
  await expect(result.getByRole("status")).toHaveText(/我方获胜/);
  await expect(result.locator("[data-result-rewards]")).toContainText(/金币.*队伍经验/);
  await expect(battlefield).toBeHidden();
  const pickFeat = result.getByRole("button", { name: "选择专长" });
  await expectOneScreen(page, result, pickFeat);
  await pickFeat.click();

  const upgrade = page.getByRole("dialog", { name: "队伍升级" });
  await expect(result).toBeHidden();
  await expect(upgrade).toBeVisible();
  const after = await snapshot(page);
  const options = after.rewardState?.options ?? [];
  expect(options.length).toBeGreaterThan(0);
  await expect(upgrade.locator(".reward-card")).toHaveCount(options.length);
  const skip = upgrade.getByRole("button", { name: "跳过本次升级" });
  expect(await upgrade.boundingBox()).toEqual({ x: 0, y: 0, width: 390, height: 844 });
  await expectOneScreen(page, upgrade, skip);
  await page.keyboard.press("Escape");
  await expect(upgrade).toBeVisible();
  expect(after.phase).toBe("reward");
  expect(after.rewardState?.kind).toBe("feat_levelup");
  expect(after.partyExp).toBeGreaterThan(before.partyExp);
  expect(after.gold).toBeGreaterThanOrEqual(before.gold);
  expect(after.lastBattleSummary?.won).toBe(true);

  const totalLevel = after.team.reduce((total, hero) => total + hero.level, 0);
  await upgrade.locator(".reward-card").first().click();
  await expect.poll(async () => (await snapshot(page)).team.reduce((total, hero) => total + hero.level, 0))
    .toBeGreaterThan(totalLevel);
  for (let i = 0; i < 5; i += 1) {
    if ((await snapshot(page)).rewardState?.kind !== "feat_levelup") break;
    await skip.click();
  }
  await expect(upgrade).toBeHidden();
  await expect(page.getByRole("heading", { name: "选择房门" })).toBeVisible();
  const exploration = page.getByRole("group", { name: "探索房间" });
  await expect(exploration).toHaveAttribute("data-room-id", String(room.id));
  if (encounter.roomEntrySide) await expect(exploration).toHaveAttribute("data-entry-side", encounter.roomEntrySide);
  await expect(exploration.locator('[data-wall="true"]')).toHaveCount(2);
  await expect(exploration.locator(".grid-room-door")).toHaveCount(openCount);
  expect(errors).toEqual([]);
});

test("leaving by the west door deploys the party at the east door of an encounter", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/?seed=3");
  await page.locator('[data-room-edge="west"] button').click();
  await page.getByRole("button", { name: "穿过西门" }).click();

  const battlefield = page.getByRole("group", { name: "战斗房间" });
  await expect(battlefield).toHaveAttribute("data-entry-side", "east");
  await expect(battlefield.locator('[data-room-edge="east"] .grid-room-door')).toHaveAttribute("data-entry", "true");
  const entrance = battlefield.locator('[data-room-edge="east"][data-wall-edge="east"] .grid-room-door');
  const chosen = battlefield.locator('[data-cell="H6"]');
  const opposed = battlefield.locator('[data-cell="A6"]');
  expect((await entrance.boundingBox())!.x).toBeGreaterThan((await chosen.boundingBox())!.x);
  expect((await chosen.boundingBox())!.x).toBeGreaterThan((await opposed.boundingBox())!.x);
  await expect(battlefield.locator('[data-deploy="true"][data-cell="H6"]')).toBeEnabled();
  await expect(battlefield.locator('[data-deploy="false"][data-cell="A6"]')).toBeDisabled();
  const before = await snapshot(page);
  expect(before.battleSnapshot?.leftTeam.every((unit) => (unit.gridPosition?.x ?? 0) >= 7)).toBe(true);
  expect(before.battleSnapshot?.rightTeam.every((unit) => (unit.gridPosition?.x ?? 8) <= 2)).toBe(true);

  await battlefield.locator('[data-cell="H6"]').click();
  await page.getByRole("button", { name: "预演首轮" }).click();
  await expect(page.locator("[data-opening] li").first()).toBeVisible();
  await page.getByRole("button", { name: "开始自动战斗" }).click();
  const deployed = await snapshot(page);
  expect(deployed.battleSnapshot?.leftTeam[0]?.gridPosition).toEqual({ x: 8, y: 6 });
});

test("the entrance south door reaches the north door of the next battle room", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto("/?seed=2");
  const explorationCell = page.getByRole("group", { name: "探索房间" }).locator('[data-cell="A1"]');
  await expect(explorationCell).toBeVisible();
  const square = (await explorationCell.boundingBox())!;
  expect(square.width).toBeCloseTo(square.height, 1);
  await expect(page.getByRole("button", { name: "放大棋盘" })).toHaveCount(0);
  const exit = page.locator('[data-room-edge="south"][data-wall-edge="south"] button');
  await expect(exit).toHaveAttribute("data-node-id", "1002");
  await exit.click();
  await page.getByRole("button", { name: "穿过南门" }).click();

  const room = page.getByRole("group", { name: "战斗房间" });
  const door = room.locator('[data-room-edge="north"][data-wall-edge="north"] [data-entry="true"]');
  await expect(door).toHaveText("北门");
  await expectOneScreen(page, room, door);
  const fit = await room.locator(".grid-arena").evaluate((arena) => {
    const board = arena.querySelector(".grid-board")!.getBoundingClientRect();
    return { spareWidth: arena.clientWidth - board.width, spareHeight: arena.clientHeight - board.height };
  });
  expect(fit.spareWidth).toBeGreaterThanOrEqual(-1);
  expect(fit.spareHeight).toBeGreaterThanOrEqual(-1);
  expect(Math.min(fit.spareWidth, fit.spareHeight)).toBeLessThan(1);
  const allies = room.locator('[data-team="left"]').first();
  const enemies = room.locator('[data-team="right"]').first();
  expect((await door.boundingBox())!.y).toBeLessThan((await allies.boundingBox())!.y);
  expect((await allies.boundingBox())!.y).toBeLessThan((await enemies.boundingBox())!.y);
  const run = await snapshot(page);
  expect(run.currentNodeId).toBe(1002);
  expect(run.roomEntrySide).toBe("north");
  expect(run.battleSnapshot?.leftTeam.every((hero) => hero.gridPosition && hero.gridPosition.y <= 2)).toBe(true);

  const readCells = () => room.locator("[data-cell]").evaluateAll((tiles) => tiles.map((tile) => {
    const { width, height } = tile.getBoundingClientRect();
    return { width, height };
  }));
  const dimensions = { width: square.width, height: square.height };
  expect(await readCells()).toEqual(Array(48).fill(dimensions));
  await page.getByRole("button", { name: "开始自动战斗" }).click();
  expect(await readCells()).toEqual(Array(48).fill(dimensions));
});

test("the skeleton watch has a defended front and a playable flank", async ({ browser }) => {
  test.setTimeout(120_000);
  const layouts = [];
  const forecasts = [];

  for (const sideDoor of [false, true]) {
    const page = await browser.newPage({ viewport: { width: 320, height: 680 }, isMobile: true, hasTouch: true });
    try {
      await page.goto("/?seed=53");
      const enter = async (id: number, hint?: string) => {
        const door = page.locator(`.grid-room-door[data-node-id="${id}"]`);
        if (hint) await expect(door).toHaveAccessibleName(new RegExp(hint));
        await door.tap();
        if (hint) await expect(page.locator(".expedition-door-guidance")).toHaveText(hint);
        await page.locator("[data-enter-door]").tap();
      };
      const passEvent = async () => {
        const event = page.locator("dialog[open]");
        await event.getByRole("button", { name: /零风险/ }).first().tap();
        await event.locator(".run-stage-modal__actions button").first().tap();
      };
      await enter(1002);
      await passEvent();
      await enter(1003);
      await page.getByRole("button", { name: "下楼", exact: true }).tap();
      await page.getByRole("dialog", { name: "楼梯" }).getByRole("button", { name: "下楼", exact: true }).tap();
      await enter(2002);
      await passEvent();
      await enter(2004);
      if (sideDoor) {
        await enter(2007);
        await enter(2008);
      }
      await enter(2005, sideDoor ? "门后能听见弓弦声" : "门后有骨甲碰撞声");
      const battlefield = page.getByRole("group", { name: "战斗房间" });
      const start = page.getByRole("button", { name: "开始自动战斗" });
      await expect(page.getByRole("heading", { name: "骷髅卫所" })).toBeVisible();
      await expect(page.locator("[data-action-banner]")).toContainText(sideDoor ? "侧门" : "正门");
      await expectOneScreen(page, battlefield, start);
      await expect(battlefield.locator(".grid-room-door")).toHaveCount(2);
      await expect(battlefield.locator('[data-cell][data-wall="true"]')).toHaveCount(5);
      const encounter = await snapshot(page);
      expect(sideDoor ? ["east", "west"] : ["south", "north"]).toContain(encounter.roomEntrySide);
      const opening = encounter.battleSnapshot!.rightTeam;
      expect(opening.map((unit) => unit.name)).toEqual(["骷髅兵", "骸骨弓手", "骸骨弓手"]);
      expect(opening[0].gridMovement).toBe(0);
      layouts.push(opening.map(({ gridPosition }) => gridPosition));
      await page.getByRole("button", { name: "预演首轮" }).tap();
      const forecast = await page.locator("[data-opening] li").allTextContents();
      expect(forecast.some((line) => line.includes("骷髅兵移动"))).toBeFalsy();
      forecasts.push(forecast);
      await start.tap();
      await page.getByRole("button", { name: "跳到结算" }).tap();
      const result = page.getByRole("dialog", { name: "战斗结算" });
      await expect(result).toBeVisible({ timeout: 35_000 });
      await expect(result.getByRole("status")).toHaveText(/我方获胜/);
    } finally {
      await page.close();
    }
  }
  expect(layouts[0]).toEqual(layouts[1]);
  expect(forecasts[0]).not.toEqual(forecasts[1]);
});

test("the shadow altar reveals its healer and supports a flanking deployment", async ({ browser }) => {
  test.setTimeout(100_000);
  const page = await browser.newPage({ viewport: { width: 320, height: 680 }, isMobile: true, hasTouch: true });
  try {
    await page.goto("/?seed=53");
    const enter = async (id: number, hint?: string) => {
      const door = page.locator(`.grid-room-door[data-node-id="${id}"]`);
      if (hint) await expect(door).toHaveAccessibleName(new RegExp(hint));
      await door.tap();
      if (hint) await expect(page.locator(".expedition-door-guidance")).toHaveText(hint);
      await page.locator("[data-enter-door]").tap();
    };
    const passEvent = async () => {
      const event = page.locator("dialog[open]");
      await event.getByRole("button", { name: /零风险/ }).first().tap();
      await event.locator(".run-stage-modal__actions button").first().tap();
    };
    const descend = async () => {
      await page.getByRole("button", { name: "下楼", exact: true }).tap();
      await page.getByRole("dialog", { name: "楼梯" }).getByRole("button", { name: "下楼", exact: true }).tap();
    };
    const fight = async () => {
      await page.getByRole("button", { name: "开始自动战斗" }).tap();
      await page.getByRole("button", { name: "跳到结算" }).tap();
      const result = page.getByRole("dialog", { name: "战斗结算" });
      await expect(result.getByRole("status")).toHaveText(/我方获胜/, { timeout: 35_000 });
      return result;
    };
    await enter(1002);
    await passEvent();
    await enter(1003);
    await descend();
    await enter(2002);
    await passEvent();
    await enter(2004);
    await enter(2005);
    const watchResult = await fight();
    await watchResult.getByRole("button", { name: "选择专长" }).tap();
    const upgrade = page.getByRole("dialog", { name: "队伍升级" });
    await expect(upgrade).toBeVisible();
    for (let index = 0; index < 5 && (await snapshot(page)).rewardState?.kind === "feat_levelup"; index += 1) {
      await upgrade.getByRole("button", { name: "跳过本次升级" }).tap();
    }
    await enter(2008);
    await descend();
    await enter(3009);
    await passEvent();
    await enter(3010, "门后传来低声祷告");

    const battlefield = page.getByRole("group", { name: "战斗房间" });
    const start = page.getByRole("button", { name: "开始自动战斗" });
    await expect(page.getByRole("heading", { name: "暗影祭坛" })).toBeVisible();
    await expect(page.locator("[data-action-banner]")).toHaveText("绕石柱，先压制治疗祭司");
    await expectOneScreen(page, battlefield, start);
    await expect(battlefield.locator(".grid-room-door")).toHaveCount(1);
    const altar = await snapshot(page);
    expect(altar.battleSnapshot!.gridWalls).toEqual([{ x: 3, y: 3 }, { x: 6, y: 3 }]);
    const healer = battlefield.getByRole("button", { name: /暗影祭司.*优先目标/ });
    await expect(healer).toHaveAttribute("data-tactical-target", "");
    expect(altar.battleSnapshot!.rightTeam.find((unit) => unit.name === "暗影祭司")?.gridMovement).toBe(0);

    const preview = page.getByRole("button", { name: "预演首轮" });
    await preview.tap();
    const rally = await page.locator("[data-opening] li").allTextContents();
    await page.locator('[data-preset="flank"]').tap();
    await preview.tap();
    const flank = await page.locator("[data-opening] li").allTextContents();
    expect(rally.length).toBeGreaterThan(0);
    expect(flank).not.toEqual(rally);
    await page.locator('[data-preset="rally"]').tap();
    const result = await fight();
    await expect(result).toContainText(/暗影祭司施放「(?:祝福术|治愈真言)」/);
  } finally {
    await page.close();
  }
});
