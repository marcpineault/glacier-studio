# Glacier Studio

A free screen recorder and teleprompter that runs on your own computer. Record your screen with your face in the corner, trim it, and send a private link. Or film yourself while you read a script.

![Home page with two buttons, Record my screen and Teleprompter, and recent videos below](docs/home.png)

## What it does

- **Record your screen:** a tab, a window or the whole screen, with your camera and microphone. Pause, start over, trim.
- **Teleprompter:** large words near your camera. They scroll at your speed or follow your voice, using Chrome's on-device speech.
- **Share a private link:** long random links you can switch off, set to expire and see views for. This part needs your own server.
- **Your files stay yours:** recordings are saved to your disk about every second. Nothing is uploaded until you press **Copy link**.

| Recording | Review | Teleprompter |
|---|---|---|
| ![Recording a screen](docs/recording.png) | ![Reviewing a video](docs/review.png) | ![Reading from the teleprompter](docs/teleprompter.png) |

## Start

You need Google Chrome, Python 3.9 or newer, and ffmpeg.

```
git clone https://github.com/marcpineault/glacier-studio.git
cd glacier-studio/recorder
```

Then run `pythonw launch.pyw` on Windows or `python3 launch.pyw` on a Mac. The full steps are in [recorder/README.md](recorder/README.md).

## Make it yours with an AI agent

Your name, logo, colours, scripts and booking button are all settings. You don't need to code. Open this folder in your AI coding agent (Claude Code, Codex, Gemini or another) and paste this:

> Read AGENTS.md in this folder and follow it. Set up Studio for my business. Ask me your questions first, in plain words, and suggest an answer for each. Then set it up, test it, and show me how to use it.

[AGENTS.md](AGENTS.md) tells the agent what to ask, which settings to change, what it must not break, and how to test its work.

## The two parts

| Folder | What it is | Do you need it? |
|---|---|---|
| [`recorder`](recorder) | The recorder and teleprompter | Yes. It works by itself, with no account |
| [`share-server`](share-server) | A small server that hosts the videos you share | Only for private links |

## How far it has been tested

This is a first release. Please try it with something harmless before you rely on it.

- Tested: automated tests on Windows 11 and on a Mac, a 15-minute recording, and sharing with files kept on disk.
- Not tested yet: the Docker setup, real S3 storage providers, and the share page on a real iPhone or iPad.
- Chrome only.

A link works like a password: anyone who has it can watch. Read the [share server notes](share-server/README.md) before you share anything sensitive.

## Licence

[MIT](LICENSE). The fonts and the background blur come from other projects, listed in [recorder/THIRD_PARTY.md](recorder/THIRD_PARTY.md).
