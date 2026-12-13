export async function loadLegacyBattleHost() {
  const runtime = window as typeof window & { global?: Window; process?: Record<string, unknown> };
  runtime.global = window;
  const process = runtime.process ?? (runtime.process = {});
  process.env ??= {};
  process.versions ??= { node: "20.0.0" };
  process.stdin ??= { fd: 0 };
  process.stdout ??= { fd: 1, write() {} };
  process.stderr ??= { fd: 2, write() {} };
  const { LuaBattleHost } = await import("./LuaBattleHost");
  return LuaBattleHost.create();
}
