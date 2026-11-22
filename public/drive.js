let driveFiles = [];
const driveSaves = new Map();

async function driveApi(route, options) {
  const workerUrl = (state.colabWorkerUrl || '').replace(/\/+$/, '');
  const base = workerUrl ? `${workerUrl}/` : '/api/drive/';
  const response = await fetch(base + route, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Drive request failed.');
  return data;
}

async function loadDriveLibrary(refresh=false) {
  const status = $('#driveStatus');
  status.textContent = 'Opening My Drive / PinkStream…';
  try {
    const data = await driveApi('files'+(refresh?'?refresh=1':''));
    driveFiles = data.files || [];
    const select = $('#driveFile');
    select.replaceChildren();
    for (const f of driveFiles) select.add(new Option(f.relative+' · '+formatBytes(f.size), f.id));
    $('#playDrive').disabled = !driveFiles.length;
    select.hidden = !driveFiles.length;
    status.textContent = driveFiles.length ? 'My Drive / PinkStream' :
      'Your Drive folder is empty. Paste a magnet link above to download straight to Google Drive.';
    return driveFiles;
  } catch (e) {
    status.textContent=e.message;
    $('#driveFile').hidden=true;
    $('#playDrive').disabled=true;
    driveFiles=[];
    throw e;
  }
}

function updateDrivePanel() {
  const active = state.engine==='drive';
  $('#drivePanel').hidden=!active;
  for (const sel of ['#fastwaterKeyInput','#saveFastwaterKeyBtn','#loadFastwaterFilesBtn'])
    $(sel).classList.toggle('hidden',active);
  if (active) loadDriveLibrary().catch(()=>{});
}

function playDriveFile(file) {
  if (!file) return;
  state.activeInfoHash=null;
  state.activeFileIndex=null;
  clearInterval(state.fastwaterTimer);
  state.fastwaterTransferId=null;
  $('#playerWorkspace').classList.remove('hidden');
  $('#playerOverlay').classList.remove('hidden');
  $('#overlayText').textContent='Buffering original file from Google Drive…';
  $('#fileList').replaceChildren();
  $('#statDown').textContent='Drive';
  $('#statUp').textContent='—';
  $('#statPeers').textContent='—';
  $('#statProgress').textContent='Stored';
  $('#statSize').textContent=formatBytes(file.size);
  const workerUrl = (state.colabWorkerUrl || '').replace(/\/+$/, '');
  const url = workerUrl
    ? `${workerUrl}/media/${encodeURIComponent(file.id)}`
    : new URL('/api/drive/media/'+file.id,location.origin).href;
  playUrlInPlayer(url,file.name,[],url);
  const video=$('#videoPlayer');
  const badge=$('#qualityBadge');
  badge.textContent='Original';
  video.addEventListener('loadedmetadata',()=>{
    if(video.currentSrc===url && video.videoHeight) badge.textContent=video.videoHeight+'p';
  },{once:true});
  video.addEventListener('error',()=>{
    if(video.currentSrc!==url)return;
    $('#playerOverlay').classList.add('hidden');
    showToast('Playback failed. Try Open in IINA or Open in VLC for unsupported codecs.');
  },{once:true});
  $('#downloadFileBtn').href=url+(url.includes('?')?'&':'?')+'download=1';
}

async function ensureDriveLoaded() {
  if (driveFiles.length > 0) return driveFiles;
  return loadDriveLibrary().catch(() => []);
}

function isHashInDrive(hash) {
  if (!hash) return false;
  const h = hash.toLowerCase();
  return driveFiles.some((f) => f.relative.toLowerCase().startsWith('torrents/' + h + '/'));
}

async function findStoredMagnet(magnet) {
  const rawMagnet = typeof magnet === 'string'
    ? magnet
    : `magnet:?xt=urn:btih:${magnet?.infoHash || ''}`;
  const hash = (typeof magnet === 'string'
    ? magnet.match(/btih:([0-9a-f]{40})(?:&|$)/i)?.[1]
    : magnet?.infoHash)?.toLowerCase();

  if (hash) {
    const rows = await loadDriveLibrary().catch(() => []);
    if (state.engine !== 'drive') return true;
    const stored = rows
      .filter((f) => f.relative.toLowerCase().startsWith('torrents/' + hash + '/'))
      .sort((a, b) => b.size - a.size);
    if (stored.length) {
      $('#driveFile').value = stored[0].id;
      playDriveFile(stored[0]);
      return true;
    }
  }

  // Automatic Cloud Worker flow (just like Fastwater!)
  const workerUrl = (state.colabWorkerUrl || '').replace(/\/+$/, '');
  if (!workerUrl) {
    if (rawMagnet) {
      try { await navigator.clipboard.writeText(rawMagnet); } catch {}
    }
    $('#driveStatus').textContent = 'Paste your Colab Worker URL above to download automatically, or paste the copied magnet into Colab manually.';
    showToast('Set your Colab Worker URL first for 1-click streaming!');
    return true;
  }

  $('#playerWorkspace').classList.remove('hidden');
  $('#playerOverlay').classList.remove('hidden');
  $('#overlayText').textContent = 'Sending magnet to Google Colab Cloud Worker...';

  try {
    const addResp = await fetch(`${workerUrl}/add`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Bypass-Tunnel-Reminder': 'true'
      },
      body: JSON.stringify({ magnet: rawMagnet })
    });
    const addData = await addResp.json();
    if (!addResp.ok) throw new Error(addData.error || 'Colab worker error');

    const jobHash = addData.hash || hash;
    clearInterval(state.colabTimer);

    const pollWorker = async () => {
      try {
        const stResp = await fetch(`${workerUrl}/status/${jobHash}`, {
          headers: { 'Bypass-Tunnel-Reminder': 'true' }
        });
        const st = await stResp.json();
        if (!stResp.ok) throw new Error(st.error || 'Worker status error');

        $('#statDown').textContent = formatSpeed(st.downloadSpeed || 0);
        $('#statUp').textContent = 'Colab';
        $('#statPeers').textContent = st.status || 'active';
        $('#statProgress').textContent = `${((st.progress || 0) * 100).toFixed(1)}%`;
        $('#statSize').textContent = formatBytes(st.totalLength || 0);
        $('#overlayText').textContent = `Colab downloading to Drive (${((st.progress || 0) * 100).toFixed(1)}% • ${formatSpeed(st.downloadSpeed || 0)})...`;

        if (st.status === 'complete') {
          clearInterval(state.colabTimer);
          $('#overlayText').textContent = 'Syncing Google Drive & starting playback...';
          for (let attempt = 0; attempt < 8; attempt++) {
            const rows = await loadDriveLibrary(true).catch(() => []);
            const stored = rows
              .filter((f) => f.relative.toLowerCase().startsWith('torrents/' + jobHash + '/'))
              .sort((a, b) => b.size - a.size);
            if (stored.length) {
              $('#driveFile').value = stored[0].id;
              playDriveFile(stored[0]);
              return;
            }
            await new Promise((r) => setTimeout(r, 2500));
          }
          $('#playerOverlay').classList.add('hidden');
          showToast('Downloaded to Drive! Click Refresh in a moment if Drive is still indexing.');
        } else if (st.status === 'error') {
          clearInterval(state.colabTimer);
          $('#playerOverlay').classList.add('hidden');
          showToast(st.error || 'Colab download failed.');
        }
      } catch (err) {
        clearInterval(state.colabTimer);
        $('#playerOverlay').classList.add('hidden');
        showToast(err.message);
      }
    };

    state.colabTimer = setInterval(pollWorker, 2000);
    await pollWorker();
  } catch (err) {
    $('#playerOverlay').classList.add('hidden');
    showToast(`Colab Worker unreachable: ${err.message}`);
  }
  return true;
}

function addDriveSaveButton(row,torrent,file) {
  if (state.engine!=='drive' || !['audio','video'].includes(file.kind) || !file.length) return;
  const id=torrent.infoHash+'/'+file.index;
  const button=document.createElement('button');
  button.className='btn-ghost';
  const complete=file.downloaded===file.length;
  button.textContent=driveSaves.get(id) || (complete?'Save to Drive':'Available after download');
  button.disabled=!complete || driveSaves.has(id);
  button.onclick=async e=>{
    e.stopPropagation();
    driveSaves.set(id,'Uploading…');
    button.disabled=true; button.textContent='Uploading…';
    try {
      await driveApi('save/'+id,{method:'POST',headers:{'X-PinkStream':'drive'}});
      driveSaves.set(id,'Saved to Drive');
      showToast('Saved to My Drive / PinkStream.');
      if(state.engine==='drive') await loadDriveLibrary(true).catch(()=>{});
    } catch (error) {
      driveSaves.delete(id);
      showToast(error.message);
    }
    if(state.engine==='drive' && state.activeInfoHash===torrent.infoHash) renderFileList(torrent);
  };
  row.appendChild(button);
}

$('#refreshDrive').onclick=()=>loadDriveLibrary(true).catch(()=>{});
$('#playDrive').onclick=()=>playDriveFile(driveFiles.find(f=>f.id===$('#driveFile').value));
