module.exports = {
  spawn,
  kill,
  checkInstall
}

const cp = require('child_process')
const fs = require('fs')
const path = require('path')
const vlcCommand = require('vlc-command')

const log = require('./log')
const windows = require('./windows')

const processes = new Map()

function resolveDefaultPlayer (cb) {
  vlcCommand((err, vlcPath) => {
    if (!err && vlcPath) return cb(null, vlcPath, true)
    const fallback = require('./state').findFallbackPlayer()
    if (fallback) return cb(null, fallback, false)
    cb(err || new Error('No external player found'))
  })
}

function checkInstall (playerPath, cb) {
  if (!playerPath) return resolveDefaultPlayer(err => cb(err))
  fs.access(playerPath, fs.constants.F_OK, cb)
}

function resolveBundleBinary (playerPath, exists = fs.existsSync) {
  if (process.platform !== 'darwin') return playerPath
  const base = path.basename(playerPath).toLowerCase()
  const inner = base === 'vlc.app'
    ? path.join(playerPath, 'Contents', 'MacOS', 'VLC')
    : base === 'mpv.app'
      ? path.join(playerPath, 'Contents', 'MacOS', 'mpv')
      : null
  return inner && exists(inner) ? inner : playerPath
}

function playerArgs (playerPath, url, title, startTime, isVlc = false) {
  const start = Number.isFinite(startTime) && startTime > 0 ? Math.floor(startTime) : 0
  const normalized = playerPath.replace(/\\/g, '/')
  if (path.extname(normalized).toLowerCase() === '.app') return [url]
  const base = path.basename(normalized).toLowerCase()
  if (isVlc || base === 'vlc' || base === 'vlc.exe') {
    return [
      '--play-and-exit',
      '--quiet',
      ...(title ? [`--meta-title=${title}`] : []),
      ...(start > 0 ? [`--start-time=${start}`] : []),
      url
    ]
  }
  if (base === 'mpv' || base === 'mpv.exe') {
    return [
      ...(title ? [`--force-media-title=${title}`] : []),
      ...(start > 0 ? [`--start=${start}`] : []),
      '--',
      url
    ]
  }
  return [url]
}

// Bumped by kill(), so a launch still waiting (for the disk, or for VLC to be
// found) when playback was abandoned doesn't open a player afterwards
let kills = 0

function spawn (playerPath, url, title, saved, startTime = 0) {
  const token = new URL(url).searchParams.get('token')
  const generation = kills
  const completed = completedFile(saved, url)
  // Only a finished file needs a look at the disk; a stream launches right away
  if (!completed) return launch(null)
  return fileOnDisk(completed).then(launch)

  function launch (filePath) {
    if (generation !== kills) return windows.webtorrent.send('wt-release-external-server', token)
    url = filePath || url
    if (playerPath) {
      const execPath = resolveBundleBinary(playerPath)
      return spawnExternal(execPath, playerArgs(execPath, url, title, startTime), token, !!filePath)
    }

    // Try VLC first, then fall back to IINA (Mac) or mpv
    resolveDefaultPlayer((err, detectedPath, isVlc) => {
      if (generation !== kills) return windows.webtorrent.send('wt-release-external-server', token)
      if (err) {
        windows.webtorrent.send('wt-release-external-server', token)
        return windows.main.dispatch('externalPlayerExited', token, 1)
      }
      const execPath = resolveBundleBinary(detectedPath)
      spawnExternal(execPath, playerArgs(execPath, url, title, startTime, isVlc), token, !!filePath)
    })
  }
}

// The finished torrent and file a stream URL points at, if any
function completedFile (saved, mediaURL) {
  if (!saved?.torrents) return null
  const match = /^\/webtorrent\/([0-9a-f]{40})\/(.+)$/.exec(new URL(mediaURL).pathname)
  if (!match) return null
  const torrent = saved.torrents.find(t => t.completed && t.infoHash === match[1])
  const file = torrent?.files?.find(f => typeof f.path === 'string' &&
    f.path.replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/') === match[2])
  return file ? { torrent, file } : null
}

// Its path on disk, or null (the player then gets the stream) when the file
// isn't there in full, lies outside the download folder, or the drive doesn't
// answer within 3 seconds. Async, so a slow drive can't freeze the app.
// A check that timed out is still waiting on the drive and holds one of the
// process's few file threads, so a download folder gets one check at a time:
// until it really ends, further launches from that folder get the stream.
const checking = new Set()

function fileOnDisk ({ torrent, file }) {
  if (checking.has(torrent.path)) return Promise.resolve(null)
  checking.add(torrent.path)
  const check = (async () => {
    const root = await fs.promises.realpath(torrent.path)
    const target = await fs.promises.realpath(path.resolve(root, file.path))
    const relative = path.relative(root, target)
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return null
    const stat = await fs.promises.stat(target)
    return stat.isFile() && stat.size === file.length ? target : null
  })().catch(() => null).finally(() => checking.delete(torrent.path))
  let timer
  const late = new Promise(resolve => { timer = setTimeout(resolve, 3000, null) })
  return Promise.race([check, late]).finally(() => clearTimeout(timer))
}

function kill () {
  kills++
  for (const [child, token] of processes) {
    log(`Killing external player, pid ${child.pid}`)
    processes.delete(child)
    child.kill('SIGKILL')
    windows.webtorrent.send('wt-release-external-server', token)
  }
}

function spawnExternal (playerPath, args, token, filePath) {
  if (process.platform === 'darwin' && path.extname(playerPath) === '.app') {
    // Mac: hand the URL to the app through Launch Services. Most players (IINA,
    // QuickTime) take URLs from open events rather than argv, and this reuses a
    // copy that is already running. -W waits until the app quits.
    args = ['-W', '-a', playerPath, ...args]
    playerPath = '/usr/bin/open'
  }
  log('Running external media player:', `${playerPath} ${args.join(' ')}`)

  const child = cp.spawn(playerPath, args, { stdio: 'ignore' })
  processes.set(child, token)
  if (filePath) {
    // The player reads the file itself: no stream is in use
    windows.webtorrent.send('wt-release-external-server', token)
    windows.main.dispatch('externalStreamEnded', token)
  }

  // If it works, close the modal after a second
  const closeModalTimeout = setTimeout(() =>
    windows.main.dispatch('externalPlayerModalClosed', token), 1000)

  function onExit (code) {
    clearTimeout(closeModalTimeout)
    if (!processes.delete(child)) return // Killed or already handled
    windows.webtorrent.send('wt-release-external-server', token)
    log('External player exited with code ', code)
    windows.main.dispatch('externalPlayerExited', token, code)
  }

  child.on('close', onExit)
  child.on('error', err => {
    log('External player error', err)
    onExit(1)
  })
}
