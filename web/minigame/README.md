# MiniBattle 微信和抖音小游戏

从仓库根目录执行以下命令。构建产物分别位于 `web/dist-minigame/wechat` 和 `web/dist-minigame/douyin`。

```sh
npm --prefix web ci
npm --prefix web run build:minigame
npm --prefix web run test:minigame
```

导入时选择包含 `game.js` 的目录。两个包共用 TypeScript 远征引擎，使用平台 Canvas、触屏和安全区 API。关卡和头像随包加载，游戏运行可以离线。

## 平台导入

- **微信**使用微信开发者工具的新建或导入小游戏入口。默认配置为 `touristappid`，供开发阶段使用。上传时填入自己的**小游戏** AppID。
- **抖音**使用抖音开发者工具的导入小游戏入口。导入时填入自己的**小游戏** AppID。
- 在打包机器上，也可以设置 `WECHAT_APP_ID` 或 `DOUYIN_APP_ID` 再构建，构建会写入对应的 `project.config.json`。
- 平台开发者工具可通过启动参数 `seed=53` 复现骷髅卫所和暗影祭坛。正式上传前用绑定了项目账号的真机预览和审核流程验收。

## 验证范围

测试在模拟微信、抖音 API 的沙盒中执行打包后的脚本，覆盖竖屏触屏、探索事件、门线索、两种战场、预演、自动战斗、战报和升级。另一项用例从一层入口推进到第三章通关。Lua 引擎可在 Web 开发服通过 `?engine=lua` 运行，供逐回合和专长效果对照。
