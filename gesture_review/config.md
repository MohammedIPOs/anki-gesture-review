**gestures**: which action each hand gesture triggers.
Gestures: `Open_Palm`, `Thumb_Up`, `Thumb_Down`, `Pointing_Up`, `Victory` (peace sign), `ILoveYou` (thumb + index + pinky), `Closed_Fist`, `Punch_Right`, `Punch_Left`.
A punch is a fist moving quickly toward the camera; `Punch_Right` is your right hand. Punches are experimental and off by default, because raising a thumbs-up toward the camera can be mistaken for a punch.
Actions: `show_answer`, `again`, `hard`, `good`, `easy`, `undo`, `replay_audio`, `bury`, `suspend`, `mark`, `none`.

**swap_hands**: set to true if your right and left punches come out reversed.

**ok_sign_scroll**: hold the OK sign (thumb and index tips touching, other fingers up) and move your hand up or down to scroll a long card. Ratings and punches pause while you hold it.
**scroll_speed**: how far the card moves for a given hand movement (default 3: moving your hand the full height of the camera view scrolls three screens).

**rating_on_question_shows_answer**: if true, a rating gesture on the question side reveals the answer (show it again to rate).

**auto_start_in_review**: open the camera automatically when you start reviewing.
**auto_stop_outside_review**: close the camera when you leave the review screen.
**toggle_shortcut**: keyboard shortcut to start/stop the camera.

**min_confidence** (0–1): how sure the model must be before a gesture counts.
**hold_ms**: how long a gesture must be held before it fires.
**release_ms**: how long the gesture must disappear before the same gesture can fire again.
**cooldown_ms**: minimum gap between any two actions.
**num_hands**: hands to track (1 or 2).
**delegate**: `auto`, `GPU` or `CPU` for MediaPipe inference.

**camera_resolution**, **mirror_preview**, **window_on_top**, **window_size**: camera window options.

**background**: what appears behind you in the camera view. `none` (your real room), `blur` (your room, blurred), `studio` (a plain dark backdrop) or `image` (your own picture, see below).
**background_image**: with `background` set to `image`, the file name of a `.jpg`, `.png` or `.webp` placed in the add-on's `user_files` folder.
**blur_face**: blur your face in the camera view. If the face model can't run, the camera view stays hidden instead of showing your face.
**show_tooltip**, **show_reviewer_badge**: on-screen feedback when an action fires.
**debug_log**: write a log to `user_files/debug.log` in the add-on folder.

Changes apply the next time you start the camera.
