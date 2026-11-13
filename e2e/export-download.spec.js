import { test, expect } from '@playwright/test';
import { clearIndexedDB, createProject, getProjectPageIds, loadPageById, addSolidColorImage, setLayerColorDirect } from './helpers.js';

test.beforeEach(async ({ page }) => {
  await clearIndexedDB(page);
});

async function addBlackImageToPage(page, pageId, colorHex) {
  await loadPageById(page, pageId);
  await addSolidColorImage(page, '#000000', { width: 3300, height: 5100 });
  await setLayerColorDirect(page, colorHex);
}

// Heavy fixture (four 3300×5100 source images + eight letter-size PNG
// sheets): the default 30s test timeout leaves no room under suite load.
test('export all pages as booklet downloads sheets', async ({ page }) => {
  test.setTimeout(60000);
  await createProject(page, 'Booklet Download', { pageSize: 'half-letter', pageCount: 4 });
  const pageIds = await getProjectPageIds(page);
  const colors = ['#f65058', '#0078bf', '#ffe800', '#5ec8e5'];
  for (let i = 0; i < pageIds.length; i++) {
    await addBlackImageToPage(page, pageIds[i], colors[i]);
  }

  // Open export dialog.
  await page.click('.menu-item[data-menu="file"]');
  await page.click('[data-action="export"]');
  await expect(page.locator('#export-dialog')).toBeVisible();

  // Select booklet options (binding is always saddle-stitch; no UI choice).
  // Choose the paper first: booklet layouts are disabled until the selected
  // paper can fit the pages unscaled (the dialog opens on "Current image
  // size", which is too small for a folio spread).
  await page.selectOption('#export-target-size', 'letter');
  await page.locator('input[name="export-booklet-layout"][value="folio"]').click();

  // Wait for downloads.
  const [download1] = await Promise.all([
    page.waitForEvent('download'),
    page.click('#btn-export-go'),
  ]);

  // The export progress shows a determinate bar while sheets stream out.
  await expect(page.locator('#export-progress .export-progress-bar')).toBeVisible();

  // Saddle-stitch folio with 4 pages and 4 colors yields 2 sheets per color.
  const downloads = [download1];
  for (let i = 0; i < 7; i++) {
    downloads.push(await page.waitForEvent('download', { timeout: 10000 }));
  }

  expect(downloads.length).toBe(8);
  for (const d of downloads) {
    expect(d.suggestedFilename()).toMatch(/\.png$/);
  }

  // Completion summary with metrics (elapsed time, downloaded size).
  await expect(page.locator('#export-progress .export-progress-label')).toContainText('Done!', { timeout: 10000 });
  await expect(page.locator('#export-progress .export-progress-metrics')).toContainText('⏱');
});
