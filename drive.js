import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';

const run = promisify(execFile);
const library = 'pinkdrive:PinkStream';
const mime = new Map(Object.entries({
  mp4:'video/mp4', m4v:'video/mp4', mov:'video/quicktime', mkv:'video/x-matroska',
  webm:'video/webm', avi:'video/x-msvideo', ts:'video/mp2t', mp3:'audio/mpeg',
  m4a:'audio/mp4', flac:'audio/flac', wav:'audio/wav', ogg:'audio/ogg', aac:'audio/aac'
}));
const typeFor = name => mime.get(path.extname(name).slice(1).toLowerCase());
const problem = (status, message) => Object.assign(new Error(message), { status });
const wrap = fn => (req,res) => Promise.resolve(fn(req,res)).catch(err => {
  if (res.headersSent) return res.destroy();
  res.status(err.status || 503).json({error:err.status ? err.message :
    'Google Drive is unavailable. Run Connect-Google-Drive.command, then choose Refresh.'});
});

export function requestedRange(header,size) {
  if (header === undefined) return {start:0, length:size, partial:false};
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || !size || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0,size-Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]),size-1) : size-1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start>end || start>=size) return null;
  return {start,length:end-start+1,partial:true};
}

const defaultRclone = ['/opt/homebrew/bin/rclone','/usr/local/bin/rclone'].find(existsSync) || 'rclone';

export function registerDriveRoutes(app, { findTorrent, downloadDir, executable=defaultRclone }) {
  let index = new Map();
  let refreshed = 0, pending;
  const uploading = new Map();
  async function files(force=false) {
    if (!force && Date.now()-refreshed<60000) return index;
    if (!pending) pending = (async () => {
      const { stdout } = await run(executable,['lsjson',library,'--recursive','--files-only','--no-modtime','--no-mimetype'],
        {maxBuffer:32*1024*1024,timeout:120000});
      const next = new Map();
      for (const f of JSON.parse(stdout)) {
        const name = f.Path;
        if (typeof name !== 'string' || name.split('/').some(s=>!s || s==='.' || s==='..') ||
            !typeFor(name) || !Number.isSafeInteger(f.Size) || f.Size<0) continue;
        const id = createHash('sha256').update(name).digest('hex');
        next.set(id,{id,name:path.posix.basename(name),relative:name,size:f.Size});
      }
      index=next; refreshed=Date.now();
      return index;
    })().finally(()=>{pending=null;});
    return pending;
  }

  // The host's private Drive credentials are available only from its local player.
  app.use('/api/drive',(req,res,next)=>{
    const loopback=['127.0.0.1','::1','::ffff:127.0.0.1'];
    if (!loopback.includes(req.socket.remoteAddress) ||
        !['localhost','127.0.0.1','[::1]'].includes(req.hostname) ||
        req.headers['sec-fetch-site']==='cross-site' ||
        (req.method==='POST' && req.get('X-PinkStream')!=='drive'))
      return res.status(403).json({error:'Open PinkStream on localhost on your Mac to use your private Drive.'});
    res.set('Cache-Control','private, no-store');
    res.set('Cross-Origin-Resource-Policy','same-origin');
    next();
  });
  app.get('/api/drive/files',wrap(async(req,res)=>{
    const rows = [...(await files(req.query.refresh==='1')).values()];
    res.json({files:rows});
  }));

  app.get('/api/drive/media/:id',wrap(async(req,res)=>{
    const f = (await files()).get(req.params.id);
    if (!f) throw problem(404,'File unavailable. Refresh your Drive library.');
    const range = requestedRange(req.headers.range,f.size);
    res.set('Accept-Ranges','bytes');
    if (!range) return res.status(416).set('Content-Range','bytes */'+f.size).end();
    const {start,length,partial} = range;
    const headers = {'Content-Type':typeFor(f.name),'Content-Length':String(length),'X-Content-Type-Options':'nosniff'};
    if (partial) headers['Content-Range']='bytes '+start+'-'+(start+length-1)+'/'+f.size;
    if (req.query.download==='1') headers['Content-Disposition']="attachment; filename*=UTF-8''"+encodeURIComponent(f.name);
    if (req.method==='HEAD' || !length) return res.status(partial?206:200).set(headers).end();
    const child = spawn(executable,['cat',library+'/'+f.relative,'--offset',String(start),'--count',String(length)],
      {stdio:['ignore','pipe','ignore']});
    res.once('close',()=>child.kill());
    const fail = () => {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) res.destroy();
      else res.status(502).json({error:'Drive could not read this file. Refresh the library and try again.'});
    };
    child.on('error',fail);
    child.once('close',code=>{ if(code!==0 || !res.headersSent) fail(); else res.end(); });
    child.stdout.once('readable',()=>{
      if (res.destroyed || child.stdout.readableLength===0) return;
      res.status(partial?206:200).set(headers);
      child.stdout.pipe(res,{end:false});
    });
  }));

  app.post('/api/drive/save/:hash/:index',wrap(async(req,res)=>{
    const {hash,index:idx}=req.params;
    if (!/^[0-9a-f]{40}$/i.test(hash) || !/^\d+$/.test(idx)) throw problem(400,'Invalid torrent file.');
    const torrent=await findTorrent(hash);
    const f=torrent?.files?.[Number(idx)];
    if (!f || !typeFor(f.name) || f.length<=0 || f.downloaded!==f.length)
      throw problem(409,'Wait until this media file has finished downloading.');
    const [base,source]=await Promise.all([fs.realpath(downloadDir),fs.realpath(f.path)]);
    if (!source.startsWith(base+path.sep) || path.basename(source)!==f.name) throw problem(400,'File is outside the torrent cache.');
    const stat=await fs.stat(source);
    if (!stat.isFile() || stat.size!==f.length) throw problem(409,'Local file is incomplete.');
    const dest=library+'/Torrents/'+hash+'/'+idx+'/'+f.name;
    if (!uploading.has(dest)) {
      const upload=run(executable,['copyto',source,dest,'--immutable','--drive-chunk-size','32M'],
        {maxBuffer:1024*1024}).then(()=>{refreshed=0;}).finally(()=>uploading.delete(dest));
      uploading.set(dest,upload);
    }
    await uploading.get(dest);
    res.json({saved:true});
  }));
}
