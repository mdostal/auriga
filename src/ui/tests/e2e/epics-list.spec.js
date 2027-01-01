import { test, expect } from '@playwright/test'

// Real end-to-end check, no mocks: playwright.config.js's webServer boots
// the actual src/server/index.mjs (serving src/ui's real built dist/), and
// this test navigates a real browser to it and asserts real epic data from
// THIS repo's .pHive/epics/ — not fixture/mock data (per this story's
// acceptance criteria).

test('dashboard renders this repo\'s real epics with accurate story counts', async ({ page }) => {
  await page.goto('/')

  const table = page.getByRole('table')
  await expect(table).toBeVisible()

  // p1-dispatch-throughput: 11 stories, all shipped (v0.1.0 reconciliation) ->
  // epic status "done" (deriveEpicStatus treats shipped as terminal).
  const p1Row = page.getByRole('row', { name: /p1-dispatch-throughput/ })
  await expect(p1Row).toContainText('P1: Convert Dispatch Throughput to DONE Throughput')
  await expect(p1Row).toContainText('done')
  await expect(p1Row).toContainText('11')

  // p2-adapter-interface: 5 stories, all shipped -> epic status "done".
  const p2Row = page.getByRole('row', { name: /p2-adapter-interface/ })
  await expect(p2Row).toContainText('P2: Adapter-Interface Extraction')
  await expect(p2Row).toContainText('done')
  await expect(p2Row).toContainText('5')

  // p3-auriga-ui: the epic this very story belongs to.
  const p3Row = page.getByRole('row', { name: /p3-auriga-ui/ })
  await expect(p3Row).toContainText('P3: Auriga UI')
  await expect(p3Row).toContainText('4')

  // Real literal IDs actually present in the rendered page text.
  await expect(page.locator('body')).toContainText('p2-adapter-interface')
  await expect(page.locator('body')).toContainText('p1-dispatch-throughput')
  await expect(page.locator('body')).toContainText('p3-auriga-ui')
})

test('every view has its own URL: a hard refresh on a story stays on that story', async ({ page }) => {
  await page.goto('/epics/p2-adapter-interface/stories/p2-router-cutover')
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Acceptance Criteria' })).toBeVisible()
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Acceptance Criteria' })).toBeVisible()
})

test('an unknown story or address ends on a page with a way back, not a blank screen', async ({ page }) => {
  await page.goto('/epics/p2-adapter-interface/stories/not-a-story')
  await expect(page.getByText("That story isn't in this epic")).toBeVisible()
  await page.getByRole('link', { name: 'Back to p2-adapter-interface' }).click()
  await expect(page.getByRole('row', { name: /p2-router-cutover/ })).toBeVisible()

  await page.goto('/nowhere')
  await expect(page.getByRole('heading', { name: "That page isn't on the board" })).toBeVisible()
})

// Playwright defaults to a light OS setting, so pin it to see the toggle's first state.
test.describe('theme', () => {
  test.use({ colorScheme: 'dark' })

  test('the theme toggle switches between the night and day charts and remembers the choice', async ({ page }) => {
    await page.goto('/')
    await expect(page.getByRole('button', { name: 'Day chart' })).toHaveAttribute('aria-pressed', 'false')
    await page.getByRole('button', { name: 'Day chart' }).click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
    await page.reload()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
    await expect(page.getByRole('button', { name: 'Day chart' })).toHaveAttribute('aria-pressed', 'true')
  })
})
