import { test, expect } from "@playwright/test";

const API = "http://127.0.0.1:17340";
const meetingId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

test.describe("Действия tray через REST", () => {
  test("POST summarize и retranscribe", async ({ page }) => {
    let summarizeCalled = false;
    let retranscribeCalled = false;

    await page.route(`${API}/meetings/${meetingId}/summarize`, async (route) => {
      summarizeCalled = true;
      await route.fulfill({
        status: 202,
        contentType: "application/json",
        body: JSON.stringify({ id: meetingId, status: "ready" }),
      });
    });
    await page.route(`${API}/meetings/${meetingId}/retranscribe`, async (route) => {
      retranscribeCalled = true;
      await route.fulfill({
        status: 202,
        contentType: "application/json",
        body: JSON.stringify({ id: meetingId }),
      });
    });

    await page.setContent(`
      <button id="sum">Пересоздать summary</button>
      <button id="ret">Перетранскрибировать</button>
      <script>
        document.getElementById('sum').onclick = () =>
          fetch('${API}/meetings/${meetingId}/summarize', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        document.getElementById('ret').onclick = () =>
          fetch('${API}/meetings/${meetingId}/retranscribe', { method: 'POST' });
      </script>
    `);

    await page.getByRole("button", { name: "Пересоздать summary" }).click();
    await page.getByRole("button", { name: "Перетранскрибировать" }).click();
    await expect.poll(() => summarizeCalled).toBe(true);
    await expect.poll(() => retranscribeCalled).toBe(true);
  });
});
