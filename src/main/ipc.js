module.exports = {
  init,
  setModule
}

const electron = require('electron')
const { app, ipcMain } = electron
const log = require('./log')
const menu = require('./menu')
const rendererFiles = require('./renderer-files')
const windows = require('./windows')
const permissions = require('./file-permissions')

// Messages from the main process, to be sent once the WebTorrent process starts
const messageQueueMainToWebTorrent = []

// Will hold modules injected from the app that will be used on fired
// IPC events.
const modules = {}

function setModule (name, module) {
  modules[name] = module
}

// Main owns each open dialog's wording and what it can pick. The renderer only
// names the purpose, and the pick is granted for that purpose alone.
const OPEN_DIALOGS = {
  downloadPath: { title: 'Select download directory', properties: ['openDirectory'] },
  torrentsFolderPath: { title: 'Select folder to watch for new torrents', properties: ['openDirectory'] },
  externalPlayerPath: {
    title: 'Select media player app',
    properties: ['openFile'],
    // Start where Mac apps live; any file stays pickable (plain binaries such as mpv)
    ...(process.platform === 'darwin' && { defaultPath: '/Applications' })
  },
  subtitles: {
    title: 'Select a subtitles file.',
    filters: [{ name: 'Subtitles', extensions: ['vtt', 'srt'] }],
    properties: ['openFile']
  }
}

function assertMainSender (event) {
  if (!windows.main.win || event.sender !== windows.main.win.webContents) {
    throw new Error('Rejected IPC from unknown renderer')
  }
}

function init () {
  app.on('webtorrentStopped', () => { messageQueueMainToWebTorrent.length = 0 })
  ipcMain.on('engineStartupFailed', (e, message) => windows.webtorrent.fail(message))
  // Preference saves use the same IPC. Only this quit attempt's snapshot can finish it.
  let quitRequest = 0
  let quitTimeout
  let engineTimeout
  let quitReady = false
  function finishQuit () {
    clearTimeout(engineTimeout)
    ipcMain.removeListener('engineShutdownComplete', finishQuit)
    quitReady = true
    app.quit()
  }

  app.on('before-quit', event => {
    if (quitReady) return
    event.preventDefault()
    if (app.isQuitting) return
    app.isQuitting = true
    quitTimeout = setTimeout(() => {
      app.isQuitting = false
      app.emit('quitCancelled')
      windows.main.show()
      windows.main.send('error', 'Unable to save before quitting. Please try again.')
    }, 4000)
    windows.main.dispatch('stateSaveImmediate', ++quitRequest)
  })

  let restartScheduled = false
  const relaunch = () => app.relaunch()
  app.on('quitCancelled', () => {
    app.removeListener('will-quit', relaunch)
    restartScheduled = false
  })
  ipcMain.on('restartAfterEngineFailure', e => {
    assertMainSender(e)
    if (!windows.webtorrent.failed || app.isQuitting) return
    // Relaunch only after the normal state-save shutdown succeeds. A failed
    // save can be retried without scheduling multiple new instances.
    if (!restartScheduled) {
      restartScheduled = true
      app.once('will-quit', relaunch)
    }
    app.quit()
  })
  ipcMain.once('ipcReady', e => {
    app.ipcReady = true
    app.emit('ipcReady')
  })

  ipcMain.once('ipcReadyWebTorrent', e => {
    if (windows.webtorrent.failed) return
    app.ipcReadyWebTorrent = true
    // Apply the latest saved limits before any queued torrent starts, including
    // preferences changed while the engine was still bootstrapping.
    windows.webtorrent.send('wt-set-bandwidth', require('../renderer/lib/bandwidth').options(modules.stateStore.getSaved().prefs))
    log('sending %d queued messages from the main win to the webtorrent window',
      messageQueueMainToWebTorrent.length)
    messageQueueMainToWebTorrent.forEach(message => {
      windows.webtorrent.send(message.name, ...message.args)
      log('webtorrent: sent queued %s', message.name)
    })
  })

  ipcMain.on('rendererConfig', e => {
    assertMainSender(e)
    const config = require('../config')
    e.returnValue = {
      APP_NAME: config.APP_NAME,
      APP_VERSION: config.APP_VERSION,
      APP_WINDOW_TITLE: config.APP_WINDOW_TITLE,
      DEFAULT_DOWNLOAD_PATH: config.DEFAULT_DOWNLOAD_PATH,
      DEFAULT_ANNOUNCE_LIST: [],
      DELAYED_INIT: config.DELAYED_INIT,
      IS_PORTABLE: config.IS_PORTABLE,
      IS_PRODUCTION: config.IS_PRODUCTION,
      IS_TEST: config.IS_TEST,
      PLATFORM: process.platform,
      POSTER_PATH: config.POSTER_PATH,
      STATIC_PATH: config.STATIC_PATH,
      TORRENT_PATH: config.TORRENT_PATH,
      WINDOW_MIN_HEIGHT: config.WINDOW_MIN_HEIGHT,
      WINDOW_MIN_WIDTH: config.WINDOW_MIN_WIDTH
    }
  })
  ipcMain.handle('readClipboardText', e => {
    assertMainSender(e)
    return electron.clipboard.readText()
  })
  ipcMain.handle('writeClipboardText', (e, text) => {
    assertMainSender(e)
    if (typeof text !== 'string' || text.length > 1024 * 1024) throw new TypeError('Invalid clipboard text')
    return electron.clipboard.writeText(text)
  })
  ipcMain.on('rendererPath', (e, operation, args) => {
    assertMainSender(e)
    const path = require('path')
    if (operation === 'sep') {
      e.returnValue = path.sep
    } else if (['basename', 'dirname', 'extname', 'join', 'parse', 'relative'].includes(operation) &&
               Array.isArray(args) && args.every(arg => typeof arg === 'string')) {
      e.returnValue = path[operation](...args)
    } else {
      e.returnValue = null
    }
  })

  ipcMain.handle('openHelpPage', (e, page) => {
    assertMainSender(e)
    const urls = { vlc: 'https://www.videolan.org/vlc/', releases: 'https://github.com/tommyent/webtorrent-desktop/releases/latest' }
    if (!Object.hasOwn(urls, page)) throw new TypeError('Unknown help page')
    return electron.shell.openExternal(urls[page])
  })

  ipcMain.handle('stateLoad', e => {
    assertMainSender(e)
    if (!modules.stateStore) throw new Error('State store is not ready')
    return modules.stateStore.getSaved()
  })
  ipcMain.handle('getBandwidthLimits', e => {
    if (!windows.webtorrent.win || e.sender !== windows.webtorrent.win.webContents) {
      throw new Error('Rejected IPC from unknown renderer')
    }
    if (!modules.stateStore) throw new Error('State store is not ready')
    return require('../renderer/lib/bandwidth').options(modules.stateStore.getSaved().prefs)
  })
  ipcMain.handle('stateSave', async (e, saved) => {
    assertMainSender(e)
    if (!modules.stateStore) throw new Error('State store is not ready')
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
      throw new TypeError('Invalid saved state')
    }
    await modules.stateStore.save(saved)
  })
  ipcMain.handle('stateSaveImmediate', async (e, saved, request) => {
    assertMainSender(e)
    if (!modules.stateStore) throw new Error('State store is not ready')
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
      throw new TypeError('Invalid saved state')
    }
    await modules.stateStore.save(saved)
    if (app.isQuitting && request === quitRequest && quitTimeout) {
      clearTimeout(quitTimeout)
      quitTimeout = null
      if (!app.ipcReadyWebTorrent) return finishQuit()
      // Give the engine a chance to close its sockets before Electron waits for its exit.
      engineTimeout = setTimeout(finishQuit, 2000)
      ipcMain.once('engineShutdownComplete', finishQuit)
      windows.webtorrent.send('shutdownEngine')
    }
  })
  ipcMain.handle('checkDownloadPath', (e, filePath) => {
    assertMainSender(e)
    return rendererFiles.checkDownloadPath(filePath)
  })
  ipcMain.handle('probeDownloadPath', (e, filePath) => {
    assertMainSender(e)
    return rendererFiles.probeFolder(filePath)
  })
  ipcMain.handle('torrentPathExists', (e, filePath) => {
    assertMainSender(e)
    return rendererFiles.pathExists(filePath)
  })
  ipcMain.handle('inspectCreateInput', (e, inputPaths) => {
    assertMainSender(e)
    return rendererFiles.inspectCreateInput(inputPaths)
  })
  ipcMain.handle('copyTorrentFile', (e, source, destination) => {
    assertMainSender(e)
    return rendererFiles.copyTorrentFile(source, destination)
  })
  ipcMain.handle('deleteTorrentMetadata', (e, torrentFileName, posterFileName) => {
    assertMainSender(e)
    return rendererFiles.deleteTorrentMetadata(torrentFileName, posterFileName)
  })

  ipcMain.handle('loadSubtitles', async (e, filePaths) => {
    assertMainSender(e)
    for (const filePath of filePaths) {
      try { permissions.assertSelected(filePath, 'subtitles', 'open') } catch { await require('./data-path').assertDataPath(filePath) }
    }
    return require('./subtitles').load(filePaths)
  })

  /**
   * Dialog
   */

  ipcMain.on('openTorrentFile', () => {
    const dialog = require('./dialog')
    dialog.openTorrentFile()
  })
  ipcMain.on('openFiles', () => {
    const dialog = require('./dialog')
    dialog.openFiles()
  })

  /**
   * Dock
   */

  ipcMain.on('setBadge', (e, ...args) => {
    const dock = require('./dock')
    dock.setBadge(...args)
  })
  ipcMain.on('downloadFinished', (e, ...args) => {
    const dock = require('./dock')
    dock.downloadFinished(...args)
  })

  /**
   * Player Events
   */

  ipcMain.on('onPlayerOpen', () => {
    const powerSaveBlocker = require('./power-save-blocker')
    const shortcuts = require('./shortcuts')
    const thumbar = require('./thumbar')

    menu.togglePlaybackControls(true)
    powerSaveBlocker.enable()
    shortcuts.enable()
    thumbar.enable()
  })

  ipcMain.on('onPlayerUpdate', (e, ...args) => {
    const thumbar = require('./thumbar')

    menu.onPlayerUpdate(...args)
    thumbar.onPlayerUpdate(...args)
  })

  ipcMain.on('onPlayerClose', () => {
    const powerSaveBlocker = require('./power-save-blocker')
    const shortcuts = require('./shortcuts')
    const thumbar = require('./thumbar')

    menu.togglePlaybackControls(false)
    powerSaveBlocker.disable()
    shortcuts.disable()
    thumbar.disable()
  })

  ipcMain.on('onPlayerPlay', () => {
    const powerSaveBlocker = require('./power-save-blocker')
    const thumbar = require('./thumbar')

    powerSaveBlocker.enable()
    thumbar.onPlayerPlay()
  })

  ipcMain.on('onPlayerPause', () => {
    const powerSaveBlocker = require('./power-save-blocker')
    const thumbar = require('./thumbar')

    powerSaveBlocker.disable()
    thumbar.onPlayerPause()
  })

  /**
   * Folder Watcher Events
   */

  ipcMain.on('startFolderWatcher', () => {
    if (!modules.folderWatcher) {
      log('IPC ERR: folderWatcher module is not defined.')
      return
    }

    modules.folderWatcher.start()
  })

  ipcMain.on('stopFolderWatcher', () => {
    if (!modules.folderWatcher) {
      log('IPC ERR: folderWatcher module is not defined.')
      return
    }

    modules.folderWatcher.stop()
  })

  /**
   * Shell
   */

  ipcMain.on('openPath', (e, filePath) => {
    require('./data-path').assertDataPath(filePath)
      .then(() => require('./shell').openPath(filePath))
      .catch(err => windows.main.send('error', err.message))
  })
  ipcMain.on('showItemInFolder', (e, filePath) => {
    require('./data-path').assertDataPath(filePath)
      .then(() => require('./shell').showItemInFolder(filePath))
      .catch(err => windows.main.send('error', err.message))
  })
  ipcMain.handle('trashTorrentData', (e, infoHash) => {
    assertMainSender(e)
    const displayName = modules.stateStore?.getSaved().torrents.find(t => t.infoHash === infoHash)?.name
    return require('./data-path').trashTorrentData(infoHash, require('./shell').moveItemToTrash, displayName)
  })

  /**
   * File handlers
   */

  ipcMain.on('setDefaultFileHandler', (e, flag) => {
    const handlers = require('./handlers')

    if (flag) handlers.install()
    else handlers.uninstall()
  })

  /**
   * Auto start on login
   */

  ipcMain.on('setStartup', (e, flag) => {
    const startup = require('./startup')

    if (flag) startup.install()
    else startup.uninstall()
  })

  /**
   * Windows: Main
   */

  const main = windows.main

  ipcMain.on('setAspectRatio', (e, ...args) => main.setAspectRatio(...args))
  ipcMain.on('setBounds', (e, ...args) => main.setBounds(...args))
  ipcMain.on('setProgress', (e, ...args) => main.setProgress(...args))
  ipcMain.on('setTitle', (e, ...args) => main.setTitle(...args))
  ipcMain.on('show', () => main.show())
  ipcMain.on('toggleFullScreen', (e, ...args) => main.toggleFullScreen(...args))
  ipcMain.on('setAllowNav', (e, ...args) => menu.setAllowNav(...args))

  /**
   * Synchronous helpers for the renderer. These replaced @electron/remote:
   * every call site was a sync remote.* lookup, so the handlers are sync too.
   */

  ipcMain.on('grantDroppedFile', (e, filePath) => {
    assertMainSender(e)
    permissions.select([filePath], 'open')
    e.returnValue = filePath
  })

  ipcMain.on('getPath', (e, key) => {
    e.returnValue = typeof key === 'string' ? app.getPath(key) : ''
  })

  ipcMain.on('getWindowInfo', (e) => {
    const win = main.win
    e.returnValue = {
      isVisible: !!win && win.isVisible(),
      isMaximized: !!win && win.isMaximized()
    }
  })

  ipcMain.on('showOpenDialogSync', (e, purpose, defaultPath) => {
    const opts = Object.hasOwn(OPEN_DIALOGS, purpose) && OPEN_DIALOGS[purpose]
    if (!opts) {
      e.returnValue = undefined // same as Cancel
      return
    }
    defaultPath = typeof defaultPath === 'string' && defaultPath ? defaultPath : opts.defaultPath
    e.returnValue = permissions.select(electron.dialog.showOpenDialogSync(main.win, { ...opts, defaultPath }), purpose)
  })

  ipcMain.on('showSaveDialogSync', (e, defaultPath) => {
    e.returnValue = permissions.destination(electron.dialog.showSaveDialogSync(main.win, {
      title: 'Save Torrent File',
      defaultPath: typeof defaultPath === 'string' ? defaultPath : undefined,
      filters: [
        { name: 'Torrent Files', extensions: ['torrent'] },
        { name: 'All Files', extensions: ['*'] }
      ],
      buttonLabel: 'Save'
    }))
  })

  ipcMain.on('openTorrentListContextMenu', (e, info) =>
    require('./torrent-list-context-menu').open(info))

  /**
   * External Media Player
   */

  ipcMain.on('checkForExternalPlayer', () => {
    const externalPlayer = require('./external-player')
    const saved = modules.stateStore && modules.stateStore.getSaved()
    const playerPath = (saved && saved.prefs && saved.prefs.externalPlayerPath) || null

    externalPlayer.checkInstall(playerPath, err => {
      windows.main.send('checkForExternalPlayer', !err)
    })
  })

  ipcMain.on('openExternalPlayer', (e, filePath, mediaURL, title, startTime) => {
    const url = new URL(mediaURL)
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.searchParams.get('token')) {
      throw new TypeError('Invalid external playback URL')
    }
    const externalPlayer = require('./external-player')
    const shortcuts = require('./shortcuts')
    const thumbar = require('./thumbar')

    // Never spawn a renderer-named binary: the process image comes only from
    // the user's configured player path in the authoritative saved state (or
    // null, which falls back to VLC/IINA/mpv auto-detect). The renderer still
    // supplies the media URL, title, and start position as arguments.
    const saved = modules.stateStore && modules.stateStore.getSaved()
    const playerPath = (saved && saved.prefs && saved.prefs.externalPlayerPath) || null
    const safeTitle = typeof title === 'string' ? title : ''
    const start = typeof startTime === 'number' && Number.isFinite(startTime) && startTime > 0
      ? Math.floor(startTime)
      : 0

    menu.togglePlaybackControls(false)
    shortcuts.disable()
    thumbar.disable()
    externalPlayer.spawn(playerPath, mediaURL, safeTitle, saved, start)
  })

  ipcMain.on('quitExternalPlayer', () => {
    const externalPlayer = require('./external-player')
    externalPlayer.kill()
  })

  /**
   * Message passing
   */

  const oldEmit = ipcMain.emit
  ipcMain.emit = (name, e, ...args) => {
    // Relay messages between the main window and the WebTorrent hidden window
    if (name.startsWith('wt-') && !app.isQuitting) {
      if (windows.webtorrent.failed) return
      if (windows.main.win && e.sender === windows.main.win.webContents) {
        try {
          if (name === 'wt-create-torrent') args[1] = permissions.seedOptions(args[1])
          if (name === 'wt-start-torrenting') {
            args[1] = require('./torrent-id')(args[1])
            const saved = modules.stateStore.getSaved()
            const known = permissions.getTorrents().some(t => t.path === args[2])
            if (args[2] !== saved.prefs.downloadPath && !known) permissions.assertSelected(args[2], 'downloadPath')
          }
          // Playing a finished torrent that is switched off: the engine reads its
          // files from disk, at the path recorded for it here, not one the UI names
          if ((name === 'wt-start-server' || name === 'wt-get-audio-metadata') && args[2] != null) {
            const path = require('path')
            const known = permissions.getTorrents().find(t => t.infoHash === args[2])
            if (!known || !known.path || !Array.isArray(known.files) || !permissions.isFinished(known)) {
              throw new Error('Unknown torrent data')
            }
            const root = path.resolve(known.path)
            args[2] = {
              infoHash: known.infoHash,
              name: known.name,
              path: root,
              files: known.files.map(file => {
                const relative = path.relative(root, path.resolve(root, file.path))
                if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
                  throw new Error('Unknown torrent data') // not below its download folder
                }
                return { name: file.name, path: file.path, length: file.length }
              })
            }
          }
        } catch (err) {
          windows.main.send('error', err.message)
          return
        }
      }
      if (windows.webtorrent.win && e.sender === windows.webtorrent.win.webContents) {
        if (['wt-metadata', 'wt-ready', 'wt-done'].includes(name)) {
          permissions.recordTorrent(args[1], name === 'wt-done' && args[1]?.complete === true)
        }
        // Send message to main window
        windows.main.send(name, ...args)
        log('webtorrent: got %s', name)
      } else if (!windows.main.win || e.sender !== windows.main.win.webContents) {
        log('webtorrent: ignored %s from unknown renderer', name)
      } else if (app.ipcReadyWebTorrent) {
        // Send message to webtorrent window
        windows.webtorrent.send(name, ...args)
        log('webtorrent: sent %s', name)
      } else {
        // Queue message for webtorrent window, it hasn't finished loading yet
        messageQueueMainToWebTorrent.push({
          name,
          args
        })
        log('webtorrent: queueing %s', name)
      }
      return
    }

    if (name === 'ipcReadyWebTorrent' || name === 'engineStartupFailed' || name === 'engineShutdownComplete') {
      if (windows.webtorrent.win && e.sender === windows.webtorrent.win.webContents) {
        return oldEmit.call(ipcMain, name, e, ...args)
      }
      log('ignored %s from unknown renderer', name)
      return
    }

    if (!windows.main.win || e.sender !== windows.main.win.webContents) {
      // The engine loads config.js, which asks for the downloads path synchronously
      if (name === 'getPath' && windows.webtorrent.win && e.sender === windows.webtorrent.win.webContents) {
        return oldEmit.call(ipcMain, name, e, ...args)
      }
      log('ignored %s from unknown renderer', name)
      // An unanswered sendSync freezes its renderer (it held the engine 30-38 s)
      e.returnValue = null
      return
    }

    // Emit all other events normally
    try {
      oldEmit.call(ipcMain, name, e, ...args)
    } catch (err) {
      if (e.returnValue === undefined) e.returnValue = null
      windows.main.send('error', err.message)
    }
  }
}
