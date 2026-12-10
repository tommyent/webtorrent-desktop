console.time('init')

// Perf optimization: Start asynchronously read on config file before all the
// blocking require() calls below.

const State = require('./lib/state')
State.load(onState)

const createGetter = require('fn-getter')
const debounce = require('debounce')
const dragDrop = require('drag-drop')
const api = require('./lib/api')
const React = require('react')
const { flushSync } = require('react-dom')
const { createRoot } = require('react-dom/client')

const config = require('./lib/config')
const sound = require('./lib/sound')
const TorrentPlayer = require('./lib/torrent-player')
const TorrentSummary = require('./lib/torrent-summary')

// Perf optimization: Needed immediately, so do not lazy load it below
const TorrentListController = require('./controllers/torrent-list-controller')

const App = require('./pages/app')

// Yo-yo pattern: state object lives here and percolates down thru all the views.
// Events come back up from the views via dispatch(...)
require('./lib/dispatcher').setDispatch(dispatch)

// From dispatch(...), events are sent to one of the controllers
let controllers = null

// All state lives in state.js. `state.saved` is read from and written to a file.
// All other state is ephemeral. First we load state.saved then initialize the app.
let state

// Root React component
let app

// Called once when the application loads. (Not once per window.)
// Connects to the torrent networks, sets up the UI and OS integrations like
// the dock icon and drag+drop.
function onState (err, _state) {
  if (err) return onError(err)

  // Make available for easier debugging
  state = window.state = _state
  window.dispatch = dispatch

  delete state.saved.telemetry
  state.previousVolume = state.saved.volume
  sound.init(state)

  // Create controllers
  controllers = {
    media: createGetter(() => {
      const MediaController = require('./controllers/media-controller')
      return new MediaController(state)
    }),
    cast: createGetter(() => {
      const CastController = require('./controllers/cast-controller')
      return new CastController(state, update)
    }),
    playback: createGetter(() => {
      const PlaybackController = require('./controllers/playback-controller')
      return new PlaybackController(state, config, update, controllers.cast())
    }),
    prefs: createGetter(() => {
      const PrefsController = require('./controllers/prefs-controller')
      return new PrefsController(state, config)
    }),
    subtitles: createGetter(() => {
      const SubtitlesController = require('./controllers/subtitles-controller')
      return new SubtitlesController(state)
    }),
    audioTracks: createGetter(() => {
      const AudioTracksController = require('./controllers/audio-tracks-controller')
      return new AudioTracksController(state)
    }),
    torrent: createGetter(() => {
      const TorrentController = require('./controllers/torrent-controller')
      return new TorrentController(state)
    }),
    torrentList: createGetter(() => new TorrentListController(state)),
    folderWatcher: createGetter(() => {
      const FolderWatcherController = require('./controllers/folder-watcher-controller')
      return new FolderWatcherController()
    })
  }

  // Add first page to location history
  state.location.go({
    url: 'home',
    setup: (cb) => {
      state.window.title = config.APP_WINDOW_TITLE
      cb(null)
    }
  })

  // Give global trackers
  setGlobalTrackers()

  // Restart everything we were torrenting last time the app ran
  controllers.torrentList().resumeAtStartup()

  // Initialize the React root
  createRoot(document.querySelector('#body')).render(
    <App state={state} ref={elem => { app = elem }} />
  )

  // Calling update() updates the UI given the current state
  // Do this at least once a second to give every file in every torrentSummary
  // a progress bar and to keep the cursor in sync when playing a video
  setInterval(update, 1000)
  setInterval(() => controllers.torrent().checkpointResumeMaps(), 60 * 1000)
  setInterval(() => controllers.torrentList().stopSeededTorrents(), 5000)

  // Listen for messages from the main process
  setupIpc()

  // Drag and drop files/text to start torrenting or seeding
  dragDrop('body', {
    onDrop: onOpen,
    onDropText: onOpen
  })

  // ...same thing if you paste a torrent
  document.addEventListener('paste', onPaste)

  // Add YouTube style hotkey shortcuts
  window.addEventListener('keydown', onKeydown)

  const debouncedFullscreenToggle = debounce(() => {
    dispatch('toggleFullScreen')
  }, 1000, true)

  document.addEventListener('wheel', event => {
    // ctrlKey detects pinch to zoom, http://crbug.com/289887
    if (event.ctrlKey) {
      event.preventDefault()
      debouncedFullscreenToggle()
    }
  })

  // ...focus and blur. Needed to show correct dock icon text ('badge') in OSX
  window.addEventListener('focus', onFocus)
  window.addEventListener('blur', onBlur)

  if (api.app.getWindowInfo().isVisible) {
    sound.play('STARTUP')
  }

  // To keep app startup fast, some code is delayed.
  window.setTimeout(delayedInit, config.DELAYED_INIT)

  // Done! Ideally we want to get here < 500ms after the user clicks the app
  console.timeEnd('init')
}

// Runs a few seconds after the app loads, to avoid slowing down startup time
function delayedInit () {
  // Warn if the download dir is gone, eg b/c an external drive is unplugged
  checkDownloadPath()

  // Tell a download folder that stopped answering from a torrent that is slow to start
  setInterval(() => controllers.torrent().checkFolders().catch(console.error), 5000)

  // ...window visibility state.
  document.addEventListener('webkitvisibilitychange', onVisibilityChange)
  // Redraw the player's picture-in-picture button when the small window opens or closes
  document.addEventListener('enterpictureinpicture', () => update())
  document.addEventListener('leavepictureinpicture', () => update())
  onVisibilityChange()

  controllers.cast().scan(true)
}

// React loop:
// 1. update() - recompute the virtual DOM, diff, apply to the real DOM
// 2. event - might be a click or other DOM event, or something external
// 3. dispatch - the event handler calls dispatch(), main.js sends it to a controller
// 4. controller - the controller handles the event, changing the state object
function update () {
  // createRoot renders asynchronously, so the App ref may not be set yet
  if (!app) return
  controllers.playback().showOrHidePlayerControls()
  // The whole app is an imperative render pump: every caller assumes the DOM
  // reflects state by the time update() returns, as it did on React <= 17.
  // flushSync preserves that contract under React 18+ concurrent roots.
  flushSync(() => app.setState(state))
  updateElectron()
}

// Some state changes can't be reflected in the DOM, instead we have to
// tell the main process to update the window or OS integrations
function updateElectron () {
  if (state.window.title !== state.prev.title) {
    state.prev.title = state.window.title
    api.window.setTitle(state.window.title)
  }
  state.dock.progress = state.engineStopped ? -1 : TorrentSummary.getDockProgress(state.saved.torrents)
  if (state.dock.progress.toFixed(2) !== state.prev.progress.toFixed(2)) {
    state.prev.progress = state.dock.progress
    api.window.setProgress(state.dock.progress)
  }
  if (state.dock.badge !== state.prev.badge) {
    state.prev.badge = state.dock.badge
    api.dock.setBadge(state.dock.badge || 0)
  }
}

const dispatchHandlers = {
  engineStopped: () => {
    state.engineStopped = true
    state.engineStoppedAt = Date.now()
    state.modal = null
    if (state.playing.location === 'external') api.externalPlayer.quit()
    state.externalStreams = {}
    state.playing = State.getDefaultPlayState()
    api.player.close()
  },
  restartAfterEngineFailure: () => api.app.restartAfterEngineFailure(),
  // Torrent list: creating, deleting, selecting torrents
  openTorrentFile: () => api.dialogs.openTorrentFile(),
  openFiles: () => api.dialogs.openFiles(), /* shows the open file dialog */
  openTorrentAddress: () => { state.modal = { id: 'open-torrent-address-modal' } },

  addTorrent: (torrentId) => controllers.torrentList().addTorrent(torrentId),
  showCreateTorrent: (paths) => controllers.torrentList().showCreateTorrent(paths),
  createTorrent: (options) => controllers.torrentList().createTorrent(options),
  toggleTorrent: (infoHash) => controllers.torrentList().toggleTorrent(infoHash),
  pauseAllTorrents: () => controllers.torrentList().pauseAllTorrents(),
  resumeAllTorrents: () => controllers.torrentList().resumeAllTorrents(),
  toggleTorrentFile: (infoHash, index) =>
    controllers.torrentList().toggleTorrentFile(infoHash, index),
  confirmDeleteTorrent: (infoHash, deleteData) =>
    controllers.torrentList().confirmDeleteTorrent(infoHash, deleteData),
  confirmRenameTorrent: (infoHash) =>
    controllers.torrentList().confirmRenameTorrent(infoHash),
  renameTorrent: (infoHash, name) =>
    controllers.torrentList().renameTorrent(infoHash, name),
  deleteTorrent: (infoHash, deleteData) =>
    controllers.torrentList().deleteTorrent(infoHash, deleteData),
  toggleRemovalSelection: (torrentKey, range) =>
    controllers.torrentList().toggleRemovalSelection(torrentKey, range),
  selectAllForRemoval: () => controllers.torrentList().selectAllForRemoval(),
  search: query => { state.search = query },
  focusSearch,
  confirmRemoveSelected: () =>
    controllers.torrentList().confirmRemoveSelected(),
  deleteTorrents: (torrentKeys, deleteData) =>
    controllers.torrentList().deleteTorrents(torrentKeys, deleteData),
  openTorrentListContextMenu: () => onPaste(),
  confirmDeleteAllTorrents: (deleteData) =>
    controllers.torrentList().confirmDeleteAllTorrents(deleteData),
  deleteAllTorrents: (deleteData) =>
    controllers.torrentList().deleteAllTorrents(deleteData),
  toggleSelectTorrent: (infoHash) =>
    controllers.torrentList().toggleSelectTorrent(infoHash),
  openTorrentContextMenu: (infoHash) =>
    controllers.torrentList().openTorrentContextMenu(infoHash),
  startTorrentingSummary: (torrentKey) =>
    controllers.torrentList().startTorrentingSummary(torrentKey),
  saveTorrentFileAs: (torrentKey) =>
    controllers.torrentList().saveTorrentFileAs(torrentKey),
  prioritizeTorrent: (infoHash) => controllers.torrentList().prioritizeTorrent(infoHash),
  resumePausedTorrents: () => controllers.torrentList().resumePausedTorrents(),

  // Playback
  playFile: (infoHash, index) => controllers.playback().playFile(infoHash, index),
  playPause: () => controllers.playback().playPause(),
  togglePictureInPicture: () => controllers.playback().togglePictureInPicture(),
  nextTrack: () => controllers.playback().nextTrack(),
  previousTrack: () => controllers.playback().previousTrack(),
  skip: (time) => controllers.playback().skip(time),
  skipTo: (time) => controllers.playback().skipTo(time),
  preview: (x) => controllers.playback().preview(x),
  clearPreview: () => controllers.playback().clearPreview(),
  changePlaybackRate: (dir) => controllers.playback().changePlaybackRate(dir),
  changeVolume: (delta) => controllers.playback().changeVolume(delta),
  setVolume: (vol) => controllers.playback().setVolume(vol),
  openPath: (infoHash, index) => controllers.playback().openPath(infoHash, index),

  // Subtitles
  openSubtitles: () => controllers.subtitles().openSubtitles(),
  selectSubtitle: (index) => controllers.subtitles().selectSubtitle(index),
  toggleSubtitlesMenu: () => controllers.subtitles().toggleSubtitlesMenu(),
  checkForSubtitles: () => controllers.subtitles().checkForSubtitles(),
  addSubtitles: (files, autoSelect) => controllers.subtitles().addSubtitles(files, autoSelect),

  // Audio Tracks
  selectAudioTrack: (index) => controllers.audioTracks().selectAudioTrack(index),
  toggleAudioTracksMenu: () => controllers.audioTracks().toggleAudioTracksMenu(),

  // Local media: <video>, <audio>, external players
  mediaStalled: () => controllers.media().mediaStalled(),
  mediaError: (err, autoHandoff) => controllers.media().mediaError(err, autoHandoff),
  mediaTimeUpdate: () => controllers.media().mediaTimeUpdate(),
  mediaMouseMoved: () => controllers.media().mediaMouseMoved(),
  mediaControlsMouseEnter: () => controllers.media().controlsMouseEnter(),
  mediaControlsMouseLeave: () => controllers.media().controlsMouseLeave(),
  openExternalPlayer: () => controllers.media().openExternalPlayer(),
  restartPlaybackServer: () => {
    const torrent = state.getPlayingTorrentSummary()
    if (torrent) controllers.playback().startServer(torrent, state.playing.fileIndex)
  },
  externalPlayerNotFound: () => controllers.media().externalPlayerNotFound(),
  externalPlayerModalClosed: token => {
    if (state.playing.location === 'external' && state.playing.externalPlayerToken === token) state.modal = null
  },
  externalStreamEnded: token => { delete state.externalStreams[token] },
  externalPlayerExited: (token, code) => {
    delete state.externalStreams[token]
    if (state.playing.location !== 'external' || state.playing.externalPlayerToken !== token) return
    if (code === 0) backToList()
    else {
      state.server = null
      state.playing.externalPlayerOpened = false
      state.playing.externalPlayerRevoked = true
      controllers.media().externalPlayerNotFound()
    }
  },

  // Remote casting: Chromecast, Airplay, etc
  toggleCastMenu: (deviceType) => controllers.cast().toggleMenu(deviceType),
  selectCastDevice: (index) => controllers.cast().selectDevice(index),
  stopCasting: () => controllers.cast().stop(),

  // Preferences screen
  preferences: () => controllers.prefs().show(),
  updatePreferences: (key, value) => controllers.prefs().update(key, value),
  checkDownloadPath,
  updateGlobalTrackers: (trackers) => setGlobalTrackers(trackers),
  startFolderWatcher: () => controllers.folderWatcher().start(),
  stopFolderWatcher: () => controllers.folderWatcher().stop(),

  // Navigation between screens (back, forward, ESC, etc)
  exitModal: () => { state.modal = null },
  backToList,
  escapeBack,
  back: () => state.location.back(),
  forward: () => state.location.forward(),
  cancel: () => state.location.cancel(),

  // Controlling the window
  setDimensions,
  toggleFullScreen: (setTo) => api.window.toggleFullScreen(setTo),
  setTitle: (title) => { state.window.title = title },
  resetTitle: () => { state.window.title = config.APP_WINDOW_TITLE },

  // Everything else
  onOpen,
  error: onError,
  dismissErrors: () => {
    state.errors = []
    state.errorsCopied = null
    document.querySelector('.header button:not(:disabled)')?.focus()
  },
  copyErrors: () => {
    const text = state.errors.map(error => error.message).join('\n\n')
    api.clipboard.writeText(text)
      .then(() => { state.errorsCopied = text; update() })
      .catch(onError)
  },
  uncaughtError: (proc, err) => console.error(proc, err),
  updateAvailable: (version) => { state.updateAvailable = version },
  openReleasePage: () => api.shell.openReleasePage().catch(onError),
  stateSave: () => State.save(state),
  stateSaveImmediate: request => State.saveImmediate(state, request),
  update: () => {} // No-op, just trigger an update
}

// Events from the UI never modify state directly. Instead they call dispatch()
function dispatch (action, ...args) {
  if (state.engineStopped && !['engineStopped', 'restartAfterEngineFailure', 'stateSave', 'stateSaveImmediate', 'error', 'update'].includes(action)) return
  // Log dispatch calls, for debugging, but don't spam
  if (!['mediaMouseMoved', 'mediaTimeUpdate', 'update'].includes(action)) {
    console.log('dispatch: %s %o', action, args)
  }

  const handler = dispatchHandlers[action]
  if (handler) handler(...args)
  else console.error('Missing dispatch handler: ' + action)

  // Update the virtual DOM, unless it's just a mouse move event
  if (action !== 'mediaMouseMoved' ||
      controllers.playback().showOrHidePlayerControls()) {
    update()
  }
}

// Listen to events from the main and webtorrent processes
function setupIpc () {
  api.app.onLog((...args) => console.log(...args))
  api.app.onError((...args) => console.error(...args))
  api.app.onDispatch((...args) => dispatch(...args))
  api.app.onFullscreenChanged(onFullscreenChanged)
  api.app.onWindowBoundsChanged(onWindowBoundsChanged)

  const tc = controllers.torrent()
  api.torrent.onParsed((...args) => tc.torrentParsed(...args))
  api.torrent.onMetadata((...args) => tc.torrentMetadata(...args))
  api.torrent.onPrivateMagnet((...args) => tc.torrentPrivateMagnet(...args))
  api.torrent.onDone((...args) => tc.torrentDone(...args))
  api.torrent.onDone(() => controllers.torrentList().resumePausedTorrents())
  api.torrent.onWarning((...args) => tc.torrentWarning(...args))
  api.torrent.onError((...args) => tc.torrentError(...args))
  api.torrent.onProgress((...args) => tc.torrentProgress(...args))
  api.torrent.onFileModtimes((...args) => tc.torrentFileModtimes(...args))
  api.torrent.onFileSaved((...args) => tc.torrentFileSaved(...args))
  api.torrent.onPoster((...args) => tc.torrentPosterSaved(...args))
  api.torrent.onAudioMetadata((...args) => tc.torrentAudioMetadata(...args))
  api.torrent.onServerRunning((...args) => tc.torrentServerRunning(...args))
  api.cast.onEvent(envelope => controllers.cast().onEvent(envelope))
  api.torrent.onUncaughtError(err => console.error('webtorrent', err))

  api.app.ready()
}

// Quits any modal popovers and returns to the torrent list screen
function backToList () {
  // Exit any modals and screens with a back button
  state.modal = null
  state.location.backToFirst(() => {
    // If we were already on the torrent list, scroll to the top
    const contentTag = document.querySelector('.content')
    if (contentTag) contentTag.scrollTop = 0
  })
}

// Quits modals, full screen, or goes back. Happens when the user hits ESC
function escapeBack () {
  if (state.modal) {
    dispatch('exitModal')
  } else if (state.window.isFullScreen) {
    dispatch('toggleFullScreen')
  } else if (!leaveSearch()) {
    dispatch('back')
  }
}

// Puts the cursor in the list's search field. False when the field isn't in reach.
function focusSearch () {
  const field = !state.modal && document.querySelector('.torrent-search input')
  if (!field) return false
  field.focus()
  field.select()
  return true
}

// Esc clears the search and leaves its field. False when there was nothing to leave.
function leaveSearch () {
  const field = document.querySelector('.torrent-search input')
  if (!field || (!state.search && document.activeElement !== field)) return false
  state.search = ''
  field.blur()
  return true
}

function setGlobalTrackers () {
  controllers.torrentList().setGlobalTrackers(state.getGlobalTrackers())
}

// Set window dimensions to match video dimensions or fill the screen
function setDimensions (dimensions) {
  // Don't modify the window size if it's already maximized
  if (api.app.getWindowInfo().isMaximized) {
    state.window.bounds = null
    return
  }

  // Save the bounds of the window for later. See restoreBounds()
  state.window.bounds = {
    x: window.screenX,
    y: window.screenY,
    width: window.outerWidth,
    height: window.outerHeight
  }

  // Limit window size to screen size
  const screenWidth = window.screen.width
  const screenHeight = window.screen.height
  const aspectRatio = dimensions.width / dimensions.height
  const scaleFactor = Math.min(
    Math.min(screenWidth / dimensions.width, 1),
    Math.min(screenHeight / dimensions.height, 1)
  )
  const width = Math.max(
    Math.floor(dimensions.width * scaleFactor),
    config.WINDOW_MIN_WIDTH
  )
  const height = Math.max(
    Math.floor(dimensions.height * scaleFactor),
    config.WINDOW_MIN_HEIGHT
  )

  api.window.setAspectRatio(aspectRatio)
  api.window.setBounds({ contentBounds: true, x: null, y: null, width, height })
  state.playing.aspectRatio = aspectRatio
}

// Called when the user adds files (.torrent, files to seed, subtitles) to the app
// via any method (drag-drop, drag to app icon, command line)
function onOpen (files) {
  if (state.engineStopped) return
  if (!Array.isArray(files)) files = [files]

  // File API seems to transform "magnet:?foo" in "magnet:///?foo"
  // this is a sanitization
  files = files.map(file => typeof file === 'string'
    ? file.replace(/^magnet:\/+\?/i, 'magnet:?')
    : api.droppedFiles.getPath(file))

  const url = state.location.url()
  const allTorrents = files.every(TorrentPlayer.isTorrent)
  const allSubtitles = files.every(controllers.subtitles().isSubtitle)

  if (allTorrents) {
    // All .torrent files? Add them (addTorrent goes to the home screen, unless a video is playing)
    files.forEach((file) => controllers.torrentList().addTorrent(file))
  } else if (url === 'player' && allSubtitles) {
    // Drop subtitles onto a playing video: add subtitles
    controllers.subtitles().addSubtitles(files, true)
  } else if (url === 'home') {
    // Drop files onto home screen: show Create Torrent
    state.modal = null
    controllers.torrentList().showCreateTorrent(files)
  } else {
    // Drop files onto any other screen: show error
    return onError('Please go back to the torrent list before creating a new torrent.')
  }

  update()
}

function onError (err) {
  console.error(err.stack || err)
  sound.play('ERROR')
  state.errors.push({
    time: new Date().getTime(),
    message: err.message || err
  })

  update()
}

const editableHtmlTags = new Set(['input', 'textarea'])

async function onPaste (e) {
  if (state.engineStopped) return
  if (e && editableHtmlTags.has(e.target.tagName.toLowerCase())) return
  dispatch('addTorrent', await api.clipboard.readText())

  update()
}

function onKeydown (e) {
  // prevent event fire on user input elements
  if (editableHtmlTags.has(e.target.tagName.toLowerCase())) return

  const key = e.key

  if (key === 'ArrowLeft') {
    dispatch('skip', -5)
  } else if (key === 'ArrowRight') {
    dispatch('skip', 5)
  } else if (key === 'ArrowUp') {
    dispatch('changeVolume', 0.1)
  } else if (key === 'ArrowDown') {
    dispatch('changeVolume', -0.1)
  } else if (key === 'j') {
    dispatch('skip', -10)
  } else if (key === 'l') {
    dispatch('skip', 10)
  } else if (key === 'k') {
    dispatch('playPause')
  } else if (key === '>') {
    dispatch('changePlaybackRate', 1)
  } else if (key === '<') {
    dispatch('changePlaybackRate', -1)
  } else if (key === 'f' && !e.ctrlKey && !e.metaKey) { // not the menu's Search Torrents shortcut
    dispatch('toggleFullScreen')
  } else if (key === 'i' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    dispatch('togglePictureInPicture')
  } else if (key === '/') {
    if (focusSearch()) e.preventDefault() // or the field would get the slash
  }

  update()
}

function onFocus (e) {
  state.window.isFocused = true
  state.dock.badge = 0
  update()
}

function onBlur () {
  state.window.isFocused = false
  update()
}

function onVisibilityChange () {
  state.window.isVisible = !document.hidden
}

function onFullscreenChanged (isFullScreen) {
  state.window.isFullScreen = isFullScreen
  if (!isFullScreen) {
    // Aspect ratio gets reset in fullscreen mode, so restore it (Mac)
    api.window.setAspectRatio(state.playing.aspectRatio)
  }

  update()
}

function onWindowBoundsChanged (newBounds) {
  if (state.location.url() !== 'player') {
    state.saved.bounds = newBounds
    dispatch('stateSave')
  }
}

function checkDownloadPath () {
  api.downloads.checkPath(state.saved.prefs.downloadPath)
    .then(exists => {
      state.downloadPathStatus = exists ? 'ok' : 'missing'
    })
    .catch(err => {
      state.downloadPathStatus = 'missing'
      console.error(err)
    })
}
