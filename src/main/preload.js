const { contextBridge, ipcRenderer, webUtils } = require('electron')

const config = ipcRenderer.sendSync('rendererConfig')

function on (channel, listener) {
  const handler = (event, ...args) => listener(...args)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

function once (channel, listener) {
  const handler = (event, ...args) => listener(...args)
  ipcRenderer.once(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

contextBridge.exposeInMainWorld('webtorrent', {
  config,
  app: {
    restartAfterEngineFailure: () => ipcRenderer.send('restartAfterEngineFailure'),
    ready: () => ipcRenderer.send('ipcReady'),
    getWindowInfo: () => ipcRenderer.sendSync('getWindowInfo'),
    onDispatch: callback => on('dispatch', callback),
    onError: callback => on('error', callback),
    onFullscreenChanged: callback => on('fullscreenChanged', callback),
    onLog: callback => on('log', callback),
    onWindowBoundsChanged: callback => on('windowBoundsChanged', callback),
    show: () => ipcRenderer.send('show')
  },
  cast: {
    command: envelope => ipcRenderer.send('wt-cast-command', envelope),
    onEvent: callback => on('wt-cast-event', callback)
  },
  clipboard: {
    readText: () => ipcRenderer.invoke('readClipboardText'),
    writeText: text => ipcRenderer.invoke('writeClipboardText', text)
  },
  dialogs: {
    openFiles: () => ipcRenderer.send('openFiles'),
    openTorrentFile: () => ipcRenderer.send('openTorrentFile'),
    showOpen: (purpose, defaultPath) => ipcRenderer.sendSync('showOpenDialogSync', purpose, defaultPath),
    showSave: defaultPath => ipcRenderer.sendSync('showSaveDialogSync', defaultPath)
  },
  dock: {
    downloadFinished: filePath => ipcRenderer.send('downloadFinished', filePath),
    setBadge: value => ipcRenderer.send('setBadge', value)
  },
  downloads: {
    checkPath: filePath => ipcRenderer.invoke('checkDownloadPath', filePath),
    probe: filePath => ipcRenderer.invoke('probeDownloadPath', filePath)
  },
  externalPlayer: {
    check: filePath => new Promise(resolve => {
      once('checkForExternalPlayer', resolve)
      ipcRenderer.send('checkForExternalPlayer', filePath)
    }),
    open: (filePath, mediaURL, title, startTime) =>
      ipcRenderer.send('openExternalPlayer', filePath, mediaURL, title, startTime),
    openInstallPage: () => ipcRenderer.invoke('openHelpPage', 'vlc'),
    quit: () => ipcRenderer.send('quitExternalPlayer')
  },
  droppedFiles: {
    getPath: file => {
      const filePath = webUtils.getPathForFile(file)
      return filePath ? ipcRenderer.sendSync('grantDroppedFile', filePath) : ''
    }
  },
  folderWatcher: {
    start: () => ipcRenderer.send('startFolderWatcher'),
    stop: () => ipcRenderer.send('stopFolderWatcher')
  },
  handlers: {
    setDefault: enabled => ipcRenderer.send('setDefaultFileHandler', enabled),
    setStartup: enabled => ipcRenderer.send('setStartup', enabled)
  },
  menu: {
    openTorrentContext: info => ipcRenderer.send('openTorrentListContextMenu', info),
    setAllowNavigation: enabled => ipcRenderer.send('setAllowNav', enabled)
  },
  path: {
    basename: value => ipcRenderer.sendSync('rendererPath', 'basename', [value]),
    dirname: value => ipcRenderer.sendSync('rendererPath', 'dirname', [value]),
    extname: value => ipcRenderer.sendSync('rendererPath', 'extname', [value]),
    join: (...parts) => ipcRenderer.sendSync('rendererPath', 'join', parts),
    parse: value => ipcRenderer.sendSync('rendererPath', 'parse', [value]),
    relative: (from, to) => ipcRenderer.sendSync('rendererPath', 'relative', [from, to]),
    sep: ipcRenderer.sendSync('rendererPath', 'sep', [])
  },
  player: {
    close: () => ipcRenderer.send('onPlayerClose'),
    open: () => ipcRenderer.send('onPlayerOpen'),
    pause: () => ipcRenderer.send('onPlayerPause'),
    play: () => ipcRenderer.send('onPlayerPlay'),
    update: (hasNext, hasPrevious) =>
      ipcRenderer.send('onPlayerUpdate', hasNext, hasPrevious)
  },
  shell: {
    openReleasePage: () =>
      ipcRenderer.invoke('openHelpPage', 'releases')
  },
  state: {
    load: () => ipcRenderer.invoke('stateLoad'),
    save: saved => ipcRenderer.invoke('stateSave', saved),
    saveImmediate: (saved, request) => ipcRenderer.invoke('stateSaveImmediate', saved, request)
  },
  subtitles: {
    load: filePaths => ipcRenderer.invoke('loadSubtitles', filePaths)
  },
  torrent: {
    create: (torrentKey, options) => ipcRenderer.send('wt-create-torrent', torrentKey, options),
    checkPath: filePath => ipcRenderer.invoke('torrentPathExists', filePath),
    copyFile: (source, destination) =>
      ipcRenderer.invoke('copyTorrentFile', source, destination),
    deleteMetadata: (torrentFileName, posterFileName) =>
      ipcRenderer.invoke('deleteTorrentMetadata', torrentFileName, posterFileName),
    generatePoster: torrentKey => ipcRenderer.send('wt-generate-torrent-poster', torrentKey),
    // infoHash: for a finished torrent that is switched off, played from disk
    getAudioMetadata: (torrentKey, index, infoHash) =>
      ipcRenderer.send('wt-get-audio-metadata', torrentKey, index, infoHash),
    inspectCreateInput: inputPaths => ipcRenderer.invoke('inspectCreateInput', inputPaths),
    onAudioMetadata: callback => on('wt-audio-metadata', callback),
    onDone: callback => on('wt-done', callback),
    onError: callback => on('wt-error', callback),
    onFileModtimes: callback => on('wt-file-modtimes', callback),
    onFileSaved: callback => on('wt-file-saved', callback),
    onMetadata: callback => on('wt-metadata', callback),
    onPrivateMagnet: callback => on('wt-private-magnet', callback),
    onParsed: callback => on('wt-parsed', callback),
    onPoster: callback => on('wt-poster', callback),
    onProgress: callback => on('wt-progress', callback),
    onServerRunning: callback => on('wt-server-running', callback),
    onUncaughtError: callback => on('wt-uncaught-error', callback),
    onWarning: callback => on('wt-warning', callback),
    onceReady: (infoHash, callback) => once('wt-ready-' + infoHash, callback),
    onceServerRunning: callback => once('wt-server-running', callback),
    trashData: infoHash => ipcRenderer.invoke('trashTorrentData', infoHash),
    openPath: filePath => ipcRenderer.send('openPath', filePath),
    saveFile: torrentKey => ipcRenderer.send('wt-save-torrent-file', torrentKey),
    selectFiles: (torrentKey, selections) =>
      ipcRenderer.send('wt-select-files', torrentKey, selections),
    setGlobalTrackers: trackers => ipcRenderer.send('wt-set-global-trackers', trackers),
    start: (...args) => ipcRenderer.send('wt-start-torrenting', ...args),
    startServer: (torrentKey, requestId, infoHash) => ipcRenderer.send('wt-start-server', torrentKey, requestId, infoHash),
    stop: torrentKey => ipcRenderer.send('wt-stop-torrenting', torrentKey),
    stopServer: keepExternal => ipcRenderer.send('wt-stop-server', keepExternal)
  },
  window: {
    setAspectRatio: ratio => ipcRenderer.send('setAspectRatio', ratio),
    setBounds: (bounds, maximize) => ipcRenderer.send('setBounds', bounds, maximize),
    setProgress: progress => ipcRenderer.send('setProgress', progress),
    setTitle: title => ipcRenderer.send('setTitle', title),
    toggleFullScreen: enabled => ipcRenderer.send('toggleFullScreen', enabled)
  }
})
