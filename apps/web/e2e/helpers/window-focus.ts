import { expect, type Page } from "@playwright/test";

/** Let Chromium deliver a real window blur instead of keeping background tabs focused. */
export async function switchAwayAndBack(page: Page) {
  const session = await page.context().newCDPSession(page);
  await session.send("Emulation.setFocusEmulationEnabled", { enabled: false });
  try {
    await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true);
    const other = await page.context().newPage();
    try {
      await other.bringToFront();
      await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(false);
      await page.bringToFront();
      await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true);
    } finally {
      await other.close();
    }
  } finally {
    await session.detach();
  }
}
