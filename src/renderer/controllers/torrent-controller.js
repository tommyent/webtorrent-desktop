const api = require('../lib/api')

const TorrentSummary = require('../lib/torrent-summary')
const { cleanTorrentName } = require('../lib/torrent-alias')
const sound = require('../lib/sound')
const { dispatch } = require('../lib/dispatcher')

// A torrent that is on but still not ready after this long gets its download
// folder checked, to tell a drive that stopped answering from slow peers
const FOLDER_CHECK_AFTER = 10 * 1000

module.exports = class TorrentController {
  constructor (state) {
    this.state = state
    this.resumeMaps = ''
    this.waitingSince = new Map() // torrentKey -> when it was first seen not ready
  }

  // Called every few seconds. Fills state.folderStatus (folder -> 'ok',
  // 'missing' or 'stalled') for the folders of torrents that are slow to start.
  async checkFolders (now = Date.now()) {
    const folders = new Set()
    const waiting = new Set()
    for (const s of this.state.saved.torrents) {
      const starting = s.status === 'new' || (s.status === 'downloading' && !(s.progress && s.progress.ready))
      if (!starting || s.error) continue
      waiting.add(s.torrentKey)
      if (!this.waitingSince.has(s.torrentKey)) this.waitingSince.set(s.torrentKey, now)
      if (now - this.waitingSince.get(s.torrentKey) >= FOLDER_CHECK_AFTER) {
        folders.add(s.path || this.state.saved.prefs.downloadPath)
      }
    }
    for (const key of this.waitingSince.keys()) if (!waiting.has(key)) this.waitingSince.delete(key)

    const status = {}
    await Promise.all([...folders].filter(Boolean).map(async folder => {
      status[folder] = await api.downloads.probe(folder).catch(() => undefined)
    }))
    const changed = JSON.stringify(status) !== JSON.stringify(this.state.folderStatus || {})
    this.state.folderStatus = status
    if (changed) dispatch('update')
  }

  torrentParsed (torrentKey, infoHash, magnetURI) {
    let torrentSummary = this.getTorrentSummary(torrentKey)
    console.log('got infohash for %s torrent %s',
      torrentSummary ? 'existing' : 'new', torrentKey)

    if (!torrentSummary || !torrentSummary.infoHash) {
      const torrents = this.state.saved.torrents

      // Check if an existing (non-active) torrent has the same info hash
      if (torrents.some(t => t !== torrentSummary && t.infoHash === infoHash)) {
        if (torrentSummary) torrents.splice(torrents.indexOf(torrentSummary), 1)
        api.torrent.stop(torrentKey)
        return dispatch('error', 'Cannot add duplicate torrent')
      }

      if (!torrentSummary) {
        torrentSummary = {
          torrentKey,
          status: 'new'
        }
        torrents.unshift(torrentSummary)
      }
      sound.play('ADD')
    }

    torrentSummary.infoHash = infoHash
    torrentSummary.magnetURI = magnetURI
    delete torrentSummary.addedTorrentId // parsed: keep the original input out of saved state
    dispatch('update')
  }

  torrentWarning (torrentKey, message) {
    console.log('warning for torrent %s: %s', torrentKey, message)
  }

  torrentError (torrentKey, message) {
    // TODO: WebTorrent needs semantic errors
    if (message.startsWith('Cannot add duplicate torrent')) {
      // Remove infohash from the message
      message = 'Cannot add duplicate torrent'
    }
    dispatch('error', message)

    const torrentSummary = this.getTorrentSummary(torrentKey)
    if (torrentSummary) {
      if (!torrentSummary.infoHash) {
        const torrents = this.state.saved.torrents
        torrents.splice(torrents.indexOf(torrentSummary), 1)
      } else {
        console.log('Pausing torrent %s due to error: %s', torrentSummary.infoHash, message)
        torrentSummary.status = 'paused'
      }
      dispatch('update')
    }
  }

  // The engine stopped a magnet that turned out to be private. Remove its row
  // so the tracker's .torrent file can be added without a duplicate.
  torrentPrivateMagnet (torrentKey) {
    const torrentSummary = this.getTorrentSummary(torrentKey)
    if (torrentSummary) {
      const torrents = this.state.saved.torrents
      torrents.splice(torrents.indexOf(torrentSummary), 1)
      dispatch('stateSave')
    }
    dispatch('error', 'This is a private torrent, so WebTorrent won\'t download it from a magnet link. ' +
      'Open the .torrent file from your tracker instead.')
  }

  torrentMetadata (torrentKey, torrentInfo) {
    // Summarize torrent
    const torrentSummary = this.getTorrentSummary(torrentKey)
    if (!torrentSummary) return // removed before its metadata arrived
    const isFirstMetadata = !torrentSummary.files
    torrentSummary.status = 'downloading'
    torrentSummary.originalName = torrentInfo.name
    if (torrentSummary.displayName) {
      torrentSummary.name = torrentSummary.displayName
    } else if (isFirstMetadata) {
      torrentSummary.name = cleanTorrentName(torrentInfo.name)
    } else if (!torrentSummary.name) {
      torrentSummary.name = torrentInfo.name
    }
    torrentSummary.path = torrentInfo.path
    // TODO: make torrentInfo immutable, save separately as torrentSummary.info
    // For now, check whether torrentSummary.files has already been set:
    const hasDetailedFileInfo = torrentSummary.files && torrentSummary.files[0].path
    if (!hasDetailedFileInfo) {
      torrentSummary.files = torrentInfo.files
    }
    if (!torrentSummary.selections) {
      torrentSummary.selections = torrentSummary.files.map((x) => true)
    }
    dispatch('update')

    // Save the .torrent file, if it hasn't been saved already
    if (!torrentSummary.torrentFileName) api.torrent.saveFile(torrentKey)

    // Auto-generate a poster image, if it hasn't been generated already
    if (!torrentSummary.posterFileName) api.torrent.generatePoster(torrentKey)
  }

  torrentDone (torrentKey, torrentInfo) {
    // Update the torrent summary
    const torrentSummary = this.getTorrentSummary(torrentKey)
    if (!torrentSummary) return // removed before completion arrived
    torrentSummary.status = 'seeding'
    // Only when every file is complete: a torrent with unticked files is done
    // for the user but keeps its resume map and path check
    if (torrentInfo.complete) torrentSummary.completed = true
    dispatch('stateSave')

    // A poster that couldn't be made mid-download gets another try with all the data
    if (!torrentSummary.posterFileName) api.torrent.generatePoster(torrentKey)

    // Notify the user that a torrent finished, but only if we actually DL'd at least part of it.
    // Don't notify if we merely finished verifying data files that were already on disk.
    if (torrentInfo.bytesReceived > 0) {
      if (!this.state.window.isFocused) {
        this.state.dock.badge += 1
      }
      showDoneNotification(torrentSummary, this.state.playing.isPaused)
      api.dock.downloadFinished(getTorrentPath(torrentSummary))
    }

    dispatch('update')
  }

  torrentProgress (progressInfo) {
    // Update progress for each individual torrent
    const counted = this.uploaded || {}
    this.uploaded = {}
    progressInfo.torrents.forEach((p) => {
      const torrentSummary = this.getTorrentSummary(p.torrentKey)
      if (!torrentSummary) {
        console.log('warning: got progress for missing torrent %s', p.torrentKey)
        return
      }
      // The engine counts uploads from when the torrent last started; the summary
      // keeps the total across starts, for Preferences' stop-seeding limits
      const before = counted[p.torrentKey] <= p.uploaded ? counted[p.torrentKey] : 0
      if (p.uploaded > before) torrentSummary.uploaded = (torrentSummary.uploaded || 0) + p.uploaded - before
      this.uploaded[p.torrentKey] = p.uploaded
      torrentSummary.progress = p
      if (p.ready && torrentSummary.completed !== p.done) {
        torrentSummary.completed = p.done
        dispatch('stateSave')
      }
      // A newly ticked file still has data to fetch
      if (p.ready && !p.done && !p.selectedDone && torrentSummary.status === 'seeding') {
        torrentSummary.status = 'downloading'
      }
    })

    // TODO: Find an efficient way to re-enable this line, which allows subtitle
    //       files which are completed after a video starts to play to be added
    //       dynamically to the list of subtitles.
    // checkForSubtitles()
  }

  checkpointResumeMaps () {
    // Writes may finish long after the last bytes arrive. A quiet engine stops sending progress.
    const maps = this.state.saved.torrents
      .filter(s => s.progress?.ready && !s.completed)
      .map(s => s.torrentKey + ':' + TorrentSummary.getResumeBitfield(s))
      .join()
    if (maps === this.resumeMaps) return
    this.resumeMaps = maps
    dispatch('stateSave')
  }

  torrentFileModtimes (torrentKey, fileModtimes) {
    const torrentSummary = this.getTorrentSummary(torrentKey)
    if (!torrentSummary) throw new Error('Not saving modtimes for deleted torrent ' + torrentKey)
    torrentSummary.fileModtimes = fileModtimes
    dispatch('stateSave')
  }

  torrentFileSaved (torrentKey, torrentFileName) {
    console.log('torrent file saved %s: %s', torrentKey, torrentFileName)
    const torrentSummary = this.getTorrentSummary(torrentKey)
    if (!torrentSummary) return // removed before its .torrent file was cached
    torrentSummary.torrentFileName = torrentFileName
    dispatch('stateSave')
  }

  torrentPosterSaved (torrentKey, posterFileName) {
    const torrentSummary = this.getTorrentSummary(torrentKey)
    if (!torrentSummary) {
      // Removed while its poster was being made: don't leave the image behind.
      // Posters are named by info hash, so the same torrent added again shares
      // the file: give it the poster instead of deleting it.
      const again = this.state.saved.torrents.find(t => t.infoHash && posterFileName.startsWith(t.infoHash + '.'))
      if (!again) return api.torrent.deleteMetadata(null, posterFileName).catch(console.error)
      if (again.posterFileName) return
      again.posterFileName = posterFileName
      return dispatch('stateSave')
    }
    torrentSummary.posterFileName = posterFileName
    dispatch('stateSave')
  }

  torrentAudioMetadata (infoHash, index, info) {
    const torrentSummary = this.getTorrentSummary(infoHash)
    if (!torrentSummary) return // removed while its tags were being read
    const fileSummary = torrentSummary.files[index]
    fileSummary.audioInfo = info
    dispatch('update')
  }

  torrentServerRunning (serverInfo) {
    // A reply can arrive after its playback was closed or replaced
    if (serverInfo.requestId !== this.state.playing.serverRequestId) return
    this.state.server = serverInfo
    this.state.playing.isReady = true
  }

  // Gets a torrent summary {name, infoHash, status} from state.saved.torrents
  // Returns undefined if we don't know that infoHash
  getTorrentSummary (torrentKey) {
    return TorrentSummary.getByKey(this.state, torrentKey)
  }
}

function getTorrentPath (torrentSummary) {
  let itemPath = TorrentSummary.getFileOrFolder(torrentSummary)
  if (torrentSummary.files.length > 1) {
    itemPath = api.path.dirname(itemPath)
  }
  return itemPath
}

function showDoneNotification (torrent, isPaused) {
  const notif = new window.Notification('Download Complete', {
    body: torrent.name,
    silent: true
  })

  notif.onclick = () => {
    api.app.show()
  }

  // Only play notification sound if player is inactive
  if (isPaused) sound.play('DONE')
}
