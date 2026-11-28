import { test, expect } from "@playwright/test";
import path from "path";

const uiDir = path.resolve(__dirname, "../../crates/mr-app/ui");

test.describe("Настройки — LLM, шаблоны, consent", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(`file://${path.join(uiDir, "settings.html")}`);
  });

  test("вкладки LLM, шаблоны и consent", async ({ page }) => {
    await expect(page.getByTestId("settings-root")).toBeVisible();
    await page.getByRole("button", { name: "LLM" }).click();
    await expect(page.getByTestId("panel-llm")).toBeVisible();
    await expect(page.locator("#llm_enabled")).toBeVisible();
    await page.getByRole("button", { name: "Шаблоны" }).click();
    await expect(page.getByTestId("panel-templates")).toBeVisible();
    await page.getByRole("button", { name: "Consent" }).click();
    await expect(page.getByTestId("panel-consent")).toBeVisible();
    await expect(page.locator("#consent_text")).toBeVisible();
  });

  test("сохранение LLM и consent через mock API", async ({ page }) => {
    let saved: Record<string, unknown> | null = null;
    await page.route("http://127.0.0.1:17340/config", async (route) => {
      if (route.request().method() === "GET") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            llm: { enabled: false, base_url: "", model: "" },
            consent: { enabled: false, copy_to_clipboard_text: "" },
            storage: { templates_dir: "./data/templates" },
          }),
        });
        return;
      }
      saved = route.request().postDataJSON() as Record<string, unknown>;
      await route.fulfill({ status: 200, body: "{}" });
    });
    await page.addInitScript(() => {
      window.__API_BASE__ = "http://127.0.0.1:17340";
    });
    await page.reload();
    await page.getByRole("button", { name: "LLM" }).click();
    await page.locator("#llm_enabled").check();
    await page.locator("#llm_base_url").fill("https://api.example/v1");
    await page.getByRole("button", { name: "Consent" }).click();
    await page.locator("#consent_enabled").check();
    await page.locator("#consent_text").fill("Текст согласия");
    await page.getByRole("button", { name: "Сохранить" }).click();
    await expect.poll(() => saved).not.toBeNull();
    const patch = saved as { llm?: { enabled?: boolean }; consent?: { enabled?: boolean } };
    expect(patch.llm?.enabled).toBe(true);
    expect(patch.consent?.enabled).toBe(true);
  });

  test("кнопка проверки LLM (mock worker)", async ({ page }) => {
    await page.route("http://127.0.0.1:17340/config", async (route) => {
      if (route.request().method() === "GET") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            api: { open_worker_port: 17341 },
            llm: { enabled: true, base_url: "https://api.example/v1", model: "gpt-4o-mini" },
          }),
        });
        return;
      }
      await route.fulfill({ status: 200, body: "{}" });
    });
    await page.route("http://127.0.0.1:17341/llm/test", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ status: "ok", sample: '{"summary":"ok"}' }),
      });
    });
    await page.addInitScript(() => {
      window.__API_BASE__ = "http://127.0.0.1:17340";
    });
    await page.reload();
    await page.getByRole("button", { name: "LLM" }).click();
    await page.getByRole("button", { name: "Проверить соединение" }).click();
    await expect(page.locator("#llm-test-status")).toContainText("Соединение OK");
  });
});
