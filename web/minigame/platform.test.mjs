import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';

const root = new URL('../dist-minigame/', import.meta.url);
const yieldJs = () => new Promise((resolve) => setImmediate(resolve));

for (const [name, globalName, width, height] of [['wechat','wx',320,568],['douyin','tt',390,844]]) {
 test(`${name} runs both encounters without browser APIs`, async () => {
  let touches = {}, text = [], timers = [], shown, hidden, clock = 0, images=0;
  const ctx = new Proxy({
   setTransform(){ text = []; },
   measureText(label){ return {width: Array.from(String(label)).length * 11}; },
   fillText(label,x,y){text.push({label,x,y});},
  }, { get(o,k) { return o[k] ?? (()=>{}); } });
  const sdk = {
    createCanvas: () => ({getContext: () => ctx}),
    createImage: () => { images++; return {set src(name){assert.match(name, /^portraits\/\d+\.webp$/);this.onload?.();}}; },
    getWindowInfo: () => ({ windowWidth:width, windowHeight:height, pixelRatio:2, safeArea: {top:24,bottom:height-20} }),
    getMenuButtonBoundingClientRect: () => ({bottom:62}),
    getLaunchOptionsSync: () => ({query:{seed:'53'}}),
    onTouchStart(f){touches.start=f;},
    onTouchEnd(f){touches.end=f;},
    onShow(f){shown=f;},onHide(f){hidden=f;},
  };
  const script = readFileSync(new URL(`${name}/game.js`, root), 'utf8');
  assert.doesNotMatch(script, /fengari|luaL_newstate|web_generated_files|virtual:minibattle-lua/);
  const env = { [globalName]:sdk, console, Date:class extends Date {static now(){return clock;}}, setTimeout(fn){timers.push(fn);},
    fetch(){throw new Error('network used');} };
  runInNewContext(script,env);
  const find=(label)=>text.find(e=>typeof label === 'string' ? e.label===label : label.test(e.label));
  const has=(label)=>assert.ok(find(label), `${name}: ${label} missing from ${text.map(e=>e.label).join('|')}`);
  const tap=async(label)=>{
    has(label); const {x,y}=find(label);
    const point={clientX:x+3,clientY:y};
    assert.ok(y>=0&&y<height && x>=0 && x<width);
    touches.start({touches:[point]});touches.end({changedTouches:[point]});
    await yieldJs();
  };
  const via=async(dir)=>{await tap(dir);await tap(`穿过${dir}门`);};
  const event=async()=>{await tap('查看房间'); has('返回事件'); await tap('返回事件'); await tap(/^(绕路|转身离开|不靠近)$/); has('事件结果'); await tap('继续探索');};
  const advance=(n)=>{for(let i=0;i<n&&timers.length;i++){clock+=100;timers.shift()();}};
  const fight=async()=>{
   await tap('预演首轮');has('圆圈标出首轮的移动终点');await tap('返回');
   await tap('开始自动战斗');
   hidden();advance(10);shown();
   await tap('跳到结算');advance(120);
   has('战斗结算');has('我方获胜');
   await tap('查看战报');has('战报');await tap('返回');
   await tap('继续远征');
   for(let n=0;n<10&&find('队伍升级');n++) await tap('跳过本次升级');
  };
  await yieldJs();has('开始远征');await tap('开始远征');
  await via('西');await event();await via('北');await tap('下楼');
  await via('东');await event();await via('南');
  await tap('南');has('门后有骨甲碰撞声');await tap('穿过南门');
  has('骷髅卫所');await fight();
  await via('西');await tap('下楼');
  await via('西');await event();await tap('北');has('门后传来低声祷告');await tap('穿过北门');
  has('暗影祭坛');await fight();
  assert.ok(images > 4);
 });
}
