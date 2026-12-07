const fs = require('fs')
const path = require('path')

// Paths the user picked, kept per purpose so a pick for one job (the download
// folder, say) never authorizes another (seeding, the external player).
// 'open' is content the user opened into the app: seed and open dialogs,
// drag and drop, and files passed on the command line.
const selected = new Map()
const destinations = new Set()
const torrents = new Map()
// Torrents the engine reported finished, now or (in the saved list) before this
// launch, each with the folder its files were finished in. Only those play from
// their files on disk, and a save can't add one: the UI could otherwise have
// any file read that a torrent's metadata names.
const finished = new Map()
let initialPrefs = {}

exports.initialize = saved => {
  initialPrefs = { ...saved.prefs }
  for (const torrent of saved.torrents || []) {
    exports.recordTorrent(torrent)
    // Older saves recorded completion only through status and file modtimes
    if (torrent.completed ?? (torrent.status === 'seeding' || !!torrent.fileModtimes)) finished.set(torrent.infoHash, torrent.path)
  }
}
// done: the engine's report that every file of the torrent is complete
exports.recordTorrent = (torrent, done) => {
  if (!torrent || !torrent.infoHash) return
  torrents.set(torrent.infoHash, structuredClone(torrent))
  if (done) finished.set(torrent.infoHash, torrent.path)
}
exports.getTorrents = () => [...torrents.values()]
// Not one re-added into another folder since: its files there aren't verified yet
exports.isFinished = torrent => finished.has(torrent.infoHash) && finished.get(torrent.infoHash) === torrent.path
exports.select = (paths, purpose) => {
  if (typeof purpose !== 'string') throw new TypeError('Invalid selection purpose')
  if (!selected.has(purpose)) selected.set(purpose, new Set())
  for (const filePath of paths || []) selected.get(purpose).add(path.resolve(filePath))
  return paths
}
exports.destination = filePath => {
  if (filePath) destinations.add(path.resolve(filePath))
  return filePath
}
exports.consumeDestination = filePath => {
  if (typeof filePath !== 'string' || !destinations.delete(path.resolve(filePath))) {
    throw new Error('Choose an export destination in the Save dialog first')
  }
}
exports.assertSelected = (filePath, ...purposes) => {
  if (typeof filePath !== 'string') throw new TypeError('Invalid selected path')
  const target = fs.realpathSync(filePath)
  const roots = purposes.flatMap(purpose => [...(selected.get(purpose) || [])])
  const allowed = roots.some(root => {
    let realRoot
    try { realRoot = fs.realpathSync(root) } catch { return false }
    const relative = path.relative(realRoot, target)
    return relative === '' || (fs.statSync(realRoot).isDirectory() && relative !== '..' &&
      !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))
  })
  if (!allowed) throw new Error('Choose the file or folder in a native dialog first')
}
exports.validateSaved = saved => {
  if (!saved || !saved.prefs || !Array.isArray(saved.torrents)) throw new TypeError('Invalid saved state')
  require('../renderer/lib/bandwidth').options(saved.prefs)
  for (const key of ['externalPlayerPath', 'downloadPath', 'torrentsFolderPath']) {
    const value = saved.prefs[key]
    if (value && value !== initialPrefs[key] && !selected.get(key)?.has(path.resolve(value))) {
      throw new Error('Choose ' + key + ' in a native dialog first')
    }
  }
  for (const torrent of saved.torrents) {
    const known = torrents.get(torrent.infoHash)
    if (!known || !exports.isFinished(known)) torrent.completed = false
    if (!known) {
      if (torrent.path || torrent.files) throw new Error('Unknown torrent data')
      continue
    }
    // The engine can deliver metadata while an earlier UI save is in flight.
    if (torrent.path === undefined && known.path !== undefined) torrent.path = known.path
    if (torrent.files === undefined && known.files !== undefined) torrent.files = structuredClone(known.files)
    if (torrent.path !== known.path || JSON.stringify((torrent.files || []).map(f => f.path)) !==
        JSON.stringify((known.files || []).map(f => f.path))) throw new Error('Torrent data paths cannot be changed')
  }
}

exports.seedOptions = options => {
  if (!options || !Array.isArray(options.files) || !options.files.length) throw new TypeError('No files selected')
  const files = [...new Set(options.files.map(file => path.resolve(file.path)))].map(filePath => {
    exports.assertSelected(filePath, 'open')
    const stat = fs.lstatSync(filePath)
    if (!stat.isFile()) throw new Error('Only regular files can be seeded')
    return { path: filePath, name: path.basename(filePath), size: stat.size }
  })
  let root = path.dirname(files[0].path)
  for (const file of files) {
    while (path.relative(root, file.path).startsWith('..' + path.sep) || path.isAbsolute(path.relative(root, file.path))) {
      const parent = path.dirname(root)
      if (parent === root) throw new Error('Files must share a filesystem root')
      root = parent
    }
  }
  if (files.length > 1 && !path.basename(root)) throw new Error('Files must share a containing folder')
  if (!Array.isArray(options.announce) || options.announce.some(url => typeof url !== 'string')) throw new TypeError('Invalid trackers')
  return {
    files,
    name: files.length === 1 ? files[0].name : path.basename(root),
    path: files.length === 1 ? root : path.dirname(root),
    announce: options.announce,
    comment: typeof options.comment === 'string' ? options.comment : undefined,
    private: options.private === true ? true : undefined
  }
}

exports.linkError = filePath =>
  new Error(filePath + ' is a symbolic link. Links can\'t be shared, so remove it or choose a folder without links.')
