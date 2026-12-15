import { heroes } from "../game/content";
import type { Campaign } from "../game/campaign";
import type { Checkpoint, Provisions } from "../game/nativeExpedition";
import { createGridPortrait } from "./gridRoom";
import "./camp.css";

const regions = ["霜缚山道", "灰烬幽谷", "深渊王座"];
const roles = ["", "突袭", "前排", "连击", "守护", "远射", "治疗", "火焰", "冰霜", "雷电", "狂怒"];
const location = (chapter: number, depth: number) =>
  regions[chapter - 101] + " · " + (depth === 9 ? "隐藏层" : "第 " + depth + " 层");

function element<K extends keyof HTMLElementTagNameMap>(tag: K, label = "", style = "") {
  const node = document.createElement(tag);
  node.textContent = label;
  node.className = style;
  return node;
}

function button(label: string, click: () => void, style = "") {
  const node = element("button", label, style);
  node.onclick = click;
  return node;
}

export function createCamp(container: HTMLElement, campaign: Campaign, start: (resume: boolean, seed?: number) => Promise<void>) {
  const dialog = element("dialog", "", "frontier");
  dialog.setAttribute("aria-label", "边境营地");
  dialog.oncancel = event => event.preventDefault();
  container.append(dialog);
  const p = campaign.profile;
  let replaySeed: number | undefined;
  function screen(title: string, tagline: string) {
    const page = element("section");
    page.append(element("small", "M I N I B A T T L E　 /　边境营地"), element("h1", title), element("p", tagline));
    if (campaign.warning) page.append(element("strong", campaign.warning));
    dialog.replaceChildren(page);
    if (!dialog.open) dialog.showModal();
    return page;
  }
  function heroCard(id: number, click: () => void) {
    const hero = heroes[id]!;
    const card = button("", click, "recruit");
    card.append(createGridPortrait({ classId: hero.Class, heroId: id }, true),
      element("b", hero.Name.split("(")[0]), element("span", roles[hero.Class]));
    return card;
  }
  function recruit(slot: number) {
    const page = screen("征召队员", "选择替代" + heroes[p.roster[slot]]!.Name + "的职业，已入队者可交换位置。");
    const grid = element("div", "", "formation reserves");
    for (const hero of Object.values(heroes)) {
      if (!hero) continue;
      const id = hero.AllyID;
      const old = p.roster.indexOf(id);
      const card = heroCard(id, () => {
        if (old >= 0) p.roster[old] = p.roster[slot];
        p.roster[slot] = id;
        home();
      });
      card.setAttribute("aria-pressed", String(old >= 0));
      grid.append(card);
    }
    page.append(grid, button("返回营地", home, "primary"));
  }
  function history() {
    const page = screen("远征纪事", `结束 ${p.attempts} 次　·　战斗胜利 ${p.wins} 次　·　凯旋 ${p.clears} 次`);
    const list = element("div", "", "chronicle");
    list.append(element("b", p.wins >= 3 ? "医馆已开放 · 可携带救援包" : `医馆 · 累计赢得战斗 ${p.wins}/3`),
      element("b", p.expanded ? "粮仓已扩建 · 出征食物 +1" : "粮仓 · 击败霜缚山道首领"),
      element("b", p.clears ? "王座之光 · 三章已通关" : "王座之光 · 击败雷霆领主"));
    for (const run of p.history) {
      list.append(element("h3", run.result + "　" + location(run.chapter, run.depth)),
        element("p", run.team.join(" · ")), element("small", `${run.wins} 胜　地图 #${run.seed}`));
      if (!p.active) list.append(button("重走这张地图", () => {
        replaySeed = run.seed;
        home();
      }));
    }
    page.append(list, button("返回营地", home, "primary"));
  }
  async function launch(resume: boolean) {
    dialog.close();
    try { await start(resume, replaySeed); replaySeed = undefined; }
    catch (error) {
      console.error(error);
      const page = screen("无法出征", "无法恢复这次远征。可以保留存档返回，或放弃此次进度。");
      page.append(button("返回", home), button("放弃此次进度", () => { p.active = undefined; home(); }));
    }
  }
  function home() {
    const active = p.active;
    const page = screen(active ? "未尽的远征" : "王座远征",
      active ? location(active.chapter, active.depth) + "　·　" + active.victories + " 胜" : regions.join("　›　"));
    const row = element("div", "", "formation");
    const ids = active ? active.party.map(hero => hero.configId) : p.roster;
    for (const [slot, id] of ids.entries()) {
      const card = heroCard(id, () => recruit(slot));
      if (active) {
        card.disabled = true;
        const hero = active.party[slot];
        card.lastElementChild!.textContent = hero.hp ? hero.hp + "/" + hero.maxHp : "倒下";
      }
      row.append(card);
    }
    page.append(element("h3", active ? "远征队 · 当前生命" : "出征队伍 · 点头像换人"), row);
    if (!active) {
      const packs = element("div", "", "packs");
      const add = (id: Provisions, name: string, description: string) => {
        const choice = button(name, () => { p.pack = id; home(); });
        choice.setAttribute("aria-pressed", String(p.pack === id));
        choice.append(element("span", description));
        choice.disabled = id === "rescue" && p.wins < 3;
        packs.append(choice);
      };
      add("food", "行军粮", "食物 +1");
      add("gold", "钱袋", "金币 +40");
      add("rescue", "救援包", p.wins >= 3 ? "救起一人" : `战斗胜利 ${p.wins}/3`);
      page.append(element("h3", `行囊 · 基础 100 金 / ${p.expanded ? 2 : 1} 份食物`), packs);
    }
    page.append(element("p", active ? "进度保存在本机。中断的战斗从布阵开始。" :
      "点门探索，寻找下行楼梯。每章第五层击败首领。战前调整站位，战后在物资页用餐。", "hint"),
      button(active ? "继续远征" : replaySeed ? "重走 #" + replaySeed : "踏入山道", () => launch(!!active), "primary"));
    const links = element("div", "", "packs");
    links.append(button("远征纪事 · " + p.attempts, history));
    if (replaySeed) links.append(button("换随机地图", () => { replaySeed = undefined; home(); }));
    if (active) links.append(button("撤回队伍", () => withdraw(active, home)));
    page.append(links);
  }
  function withdraw(state: Checkpoint, back: () => void) {
    const page = screen("撤回队伍？", location(state.chapter, state.depth) + " · " + state.victories + " 胜");
    page.append(element("p", "撤回后本次路线、装备和专长将清空，营地战绩和解锁保留。"),
      button("继续冒险", back, "primary"), button("确认撤回", () => {
        campaign.save(state, true);
        ending();
      }));
  }
  function ending() {
    const run = p.history[0];
    const win = run.result === "凯旋";
    const page = screen(win ? "王座重燃" : run.result === "撤回" ? "平安归营" : "长夜未尽",
      location(run.chapter, run.depth) + "　·　" + run.wins + " 胜");
    page.append(element("h3", run.team.join(" · ")),
      element("p", win ? "雷霆领主倒下，山道上的烽火依次亮起。三章远征完成。" :
        run.result === "撤回" ? "队伍带回了沿途的见闻。下一次可以换一条路。" :
        "这支队伍的名字已刻进纪事。下次可在物资页用餐救起倒下的同伴。"),
      element("p", `营地累计 ${p.wins} 胜　·　${p.wins >= 3 ? "医馆已开放" : "再胜 " + (3 - p.wins) + " 场开放医馆"}${p.expanded ? "　·　粮仓已扩建" : ""}`),
      button("返回营地", home, "primary"), button("远征纪事", history));
  }
  return { home, ending, remove: () => dialog.remove() };
}

export function renderCampaign(panel: HTMLElement, log: HTMLElement, campaign: Campaign, state: Checkpoint,
  use: (rescue: boolean) => void, camp: () => void) {
  const ready = state.phase === "map" || state.phase === "stair";
  const supplies = element("section", "", "trail");
  supplies.append(element("b", location(state.chapter, state.depth) + " · " + state.victories + " 胜"),
    element("span", ["在第五层击败冰魔", "在第五层击败灰烬咏者", "在第五层击败雷霆领主"][state.chapter - 101]));
  if (ready) {
    const eat = button(`用餐 ×${state.food} · 全队回复 35%，救起一人至 30%`, () => use(false));
    eat.disabled = !state.food || state.party.every(h => h.hp === h.maxHp);
    supplies.append(eat);
    if (state.rescues) {
      const rescue = button("救援包 · 救起一人至 60%", () => use(true));
      rescue.disabled = state.party.every(h => h.hp > 0);
      supplies.append(rescue);
    }
    supplies.append(button("暂回营地 · 保留进度", camp));
  }
  supplies.append(element("span", campaign.warning || "已保存到本机"));
  panel.prepend(supplies);
  log.replaceChildren(...(state.journal.length ? state.journal : ["小队抵达霜缚山道，寻找下行楼梯。"]).map(line => element("li", line)));
}
