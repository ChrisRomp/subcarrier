import { expect, test } from "@playwright/test";

test("serves the React scaffold from the API", async ({ page }) => {
  await page.goto("/");

  await expect(page.getByRole("heading", { level: 1, name: "Subcarrier" })).toBeVisible();
});
