const api = require('../lib/api')

const { dispatch } = require('../lib/dispatcher')
const TorrentSummary = require('../lib/torrent-summary')

module.exports = class SubtitlesController {
  constructor (state) {
    this.state = state
  }

  openSubtitles () {
    const filenames = api.dialogs.showOpen('subtitles')
    if (!Array.isArray(filenames)) return
    this.addSubtitles(filenames, true)
  }

  selectSubtitle (ix) {
    this.state.playing.subtitles.selectedIndex = ix
  }

  toggleSubtitlesMenu () {
    const subtitles = this.state.playing.subtitles
    subtitles.showMenu = !subtitles.showMenu
  }

  addSubtitles (files, autoSelect) {
    // Subtitles are only supported when playing video files
    if (this.state.playing.type !== 'video') return
    if (files.length === 0) return
    const subtitles = this.state.playing.subtitles
    const filePaths = files.map(file =>
      typeof file === 'string' ? file : api.droppedFiles.getPath(file))

    api.subtitles.load(filePaths)
      .then(tracks => {
        tracks.forEach(track => { track.label = track.language })
        return tracks
      })
      .then(tracks => {
        // No dupes allowed
        tracks.forEach((track, i) => {
          let trackIndex = subtitles.tracks.findIndex((t) =>
            track.filePath === t.filePath)

          // Add the track
          if (trackIndex === -1) {
            trackIndex = subtitles.tracks.push(track) - 1
          }

          // If we're auto-selecting a track, try to find one in the user's language
          if (autoSelect && (i === 0 || isSystemLanguage(track.language))) {
            subtitles.selectedIndex = trackIndex
          }
        })

        // Finally, make sure no two tracks have the same label
        relabelSubtitles(subtitles)
      })
      .catch(err => dispatch('error', err))
  }

  checkForSubtitles () {
    if (this.state.playing.type !== 'video') return
    const torrentSummary = this.state.getPlayingTorrentSummary()
    if (!torrentSummary) return
    // A finished torrent played from disk reports no progress: all its files are there
    const progress = torrentSummary.progress
    if (!progress && !TorrentSummary.playsFromDisk(torrentSummary)) return

    torrentSummary.files.forEach((file, ix) => {
      const fp = progress && progress.files[ix]
      if (fp && fp.numPieces !== fp.numPiecesPresent) return // ignore incomplete files
      if (!this.isSubtitle(file.name)) return
      const filePath = api.path.join(torrentSummary.path, file.path)
      this.addSubtitles([filePath], false)
    })
  }

  isSubtitle (file) {
    const name = typeof file === 'string' ? file : file.name
    const ext = api.path.extname(name).toLowerCase()
    return ext === '.srt' || ext === '.vtt'
  }
}

// Checks whether a language name like 'English' or 'German' matches the system
// language, aka the current locale
function isSystemLanguage (language) {
  const iso639 = require('iso-639-1')
  const osLangISO = window.navigator.language.split('-')[0] // eg 'en'
  const langIso = iso639.getCode(language) // eg 'de' if language is 'German'
  return langIso === osLangISO
}

// Make sure we don't have two subtitle tracks with the same label
// Labels each track by language, eg 'German', 'English', 'English 2', ...
function relabelSubtitles (subtitles) {
  const counts = {}
  subtitles.tracks.forEach(track => {
    const lang = track.language
    counts[lang] = (counts[lang] || 0) + 1
    track.label = counts[lang] > 1 ? (lang + ' ' + counts[lang]) : lang
  })
}
