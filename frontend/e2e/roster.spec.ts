import type { Page } from '@playwright/test';
import { test, expect } from './support/fixtures';

/** Opens a solution card's class lists: its own page, with the preference map. */
async function openSolution(page: Page, cohortId: string, card = 0) {
  await page.goto(`/cohorts/${cohortId}?tab=solutions`);
  const cards = page.locator('.solution-cards').first().locator('.solution-card');
  await cards.nth(card).getByRole('link', { name: 'View class lists' }).click();
  await expect(page).toHaveURL(/\/solutions\//);
  return page.locator('.solution-map-card');
}

for (const [label, key, classes, students] of [['3 classes', 'full', 3, 24], ['2 classes', 'noGender', 2, 10]] as const) {
  test(`solution page (${label}): class lists, summary, preference map`, async ({ page, api, seed }) => {
    const cohortId = seed[key];
    await page.goto(`/cohorts/${cohortId}?tab=solutions`);
    const cards = page.locator('.solution-cards').first().locator('.solution-card');

    // Every card opens its own solution page; the back link returns to the cards.
    for (let i = 0; i < 3; i++) {
      const name = await cards.nth(i).locator('.solution-name').innerText();
      await cards.nth(i).getByRole('link', { name: 'View class lists' }).click();
      await expect(page).toHaveURL(/\/solutions\//);
      await expect(page.locator('h1')).toHaveText(name);
      await expect(page.locator('.roster-class-card')).toHaveCount(classes);
      await expect(page.locator('.roster-student-row')).toHaveCount(students);
      await expect(page.locator('.solution-summary')).toBeVisible();
      await page.getByRole('link', { name: 'Back to class lists' }).click();
      await expect(page).toHaveURL(/tab=solutions/);
    }

    const map = await openSolution(page, cohortId);
    await expect(map.locator('.pref-map')).toBeVisible();
    await expect(map.locator('.pref-map .pref-node')).toHaveCount(students);
    await expect(map.locator('.pref-initials')).toHaveCount(students);
    const binary = (await api.get(`/cohorts/${cohortId}/constraints`)).binary;
    const pairsOf = (type: string) => new Set(binary.filter((b: any) => b.type === type)
      .map((b: any) => [b.student_a_id, b.student_b_id].sort().join('|'))).size;
    const together = pairsOf('together'), separate = pairsOf('separate');
    await expect(map.locator('.pref-map line.together')).toHaveCount(together);
    await expect(map.locator('.pref-map line.separate')).toHaveCount(separate);
    // Legend toggles hide/show each kind of line.
    await map.locator('.pref-toggle.separate').click();
    await expect(map.locator('.pref-toggle.separate')).toHaveAttribute('aria-pressed', 'false');
    await expect(map.locator('.pref-map line.separate')).toHaveCount(0);
    await map.locator('.pref-toggle.separate').click();
    await expect(map.locator('.pref-map line.separate')).toHaveCount(separate);
    // Hovering a student highlights their lines and names them below the map.
    await map.locator('.pref-map .pref-node').first().hover();
    await expect(map.locator('.pref-focus strong')).toBeVisible();
    if (together + separate > 0) await expect(map.locator('.pref-map line.dimmed, .pref-map line.active').first()).toBeAttached();
    const pts = await map.locator('.pref-map .pref-node').evaluateAll((els) =>
      els.map((e) => [+e.getAttribute('cx')!, +e.getAttribute('cy')!, +e.getAttribute('r')!]));
    let minGap = Infinity;
    for (let i = 0; i < pts.length; i++) for (let j = i + 1; j < pts.length; j++)
      minGap = Math.min(minGap, Math.hypot(pts[i][0] - pts[j][0], pts[i][1] - pts[j][1]) - pts[i][2] * 2);
    expect(minGap).toBeGreaterThan(0); // nodes don't overlap
    await expect(map.locator('.pref-legend span:has(i)')).toHaveCount(classes);
    // Line thickness follows the rule's weight (hard rules thickest).
    if (together + separate > 0) {
      const widths = await map.locator('.pref-map line.pref-line').evaluateAll((els) =>
        els.map((e) => parseFloat((e as SVGElement).style.getPropertyValue('--w'))));
      for (const w of widths) { expect(w).toBeGreaterThanOrEqual(0.8); expect(w).toBeLessThanOrEqual(7.5); }
    }
    // Full-screen toggle.
    await map.getByRole('button', { name: 'Full screen' }).click();
    await expect(map.locator('.pref-map-wrap')).toHaveClass(/is-fullscreen/);
    await map.getByRole('button', { name: 'Exit full screen' }).click();
    await expect(map.locator('.pref-map-wrap')).not.toHaveClass(/is-fullscreen/);

    await page.setViewportSize({ width: 390, height: 800 });
    await expect(map.locator('.pref-map')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}

test('solution page: share button for the owner', async ({ page, seed }) => {
  await openSolution(page, seed.full);
  await expect(page.getByText('/ 100 score')).toBeVisible();
  await expect(page.locator('.roster-class-card')).toHaveCount(3);
  await expect(page.locator('.roster-class-card').first()).toContainText('Class A');
  await expect(page.getByRole('button', { name: /share/i }).first()).toBeVisible();
});
