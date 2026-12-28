import { expect, test } from "@playwright/test";

test("built app loads its sign-in flow and PWA assets", async ({ page }) => {
  const firestoreRequests = [];
  page.on("request", (request) => {
    if (request.url().includes("firebase-firestore")) firestoreRequests.push(request.url());
  });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "My Kharcha" })).toBeVisible();
  await expect(page.getByPlaceholder("you@example.com")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("button", { name: "Forgot password?" })).toBeVisible();
  expect(firestoreRequests).toHaveLength(0);

  const manifest = await page.request.get("/manifest.json");
  expect(manifest.ok()).toBe(true);
  const manifestData = await manifest.json();
  expect(manifestData.name).toBe("My Kharcha");
  expect(manifestData.theme_color).toBe("#d51f3b");

  const worker = await page.request.get("/sw.js");
  expect(worker.ok()).toBe(true);
  expect(await worker.text()).toContain("kharcha-");
  expect(await page.locator('meta[name="theme-color"]').getAttribute("content")).toBe("#d51f3b");
});

test("sign-in layout adapts to narrow phones through large desktop", async ({ page }) => {
  for (const width of [260, 320, 360, 390, 600, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "My Kharcha" })).toBeVisible();
    const dimensions = await page.evaluate(() => ({
      viewport: document.documentElement.clientWidth,
      content: document.documentElement.scrollWidth,
    }));
    expect(dimensions.content, `horizontal overflow at ${width}px`).toBeLessThanOrEqual(dimensions.viewport);
    await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
    const controls = await page.getByRole("button", { name: /Sign in|Forgot password/ }).evaluateAll((buttons) =>
      buttons.map((button) => Math.min(button.getBoundingClientRect().width, button.getBoundingClientRect().height)));
    expect(controls.every((size) => size >= 44), `touch targets below 44px at ${width}px`).toBe(true);
  }
});

test("light and dark system appearances keep the sign-in flow readable", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByPlaceholder("you@example.com")).toBeVisible();
  for (const colorScheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme });
    const palette = await page.evaluate(() => ({
      accent: getComputedStyle(document.documentElement).getPropertyValue("--accent").trim(),
      gold: getComputedStyle(document.documentElement).getPropertyValue("--gold").trim(),
    }));
    expect(palette.accent).toBe(colorScheme === "dark" ? "#ff4d68" : "#d51f3b");
    expect(palette.gold).toBe("#ffd21f");
  }
});
