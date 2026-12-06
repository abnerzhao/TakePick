const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const { execFileSync } = require('node:child_process')
const { _electron } = require('playwright-core')

test('桌面批量导入、播放、拖拽选段、自动保存、另存与覆盖', { timeout:90000 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'takepick-ui-'))
  let desktop
  try {
    const root = path.join(dir, '旅行')
    const file = path.join(root, '杭州', '白天', 'A.mp4'), second = path.join(root, '苏州', 'B.mp4')
    const output = path.join(path.dirname(file), 'A_日落.mp4')
    for (const clip of [file, second]) await fs.mkdir(path.dirname(clip), { recursive:true })
    execFileSync(require('@ffmpeg-installer/ffmpeg').path, ['-loglevel','error','-f','lavfi','-i','testsrc2=size=256x144:rate=25',
      '-f','lavfi','-i','sine','-t','4','-c:v','libx264','-c:a','aac','-metadata','com.apple.quicktime.model=TakePick Test Camera','-movflags','use_metadata_tags',file])
    await fs.copyFile(file, second)
    const packaged = process.env.TAKEPICK_TEST_EXECUTABLE
    const options = { executablePath:packaged || require('electron'), args:[...(packaged ? [] : [path.resolve(__dirname,'..')]),
      '--user-data-dir=' + path.join(dir,'profile')] }
    desktop = await _electron.launch(options)
    let page = await desktop.firstWindow()
    await desktop.evaluate(({ dialog }, { file, second, output, root }) => {
      dialog.showOpenDialog = async (_window, options) => ({ canceled:false, filePaths:options.properties.includes('openDirectory') ? [root] : [file, second] })
      dialog.showSaveDialog = async () => ({ canceled:false, filePath:output })
      dialog.showMessageBox = async () => ({ response:1 })
    }, { file, second, output, root })
    if (process.env.TAKEPICK_SCREENSHOT_DIR) await page.screenshot({ path:path.join(process.env.TAKEPICK_SCREENSHOT_DIR,'library.png') })
    await page.locator('#firstImport').click()
    await page.waitForFunction(() => document.querySelectorAll('.item').length === 2 && document.querySelector('video').duration > 3)
    if (process.platform === 'darwin') {
      const titleTop = () => page.locator('.side-title h2').evaluate(el => el.getBoundingClientRect().top)
      const normalTop = await titleTop()
      await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setFullScreen(true))
      await page.waitForSelector('html.window-fullscreen')
      await page.reload()
      await page.waitForSelector('html.window-fullscreen #name:visible')
      const fullTop = await titleTop()
      assert.ok(normalTop - fullTop >= 25)
      assert.ok(Math.abs(fullTop - await page.locator('#name').evaluate(el => el.getBoundingClientRect().top)) <= 1)
      if (process.env.TAKEPICK_SCREENSHOT_DIR) await page.screenshot({ path:path.join(process.env.TAKEPICK_SCREENSHOT_DIR,'fullscreen.png') })
      await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setFullScreen(false))
      await page.waitForSelector('html:not(.window-fullscreen)')
      assert.equal(await titleTop(), normalTop)
    }
    const divider = await page.locator('#divider').boundingBox()
    await page.mouse.move(divider.x + 4, 200)
    await page.mouse.down()
    await page.mouse.move(divider.x + 64, 200)
    await page.mouse.up()
    assert.ok(Math.abs(await page.locator('#library').evaluate(el => el.offsetWidth) - divider.x - 64) < 2)
    await page.locator('#divider').dblclick()
    await page.locator('#metadata').getByText('256 × 144').waitFor()
    assert.match(await page.locator('#metadata').textContent(), /TakePick Test Camera/)
    await page.locator('#importFolder').click()
    const trip = page.locator('summary').filter({ hasText:'旅行' })
    await trip.waitFor()
    assert.equal(await page.locator('.item').count(), 2)
    await trip.click()
    assert.equal(await page.locator('.item:visible').count(), 0)
    await page.locator('#search').fill('杭州')
    assert.equal(await page.locator('.item:visible').count(), 1)
    await page.locator('#search').fill('')
    assert.equal(await page.locator('.item:visible').count(), 0)
    await trip.click()
    await page.locator('#play').click()
    await page.waitForFunction(() => document.querySelector('video').currentTime > 0.05)
    await page.locator('#play').click()
    const track = await page.locator('#trimTrack').boundingBox()
    const y = track.y + track.height / 2
    const x = fraction => track.x + track.width * fraction
    async function drag(from, to) {
      await page.mouse.move(from, y)
      await page.mouse.down()
      await page.mouse.move(to, y, { steps:6 })
      await page.mouse.up()
    }
    async function expectRange(start, end) {
      const band = await page.locator('#trimBand').boundingBox()
      const duration = await page.locator('video').evaluate(v => v.duration)
      const timeAt = px => (px - track.x) / track.width * duration
      assert.ok(Math.abs(timeAt(band.x) - start) < 0.03)
      assert.ok(Math.abs(timeAt(band.x + band.width) - end) < 0.03)
    }
    // Reverse marquee on a full selection, resize both ends, then translate it.
    await drag(x(0.65), x(0.15))
    await expectRange(0.6, 2.6)
    for (const selector of ['.trim-edge.left', '.trim-edge.right']) {
      const handle = await page.locator(selector).boundingBox()
      const center = handle.x + handle.width / 2
      await drag(center, center + 0.05 * track.width)
    }
    await expectRange(0.8, 2.8)
    await drag(x(0.45), x(0.55))
    await expectRange(1.2, 3.2)
    await page.locator('.item').filter({ hasText:'B.mp4' }).click()
    await page.locator('.item').filter({ hasText:'A.mp4' }).click()
    await page.waitForFunction(() => document.querySelector('video').duration > 3)
    await expectRange(1.2, 3.2)
    assert.ok(await page.locator('#note').isHidden())
    await page.locator('#newFile').click()
    await page.locator('#note').fill('放弃的备注')
    await page.keyboard.press('Escape')
    assert.ok(await page.locator('#note').isHidden())
    await page.waitForSelector('.format img', { timeout:10000 })
    if (process.env.TAKEPICK_SCREENSHOT_DIR) await page.screenshot({ path:path.join(process.env.TAKEPICK_SCREENSHOT_DIR,'editor.png') })
    await page.locator('#newFile').click()
    assert.equal(await page.locator('#note').inputValue(), '')
    await page.locator('#note').fill('日落')
    await page.getByRole('button', { name:'继续' }).click()
    await page.waitForFunction(() => document.querySelector('#name').textContent === 'A_日落.mp4' && document.querySelector('video').duration > 0)
    assert.ok(Math.abs(await page.locator('video').evaluate(v => v.duration) - 2) < 0.12)
    assert.equal(await page.locator('.item.active small').textContent(), '日落')
    await page.locator('#overwrite').click()
    assert.equal(await page.locator('#note').inputValue(), '日落')
    await page.locator('#note').fill('放弃的修改')
    await page.getByRole('button', { name:'取消', exact:true }).click()
    assert.equal(await page.locator('.item.active small').textContent(), '日落')
    assert.deepEqual(await fs.readFile(file), await fs.readFile(second))
    assert.equal(await page.locator('#items > .folder').count(), 1)
    await page.getByText('A.mp4', { exact:true }).first().click()
    await page.waitForFunction(() => !document.querySelector('#overwrite').disabled)
    await page.locator('#overwrite').click()
    assert.equal(await page.locator('#note').inputValue(), '')
    await page.locator('#note').fill('原片日落')
    await page.locator('#noteSubmit').click()
    await page.waitForFunction(() => document.querySelector('#status').textContent.endsWith('/A.mp4') && document.querySelector('video').duration < 2.2)
    await desktop.close()
    desktop = await _electron.launch(options)
    page = await desktop.firstWindow()
    await page.waitForFunction(() => document.querySelectorAll('.item').length === 3 && document.querySelector('.item.active small')?.textContent === '原片日落')
    await page.locator('#search').fill('日落')
    assert.equal(await page.locator('.item').count(), 2)

    await page.locator('#search').fill('')
    await page.locator('.item').filter({ hasText:'B.mp4' }).click()
    const seekTo = async seconds => {
      await page.locator('#seek').evaluate((input, time) => {
        input.value = time
        input.dispatchEvent(new Event('input'))
      }, seconds)
      await page.waitForFunction(time => {
        const v = document.querySelector('video')
        return !v.seeking && Math.abs(v.currentTime - time) < 0.001 && v.readyState >= 2
      }, seconds)
    }
    await page.waitForFunction(() => document.querySelector('video').duration > 3)
    assert.equal(await page.locator('#split').isDisabled(), true)
    for (const t of [2.5, 1]) {
      await seekTo(t)
      await page.locator('#split').click()
      assert.equal(await page.locator('#split').isDisabled(), true)
    }
    const segments = page.locator('#segments button[aria-pressed]')
    assert.equal(await segments.count(), 3)
    await segments.first().click()
    await page.locator('#play').click()
    await page.waitForFunction(() => {
      const v = document.querySelector('video')
      return v.paused && Math.abs(v.currentTime - 1) < 0.001
    })
    await segments.nth(1).click()
    const selectedChip = await segments.nth(1).boundingBox()
    const session = await page.context().newCDPSession(page)
    await session.send('Input.synthesizePinchGesture', { x:selectedChip.x + 8, y:selectedChip.y + 8,
      scaleFactor:2, gestureSourceType:'mouse' })
    await page.waitForFunction(async () => (await window.takepick.list()).some(clip =>
      clip.name === 'B.mp4' && clip.start < 1 && (clip.end ?? 4) > 2.5))
    assert.ok(await page.locator('#ruler').evaluate(el => el.scrollWidth === el.clientWidth))
    assert.equal(await segments.count(), 3)
    await session.send('Input.synthesizePinchGesture', { x:selectedChip.x + 8, y:selectedChip.y + 8,
      scaleFactor:0.5, gestureSourceType:'mouse' })
    await page.waitForFunction(async () => (await window.takepick.list()).some(clip =>
      clip.name === 'B.mp4' && (clip.end ?? 4) - clip.start < 2))
    await segments.nth(1).click()
    await session.detach()

    await page.waitForFunction(async () => (await window.takepick.list()).some(clip => clip.name === 'B.mp4' && clip.start === 1 && clip.end === 2.5))
    await desktop.close()
    desktop = await _electron.launch(options)
    page = await desktop.firstWindow()
    await page.locator('.item').filter({ hasText:'B.mp4' }).click()
    await page.getByRole('button', { name:'片段 2', pressed:true }).waitFor()
    await seekTo(1.5)
    const png = path.join(dir, '当前帧.png'), segment = path.join(dir, '第二段.mp4')
    await desktop.evaluate(({ dialog }, { png, segment }) => {
      dialog.showSaveDialog = async (_window, options) => ({
        canceled:false, filePath:options.filters[0].extensions[0] === 'png' ? png : segment
      })
    }, { png, segment })
    const expected = await page.locator('video').evaluate(v => {
      const canvas = document.createElement('canvas')
      canvas.width = v.videoWidth
      canvas.height = v.videoHeight
      canvas.getContext('2d').drawImage(v, 0, 0)
      return canvas.toDataURL().split(',')[1]
    })
    await page.locator('#capture').click()
    await page.waitForFunction(p => document.querySelector('#status').textContent.endsWith(p), png)
    assert.deepEqual(await fs.readFile(png), Buffer.from(expected, 'base64'))
    for (const selector of ['.empty h1', '.side-title h2', '#overwrite', '.notebox label[for="note"]', '#note', '.timecode']) {
      assert.match(await page.locator(selector).evaluate(el => getComputedStyle(el).fontFamily), /^system-ui/)
    }
    const original = await fs.readFile(second)
    await page.locator('#newFile').click()
    await page.getByRole('button', { name:'继续' }).click()
    await page.waitForFunction(() => document.querySelector('#name').textContent === '第二段.mp4' && document.querySelector('video').duration > 0)
    assert.ok(Math.abs(await page.locator('video').evaluate(v => v.duration) - 1.5) < 0.12)
    assert.deepEqual(await fs.readFile(second), original)
    assert.equal(await page.locator('#segments').isHidden(), true)
    await page.locator('.item').filter({ hasText:'B.mp4' }).click()
    const undoSplit = page.locator('.selected-segment').getByRole('button', { name:/取消切分/ })
    await page.getByRole('button', { name:'片段 2', pressed:true }).waitFor()
    assert.equal(await page.locator('#cutMarkers .cut-line').count(), 2)
    assert.ok(await undoSplit.locator('svg[aria-hidden=true]').isVisible())
    assert.equal(await undoSplit.getAttribute('title'), '取消切分，与前一段合并')
    await undoSplit.click()
    await page.getByRole('button', { name:'片段 1', pressed:true }).waitFor()
    await page.waitForFunction(async () => {
      const clip = (await window.takepick.list()).find(c => c.name === 'B.mp4')
      return clip.cuts.length === 1 && clip.cuts[0] === 2.5 && clip.start === 0 && clip.end === 2.5
    })
    assert.equal(await undoSplit.getAttribute('title'), '取消切分，与后一段合并')
    await undoSplit.click()
    await page.waitForFunction(async () => {
      const clip = (await window.takepick.list()).find(c => c.name === 'B.mp4')
      return clip.cuts.length === 0 && clip.start === 0 && clip.end === null
    })
    assert.equal(await page.locator('#segments').isHidden(), true)
    assert.deepEqual(await fs.readFile(second), original)

    await desktop.evaluate(({ shell, dialog }) => {
      globalThis.revealed = []
      shell.showItemInFolder = file => globalThis.revealed.push(file)
      dialog.showMessageBox = async () => ({ response:0 })
    })
    assert.equal(await page.getByRole('button', { name:'多选' }).count(), 0)
    const more = page.locator('.clip-title #more summary')
    await more.click()
    await page.locator('#reveal').click()
    await page.waitForFunction(() => !document.querySelector('#reveal').disabled)
    assert.deepEqual(await desktop.evaluate(() => globalThis.revealed), [await fs.realpath(second)])
    await more.click()
    await page.locator('#remove').click()
    await page.locator('#confirmDialog').getByRole('button', { name:'取消' }).click()
    assert.equal(await page.locator('#name').textContent(), 'B.mp4')
    await more.click()
    await page.locator('#remove').click()
    await page.locator('#confirmOk').click()
    await page.waitForFunction(() => document.querySelector('#total').textContent === '3')
    assert.deepEqual(await fs.readFile(path.join(root, '已移出素材', 'B.mp4')), original)
    assert.equal(await page.locator('.item').filter({ hasText:'B.mp4' }).count(), 0)

    // Verify new shortcuts (I/O + undo), rate toggle, resetRange, inline note, and theme toggle.
    await page.locator('.item').filter({ hasText:'第二段.mp4' }).click()
    await page.waitForFunction(() => document.querySelector('video').duration > 1)
    await page.locator('#rate').click()
    assert.equal(await page.locator('#rate').textContent(), '1.5×')
    await page.locator('#clipNote').fill('内联备注')
    await page.locator('#clipNote').blur()
    assert.equal(await page.locator('.item.active small').textContent(), '内联备注')
    await seekTo(0.4)
    await page.locator('main').click({ position:{ x:10, y:10 } })
    await page.keyboard.press('i')
    await page.waitForSelector('#resetRange:visible')
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z')
    await page.waitForSelector('#resetRange', { state:'hidden' })
    await page.locator('#themeToggle').click()
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'light')
    await page.locator('#themeToggle').click()
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark')
  } finally {
    if (desktop) await desktop.close().catch(() => {})
    await fs.rm(dir, { recursive:true, force:true })
  }
})

test('桌面重命名仅修改文件名并保留扩展名', { timeout:60000 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'takepick-rename-ui-'))
  let desktop
  try {
    const file = path.join(dir, '原始镜头.MOV')
    execFileSync(require('@ffmpeg-installer/ffmpeg').path, ['-loglevel','error','-f','lavfi','-i','testsrc2=size=160x90:rate=25',
      '-t','1','-c:v','libx264',file])
    const packaged = process.env.TAKEPICK_TEST_EXECUTABLE
    const options = { executablePath:packaged || require('electron'), args:[...(packaged ? [] : [path.resolve(__dirname,'..')]),
      '--user-data-dir=' + path.join(dir,'profile')] }
    desktop = await _electron.launch(options)
    const page = await desktop.firstWindow()
    await desktop.evaluate(({ dialog }, { file }) => {
      dialog.showOpenDialog = async () => ({ canceled:false, filePaths:[file] })
    }, { file })
    await page.locator('#firstImport').click()
    await page.waitForFunction(() => document.querySelector('#name').textContent === '原始镜头.MOV')

    // Click inline rename button: only stem is editable, extension is fixed.
    await page.locator('#renameBtn').click()
    assert.equal(await page.locator('#renameInput').inputValue(), '原始镜头')
    assert.equal(await page.locator('#renameExt').textContent(), '.MOV')
    await page.locator('#renameInput').fill('取消的名称')
    await page.keyboard.press('Escape')
    assert.equal(await page.locator('#name').textContent(), '原始镜头.MOV')

    // Rename via double-clicking title, then click outside (#filePath) to commit & dismiss automatically.
    assert.equal(await page.locator('#more #rename').count(), 0)
    await page.locator('#name').dblclick()
    await page.locator('#renameInput').fill('黄昏镜头')
    await page.locator('#filePath').click()
    await page.waitForFunction(() => document.querySelector('#name').textContent === '黄昏镜头.MOV')
    assert.equal(await page.locator('#renameBox').isHidden(), true)
    assert.equal(await page.locator('.item.active strong').textContent(), '黄昏镜头.MOV')
    assert.ok((await page.locator('#filePath').textContent()).endsWith(path.sep + '黄昏镜头.MOV'))
    const renamedFile = path.join(dir, '黄昏镜头.MOV')
    await fs.access(renamedFile)
    await assert.rejects(fs.access(file))

    // Opening #more and clicking outside (#filePath) closes #more automatically.
    await page.locator('.clip-title #more summary').click()
    assert.equal(await page.locator('#more').evaluate(el => el.open), true)
    await page.locator('#filePath').click()
    assert.equal(await page.locator('#more').evaluate(el => el.open), false)

    // Metadata displays shooting/file time.
    await page.locator('#metadata span[title*="时间"]').waitFor()

    // Delete file (move to Trash) shows custom sheet, then removes from library and calls shell.trashItem.
    await desktop.evaluate(({ shell }) => {
      globalThis.trashed = []
      shell.trashItem = async filePath => { globalThis.trashed.push(filePath) }
    })
    await page.locator('.clip-title #more summary').click()
    await page.locator('#trash').click()
    await page.locator('#confirmDialog').waitFor({ state:'visible' })
    await page.locator('#confirmOk').click()
    await page.waitForFunction(() => document.querySelector('#total').textContent === '0')
    assert.deepEqual(await desktop.evaluate(() => globalThis.trashed), [await fs.realpath(renamedFile)])
  } finally {
    if (desktop) await desktop.close().catch(() => {})
    await fs.rm(dir, { recursive:true, force:true })
  }
})

test('桌面多标签编辑、按标签过滤与移出至临时目录', { timeout:60000 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'takepick-filter-ui-'))
  let desktop
  try {
    const a = path.join(dir, 'A.mp4'), b = path.join(dir, 'B.mp4'), c = path.join(dir, 'C.mp4')
    execFileSync(require('@ffmpeg-installer/ffmpeg').path, ['-loglevel','error','-f','lavfi','-i','testsrc2=size=160x90:rate=25',
      '-t','1','-c:v','libx264',a])
    await fs.copyFile(a, b)
    await fs.copyFile(a, c)
    const packaged = process.env.TAKEPICK_TEST_EXECUTABLE
    const options = { executablePath:packaged || require('electron'), args:[...(packaged ? [] : [path.resolve(__dirname,'..')]),
      '--user-data-dir=' + path.join(dir,'profile')] }
    desktop = await _electron.launch(options)
    const page = await desktop.firstWindow()
    await desktop.evaluate(({ dialog }, files) => {
      dialog.showOpenDialog = async () => ({ canceled:false, filePaths:files })
      dialog.showMessageBox = async () => ({ response:1 })
    }, [a, b, c])
    await page.locator('#firstImport').click()
    await page.waitForFunction(() => document.querySelectorAll('.item').length === 3)
    assert.equal(await page.locator('#noteFilters').isHidden(), true)

    // Add multiple tags to A (via Enter + comma) and verify visual tag tokens & sidebar pills.
    await page.locator('.item').filter({ hasText:'A.mp4' }).click()
    await page.locator('#clipNote').fill('日落')
    await page.keyboard.press('Enter')
    await page.locator('#clipNote').fill('空镜')
    await page.keyboard.press('Enter')
    assert.equal(await page.locator('#clipTags .tag-token').count(), 2)
    assert.equal(await page.locator('.item.active .item-tags small').count(), 2)

    // Add multiple tags to B via space-separated input + blur.
    await page.locator('.item').filter({ hasText:'B.mp4' }).click()
    await page.locator('#clipNote').fill('#日落 #夜景')
    await page.locator('#clipNote').blur()
    assert.equal(await page.locator('#clipTags .tag-token').count(), 2)

    await page.locator('#noteFilters').waitFor({ state:'visible' })
    const toggle = page.locator('#noteFilterToggle')
    const popover = page.locator('#noteFilterPopover')
    await toggle.click()
    await popover.waitFor({ state:'visible' })
    const sunsetOpt = page.locator('#noteFilterList button[data-tag="日落"]')
    assert.equal(await sunsetOpt.locator('small').textContent(), '2')

    // Filter by '日落' -> shows A and B.
    await sunsetOpt.click()
    assert.equal(await popover.isHidden(), true)
    assert.equal(await page.locator('#noteFilterLabel').textContent(), '日落')
    assert.equal(await page.locator('.item').count(), 2)
    assert.equal(await page.locator('.item').filter({ hasText:'C.mp4' }).count(), 0)

    // Search inside popover for '夜' and press Enter -> selects '夜景' -> shows only B.
    await toggle.click()
    await page.locator('#noteFilterSearch').fill('夜')
    await page.keyboard.press('Enter')
    assert.equal(await page.locator('#noteFilterLabel').textContent(), '夜景')
    assert.equal(await page.locator('.item').count(), 1)
    assert.equal(await page.locator('.item strong').textContent(), 'B.mp4')

    // Filter by '未打标签' -> shows only C.
    await toggle.click()
    await page.locator('#noteFilterList button[data-tag="__untagged__"]').click()
    assert.equal(await page.locator('.item').count(), 1)
    assert.equal(await page.locator('.item strong').textContent(), 'C.mp4')

    // Quick clear button restores all 3 clips.
    await page.locator('#noteFilterClear').click()
    assert.equal(await page.locator('.item').count(), 3)
    assert.equal(await page.locator('#noteFilterLabel').textContent(), '按标签筛选')

    // Sort by filename descending (C, B, A).
    const listNames = () => page.locator('.item strong').allTextContents()
    assert.deepEqual(await listNames(), ['A.mp4', 'B.mp4', 'C.mp4'])
    await page.locator('#sortToggle').click()
    await page.locator('#sortPopover [data-sort="name"]').click()
    assert.deepEqual(await listNames(), ['C.mp4', 'B.mp4', 'A.mp4'])

    // Sort by tag name ascending: A has '日落'/'空镜', B has '日落'/'夜景', C has no tag -> C always last.
    await page.locator('#sortToggle').click()
    await page.locator('#sortPopover [data-sort="tag"]').click()
    assert.equal((await listNames())[2], 'C.mp4')

    // Edit C's tag last, then sort by edit time (newest first) -> C jumps to top.
    await page.locator('.item').filter({ hasText:'C.mp4' }).click()
    await page.waitForTimeout(20)
    await page.locator('#clipNote').fill('最新')
    await page.keyboard.press('Enter')
    await page.locator('#sortToggle').click()
    await page.locator('#sortPopover [data-sort="updatedAt"]').click()
    assert.equal((await listNames())[0], 'C.mp4')

    // Remove a single tag chip from A via its × button.
    await page.locator('.item').filter({ hasText:'A.mp4' }).click()
    await page.locator('#clipTags .tag-token button').first().click()
    assert.equal(await page.locator('#clipTags .tag-token').count(), 1)

    // Remove C from library via custom sheet -> moves C.mp4 into 已移出素材/ directory.
    await page.locator('.item').filter({ hasText:'C.mp4' }).click()
    await page.locator('.clip-title #more summary').click()
    await page.locator('#remove').click()
    await page.locator('#confirmDialog').waitFor({ state:'visible' })
    await page.locator('#confirmOk').click()
    await page.waitForFunction(() => document.querySelector('#total').textContent === '2')
    await assert.rejects(fs.access(c))
    await fs.access(path.join(dir, '已移出素材', 'C.mp4'))
  } finally {
    if (desktop) await desktop.close().catch(() => {})
    await fs.rm(dir, { recursive:true, force:true })
  }
})
