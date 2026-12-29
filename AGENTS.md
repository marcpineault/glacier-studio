# Instructions for AI agents

You are helping someone make this project their own. They may not be a programmer. Your job is to set it up, put their
name, look and links on it, and prove it works, while they answer a few plain questions.

Studio has two parts:

- `recorder/` runs on the person's own computer: a small Python server and plain web pages in Chrome. It works by itself.
- `share-server/` is optional. It hosts shared videos at private links, on a server the person controls.

Read `README.md` and `recorder/README.md` first. Read `share-server/README.md` only if they want links.

## 1. Ask first

Ask these in one message. Suggest an answer for each, so they can just say yes. If their website or files already answer
one, don't ask it.

1. What should the app be called, and is there a logo file (SVG or PNG)?
2. What are their brand colours: a dark one for the background, a light one for text, and one bright one for the main button?
3. What will they use it for: videos to customers, training, YouTube, or something else?
4. Do they want private links to send? If so: which web address (such as `videos.their-site.com`), and where can a small
   server run? This may cost money, so tell them the price before anything is bought.
5. Should a shared video offer a button, such as "Book a call"? What should it say, and which `https://` page does it open?
6. Do they already have scripts to load into the teleprompter?

If they don't want links, skip question 5 and all of `share-server/`.

## 2. Settings before code

Most businesses need no code changes. Copy `recorder/studio.config.example.json` to `recorder/studio.config.json`, then
remove every example value they didn't choose. Every line is optional. Git ignores this file, so updates won't overwrite it.

| They want | Change |
|---|---|
| Their name on the app | `appName`, and `homeFolder` for the folder in Videos or Movies |
| Their logo | Put the file in `recorder/assets/` and set `mark` to `assets/<file>` |
| Their colours | `colors.base` (dark), `colors.ink` (light), `colors.accent` (main button). Use `#RRGGBB` |
| Their desktop icon on Windows | Put an `.ico` file in `recorder/` and set `icon` |
| Kept takes in a certain place | `keepFolder`, and `takeFileName` with `{script}`, `{title}` or `{time}` |
| Their own scripts | `scriptsFolder`, `scriptsLabel`, `scriptOrder` |
| Private links | `shareServer`, plus the secret (step 4) |
| A button under shared videos | `bookingLabel` here, and `CTA_TEXT` with `CTA_URL` on the share server. Set all three. `CTA_PROMPT` changes the line beside it. Each video then gets a switch under **Link settings**. It starts **off**, so show the person where it is |
| Their name on the page viewers see | `DISPLAY_NAME` and `ACCENT_COLOR` on the share server. That page is always light |

Good to know:

- The pages are dark. If you swap `base` and `ink` to make them light, check every page for readability.
- Main button text is made from `base`, so `accent` must be bright enough for dark text to read well on it.
- Without `mark`, the built-in logo stays blue whatever the colours are. If they have no logo, offer to make a copy of
  `recorder/assets/mark.svg` in their colours and point `mark` to it.
- The rest of the settings are listed in `recorder/README.md`.
- A wrong value is skipped without an error. After a change, restart Studio and look at the page.
- A script is JSON: `{"title": "...", "slides": [{"kicker": "Heading", "say": "Words to read"}]}`. Its file name, without
  `.json`, is the `id` used in `scriptOrder`. People can also paste scripts in the app.

## 3. Start the recorder

1. Check for Google Chrome, Python 3.9 or newer, `ffmpeg` and `ffprobe`. `recorder/README.md` has the install commands.
   Ask before you install anything.
2. From `recorder/`, run `pythonw launch.pyw` on Windows or `python3 launch.pyw` on a Mac. It opens a Chrome window and leaves
   the server running, so don't wait for the server to exit (in PowerShell, no `-Wait`).
3. Check `http://localhost:8123/api/health`. `ok` and `ffmpeg` must be `true`. `connected` says whether links are set up.
   The port is 8123 unless `STUDIO_PORT` is set.
4. On Windows, offer to run `.\install-windows.ps1` for a desktop icon. Set `appName` and `icon` first.

## 4. Links (only if wanted)

Follow `share-server/README.md` step by step. Then set `shareServer` in the recorder's settings, and put the same secret on
the person's computer in `~/.config/studio.env`:

    STUDIO_API_SECRET=the-same-secret

- Create the secret with a command that writes it straight to a file. Never show it in chat, a log, a commit or a command
  line. The person never needs to read it.
- To try links on this computer only, use `http://127.0.0.1:3000` as `PUBLIC_URL` and `shareServer`. Nobody else can open those.
  The share server must have HTTPS before a real video goes on it.
- Use `shareServer` for the address. A `STUDIO_SITE` line in the secret file overrides it, so don't set both.
- Restart Studio, then test the whole path with a harmless clip: record, turn on the button under **Link settings** if they
  want it, **Copy link**, open the link in a private window,
  play it, skip ahead, switch the link off, and check that it stops working. Delete the clip.
- A teleprompter take shows **Copy link** only after **Keep this take**.
- Ask the person to open one link on their own phone.

They can use a different server or their own website instead. `recorder/README.md` lists the calls it must answer, and
`share-server/` is a working example of each one.

## 5. Changing the code

Do this only for something the settings can't do.

| To change | Look in |
|---|---|
| Words on the pages | `recorder/index.html`, `screen.html`, `prompter.html` and the matching file in `recorder/ui/` |
| Look and spacing | `recorder/ui/*.css` |
| Saving, trimming, uploading | `recorder/server.py` |
| The page viewers see | `share-server/src/viewer.js` and `share-server/src/public/` |

Keep it simple: no build step, no web framework, no packages to install. The recorder uses only Python's standard library, and
the share server only what comes with Node.

### Do not break these

People trust this with private videos. Each rule fixed a real problem.

1. **Nothing uploads until the person clicks.** Never share automatically.
2. **A recording is never lost.** Every piece is on disk before the server says it is saved, and the raw file stays until the
   finished one is proven good. Read `ui/recorder.js` and the chunk and finish code in `server.py` before touching either.
3. **Recording must keep going while the window is hidden.** Don't swap the timer in `ui/ticker.js` for
   `requestAnimationFrame` or `captureStream(30)`, and don't remove `willReadFrequently`. Videos come out frozen or empty.
4. **Notes and controls never appear in a video.** That is why the small floating window closes for whole-screen recordings.
5. **Voice following stays on the computer.** Keep `processLocally = true` and its checks in `ui/voice.js`. No cloud fallback.
6. **The local server is only for this computer.** Keep it on `127.0.0.1`, and keep the `Host`, `Origin` and `X-Studio` checks.
7. **The secret stays in the servers.** Never send it to a page, print it or commit it.
8. **Switching a link off works at once.** Viewers get video through the share server, never a long-lived storage address.
9. **No trackers on the viewer page,** and never put a video's title in its link preview tags. Titles can hold names.
10. **A view means someone watched:** 5 seconds of real playback, 75% of the video, or the end.

## 6. Prove it works

From `recorder/`:

    python -m unittest test_server
    node --test ui/voice-match.test.mjs ui/voice.test.mjs ui/recorder.test.mjs

From `share-server/`, if they use it:

    node --test test/unit.test.js test/e2e.test.js

Use `python3` on a Mac. The Python tests need `ffmpeg`. The Node tests need Node 22.13 or newer, and nobody needs Node just to
use the recorder. The share test finds `recorder/` by itself.

- Tests use temporary folders. For your own trials set `STUDIO_HOME`, `STUDIO_DOWNLOADS`, `STUDIO_ENV` and `STUDIO_PORT`, so
  you never touch the person's real recordings. `STUDIO_NO_BROWSER=1` starts it without a window, and `STUDIO_NO_GUI=1` stops
  error boxes from popping up.
- If they are using the computer, run test browsers hidden, muted and with a fake camera. Never record their real screen
  without asking.
- A test can't check their real camera and microphone. Ask them to make one 20-second recording and play it back.

## 7. Finish

Tell the person in plain words: how to open it, how to record and send a video, what you changed, what you did not test, and
anything that costs money. Point out that a link works like a password: anyone who has it can watch.

Before they publish their own copy, check that no secret, customer name, private script or `studio.config.json` is in it. Keep
`LICENSE` and `recorder/THIRD_PARTY.md`.
