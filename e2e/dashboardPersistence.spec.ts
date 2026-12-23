import type { Locator, Page } from "@playwright/test";

import { IDS } from "../scripts/fixtures/ui.js";
import { expect, test } from "./fixtures.js";
import { openDashboard } from "./screens.js";

function node(page: Page, id: string) {
  return page.locator(`.react-flow__node[data-id="${id}"]`);
}

// Compare canvas coordinates, not viewport pixels: fitting after reload changes the zoom.
async function bounds(locator: Locator) {
  return locator.evaluate((element: HTMLElement) => {
    const { e: x, f: y } = new DOMMatrixReadOnly(getComputedStyle(element).transform);

    return { x, y, width: element.offsetWidth, height: element.offsetHeight };
  });
}

async function drag(page: Page, x: number, y: number, dx: number, dy: number) {
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + dy, { steps: 8 });
  await page.mouse.up();
}

async function saveMove(page: Page, move: () => Promise<void>) {
  const saved = page.waitForResponse("**/api/positions");

  await move();
  expect((await saved).ok()).toBeTruthy();
}

test("the metrics label stays inside its edge when Grafana is selected", async ({ page }) => {
  await openDashboard(page);
  await node(page, IDS.grafana).click();
  await expect(node(page, IDS.grafana)).toHaveClass(/selected/);
  const link = page.locator('.react-flow__edge[data-id="link-5"]');

  await expect(link.getByText("metrics", { exact: true })).toBeVisible();
});

test("keyboard moves survive status refresh and reload", async ({ page }) => {
  await openDashboard(page);
  const service = node(page, IDS.postgres);
  const before = await bounds(service);

  await service.click();
  await saveMove(page, () => service.press("ArrowRight"));
  const moved = await bounds(service);

  expect(moved.x).toBeGreaterThan(before.x);
  await page.waitForResponse("**/api/serviceStatuses");
  await expect(service).toHaveClass(/selected/);
  expect(await bounds(service)).toEqual(moved);
  await openDashboard(page);
  expect(await bounds(service)).toEqual(moved);
});

test("dragging a selection saves every selected service", async ({ page }) => {
  await openDashboard(page);
  const first = node(page, IDS.postgres);
  const second = node(page, IDS.redis);
  const a = (await first.boundingBox())!;
  const b = (await second.boundingBox())!;
  const before = await Promise.all([bounds(first), bounds(second)]);

  await page.keyboard.down("Shift");
  await drag(page, a.x - 10, a.y - 10, b.x + b.width - a.x + 20, a.height + 20);
  await page.keyboard.up("Shift");
  await expect(page.locator(".react-flow__node.selected")).toHaveCount(2);
  await saveMove(page, () => drag(page, a.x + 40, a.y + 40, 48, -24));
  const after = await Promise.all([bounds(first), bounds(second)]);

  expect(after[0].x).toBeGreaterThan(before[0].x);
  expect(after[1].x).toBeGreaterThan(before[1].x);
  await openDashboard(page);
  expect(await Promise.all([bounds(first), bounds(second)])).toEqual(after);
});

test("Backspace deletes a link, but hiding a service preserves its links", async ({
  page,
  request,
}) => {
  await openDashboard(page);
  const link = page.locator('.react-flow__edge[data-id="link-3"]');

  await link.press("Enter");
  await expect(link).toHaveClass(/selected/);
  const deleted = page.waitForResponse("**/api/links/link-3");

  await page.keyboard.press("Backspace");
  expect((await deleted).ok()).toBeTruthy();
  await page.reload();
  await expect(page.locator(".react-flow__edge")).toHaveCount(4);
  await expect(link).toHaveCount(0);

  const url = `/api/services/${IDS.redis}/dashboard`;
  const hidden = page.waitForResponse(`**${url}`);

  await node(page, IDS.redis).click();
  await page.keyboard.press("Delete");
  expect((await hidden).ok()).toBeTruthy();
  await expect(node(page, IDS.redis)).toHaveCount(0);
  expect((await request.post(url)).ok()).toBeTruthy();
  await page.reload();
  await expect(page.locator('.react-flow__edge[data-id="link-4"]')).toBeVisible();
});

test("top-left resizing anchors the opposite corner and nested service after reload", async ({
  page,
}) => {
  await openDashboard(page);
  const child = node(page, IDS.postgres);
  const parent = node(page, IDS.nginx);

  const from = (await child.boundingBox())!;
  const to = (await parent.boundingBox())!;

  await saveMove(page, () => drag(page, from.x + 40, from.y + 40, to.x - from.x, to.y - from.y));
  await expect(parent.locator(".flow-service-node--container")).toBeVisible();
  await parent.locator(".flow-service-node__header").click();
  const handle = parent.locator(".react-flow__resize-control.top.left.handle");

  await expect(handle).toBeVisible();
  const corner = (await handle.boundingBox())!;
  const original = await bounds(parent);
  const nested = await bounds(child);

  await saveMove(page, () =>
    drag(page, corner.x + corner.width / 2, corner.y + corner.height / 2, -48, -48),
  );
  const resized = await bounds(parent);

  expect(resized.x).toBeLessThan(original.x);
  expect(resized.y).toBeLessThan(original.y);
  expect(resized.x + resized.width).toBe(original.x + original.width);
  expect(resized.y + resized.height).toBe(original.y + original.height);
  expect(await bounds(child)).toEqual(nested);
  await openDashboard(page);
  expect(await bounds(parent)).toEqual(resized);
  expect(await bounds(child)).toEqual(nested);
});
