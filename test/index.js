const test = require('tape')
const setup = require('./setup')
const pkg = require('../package.json')
const webtorrentPkg = require('webtorrent/package.json')

// On a clean install Electron downloads its binary on first use, outside the app startup timer.
require('electron')

test.onFinish(setup.deleteTestDataDir)

test('app runs', function (t) {
  t.timeoutAfter(15e3)
  setup.resetTestDataDir()
  const app = setup.createApp()
  setup.waitForLoad(app, t)
    .then(() => setup.screenshotCreateOrCompare(app, t, 'app-basic', '.header'))
    .then(async () => {
      t.ok(await app.electronApp.evaluate(({ app }) => app.commandLine.hasSwitch('mute-audio')), 'the test app is muted')
      const globals = await app.page.evaluate(() => {
        const unsubscribe = window.webtorrent.app.onLog(() => {})
        const result = {
          require: typeof require,
          process: typeof process,
          Buffer: typeof Buffer,
          module: typeof module,
          bridge: typeof window.webtorrent,
          unsubscribe: typeof unsubscribe,
          droppedFileMethods: Object.keys(window.webtorrent.droppedFiles),
          shellMethods: Object.keys(window.webtorrent.shell)
        }
        unsubscribe()
        return result
      })
      t.deepEqual(globals, {
        require: 'undefined',
        process: 'undefined',
        Buffer: 'undefined',
        module: 'undefined',
        bridge: 'object',
        unsubscribe: 'function',
        droppedFileMethods: ['getPath'],
        shellMethods: ['openReleasePage']
      }, 'main window exposes only the preload bridge')
    })
    .then(async () => {
      const pages = app.electronApp.windows()
      let hidden
      for (const page of pages) {
        if (await page.title() === 'WebTorrent Hidden Window') hidden = page
      }
      if (!hidden) throw new Error('Hidden WebTorrent window not found')
      await hidden.evaluate(() => {
        require('electron').ipcRenderer.send('setTitle', 'Rejected renderer title')
      })
      await setup.wait()
      t.equal(await app.browserWindow.getTitle(), 'WebTorrent',
        'main-only IPC rejects the hidden renderer')
    })
    .then(async () => {
      const about = await app.openAboutWindow()
      const actual = await about.evaluate(() => ({
        version: document.querySelector('#version-info').textContent.replace(/\s+/g, ' ').trim(),
        copyright: document.querySelector('#copyright').textContent,
        globals: [typeof require, typeof process, typeof Buffer]
      }))
      t.deepEqual(actual, {
        version: `Version ${pkg.version} (${webtorrentPkg.version}) (${process.arch})`,
        copyright: `Copyright © 2014-${new Date().getFullYear()} WebTorrent, LLC`,
        globals: ['undefined', 'undefined', 'undefined']
      }, 'About window renders metadata without Node globals')
    })
    .then(() => setup.endTest(app, t),
      (err) => setup.endTest(app, t, err || 'error'))
})

require('./test-data-path')
require('./test-torrent-list')
require('./test-add-torrent')
require('./test-video')
require('./test-cast-failure')
require('./test-audio')
