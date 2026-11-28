import { test, expect } from "@playwright/test";
import path from "path";

const uiDir = path.resolve(__dirname, "../../crates/mr-app/ui");

test.describe("Настройки — хранилище и аудио", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(`file://${path.join(uiDir, "settings.html")}`);
  });

  test("вкладки хранилище и аудио", async ({ page }) => {
    await expect(page.getByTestId("settings-root")).toBeVisible();
    await expect(page.getByTestId("panel-storage")).toBeVisible();
    await page.getByRole("button", { name: "Аудио" }).click();
    await expect(page.getByTestId("panel-audio")).toBeVisible();
    await page.getByRole("button", { name: "Обновить список" }).click();
    await expect(page.locator("#device-list li").first()).toBeVisible();
  });
});
