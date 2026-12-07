// The other unit tests end through finish.js. This checks it does what they rely on.
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')

const ends = promise => spawnSync(process.execPath, ['-e', `require('./finish')(${promise})`], { cwd: __dirname, encoding: 'utf8' })

assert.equal(ends('Promise.resolve()').status, 0, 'a test that finishes passes')
const hung = ends('new Promise(() => {})')
assert.equal(hung.status, 1, 'a test that stops while it is still waiting fails')
assert.match(hung.stderr, /stopped before its end/)

console.log('Finish passed: a finished test passes, a test left waiting fails')
