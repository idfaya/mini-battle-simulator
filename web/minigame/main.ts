import { NativeExpedition } from "../app/game/nativeExpedition";
import { Expedition } from "./expedition";
import type { Platform } from "./surface";

declare const wx: Platform | undefined;
declare const tt: Platform | undefined;

const platform = typeof tt !== "undefined" ? tt : typeof wx !== "undefined" ? wx : undefined;
if (!platform) throw new Error("请在微信或抖音小游戏环境中启动");

const game = new Expedition(platform);
void game.load(async () => new NativeExpedition());
