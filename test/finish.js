// A test that waits for something that never happens leaves Node with nothing to do, and Node then
// exits 0 with the remaining checks never run. This makes that a failure.
module.exports = test => {
  let pending = true
  const settled = () => { pending = false }
  test.then(settled, settled)
  process.on('beforeExit', () => {
    if (!pending) return
    console.error('The test stopped before its end: something it waited for never happened')
    process.exitCode = 1
  })
}
