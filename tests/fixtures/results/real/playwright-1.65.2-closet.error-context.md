# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: outfits.e2e.ts >> outfits: "I wore this" logs the outfit and the item editor then shows when each piece was last worn
- Location: e2e/outfits.e2e.ts:171:1

# Error details

```
Error: expect(locator).toBeVisible() failed

Locator: locator('.sheet').getByText('Last worn today')
Expected: visible
Timeout: 7500ms
Error: element(s) not found

Call log:
  - Expect "toBeVisible" locator('.sheet').getByText('Last worn today') with timeout 7500ms
  - waiting for locator('.sheet').getByText('Last worn today')

```

```yaml
- main:
  - heading "Closet" [level=1]
  - navigation:
    - button "Closet"
    - button "Outfits"
    - button "Backup"
  - checkbox "Remove background" [checked]
  - text: Remove background
  - checkbox "Auto-detect type" [checked]
  - text: Auto-detect type
  - button "+ Add item"
  - searchbox "Search by name"
  - button "all"
  - button "untagged"
  - button "top"
  - button "bottom"
  - button "dress"
  - button "outerwear"
  - button "shoes"
  - button "accessory"
  - button "white"
  - button "blue"
  - list:
    - listitem:
      - img "Blue Jeans"
      - text: Blue Jeans
    - listitem:
      - img "White Tee"
      - text: White Tee
  - img "White Tee"
  - paragraph: Not worn yet
  - button "Crop photo"
  - button "Remove background"
  - button "Auto-name"
  - text: Name
  - textbox "Name": White Tee
  - text: Category
  - button "top"
  - button "bottom"
  - button "dress"
  - button "outerwear"
  - button "shoes"
  - button "accessory"
  - text: Colors (first = main)
  - button "black"
  - button "white"
  - button "gray"
  - button "beige"
  - button "brown"
  - button "red"
  - button "orange"
  - button "yellow"
  - button "green"
  - button "blue"
  - button "navy"
  - button "purple"
  - button "pink"
  - text: Seasons
  - button "spring"
  - button "summer"
  - button "fall"
  - button "winter"
  - text: Formality
  - button "casual"
  - button "smart"
  - button "formal"
  - button "Delete"
  - button "Save"
```

# Test source

```ts
  94  | test('outfits: clashing colours are never paired (red top is never worn with green pants)', async ({ page }) => {
  95  |   const clash: SeedCloset = {
  96  |     items: [
  97  |       item('Red Top', 'top', { colors: ['red'] }),
  98  |       item('Green Pants', 'bottom', { colors: ['green'] }),
  99  |       item('Black Pants', 'bottom', { colors: ['black'] }),
  100 |     ],
  101 |   };
  102 |   await openOutfits(page, clash);
  103 | 
  104 |   const outfits = await collectOutfits(page, SHUFFLES);
  105 |   expect(outfits.length, 'no outfits were generated').toBeGreaterThan(0);
  106 |   for (const o of outfits) {
  107 |     expect(o, `clashing red + green in [${o.join(', ')}]`).not.toContain('Green Pants');
  108 |     expect(o).toEqual(expect.arrayContaining(['Red Top', 'Black Pants']));
  109 |   }
  110 | });
  111 | 
  112 | test('outfits: build-around keeps the chosen item in every outfit and only offers tagged items', async ({ page }) => {
  113 |   await openOutfits(page);
  114 | 
  115 |   await page.getByRole('button', { name: /Build around an item/ }).click();
  116 |   const picker = editor(page); // the picker reuses the same bottom-sheet container
  117 |   // 13 of the 14 seeded items have a category; the untagged one is not offered.
  118 |   await expect(picker.getByRole('listitem')).toHaveCount(STANDARD.items.length - 1);
  119 |   await expect(picker.getByText('New item')).toHaveCount(0);
  120 |   await picker.getByRole('listitem').filter({ has: page.getByText('Blue Jeans', { exact: true }) }).click();
  121 | 
  122 |   await expect(chip(page, 'Around: Blue Jeans ×')).toBeVisible();
  123 |   const outfits = await collectOutfits(page, SHUFFLES);
  124 |   expect(outfits.length, 'no outfits were generated around Blue Jeans').toBeGreaterThan(0);
  125 |   for (const o of outfits) {
  126 |     expect(o, `anchor missing from [${o.join(', ')}]`).toContain('Blue Jeans');
  127 |     expect(count(o, 'bottom'), `a second bottom next to the anchor in [${o.join(', ')}]`).toBe(1);
  128 |   }
  129 | 
  130 |   // Clicking the chip releases the anchor.
  131 |   await chip(page, 'Around: Blue Jeans ×').click();
  132 |   await expect(page.getByRole('button', { name: /Build around an item/ })).toBeVisible();
  133 | });
  134 | 
  135 | // --- A two-item closet has exactly one possible outfit, which makes save / wear flows deterministic ---
  136 | 
  137 | const PAIR: SeedCloset = {
  138 |   items: [
  139 |     item('White Tee', 'top', { colors: ['white'], formality: 'casual' }),
  140 |     item('Blue Jeans', 'bottom', { colors: ['blue'], formality: 'casual' }),
  141 |   ],
  142 | };
  143 | 
  144 | test('outfits: a saved outfit can be found under Saved, survives a reload and can be unsaved', async ({ page }) => {
  145 |   await openOutfits(page, PAIR);
  146 |   await expect(page.getByRole('article')).toHaveCount(1);
  147 |   await expect(chip(page, 'Saved (0)')).toBeVisible();
  148 | 
  149 |   await chip(page, '♡ Save').click();
  150 |   await expect(chip(page, '♥ Saved')).toBeVisible();
  151 |   await expect(chip(page, 'Saved (1)')).toBeVisible();
  152 | 
  153 |   await chip(page, 'Saved (1)').click();
  154 |   const saved = page.getByRole('article');
  155 |   await expect(saved).toHaveCount(1);
  156 |   await expect(saved.getByRole('listitem')).toHaveText(['White Tee', 'Blue Jeans']);
  157 | 
  158 |   // Persisted in IndexedDB, not just in React state.
  159 |   await page.reload();
  160 |   await tab(page, 'Outfits').click();
  161 |   await expect(chip(page, 'Saved (1)')).toBeVisible();
  162 |   await chip(page, 'Saved (1)').click();
  163 |   await expect(page.getByRole('article').getByRole('listitem')).toHaveText(['White Tee', 'Blue Jeans']);
  164 | 
  165 |   // Unsave from the Saved view.
  166 |   await chip(page, '♥ Saved').click();
  167 |   await expect(page.getByText('No saved outfits yet.')).toBeVisible();
  168 |   await expect(chip(page, 'Saved (0)')).toBeVisible();
  169 | });
  170 | 
  171 | test('outfits: "I wore this" logs the outfit and the item editor then shows when each piece was last worn', async ({ page }) => {
  172 |   const worn: SeedCloset = { ...PAIR, worn: [{ itemIds: ['item-blue-jeans'], daysAgo: 5 }] };
  173 |   await openOutfits(page, worn);
  174 | 
  175 |   // Before: seeded history shows on the jeans only.
  176 |   await tab(page, 'Closet').click();
  177 |   await gridItem(page, 'Blue Jeans').click();
  178 |   await expect(editor(page).getByText('Last worn 5 days ago')).toBeVisible();
  179 |   await editor(page).getByRole('button', { name: 'Save', exact: true }).click();
  180 |   await gridItem(page, 'White Tee').click();
  181 |   await expect(editor(page).getByText('Not worn yet')).toBeVisible();
  182 |   await editor(page).getByRole('button', { name: 'Save', exact: true }).click();
  183 |   await expect(editor(page)).toBeHidden();
  184 | 
  185 |   // Wear the one possible outfit.
  186 |   await tab(page, 'Outfits').click();
  187 |   await page.getByRole('button', { name: 'I wore this', exact: true }).click();
  188 |   await expect(page.getByRole('button', { name: 'Logged ✓', exact: true })).toBeDisabled();
  189 | 
  190 |   // After: both pieces were worn today (the newer entry wins for the jeans).
  191 |   await tab(page, 'Closet').click();
  192 |   for (const name of ['White Tee', 'Blue Jeans']) {
  193 |     await gridItem(page, name).click();
> 194 |     await expect(editor(page).getByText('Last worn today')).toBeVisible();
      |                                                             ^ Error: expect(locator).toBeVisible() failed
  195 |     await editor(page).getByRole('button', { name: 'Save', exact: true }).click();
  196 |     await expect(editor(page)).toBeHidden();
  197 |   }
  198 | });
  199 | 
```