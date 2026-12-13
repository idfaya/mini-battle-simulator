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

test("ash breath stays in its lane and a wall between heroes cuts the electrical jump", async () => {
  const { AutoBattle, createHero } = await loadEngine("combat");
  const heroes = [1, 2, 3].map((id) => createHero(id, 900005, 4));
  const cast = (enemy, right, deployment, walls = []) => {
    const battle = new AutoBattle({ waves: [[enemy]], layout: { right: [right], walls } },
      heroes, 1, warded, deployment);
    return battle.tick().events.find((event) => event.type === "SkillCastStarted").payload;
  };
  const lane = [point(2, 3), point(1, 3), point(2, 4)];
  const breath = cast(910018, point(5, 3), lane);
  assert.equal(breath.skillId, 81000001);
  assert.deepEqual(breath.targets.map(({ id }) => id), ["1", "2"]);
  assert.notEqual(cast(910018, point(5, 3), lane, [point(3, 3)]).skillId, breath.skillId);
  const chain = [point(2, 2), point(2, 4), point(1, 5)];
  const arc = cast(910019, point(5, 2), chain);
  assert.equal(arc.skillId, 81000002);
  assert.deepEqual(arc.targets.map(({ id }) => id), ["1", "2"]);
  assert.deepEqual(cast(910019, point(5, 2), chain, [point(2, 3)]).targets.map(({ id }) => id), ["1"]);
});

test("Magic Missile ignores creature cover, and Shield spends a reaction only on a preventable hit", async () => {
  const { AutoBattle, createHero } = await loadEngine("combat");
  const mage = createHero(1, 900003, 5);
  const missile = (walls) => new AutoBattle({
    waves: [[910017, 910001]], layout: { right: [point(4, 2), point(5, 2)], walls },
  }, [mage], 1, warded, [point(2, 2)]).tick().events;
  const hit = missile([]).find((event) => event.type === "DamageDealt" && event.payload.skillId === 82000001);
  assert.equal(hit?.payload.targetName, "史莱姆");
  assert.ok(hit.payload.damage >= 6 && hit.payload.damage <= 15);
  assert.equal(hit.payload.isCrit, false);
  assert.ok(!missile([point(3, 2)]).some((event) => event.payload.skillId === 82000001));

  const battle = new AutoBattle({ waves: [[910014, 910014]], layout: { right: [point(3, 2), point(3, 3)] } },
    [mage], 1, warded, [point(2, 2)]);
  const ac = battle.snapshot().leftTeam[0].ac;
  let raised = 0;
  let reset = false;
  for (let tick = 0; tick < 22; ++tick) {
    const { events, snapshot } = battle.tick();
    if (events.some((event) => event.type === "SkillCastStarted" && event.payload.skillId === 82000002)) {
      ++raised;
      assert.equal(snapshot.leftTeam[0].ac, ac + 5);
      assert.ok(events.some((event) => event.type === "Miss" && event.payload.targetId === "1"));
      assert.equal(events.filter((event) => /消耗反应 · 护盾术/.test(event.payload.text ?? "")).length, 1);
    } else if (raised && events.some((event) => event.type === "TurnStarted" && event.payload.heroId === "1")) {
      assert.equal(snapshot.leftTeam[0].ac, ac);
      reset = true;
    }
  }
  assert.equal(raised, 1);
  assert.equal(reset, true);
});

test("Web disappears on a failed concentration check and Command skips exactly one turn", async () => {
  const { AutoBattle, createHero } = await loadEngine("combat");
  const wall = point(5, 2);
  const web = new AutoBattle({ waves: [[910004, 910004]], layout: { right: [point(4, 2), point(4, 3)], walls: [wall] } },
    [createHero(1, 900002, 5, [82000003])], 10, warded, [point(2, 2)]);
  const rounds = Array.from({ length: 4 }, () => web.tick());
  assert.ok(rounds[1].snapshot.gridWebs.length > 0);
  assert.ok(!rounds[1].snapshot.gridWebs.some((cell) => cell.x === wall.x && cell.y === wall.y));
  assert.ok(rounds[2].events.some((event) => /蛛网缠足/.test(event.payload.text ?? "")));
  assert.ok(!rounds[2].events.some((event) => event.type === "GridUnitMoved"));
  assert.ok(rounds[3].events.some((event) => /专注结束.*体质豁免/.test(event.payload.text ?? "")));
  assert.deepEqual(rounds[3].snapshot.gridWebs, []);

  const command = new AutoBattle({ waves: [[910004, 910014]], layout: { right: [point(3, 2), point(4, 2)] } },
    [createHero(1, 900007, 4, [82000004])], 1, () => ({ stats: { tempHp: 30 }, resistances: new Set() }), [point(2, 2)]);
  const events = Array.from({ length: 10 }, () => command.tick().events).flat();
  const cast = events.find((event) => event.type === "SkillCastStarted" && event.payload.skillId === 82000004);
  assert.deepEqual(cast?.payload.targets.map(({ name }) => name), ["兽人斗士"]);
  const skipped = events.filter((event) => event.type === "TurnSkipped" && event.payload.reason === "命令术 · 伏地");
  assert.deepEqual(skipped.map((event) => event.payload.heroId), ["1002"]);
});

test("the six class spells resolve with one action budget, clear blast lanes and caster-owned Hex", async () => {
  const { AutoBattle, createHero } = await loadEngine("combat");
  const builds = [[900003, 82000009], [900002, 82000008], [900007, 82000007],
    [900009, 82000005], [900008, 82000006], [900004, 82000010]];
  const party = builds.map(([configId, skill], index) => createHero(index + 1, configId, 5, [skill]));
  const walls = [point(4, 3), point(4, 4)];
  const battle = new AutoBattle({
    waves: [[910014, 910003, 910016, 910013, 910019]],
    layout: { walls, right: [point(3, 2), point(3, 4), point(6, 1), point(6, 2), point(8, 4)] },
  }, party, 101003, () => ({ stats: {}, resistances: new Set() }),
  [point(2, 2), point(1, 1), point(2, 3), point(2, 4), point(1, 4), point(1, 3)]);
  const frames = [];
  for (let tick = 0; tick < 120; ++tick) {
    const frame = battle.tick();
    frames.push(frame);
    if (frame.snapshot.result) break;
  }
  const events = frames.flatMap((frame) => frame.events);
  for (const id of [82000005, 82000006, 82000007, 82000008, 82000009, 82000010]) {
    assert.ok(events.some((event) => event.type === "SkillCastStarted" && event.payload.skillId === id), String(id));
  }
  const misty = frames.find((frame) => frame.events.some((event) => event.payload.teleport));
  const jump = misty.events.find((event) => event.payload.teleport).payload;
  assert.ok(Math.abs(jump.from.x - jump.to.x) + Math.abs(jump.from.y - jump.to.y) <= 3);
  assert.ok(!misty.events.some((event) => /借机攻击/.test(event.payload.text ?? "")));
  assert.equal(misty.events.filter((event) => event.type === "SkillCastStarted" && event.payload.heroId === "1").length, 2);
  const faith = frames.findIndex((frame) => frame.events.some((event) => event.type === "SkillCastStarted" && event.payload.skillId === 82000005));
  const wardedUnit = frames[faith].snapshot.leftTeam.find((unit) => unit.buffs.some((buff) => buff.buffId === 82000005));
  assert.equal(wardedUnit.ac, frames[faith - 1].snapshot.leftTeam.find((unit) => unit.id === wardedUnit.id).ac + 2);
  const blast = frames.find((frame) => frame.events.some((event) => event.type === "SpellAreaHit"));
  const cells = blast.events.find((event) => event.type === "SpellAreaHit").payload.cells;
  for (const wall of walls) assert.ok(!cells.some(({ x, y }) => x === wall.x && y === wall.y));
  const fireHits = blast.events.filter((event) => event.type === "DamageDealt" && event.payload.skillId === 82000008);
  assert.ok(fireHits.length >= 2 && fireHits.every((event) => Number(event.payload.targetId) > 1000));
  assert.ok(frames.some((frame) => frame.snapshot.gridGuardians.length > 0));
  assert.ok(events.some((event) => event.type === "DamageDealt" && event.payload.skillId === 82000007));
  assert.ok(events.some((event) => /遭藤蔓束缚/.test(event.payload.text ?? "")));
  assert.ok(events.some((event) => /将妖术转移/.test(event.payload.text ?? "")));
  const hexHits = events.filter((event) => /妖术附伤/.test(event.payload.text ?? ""));
  assert.ok(hexHits.length > 0 && hexHits.every((event) => event.payload.heroId === "6"));
  assert.equal(frames.at(-1).snapshot.result?.winner, "left");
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

test("seed 16 clears both optional encounters and keeps reinforcements for bosses only", async () => {
  const { NativeExpedition } = await loadEngine();
  const engine = new NativeExpedition();
  await engine.startRun({ seed: 16, chapterId: 101, interactiveDeployment: true });
  const chapters = new Set();
  const branches = new Map([
    [102, { id: 2009, theme: "furnace", hint: "门后有撞铁声和灼热气流", target: 910018 }],
    [103, { id: 2008, theme: "rift", hint: "门后传来跳跃的电弧声", target: 910019 }],
  ]);
  const clearedBranches = [];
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
      const room = run.map.nodes.find((node) => node.current);
      const boss = room.nodeType === "boss";
      if (boss) {
        assert.equal(run.battleSnapshot.rightTeam.length, 2);
        assert.ok(run.battleSnapshot.reserveRemaining > 0);
      } else {
        assert.equal(run.battleSnapshot.reserveRemaining, 0);
      }
      const branch = branches.get(run.chapterId);
      if (room.roomTheme) {
        assert.equal(room.roomTheme, branch.theme);
        assert.equal(room.tacticalTargetId, branch.target);
        assert.deepEqual(room.roomWalls, run.battleSnapshot.gridWalls);
      }
      const deployment = run.battleSnapshot.leftTeam.map((unit) => unit.gridPosition);
      const preview = engine.previewRunGridBattle(deployment);
      assert.deepEqual(engine.previewRunGridBattle(deployment), preview);
      assert.deepEqual(engine.deployRunGridBattle(deployment), preview.initial);
      let reinforcement = false;
      for (let tick = 0; tick < 500; ++tick) {
        const frame = engine.tickRunGridBattle();
        reinforcement ||= frame.events.some((event) => event.type === "CombatLog" && event.payload.text === "敌方增援进场");
        if (frame.snapshot.result) break;
      }
      const settled = await engine.getRunSnapshot();
      assert.notEqual(settled.phase, "battle");
      assert.equal(reinforcement, boss);
      if (room.roomTheme) {
        assert.equal(settled.lastBattleSummary.won, true);
        assert.ok(settled.lastBattleSummary.earnedGold > 0 && settled.lastBattleSummary.expReward > 0);
        assert.deepEqual(settled.map.nodes.find((node) => node.current).roomWalls, room.roomWalls);
        clearedBranches.push(room.roomTheme);
      }
    } else {
      const current = run.map.nodes.find((node) => node.current);
      if (current.nodeType === "stair_down") {
        assert.equal((await engine.stairUse()).accepted, true);
        continue;
      }
      const hurt = run.team.some((hero) => hero.isDead)
        || run.team.reduce((sum, hero) => sum + hero.hp, 0) < run.team.reduce((sum, hero) => sum + hero.maxHp, 0) * 0.65;
      const camp = hurt ? route(run, (node) => node.nodeType === "camp" && !node.visited) : [];
      const branch = branches.get(run.chapterId);
      const detour = branch ? route(run, (node) => node.id === branch.id && !node.visited) : [];
      const goal = camp.length ? camp : detour.length ? detour
        : route(run, (node) => node.nodeType === (run.currentFloorDepth === 5 ? "boss" : "stair_down"));
      assert.ok(goal.length);
      if (branch && goal[0] === branch.id) {
        assert.equal(run.map.nodes.find((node) => node.id === branch.id).doorHint, branch.hint);
      }
      assert.equal((await engine.choosePath(goal[0])).accepted, true);
      assert.equal((await engine.enterNode()).accepted, true);
    }
  }
  assert.deepEqual([...chapters], [101, 102, 103]);
  assert.deepEqual(clearedBranches, ["furnace", "rift"]);
  assert.equal(final?.phase, "chapter_result");
  assert.equal(final?.chapterResult.success, true);
});
