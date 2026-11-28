import { test, expect } from "@playwright/test";
import path from "path";

const uiDir = path.resolve(__dirname, "../../crates/mr-app/ui");

test.describe("Настройки — детекция и модели", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(`file://${path.join(uiDir, "settings.html")}`);
  });

  test("вкладки детекция и модели", async ({ page }) => {
    await page.getByRole("button", { name: "Детекция" }).click();
    await expect(page.getByTestId("panel-detection")).toBeVisible();
    await page.getByRole("button", { name: "Модели" }).click();
    await expect(page.getByTestId("panel-models")).toBeVisible();
    await expect(page.locator("#model_variant")).toBeVisible();
  });
});
