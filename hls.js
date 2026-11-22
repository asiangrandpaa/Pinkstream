import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const FFMPEG = fs.existsSync('/opt/homebrew/bin/ffmpeg') ? '/opt/homebrew/bin/ffmpeg' : 'ffmpeg';
const FFPROBE = fs.existsSync('/opt/homebrew/bin/ffprobe') ? '/opt/homebrew/bin/ffprobe' : 'ffprobe';
const SEG_SEC = 4;

export function registerHlsRoutes(app, { client, port, downloadDir }) {
  const hlsRoot = path.join(downloadDir, 'hls');
  fs.mkdirSync(hlsRoot, { recursive: true });
  const metaCache = new Map();
  const sessions = new Map();

  function stopSession(key) {
    const s = sessions.get(key);
    if (s?.proc && !s.proc.killed) {
      try { s.proc.kill(); } catch {}
    }
    sessions.delete(key);
  }

  async function probe(hash, idx) {
    const key = `${hash}_${idx}`;
    if (metaCache.has(key)) return metaCache.get(key);
    const url = `http://127.0.0.1:${port}/api/stream/${hash}/${idx}`;
    const { stdout } = await execFileAsync(
      FFPROBE,
      ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', '-analyzeduration', '6000000', '-probesize', '6000000', url],
      { timeout: 25000 }
    );
    const info = JSON.parse(stdout || '{}');
    const duration = Math.max(4, parseFloat(info?.format?.duration || '0') || 0);
    const v = (info.streams || []).find((s) => s.codec_type === 'video');
    const a = (info.streams || []).find((s) => s.codec_type === 'audio');
    const meta = { duration, videoCodec: v?.codec_name || 'unknown', audioCodec: a?.codec_name || 'unknown' };
    metaCache.set(key, meta);
    return meta;
  }

  function startWorker(hash, idx, startSeg, meta) {
    const key = `${hash}_${idx}`;
    stopSession(key);
    const dir = path.join(hlsRoot, key);
    fs.mkdirSync(dir, { recursive: true });
    const inputUrl = `http://127.0.0.1:${port}/api/stream/${hash}/${idx}`;
    const vArgs = meta.videoCodec === 'h264' ? ['-c:v', 'copy'] : ['-c:v', 'h264_videotoolbox', '-q:v', '65', '-pix_fmt', 'yuv420p'];
    const aArgs = (meta.audioCodec === 'aac' || meta.audioCodec === 'mp3') ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k', '-ac', '2'];

    const args = [
      '-y', '-ss', String(startSeg * SEG_SEC), '-i', inputUrl,
      '-map', '0:v:0?', '-map', '0:a:0?', ...vArgs, ...aArgs,
      '-f', 'hls', '-hls_time', String(SEG_SEC), '-hls_list_size', '0',
      '-start_number', String(startSeg), '-hls_segment_type', 'mpegts',
      '-hls_flags', 'independent_segments',
      '-hls_segment_filename', path.join(dir, 'seg_%d.ts'),
      path.join(dir, 'live.m3u8')
    ];

    const proc = spawn(FFMPEG, args, { stdio: 'ignore' });
    const sess = { proc, startSeg, dir, exited: false };
    proc.on('exit', () => { sess.exited = true; });
    sessions.set(key, sess);
    return sess;
  }

  async function waitSegment(dir, segNum, sess) {
    const segPath = path.join(dir, `seg_${segNum}.ts`);
    const nextPath = path.join(dir, `seg_${segNum + 1}.ts`);
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
      if (fs.existsSync(segPath)) {
        const st = fs.statSync(segPath);
        if (st.size > 0 && (fs.existsSync(nextPath) || sess?.exited)) return segPath;
        if (st.size > 1024) {
          await new Promise((r) => setTimeout(r, 250));
          if (fs.statSync(segPath).size === st.size) return segPath;
        }
      }
      if (sess?.exited && !fs.existsSync(segPath)) return null;
      await new Promise((r) => setTimeout(r, 120));
    }
    return fs.existsSync(segPath) ? segPath : null;
  }

  app.get('/api/hls/:infoHash/:fileIndex/index.m3u8', async (req, res) => {
    try {
      const hash = req.params.infoHash.toLowerCase();
      const idx = Number(req.params.fileIndex);
      const torrent = client.torrents.find((t) => t.infoHash.toLowerCase() === hash);
      if (!torrent || !torrent.ready || !torrent.files[idx]) return res.status(404).send('Not ready');
      const meta = await probe(hash, idx);
      const total = Math.max(1, Math.ceil(meta.duration / SEG_SEC));
      const lines = ['#EXTM3U', '#EXT-X-VERSION:3', `#EXT-X-TARGETDURATION:${SEG_SEC}`, '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD'];
      for (let i = 0; i < total; i++) {
        const dur = i === total - 1 ? Math.max(0.5, meta.duration - i * SEG_SEC).toFixed(3) : SEG_SEC.toFixed(3);
        lines.push(`#EXTINF:${dur},`, `seg_${i}.ts`);
      }
      lines.push('#EXT-X-ENDLIST');
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.setHeader('Cache-Control', 'no-store');
      res.send(lines.join('\n') + '\n');
    } catch (err) {
      res.status(500).send(err.message);
    }
  });

  app.get('/api/hls/:infoHash/:fileIndex/seg_:segNum.ts', async (req, res) => {
    try {
      const hash = req.params.infoHash.toLowerCase();
      const idx = Number(req.params.fileIndex);
      const segNum = Number(req.params.segNum);
      const key = `${hash}_${idx}`;
      const dir = path.join(hlsRoot, key);
      const segPath = path.join(dir, `seg_${segNum}.ts`);
      if (fs.existsSync(segPath) && fs.statSync(segPath).size > 0) {
        res.setHeader('Content-Type', 'video/MP2T');
        return fs.createReadStream(segPath).pipe(res);
      }
      const meta = await probe(hash, idx);
      let sess = sessions.get(key);
      if (!sess || sess.exited || segNum < sess.startSeg || segNum > sess.startSeg + 25) {
        sess = startWorker(hash, idx, segNum, meta);
      }
      const ready = await waitSegment(dir, segNum, sess);
      if (!ready) return res.status(504).send('Segment timeout');
      res.setHeader('Content-Type', 'video/MP2T');
      fs.createReadStream(ready).pipe(res);
    } catch (err) {
      res.status(500).send(err.message);
    }
  });
}
