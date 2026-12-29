# Studio

Record your screen with your face in a round bubble, or film yourself with a teleprompter. Everything runs on your own
computer: a small Python server and a few plain web pages. No account, no build step, nothing to install from npm.

- **Record my screen:** screen, window or tab, plus face and microphone. Pause, start over, trim, save.
- **Teleprompter:** your script right under the lens. It scrolls at your speed, or follows your voice.
- **Share with a link:** optional. It needs a server of your own (see below). Without one, everything else works.

## Start

You need Google Chrome, Python 3.9 or newer, and ffmpeg. Install Python from python.org and, on Windows,
select **Add Python to PATH**. Open a fresh terminal in the folder containing this README. On Mac the
ffmpeg command below needs Homebrew. After installing, run `ffmpeg -version` and `ffprobe -version`
to check that both tools are available.

| | Windows | Mac |
|---|---|---|
| ffmpeg | `winget install Gyan.FFmpeg` | `brew install ffmpeg` |
| Start | `pythonw launch.pyw` | `python3 launch.pyw` |
| Icon on the desktop | run `.\install-windows.ps1` once in PowerShell | |

Studio opens at `http://localhost:8123/studio/`. Recordings go to `Videos/Studio` (Windows) or `Movies/Studio` (Mac), one
folder each. Deleted ones stay in `Deleted` for 30 days.

## Good to know

- **A recording is hard to lose.** It goes to disk about every second and also stays in the window until it is safely saved.
  If the server stops, open Studio again: recording carries on, and the whole video is sent again.
- **You can leave the window.** Recording carries on while Studio is hidden, covered or minimised.
- **Share a tab or one window to keep the small floating window.** It has the timer, your notes and the buttons, and it is
  never in the picture. For a whole screen Studio closes it before recording, because Chrome would record it. Then use
  Chrome's **Stop sharing**, or come back to Studio.
- **Chrome's "is sharing your screen" bar** does show in a whole-screen recording. Press **Hide** on it.
- **Tab sound** is recorded when you share a tab and tick Chrome's sound box.
- **Follow my voice** uses Chrome's speech pack on your computer. If Chrome can't do that, the switch stays off. Your voice is
  never sent to an online speech service.

## Teleprompter keys

`R` record and stop, `Space` start or pause the words, `↑` `↓` speed, `←` `→` one line, `+` `-` text size, `T` top,
`B` or `Backspace` redo this paragraph, `V` follow my voice. On a presentation clicker, forward starts and pauses the words
and back redoes the paragraph. Each redo is remembered, so you can jump to it when you watch the take.

In a script, a line that starts with `#` is a heading and `[square brackets]` are notes to yourself. Neither is counted.

## Make it yours

Copy `studio.config.example.json` to `studio.config.json` and change what you like. Every line is optional, and Studio looks
finished without the file. After a change, restart Studio.

| Setting | What it does |
|---|---|
| `appName`, `mark`, `icon`, `colors` | Name, logo, shortcut icon and the three colours (`#RRGGBB`) |
| `appId` | How the launcher recognises its own server. Lower-case letters and dashes |
| `homeFolder` | Name of the folder inside Videos or Movies |
| `keepFolder`, `takeFileName` | Where **Keep this take** saves, and the file name. `{script}`, `{title}` and `{time}` are filled in. Default: `Kept takes` in the home folder |
| `scriptsFolder`, `scriptsLabel`, `scriptOrder` | An extra folder of read-only scripts, its heading, and which come first |
| `editNote` | One line shown after a take is kept. `{script}` is filled in |
| `shareServer`, `secretFile`, `shareHelp` | Sharing (below) |
| `bookingLabel` | Text for an optional button under a shared video. It adds a switch under **Link settings**, off for each new link. Leave it out to hide the choice |
| `staticRoot`, `envPrefix` | Serve one more folder at `/`, and accept a second prefix for the variables below |

A script file in `scriptsFolder` is JSON: `{"title": "...", "slides": [{"kicker": "Heading", "say": "Words to read"}]}`.

For tests: `STUDIO_CONFIG`, `STUDIO_HOME`, `STUDIO_DOWNLOADS` (where Keep saves), `STUDIO_ENV`, `STUDIO_PORT`, `STUDIO_NO_BROWSER`
(start without opening a window), `STUDIO_NO_GUI` (no error boxes).

## Connect a sharing server

Set `shareServer` to its address, and put the secret in the file named by `secretFile` (default `~/.config/studio.env`):

    STUDIO_API_SECRET=a-long-random-value

The secret stays in the local server. The pages never see it. Your server needs these calls, all with
`Authorization: Bearer <secret>`:

| Call | Answer |
|---|---|
| `POST /api/studio/videos` with `title`, `durationMs`, `sizeBytes`, `expiresDays`, `cta` | `id`, `url`, `uploadUrl`, `posterUploadUrl` (addresses to PUT the files to) |
| `POST /api/studio/videos/:id/upload-url` | fresh `uploadUrl`, `posterUploadUrl` |
| `POST /api/studio/videos/:id/complete` with `durationMs`, `sizeBytes` | any 2xx |
| `GET /api/studio/videos` | a list with `id`, `url`, `title`, `status`, `revoked`, `views`, `lastViewedAt`, `maxPercent` |
| `PATCH /api/studio/videos/:id` with any of `title`, `revoked`, `expiresDays`, `cta` | any 2xx |
| `DELETE /api/studio/videos/:id` | any 2xx |

**Copy for email** also expects a picture at `<url>/poster.jpg`.

## Tests

    python -m unittest test_server
    node --test ui/voice-match.test.mjs ui/voice.test.mjs ui/recorder.test.mjs

## Licences

Fonts, MediaPipe and its model are listed in [THIRD_PARTY.md](THIRD_PARTY.md).
