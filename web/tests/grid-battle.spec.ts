import { expect, test, type Page } from "playwright/test";
import { expectOneScreen } from "./helpers/portrait-viewport";

const battleStatus = (page: Page) => page.getByRole("status");
const cell = (page: Page, name: string) => page.locator(`[data-cell="${name}"]`);

test("one-speed playback leaves time between actions and 2× still shows each turn", async ({ page }) => {
  const time = new Date("2026-01-01T12:00:00Z");
  await page.clock.install({ time });
  await page.clock.pauseAt(new Date(time.getTime() + 1000));
  await page.goto("/?mode=auto-battle&encounter=class-spells");
  await page.getByRole("button", { name: "开始自动战斗" }).dispatchEvent("click");
  const speed = page.getByLabel("播放速度");
  const active = page.locator('.grid-tile[data-active="true"]');
  await expect(speed).toHaveValue("1");
  await page.clock.runFor(419);
  await expect(active).toHaveCount(0);
  await page.clock.runFor(1);
  await expect(active).toHaveCount(1);
  const first = await active.getAttribute("data-unit-id");
  await speed.evaluate((element: HTMLSelectElement) => {
    element.value = "2";
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await page.clock.runFor(209);
  await expect(active).toHaveAttribute("data-unit-id", first!);
  await page.clock.runFor(1);
  await expect(active).not.toHaveAttribute("data-unit-id", first!);
  const second = await active.getAttribute("data-unit-id");
  await page.clock.runFor(210);
  await expect(active).not.toHaveAttribute("data-unit-id", second!);
});

test("six class spells fit a portrait battle and resolve from the opening forecast", async ({ browser }) => {
  const page = await browser.newPage({ viewport: { width: 320, height: 680 }, isMobile: true, hasTouch: true });
  try {
    await page.goto("/?mode=auto-battle&encounter=class-spells");
    const room = page.getByRole("group", { name: "战斗房间" });
    const start = page.getByRole("button", { name: "开始自动战斗" });
    await expect(page.getByRole("heading", { name: "职业法术演练" })).toBeVisible();
    await expectOneScreen(page, room, start);
    await page.getByRole("button", { name: "预演首轮" }).tap();
    await expect(room.locator("[data-blast]").first()).toHaveAccessibleName(/火球术范围/);
    await expect(room.locator('[data-wall="true"][data-blast]')).toHaveCount(0);
    await expect(page.locator("[data-opening]")).toContainText("迷踪步");
    await page.getByRole("button", { name: "详情", exact: true }).tap();
    await start.tap();
    await expect(room.locator("[data-guardians]").first()).toBeVisible();
    await page.getByRole("button", { name: "跳到结算" }).tap();
    const result = page.getByRole("dialog", { name: "战斗结算" });
    await expect(result.getByRole("status")).toHaveText(/我方获胜/);
    for (const spell of ["虔诚护盾", "纠缠打击", "灵体卫士", "火球术", "迷踪步", "妖术"]) await expect(result).toContainText(spell);
  } finally {
    await page.close();
  }
});

test("the portrait spell practice forecasts Web and records the new spells", async ({ browser }) => {
  const page = await browser.newPage({ viewport: { width: 320, height: 680 }, isMobile: true, hasTouch: true });
  try {
    await page.goto("/?mode=auto-battle&encounter=spellbook");
    const room = page.getByRole("group", { name: "战斗房间" });
    const start = page.getByRole("button", { name: "开始自动战斗" });
    await expect(page.getByRole("heading", { name: "法术演练" })).toBeVisible();
    await expectOneScreen(page, room, start);
    await page.getByRole("button", { name: "预演首轮" }).tap();
    await expect(room.locator("[data-web]").first()).toHaveAccessibleName(/蛛网区域/);
    await expect(room.locator('[data-wall="true"][data-web]')).toHaveCount(0);
    await expect(page.locator("[data-opening]")).toContainText("魔法飞弹");
    await page.getByRole("button", { name: "详情", exact: true }).tap();
    await start.tap();
    await expect(room.locator("[data-web]").first()).toBeVisible();
    await page.getByRole("button", { name: "跳到结算" }).tap();
    const result = page.getByRole("dialog", { name: "战斗结算" });
    await expect(result.getByRole("status")).toHaveText(/我方获胜/);
    for (const spell of ["魔法飞弹", "蛛网术", "命令术", "护盾术"]) await expect(result).toContainText(spell);
    await expect(result).toContainText("命令术 · 伏地");
  } finally {
    await page.close();
  }
});

async function playToResult(page: Page) {
  await page.getByRole("button", { name: "开始自动战斗" }).click();
  await page.getByLabel("播放速度").selectOption("4");
  await expect(battleStatus(page)).toHaveText(/(?:获胜|平局) · 第 \d+ 轮/, { timeout: 45_000 });
  const records = page.getByRole("list", { name: "战斗记录" });
  return {
    moves: await records.locator('[data-event="GridUnitMoved"]').allTextContents(),
    casts: await records.locator('[data-event="SkillCastStarted"]').allTextContents(),
    damage: await records.locator('[data-event="DamageDealt"]').allTextContents(),
    result: await battleStatus(page).textContent(),
  };
}

test("the same encounter resolves automatically with different paths for each formation", async ({ page }) => {
  test.setTimeout(100_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/?mode=auto-battle");
  await expect(battleStatus(page)).toHaveText("战前部署");
  await expect(page.locator("[data-cell]")).toHaveCount(48);
  await expect(cell(page, "D3")).toHaveAttribute("data-wall", "true");
  await expect(cell(page, "D4")).toHaveAttribute("data-wall", "true");
  await expect(page.locator(".grid-room-edge")).toHaveCount(4);
  await expect(page.locator('[data-room-edge="west"] .grid-room-door')).toHaveText("西门");
  await expect(page.locator('[data-room-edge="east"] .grid-room-door')).toHaveText("东门");
  await expect(page.locator('[data-room-edge="north"]')).toHaveAttribute("data-open", "false");
  await expect(page.locator('[data-room-edge="south"]')).toHaveAttribute("data-open", "false");
  await expect(cell(page, "D2")).toHaveAttribute("data-wall", "false");
  await expect(cell(page, "D5")).toHaveAttribute("data-wall", "false");
  await expect(page.locator(".grid-board .grid-room-door")).toHaveCount(0);
  await expect(cell(page, "B1")).toHaveAttribute("data-unit", "盗贼");
  await expect(cell(page, "H2")).toHaveAttribute("data-unit", "斥候弓手");

  const rally = await playToResult(page);
  expect(rally.result).toMatch(/获胜/);
  expect(rally.moves.length).toBeGreaterThan(3);
  expect(rally.moves.some((move) => move.startsWith("盗贼移动 B1"))).toBe(true);
  expect(rally.damage.length).toBeGreaterThan(3);
  for (const hero of ["战士", "盗贼", "游侠", "牧师"]) {
    expect(rally.casts.some((cast) => cast.startsWith(`${hero}施放`))).toBe(true);
  }

  await page.getByRole("button", { name: "返回部署" }).click();
  await expect(battleStatus(page)).toHaveText("战前部署");
  await page.getByRole("button", { name: "南北夹击" }).click();
  await expect(cell(page, "B5")).toHaveAttribute("data-unit", "盗贼");
  const flank = await playToResult(page);
  expect(flank.result).toMatch(/获胜/);
  expect(flank.moves.some((move) => move.startsWith("盗贼移动 B5"))).toBe(true);
  expect(flank.casts).not.toEqual(rally.casts);
  await page.getByRole("button", { name: "返回战场" }).click();
  await expect(page.locator('[data-room-edge="west"] .grid-room-door')).toBeVisible();
  expect(errors).toEqual([]);
});

test("custom deployment is playable on a narrow screen", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/?mode=auto-battle");
  await expect(battleStatus(page)).toHaveText("战前部署");
  await page.getByRole("button", { name: /^牧师 ·/ }).click();
  await cell(page, "A5").click();
  await expect(cell(page, "A5")).toHaveAttribute("data-unit", "牧师");
  await expect(cell(page, "A2")).toHaveAttribute("data-unit", "");
  await expect(cell(page, "C5")).toBeDisabled();
  await expect(page.locator(".grid-board")).toHaveAttribute("data-preset", "custom");
  await page.getByRole("button", { name: "开始自动战斗" }).click();
  await expect(battleStatus(page)).toHaveText(/自动战斗/);
  const rally = page.getByRole("button", { name: "北路集结", includeHidden: true });
  await expect(rally).toBeHidden();
  await expect(page.locator('[data-preset="rally"]')).toBeDisabled();
  await page.getByRole("button", { name: "返回部署" }).click();
  await expect(cell(page, "A5")).toHaveAttribute("data-unit", "牧师");
});

test("portrait encounter supports inspection, forecast, pause, report and replay", async ({ page }) => {
  test.setTimeout(45_000);
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto("/?mode=auto-battle");
  await expect(battleStatus(page)).toHaveText("战前部署");
  const room = page.getByRole("group", { name: "战斗房间" });
  const start = page.getByRole("button", { name: "开始自动战斗" });
  await expectOneScreen(page, room, start);
  const frame = (await room.boundingBox())!;
  expect(frame.height).toBeGreaterThan(frame.width);
  expect(frame.width).toBe(320);
  expect(frame.height).toBeGreaterThan(568 * .6);
  expect((await start.boundingBox())!.y).toBeGreaterThan(568 - 60);
  const details = page.getByRole("button", { name: "详情", exact: true });
  await expect(details).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator("[data-inspect]")).toBeHidden();
  await expect(room.getByRole("group", { name: "6 列 8 行" })).toBeVisible();
  const portraits = room.locator("img.grid-portrait");
  await expect(portraits).toHaveCount(7);
  await expect.poll(() => portraits.evaluateAll((images) =>
    images.filter((image) => (image as HTMLImageElement).naturalWidth > 0).length)).toBe(7);
  await expect(cell(page, "B1").locator(".grid-portrait")).toHaveAttribute("data-portrait-id", "900006");
  await expect(cell(page, "H2").locator(".grid-portrait")).toHaveAttribute("data-portrait-id", "910008");
  const healthBars = room.getByRole("meter");
  await expect(healthBars).toHaveCount(7);
  const allyBar = cell(page, "B1").getByRole("meter", { name: "盗贼生命" });
  const enemyBar = cell(page, "H2").getByRole("meter", { name: "斥候弓手生命" });
  const portraitBox = (await cell(page, "H2").locator(".grid-emblem").boundingBox())!;
  const barBox = (await enemyBar.boundingBox())!;
  expect(barBox.height).toBeGreaterThanOrEqual(5);
  expect(barBox.y).toBeGreaterThanOrEqual(portraitBox.y + portraitBox.height);
  await expect(allyBar.locator(".grid-health-fill")).toHaveCSS("background-color", "rgb(160, 237, 133)");
  await expect(enemyBar.locator(".grid-health-fill")).toHaveCSS("background-color", "rgb(255, 142, 114)");
  await expect(enemyBar.locator(".grid-health-fill")).toHaveAttribute("style", "width: 100%;");
  const westDoor = room.locator('[data-room-edge="west"] .grid-room-door');
  const eastDoor = room.locator('[data-room-edge="east"] .grid-room-door');
  expect((await westDoor.boundingBox())!.y).toBeGreaterThan((await cell(page, "B1").boundingBox())!.y);
  expect((await eastDoor.boundingBox())!.y).toBeLessThan((await cell(page, "H2").boundingBox())!.y);
  const walls = await Promise.all(["D3", "D4"].map((name) => cell(page, name).boundingBox()));
  expect(walls[0]!.y).toBe(walls[1]!.y);
  expect(walls[0]!.x).toBeLessThan(walls[1]!.x);
  await cell(page, "H2").click();
  await expect(page.locator("[data-inspect]")).toContainText("斥候弓手 · 敌军 · H2");
  await expect(page.locator("[data-inspect] .grid-portrait")).toHaveAttribute("data-portrait-id", "910008");
  await expect(page.locator("[data-inspect]")).toContainText("远程基础攻击");
  await expect(page.locator("[data-inspect]")).toContainText("射程 5 格");
  await expect(page.locator("[data-inspect]")).toContainText("移动 2 格/回合 · 基础普攻 1 击");
  await expect(details).toHaveAttribute("aria-expanded", "true");
  await details.click();
  await expect(page.locator("[data-inspect]")).toBeHidden();
  await page.getByRole("button", { name: "预演首轮" }).click();
  await expect(page.locator("[data-opening] li").first()).toBeVisible();
  await expect(page.locator('[data-cell][data-forecast="left"]').first()).toBeVisible();
  const firstAction = page.locator("[data-opening] li").first();
  await firstAction.scrollIntoViewIfNeeded();
  await expectOneScreen(page, room, start, firstAction);
  await page.getByRole("button", { name: "南北夹击" }).click();
  await expect(page.locator("[data-opening]")).toBeHidden();

  const effects = page.locator(".grid-effects");
  await effects.evaluate((layer) => {
    new MutationObserver((records) => {
      const additions = records.flatMap((record) => [...record.addedNodes])
        .filter((node): node is HTMLElement => node instanceof HTMLElement);
      if (additions.some((node) => node.dataset.weapon === "sword" || node.dataset.weapon === "dagger")) {
        layer.setAttribute("data-melee-weapon-seen", "true");
      }
      const labels = additions.filter((node) => node.dataset.effect === "skill-name");
      if (labels.some((label) => /基础武器攻击|远程基础攻击/.test(label.textContent ?? ""))) {
        layer.setAttribute("data-basic-label-seen", "true");
      }
    }).observe(layer, { childList: true });
  });
  await start.click();
  const pause = page.getByRole("button", { name: "暂停", exact: true });
  const skip = page.getByRole("button", { name: "跳到结算" });
  await expectOneScreen(page, room, pause, skip);
  const skillName = room.locator('.grid-effect[data-effect="skill-name"]').first();
  await expect(skillName).toHaveText(/\S+/, { timeout: 15_000 });
  await expect(skillName).not.toHaveText(/基础武器攻击|远程基础攻击/);
  const label = await skillName.boundingBox();
  const caster = await skillName.getAttribute("data-caster");
  expect(label).not.toBeNull();
  expect(label!.x).toBeGreaterThanOrEqual(frame.x);
  expect(label!.x + label!.width).toBeLessThanOrEqual(frame.x + frame.width);
  expect(caster).toBeTruthy();
  await pause.click();
  await expect(battleStatus(page)).toHaveText(/已暂停/);
  await expect.poll(() => skillName.evaluate((element) => element.getAnimations()[0]?.playState)).toBe("paused");
  await expect(page.getByRole("button", { name: "继续战斗" })).toBeVisible();
  await page.getByRole("button", { name: "继续战斗" }).click();
  await expect(battleStatus(page)).toHaveText(/自动战斗/);
  await page.getByLabel("播放速度").selectOption("4");
  await expect.poll(() => healthBars.evaluateAll((bars) => bars.some((bar) => {
    const hp = Number(bar.getAttribute("aria-valuenow"));
    const maxHp = Number(bar.getAttribute("aria-valuemax"));
    const fill = bar.firstElementChild!.getBoundingClientRect().width;
    return hp > 0 && hp < maxHp && fill > 0 && fill < bar.getBoundingClientRect().width - 2;
  })), { timeout: 15_000 }).toBe(true);
  await expect(effects).toHaveAttribute("data-melee-weapon-seen", "true", { timeout: 10_000 });
  await skip.click();
  await expect(battleStatus(page)).toHaveText(/我方获胜 · 第 \d+ 轮/, { timeout: 25_000 });
  await expect(page.locator("[data-enemies]")).toHaveText("敌军 0/3");
  const report = page.getByRole("region", { name: "战斗结算" });
  await expect(report.locator("tbody tr")).toHaveCount(4);
  await expect(report.locator("tbody tr").filter({ hasText: "牧师" }).locator("td").last()).not.toHaveText("0");
  const replay = page.getByRole("button", { name: "重播当前布阵" });
  const reportScreen = page.getByRole("dialog", { name: "战斗结算" });
  await expect(room).toBeHidden();
  await expectOneScreen(page, reportScreen, replay);
  await page.getByRole("button", { name: "返回战场" }).click();
  await expectOneScreen(page, room, replay);
  await expect(reportScreen).toBeHidden();
  const emptyBar = room.locator('[data-alive="false"] .grid-health[aria-valuenow="0"]').first();
  await expect(emptyBar).toBeVisible();
  await expect(emptyBar.locator(".grid-health-fill")).toHaveCSS("width", "0px");
  await page.getByRole("button", { name: "查看战报" }).click();
  await page.getByText("战斗记录", { exact: true }).click();
  await expect(page.locator('[data-event="HeroDied"]').last()).toBeVisible();
  await expect(page.locator(".grid-log")).toContainText(/基础武器攻击|远程基础攻击/);
  await expect(effects).not.toHaveAttribute("data-basic-label-seen", "true");
  await expectOneScreen(page, reportScreen, replay);
  await replay.click();
  await expect(battleStatus(page)).toHaveText(/自动战斗/);
  await expect(report).toBeHidden();
  await page.getByRole("button", { name: "返回部署" }).click();
  await expect(cell(page, "B5")).toHaveAttribute("data-unit", "盗贼");
});

test("browser fullscreen can be entered and exited from the battlefield", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/?mode=auto-battle");
  await expect(battleStatus(page)).toHaveText("战前部署");
  test.skip(!await page.evaluate(() => document.fullscreenEnabled), "Browser fullscreen is unavailable");
  await page.getByRole("button", { name: "进入全屏" }).click();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement === document.documentElement)).toBe(true);
  await page.getByRole("button", { name: "退出全屏" }).click();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement)).toBeNull();
});
