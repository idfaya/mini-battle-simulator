import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "vite";

async function loadEngine() {
  const [bundle] = await build({
    configFile: false,
    logLevel: "silent",
    root: fileURLToPath(new URL("../", import.meta.url)),
    publicDir: false,
    build: { write: false, minify: false, lib: {
      entry: fileURLToPath(new URL("../app/game/nativeExpedition.ts", import.meta.url)), formats: ["es"],
    } },
  });
  const chunk = bundle.output.find((item) => item.type === "chunk");
  return import(`data:text/javascript;base64,${Buffer.from(chunk.code).toString("base64")}`);
}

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
  await engine.startRun({ seed: 131, chapterId: 101, interactiveDeployment: true });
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
