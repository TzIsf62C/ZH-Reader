import { expect, test, type Page } from '@playwright/test'
import path from 'node:path'

const sample = (name: string) => path.resolve(import.meta.dirname, '../../samples', name)

async function importFiles(page: Page, ...names: string[]) {
  await page.goto('/')
  await page.getByTestId('import-input').setInputFiles(names.map(sample))
}

async function pageCount(page: Page): Promise<{ page: number; total: number }> {
  const text = (await page.getByTestId('page-count').textContent()) ?? ''
  const m = text.match(/(\d+) of (\d+)/)
  return m ? { page: Number(m[1]), total: Number(m[2]) } : { page: -1, total: -1 }
}

async function swipeLeft(page: Page) {
  const box = (await page.getByTestId('page-area').boundingBox())!
  const y = box.y + box.height - 30
  await page.mouse.move(box.x + box.width - 25, y)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width / 2, y, { steps: 6 })
  await page.mouse.move(box.x + 30, y, { steps: 6 })
  await page.mouse.up()
}

/** Switches the Library's read-status filter (it starts on Unread). */
async function showTexts(page: Page, status: 'Unread' | 'Read' | 'All') {
  await page.getByRole('group', { name: 'Show' }).getByRole('button', { name: status, exact: true }).click()
}

async function openText(page: Page, title: RegExp) {
  await page.getByTestId('library-item').filter({ hasText: title }).getByRole('link').click()
  await expect(page.getByTestId('page-count')).toContainText(/of|End/)
}

/** The end buttons under the last line of text (present only when they fit there and that page is open). */
const inlineEnd = (page: Page) => page.locator('[data-testid="end-actions-inline"]:not([inert]):not(.measuring)')

/** Goes to the end: the End page, or the last page of text when the buttons fit under it. */
async function goToEnd(page: Page) {
  const atEnd = async () =>
    (await page.getByTestId('page-count').textContent())?.includes('End') || (await inlineEnd(page).count()) > 0
  for (let i = 0; i < 20 && !(await atEnd()); i++) {
    await page.keyboard.press('ArrowRight')
    await page.waitForTimeout(300)
  }
  await expect(page.getByRole('button', { name: 'Mark Read' })).toBeVisible()
}

async function setDisplay(page: Page, fn: () => Promise<void>) {
  await page.getByRole('button', { name: 'Display settings' }).click()
  await fn()
  await page.getByRole('button', { name: 'Done' }).click()
}

test('import, paginate, re-paginate on text size, highlight themes', async ({ page }) => {
  await importFiles(page, 'sample-long.json', 'sample-simplified.json')
  await expect(page.getByTestId('library-item')).toHaveCount(2)

  // unsupported version is rejected with a clear message
  await page.getByTestId('import-input').setInputFiles({
    name: 'bad.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ schemaVersion: 2 })),
  })
  await expect(page.getByText(/Unsupported schemaVersion \(2\)/)).toBeVisible()

  // re-importing prompts for a decision
  await page.getByTestId('import-input').setInputFiles(sample('sample-simplified.json'))
  await expect(page.getByRole('dialog', { name: 'Already in your library' })).toBeVisible()
  await page.getByRole('button', { name: 'Skip' }).click()
  await expect(page.getByTestId('library-item')).toHaveCount(2)

  await openText(page, /长文本/)
  const first = await pageCount(page)
  expect(first.page).toBe(1)
  expect(first.total).toBeGreaterThan(3)
  // the first sentence of the opened page is selected
  await expect(page.locator('.sent.sel')).toHaveCount(1)

  await swipeLeft(page)
  await expect.poll(async () => (await pageCount(page)).page).toBe(2)

  await setDisplay(page, () => page.getByLabel(/Text size/).fill('36'))
  const bigger = await pageCount(page)
  expect(bigger.total).toBeGreaterThan(first.total)
  await setDisplay(page, () => page.getByLabel(/Text size/).fill('24'))
  expect(await pageCount(page)).toEqual({ page: 2, total: first.total })

  // dark theme: dark gray sentence highlight
  await setDisplay(page, () => page.getByRole('button', { name: 'Dark' }).click())
  const bg = await page.locator('.sent.sel').first().evaluate((el) => getComputedStyle(el).backgroundColor)
  expect(bg).toBe('rgb(58, 58, 60)')
  await setDisplay(page, () => page.getByRole('button', { name: 'Light' }).click())
})

test('hold shows word info in the top panel; tap panel toggles translation; finish flow', async ({ page }) => {
  await importFiles(page, 'sample-simplified.json')
  await openText(page, /去银行/)

  const bank = page.locator('.columns .w', { hasText: /^银行$/ }).first()
  const box = (await bank.boundingBox())!
  const x = box.x + box.width / 2
  const y = box.y + box.height / 2

  await page.mouse.click(x, y)
  await expect(page.locator('.sent.sel')).toHaveCount(1)
  await expect(page.getByTestId('translation')).toHaveCount(0)

  await page.getByTestId('info-panel').click({ position: { x: 20, y: 100 } })
  await expect(page.getByTestId('translation')).toContainText('Today I went to the bank')
  await page.getByTestId('info-panel').click({ position: { x: 20, y: 100 } })
  await expect(page.getByTestId('translation')).toHaveCount(0)

  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.waitForTimeout(700)
  await expect(page.getByTestId('word-info')).toContainText('yínháng')
  await expect(page.getByTestId('hsk-badge')).toHaveText('HSK 3')
  await expect(page.getByTestId('word-status')).toContainText('New')
  const panelBox = (await page.getByTestId('info-panel').boundingBox())!
  expect(panelBox.y + panelBox.height).toBeLessThanOrEqual(box.y)
  await page.mouse.up()
  await expect(page.getByTestId('word-info')).toBeVisible()

  await page.getByRole('button', { name: 'Add to vocab' }).click()
  await expect(page.getByRole('button', { name: 'In vocab ✓' })).toBeVisible()

  await goToEnd(page)
  // Not read yet, and no second way back to the library at the end.
  await expect(page.getByRole('button', { name: 'Mark unread' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Back to library' })).toHaveCount(1)
  await page.getByRole('button', { name: 'Mark Read' }).click()
  await expect(page).toHaveURL(/\/$/)
  await expect(page.getByTestId('library-notice')).toContainText('Counted 39 words in “去银行')
  // The default Unread view no longer lists it; the Read view does, with a read mark.
  await expect(page.getByTestId('library-item')).toHaveCount(0)
  await showTexts(page, 'Read')
  await expect(page.getByTestId('library-item').getByRole('img', { name: 'Read', exact: true })).toBeVisible()

  await openText(page, /去银行/)
  await goToEnd(page)
  await page.getByRole('button', { name: 'Mark Read' }).click()
  await expect(page.getByRole('dialog')).toContainText('You already read this on')
  await expect(page.getByRole('dialog').getByRole('button', { name: 'Don’t count' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Cancel' }).click()

  await page.locator('.reader-footer').getByRole('button', { name: 'Back to library' }).click()
  await expect(page.getByTestId('library-notice')).toHaveCount(0)
  await page.getByRole('link', { name: 'Stats' }).click()
  await expect(page.getByTestId('goal-progress')).toContainText('1 of 3')
  await expect(page.getByTestId('goal-met-count')).toContainText('Goal met 0 times')
  await expect(page.getByRole('button', { name: 'Undo last finish' })).toHaveCount(0)
  await expect(page.getByText('Word exposures')).toHaveCount(0)
  await expect(page.getByText('Show table')).toHaveCount(0)

  // Texts tab: stacked area by level, then per-level totals.
  await expect(page.getByRole('tab', { name: 'Texts' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByTestId('texts-chart')).toBeVisible()
  await expect(page.getByTestId('texts-level-3')).toHaveText('1')
  // Only levels with texts in the period are listed.
  await expect(page.getByTestId('texts-totals').locator('tr')).toHaveCount(2)
  await expect(page.getByTestId('total-texts')).toHaveText('1')
  await page.getByRole('button', { name: '4 Weeks' }).click()
  await expect(page.getByTestId('texts-chart').getByTestId('chart-bar')).toHaveCount(1)
  await expect(page.getByTestId('texts-level-3')).toHaveText('1')

  // Words tab: the same period; New + Learned = every word read.
  await page.getByRole('tab', { name: 'Words' }).click()
  await expect(page.getByTestId('words-totals')).toContainText('Read less than 10 times')
  const newWords = Number(await page.getByTestId('total-new').textContent())
  const learned = Number(await page.getByTestId('total-learned').textContent())
  expect(newWords + learned).toBe(30)
  await page.getByRole('button', { name: '7 Days' }).click()
  await expect(page.getByTestId('words-chart').getByTestId('chart-bar')).toHaveCount(newWords && learned ? 2 : 1)
  await page.getByRole('button', { name: 'All Time' }).click()
  await expect(page.getByTestId('words-chart').getByTestId('chart-reference')).toHaveCount(3)
  await expect(page.getByTestId('words-chart')).toContainText('Upper Intermediate')

  await page.getByRole('link', { name: 'Vocab' }).click()
  await expect(page.getByTestId('vocab-item')).toHaveCount(1)
  await expect(page.getByTestId('vocab-item')).toContainText('银行')

  // Mark unread removes the read and its counts.
  await page.getByRole('link', { name: 'Library' }).click()
  await openText(page, /去银行/)
  await goToEnd(page)
  await page.getByRole('button', { name: 'Mark unread' }).click()
  await expect(page.getByRole('dialog')).toContainText('This removes the read of “去银行')
  await page.getByRole('dialog').getByRole('button', { name: 'Mark unread' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Marked unread.' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Mark unread' })).toHaveCount(0)
  await page.locator('.reader-footer').getByRole('button', { name: 'Back to library' }).click()
  await expect(page.getByTestId('library-item')).toHaveCount(0)
  await showTexts(page, 'Unread')
  await expect(page.getByTestId('library-item').getByRole('img', { name: 'Unread' })).toBeVisible()
  await page.getByRole('link', { name: 'Stats' }).click()
  await expect(page.getByTestId('total-texts')).toHaveText('0')
})

test('library: estimated level, title sort, tags from the card menu and in bulk', async ({ page }) => {
  await importFiles(page, 'sample-long.json', 'sample-simplified.json', 'sample-traditional.json')
  const items = page.getByTestId('library-item')
  await expect(items).toHaveCount(3)
  await expect(items.filter({ hasText: /去银行/ }).first().getByTestId('text-level')).toHaveText('HSK 3')
  await expect(items.getByRole('img', { name: 'Unread' })).toHaveCount(3)

  // Sorted by title, and the sort reverses.
  const titles = async () => (await items.locator('.card-title').allTextContents()).map((t) => t.trim())
  const ascending = await titles()
  await page.getByTestId('sort-toggle').click()
  expect(await titles()).toEqual([...ascending].reverse())
  await page.getByTestId('sort-toggle').click()

  // Tag one text from its menu.
  const long = items.filter({ hasText: /长文本/ })
  await long.getByRole('button', { name: /^More for/ }).click()
  await page.getByRole('menuitem', { name: 'Edit tags…' }).click()
  await page.getByLabel('New tag').fill('Articles')
  await page.getByRole('button', { name: 'Add' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click()
  await expect(long.locator('.tag-label')).toHaveText(['Articles'])

  // Filter by its chip.
  const chips = page.getByRole('group', { name: 'Filter by tag' })
  await chips.getByRole('button', { name: 'Articles' }).click()
  await expect(items).toHaveCount(1)
  await chips.getByRole('button', { name: 'All' }).click()
  await expect(items).toHaveCount(3)

  // Bulk: tag the other two at once.
  await page.getByRole('button', { name: 'Select', exact: true }).click()
  await items.filter({ hasNotText: /长文本/ }).getByRole('checkbox').first().check()
  await items.filter({ hasNotText: /长文本/ }).getByRole('checkbox').last().check()
  await expect(page.getByText('2 selected')).toBeVisible()
  await page.getByRole('button', { name: 'Tags…' }).click()
  await page.getByLabel('New tag').fill('Bank story')
  await page.getByRole('button', { name: 'Add' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click()
  await page.getByRole('button', { name: 'Done', exact: true }).click()
  await chips.getByRole('button', { name: 'Bank story' }).click()
  await expect(items).toHaveCount(2)

  // The view survives a trip into a text and back.
  await openText(page, /去银行/)
  await page.locator('.reader-footer').getByRole('button', { name: 'Back to library' }).click()
  await expect(items).toHaveCount(2)
  await expect(chips.getByRole('button', { name: 'Bank story' })).toHaveAttribute('aria-pressed', 'true')
})

test('pinyin is colored by tone', async ({ page }) => {
  await importFiles(page, 'sample-simplified.json')
  await openText(page, /去银行/)
  const box = (await page.locator('.columns .w', { hasText: /^银行$/ }).first().boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.waitForTimeout(700)
  await page.mouse.up()
  const py = page.getByTestId('word-info').locator('.py')
  await expect(py).toHaveText('yínháng')
  await expect(py.locator('.tone2')).toHaveText(['yín', 'háng'])
})

test('the end buttons go under the last line when they fit', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 })
  await importFiles(page, 'sample-simplified.json')
  await openText(page, /去银行/)
  await goToEnd(page)
  const { page: n, total } = await pageCount(page)
  expect(n).toBe(total)
  await expect(page.getByTestId('end-card')).toHaveCount(0)
  const last = (await page.locator('.columns [data-ti]').last().boundingBox())!
  const buttons = (await inlineEnd(page).boundingBox())!
  const area = (await page.getByTestId('page-area').boundingBox())!
  expect(buttons.y).toBeGreaterThan(last.y + last.height)
  expect(buttons.y + buttons.height).toBeLessThanOrEqual(area.y + area.height)
  // Arriving there counts as fully read.
  await page.waitForTimeout(500)
  await page.locator('.reader-footer').getByRole('button', { name: 'Back to library' }).click()
  await expect(page.getByTestId('library-item').getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100')
  // ...and reopening returns to that page.
  await openText(page, /去银行/)
  await expect(inlineEnd(page)).toHaveCount(1)
})

test('the end buttons get their own page when they do not fit', async ({ page }) => {
  // One page of text with too little room left under it for the buttons.
  await page.setViewportSize({ width: 390, height: 664 })
  await importFiles(page, 'sample-simplified.json')
  await openText(page, /去银行/)
  await goToEnd(page)
  await expect(page.getByTestId('page-count')).toHaveText('End')
  await expect(inlineEnd(page)).toHaveCount(0)
  await expect(page.getByTestId('end-card')).toContainText('Not read yet')
})

test('long URLs wrap inside their page', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('import-input').setInputFiles(path.resolve(import.meta.dirname, 'fixtures/url-wrap.json'))
  await openText(page, /Links/)
  const overflow = await page.evaluate(() => {
    const cols = document.querySelector<HTMLElement>('.columns')!
    const box = cols.getBoundingClientRect()
    const step = document.querySelector<HTMLElement>('.page-area')!.clientWidth
    const bad: string[] = []
    for (const el of cols.querySelectorAll<HTMLElement>('[data-ti]')) {
      for (const r of el.getClientRects()) {
        const pageIndex = Math.floor((r.left - box.left + 1) / step)
        if (r.right - box.left > pageIndex * step + box.width + 1) bad.push(el.textContent ?? '')
      }
    }
    return bad
  })
  expect(overflow).toEqual([])
  expect(await page.locator('.columns .grp.brk').count()).toBeGreaterThan(0)
})

test('word panel labels each definition source and shows its evidence on demand', async ({ page }) => {
  await page.goto('/')
  await page
    .getByTestId('import-input')
    .setInputFiles(path.resolve(import.meta.dirname, 'fixtures/def-sources.json'))
  await openText(page, /Definition sources/)

  const hold = async (word: string) => {
    const box = (await page.locator('.columns .w', { hasText: new RegExp(`^${word}$`) }).first().boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.waitForTimeout(700)
    await page.mouse.up()
    await expect(page.getByTestId('word-info')).toContainText(word)
  }
  const source = page.getByTestId('def-source')
  const def = page.getByTestId('word-def')
  const info = page.getByTestId('word-info')

  await hold('我')
  await expect(source).toHaveText('Dictionary')
  await expect(def).toHaveText('I')
  await expect(info).toContainText('Dictionary: I; me')
  await expect(page.getByTestId('source-toggle')).toHaveCount(0)

  await hold('白詰報社')
  await expect(source).toHaveText('Glossary')
  await expect(def).toHaveText('Lucky Clover Gazette (organization)')
  await expect(info).not.toContainText('definition unavailable')
  await expect(page.getByTestId('source-detail')).toHaveCount(0)
  const translationShown = await page.getByTestId('translation').count()
  await page.getByTestId('source-toggle').click()
  await expect(page.getByTestId('source-detail')).toContainText('Glossary: totk.tsv')
  await expect(page.getByTestId('source-detail').getByRole('link')).toHaveAttribute(
    'href',
    'https://zelda.kiranico.com/zh-Hant/totk/map',
  )
  // opening the detail does not toggle the sentence translation
  await expect(page.getByTestId('translation')).toHaveCount(translationShown)
  await page.getByRole('button', { name: 'Add to vocab' }).click()

  await hold('滤水器')
  await expect(source).toHaveText('Contextual')
  await expect(def).toHaveText('water filter')
  await expect(info).not.toContainText('Dictionary:')
  // the detail starts collapsed for each word
  await expect(page.getByTestId('source-detail')).toHaveCount(0)
  await page.getByTestId('source-toggle').click()
  await expect(page.getByTestId('source-detail')).toContainText(
    'From its parts (transparent compound): 滤 to filter + 水 water + 器 device',
  )

  await hold('叽萌')
  await expect(source).toHaveText('Unknown')
  await expect(def).toHaveText('No definition found')

  await page.locator('.reader-footer').getByRole('button', { name: 'Back to library' }).click()
  await page.getByRole('link', { name: 'Vocab' }).click()
  await expect(page.getByTestId('vocab-item')).toContainText('Lucky Clover Gazette (organization)')
  await expect(page.getByTestId('vocab-source')).toHaveText('Glossary')
  await page.getByTestId('vocab-item').getByTestId('source-toggle').click()
  await expect(page.getByTestId('vocab-item').getByTestId('source-detail')).toContainText('totk.tsv')
})

test('reading position is saved and restored per text', async ({ page }) => {
  await importFiles(page, 'sample-long.json')
  await openText(page, /长文本/)
  await swipeLeft(page)
  await swipeLeft(page)
  await expect.poll(async () => (await pageCount(page)).page).toBe(3)
  await page.waitForTimeout(500) // position save is debounced
  await page.locator('.reader-footer').getByRole('button', { name: 'Back to library' }).click()
  await expect(page.getByTestId('library-item').getByRole('progressbar')).toHaveAttribute('aria-valuenow', /^[1-9]/)
  await openText(page, /长文本/)
  expect((await pageCount(page)).page).toBe(3)
})

test('works offline after first load', async ({ page, context, browserName }) => {
  test.skip(browserName !== 'chromium', 'service worker offline check runs in Chromium')
  await page.goto('/')
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready
  })
  await page.reload()
  await page.waitForFunction(() => !!navigator.serviceWorker.controller)
  await context.setOffline(true)
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Library' })).toBeVisible()
  await context.setOffline(false)
})

test('take quiz: finishes the text, one question at a time, score in the library', async ({ page }) => {
  await importFiles(page, 'sample-traditional.json')
  await openText(page, /在銀行/)
  await goToEnd(page)
  await page.getByRole('button', { name: 'Take Quiz' }).click()

  await expect(page).toHaveURL(/\/quiz\//)
  await expect(page.locator('.nav')).toHaveCount(0)
  await expect(page.getByTestId('quiz')).toContainText('Question 1 of 3')
  await expect(page.getByTestId('quiz-question')).toHaveText('這篇短文主要講了什麼？')
  await expect(page.getByRole('button', { name: 'Next question' })).toHaveCount(0)
  await expect(page.getByTestId('quiz-feedback')).toHaveText('')

  // Question 1: B is correct.
  await page.getByRole('button', { name: /^B\./ }).click()
  await expect(page.getByTestId('quiz-feedback')).toHaveText('✓ Correct')
  // The answer is locked once chosen.
  await expect(page.getByRole('button', { name: /^A\./ })).toHaveAttribute('aria-disabled', 'true')
  await page.getByRole('button', { name: 'Next question' }).click()

  // Question 2: D is correct; choose A.
  await expect(page.getByTestId('quiz')).toContainText('Question 2 of 3')
  await page.getByRole('button', { name: /^A\./ }).click()
  await expect(page.getByTestId('quiz-feedback')).toHaveText('✗ Incorrect. The answer is D.')
  await expect(page.locator('.quiz-option.correct')).toContainText('作者沒有帶需要的東西')
  await expect(page.locator('.quiz-option.wrong')).toContainText('銀行的人太多了')
  await page.getByRole('button', { name: 'Next question' }).click()

  // Question 3 (last): A is correct. No Next; the score and Return to library instead.
  await page.getByRole('button', { name: /^A\./ }).click()
  await expect(page.getByRole('button', { name: 'Next question' })).toHaveCount(0)
  await expect(page.getByTestId('quiz-score')).toHaveText('You got 2 of 3 right.')
  await page.getByRole('button', { name: 'Return to library' }).click()

  // Taking the quiz finished the text, so it moves to the Read view.
  await showTexts(page, 'Read')
  const item = page.getByTestId('library-item')
  await expect(item.getByTestId('quiz-score')).toHaveText('Quiz 2/3')
  await expect(item.getByRole('img', { name: 'Read', exact: true })).toBeVisible()

  // A retake on a finished text asks whether to count it again; Don't count still starts the quiz.
  await openText(page, /在銀行/)
  await goToEnd(page)
  await page.getByRole('button', { name: 'Take Quiz' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Don’t count' }).click()
  await expect(page.getByTestId('quiz')).toContainText('Question 1 of 3')
  for (const letter of ['B', 'D', 'A']) {
    await page.getByRole('button', { name: new RegExp(`^${letter}\\.`) }).click()
    if (letter !== 'A') await page.getByRole('button', { name: 'Next question' }).click()
  }
  await expect(page.getByTestId('quiz-score')).toHaveText('You got 3 of 3 right.')
  await page.getByRole('button', { name: 'Return to library' }).click()
  await expect(item.getByTestId('quiz-score')).toHaveText('Quiz 3/3')
  await expect(item.getByRole('img', { name: 'Read', exact: true })).toBeVisible()
})

test('a quiz left partway is not saved; texts without a quiz have no Take Quiz', async ({ page }) => {
  await importFiles(page, 'sample-simplified.json', 'sample-long.json')
  await openText(page, /去银行/)
  await goToEnd(page)
  await page.getByRole('button', { name: 'Take Quiz' }).click()
  await page.getByRole('button', { name: /^B\./ }).click()
  await page.getByRole('button', { name: 'Quit quiz' }).click()
  await showTexts(page, 'All')
  const simplified = page.getByTestId('library-item').filter({ hasText: /去银行/ })
  await expect(simplified.getByRole('img', { name: 'Read', exact: true })).toBeVisible()
  await expect(simplified.getByTestId('quiz-score')).toHaveCount(0)

  await page.goto('/#/quiz/not-a-text')
  await expect(page.getByRole('heading', { name: 'No quiz' })).toBeVisible()

  await page.goto('/')
  await openText(page, /长文本/)
  // The end buttons are pages away (inert), so look for them without the accessibility tree.
  await expect(page.locator('button', { hasText: 'Mark Read' }).first()).toBeAttached()
  await expect(page.locator('button', { hasText: 'Take Quiz' })).toHaveCount(0)
})

test('export texts saves only texts, and the Library imports the file', async ({ page, browser, browserName }) => {
  test.skip(browserName === 'webkit', 'iOS saves through the share sheet, not a download')
  await importFiles(page, 'sample-simplified.json', 'sample-traditional.json')
  await expect(page.getByTestId('library-item')).toHaveCount(2)
  await page.getByRole('link', { name: 'Settings' }).click()
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Export texts' }).click()
  const file = await download
  expect(file.suggestedFilename()).toMatch(/^zh-reader-texts-.*\.json$/)
  const path = await file.path()
  const bundle = JSON.parse(await (await import('node:fs/promises')).readFile(path, 'utf8'))
  expect(bundle.format).toBe('zh-reader-texts')
  expect(bundle.texts).toHaveLength(2)
  expect(bundle).not.toHaveProperty('tables')

  // A fresh install (its own storage) adds the texts from the file.
  const fresh = await (await browser.newContext()).newPage()
  await fresh.goto('/')
  await expect(fresh.getByTestId('library-item')).toHaveCount(0)
  await fresh.getByTestId('import-input').setInputFiles(path)
  await expect(fresh.getByTestId('library-item')).toHaveCount(2)
})
