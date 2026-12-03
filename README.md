# Epaclectic

![Epaclectic popup](docs/popup.png)

A Chrome extension (Manifest V3) that softens flashing and brightness changes in video, and sudden loud sounds in audio. Everything runs on your computer.

This is an experimental prototype, not medically validated, and it cannot guarantee safe content.

## Permissions

Epaclectic asks to run on all websites (`<all_urls>`). It needs this to see the video and audio of any page you choose to use it on. Everything runs on your computer and nothing is sent anywhere. See `PRIVACY.md`.

## Install (developer mode)

1. Download or clone this project into a permanent folder.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and select the `extension` folder (the one containing `manifest.json`).
4. Pin **Epaclectic** from the Extensions menu, refresh a video tab, then click it to open the controls.

Keep the folder in place. Chrome loads the extension from there.

See `Welcome to Epaclectic.txt` for the same steps written for testers.

## Project layout

```
Epaclectic/
├── README.md
├── LICENSE
├── docs/          screenshots
└── extension/     the folder Chrome loads (manifest.json lives here)
```
