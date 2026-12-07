module.exports = {
  getPosterPath,
  getTorrentPath,
  getByKey,
  getTorrentId,
  getFileOrFolder,
  getRemovalSelection,
  getDisplayOrder,
  getDockProgress,
  getSortBy,
  getResumeBitfield,
  playsFromDisk,
  matchesSearch,
  seededEnough
}

const api = require('./api')
const config = require('./config')
const { join } = require('./local-path')

// Expects a torrentSummary
// Returns an absolute path to the torrent file, or null if unavailable
function getTorrentPath (torrentSummary) {
  if (!torrentSummary || !torrentSummary.torrentFileName) return null
  return join(config.TORRENT_PATH, torrentSummary.torrentFileName)
}

// Expects a torrentSummary
// Returns an absolute path to the poster image, or null if unavailable
function getPosterPath (torrentSummary) {
  if (!torrentSummary || !torrentSummary.posterFileName) return null
  const posterPath = join(config.POSTER_PATH, torrentSummary.posterFileName)
  // Work around a Chrome bug (reproduced in vanilla Chrome, not just Electron):
  // Backslashes in URLS in CSS cause bizarre string encoding issues
  return posterPath.replace(/\\/g, '/')
}

// Expects a torrentSummary
// Returns a torrentID: filename, magnet URI, or infohash
function getTorrentId (torrentSummary) {
  const s = torrentSummary
  if (s.torrentFileName) { // Load torrent file from disk
    return getTorrentPath(s)
  } else { // Load torrent from DHT, or what was added if it hasn't been parsed yet
    return s.magnetURI || s.infoHash || s.addedTorrentId
  }
}

// Expects a torrentKey or infoHash
// Returns the corresponding torrentSummary, or undefined
function getByKey (state, torrentKey) {
  if (!torrentKey) return undefined
  return state.saved.torrents.find((x) =>
    x.torrentKey === torrentKey || x.infoHash === torrentKey)
}

// Returns the path to either the file (in a single-file torrent) or the root
// folder (in  multi-file torrent)
// WARNING: assumes that multi-file torrents consist of a SINGLE folder.
// TODO: make this assumption explicit, enforce it in the `create-torrent`
// module. Store root folder explicitly to avoid hacky path processing below.
function getFileOrFolder (torrentSummary) {
  const ts = torrentSummary
  if (!ts.path || !ts.files || ts.files.length === 0) return null
  const dirname = ts.files[0].path.split(api.path.sep)[0]
  return join(ts.path, dirname)
}

// The header's sort choice. Older saves have only sortCompletedFirst.
function getSortBy (prefs) {
  return prefs.sortBy || (prefs.sortCompletedFirst ? 'completed' : 'added')
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
// Older saves recorded completion only through status and file modtimes.
const completed = t => t.completed ?? (t.status === 'seeding' || !!t.fileModtimes)
const size = t => (t.files || []).reduce((sum, file) => sum + (file.length || 0), 0)
// A torrent that isn't running reports no progress: finished counts as all, else none
const progress = t => t.progress ? t.progress.progress : Number(completed(t))
const ORDERS = {
  completed: (a, b) => Number(completed(b)) - Number(completed(a)),
  name: (a, b) => collator.compare(a.name || '', b.name || ''),
  size: (a, b) => size(b) - size(a),
  progress: (a, b) => progress(b) - progress(a)
}

// A finished torrent that is switched off plays from its files on disk, so
// watching it doesn't switch it back on (and start seeding again)
function playsFromDisk (torrentSummary) {
  return torrentSummary.status === 'paused' && !!torrentSummary.path && completed(torrentSummary)
}

// Preferences' "Stop seeding": whether a seeding torrent has seeded enough.
// One the owner switched back on after it was stopped (seedLimit 'ignored') hasn't.
function seededEnough (torrentSummary, prefs) {
  if (torrentSummary.status !== 'seeding' || torrentSummary.seedLimit === 'ignored') return false
  if (prefs.stopSeeding === 'done') return true
  if (prefs.stopSeeding !== 'uploaded') return false
  const uploaded = torrentSummary.uploaded || 0
  // Whichever limit comes first; one that is 0 or unset isn't a limit
  return (prefs.stopSeedingPercent > 0 && uploaded >= size(torrentSummary) * prefs.stopSeedingPercent / 100) ||
    (prefs.stopSeedingGB > 0 && uploaded >= prefs.stopSeedingGB * 1e9)
}

function getDockProgress (torrents) {
  let total = 0
  let downloading = false
  for (const torrent of torrents) {
    const fraction = completed(torrent) || torrent.progress?.selectedDone ? 1 : progress(torrent)
    total += fraction
    if (torrent.status !== 'paused' && torrent.progress && fraction < 1) downloading = true
  }
  return downloading ? total / torrents.length : -1
}

// Search ignores case, accents and punctuation, so "big buck" finds Big.Buck.Bunny
const fold = text => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ')

// A torrent's name and file names, folded once and kept until they change: the
// list is filtered on every redraw, and folding 100,000 file names takes 0.1 s
const searchTexts = new WeakMap()
function searchText (torrentSummary) {
  const { name, files } = torrentSummary
  let kept = searchTexts.get(torrentSummary)
  if (!kept || kept.name !== name || kept.files !== files) {
    const names = [name, torrentSummary.originalName, ...(files || []).map(file => file.path || file.name)]
    kept = { name, files, text: fold(names.filter(Boolean).join(' ')) }
    searchTexts.set(torrentSummary, kept)
  }
  return kept.text
}

// Whether every word searched for is in the torrent's name or one of its file names
function matchesSearch (torrentSummary, query) {
  const words = fold(query || '').split(' ').filter(Boolean)
  return !words.length || words.every(word => searchText(torrentSummary).includes(word))
}

// The torrents the list shows (those the search field matches), in its order.
// Ties keep the order added.
function getDisplayOrder (state) {
  const order = ORDERS[getSortBy(state.saved.prefs)]
  const torrents = state.saved.torrents.filter(torrent => matchesSearch(torrent, state.search))
  return order ? torrents.sort(order) : torrents
}

// The rows checked for the header's Remove button that the list shows: a row
// can leave as a rejected duplicate, an error or a private magnet, and a search
// hides rows, which then must not be removed with the ones in view
function getRemovalSelection (state) {
  const shown = new Set(getDisplayOrder(state).map(torrent => torrent.torrentKey))
  return state.removalSelection.filter(key => shown.has(key))
}

// The piece map of an unfinished torrent, base64, so WebTorrent can resume by
// spot-checking a piece per file instead of re-hashing all its data. Only a map
// taken after verification counts: a partial one would mark data on disk missing.
function getResumeBitfield (torrentSummary) {
  const progress = torrentSummary.progress
  if (!progress || !progress.ready || !progress.bitfield) return torrentSummary.bitfield
  let bytes = ''
  for (const byte of progress.bitfield.buffer) bytes += String.fromCharCode(byte)
  return btoa(bytes)
}
