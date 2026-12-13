import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "vite";

async function loadEngine(entry = "nativeExpedition") {
  const [bundle] = await build({
    configFile: false,
    logLevel: "silent",
    root: fileURLToPath(new URL("../", import.meta.url)),
    publicDir: false,
    build: { write: false, minify: false, lib: {
      entry: fileURLToPath(new URL(`../app/game/${entry}.ts`, import.meta.url)), formats: ["es"],
    } },
  });
  const chunk = bundle.output.find((item) => item.type === "chunk");
  return import(`data:text/javascript;base64,${Buffer.from(chunk.code).toString("base64")}`);
}

const point = (x, y) => ({ x, y });

test("living units give half cover, walls stop targeting, and interrupted movement retains completed steps", async () => {
  const { BattleGrid } = await loadEngine("grid");
  const attacker = { id: 1, isLeft: true, isAlive: true, hp: 10, melee: false };
  const screen = { ...attacker, id: 2 };
  const target = { ...attacker, id: 3, isLeft: false };
  const layout = { left: [point(1, 2), point(2, 2)], right: [point(5, 2)] };
  const grid = new BattleGrid(layout, [attacker, screen], [target]);
  assert.equal(grid.coverBetween(attacker, target), 2);
  assert.deepEqual(grid.enemyTargets(attacker, true), [target]);
  screen.hp = 0;
  assert.equal(grid.coverBetween(attacker, target), 0);
  const walled = new BattleGrid({ ...layout, walls: [point(3, 2)] }, [attacker, screen], [target]);
  assert.deepEqual(walled.enemyTargets(attacker, true), []);
  assert.equal(walled.coverBetween(attacker, target), undefined);
  grid.beginTurn(attacker, 3);
  const moved = grid.moveTowardEnemy(attacker, 1, true, 3, (from) => {
    assert.deepEqual(grid.position(attacker), from);
    return from.x === 1;
  });
  assert.deepEqual(moved.path, [point(2, 2)]);
  assert.deepEqual(grid.position(attacker), point(2, 2));
});

const warded = () => ({ stats: { tempHp: 20 }, resistances: new Set() });

test("a failed concentration save removes Bless even when temporary HP absorbs the damage", async () => {
  const { AutoBattle, createHero } = await loadEngine("combat");
  const party = [createHero(1, 900007, 1, [80006015]), createHero(2, 900002, 1)];
  const battle = new AutoBattle({ waves: [[910004]], layout: { right: [point(3, 2)] } },
    party, 9, warded, [point(2, 2), point(2, 3)]);
  const blessed = battle.tick().snapshot.leftTeam;
  assert.equal(blessed[0].isConcentrating, true);
  assert.ok(blessed.every((unit) => unit.buffs.some((buff) => buff.name === "祝福")));
  const interrupted = battle.tick();
  const [cleric, ally] = interrupted.snapshot.leftTeam;
  assert.equal(cleric.hp, party[0].hp);
  assert.ok(cleric.tempHp < 20);
  assert.equal(cleric.isConcentrating, false);
  assert.ok([cleric, ally].every((unit) => unit.buffs.every((buff) => buff.name !== "祝福")));
  assert.ok(interrupted.events.some((event) => /专注结束.*体质豁免/.test(event.payload.text ?? "")));
});

test("an intercept and its counterattack spend one shared reaction", async () => {
  const { AutoBattle, createHero } = await loadEngine("combat");
  const party = [createHero(1, 900005, 1, [80002005, 80002105]), createHero(2, 900002, 1)];
  const battle = new AutoBattle({ waves: [[910004, 910004]], layout: { right: [point(3, 2), point(3, 3)] } },
    party, 1, warded, [point(2, 2), point(2, 3)]);
  let spent = false;
  let countered = false;
  for (let tick = 0; tick < 16; ++tick) {
    for (const event of battle.tick().events) {
      if (event.payload.heroId !== "1") continue;
      if (event.type === "TurnStarted") spent = false;
      if (event.payload.text?.includes("消耗反应")) {
        assert.equal(spent, false);
        spent = true;
      }
      if (event.payload.text?.includes("拦截后反击")) {
        assert.equal(spent, true);
        countered = true;
      }
    }
  }
  assert.equal(countered, true);
});

function route(snapshot, predicate) {
  const nodes = new Map(snapshot.map.nodes.filter((node) => node.floor === snapshot.currentFloorDepth)
    .map((node) => [node.id, node]));
  const queue = [{ id: snapshot.currentNodeId, steps: [] }];
  const seen = new Set(queue.map(({ id }) => id));
  for (const { id, steps } of queue) {
    const node = nodes.get(id);
    if (predicate(node)) return steps;
    for (const next of node.nextNodeIds) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push({ id: next, steps: [...steps, next] });
    }
  }
  return [];
}

test("a deterministic expedition can finish all three chapters", async () => {
  const { NativeExpedition } = await loadEngine();
  const engine = new NativeExpedition();
  await engine.startRun({ seed: 5, chapterId: 101, interactiveDeployment: true });
  const chapters = new Set();
  let final;
  for (let step = 0; step < 170; ++step) {
    const run = await engine.getRunSnapshot();
    chapters.add(run.chapterId);
    if (run.phase === "failed" || run.phase === "chapter_result") {
      final = run;
      break;
    }
    if (run.phase === "event") {
      const option = run.eventState.options.find((entry) => entry.zeroRisk) ?? run.eventState.options[0];
      if (!run.eventState.result) assert.equal((await engine.chooseEventOption(option.id)).accepted, true);
      assert.equal((await engine.continueEvent()).accepted, true);
    } else if (run.phase === "shop") {
      const need = run.team.filter((hero) => !hero.isDead).reduce((damage, hero) => damage + hero.maxHp - hero.hp, 0);
      for (const [name, needed] of [
        ["复活卷轴", run.team.some((hero) => hero.isDead)],
        ["治疗药水", need >= 9],
        ["防护披风", !run.equipments.some((item) => item.name === "防护披风")],
      ]) {
        const item = run.shopState.goods.find((good) => good.name === name && !good.sold);
        if (needed && item && (await engine.getRunSnapshot()).gold >= item.price) {
          assert.equal((await engine.shopBuy(item.goodsId)).accepted, true);
        }
      }
      await engine.shopLeave();
    } else if (run.phase === "reward") {
      assert.equal((await engine.chooseReward(1)).accepted, true);
    } else if (run.phase === "battle") {
      const deployment = run.battleSnapshot.leftTeam.map((unit) => unit.gridPosition);
      const preview = engine.previewRunGridBattle(deployment);
      assert.deepEqual(engine.previewRunGridBattle(deployment), preview);
      assert.deepEqual(engine.deployRunGridBattle(deployment), preview.initial);
      for (let tick = 0; tick < 500; ++tick) {
        const frame = engine.tickRunGridBattle();
        if (frame.snapshot.result) break;
      }
      assert.notEqual((await engine.getRunSnapshot()).phase, "battle");
    } else {
      const current = run.map.nodes.find((node) => node.current);
      if (current.nodeType === "stair_down") {
        assert.equal((await engine.stairUse()).accepted, true);
        continue;
      }
      const hurt = run.team.some((hero) => hero.isDead)
        || run.team.reduce((sum, hero) => sum + hero.hp, 0) < run.team.reduce((sum, hero) => sum + hero.maxHp, 0) * 0.65;
      const camp = hurt ? route(run, (node) => node.nodeType === "camp" && !node.visited) : [];
      const goal = camp.length ? camp : route(run, (node) => node.nodeType === (run.currentFloorDepth === 5 ? "boss" : "stair_down"));
      assert.ok(goal.length);
      assert.equal((await engine.choosePath(goal[0])).accepted, true);
      assert.equal((await engine.enterNode()).accepted, true);
    }
  }
  assert.deepEqual([...chapters], [101, 102, 103]);
  assert.equal(final?.phase, "chapter_result");
  assert.equal(final?.chapterResult.success, true);
});
