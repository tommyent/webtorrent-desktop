// Torrent list actions: the start/pause switch, and removing the rows checked
// for removal from the header's Remove button.
const assert = require('node:assert/strict')
const path = require('node:path')
process.env.NODE_ENV = 'test'

const calls = []
const pathChecks = []
const checked = []
const dispatched = []
global.window = {
  webtorrent: {
    path,
    config: { STATIC_PATH: __dirname, TORRENT_PATH: '/torrents' },
    torrent: {
      start: torrentKey => calls.push(['start', torrentKey]),
      stop: torrentKey => calls.push(['stop', torrentKey]),
      checkPath: checkedPath => new Promise(resolve => { checked.push(checkedPath); pathChecks.push(resolve) }),
      deleteMetadata: async () => {},
      trashData: async infoHash => { if (infoHash === 'b'.repeat(40)) throw new Error('could not trash') }
    }
  }
}
const { setDispatch } = require('../src/renderer/lib/dispatcher')
const TorrentListController = require('../src/renderer/controllers/torrent-list-controller')

const errors = []
setDispatch((action, ...args) => {
  dispatched.push(action)
  if (action === 'error') errors.push(args[0])
})
const settle = () => new Promise(resolve => setImmediate(resolve))

async function main () {
  const row = (key, letter) => ({
    torrentKey: key,
    infoHash: letter.repeat(40),
    name: letter,
    status: 'paused',
    path: '/downloads',
    files: [{ path: letter + '.mp4' }],
    torrentFileName: letter + '.torrent'
  })
  const state = {
    saved: { prefs: {}, torrents: [row(1, 'a'), row(2, 'b'), { torrentKey: 3, status: 'new', name: 'unparsed' }] },
    removalSelection: [],
    playing: { infoHash: null },
    location: { url: () => 'home', clearForward () {} }
  }
  const list = new TorrentListController(state)
  const a = state.saved.torrents[0]

  // Switched on, then off while its folder is checked: no start is sent afterwards.
  list.toggleTorrent(1)
  assert.equal(a.status, 'new', 'shows as on right away')
  list.toggleTorrent(1)
  pathChecks.shift()(true)
  await settle()
  assert.deepEqual(calls, [['stop', 1]])
  assert.equal(a.status, 'paused')

  // On, off, on: only the latest start goes out.
  calls.length = 0
  list.toggleTorrent(1)
  list.toggleTorrent(1)
  list.toggleTorrent(1)
  pathChecks.shift()(true)
  pathChecks.shift()(true)
  await settle()
  assert.deepEqual(calls, [['stop', 1], ['start', 1]])

  // Pause All includes a torrent that is still starting.
  calls.length = 0
  list.pauseAllTorrents()
  assert.deepEqual(calls, [['stop', 1], ['stop', 3]])
  assert.equal(a.status, 'paused')

  // Pause All or Remove while the folder is checked: no start afterwards either.
  calls.length = 0
  list.toggleTorrent(1)
  list.pauseAllTorrents()
  pathChecks.shift()(true)
  await settle()
  assert.deepEqual(calls, [['stop', 1]], 'Pause All cancels a pending start')
  const b = state.saved.torrents[1]
  list.toggleTorrent(2)
  const removing = list.deleteTorrent(2, false)
  pathChecks.shift()(true)
  await removing
  await settle()
  assert(!calls.some(([action, key]) => action === 'start' && key === 2), 'Remove cancels a pending start')
  state.saved.torrents.splice(1, 0, Object.assign(b, { status: 'paused' }))

  // A missing folder turns the switch back off. An unfinished torrent may have no
  // files yet, so only its download folder is checked; a background resume never
  // closes the player of another torrent.
  list.toggleTorrent(1)
  assert.equal(checked.at(-1), '/downloads', 'unfinished: download folder')
  pathChecks.shift()(false)
  await settle()
  assert.equal(a.status, 'paused')
  assert.equal(a.error, 'path-missing')
  assert(!dispatched.includes('backToList'), 'player left alone')

  // The folder is back: switching the torrent on clears the error, without a restart.
  calls.length = 0
  list.toggleTorrent(1)
  pathChecks.shift()(true)
  await settle()
  assert.equal(a.error, undefined, 'error cleared once the path is back')
  assert.deepEqual(calls, [['start', 1]])
  list.toggleTorrent(1)

  // A completed torrent's own file must still be there; if it's the one playing, leave the player.
  a.completed = true
  state.playing.infoHash = a.infoHash
  list.toggleTorrent(1)
  assert.equal(checked.at(-1), path.join('/downloads', 'a.mp4'), 'completed: its file')
  pathChecks.shift()(false)
  await settle()
  assert(dispatched.includes('backToList'))
  Object.assign(state.playing, { infoHash: null })
  delete a.completed
  delete a.error

  // Check rows, including one that hasn't loaded yet, and remove them with their data.
  for (const key of [1, 2, 3]) list.toggleRemovalSelection(key)
  list.toggleRemovalSelection(3)
  list.toggleRemovalSelection(3)
  assert.deepEqual(state.removalSelection, [1, 2, 3])
  list.confirmRemoveSelected()
  assert.deepEqual(state.modal, { id: 'remove-torrent-modal', torrentKeys: [1, 2, 3], deleteData: false })
  await list.deleteTorrents(state.modal.torrentKeys, true)
  assert.deepEqual(state.saved.torrents.map(t => t.torrentKey), [2], 'a failed removal stays listed')
  assert.deepEqual(state.removalSelection, [2], 'and stays checked')
  assert.equal(errors.length, 1)

  // Cancelling permanent deletion keeps the row, selection and metadata, and
  // stops the batch before any other torrent is removed.
  b.status = 'seeding'
  const kept = row(4, 'c')
  state.saved.torrents.push(kept)
  const metadata = []
  window.webtorrent.torrent.deleteMetadata = async (...args) => metadata.push(args)
  window.webtorrent.torrent.trashData = async () => false
  await list.deleteTorrents([2, 4], true)
  assert.deepEqual(state.saved.torrents, [b, kept])
  assert.deepEqual(state.removalSelection, [2])
  assert.deepEqual(metadata, [], 'metadata is kept when data removal is cancelled')
  assert.equal(b.status, 'paused', 'cancelled removal leaves a stopped torrent paused')
  assert.equal(kept.status, 'paused')
  assert.equal(errors.length, 1, 'cancellation is not an error')
  b.status = kept.status = 'seeding'
  await list.deleteAllTorrents(true)
  assert.deepEqual(state.saved.torrents, [b, kept], 'Cancel also stops Remove All')
  assert.equal(b.status, 'paused')
  assert.equal(kept.status, 'seeding', 'later torrents keep running')
  assert.deepEqual(metadata, [])
  state.saved.torrents.pop()

  // Pressing Remove again with rows already gone doesn't throw.
  await list.deleteTorrents([1, 2, 3], false)
  assert.deepEqual(state.saved.torrents, [])
  assert.deepEqual(state.removalSelection, [])

  // A row switched off before the engine parsed it restarts with what was added.
  const TorrentController = require('../src/renderer/controllers/torrent-controller')
  const { getRemovalSelection } = require('../src/renderer/lib/torrent-summary')
  const torrents = new TorrentController(state)
  Object.assign(state, { nextTorrentKey: 10 })
  state.saved.prefs.downloadPath = '/downloads'
  const permissions = require('../src/main/file-permissions')
  permissions.initialize(state.saved)
  const hash = 'd'.repeat(40)
  const magnet = 'magnet:?xt=urn:btih:' + hash + '&dn=D'
  const started = []
  window.webtorrent.torrent.start = (torrentKey, torrentId, downloadPath) => started.push([torrentKey, torrentId, downloadPath])
  list.addTorrent(magnet)
  list.toggleTorrent(10)
  list.toggleTorrent(10)
  assert.deepEqual(started, [[10, magnet, '/downloads'], [10, magnet, '/downloads']])
  torrents.torrentParsed(10, hash, magnet)
  assert.equal(state.saved.torrents[0].addedTorrentId, undefined, 'parsed rows keep no copy of the input')
  permissions.validateSaved(state.saved)

  // Checked rows that leave the list another way don't keep "Remove (1)" up.
  list.addTorrent(magnet)
  list.toggleRemovalSelection(11)
  torrents.torrentParsed(11, hash, magnet)
  assert.deepEqual(getRemovalSelection(state), [], 'rejected duplicate')
  list.addTorrent(magnet.replace(hash, 'e'.repeat(40)))
  list.toggleRemovalSelection(12)
  torrents.torrentPrivateMagnet(12)
  assert.deepEqual(getRemovalSelection(state), [], 'private magnet stopped')
  list.toggleRemovalSelection(10)
  list.confirmRemoveSelected()
  assert.deepEqual(state.modal.torrentKeys, [10], 'only rows still listed')

  // Fast resume: an unfinished torrent restarts with its piece map, but only one
  // taken after verification; saving keeps it for unfinished torrents only.
  const resumes = []
  window.webtorrent.torrent.start = (...args) => resumes.push(args[5])
  const r = state.saved.torrents.find(t => t.torrentKey === 10)
  Object.assign(r, { status: 'paused', bitfield: 'c2F2ZWQ=', progress: { ready: true, bitfield: { buffer: new Uint8Array([0xf0, 0x01]) } } })
  delete r.path
  list.toggleTorrent(10)
  r.status = 'paused'
  r.progress.ready = false
  list.toggleTorrent(10)
  assert.deepEqual(resumes, ['8AE=', 'c2F2ZWQ='], 'live map once verified, else the saved one')
  const State = require('../src/renderer/lib/state')
  let written
  window.webtorrent.state = { saveImmediate: copy => { written = copy; return Promise.resolve() } }
  r.progress.ready = true
  State.saveImmediate(state)
  assert.equal(written.torrents.find(t => t.infoHash === hash).bitfield, '8AE=')
  r.completed = true
  State.saveImmediate(state)
  assert.equal(written.torrents.find(t => t.infoHash === hash).bitfield, undefined, 'finished torrents keep no map')

  // A torrent that finishes without a poster gets another try.
  const posters = []
  window.webtorrent.torrent.generatePoster = torrentKey => posters.push(torrentKey)
  delete r.posterFileName
  torrents.torrentDone(10, { bytesReceived: 0 })
  r.posterFileName = 'p.jpg'
  torrents.torrentDone(10, { bytesReceived: 0 })
  assert.deepEqual(posters, [10])

  // Checkpoints use write-confirmed pieces even when received bytes stay flat and IPC goes quiet.
  const unfinished = { torrentKey: 20, infoHash: 'f'.repeat(40), status: 'downloading', completed: false }
  const mapState = { saved: { torrents: [unfinished] }, dock: {} }
  const saver = new TorrentController(mapState)
  const saves = () => dispatched.filter(action => action === 'stateSave').length
  const progress = (torrentKey, bits) => ({ torrentKey, ready: true, done: false, downloaded: 8192, bitfield: { buffer: [bits] } })
  const before = saves()
  saver.torrentProgress({ torrents: [progress(20, 1)] })
  assert.equal(saves(), before, 'progress events alone do not trigger a periodic save')
  saver.checkpointResumeMaps()
  assert.equal(saves(), before + 1)
  saver.torrentProgress({ torrents: [progress(20, 3)] })
  assert.equal(saves(), before + 1)
  saver.checkpointResumeMaps()
  assert.equal(saves(), before + 2, 'newly written pieces saved without another progress event')
  saver.checkpointResumeMaps()
  assert.equal(saves(), before + 2, 'unchanged maps do not cause another save')

  mapState.saved.torrents.push({ torrentKey: 21, completed: false }, { torrentKey: 22, completed: true })
  saver.torrentProgress({
    torrents: [
      progress(20, 3), { ...progress(21, 1), ready: false }, { ...progress(22, 1), done: true }
    ]
  })
  saver.checkpointResumeMaps()
  assert.equal(saves(), before + 2, 'unverified and complete torrents are excluded')
  mapState.saved.torrents.shift()
  saver.torrentProgress({ torrents: [{ ...progress(21, 3), selectedDone: true }] })
  saver.checkpointResumeMaps()
  assert.equal(saves(), before + 3, 'equal piece counts in a different, partially selected torrent are saved')

  // Bundled torrents have trusted file metadata but no download folder until
  // the engine reports it. Starting one must still allow preferences to save.
  const bundled = { torrentKey: 30, infoHash: '9'.repeat(40), status: 'paused', files: [{ path: 'example.mp4' }] }
  const bundledState = { saved: { prefs: { downloadPath: '/downloads' }, torrents: [bundled] } }
  permissions.initialize(bundledState.saved)
  window.webtorrent.torrent.start = (key, id, downloadPath) => assert.equal(downloadPath, '/downloads')
  new TorrentListController(bundledState).toggleTorrent(30)
  permissions.validateSaved(bundledState.saved)

  const engineMetadata = { ...bundled, path: '/downloads' }
  permissions.recordTorrent(engineMetadata)
  permissions.validateSaved(bundledState.saved)
  assert.equal(bundled.path, engineMetadata.path, 'a save sent before metadata uses the engine download path')
  const pending = { infoHash: bundled.infoHash }
  const validate = torrent => permissions.validateSaved({ ...bundledState.saved, torrents: [torrent] })
  validate(pending)
  assert.deepEqual(pending.files, engineMetadata.files, 'new torrent metadata survives an earlier save')
  assert.throws(() => validate({ ...pending, path: '/other' }), /paths cannot be changed/)
  assert.throws(() => validate({ ...pending, files: [{ path: 'other' }] }), /paths cannot be changed/)

  // Only the engine says a download finished, which is what lets its files be
  // played from disk: a save from the UI can't mark one finished.
  assert(!permissions.isFinished(engineMetadata))
  const forged = { ...pending, completed: true }
  validate(forged)
  assert.equal(forged.completed, false)
  permissions.recordTorrent(engineMetadata)
  assert(!permissions.isFinished(engineMetadata), 'metadata alone is not done')
  permissions.recordTorrent(engineMetadata, true)
  const done = { ...pending, completed: true }
  validate(done)
  assert(permissions.isFinished(engineMetadata) && done.completed)
  assert(!permissions.isFinished({ ...engineMetadata, path: '/elsewhere' }), 're-added into another folder: not verified there')
  // At launch: what the saved list says, as older versions wrote it too
  const atLaunch = [{ completed: true }, { status: 'paused', fileModtimes: [1] }, { status: 'paused' }, { status: 'seeding', completed: false }]
    .map((torrent, index) => ({ ...torrent, infoHash: String(index + 5).repeat(40), path: '/downloads' }))
  permissions.initialize({ prefs: {}, torrents: atLaunch })
  assert.deepEqual(atLaunch.map(torrent => permissions.isFinished(torrent)), [true, true, false, false])

  // A torrent added while a video plays (a magnet link clicked in a browser, the
  // watch folder) is added in the background: the player stays open.
  const added = letter => magnet.replace(hash, letter.repeat(40))
  dispatched.length = 0
  list.addTorrent(added('7'))
  assert(dispatched.includes('backToList'), 'added from the list: shows the list')
  dispatched.length = 0
  state.location.url = () => 'player'
  list.addTorrent(added('8'))
  assert(!dispatched.includes('backToList'), 'added during playback: player left open')
  assert.equal(state.saved.torrents[0].addedTorrentId, added('8'))

  // Search: every word must be in the torrent's name or a file name; case,
  // accents and punctuation don't count. A row the search hides can't be removed
  // with the ones in view, and adding a torrent ends the search so its row shows.
  const { matchesSearch, getDisplayOrder } = require('../src/renderer/lib/torrent-summary')
  const bunny = { torrentKey: 40, name: 'Big.Buck.Bunny.1080p', files: [{ path: 'Big Buck Bunny/Les Misérables (sample).mkv' }] }
  for (const query of ['', '  ', 'big buck', 'BUNNY 1080P', 'buck.bunny', 'miserables', 'sample mkv']) {
    assert(matchesSearch(bunny, query), JSON.stringify(query) + ' matches')
  }
  for (const query of ['sintel', 'big sintel', '720p']) assert(!matchesSearch(bunny, query), query + ' does not match')
  const sintel = { torrentKey: 41, name: 'Sintel' }
  const searching = {
    nextTorrentKey: 42,
    saved: { prefs: { downloadPath: '/downloads' }, torrents: [bunny, sintel] },
    removalSelection: [40, 41],
    search: 'sintel',
    location: { url: () => 'home' }
  }
  const searchList = new TorrentListController(searching)
  assert.deepEqual(getDisplayOrder(searching), [sintel])
  assert.deepEqual(getRemovalSelection(searching), [41], 'a checked row that the search hides is left out')
  searchList.selectAllForRemoval()
  assert.deepEqual(searching.removalSelection, [], 'every row shown was checked: Select none')
  searchList.selectAllForRemoval()
  assert.deepEqual(searching.removalSelection, [41], 'Select all checks only the rows shown')
  searchList.addTorrent(added('6'))
  assert.equal(searching.search, '')

  // Stop seeding (Preferences): only a seeding torrent, never by default; at
  // once, or at whichever upload limit comes first (0 is no limit).
  const { seededEnough } = require('../src/renderer/lib/torrent-summary')
  const seed = { status: 'seeding', uploaded: 5e9, files: [{ length: 4e9 }, { length: 6e9 }] }
  assert(!seededEnough(seed, {}))
  assert(!seededEnough(seed, { stopSeeding: 'never' }))
  assert(seededEnough(seed, { stopSeeding: 'done' }))
  assert(!seededEnough({ ...seed, status: 'downloading' }, { stopSeeding: 'done' }))
  assert(!seededEnough(seed, { stopSeeding: 'uploaded' }), 'no limit set')
  assert(!seededEnough(seed, { stopSeeding: 'uploaded', stopSeedingPercent: 0, stopSeedingGB: 0 }))
  assert(seededEnough(seed, { stopSeeding: 'uploaded', stopSeedingPercent: 50 }), 'half of 10 GB')
  assert(!seededEnough(seed, { stopSeeding: 'uploaded', stopSeedingPercent: 51 }))
  assert(seededEnough(seed, { stopSeeding: 'uploaded', stopSeedingPercent: 200, stopSeedingGB: 5 }), 'the amount comes first')
  assert(!seededEnough(seed, { stopSeeding: 'uploaded', stopSeedingPercent: 200, stopSeedingGB: 5.1 }))
  assert(!seededEnough({ ...seed, uploaded: undefined }, { stopSeeding: 'uploaded', stopSeedingGB: 1 }))
  assert(!seededEnough({ ...seed, seedLimit: 'ignored' }, { stopSeeding: 'done' }))

  // The check that runs every few seconds: it leaves alone the torrent being
  // played and one whose file times aren't saved yet, switches the rest off
  // without the sound, and a torrent switched back on by hand keeps seeding.
  const seeding = (key, letter, more) => ({ ...row(key, letter), status: 'seeding', completed: true, fileModtimes: [1], ...more })
  const [played, fresh, due, partial] = [
    seeding(50, 'c'), seeding(51, 'd', { fileModtimes: undefined }), seeding(52, 'e'), seeding(53, 'f', { completed: false, fileModtimes: undefined })
  ]
  const seedState = {
    saved: { prefs: { stopSeeding: 'done' }, torrents: [played, fresh, due, partial, row(54, 'g')], torrentsToResume: [due.infoHash] },
    removalSelection: [],
    search: '',
    externalStreams: {},
    playing: { infoHash: played.infoHash },
    location: { url: () => 'home' }
  }
  const seedList = new TorrentListController(seedState)
  calls.length = 0
  seedList.stopSeededTorrents()
  assert.deepEqual(calls, [['stop', 52], ['stop', 53]])
  assert.deepEqual([played, fresh, due, partial].map(t => t.status), ['seeding', 'seeding', 'paused', 'paused'])
  assert.deepEqual([due.seedLimit, partial.seedLimit, played.seedLimit], ['reached', 'reached', undefined])
  assert.deepEqual(seedState.saved.torrentsToResume, [], 'playback priority would switch it back on')
  seedState.playing.infoHash = null
  fresh.fileModtimes = [1]
  seedList.stopSeededTorrents()
  assert.deepEqual(calls.slice(2), [['stop', 50], ['stop', 51]])
  seedList.toggleTorrent(due.infoHash)
  assert.equal(due.seedLimit, 'ignored')
  due.status = 'seeding'
  calls.length = 0
  seedList.stopSeededTorrents()
  assert.deepEqual(calls, [], 'switched back on by hand: left seeding')
  seedList.pauseTorrent(due, false)
  seedList.toggleTorrent(due.infoHash)
  assert.equal(due.seedLimit, 'ignored', 'and it stays that way')

  // One an external player still streams after Back keeps seeding until that player exits
  const streamed = seeding(55, 'h')
  seedState.saved.torrents.push(streamed)
  seedState.externalStreams.token = streamed.infoHash
  calls.length = 0
  seedList.stopSeededTorrents()
  assert.deepEqual(calls, [])
  delete seedState.externalStreams.token
  seedList.stopSeededTorrents()
  assert.deepEqual(calls, [['stop', 55]])

  // Resume All leaves off what the limit switched off: it would be switched off again
  seedList.resumeAllTorrents()
  assert.deepEqual([played, partial, streamed].map(t => t.status), ['paused', 'paused', 'paused'])
  // ...unless a file was ticked since: it has data to fetch
  partial.selections = [true, false]
  seedList.toggleTorrentFile(partial.infoHash, 1)
  seedList.resumeAllTorrents()
  assert.deepEqual([played, partial, streamed].map(t => t.status), ['paused', 'downloading', 'paused'])
  partial.status = 'paused'
  seedState.saved.prefs.stopSeeding = 'never'
  seedList.resumeAllTorrents()
  assert.deepEqual([played, partial, streamed].map(t => t.status), ['downloading', 'downloading', 'downloading'])
  assert.deepEqual([played, partial, streamed].map(t => t.seedLimit), [undefined, undefined, undefined], 'on again: no longer marked as stopped by the limit')

  console.log('List action regressions passed: switch during path check, on/off/on, pause all, missing folder and its return, multi-remove, restart before parse, checked rows that leave, fast resume, poster on done, periodic map save, add during playback, search, stop seeding')
}

require('./finish')(main().catch(err => {
  console.error(err)
  process.exitCode = 1
}))
