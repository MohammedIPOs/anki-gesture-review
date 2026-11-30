"""Gesture Review: answer Anki cards with hand gestures seen by your webcam.

Hand tracking runs entirely inside Anki's own web engine using Google's
MediaPipe Gesture Recognizer (bundled in ./web, no internet or pip install
needed). The camera window sends recognised gestures to Python over Anki's
pycmd bridge; Python maps them to reviewer actions.
"""

from __future__ import annotations

import json
import os
import time
from typing import Any, Callable

from aqt import gui_hooks, mw
from aqt.qt import (
    QAction,
    QKeySequence,
    QMenu,
    QShortcut,
    Qt,
    QUrl,
    QVBoxLayout,
    QWebEnginePage,
    QWidget,
    qconnect,
)
from aqt.utils import tooltip
from aqt.webview import AnkiWebView

try:  # Qt >= 6.8
    from PyQt6.QtWebEngineCore import QWebEnginePermission  # type: ignore
except Exception:  # pragma: no cover - older Qt
    QWebEnginePermission = None  # type: ignore

ADDON_DIR = os.path.dirname(os.path.abspath(__file__))
ADDON_FOLDER = os.path.basename(ADDON_DIR)
TITLE = "Gesture Review"

# web/ holds the camera page and models; user_files/ may hold a background image.
mw.addonManager.setWebExports(__name__, r"(web/.*|user_files/[^/]+\.(png|jpe?g|webp))")

BACKGROUNDS = ("none", "blur", "studio", "image")
IMAGE_EXTS = (".png", ".jpg", ".jpeg", ".webp")

ACTION_LABELS = {
    "show_answer": "Show answer",
    "again": "Again",
    "hard": "Hard",
    "good": "Good",
    "easy": "Easy",
    "undo": "Undo",
    "replay_audio": "Replay audio",
    "bury": "Bury card",
    "suspend": "Suspend card",
    "mark": "Toggle mark",
    "none": "",
}
EASE = {"again": 1, "hard": 2, "good": 3, "easy": 4}
GESTURE_LABELS = {
    "Open_Palm": "Open palm",
    "Thumb_Up": "Thumbs up",
    "Thumb_Down": "Thumbs down",
    "Pointing_Up": "Index up",
    "Victory": "Peace sign",
    "ILoveYou": "Rock sign (thumb + index + pinky)",
    "Closed_Fist": "Fist",
    "Punch_Right": "Right punch",
    "Punch_Left": "Left punch",
}


def config() -> dict[str, Any]:
    return mw.addonManager.getConfig(__name__) or {}


def _float(value: Any, default: float, lo: float, hi: float) -> float:
    try:
        return max(lo, min(hi, float(value)))
    except (TypeError, ValueError):
        return default


def _scroll(arg: str) -> None:
    """Scroll the card by a share of the screen height (from the OK-sign drag)."""
    try:
        frac = max(-1.0, min(1.0, float(arg)))
    except ValueError:
        return
    r = mw.reviewer
    if mw.state == "review" and r is not None and r.web is not None:
        r.web.eval(f"window.scrollBy(0, {frac:.4f} * window.innerHeight);")


def _effects_config(cfg: dict[str, Any]) -> dict[str, Any]:
    """Background / face-blur settings for the camera page."""
    background = str(cfg.get("background", "none")).lower()
    if background not in BACKGROUNDS:
        _log(f"unknown background {background!r}, using none")
        background = "none"
    image_url = None
    if background == "image":
        name = os.path.basename(str(cfg.get("background_image", "") or ""))
        path = os.path.join(ADDON_DIR, "user_files", name)
        if name.lower().endswith(IMAGE_EXTS) and os.path.isfile(path):
            # relative to web/tracker.html on Anki's add-on server
            image_url = f"../user_files/{name}"
        else:
            _log(f"background image not found: {path}")
    return {
        "background": background,
        "backgroundImage": image_url,
        "blurFace": bool(cfg.get("blur_face", False)),
    }


def _log(msg: str) -> None:
    """Debug log. Enabled by config 'debug_log' or GESTURE_REVIEW_LOG env var."""
    path = os.environ.get("GESTURE_REVIEW_LOG")
    if not path and config().get("debug_log"):
        path = os.path.join(ADDON_DIR, "user_files", "debug.log")
    if not path:
        return
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "a", encoding="utf-8") as f:
            f.write(f"{time.strftime('%H:%M:%S')} {msg}\n")
    except Exception:
        pass


# ---------------------------------------------------------------------------
# Actions
# ---------------------------------------------------------------------------


def perform(gesture: str) -> dict[str, Any]:
    """Run the action mapped to a gesture. Returns info for the camera UI."""
    cfg = config()
    action = cfg.get("gestures", {}).get(gesture, "none")
    if action == "none" or action not in ACTION_LABELS:
        return {"ok": False, "label": ""}

    r = mw.reviewer
    if mw.state != "review" or r is None or r.card is None:
        return {"ok": False, "label": "Not reviewing"}

    label = ACTION_LABELS[action]
    done = action
    if action in EASE:
        if r.state == "question":
            if not cfg.get("rating_on_question_shows_answer", True):
                return {"ok": False, "label": "Show the answer first"}
            r._getTypedAnswer()
            label = "Show answer"
            done = "show_answer"
        elif r.state == "answer":
            r._answerCard(EASE[action])  # type: ignore[arg-type]
        else:
            return {"ok": False, "label": ""}
    elif action == "show_answer":
        if r.state != "question":
            return {"ok": False, "label": ""}
        r._getTypedAnswer()
    elif action == "undo":
        mw.undo()
    elif action == "replay_audio":
        r.replayAudio()
    elif action == "bury":
        r.bury_current_card()
    elif action == "suspend":
        r.suspend_current_card()
    elif action == "mark":
        r.toggle_mark_on_current_note()

    if cfg.get("show_tooltip", True):
        tooltip(label, period=900)
    _set_reviewer_badge(label)
    _log(f"action gesture={gesture} action={action} label={label}")
    return {"ok": True, "label": label, "action": done}


# ---------------------------------------------------------------------------
# Small status tag inside the reviewer (like "GESTURES · GOOD")
# ---------------------------------------------------------------------------

_BADGE_JS = """
(function(text, live){
  var el = document.getElementById('gr-badge');
  if (!live) { if (el) el.remove(); return; }
  if (!el) {
    el = document.createElement('div');
    el.id = 'gr-badge';
    el.style.cssText = 'position:fixed;right:12px;bottom:10px;z-index:9999;'
      + 'display:flex;align-items:center;gap:7px;pointer-events:none;'
      + 'font:600 10.5px/1 ui-monospace,"SF Mono",Menlo,Consolas,monospace;'
      + 'letter-spacing:.1em;text-transform:uppercase;padding:6px 8px;border-radius:3px;'
      + 'background:rgba(13,17,23,.88);color:#c9d1d9;border:1px solid rgba(240,246,252,.14)';
    var tally = document.createElement('span');
    tally.style.cssText = 'width:6px;height:6px;border-radius:1px;background:#3fb950';
    var name = document.createElement('span');
    name.textContent = 'Gestures';
    var last = document.createElement('span');
    last.className = 'gr-last';
    last.style.cssText = 'color:#8b949e';
    el.append(tally, name, last);
    document.body.appendChild(el);
  }
  el.querySelector('.gr-last').textContent = text ? '\\u00b7 ' + text : '';
})(%s, %s);
"""

_last_badge = ""


def _set_reviewer_badge(text: str | None = None) -> None:
    global _last_badge
    if text is not None:
        _last_badge = text
    live = _window is not None and config().get("show_reviewer_badge", True)
    if mw.state == "review" and mw.reviewer and mw.reviewer.web:
        mw.reviewer.web.eval(
            _BADGE_JS % (json.dumps(_last_badge), "true" if live else "false")
        )


# ---------------------------------------------------------------------------
# Camera window
# ---------------------------------------------------------------------------


class CameraWindow(QWidget):
    def __init__(self, on_closed: Callable[[], None]) -> None:
        super().__init__(None)
        self._on_closed = on_closed
        cfg = config()
        flags = Qt.WindowType.Window
        if cfg.get("window_on_top", True):
            flags |= Qt.WindowType.WindowStaysOnTopHint
        self.setWindowFlags(flags)
        self.setWindowTitle(f"{TITLE} — camera")
        self.setAttribute(Qt.WidgetAttribute.WA_DeleteOnClose)
        self.setAttribute(Qt.WidgetAttribute.WA_ShowWithoutActivating)

        self.web = AnkiWebView(self, title="gesture review camera")
        self.web.requiresCol = False
        self.web.set_open_links_externally(False)
        self.web.set_bridge_command(self._on_bridge_cmd, self)
        self._grant_camera_permission(self.web.page())

        layout = QVBoxLayout(self)
        layout.setContentsMargins(0, 0, 0, 0)
        layout.addWidget(self.web)

        w, h = cfg.get("window_size", [420, 360])
        self.resize(int(w), int(h))
        geo = mw.geometry()
        self.move(geo.left() + 12, geo.bottom() - int(h) - 40)

        url = (
            f"{mw.serverURL()}_addons/{ADDON_FOLDER}/web/tracker.html"
            f"?v={int(time.time())}"
        )
        self.web.load_url(QUrl(url))
        _log(f"window open, loading {url}")

    # -- camera permission (Qt 6.6 – 6.7 and Qt 6.8+) ----------------------
    def _grant_camera_permission(self, page: QWebEnginePage) -> None:
        def is_ours(origin: QUrl) -> bool:
            return origin.host() in ("127.0.0.1", "localhost")

        if QWebEnginePermission is not None and hasattr(page, "permissionRequested"):
            video = QWebEnginePermission.PermissionType.MediaVideoCapture

            def on_permission(permission: Any) -> None:
                if permission.permissionType() == video and is_ours(
                    permission.origin()
                ):
                    permission.grant()
                    _log("camera permission granted (Qt>=6.8 API)")
                else:
                    permission.deny()

            qconnect(page.permissionRequested, on_permission)
            return

        Feature = QWebEnginePage.Feature
        Policy = QWebEnginePage.PermissionPolicy

        def on_feature(origin: QUrl, feature: Any) -> None:
            if feature == Feature.MediaVideoCapture and is_ours(origin):
                page.setFeaturePermission(origin, feature, Policy.PermissionGrantedByUser)
                _log("camera permission granted (legacy API)")
            else:
                page.setFeaturePermission(origin, feature, Policy.PermissionDeniedByUser)

        qconnect(page.featurePermissionRequested, on_feature)

    # -- JS bridge -----------------------------------------------------------
    def _on_bridge_cmd(self, cmd: str) -> Any:
        if not cmd.startswith("gr:"):
            return None
        kind, _, arg = cmd[3:].partition(":")
        if kind == "config":
            cfg = config()
            return {
                "gestures": cfg.get("gestures", {}),
                "labels": {k: ACTION_LABELS.get(v, "") for k, v in cfg.get("gestures", {}).items()},
                "gestureNames": GESTURE_LABELS,
                "minScore": cfg.get("min_confidence", 0.6),
                "holdMs": cfg.get("hold_ms", 350),
                "cooldownMs": cfg.get("cooldown_ms", 700),
                "releaseMs": cfg.get("release_ms", 250),
                "numHands": cfg.get("num_hands", 2),
                "mirror": cfg.get("mirror_preview", True),
                "delegate": cfg.get("delegate", "auto"),
                "camera": cfg.get("camera_resolution", [640, 480]),
                "effects": _effects_config(cfg),
                "swapHands": bool(cfg.get("swap_hands", False)),
                "okScroll": bool(cfg.get("ok_sign_scroll", True)),
                "scrollSpeed": _float(cfg.get("scroll_speed", 3.0), 3.0, 0.5, 10.0),
            }
        if kind == "gesture":
            return perform(arg)
        if kind == "scroll":
            _scroll(arg)
            return None
        if kind == "state":
            return {
                "reviewing": mw.state == "review",
                "side": getattr(mw.reviewer, "state", None),
            }
        if kind == "status":
            _log(f"status {arg}")
            if arg == "live":
                _set_reviewer_badge("Ready")
            return None
        if kind == "log":
            _log(f"js {arg}")
            return None
        if kind == "error":
            _log(f"js ERROR {arg}")
            return None
        return None

    def closeEvent(self, evt: Any) -> None:  # noqa: N802 (Qt API)
        _log("window closed")
        try:
            self.web.eval("window.grStop && window.grStop()")
            self.web.cleanup()
        except Exception:
            pass
        self._on_closed()
        super().closeEvent(evt)


_window: CameraWindow | None = None


def _window_closed() -> None:
    global _window
    _window = None
    _set_reviewer_badge()
    _update_menu_text()


def start() -> None:
    global _window
    if _window is not None:
        _window.raise_()
        return
    _window = CameraWindow(_window_closed)
    _window.show()
    mw.activateWindow()  # keep keyboard focus on Anki
    _set_reviewer_badge("starting")
    _update_menu_text()


def stop() -> None:
    if _window is not None:
        _window.close()


def toggle() -> None:
    stop() if _window is not None else start()


# ---------------------------------------------------------------------------
# Menu, shortcut and hooks
# ---------------------------------------------------------------------------

_toggle_action: QAction | None = None


def _update_menu_text() -> None:
    if _toggle_action is not None:
        _toggle_action.setText(
            "Stop gesture camera" if _window is not None else "Start gesture camera"
        )


def _setup_menu() -> None:
    global _toggle_action
    menu = QMenu(TITLE, mw)
    mw.form.menuTools.addMenu(menu)

    _toggle_action = QAction("Start gesture camera", mw)
    shortcut = config().get("toggle_shortcut", "Ctrl+Shift+G")
    if shortcut:
        _toggle_action.setShortcut(QKeySequence(shortcut))
        _toggle_action.setShortcutContext(Qt.ShortcutContext.ApplicationShortcut)
    qconnect(_toggle_action.triggered, toggle)
    menu.addAction(_toggle_action)

    help_action = QAction("Gesture cheat sheet", mw)
    qconnect(help_action.triggered, _show_cheatsheet)
    menu.addAction(help_action)


def _show_cheatsheet() -> None:
    from aqt.utils import showInfo

    rows = "".join(
        f"<tr><td>{GESTURE_LABELS.get(g, g)}</td><td>&nbsp;→&nbsp;</td>"
        f"<td><b>{ACTION_LABELS.get(a, a) or '—'}</b></td></tr>"
        for g, a in config().get("gestures", {}).items()
    )
    showInfo(
        f"<h3>{TITLE}</h3><table>{rows}</table>"
        "<p>Hold a gesture for a moment to trigger it; lower your hand before "
        "repeating the same gesture. A rating gesture on the question side "
        "first reveals the answer.</p>"
        "<p>Change the mapping in Tools → Add-ons → Gesture Review → Config.</p>",
        textFormat="rich",
        title=TITLE,
    )


def _on_state_change(new_state: str, old_state: str) -> None:
    cfg = config()
    if new_state == "review" and cfg.get("auto_start_in_review", False):
        start()
    elif (
        old_state == "review"
        and new_state != "review"
        and cfg.get("auto_stop_outside_review", True)
        and new_state not in ("resetRequired",)
    ):
        stop()


def _on_card_shown(*_args: Any) -> None:
    if _window is not None:
        _set_reviewer_badge()


def _on_profile_will_close() -> None:
    stop()


_setup_menu()
gui_hooks.state_did_change.append(_on_state_change)
gui_hooks.reviewer_did_show_question.append(_on_card_shown)
gui_hooks.reviewer_did_show_answer.append(_on_card_shown)
gui_hooks.profile_will_close.append(_on_profile_will_close)
