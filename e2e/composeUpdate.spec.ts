import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { IDS } from "../scripts/fixtures/ui";
import { expect, test } from "./fixtures";

const serviceUrl = `/api/services/${IDS.traefik}`;
const composeUrl = `${serviceUrl}/compose`;

test.beforeEach(async ({ request }) => {
  expect(
    (await request.post("/__test/reset", { data: { scenario: "compose-update" } })).ok(),
  ).toBeTruthy();
});

test("Update pins the detected tag in Compose without changing the running version", async ({
  page,
  request,
}) => {
  const { metadata } = await (await request.get(serviceUrl)).json();
  const { composeRoot } = await (await request.get("/api/config")).json();
  const file = join(composeRoot, "compose.yaml");
  const before = await readFile(file, "utf8");
  const running = `${metadata.image}:${metadata.imageTag}`;

  expect(before).toContain(running);
  expect(metadata.hasUpdate).toBe(true);
  expect(metadata.latestVersion).not.toBe(metadata.imageTag);

  await page.goto("/services");
  const row = page.getByRole("row").filter({ hasText: "traefik" });

  await row.getByRole("button", { name: "Update", exact: true }).click();
  await expect(row.getByText(/Pinned in Compose/)).toBeAttached();
  expect(await readFile(file, "utf8")).toBe(
    before.replace(running, `${metadata.image}:${metadata.latestVersion}`),
  );
  expect((await (await request.get(serviceUrl)).json()).metadata).toMatchObject({
    containerId: metadata.containerId,
    imageTag: metadata.imageTag,
    hasUpdate: true,
  });
  await page.reload();
  await expect(row.getByText(/Pinned in Compose/)).toBeAttached();
});

test("a stale Update button recognizes a pin already applied by another client", async ({
  page,
  request,
}) => {
  await page.goto("/services");
  const row = page.getByRole("row").filter({ hasText: "traefik" });
  const update = row.getByRole("button", { name: "Update", exact: true });

  await expect(update).toBeVisible();
  const { revision, target } = await (await request.get(composeUrl)).json();

  expect(
    (await request.patch(composeUrl, { data: { revision, expectedVersion: target } })).ok(),
  ).toBeTruthy();
  const conflict = page.waitForResponse(
    (r) => r.url().endsWith(composeUrl) && r.request().method() === "PATCH",
  );

  await update.click();
  expect((await conflict).status()).toBe(409);
  await expect(row.getByText(/Pinned in Compose/)).toBeAttached();
  await expect(row.getByRole("alert")).toHaveCount(0);
});

test("an unsuccessful write leaves the error visible when the pin is unchanged", async ({
  page,
}) => {
  await page.route(`**${composeUrl}`, (route) =>
    route.request().method() === "PATCH" ? route.abort() : route.continue(),
  );
  await page.goto("/services");
  const row = page.getByRole("row").filter({ hasText: "traefik" });
  const update = row.getByRole("button", { name: "Update", exact: true });

  await update.click();
  await expect(row.getByRole("alert")).toContainText("Update not saved");
  await expect(update).toBeVisible();
});
