import { expect, test } from "@playwright/test";

test("built app loads its sign-in flow and PWA assets", async ({ page }) => {
  const firestoreRequests = [];
  page.on("request", (request) => {
    if (request.url().includes("firebase-firestore")) firestoreRequests.push(request.url());
  });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "My Kharcha" })).toBeVisible();
  await expect(page.getByPlaceholder("Email")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("button", { name: "Reset password" })).toBeVisible();
  expect(firestoreRequests).toHaveLength(0);

  const manifest = await page.request.get("/manifest.json");
  expect(manifest.ok()).toBe(true);
  expect((await manifest.json()).name).toBe("My Kharcha");

  const worker = await page.request.get("/sw.js");
  expect(worker.ok()).toBe(true);
  expect(await worker.text()).toContain("kharcha-");
});
