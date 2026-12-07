// Checks the files of a release before it is published (RELEASE_PROCESS.md, "Test it"), by driving
// a running WebTorrent Desktop through its debugging port. It is not part of the test suites.
//
// Start the downloaded app with a debugging port, on a profile that still has the built-in torrents:
//   macOS    open -n --env HOME=<dir> --env CFFIXED_USER_HOME=<dir> WebTorrent.app --args --remote-debugging-port=9222
//            (<dir> is a throwaway home with a Downloads folder in it, so your own settings stay out of it)
//   Windows  WebTorrent.exe --remote-debugging-port=9222
//   Linux    webtorrent-desktop --remote-debugging-port=9222
// Then run one step at a time:
//   npm run release-check -- <step> [name]
// For an app in a VM, forward the port to an address this machine can reach and set CDP=http://<address>:<port>.
// Screenshots go to OUT, or to a folder in the system's temp folder.
//
// Each step prints what the app shows. A line that starts with FAIL is a failed check, and the exit code is 1.
// An indented line says how long the step waited for something; "NOT" in it means the wait ran out.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { chromium } = require('playwright')

const OUT = process.env.OUT || path.join(os.tmpdir(), 'webtorrent-release-check')
const out = name => path.join(OUT, name)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const names = main => main.evaluate(() => [...document.querySelectorAll('.torrent .name')].map(e => e.textContent))
const rowInfo = (main, name) => main.evaluate(name => {
  const r = [...document.querySelectorAll('.torrent')].find(t => t.querySelector('.name').textContent.includes(name))
  return r ? (r.querySelector('.torrent-switch').getAttribute('aria-checked') === 'true' ? 'ON' : 'off') + ' | ' + r.querySelector('.metadata').innerText.replace(/\s+/g, ' ') : 'no such row'
}, name)
const media = main => main.evaluate(() => {
  const m = document.querySelector('.letterbox > video, .letterbox > audio')
  return m && {
    tag: m.tagName,
    time: +m.currentTime.toFixed(1),
    duration: +m.duration.toFixed(1),
    paused: m.paused,
    readyState: m.readyState,
    volume: +m.volume.toFixed(2),
    pip: document.pictureInPictureElement === m,
    error: m.error && m.error.message
  }
})
const check = (ok, what) => {
  console.log((ok ? 'ok   ' : 'FAIL ') + what)
  if (!ok) process.exitCode = 1
}
const waited = (what, start, ok) => {
  console.log('     ' + (ok ? '' : 'NOT ') + what + ' after ' + ((Date.now() - start) / 1000).toFixed(1) + ' s')
}
// Waits until fn(arg) is true in the page and the page has drawn it, up to `ms`
const until = async (main, what, ms, fn, arg) => {
  const start = Date.now()
  const ok = await main.waitForFunction(fn, arg, { timeout: ms, polling: 100 }).then(() => true, () => false)
  await main.evaluate(() => new Promise(resolve => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve))))
  waited(what, start, ok)
}
const shown = async (locator, what) => {
  const start = Date.now()
  waited(what, start, await locator.waitFor({ timeout: 5000 }).then(() => true, () => false))
}
const rowCount = n => document.querySelectorAll('.torrent .name').length === n
const play = async (main, name) => {
  const row = main.locator('.torrent', { hasText: name })
  await row.hover()
  await row.locator('.torrent-controls button').first().click()
}
const back = async main => {
  await main.mouse.move(300, 200)
  await main.click('.header .back')
  await until(main, 'the list is back', 5000, () => document.querySelector('.app').className.includes('view-home'))
}
// Waits until the media's clock has moved on from `from`, up to `seconds`
const advances = async (main, from, seconds) => {
  await main.waitForFunction(from => {
    const m = document.querySelector('.letterbox > video, .letterbox > audio')
    // Rounded as media() reports it: the checks compare that figure, and 1.04 s reads there as 1
    return m && (m.error || +m.currentTime.toFixed(1) > from + 1)
  }, from, { timeout: seconds * 1000, polling: 200 }).catch(() => {})
  return media(main)
}

const steps = {
  // What a user sees after an install: the list, the saved settings, the search field
  async state (main, label = 'x') {
    console.log('view:', await main.evaluate(() => document.querySelector('.app').className))
    console.log('rows:', JSON.stringify(await names(main)))
    console.log('prefs:', JSON.stringify(await main.evaluate(() => {
      const p = window.state.saved.prefs
      return { sortBy: p.sortBy, downloadPath: p.downloadPath, stopSeeding: p.stopSeeding, volume: window.state.saved.volume }
    })))
    console.log('search field:', await main.locator('.torrent-search input').count(), '| sort menu shows:', await main.evaluate(() => document.querySelector('.torrent-sort')?.value))
    await main.screenshot({ path: out('state-' + label + '.png') })
  },

  // Search by name and by file name, a query with no match, and clearing it (needs the built-in torrents)
  async search (main) {
    const all = (await names(main)).length
    await main.evaluate(() => document.activeElement.blur())
    await main.keyboard.press('/')
    await main.keyboard.type('sintel')
    await until(main, 'one row left', 3000, rowCount, 1)
    const found = await names(main)
    check(found.length === 1 && found[0] === 'Sintel', '"/" then "sintel" leaves one row: ' + JSON.stringify(found))
    await main.fill('.torrent-search input', 'laundromat 1080p')
    await until(main, 'the row changed', 3000, () => {
      const n = [...document.querySelectorAll('.torrent .name')]
      return n.length === 1 && n[0].textContent.includes('Cosmos')
    })
    console.log('a file name ("laundromat 1080p"):', JSON.stringify(await names(main)))
    await main.screenshot({ path: out('search.png') })
    await main.fill('.torrent-search input', 'zzzz')
    await until(main, 'no rows', 3000, rowCount, 0)
    console.log('no match:', JSON.stringify(await names(main)), '|', JSON.stringify(await main.evaluate(() => [...document.querySelectorAll('.torrent-list p')].map(p => p.innerText))))
    await main.fill('.torrent-search input', '')
    await until(main, 'all rows back', 3000, rowCount, all)
    check((await names(main)).length === all, 'cleared: all ' + all + ' rows back')
  },

  // Play a built-in torrent from the network, seek to a part that isn't downloaded, picture in picture, volume
  async play (main, name = 'Sintel') {
    console.log('before:', await rowInfo(main, name))
    await play(main, name)
    let m = await advances(main, 0, 60)
    check(m && m.time > 1 && !m.error, 'plays from the start: ' + JSON.stringify(m))
    await main.screenshot({ path: out('playing.png') })

    const to = Math.round(m.duration * 0.7)
    console.log('downloaded when the seek is made:', await main.evaluate(name => {
      const t = window.state.saved.torrents.find(t => t.name.includes(name))
      return t.progress ? Math.round(t.progress.progress * 100) + '% of ' + Math.round(t.progress.length / 1048576) + ' MB' : 'no progress reported'
    }, name))
    await main.evaluate(t => { document.querySelector('.letterbox > video').currentTime = t }, to)
    m = await advances(main, to, 90)
    check(m && m.time > to + 1 && !m.error, 'plays on after a seek to ' + to + ' s: ' + JSON.stringify(m))
    await main.screenshot({ path: out('seeked.png') })

    await main.mouse.move(300, 300)
    await main.click('.player .controls .picture-in-picture')
    await until(main, 'in picture in picture', 5000, () => !!document.pictureInPictureElement)
    m = await media(main)
    check(m.pip, 'the button puts it in picture in picture: ' + JSON.stringify(m))
    await main.screenshot({ path: out('pip.png') })
    await main.keyboard.press('i')
    await until(main, 'out of picture in picture', 5000, () => !document.pictureInPictureElement)
    m = await media(main)
    check(!m.pip, 'the I key brings it back: pip=' + m.pip)

    const loud = m.volume
    for (let i = 0; i < 4; i++) await main.keyboard.press('ArrowDown')
    await until(main, 'the volume is four steps down', 2000, loud => document.querySelector('.letterbox > video').volume <= Math.max(0, loud - 0.4) + 0.01, loud)
    console.log('volume after four Down presses:', (await media(main)).volume)
    await main.keyboard.press('k')
    await until(main, 'paused', 2000, () => document.querySelector('.letterbox > video').paused)
    console.log('paused at:', JSON.stringify(await media(main)))
    await back(main)
    console.log('after Back:', await main.evaluate(() => document.querySelector('.app').className), '|', await rowInfo(main, name))
  },

  // Stop seeding as soon as a torrent finishes; then play that finished, switched-off torrent
  async seeding (main, name) {
    console.log('before:', await rowInfo(main, name))
    await main.evaluate(() => window.dispatch('preferences'))
    const section = main.locator('.preferences-section', { hasText: 'Seeding' }).last()
    await shown(section, 'Preferences is open')
    await section.scrollIntoViewIfNeeded()
    console.log('Preferences, Seeding:', (await section.innerText()).replace(/\n+/g, ' / '))
    await section.locator('select').selectOption('done')
    await until(main, 'the rule is saved', 3000, () => window.state.saved.prefs.stopSeeding === 'done')
    console.log('set to:', (await section.innerText()).replace(/\n+/g, ' / '))
    await main.screenshot({ path: out('seeding-prefs.png') })
    await back(main)
    await until(main, 'switched off', 8000, name => {
      const r = [...document.querySelectorAll('.torrent')].find(t => t.querySelector('.name').textContent.includes(name))
      return r && r.querySelector('.torrent-switch').getAttribute('aria-checked') === 'false'
    }, name)
    const after = await rowInfo(main, name)
    check(after.startsWith('off'), 'a finished torrent is switched off within 8 s: ' + after)

    await play(main, name)
    const m = await advances(main, 0, 20)
    check(m && m.time > 1 && !m.error, 'it plays from the downloaded file: ' + JSON.stringify(m))
    await back(main)
    await sleep(5000) // a real pause: the check is that nothing changes in this time
    const still = await rowInfo(main, name)
    check(still.startsWith('off'), 'and is still switched off 5 s after Back: ' + still)
  },

  // Download for a while, then remove the torrent with its data ("now": remove it as it stands)
  async remove (main, name = 'Tears of Steel', when) {
    const row = main.locator('.torrent', { hasText: name })
    if (when !== 'now') {
      await row.locator('.torrent-switch').click()
      for (let i = 0; i < 40; i++) {
        await sleep(1500)
        const info = await rowInfo(main, name)
        if (/[1-9]\d*(\.\d+)? (KB|MB) \//.test(info) || (/\d+ peers?/.test(info) && /[1-9]%/.test(info))) break
      }
      console.log('downloading:', await rowInfo(main, name))
      await main.screenshot({ path: out('downloading.png') })
    } else console.log('before:', await rowInfo(main, name))
    await row.hover()
    await row.locator('.remove-select').click()
    await main.click('.header .remove-selected')
    await main.locator('.modal').waitFor()
    await main.locator('.modal label', { hasText: 'Also delete the downloaded files' }).click()
    await sleep(300)
    console.log('dialog:', (await main.locator('.modal').innerText()).replace(/\n+/g, ' / '))
    await main.screenshot({ path: out('remove-dialog.png') })
    await main.click('.modal .control.ok')
    await until(main, 'the row is gone', 5000, name => ![...document.querySelectorAll('.torrent .name')].some(e => e.textContent.includes(name)), name)
    check(!(await names(main)).some(n => n.includes(name)), 'the row is gone: ' + JSON.stringify(await names(main)))
  },

  // The create-torrent page is open (the app was handed a file or folder): create it and see it seed
  async create (main, name) {
    console.log('view:', await main.evaluate(() => document.querySelector('.app').className))
    await main.locator('button', { hasText: /create torrent/i }).first().click()
    await main.locator('.torrent', { hasText: name }).waitFor({ timeout: 20000 })
    await until(main, 'the row shows 100%', 10000, name => {
      const r = [...document.querySelectorAll('.torrent')].find(t => t.querySelector('.name').textContent.includes(name))
      return r && /100%/.test(r.querySelector('.metadata').innerText)
    }, name)
    const info = await rowInfo(main, name)
    check(/100%/.test(info), 'created, at 100%: ' + info)
    await main.screenshot({ path: out('created.png') })
  },

  // Preferences > Seeding: set the rule (never, done, uploaded)
  async rule (main, value) {
    await main.evaluate(() => window.dispatch('preferences'))
    const section = main.locator('.preferences-section', { hasText: 'Seeding' }).last()
    await shown(section, 'Preferences is open')
    await section.locator('select').selectOption(value)
    await until(main, 'the rule is saved', 3000, value => window.state.saved.prefs.stopSeeding === value, value)
    console.log('Seeding:', (await section.innerText()).replace(/\n+/g, ' / '))
    await back(main)
  },

  // Play a torrent that is on disk and leave the volume at 0.4, then go back
  async volume (main, name) {
    await play(main, name)
    await advances(main, 0, 20)
    for (let i = 0; i < 20; i++) await main.keyboard.press('ArrowDown')
    for (let i = 0; i < 4; i++) await main.keyboard.press('ArrowUp')
    await until(main, 'the volume is 0.4', 2000, () => Math.abs(document.querySelector('.letterbox > video, .letterbox > audio').volume - 0.4) < 0.01)
    console.log('volume set:', (await media(main)).volume)
    await back(main)
    console.log('saved:', await main.evaluate(() => window.state.saved.volume))
  },

  // Start playing and leave it playing (for a check made from outside, such as opening a .torrent file)
  async playstart (main, name) {
    await play(main, name)
    const m = await advances(main, 0, 60)
    check(m && m.time > 1 && !m.error, 'playing: ' + JSON.stringify(m))
  },

  // What is on screen now: the view, the player's clock, every torrent the app knows, where the focus is
  async view (main, label = 'x') {
    console.log('view:', await main.evaluate(() => document.querySelector('.app').className))
    console.log('media:', JSON.stringify(await media(main)))
    console.log('torrents:', JSON.stringify(await main.evaluate(() => window.state.saved.torrents.map(t => t.name + ':' + t.status))))
    console.log('focus:', await main.evaluate(() => { const e = document.activeElement; return e ? e.tagName + '.' + (e.parentElement?.className || '') : 'none' }))
    await main.screenshot({ path: out('view-' + label + '.png') })
  },

  async back (main) {
    await back(main)
    console.log('view:', await main.evaluate(() => document.querySelector('.app').className))
    console.log('rows:', JSON.stringify(await names(main)))
  },

  async row (main, name) {
    console.log(await rowInfo(main, name))
    console.log('rows:', JSON.stringify(await names(main)))
  }
}

async function run () {
  const [name, ...args] = process.argv.slice(2)
  const step = steps[name]
  if (!step) {
    console.error('Usage: npm run release-check -- <step> [name]\nSteps: ' + Object.keys(steps).join(', '))
    process.exitCode = 2
    return
  }
  fs.mkdirSync(OUT, { recursive: true })
  const browser = await chromium.connectOverCDP(process.env.CDP || 'http://127.0.0.1:9222')
  try {
    const pages = browser.contexts().flatMap(context => context.pages())
    const main = pages.find(page => page.url().includes('/main.html'))
    if (!main) throw new Error('No main window among: ' + pages.map(page => page.url()).join(', '))
    await step(main, ...args)
  } finally {
    await browser.close() // disconnects; the app keeps running
  }
}

run().catch(err => {
  console.error('FAILED:', err.stack || err)
  process.exitCode = 1
})
