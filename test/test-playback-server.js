// Playback server requests: a ready event or server reply for a playback that
// was closed (Back) or replaced must not start a server or mark the new one ready.
const assert = require('node:assert/strict')
const path = require('node:path')
process.env.NODE_ENV = 'test'

const sent = []
const pathChecks = []
const stopped = []
const ready = {}
global.window = {
  webtorrent: {
    path,
    config: { STATIC_PATH: __dirname },
    player: { close () {}, update () {} },
    torrent: {
      startServer: (torrentKey, requestId, infoHash) => sent.push([torrentKey, requestId, infoHash]),
      checkPath: filePath => new Promise(resolve => pathChecks.push([filePath, resolve])),
      stopServer: keepExternal => stopped.push(keepExternal),
      onceReady: (infoHash, callback) => { ready[infoHash] = callback }
    },
    window: { setAspectRatio () {} }
  }
}
const PlaybackController = require('../src/renderer/controllers/playback-controller')
const TorrentController = require('../src/renderer/controllers/torrent-controller')
const State = require('../src/renderer/lib/state')

const a = { infoHash: 'a'.repeat(40), torrentKey: 1, status: 'paused' }
const b = { infoHash: 'b'.repeat(40), torrentKey: 2, status: 'seeding' }
const state = { playing: State.getDefaultPlayState(), saved: { prefs: {}, torrents: [a, b] }, window: {}, externalStreams: {} }
const playback = new PlaybackController(state, {}, () => {}, { cancel () {} })
const torrents = new TorrentController(state)
const reply = (torrent, requestId) => ({ localURL: 'http://127.0.0.1:1/webtorrent/' + torrent.infoHash, filePaths: [], requestId })

// Play paused A, Back, play B: A becoming ready afterwards must not revoke B's server.
playback.startServer(a)
playback.closePlayer()
playback.startServer(b)
ready[a.infoHash]()
assert.deepEqual(sent.map(([key]) => key), [b.torrentKey], 'A ready after Back sends nothing')

// Close A and reopen it: the first playback's late reply must not be used.
a.status = 'seeding'
playback.closePlayer()
playback.startServer(a)
const [, first] = sent.at(-1)
playback.closePlayer()
playback.startServer(a)
const [, second] = sent.at(-1)
torrents.torrentServerRunning(reply(a, first))
assert.equal(state.server, null, 'late reply for the closed playback ignored')
assert.equal(state.playing.isReady, false)
torrents.torrentServerRunning(reply(a, second))
assert.equal(state.server.requestId, second)
assert.equal(state.playing.isReady, true)

// External player waiting for A, Back, play B in the app: B's reply must not open B externally.
const MediaController = require('../src/renderer/controllers/media-controller')
const opened = []
const quit = []
window.webtorrent.externalPlayer = { open: (...args) => opened.push(args), quit: () => quit.push(true) }
window.webtorrent.torrent.onceServerRunning = callback => { serverRunning = callback }
let serverRunning
const media = new MediaController(state)
playback.closePlayer()
playback.startServer(a)
const [, external] = sent.at(-1)
media.openExternalPlayer()
playback.closePlayer()
assert.equal(stopped.at(-1), false, 'Back before external launch revokes the stream')
playback.startServer(b)
const [, internal] = sent.at(-1)
torrents.torrentServerRunning(reply(a, external))
serverRunning()
torrents.torrentServerRunning(reply(b, internal))
serverRunning()
assert.deepEqual(opened, [], 'abandoned external playback opens nothing')

state.playing.fileIndex = 0
state.playing.currentTime = 73.9
state.server = { ...reply(a, 1), filePaths: ['a.mp4?token=kept'], token: 'kept' }
media.openExternalPlayer()
assert.equal(state.playing.externalPlayerOpened, true)
assert.equal(state.playing.externalPlayerToken, 'kept')
assert.equal(opened.at(-1)[3], 73, 'external handoff passes floored playback position')
playback.closePlayer()
assert.equal(stopped.at(-1), true, 'Back after external launch keeps its stream')
assert.equal(Object.keys(state.externalStreams)[0], 'kept', 'and the stop-seeding limit knows its torrent is still streamed')
assert.deepEqual(quit, [], 'Back leaves the external player running')

// Auto-handoff on unsupported media codec when an external player is installed; modal when not.
async function mediaErrorChecks () {
  const settle = () => new Promise(resolve => setImmediate(resolve))
  let urlName = 'player'
  state.location = { url: () => urlName }
  state.modal = null
  state.playing = Object.assign(State.getDefaultPlayState(), {
    type: 'video', location: 'local', infoHash: a.infoHash, fileIndex: 0, jumpToTime: 18.4
  })
  state.server = { ...reply(a, 1), filePaths: ['a.mp4?token=auto'], token: 'auto' }
  const openedBefore = opened.length
  let checkCalls = 0
  window.webtorrent.externalPlayer.check = () => {
    checkCalls++
    return Promise.resolve(true)
  }
  media.mediaError('Audio codec unsupported')
  // Second synchronous mediaError (e.g. both video & audio unsupported) is ignored
  media.mediaError('Video codec unsupported')
  await settle()
  assert.equal(checkCalls, 1, 'duplicate mediaError does not check twice')
  assert.equal(state.modal, null, 'auto-handoff skips unsupported-media modal')
  assert.equal(state.playing.location, 'external')
  assert.equal(state.playing.mediaError, 'Audio codec unsupported')
  assert.equal(opened.length, openedBefore + 1)
  assert.equal(opened.at(-1)[3], 18, 'auto-handoff carries resume jumpToTime')

  // If launch fails later with no modal open, externalPlayerNotFound shows the modal
  media.externalPlayerNotFound()
  assert.equal(state.modal.id, 'unsupported-media-modal')
  assert.equal(state.modal.externalPlayerNotFound, true)
  assert.equal(state.modal.error, 'Audio codec unsupported')

  // Network/read error (autoHandoff = false) shows the modal instead of auto-launching
  state.modal = null
  state.playing = Object.assign(State.getDefaultPlayState(), { type: 'video', location: 'local', infoHash: a.infoHash, fileIndex: 0 })
  window.webtorrent.externalPlayer.check = () => Promise.resolve(true)
  const openedBeforeNetworkErr = opened.length
  media.mediaError('Network error while reading media', false)
  await settle()
  assert.equal(opened.length, openedBeforeNetworkErr, 'network error does not auto-launch external player')
  assert.equal(state.modal.id, 'unsupported-media-modal')
  assert.equal(state.modal.externalPlayerInstalled, true)

  // With no external player installed, mediaError opens the install modal
  state.modal = null
  state.playing = Object.assign(State.getDefaultPlayState(), { type: 'video', location: 'local', infoHash: a.infoHash, fileIndex: 0 })
  window.webtorrent.externalPlayer.check = () => Promise.resolve(false)
  media.mediaError('Video codec unsupported')
  await settle()
  assert.equal(state.modal.id, 'unsupported-media-modal')
  assert.equal(state.modal.externalPlayerInstalled, false)

  // Switching files while check is pending cancels auto-handoff
  state.modal = null
  state.playing = Object.assign(State.getDefaultPlayState(), { type: 'video', location: 'local', infoHash: a.infoHash, fileIndex: 0 })
  let resolveFileCheck
  window.webtorrent.externalPlayer.check = () => new Promise(resolve => { resolveFileCheck = resolve })
  const openedBeforeFileSwitch = opened.length
  media.mediaError('Audio codec unsupported')
  state.playing.fileIndex = 1
  resolveFileCheck(true)
  await settle()
  assert.equal(opened.length, openedBeforeFileSwitch, 'changing file cancels pending auto-handoff')

  // Leaving the player while check is pending cancels auto-handoff
  state.modal = null
  state.playing = Object.assign(State.getDefaultPlayState(), { type: 'video', location: 'local', infoHash: a.infoHash, fileIndex: 0 })
  let resolveCheck
  window.webtorrent.externalPlayer.check = () => new Promise(resolve => { resolveCheck = resolve })
  const openedBeforeCancel = opened.length
  media.mediaError('Audio codec unsupported')
  urlName = 'home'
  resolveCheck(true)
  await settle()
  assert.equal(opened.length, openedBeforeCancel, 'leaving player cancels pending auto-handoff')

  // Retry after a failed launch (revoked server grant) requests a fresh server before opening
  const dispatched = []
  require('../src/renderer/lib/dispatcher').setDispatch(action => dispatched.push(action))
  state.server = null
  state.playing = Object.assign(State.getDefaultPlayState(), {
    type: 'video', location: 'external', infoHash: a.infoHash, fileIndex: 0, externalPlayerRevoked: true
  })
  media.openExternalPlayer()
  assert.deepEqual(dispatched, ['restartPlaybackServer'], 'retry after revoked grant restarts playback server')
  state.server = { ...reply(a, 2), filePaths: ['a.mp4?token=fresh'], token: 'fresh' }
  serverRunning()
  assert.equal(state.playing.externalPlayerToken, 'fresh', 'retried launch uses fresh stream token')
}
// Windows taskbar toolbar buttons map (hasNext, hasPrevious) in the same order as menu.
const thumbarButtons = []
const windowsFile = require.resolve('../src/main/windows')
require.cache[windowsFile] = {
  id: windowsFile,
  filename: windowsFile,
  loaded: true,
  exports: { main: { win: { setThumbarButtons: buttons => thumbarButtons.push(buttons.map(b => b.flags)) } } }
}
const thumbar = require('../src/main/thumbar')
thumbar.enable()
thumbar.onPlayerUpdate(true, false)
assert.deepEqual(thumbarButtons.at(-1), [['disabled'], undefined, ['enabled']])
thumbar.onPlayerUpdate(false, true)
assert.deepEqual(thumbarButtons.at(-1), [['enabled'], undefined, ['disabled']])

// Hover-preview <video> only mounts for hovered local video (never audio or casting).
const Player = require('../build/renderer/pages/player-page')
const { renderToStaticMarkup } = require('react-dom/server')
const previewState = (type, location, previewXCoord) => {
  const playing = Object.assign(State.getDefaultPlayState(), {
    type, location, previewXCoord, infoHash: a.infoHash, fileIndex: 0, fileName: 'a.mp4'
  })
  const summary = { infoHash: a.infoHash, name: 'A', files: [{ name: 'a.mp4', length: 100 }] }
  return {
    playing,
    saved: { torrents: [summary] },
    window: { isFullScreen: false },
    devices: { items: [] },
    server: { localURL: 'http://127.0.0.1:1/webtorrent/' + a.infoHash, filePaths: ['a.mp4?token=t'] },
    getPlayingTorrentSummary: () => summary,
    getPlayingFileSummary: () => summary.files[0],
    getExternalPlayerName: () => 'mpv'
  }
}
global.window.Image = function () {}
global.document = { querySelector: selector => selector === 'body' ? { clientWidth: 800 } : null }
try {
  for (const [type, location] of [['audio', 'local'], ['video', 'chromecast'], ['video', 'local']]) {
    const markup = renderToStaticMarkup(new Player({ state: previewState(type, location, null) }).render())
    assert.equal(markup.includes('id="preview"'), false, `no preview video for ${type}/${location}`)
    assert.equal(markup.includes('open-external'), type === 'video' && location === 'local', `open-external button only for local video (${type}/${location})`)
  }
  const hovered = renderToStaticMarkup(new Player({ state: previewState('video', 'local', 120) }).render())
  assert.ok(hovered.includes('id="preview"'), 'hovered local video mounts preview')
  assert.ok(hovered.includes('aria-label="Open in mpv"'), 'open-external button names configured player')
  assert.ok(hovered.includes('http://127.0.0.1:1/webtorrent/' + a.infoHash + '/a.mp4?token=t'))
} finally {
  delete global.document
  delete global.window.Image
}

// A finished torrent that is switched off plays from its file on disk and stays
// off. If the file is gone it starts, as an unfinished one does.
async function playFromDisk () {
  const started = []
  require('../src/renderer/lib/dispatcher').setDispatch((action, key) => {
    if (action === 'startTorrentingSummary') started.push(key)
  })
  const settle = () => new Promise(resolve => setImmediate(resolve))
  const c = { infoHash: 'c'.repeat(40), torrentKey: 3, status: 'paused', completed: true, path: '/downloads', files: [{ path: 'c.mp4' }] }
  playback.closePlayer()
  playback.startServer(c, 0)
  assert.equal(pathChecks.at(-1)[0], path.join('/downloads', 'c.mp4'))
  pathChecks.at(-1)[1](true)
  await settle()
  assert.deepEqual([sent.at(-1)[0], sent.at(-1)[2]], [c.torrentKey, c.infoHash], 'served from disk')
  assert.deepEqual(started, [], 'the torrent stays off')

  playback.closePlayer()
  playback.startServer(c, 0)
  pathChecks.at(-1)[1](false)
  await settle()
  assert.deepEqual(started, [c.torrentKey], 'file gone: the torrent starts')
  ready[c.infoHash]()
  assert.deepEqual([sent.at(-1)[0], sent.at(-1)[2]], [c.torrentKey, undefined])

  // Back while the file is looked for: nothing is served afterwards.
  const before = sent.length
  playback.closePlayer()
  playback.startServer(c, 0)
  playback.closePlayer()
  pathChecks.at(-1)[1](true)
  await settle()
  assert.equal(sent.length, before)

  // An unfinished one that is off, or a finished one that is on, is streamed as before.
  playback.startServer({ ...c, completed: false }, 0)
  assert.deepEqual(started, [c.torrentKey, c.torrentKey])
  playback.closePlayer()
  playback.startServer({ ...c, status: 'seeding' }, 0)
  assert.deepEqual([sent.at(-1)[0], sent.at(-1)[2]], [c.torrentKey, undefined])

  // Picture in picture: asked of a video that has loaded, left when it is on,
  // and nothing (no error) before the video has loaded or when there is none.
  const calls = []
  const video = { readyState: 0, requestPictureInPicture: () => { calls.push('enter'); return Promise.resolve() } }
  global.document = {
    pictureInPictureEnabled: true,
    pictureInPictureElement: null,
    querySelector: () => video,
    exitPictureInPicture: () => { calls.push('leave'); return Promise.resolve() }
  }
  playback.togglePictureInPicture()
  video.readyState = 4
  playback.togglePictureInPicture()
  global.document.pictureInPictureElement = video
  playback.togglePictureInPicture()
  global.document.querySelector = () => null
  playback.togglePictureInPicture()
  assert.deepEqual(calls, ['enter', 'leave'])
  delete global.document
}

require('./finish')(mediaErrorChecks().then(playFromDisk).then(() => {
  console.log('Playback server regressions passed: ready after Back, late reply, external stream after Back, auto-handoff, thumbar flags, hover preview, external button, play from disk, picture in picture')
}, err => { console.error(err); process.exitCode = 1 }))
