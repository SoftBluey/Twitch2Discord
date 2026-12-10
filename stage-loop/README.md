# Discord Stage movie loop

This service streams one local movie on a Discord Stage in 720p at 30 fps. FFmpeg
reads the file again at EOF and keeps the same Go Live stream running. A relay
failure causes systemd to retry after one second. A reconnect starts the movie
from the beginning. Restart time also depends on Discord login and voice setup.

## Server setup

Install this directory's `index.js` and `playback.js` under
`/opt/discord-stage-loop` with an independent `node_modules` containing the
pinned versions in the repository's `package.json` and `package-lock.json`.
The server needs the VAAPI render device at `/dev/dri/renderD128`, FFmpeg with
VAAPI and Opus, and `/usr/bin/node`.

Set up `/etc/discord-stage-loop/config.json` from `config.example.json`. Put the
Discord user credential in `/etc/discord-stage-loop/discord-token` with mode
`0600`. The account needs View Channel, Connect, Video and permission to join
as a Stage speaker. After joining, the relay uses Mute Members to update its own
speaker state, then shares the movie. It waits for an invitation if automatic
promotion is unavailable or it is returned to the audience during playback.
This works through Discord's Stage voice controls without an event or topic.

Check the configured movie locally with
`node /opt/discord-stage-loop/index.js --check-media`. To check a different
movie, pass its absolute path after `--check-media`.

## Operation

To change the destination, copy the Stage channel's link from Discord, paste it
into `stageUrl` in `/etc/discord-stage-loop/config.json`, and save. The running
service detects the change and reconnects to the saved Stage. It reads the same
file when it starts after a crash or reboot. To view playback logs, use
`journalctl -fu discord-stage-loop`.

Install `discord-stage-loop.service` under `/etc/systemd/system`, then run
`systemctl daemon-reload`. With the shared account, starting either service
hands the Discord connection to it by stopping the other service.

```sh
systemctl start discord-stage-loop
journalctl -fu discord-stage-loop
systemctl start mp4loop2discord
```

For the Stage loop to survive a server reboot, disable `mp4loop2discord` at boot
and enable `discord-stage-loop` at boot. Restore the theatre service's boot
selection after the event. Each service has its own config and credential file.
