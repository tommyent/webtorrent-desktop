const fs = require('fs')
const http = require('http')
const path = require('path')
const { randomBytes } = require('crypto')

// The media types WebTorrent's server names (it uses mime/lite). It sends every
// other file, .mkv and .flac included, as plain bytes, and so does this.
const TYPES = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.ogv': 'video/ogg',
  '.mpg': 'video/mpeg',
  '.mpeg': 'video/mpeg',
  '.mp3': 'audio/mpeg',
  '.mp2': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.spx': 'audio/ogg',
  '.wav': 'audio/wav'
}

// A single WebTorrent server stays on loopback. Opaque, revocable grants allow
// only file URLs; directory listings and unauthorised origins never reach it.
module.exports = class StreamServer {
  constructor (client) {
    this.grants = new Map()
    this.server = client.createServer({ origin: 'null' }, 'node')
    const handle = this.server.wrapRequest.bind(this.server)
    this.server.wrapRequest = (req, res) => {
      const host = '127.0.0.1:' + this.server.address().port
      const url = parseRequestURL(req.url, 'http://' + host)
      if (!url) {
        res.writeHead(400).end()
        return
      }
      const grant = this.grants.get(url.searchParams.get('token'))
      if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== 'null') ||
          !grant || !grant.paths.has(url.pathname) || !['GET', 'HEAD'].includes(req.method)) {
        res.writeHead(403).end()
        return
      }
      grant.responses.add(res)
      res.once('close', () => grant.responses.delete(res))
      if (grant.disk) return serveFromDisk(grant.disk.get(url.pathname), req, res)
      handle(req, res)
    }
    this.ready = new Promise((resolve, reject) => {
      this.server.server.once('error', reject)
      this.server.listen(0, '127.0.0.1', () => resolve(this.server.address().port))
    })
  }

  async grant (torrent, fileIndex) {
    const port = await this.ready
    const token = randomBytes(32).toString('hex')
    const files = torrent.files.map(file => file.path.replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/'))
    const pathname = file => '/webtorrent/' + torrent.infoHash + '/' + file
    const paths = new Set(files.filter((file, index) => fileIndex === undefined || index === fileIndex).map(pathname))
    const responses = new Set()
    // A finished torrent that is switched off isn't in the client (torrent is a
    // stand-in for it): its files are read from disk, so playing it doesn't seed it
    const disk = torrent.disk && new Map(torrent.files.map((file, index) =>
      [pathname(files[index]), path.join(torrent.path, file.path)]))
    this.grants.set(token, { paths, responses, disk })
    return {
      torrentKey: torrent.key,
      disk: !!disk,
      localURL: 'http://127.0.0.1:' + port + '/webtorrent/' + torrent.infoHash,
      filePaths: files.map(file => file + '?token=' + token),
      token,
      release: () => {
        this.grants.delete(token)
        for (const response of responses) response.destroy()
      },
      baseURL: 'http://127.0.0.1:' + port
    }
  }

  async cast (torrent, fileIndex, address) {
    const grant = await this.grant(torrent, fileIndex)
    const proxy = http.createServer((req, res) => {
      const url = parseRequestURL(req.url, 'http://localhost')
      if (!url) return res.writeHead(400).end()
      if (req.headers.host !== address + ':' + proxy.address().port ||
          url.searchParams.get('token') !== grant.token ||
          !this.grants.get(grant.token)?.paths.has(url.pathname) ||
          !['GET', 'HEAD'].includes(req.method)) return res.writeHead(403).end()
      const upstream = http.request(grant.baseURL + req.url, {
        method: req.method, headers: { range: req.headers.range || '' }
      }, response => {
        res.writeHead(response.statusCode, { ...response.headers, 'access-control-allow-origin': '*' })
        response.pipe(res)
      })
      upstream.on('error', () => res.destroy())
      res.on('close', () => upstream.destroy())
      upstream.end()
    })
    await new Promise((resolve, reject) => {
      proxy.once('error', reject)
      proxy.listen(0, address, resolve)
    })
    return {
      ...grant,
      networkAddress: address,
      networkURL: 'http://' + address + ':' + proxy.address().port + '/webtorrent/' + torrent.infoHash,
      release: () => { grant.release(); proxy.close(); proxy.closeAllConnections() }
    }
  }
}

// Answers as WebTorrent's server does for a file in a torrent: all of it, or one
// byte range. The file is sent as it is now, at its size now: one the user has
// edited since (new tags, say) plays, where starting the torrent would overwrite it.
function serveFromDisk (filePath, req, res) {
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) return res.writeHead(404).end()
    const headers = {
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-cache, no-store, must-revalidate, max-age=0',
      Expires: '0',
      'Content-Type': TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      // For DLNA players, as WebTorrent's server sends them
      'transferMode.dlna.org': 'Streaming',
      'contentFeatures.dlna.org': 'DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000'
    }
    if (req.headers.origin) headers['Access-Control-Allow-Origin'] = req.headers.origin
    let start = 0
    let end = stat.size - 1
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '')
    if (range && (range[1] || range[2])) {
      if (!range[1]) start = Math.max(0, stat.size - Number(range[2])) // the last N bytes
      else {
        start = Number(range[1])
        if (range[2]) end = Math.min(Number(range[2]), end)
      }
      if (start > end) return res.writeHead(416, { 'Content-Range': 'bytes */' + stat.size }).end()
      headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`
    }
    headers['Content-Length'] = end - start + 1
    res.writeHead(headers['Content-Range'] ? 206 : 200, headers)
    if (req.method === 'HEAD' || !stat.size) return res.end()
    const stream = fs.createReadStream(filePath, { start, end })
    stream.on('error', () => res.destroy())
    res.on('close', () => stream.destroy())
    stream.pipe(res)
  })
}

function parseRequestURL (reqUrl, base) {
  try {
    return new URL(reqUrl, base)
  } catch {
    return null
  }
}
