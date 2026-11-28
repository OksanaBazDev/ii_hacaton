import { test, expect } from "@playwright/test";

/**
 * Tray — нативное меню Windows; E2E через Playwright недоступен без драйвера.
 * Покрытие: cargo build -p mr-app + ручная проверка меню RU.
 */
test.describe("Tray", () => {
  test.skip(true, "native tray requires manual or tauri-driver");

  test("placeholder", async () => {
    expect(true).toBeTruthy();
  });
});
