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
  getResumeBitfield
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

// The torrents in the order the list shows them. Ties keep the order added.
function getDisplayOrder (state) {
  const order = ORDERS[getSortBy(state.saved.prefs)]
  return order ? [...state.saved.torrents].sort(order) : state.saved.torrents
}

// The rows checked for the header's Remove button that are still in the list
// (a row can also leave as a rejected duplicate, an error or a private magnet)
function getRemovalSelection (state) {
  return state.removalSelection.filter(key => state.saved.torrents.some(t => t.torrentKey === key))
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
