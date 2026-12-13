import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const webRoot = fileURLToPath(new URL("../", import.meta.url));
const output = resolve(webRoot, "dist-minigame");
const platforms = [
  { name: "wechat", variable: "WECHAT_APP_ID", defaultId: "touristappid", prefix: "wx" },
  { name: "douyin", variable: "DOUYIN_APP_ID", defaultId: "", prefix: "tt" },
];
for (const { name, variable, prefix } of platforms) {
  const id = process.env[variable];
  if (id && !new RegExp(`^${prefix}[A-Za-z0-9]+$`).test(id)) {
    throw new Error(`${name} 的 ${variable} 格式不正确`);
  }
}

await mkdir(output, { recursive: true });
const shared = join(output, ".bundle");
await build({
  configFile: false,
  root: webRoot,
  publicDir: false,
  plugins: [{
    name: "check-native-engine",
    generateBundle() {
      for (const rawId of this.getModuleIds()) {
        const id = rawId.replaceAll("\\", "/");
        if (id.includes("/app/lua/") || id.includes("/node_modules/fengari/")) {
          this.error(`小游戏构建引入了旧战斗运行时 ${id}`);
        }
      }
    },
  }],
  build: {
    target: "es2018",
    outDir: shared,
    emptyOutDir: true,
    reportCompressedSize: false,
    lib: {
      entry: join(webRoot, "minigame/main.ts"),
      name: "MiniBattle",
      formats: ["iife"],
      fileName: () => "game.js",
    },
  },
});

for (const { name, variable, defaultId } of platforms) {
  const folder = join(output, name);
  await rm(folder, { recursive: true, force: true });
  await mkdir(folder);
  await cp(join(shared, "game.js"), join(folder, "game.js"));
  await cp(join(webRoot, "app/assets/grid-portraits"), join(folder, "portraits"), { recursive: true });
  await writeFile(join(folder, "game.json"), JSON.stringify({ deviceOrientation: "portrait" }, null, 2) + "\n");
  await writeFile(join(folder, "project.config.json"), JSON.stringify({
    appid: process.env[variable] || defaultId,
    projectname: "MiniBattle",
    compileType: "game",
  }, null, 2) + "\n");
}
await rm(shared, { recursive: true, force: true });
