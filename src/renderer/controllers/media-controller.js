const api = require('../lib/api')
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

  mediaError (error) {
    const state = this.state
    if (state.location.url() === 'player') {
      state.playing.location = 'error'
      api.externalPlayer.check(state.saved.prefs.externalPlayerPath)
        .then(isInstalled => {
          state.modal = {
            id: 'unsupported-media-modal',
            error,
            externalPlayerInstalled: isInstalled
          }
        })
    }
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
        state.window.title)
    }

    if (state.server != null) onServerRunning()
    else api.torrent.onceServerRunning(onServerRunning)
  }

  externalPlayerNotFound () {
    const modal = this.state.modal
    if (modal && modal.id === 'unsupported-media-modal') {
      modal.externalPlayerNotFound = true
    }
  }
}
