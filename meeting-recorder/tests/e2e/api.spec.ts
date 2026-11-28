import { test, expect } from "@playwright/test";

/**
 * Опциональный E2E против живого сервера.
 * P4-404 покрыт unit-тестами: crates/mr-api/tests/api_test.rs (put_config, mask api_key).
 * Для playwright: MR_API_E2E=1 и запущенный meeting-recorder на :17340.
 */
test.describe("Local API", () => {
  test.skip(!process.env.MR_API_E2E, "set MR_API_E2E=1 with server running");

  test("GET /health", async ({ request }) => {
    const r = await request.get("/health");
    expect(r.ok()).toBeTruthy();
    const body = await r.json();
    expect(body.status).toBe("ok");
  });

  test("GET /config masks api_key", async ({ request }) => {
    const r = await request.get("/config");
    expect(r.ok()).toBeTruthy();
    const body = await r.json();
    expect(body.llm?.api_key).not.toBeTruthy();
  });
});
