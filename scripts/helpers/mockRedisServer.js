const net = require('net');

function parseRespCommands(buffer) {
  const commands = [];
  let offset = 0;
  while (offset < buffer.length) {
    if (buffer[offset] !== 42) break; // '*'
    const lineEnd = buffer.indexOf('\r\n', offset);
    if (lineEnd === -1) break;
    const argc = parseInt(buffer.slice(offset + 1, lineEnd).toString('utf8'), 10);
    if (Number.isNaN(argc)) break;

    let pos = lineEnd + 2;
    const args = [];
    let incomplete = false;
    for (let i = 0; i < argc; i++) {
      if (pos >= buffer.length || buffer[pos] !== 36) { incomplete = true; break; }
      const lenEnd = buffer.indexOf('\r\n', pos);
      if (lenEnd === -1) { incomplete = true; break; }
      const len = parseInt(buffer.slice(pos + 1, lenEnd).toString('utf8'), 10);
      const dataStart = lenEnd + 2;
      const dataEnd = dataStart + len;
      if (dataEnd + 2 > buffer.length) { incomplete = true; break; }
      args.push(buffer.slice(dataStart, dataEnd).toString('utf8'));
      pos = dataEnd + 2;
    }
    if (incomplete) break;
    commands.push(args);
    offset = pos;
  }
  return { commands, remaining: buffer.slice(offset) };
}

function encodeBulk(val) {
  if (val === null || val === undefined) return '$-1\r\n';
  const s = String(val);
  return `$${Buffer.byteLength(s, 'utf8')}\r\n${s}\r\n`;
}

function encodeArray(items) {
  return `*${items.length}\r\n${items.map((x) => (typeof x === 'number' ? `:${x}\r\n` : encodeBulk(x))).join('')}`;
}

function createMockRedisServer() {
  const subscribers = new Map(); // channel -> Set<socket>
  const rateCounters = new Map(); // key -> { count, expiresAt }
  const sockets = new Set();

  const server = net.createServer((socket) => {
    sockets.add(socket);
    let buf = Buffer.alloc(0);

    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const { commands, remaining } = parseRespCommands(buf);
      buf = remaining;

      for (const args of commands) {
        const cmd = (args[0] || '').toUpperCase();
        if (cmd === 'PING') {
          socket.write('+PONG\r\n');
        } else if (cmd === 'QUIT') {
          socket.write('+OK\r\n');
          socket.end();
        } else if (cmd === 'HELLO') {
          socket.write("-ERR unknown command 'HELLO'\r\n");
        } else if (cmd === 'CLIENT' || cmd === 'SELECT') {
          socket.write('+OK\r\n');
        } else if (cmd === 'INFO') {
          const info = '# Server\r\nredis_version:7.0.0\r\nloading:0\r\n';
          socket.write(encodeBulk(info));
        } else if (cmd === 'SUBSCRIBE') {
          const channels = args.slice(1);
          channels.forEach((ch, idx) => {
            if (!subscribers.has(ch)) subscribers.set(ch, new Set());
            subscribers.get(ch).add(socket);
            socket.write(encodeArray(['subscribe', ch, idx + 1]));
          });
        } else if (cmd === 'PUBLISH') {
          const ch = args[1];
          const msg = args[2];
          const targets = subscribers.get(ch);
          let delivered = 0;
          if (targets) {
            for (const subSock of targets) {
              if (!subSock.destroyed) {
                subSock.write(encodeArray(['message', ch, msg]));
                delivered++;
              }
            }
          }
          socket.write(`:${delivered}\r\n`);
        } else if (cmd === 'EVAL') {
          // Handles REDIS_RATE_LIMIT_LUA: EVAL <script> 1 <key> <windowMs>
          const key = args[3];
          const windowMs = parseInt(args[4] || '60000', 10);
          const now = Date.now();
          let entry = rateCounters.get(key);
          if (!entry || now > entry.expiresAt) {
            entry = { count: 1, expiresAt: now + windowMs };
            rateCounters.set(key, entry);
          } else {
            entry.count += 1;
          }
          const ttl = Math.max(0, entry.expiresAt - now);
          socket.write(encodeArray([entry.count, ttl]));
        } else {
          socket.write('+OK\r\n');
        }
      }
    });

    const cleanup = () => {
      sockets.delete(socket);
      for (const set of subscribers.values()) {
        set.delete(socket);
      }
    };
    socket.on('close', cleanup);
    socket.on('error', cleanup);
  });

  return {
    start(port = 0) {
      return new Promise((resolve) => {
        server.listen(port, '127.0.0.1', () => {
          resolve({ port: server.address().port, url: `redis://127.0.0.1:${server.address().port}` });
        });
      });
    },
    dropAllClients() {
      for (const s of Array.from(sockets)) {
        try { s.destroy(); } catch (_) {}
      }
    },
    stop() {
      return new Promise((resolve) => {
        this.dropAllClients();
        server.close(() => resolve());
      });
    },
  };
}

module.exports = { createMockRedisServer };
