const api = require('../lib/api')
const { dispatch } = require('../lib/dispatcher')
const Playlist = require('../lib/playlist')
// Controls local play back: the <video>/<audio> tag and VLC
// Does not control remote casting (Chromecast etc)
module.exports = class MediaController {
  constructor (state) {
    this.state = state
  }

  mediaStalled () {
    this.state.playing.isStalled = true
  }

  mediaError (error, autoHandoff = true) {
    const state = this.state
    const playing = state.playing
    const { infoHash, fileIndex } = playing
    if (state.location.url() !== 'player' || playing.location !== 'local') return
    playing.location = 'error'
    playing.mediaError = error
    api.externalPlayer.check(state.saved.prefs.externalPlayerPath)
      .then(isInstalled => {
        if (state.location.url() !== 'player' ||
            state.playing !== playing ||
            playing.location !== 'error' ||
            playing.infoHash !== infoHash ||
            playing.fileIndex !== fileIndex) return
        if (autoHandoff && isInstalled) {
          this.openExternalPlayer()
          return
        }
        state.modal = {
          id: 'unsupported-media-modal',
          error,
          externalPlayerInstalled: isInstalled
        }
      })
  }

  mediaTimeUpdate () {
    this.state.playing.lastTimeUpdate = new Date().getTime()
    this.state.playing.isStalled = false
  }

  mediaMouseMoved () {
    this.state.playing.mouseStationarySince = new Date().getTime()
  }

  controlsMouseEnter () {
    this.state.playing.mouseInControls = true
    this.state.playing.mouseStationarySince = new Date().getTime()
  }

  controlsMouseLeave () {
    this.state.playing.mouseInControls = false
    this.state.playing.mouseStationarySince = new Date().getTime()
  }

  openExternalPlayer () {
    const state = this.state
    const playing = state.playing
    const mediaElement = typeof document !== 'undefined'
      ? document.querySelector('.letterbox > ' + playing.type)
      : null
    const rawTime = mediaElement && Number.isFinite(mediaElement.currentTime)
      ? mediaElement.currentTime
      : (playing.currentTime || playing.jumpToTime || 0)
    const startTime = Math.floor(rawTime)
    playing.location = 'external'

    const onServerRunning = () => {
      // Stop waiting once this playback was closed (Back) or replaced
      if (state.playing !== playing || playing.location !== 'external') return
      // torrentServerRunning() runs first and only keeps the reply for this playback
      if (state.server == null) return api.torrent.onceServerRunning(onServerRunning)
      state.playing.isReady = true

      const mediaURL = Playlist.getCurrentLocalURL(state)
      playing.externalPlayerToken = new URL(mediaURL).searchParams.get('token')
      playing.externalPlayerOpened = true
      // Until that player exits, or was handed the finished file instead of the
      // stream, the stop-seeding limit leaves its torrent on
      state.externalStreams[playing.externalPlayerToken] = playing.infoHash
      api.externalPlayer.open(
        state.saved.prefs.externalPlayerPath,
        mediaURL,
        state.window.title,
        startTime > 0 ? startTime : undefined)
    }

    if (state.server != null) onServerRunning()
    else {
      if (playing.externalPlayerRevoked) {
        playing.externalPlayerRevoked = false
        dispatch('restartPlaybackServer')
      }
      api.torrent.onceServerRunning(onServerRunning)
    }
  }

  externalPlayerNotFound () {
    const modal = this.state.modal
    if (modal && modal.id === 'unsupported-media-modal') {
      modal.externalPlayerNotFound = true
    } else {
      this.state.modal = {
        id: 'unsupported-media-modal',
        error: this.state.playing.mediaError || '',
        externalPlayerInstalled: false,
        externalPlayerNotFound: true
      }
    }
  }
}
