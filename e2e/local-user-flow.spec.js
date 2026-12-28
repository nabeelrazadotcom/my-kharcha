import { expect, test } from "@playwright/test";

test("local user journey: first run, money flows, history, reports, and remembered session", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("Email address").fill("tester@example.test");
  await page.getByLabel("Password").fill("correct-horse");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Your accounts" })).toBeVisible();
  await expect(page.getByText("Start with an account", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Create your first account" }).click();
  await page.getByPlaceholder("Account name").fill("Wallet");
  await page.locator('#dlg [name="balance"]').fill("10000");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("button", { name: /Wallet.*Rs/ })).toBeVisible();

  await page.getByRole("button", { name: "Add account" }).first().click();
  await page.getByPlaceholder("Account name").fill("Bank");
  await page.locator('#dlg [name="balance"]').fill("2000");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("button", { name: /Bank.*Rs/ })).toBeVisible();

  await page.getByRole("button", { name: "Add entry" }).click();
  await expect(page.getByRole("button", { name: "Spent" })).toBeVisible();
  await page.getByRole("button", { name: "Spent" }).click();
  await page.locator('#dlg [name="amount"]').fill("1000");
  await page.locator('#dlg [name="note"]').fill("Coffee");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Entry saved.")).toBeVisible();
  await expect(page.getByRole("button", { name: /Wallet.*Rs 9,000/ })).toBeVisible();

  await page.getByRole("button", { name: "Add entry" }).click();
  await page.getByRole("button", { name: "Transfer", exact: true }).click({ timeout: 2500 });
  await page.locator('#dlg [name="amount"]').fill("500");
  await page.locator('#dlg [name="account"]').selectOption({ label: "Wallet" });
  await page.locator('#dlg [name="to"]').selectOption({ label: "Bank" });
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("button", { name: /Wallet.*Rs 8,500/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /Bank.*Rs 2,500/ })).toBeVisible();

  await page.getByRole("button", { name: "Add entry" }).click();
  await page.getByRole("button", { name: "Received" }).click();
  await page.locator('#dlg [name="amount"]').fill("300");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("button", { name: /Wallet.*Rs 8,800/ })).toBeVisible();

  await page.getByRole("tab", { name: "History" }).click();
  await page.getByLabel("Search transactions").fill("Coffee");
  await page.getByRole("button", { name: "Apply filters" }).click();
  await expect(page.getByText("Coffee")).toBeVisible();
  await expect(page.getByText("Transfer", { exact: true })).toHaveCount(0);

  await page.getByRole("tab", { name: "Reports" }).click();
  await expect(page.getByRole("heading", { name: "Your reports" })).toBeVisible();
  await expect(page.getByRole("button", { name: /Download monthly report/ })).toBeEnabled();

  await page.reload();
  await expect(page.getByRole("heading", { name: "Your accounts" })).toBeVisible();
  await expect(page.getByRole("button", { name: /Wallet.*Rs 8,800/ })).toBeVisible();
});
