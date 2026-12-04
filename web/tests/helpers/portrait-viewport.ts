import { expect, type Locator, type Page } from "playwright/test";

export async function expectOneScreen(page: Page, ...regions: Locator[]) {
  const viewport = page.viewportSize();
  if (!viewport) throw new Error("The portrait test needs a fixed viewport");
  for (const region of regions) {
    await expect(region).toBeInViewport({ ratio: 0.98 });
    const rect = await region.boundingBox();
    expect(rect).not.toBeNull();
    expect(rect!.x).toBeGreaterThanOrEqual(-1);
    expect(rect!.y).toBeGreaterThanOrEqual(-1);
    expect(rect!.x + rect!.width).toBeLessThanOrEqual(viewport.width + 1);
    expect(rect!.y + rect!.height).toBeLessThanOrEqual(viewport.height + 1);
  }
  expect(await page.locator("#app").evaluate((app) => ({
    x: app.scrollLeft, y: app.scrollTop, overflow: app.scrollHeight - app.clientHeight,
  }))).toEqual({ x: 0, y: 0, overflow: 0 });
}
