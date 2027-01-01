import { test, expect } from '@playwright/test'

// The theme toggle spreads the new theme from the button (the motion kit's themeWipe). A View Transition
// starts for each change; under reduced motion the theme changes at once and none starts.

const countWipes = () => {
  window.__wipes = 0
  const start = Document.prototype.startViewTransition
  if (start) {
    Document.prototype.startViewTransition = function (...args) {
      window.__wipes += 1
      return start.apply(this, args)
    }
  }
}

const theme = (page) => page.evaluate(() => document.documentElement.dataset.theme ?? null)

test('the theme toggle wipes from the button and keeps the choice', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference', colorScheme: 'dark' })
  await page.addInitScript(countWipes)
  await page.goto('/')
  const toggle = page.getByRole('button', { name: 'Day chart' })
  await expect(toggle).toHaveAttribute('aria-pressed', 'false')

  await toggle.click()
  await expect.poll(() => theme(page)).toBe('light')
  await expect(toggle).toHaveAttribute('aria-pressed', 'true')
  expect(await page.evaluate(() => window.__wipes)).toBe(1)

  // From the keyboard: Enter runs the wipe from the button's centre.
  await toggle.focus()
  await page.keyboard.press('Enter')
  await expect.poll(() => theme(page)).toBe('dark')
  await expect(toggle).toHaveAttribute('aria-pressed', 'false')
  expect(await page.evaluate(() => window.__wipes)).toBe(2)

  await page.reload()
  expect(await theme(page)).toBe('dark')
})

test('under reduced motion the theme changes at once, with no wipe', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'dark' })
  await page.addInitScript(countWipes)
  await page.goto('/')
  await page.getByRole('button', { name: 'Day chart' }).click()
  expect(await theme(page)).toBe('light')
  expect(await page.evaluate(() => window.__wipes)).toBe(0)
})
