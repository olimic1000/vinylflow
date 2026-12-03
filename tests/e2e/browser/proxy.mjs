// Host 127.0.0.1:PROXY_PORT (8765) -> docker exec pipe -> container 127.0.0.1:8000 (container stays --network none).
// Set CONTAINER to bridge into another container than vinylflow-browser, PROXY_PORT for another port.
import net from 'node:net';
import { spawn } from 'node:child_process';
const CONTAINER = process.env.CONTAINER || 'vinylflow-browser';
const PROXY_PORT = Number(process.env.PROXY_PORT || 8765);   // the scripts read the same variable (app.mjs)
net.createServer(sock => {
  const p = spawn('docker', ['exec', '-i', CONTAINER, 'python', '/b/pipe.py'], { stdio: ['pipe', 'pipe', 'ignore'] });
  const end = () => { try { sock.destroy(); } catch {} try { p.kill(); } catch {} };
  // A pipe that broke (container gone, server not up yet, no docker binary) closes this one
  // connection; it must never crash the proxy for the next ones.
  for (const stream of [sock, p, p.stdin, p.stdout]) stream.on('error', end);
  sock.pipe(p.stdin); p.stdout.pipe(sock);
  // 'close' (not 'exit'): stdout has been fully read, so the last bytes reach the browser
  sock.on('close', end); p.on('close', () => sock.end());
})
  .on('error', e => { console.error(`proxy: ${e.code === 'EADDRINUSE' ? `127.0.0.1:${PROXY_PORT} is in use (set PROXY_PORT)` : e.message}`); process.exit(1); })
  .listen(PROXY_PORT, '127.0.0.1', () => console.log(`proxy on 127.0.0.1:${PROXY_PORT} -> ${CONTAINER}`));
