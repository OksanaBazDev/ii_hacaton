import { test, expect } from "@playwright/test";
import path from "path";

const uiDir = path.resolve(__dirname, "../../crates/mr-app/ui");

test.describe("Overlay детекции", () => {
  test("кнопки Начать и Не сейчас", async ({ page }) => {
    await page.goto(`file://${path.join(uiDir, "overlay.html")}`);
    await expect(page.getByTestId("overlay-root")).toBeVisible();
    await expect(page.getByTestId("overlay-start")).toHaveText("Начать");
    await expect(page.getByTestId("overlay-snooze")).toHaveText("Не сейчас");
  });
});
