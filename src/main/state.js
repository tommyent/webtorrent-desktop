const appConfig = require('application-config')('WebTorrent')
const path = require('path')

const config = require('../config')

// Where application-config keeps settings by itself: on Windows, the folder the
// app is installed in, where 0.27.1 and earlier kept them
const INSTALL_PATH = path.dirname(appConfig.filePath)
appConfig.filePath = path.join(config.CONFIG_PATH, 'config.json')

module.exports = {
  load,
  save,
  defaultExternalPlayer,
  findFallbackPlayer,
  copySettings
}

// Copies settings, saved .torrent files and posters to the folder settings now
// live in, unless it has settings already. config.json goes last, so a copy
// that was cut short starts again at the next launch.
async function copySettings (from, to) {
  const fs = require('fs/promises')
  const exists = file => fs.access(file).then(() => true, () => false)
  if (await exists(path.join(to, 'config.json')) || !(await exists(path.join(from, 'config.json')))) return
  await fs.mkdir(to, { recursive: true })
  for (const name of ['Torrents', 'Posters']) {
    if (await exists(path.join(from, name))) await fs.cp(path.join(from, name), path.join(to, name), { recursive: true })
  }
  await fs.copyFile(path.join(from, 'config.json'), path.join(to, 'config.json'))
}

async function load () {
  if (process.platform === 'win32' && !config.IS_PORTABLE) {
    await copySettings(INSTALL_PATH, config.CONFIG_PATH).catch(err => {
      const { app, dialog } = require('electron')
      app.whenReady().then(() => dialog.showErrorBox('Settings could not be moved',
        `${err.message}\n\nYour torrent list and settings are still in ${INSTALL_PATH}, a folder the next update deletes. ` +
        `To keep them, quit WebTorrent and copy config.json, Torrents and Posters from there to ${config.CONFIG_PATH}.`))
    })
  }
  let saved
  try {
    saved = await appConfig.read()
    if (saved.version && (!saved.prefs || !Array.isArray(saved.torrents))) {
      throw new SyntaxError('Invalid saved-state structure')
    }
  } catch (err) {
    if (!(err instanceof SyntaxError) && err.name !== 'JSONError') throw err
    const fs = require('fs/promises')
    const backup = appConfig.filePath + '.invalid-' + Date.now()
    await fs.copyFile(appConfig.filePath, backup, require('fs').constants.COPYFILE_EXCL)
    const { app, dialog } = require('electron')
    app.whenReady().then(() => dialog.showErrorBox('Preferences could not be read',
      'The damaged preferences were preserved at ' + backup + '. Your downloaded files have not been changed.'))
    saved = {}
  }

  if (!saved || !saved.version) {
    console.log('Missing config file: Creating new one')
    saved = setupSavedState()
  }

  const state = { saved }
  require('./migrations').run(state)
  if (!saved.prefs.globalTrackers) saved.prefs.globalTrackers = []
  const bandwidth = require('../renderer/lib/bandwidth')
  bandwidth.migrate(saved.prefs)
  for (const key of ['downloadLimitMB', 'uploadLimitMB']) {
    saved.prefs[key] ??= 0
    try { bandwidth.toBytes(saved.prefs[key]) } catch { saved.prefs[key] = 0 }
  }
  // The player sets it as the <video>'s volume, which throws outside 0 to 1
  if (!(typeof saved.volume === 'number' && saved.volume >= 0 && saved.volume <= 1)) delete saved.volume
  // Tests keep the same prefs on every machine, whatever players it has
  if (!config.IS_TEST) defaultExternalPlayer(saved.prefs)
  return saved
}

function findInPath (names, exists, platform, env) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const sep = platform === 'win32' ? ';' : ':'
  const dirs = (env.PATH || env.Path || '').split(sep).filter(Boolean)
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = pathApi.join(dir, name)
      if (exists(candidate)) return candidate
    }
  }
  return ''
}

function hasVlc (exists, platform, env) {
  if (platform === 'darwin') return exists('/Applications/VLC.app')
  if (platform === 'win32') {
    const candidates = [
      env.ProgramFiles && path.win32.join(env.ProgramFiles, 'VideoLAN', 'VLC', 'vlc.exe'),
      env['ProgramFiles(x86)'] && path.win32.join(env['ProgramFiles(x86)'], 'VideoLAN', 'VLC', 'vlc.exe'),
      'C:\\Program Files\\VideoLAN\\VLC\\vlc.exe',
      'C:\\Program Files (x86)\\VideoLAN\\VLC\\vlc.exe'
    ].filter(Boolean)
    return candidates.some(exists) || !!findInPath(['vlc.exe'], exists, platform, env)
  }
  return ['/usr/bin/vlc', '/usr/local/bin/vlc', '/snap/bin/vlc'].some(exists) ||
    !!findInPath(['vlc'], exists, platform, env)
}

function findFallbackPlayer (exists = require('fs').existsSync, platform = process.platform, env = process.env) {
  if (platform === 'darwin') {
    const candidates = [
      '/Applications/IINA.app',
      '/Applications/mpv.app',
      '/opt/homebrew/bin/mpv',
      '/usr/local/bin/mpv'
    ]
    return candidates.find(exists) || findInPath(['mpv'], exists, platform, env)
  }
  if (platform === 'win32') {
    const candidates = [
      env.LOCALAPPDATA && path.win32.join(env.LOCALAPPDATA, 'Programs', 'mpv', 'mpv.exe'),
      env.ProgramFiles && path.win32.join(env.ProgramFiles, 'mpv', 'mpv.exe'),
      env.ProgramData && path.win32.join(env.ProgramData, 'chocolatey', 'bin', 'mpv.exe'),
      env.USERPROFILE && path.win32.join(env.USERPROFILE, 'scoop', 'shims', 'mpv.exe')
    ].filter(Boolean)
    return candidates.find(exists) || findInPath(['mpv.exe'], exists, platform, env)
  }
  return ['/usr/bin/mpv', '/usr/local/bin/mpv', '/snap/bin/mpv'].find(exists) ||
    findInPath(['mpv'], exists, platform, env)
}

// With no player chosen (or a saved player that no longer exists), files the
// built-in player can't handle go to VLC, or IINA (Mac) / mpv when VLC is absent.
// Set here, at load, so it counts as the trusted starting value.
function defaultExternalPlayer (prefs, exists = require('fs').existsSync, platform = process.platform, env = process.env) {
  if (prefs.externalPlayerPath && exists(prefs.externalPlayerPath)) return
  if (hasVlc(exists, platform, env)) {
    prefs.externalPlayerPath = ''
    return
  }
  const fallback = findFallbackPlayer(exists, platform, env)
  if (fallback) prefs.externalPlayerPath = fallback
}

async function save (saved) {
  console.log('Saving state to ' + appConfig.filePath)

  const copy = Object.assign({}, saved)
  copy.torrents = copy.torrents
    .filter(torrent => torrent.infoHash)
    .map(item => {
      const torrent = {}
      for (const key in item) {
        if (key === 'progress' || key === 'torrentKey' || key === 'error') continue
        torrent[key] = item[key]
      }
      return torrent
    })

  await appConfig.write(copy)
}

function setupSavedState () {
  const { copyFileSync, mkdirSync, readFileSync } = require('fs')
  const parseTorrent = require('parse-torrent')

  const saved = {
    prefs: {
      downloadPath: config.DEFAULT_DOWNLOAD_PATH,
      isFileHandler: false,
      openExternalPlayer: false,
      externalPlayerPath: '',
      startup: false,
      soundNotifications: true,
      autoAddTorrents: false,
      torrentsFolderPath: '',
      highestPlaybackPriority: true,
      downloadLimitMB: 0,
      uploadLimitMB: 0,
      globalTrackers: []
    },
    torrents: config.DEFAULT_TORRENTS.map(createTorrentObject),
    torrentsToResume: [],
    version: config.APP_VERSION
  }

  mkdirSync(config.POSTER_PATH, { recursive: true })
  mkdirSync(config.TORRENT_PATH, { recursive: true })

  config.DEFAULT_TORRENTS.forEach((torrent, index) => {
    const infoHash = saved.torrents[index].infoHash
    copyFileSync(
      path.join(config.STATIC_PATH, torrent.posterFileName),
      path.join(config.POSTER_PATH, infoHash + path.extname(torrent.posterFileName))
    )
    copyFileSync(
      path.join(config.STATIC_PATH, torrent.torrentFileName),
      path.join(config.TORRENT_PATH, infoHash + '.torrent')
    )
  })

  return saved

  function createTorrentObject (torrent) {
    const buffer = readFileSync(path.join(config.STATIC_PATH, torrent.torrentFileName))
    const parsedTorrent = parseTorrent(buffer)

    return {
      status: 'paused',
      infoHash: parsedTorrent.infoHash,
      name: torrent.name,
      displayName: torrent.name,
      posterFileName: parsedTorrent.infoHash + path.extname(torrent.posterFileName),
      torrentFileName: parsedTorrent.infoHash + '.torrent',
      magnetURI: parseTorrent.toMagnetURI(parsedTorrent),
      files: parsedTorrent.files,
      selections: parsedTorrent.files.map(() => true),
      testID: torrent.testID
    }
  }
}
