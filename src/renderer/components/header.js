const React = require('react')

const { dispatch, dispatcher } = require('../lib/dispatcher')
const config = require('../lib/config')
const { getDisplayOrder, getRemovalSelection, getSortBy } = require('../lib/torrent-summary')

class Header extends React.Component {
  render () {
    const state = this.props.state
    const loc = state.location
    const removalCount = getRemovalSelection(state).length
    return (
      <div
        className='header'
        onMouseMove={dispatcher('mediaMouseMoved')}
        onMouseEnter={dispatcher('mediaControlsMouseEnter')}
        onMouseLeave={dispatcher('mediaControlsMouseLeave')}
        role='navigation'
      >
        {this.getTitle()}
        <div className='nav left float-left'>
          <button
            type='button'
            className={'icon back ' + (loc.hasBack() ? '' : 'disabled')}
            title='Back'
            onClick={dispatcher('back')}
            disabled={!loc.hasBack()}
            aria-label='Back'
          >
            chevron_left
          </button>
          <button
            type='button'
            className={'icon forward ' + (loc.hasForward() ? '' : 'disabled')}
            title='Forward'
            onClick={dispatcher('forward')}
            disabled={!loc.hasForward()}
            aria-label='Forward'
          >
            chevron_right
          </button>
        </div>
        <div className='nav right float-right'>
          {loc.url() === 'home' && removalCount > 0 && (
            <button
              type='button'
              className='select-all'
              onClick={dispatcher('selectAllForRemoval')}
            >
              {removalCount === getDisplayOrder(state).length ? 'Select none' : 'Select all'}
            </button>
          )}
          {loc.url() === 'home' && removalCount > 0 && (
            <button
              type='button'
              className='remove-selected'
              aria-label={'Remove ' + removalCount + ' selected torrents'}
              onClick={dispatcher('confirmRemoveSelected')}
            >
              Remove ({removalCount})
            </button>
          )}
          {loc.url() === 'home' && (
            // An icon until it's clicked or holds text; the label passes clicks on the icon to the field
            <label className='torrent-search' title='Search torrents and their files'>
              <i className='icon'>search</i>
              <input
                type='search'
                placeholder='Search'
                aria-label='Search torrents and their files'
                value={state.search}
                onChange={e => dispatch('search', e.target.value)}
              />
            </label>
          )}
          {loc.url() === 'home' && (
            <select
              className='torrent-sort'
              aria-label='Sort torrents'
              title='Sort torrents'
              value={getSortBy(state.saved.prefs)}
              onChange={e => {
                // Read once: the first dispatch redraws the menu with the old choice
                const sortBy = e.target.value
                dispatch('updatePreferences', 'sortBy', sortBy)
                // sortCompletedFirst is what versions before 0.26.6 read
                dispatch('updatePreferences', 'sortCompletedFirst', sortBy === 'completed')
              }}
            >
              <option value='added'>Recently added</option>
              <option value='completed'>Completed first</option>
              <option value='name'>Name</option>
              <option value='size'>Size</option>
              <option value='progress'>Progress</option>
            </select>
          )}
          {this.getAddButton()}
        </div>
      </div>
    )
  }

  getTitle () {
    if (config.PLATFORM !== 'darwin') return null
    const state = this.props.state
    // The Remove button needs the room; the list's title is just the app name
    if (state.location.url() === 'home' && getRemovalSelection(state).length > 0) return null
    return (<div className='title ellipsis'>{state.window.title}</div>)
  }

  getAddButton () {
    const state = this.props.state
    if (state.location.url() !== 'home') return null
    return (
      <button
        type='button'
        className='icon add'
        title='Add torrent'
        onClick={dispatcher('openFiles')}
      >
        add
      </button>
    )
  }
}

module.exports = Header
