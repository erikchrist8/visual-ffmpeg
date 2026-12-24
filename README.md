# Visual FFmpeg

Convert, caption and trim video in a browser, from any device on your network. The work happens on the Windows machine running it.

- **Convert** between MP4, MOV, MKV and WebM, or save the audio as MP3, M4A or WAV. If the new format can hold the original video, it is copied across with no quality loss.
- **Caption** with an SRT file, either as part of the picture or as a track viewers can turn off. The preview is drawn by the same ffmpeg renderer as the export.
- **Trim** to the exact frame by typing times, dragging the handles, or setting the start and end from the playhead.

## Requirements

Windows 11, [Node.js](https://nodejs.org) 20 or later, and full ffmpeg (`choco install ffmpeg-full`). There are no npm packages to install.

## Run it

Double-click `start.cmd`, then open http://localhost:8090.

To reach it from other devices and start it whenever you sign in, run this once and accept the administrator prompt:

```powershell
powershell -ExecutionPolicy Bypass -File .\setup.ps1
```

It adds a firewall rule for this port only, limited to devices on the same Private network, and a scheduled task. Add `-Remove` to undo both. Close any copy started with `start.cmd` first.

## Settings

Copy `config.example.json` to `config.json`, edit it, and restart.

| Setting | Meaning |
| --- | --- |
| `port` | Network port. Run `setup.ps1` again after changing it. |
| `mediaFolders` | Folders on this PC to show in the library, so large files need no upload. Double the backslashes: `"D:\\Videos"`. |
| `password` | If set, browsers ask for it. Any user name works. |
| `dataDir` | Where uploads (`media`), finished files (`exports`) and temporary files (`work`) are kept. |
| `ffmpegDir` | Folder containing `ffmpeg.exe`, if it isn't on your PATH. |

Without a password, anyone on your network can view, upload and delete files here. Traffic is not encrypted. Don't expose it to the internet.

## Good to know

- Trimming, resizing and picture captions need the video re-encoded. That is what makes exact cuts possible.
- The start frame is included in a trim; the frame at the end time is not.
- Only MKV keeps your style on a caption track. In MP4, MOV and WebM the player decides how a track looks.
- HDR video becomes standard colour when it is re-encoded.
- Picture-based subtitles (Blu-ray, DVD) already in a file are only kept in MKV.
- Playback copies made for the browser are deleted after 14 days.

## Development

`npm test` runs the real server and ffmpeg on small generated videos. `server.js` holds the web server and export queue, `lib/export.js` builds the ffmpeg arguments, `lib/captions.js` handles SRT and styling, and `public/` is the page.
