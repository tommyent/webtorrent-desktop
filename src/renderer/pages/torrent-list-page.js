const React = require('react')
const prettyBytes = require('prettier-bytes')

const { LinearProgress } = require('../components/controls')

const TorrentSummary = require('../lib/torrent-summary')
const TorrentPlayer = require('../lib/torrent-player')
const { dispatch, dispatcher } = require('../lib/dispatcher')
const { calculateEta } = require('../lib/time')

module.exports = class TorrentList extends React.Component {
  render () {
    const state = this.props.state

    const contents = []
    if (state.downloadPathStatus === 'missing') {
      contents.push(
        <div key='torrent-missing-path'>
          <p>Download path missing: {state.saved.prefs.downloadPath}</p>
          <p>Check that all drives are connected?</p>
          <p>Alternatively, choose a new download path
            in <a href='#' onClick={dispatcher('preferences')}>Preferences</a>
          </p>
        </div>
      )
    }
    if (state.updateAvailable) {
      contents.push(
        <p key='update-available'>
          WebTorrent {state.updateAvailable} is available. <a href='#' onClick={dispatcher('openReleasePage')}>See what's new and download it</a>
        </p>
      )
    }
    const torrentElems = TorrentSummary.getDisplayOrder(state).map(
      (torrentSummary) => this.renderTorrent(torrentSummary)
    )
    contents.push(...torrentElems)
    if (state.search && !torrentElems.length) {
      contents.push(
        <p key='no-matches'>
          No torrent or file name matches “{state.search}”. <a href='#' onClick={dispatcher('search', '')}>Clear search</a>
        </p>
      )
    }
    contents.push(
      <div key='torrent-placeholder' className='torrent-placeholder'>
        <span className='ellipsis'>Drop a torrent file here or paste a magnet link</span>
      </div>
    )

    return (
      <div
        key='torrent-list'
        className='torrent-list'
        onContextMenu={dispatcher('openTorrentListContextMenu')}
      >
        {contents}
      </div>
    )
  }

  renderTorrent (torrentSummary) {
    const state = this.props.state
    const infoHash = torrentSummary.infoHash
    const isSelected = infoHash && state.selectedInfoHash === infoHash

    // Background image: show some nice visuals, like a frame from the movie, if possible
    const style = {}
    if (torrentSummary.posterFileName) {
      const gradient = 'linear-gradient(to bottom, rgba(0, 0, 0, 0.4) 0%, rgba(0, 0, 0, 0.4) 100%)'
      const posterPath = TorrentSummary.getPosterPath(torrentSummary)
      style.backgroundImage = `${gradient}, url('${posterPath}')`
    }

    // Foreground: name of the torrent, basic info like size, play button,
    // cast buttons if available, and delete
    const classes = ['torrent']
    if (isSelected) classes.push('selected')
    if (!infoHash) classes.push('disabled')
    if (!torrentSummary.torrentKey) throw new Error('Missing torrentKey')
    return (
      <div
        id={torrentSummary.testID && ('torrent-' + torrentSummary.testID)}
        key={torrentSummary.torrentKey}
        style={style}
        className={classes.join(' ')}
        onContextMenu={infoHash && dispatcher('openTorrentContextMenu', infoHash)}
        onClick={infoHash && dispatcher('toggleSelectTorrent', infoHash)}
      >
        {this.renderTorrentMetadata(torrentSummary)}
        {infoHash ? this.renderTorrentButtons(torrentSummary) : null}
        {this.renderRemovalBox(torrentSummary)}
        {isSelected ? this.renderTorrentDetails(torrentSummary) : null}
        <hr />
      </div>
    )
  }

  // Show name, download status, % complete
  renderTorrentMetadata (torrentSummary) {
    const name = torrentSummary.name || 'Loading torrent…'
    const originalTitle = torrentSummary.originalName && torrentSummary.originalName !== name
      ? torrentSummary.originalName
      : undefined
    const elements = [(
      <button
        type='button' key='name' className='name ellipsis'
        title={originalTitle}
        aria-expanded={this.props.state.selectedInfoHash === torrentSummary.infoHash}
        onClick={dispatcher('toggleSelectTorrent', torrentSummary.infoHash)}
      >{name}
      </button>
    )]

    // If it's downloading/seeding then show progress info
    const prog = torrentSummary.progress
    const state = this.props.state
    // Set while a torrent is slow to start: see TorrentController.checkFolders
    const folderStatus = (state.folderStatus || {})[torrentSummary.path || state.saved.prefs.downloadPath]
    const folderProblem = folderStatus === 'stalled'
      ? 'Download folder not responding'
      : folderStatus === 'missing' ? 'Download folder missing' : null
    let progElems
    if (torrentSummary.error) {
      // The switch stays: switching it on checks the path again
      progElems = [renderActiveSwitch(), getErrorMessage(torrentSummary)]
    } else if (torrentSummary.status !== 'paused' && prog) {
      progElems = [
        renderActiveSwitch(),
        renderTorrentStatus(),
        renderProgressBar(),
        renderPercentProgress(),
        renderTotalProgress(),
        renderPeers(),
        // Until its files are checked a torrent transfers no file data: the
        // speed is only peer chatter, and a time left from it means nothing
        prog.ready && renderSpeeds(),
        prog.ready && renderEta()
      ]
    } else {
      progElems = [
        renderActiveSwitch(),
        renderTorrentStatus()
      ]
    }
    elements.push(
      <div key='progress-info' className='ellipsis'>
        {progElems}
      </div>
    )

    return (<div key='metadata' className='metadata'>{elements}</div>)

    // On (green) while the torrent runs, including while it starts
    function renderActiveSwitch () {
      const isActive = ['new', 'downloading', 'seeding'].includes(torrentSummary.status)
      return (
        <button
          type='button'
          role='switch'
          key='active-switch'
          className='torrent-switch'
          aria-checked={isActive}
          aria-label={'Torrent activity for ' + name}
          title={isActive ? 'Pause' : 'Start'}
          onClick={dispatcher('toggleTorrent', torrentSummary.torrentKey)}
        />
      )
    }

    function renderProgressBar () {
      const progress = Math.floor(100 * prog.progress)
      const styles = {
        wrapper: {
          display: 'inline-block',
          marginRight: 8
        },
        progress: {
          height: 8,
          width: 30
        }
      }
      return (
        <div key='progress-bar' style={styles.wrapper}>
          <LinearProgress style={styles.progress} mode='determinate' value={progress} />
        </div>
      )
    }

    function renderPercentProgress () {
      const progress = Math.floor(100 * prog.progress)
      return (<span key='percent-progress'>{progress}%</span>)
    }

    function renderTotalProgress () {
      const downloaded = prettyBytes(prog.downloaded)
      const total = prettyBytes(prog.length || 0)
      if (downloaded === total) {
        return (<span key='total-progress'>{downloaded}</span>)
      } else {
        return (<span key='total-progress'>{downloaded} / {total}</span>)
      }
    }

    function renderPeers () {
      if (!Number.isFinite(prog.numPeers)) return
      const count = prog.numPeers === 1 ? 'peer' : 'peers'
      return (<span key='peers'>{prog.numPeers} {count}</span>)
    }

    function renderSpeeds () {
      let str = ''
      if (prog.downloadSpeed > 0) str += ' ↓ ' + prettyBytes(prog.downloadSpeed) + '/s'
      if (prog.uploadSpeed > 0) str += ' ↑ ' + prettyBytes(prog.uploadSpeed) + '/s'
      if (str === '') return
      return (<span key='download'>{str}</span>)
    }

    function renderEta () {
      const downloaded = prog.downloaded
      const total = prog.length || 0
      const missing = total - downloaded
      const downloadSpeed = prog.downloadSpeed
      if (downloadSpeed === 0 || missing === 0) return

      const etaStr = calculateEta(missing, downloadSpeed)

      return (<span key='eta'>{etaStr}</span>)
    }

    function renderTorrentStatus () {
      let status
      if (torrentSummary.status === 'paused') {
        status = torrentSummary.completed ? 'Not seeding' : 'Paused'
      } else if (torrentSummary.status === 'downloading') {
        if (!prog || !prog.ready) status = folderProblem || 'Checking files'
        else if (prog.progress === 1 && !prog.done) status = 'Finalizing…'
        else if (prog.numPeers === 0 && prog.downloadSpeed === 0) status = 'Waiting for peers'
        else status = 'Downloading'
      } else if (torrentSummary.status === 'seeding') {
        status = 'Seeding'
      } else if (torrentSummary.status === 'new') {
        status = folderProblem || 'Starting…'
      } else {
        status = ''
      }
      return (<span key='torrent-status'>{status}</span>)
    }
  }

  // Download button toggles between torrenting (DL/seed) and paused
  // Play button starts streaming the torrent immediately, unpausing if needed
  renderTorrentButtons (torrentSummary) {
    const infoHash = torrentSummary.infoHash

    // Only show the play/dowload buttons for torrents that contain playable media
    let playButton
    if (!torrentSummary.error && TorrentPlayer.isPlayableTorrentSummary(torrentSummary)) {
      playButton = (
        <button
          type='button'
          key='play-button'
          title='Start streaming'
          aria-label='Start streaming'
          className='icon play'
          onClick={dispatcher('playFile', infoHash)}
        >
          play_circle_outline
        </button>
      )
    }

    return (
      <div className='torrent-controls'>
        {playButton}
      </div>
    )
  }

  // Checked rows (shown as an X) are removed together from the header's Remove button
  renderRemovalBox (torrentSummary) {
    const isMarked = this.props.state.removalSelection.includes(torrentSummary.torrentKey)
    return (
      <button
        type='button'
        role='checkbox'
        key='remove-select'
        className='icon remove-select'
        aria-checked={isMarked}
        aria-label={'Select ' + (torrentSummary.name || 'torrent') + ' for removal'}
        title='Select for removal (Shift-click selects the rows in between)'
        onClick={e => {
          e.stopPropagation()
          dispatch('toggleRemovalSelection', torrentSummary.torrentKey, e.shiftKey)
        }}
      >
        {isMarked ? 'close' : ''}
      </button>
    )
  }

  // Show files, per-file download status and play buttons, and so on
  renderTorrentDetails (torrentSummary) {
    let filesElement
    if (torrentSummary.error || !torrentSummary.files) {
      let message = ''
      if (torrentSummary.error === 'path-missing') {
        // Special case error: this torrent's download dir or file is missing
        message = 'Missing path: ' + TorrentSummary.getFileOrFolder(torrentSummary)
      } else if (torrentSummary.error) {
        // General error for this torrent: just show the message
        message = torrentSummary.error.message || torrentSummary.error
      } else if (torrentSummary.status === 'paused') {
        // No file info, no infohash, and we're not trying to download from the DHT
        message = 'Failed to load torrent info. Click the download button to try again…'
      } else {
        // No file info, no infohash, trying to load from the DHT
        message = 'Downloading torrent info…'
      }
      filesElement = (
        <div key='files' className='files warning'>
          {message}
        </div>
      )
    } else {
      // We do know the files. List them and show download stats for each one
      const sortByName = this.props.state.saved.prefs.sortByName
      const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
      let fileRows = torrentSummary.files
        .map((file, index) => ({ file, index }))
        .filter(({ file }) => !file.path.split(/[\\/]/).includes('.____padding_file'))

      if (sortByName) {
        fileRows = fileRows.sort((a, b) => collator.compare(a.file.name, b.file.name))
      }

      fileRows = fileRows.map((obj) => this.renderFileRow(torrentSummary, obj.file, obj.index))

      filesElement = (
        <div key='files' className='files'>
          <table>
            <tbody>
              {fileRows}
            </tbody>
          </table>
        </div>
      )
    }

    return (
      <div key='details' className='torrent-details'>
        {filesElement}
      </div>
    )
  }

  // Show a single torrentSummary file in the details view for a single torrent
  renderFileRow (torrentSummary, file, index) {
    // First, find out how much of the file we've downloaded
    // Are we even torrenting it?
    const isSelected = torrentSummary.selections && torrentSummary.selections[index]
    let isDone = false // Are we finished torrenting it?
    let progress = ''
    if (torrentSummary.progress && torrentSummary.progress.files &&
        torrentSummary.progress.files[index]) {
      const fileProg = torrentSummary.progress.files[index]
      isDone = fileProg.numPiecesPresent === fileProg.numPieces
      progress = Math.floor(100 * fileProg.numPiecesPresent / fileProg.numPieces) + '%'
    }

    // Second, for media files where we saved our position, show how far we got
    let positionElem
    if (file.currentTime) {
      // Radial progress bar. 0% = start from 0:00, 270% = 3/4 of the way thru
      positionElem = this.renderRadialProgressBar(file.currentTime / file.duration)
    }

    // Finally, render the file as a table row
    const isPlayable = TorrentPlayer.isPlayable(file)
    const infoHash = torrentSummary.infoHash
    let icon
    let handleClick
    if (isPlayable) {
      icon = 'play_arrow' /* playable? add option to play */
      handleClick = dispatcher('playFile', infoHash, index)
    } else {
      icon = 'description' /* file icon, opens in OS default app */
      handleClick = isDone
        ? dispatcher('openPath', infoHash, index)
        : (e) => e.stopPropagation() // noop if file is not ready
    }
    // TODO: add a css 'disabled' class to indicate that a file cannot be opened/streamed
    let rowClass = ''
    if (!isSelected) rowClass = 'disabled' // File deselected, not being torrented
    if (!isDone && !isPlayable) rowClass = 'disabled' // Can't open yet, can't stream
    return (
      <tr key={index} onClick={handleClick}>
        <td className={'col-icon ' + rowClass}>
          {positionElem}
          <i className='icon'>{icon}</i>
        </td>
        <td className={'col-name ' + rowClass}>
          <button type='button' className='file-name' onClick={handleClick} disabled={rowClass === 'disabled'}>{file.name}</button>
        </td>
        <td className={'col-progress ' + rowClass}>
          {isSelected ? progress : ''}
        </td>
        <td className={'col-size ' + rowClass}>
          {prettyBytes(file.length)}
        </td>
        <td
          className='col-select'
        >
          <button
            type='button' className='icon deselect-file' aria-label={(isSelected ? 'Deselect ' : 'Select ') + file.name}
            onClick={dispatcher('toggleTorrentFile', infoHash, index)}
          >{isSelected ? 'close' : 'add'}
          </button>
        </td>
      </tr>
    )
  }

  renderRadialProgressBar (fraction, cssClass) {
    const rotation = 360 * fraction
    const transformFill = { transform: 'rotate(' + (rotation / 2) + 'deg)' }
    const transformFix = { transform: 'rotate(' + rotation + 'deg)' }

    return (
      <div key='radial-progress' className={'radial-progress ' + cssClass}>
        <div className='circle'>
          <div className='mask full' style={transformFill}>
            <div className='fill' style={transformFill} />
          </div>
          <div className='mask half'>
            <div className='fill' style={transformFill} />
            <div className='fill fix' style={transformFix} />
          </div>
        </div>
        <div className='inset' />
      </div>
    )
  }
}

function getErrorMessage (torrentSummary) {
  const err = torrentSummary.error
  if (err === 'path-missing') {
    return (
      <span key='path-missing'>
        Path missing.<br />
        Put it back and switch the torrent on, or delete the torrent.
      </span>
    )
  }
  return 'Error'
}
