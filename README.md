# Tab Audio Recorder (Chrome MV3)

Click the extension action button to start/stop recording the **current tab's audio**. When you stop, it downloads a `.webm` audio file (Opus).

## Notes
- Recording starts only with a user click (no silent background starts).
- Audio is kept audible during capture by routing the captured stream back to the default output in the offscreen document.
- No uploads; files are saved locally via `chrome.downloads`.

