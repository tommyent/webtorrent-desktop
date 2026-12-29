// External player launch: a chosen Mac app gets the media source through
// `open -W -a`; a plain binary runs directly. Each process releases its own
// stream when it exits, including after WebTorrent returns to the list.
const assert = require('node:assert/strict')
const cp = require('node:child_process')
const EventEmitter = require('node:events')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const dispatched = []
const released = []
const stub = (name, exports) => {
  const file = require.resolve(path.join(__dirname, '..', 'src', 'main', name))
  require.cache[file] = { id: file, filename: file, loaded: true, exports }
}
stub('log', () => {})
stub('windows', {
  main: { dispatch: (...args) => dispatched.push(args) },
  webtorrent: { send: (...args) => released.push(args) }
})
let vlcStub = cb => cb(null, '/usr/bin/vlc')
const vlcFile = require.resolve('vlc-command')
require.cache[vlcFile] = { id: vlcFile, filename: vlcFile, loaded: true, exports: cb => vlcStub(cb) }
const spawned = []
cp.spawn = (command, args) => {
  const proc = new EventEmitter()
  proc.kill = () => {}
  spawned.push({ command, args, proc })
  return proc
}
const externalPlayer = require('../src/main/external-player')

const url = 'http://127.0.0.1:9/webtorrent/abc/a.mp4?token=first'
externalPlayer.spawn('/Applications/IINA.app', url, 'A')
const app = spawned.at(-1)
if (process.platform === 'darwin') {
  assert.equal(app.command, '/usr/bin/open')
  assert.deepEqual(app.args, ['-W', '-a', '/Applications/IINA.app', url])
} else {
  assert.equal(app.command, '/Applications/IINA.app')
}
app.proc.emit('close', 0)
assert.deepEqual(dispatched, [['externalPlayerExited', 'first', 0]], 'player exit identifies its stream')
assert.deepEqual(released, [['wt-release-external-server', 'first']])

// mpv receives title, floored start time, and `--` before the source
externalPlayer.spawn('/usr/local/bin/mpv', url, 'A', null, 95.8)
assert.deepEqual(spawned.at(-1), {
  command: '/usr/local/bin/mpv',
  args: ['--force-media-title=A', '--start=95', '--', url],
  proc: spawned.at(-1).proc
})
spawned.at(-1).proc.emit('close', 1)
assert.deepEqual(dispatched.at(-1), ['externalPlayerExited', 'first', 1])

// Unknown binaries still receive only the source URL
externalPlayer.spawn('/usr/local/bin/custom-player', url, 'A', null, 30)
assert.deepEqual(spawned.at(-1), { command: '/usr/local/bin/custom-player', args: [url], proc: spawned.at(-1).proc })
spawned.at(-1).proc.emit('close', 0)

// Spawn errors release the stream and report failure once even if close follows
const releasedBeforeError = released.length
const dispatchedBeforeError = dispatched.length
externalPlayer.spawn('/usr/local/bin/missing-player', url, 'A')
const broken = spawned.at(-1).proc
broken.emit('error', new Error('ENOENT'))
broken.emit('close', 1)
assert.deepEqual(released.slice(releasedBeforeError), [['wt-release-external-server', 'first']])
assert.deepEqual(dispatched.slice(dispatchedBeforeError), [['externalPlayerExited', 'first', 1]])

// Auto-detected VLC gets raw --meta-title and optional --start-time without shell quotes
externalPlayer.spawn(null, url, 'My "Film"', null, 42.3)
assert.deepEqual(spawned.at(-1).command, '/usr/bin/vlc')
assert.deepEqual(spawned.at(-1).args, ['--play-and-exit', '--quiet', '--meta-title=My "Film"', '--start-time=42', url])
spawned.at(-1).proc.emit('close', 0)

const secondURL = 'http://127.0.0.1:9/webtorrent/abc/b.mp4?token=second'
externalPlayer.spawn('/Applications/IINA.app', url, 'A')
const first = spawned.at(-1).proc
externalPlayer.spawn('/Applications/IINA.app', secondURL, 'B')
const second = spawned.at(-1).proc
first.emit('close', 0)
second.emit('close', 0)
assert.deepEqual(dispatched.slice(-2), [
  ['externalPlayerExited', 'first', 0],
  ['externalPlayerExited', 'second', 0]
], 'older window exiting does not replace the newer playback')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webtorrent-player-'))
async function diskChecks () {
  try {
    const downloads = path.join(dir, 'downloads')
    fs.mkdirSync(downloads)
    const file = path.join(downloads, 'a file.mp4')
    fs.writeFileSync(file, 'video')
    const hash = 'a'.repeat(40)
    const stream = `http://127.0.0.1:9/webtorrent/${hash}/a%20file.mp4?token=example`
    const torrent = { infoHash: hash, completed: true, path: downloads, files: [{ path: 'a file.mp4', length: 5 }] }
    await externalPlayer.spawn('/Applications/IINA.app', stream, 'A', { torrents: [torrent] })
    assert.equal(spawned.at(-1).args.at(-1), fs.realpathSync.native(file), 'completed file opens from disk')
    assert.deepEqual(released.at(-1), ['wt-release-external-server', 'example'], 'disk handoff releases stream')
    assert.deepEqual(dispatched.at(-1), ['externalStreamEnded', 'example'], 'and tells the list nothing is streamed')
    spawned.at(-1).proc.emit('close', 0)

    const before = dispatched.length
    externalPlayer.spawn('/Applications/IINA.app', stream, 'A', { torrents: [{ ...torrent, completed: false }] })
    assert.equal(spawned.at(-1).args.at(-1), stream, 'incomplete file keeps the stream')
    assert.equal(dispatched.length, before, 'which stays in use until the player exits')
    spawned.at(-1).proc.emit('close', 0)

    if (process.platform !== 'win32') {
      const outside = path.join(dir, 'outside.mp4')
      fs.writeFileSync(outside, 'video')
      fs.symlinkSync(outside, path.join(downloads, 'escape.mp4'))
      const escaped = { ...torrent, files: [{ path: 'escape.mp4', length: 5 }] }
      const escapeURL = `http://127.0.0.1:9/webtorrent/${hash}/escape.mp4?token=example`
      await externalPlayer.spawn('/Applications/IINA.app', escapeURL, 'A', { torrents: [escaped] })
      assert.equal(spawned.at(-1).args.at(-1), escapeURL, 'symlink outside the download folder keeps the stream')
      spawned.at(-1).proc.emit('close', 0)
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

// No player chosen: VLC stays the default when present; otherwise IINA (Mac) or mpv is picked.
const stateMain = require('../src/main/state')
const { defaultExternalPlayer } = stateMain
const installed = apps => file => apps.includes(file)
const chosen = (prefs, apps, platform = 'darwin', env = {}) => {
  defaultExternalPlayer(prefs, installed(apps), platform, env)
  return prefs.externalPlayerPath
}
assert.equal(chosen({ externalPlayerPath: '' }, ['/Applications/IINA.app']), '/Applications/IINA.app')
assert.equal(chosen({ externalPlayerPath: '' }, ['/Applications/IINA.app', '/Applications/VLC.app']), '')
assert.equal(chosen({ externalPlayerPath: '/Applications/mpv.app' }, ['/Applications/mpv.app', '/Applications/IINA.app']), '/Applications/mpv.app')
assert.equal(chosen({ externalPlayerPath: '/opt/homebrew/bin/mpv' }, ['/Applications/VLC.app']), '', 'removed mpv falls back to VLC')
assert.equal(chosen({ externalPlayerPath: '/opt/homebrew/bin/mpv' }, ['/Applications/IINA.app']), '/Applications/IINA.app', 'removed mpv falls back to IINA')
assert.equal(chosen({ externalPlayerPath: '/opt/homebrew/bin/mpv' }, []), '', 'removed mpv clears stale path when no other player is installed')
assert.equal(chosen({ externalPlayerPath: '' }, ['/Applications/IINA.app'], 'linux'), '')
assert.equal(chosen({ externalPlayerPath: '' }, ['/opt/homebrew/bin/mpv'], 'darwin'), '/opt/homebrew/bin/mpv')
assert.equal(chosen({ externalPlayerPath: '' }, ['/Applications/IINA.app', '/opt/homebrew/bin/mpv'], 'darwin'), '/Applications/IINA.app')
assert.equal(chosen({ externalPlayerPath: '' }, ['/usr/bin/mpv'], 'linux'), '/usr/bin/mpv')
assert.equal(chosen({ externalPlayerPath: '' }, ['/usr/bin/vlc', '/usr/bin/mpv'], 'linux'), '')
assert.equal(chosen({ externalPlayerPath: '' }, ['C:\\Tools\\mpv.exe'], 'win32', { PATH: 'C:\\Tools' }), 'C:\\Tools\\mpv.exe')
assert.equal(chosen({ externalPlayerPath: '' }, ['C:\\Program Files\\VideoLAN\\VLC\\vlc.exe', 'C:\\Tools\\mpv.exe'], 'win32', { PATH: 'C:\\Tools' }), '')

// When vlc-command fails and no player is configured, spawn falls back to findFallbackPlayer
const realFallback = stateMain.findFallbackPlayer
vlcStub = cb => cb(new Error('VLC not found'))
stateMain.findFallbackPlayer = () => '/opt/homebrew/bin/mpv'
try {
  externalPlayer.spawn(null, url, 'Fallback Film', null, 12)
  assert.equal(spawned.at(-1).command, '/opt/homebrew/bin/mpv')
  assert.deepEqual(spawned.at(-1).args, ['--force-media-title=Fallback Film', '--start=12', '--', url])
  spawned.at(-1).proc.emit('close', 0)
} finally {
  stateMain.findFallbackPlayer = realFallback
  vlcStub = cb => cb(null, '/usr/bin/vlc')
}

// checkInstall checks existence for a configured path
async function checkInstallTests () {
  const ok = await new Promise(resolve => externalPlayer.checkInstall(__filename, err => resolve(!err)))
  const missing = await new Promise(resolve => externalPlayer.checkInstall(path.join(dir, 'nope'), err => resolve(!err)))
  assert.equal(ok, true, 'existing configured player passes checkInstall')
  assert.equal(missing, false, 'missing configured player fails checkInstall')
}

// macOS VLC.app / mpv.app resolve to their inner binary so title and start time are passed
if (process.platform === 'darwin') {
  const fakeMpvApp = path.join(dir, 'mpv.app')
  const innerMpv = path.join(fakeMpvApp, 'Contents', 'MacOS', 'mpv')
  fs.mkdirSync(path.dirname(innerMpv), { recursive: true })
  fs.writeFileSync(innerMpv, '')
  externalPlayer.spawn(fakeMpvApp, url, 'Bundle Film', null, 55.4)
  assert.equal(spawned.at(-1).command, innerMpv)
  assert.deepEqual(spawned.at(-1).args, ['--force-media-title=Bundle Film', '--start=55', '--', url])
  spawned.at(-1).proc.emit('close', 0)
}

require('./finish')(diskChecks().then(checkInstallTests).then(() => console.log('External player regressions passed: completed files, stream release, concurrent players, path containment, Mac apps, mpv/VLC flags, exit/error codes, IINA/mpv defaults'))
  .catch(err => { console.error(err); process.exitCode = 1 }))
