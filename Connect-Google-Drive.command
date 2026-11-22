#!/bin/zsh
set -eu
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! command -v rclone >/dev/null; then
  command -v brew >/dev/null || { echo 'Install Homebrew from https://brew.sh and rerun this launcher.'; exit 1; }
  brew install rclone
fi
if ! rclone listremotes | grep -Fxq 'pinkdrive:'; then
  echo 'Sign into the Google account that owns your storage in the browser that opens.'
  rclone config create pinkdrive drive scope drive --no-output
fi
rclone mkdir pinkdrive:PinkStream
echo 'Connected. Put videos in My Drive/PinkStream or save a completed torrent from the PinkStream player.'
read -r '?Press Return to close.'
