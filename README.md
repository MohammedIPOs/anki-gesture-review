# Gesture Review for Anki

Answer Anki cards with hand gestures seen by your webcam. Hand tracking runs inside Anki's own web engine with Google's MediaPipe Gesture Recognizer, which is bundled here. No pip installs, no internet at runtime, and video never leaves your computer.

| Gesture | Default action |
|---|---|
| Open palm | Show answer |
| Thumbs up | Good |
| Thumbs down | Again |
| Index finger up | Hard |
| Peace sign | Easy |
| Rock sign (thumb + index + pinky) | Undo |
| Right-hand punch toward the camera | Off (experimental: set `Punch_Right` to `good` in Config) |
| Left-hand punch toward the camera | Off (experimental: set `Punch_Left` to `again` in Config) |
| OK sign, moved up or down | Scroll the card |

A rating gesture on the question side only reveals the answer, so repeat it to rate. You hold a gesture for about 0.35 s to trigger it, then lower your hand before repeating the same gesture. A punch needs no hold: make a fist and jab it quickly toward the camera. If your left and right punches come out swapped, turn on `swap_hands` in Config.

## Requirements

- Anki **26.05 or newer** on macOS. Older Mac builds don't declare camera access.
- Anki 25.02+ on Windows. It was tested on 25.02.7 (Qt 6.6) and 26.09.4 (Qt 6.11).

## Install

**Easiest, from AnkiWeb:** in Anki go to Tools → Add-ons → Get Add-ons, paste the code `1393215679`, then restart Anki. ([AnkiWeb page](https://ankiweb.net/shared/info/1393215679))

**From GitHub:** download `gesture_review.ankiaddon` from the [latest release](../../releases/latest) and double-click it, or use Anki → Tools → Add-ons → Install from file. Then restart Anki.

**From source:** run `python build.py` to produce `gesture_review.ankiaddon`, or copy the `gesture_review/` folder into Anki's add-ons folder. On macOS that folder is `~/Library/Application Support/Anki2/addons21/`; on Windows it's `%APPDATA%\Anki2\addons21\`.

## Use

1. Start a review.
2. Press **Cmd+Shift+G** on a Mac or **Ctrl+Shift+G** on Windows, or use Tools → Gesture Review → Start gesture camera.
3. **macOS, first time:** click **Allow** when asked "Anki would like to access the camera". If you denied it, turn Anki on in System Settings → Privacy & Security → Camera and restart Anki.

A small camera window shows the tracked hand skeleton. A green "● Gestures live" badge appears in the reviewer. Click the camera view to pause or resume detection.

## Recording a video: background and face blur

The camera window can hide your room and your face, which helps when you screen-record yourself reviewing. Both run on your computer, and the effect is applied before anything is drawn, so a recording of the camera window never contains the original picture.

In Config, set:

- `background`: `blur` (your room, blurred), `studio` (a plain dark backdrop) or `image` (your own picture). To use your own picture, put a `.jpg`, `.png` or `.webp` in the add-on's `user_files` folder and set `background_image` to its file name.
- `blur_face`: `true` to blur your face. If the face model can't run, the camera view stays hidden rather than showing your face unblurred.

Face blur follows your face and keeps covering it for a moment if tracking drops, for example during a quick head turn. Still, watch your recording before you publish it: a face that is mostly out of frame or turned fully sideways may not be detected.

## Settings

Tools → Add-ons → Gesture Review → Config. You can set the gesture → action mapping, the confidence threshold, hold and cooldown times, and auto-start when a review begins. Each option is documented in `gesture_review/config.md`.

Available actions: `show_answer`, `again`, `hard`, `good`, `easy`, `undo`, `replay_audio`, `bury`, `suspend`, `mark`, `none`.

## Troubleshooting

Turn on `debug_log` in Config, reproduce the problem, then read `user_files/debug.log` inside the add-on folder. It records camera permission, model load time, fps, every fired gesture and every action taken.

## How it works

- `gesture_review/__init__.py` opens a camera window, an `AnkiWebView` that loads `web/tracker.html` from Anki's local add-on server. It grants camera permission to that page only, and maps gestures to reviewer actions.
- `gesture_review/web/tracker.js` reads the webcam (`getUserMedia`) and runs MediaPipe `GestureRecognizer` (GPU, with CPU fallback). It draws the 21-point hand skeleton, debounces gestures, and sends them to Python with `pycmd`.
- `gesture_review/web/effects.js` does the optional background replacement (MediaPipe `ImageSegmenter`) and face blur (MediaPipe `FaceDetector`) on the same frames.

## Third-party

`gesture_review/web/mediapipe/` (`@mediapipe/tasks-vision` 0.10.14), `gesture_review/web/gesture_recognizer.task`, `gesture_review/web/selfie_segmenter.tflite` and `gesture_review/web/blaze_face_short_range.tflite` are © Google, Apache License 2.0. See `gesture_review/web/mediapipe/LICENSE`.

## License

MIT, see [LICENSE](LICENSE). The third-party files listed above keep their own Apache 2.0 license.
