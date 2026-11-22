import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const torrentJs = path.join(__dirname, '..', 'node_modules', 'webtorrent', 'lib', 'torrent.js');

if (fs.existsSync(torrentJs)) {
  let content = fs.readFileSync(torrentJs, 'utf8');
  let changed = false;

  const targetHash = 'arr2hex(parsedTorrent.infoHash).substring(0, 7)';
  const replacementHash = "(typeof parsedTorrent.infoHash === 'string' ? parsedTorrent.infoHash : arr2hex(parsedTorrent.infoHash)).substring(0, 7)";
  if (content.includes(targetHash)) {
    content = content.replaceAll(targetHash, replacementHash);
    changed = true;
  }

  // Increase per-peer request pipeline for fast 4K streaming (32 blocks = 512 KB minimum)
  if (content.includes('const PIPELINE_MAX_DURATION = 1')) {
    content = content.replace('const PIPELINE_MIN_DURATION = 0.5', 'const PIPELINE_MIN_DURATION = 2');
    content = content.replace('const PIPELINE_MAX_DURATION = 1', 'const PIPELINE_MAX_DURATION = 4');
    changed = true;
  }
  if (content.includes('let length = 2 + Math.ceil(duration * wire.downloadSpeed() / Piece.BLOCK_LENGTH)')) {
    content = content.replace(
      'let length = 2 + Math.ceil(duration * wire.downloadSpeed() / Piece.BLOCK_LENGTH)',
      'let length = 32 + Math.ceil(duration * wire.downloadSpeed() / Piece.BLOCK_LENGTH)'
    );
    changed = true;
  }

  // Drop/hotswap slow or stalled peers in 6s instead of 30s
  if (content.includes('const PIECE_TIMEOUT = 30_000')) {
    content = content.replace('const PIECE_TIMEOUT = 30_000', 'const PIECE_TIMEOUT = 6_000');
    changed = true;
  }
  if (content.includes('const CHOKE_TIMEOUT = 5_000')) {
    content = content.replace('const CHOKE_TIMEOUT = 5_000', 'const CHOKE_TIMEOUT = 2_000');
    changed = true;
  }

  if (changed) {
    fs.writeFileSync(torrentJs, content, 'utf8');
    console.log('Patched webtorrent/lib/torrent.js for fast start, seeking, and pipelining.');
  }
}
