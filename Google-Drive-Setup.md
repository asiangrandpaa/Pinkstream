# Google Drive in PinkStream

## Connect your 5 TB account

1. If you downloaded the update ZIP, copy its contents into your existing PinkStream project folder. Accept replacement of the app files. The update uses your existing dependencies, settings, and Fastwater key.
2. Double-click **Connect-Google-Drive.command**. It uses Homebrew to install rclone if needed, opens Google's account authorization, and creates **My Drive / PinkStream**. Select the account with your storage plan. If Finder cannot open the script, run `zsh Connect-Google-Drive.command` in the project folder.
3. Restart PinkStream using your usual method. If your aria2 service is already running, you can start just the web app with `node server.js`. Open **http://localhost:3333** on the host Mac. In the engine menu choose **Google Drive + local torrents**.

## Play a video you already own in Drive

Place the video in **My Drive / PinkStream** or a subfolder. Choose **Refresh**, select the file, and click **Play original**. PinkStream reads the requested bytes through the Mac as you watch or seek. No full local download is needed for an archived video. The app streams the original container and codec. If the browser cannot decode an MKV, HEVC, or audio track, use the existing **Open in IINA** or **Open in VLC** button on the same Mac. The resolution shown after loading comes from the decoded video dimensions.

## Save a new torrent to Drive

With **Google Drive + local torrents** selected, paste a magnet link or upload a torrent. A matching archived 40-character hex magnet hash can open a saved file immediately. For a new transfer, the local aria2 engine fetches from peers. Ensure the Mac has space for the local download. When the file is complete, click **Save to Drive** beside it. Keep PinkStream running until **Saved to Drive** appears. Open it again from the Drive dropdown. Uploads preserve the local copy. PinkStream will refuse to overwrite a different archived file at the same path.

The Google Drive provider always reads and writes inside the PinkStream directory using the local rclone profile named `pinkdrive`. Google authorization remains on the host. This provider is accessible from the host's localhost address. Your Mac needs to stay awake while it is serving media or uploading a file.

A 4K source retains its original resolution and bitrate. The Drive API, connection throughput, codec, and device determine how smoothly it plays. Drive supplies storage and file delivery. A new magnet still needs peers and an active torrent engine. Fastwater remains available in the engine menu for its own cached or adaptive streams.
