# Changelog — website

Every change to the published site at https://augustof2022.github.io/KaraokeNatinWeb/
gets a new version, fixes included. The version is shown in the site's footer, so
anyone can tell whether a fix has reached their phone or TV: if the footer shows a
version listed here, that device has everything up to and including it. Tap
**Check for updates** in the footer to fetch the newest version.

How to release a change: see "Versioning" in [README.md](README.md#versioning).

Versions follow [Semantic Versioning](https://semver.org/): **patch** (2.6.10 → 2.6.11)
for fixes, **minor** (2.6 → 2.7) for new features, **major** for changes that break
existing rooms or saved data.

## [2.7.0] - 2026-12-20

### Added
- **Up next, in fullscreen.** On the host screen in fullscreen, the next songs
  show in one row along the top whenever the controls do, and hide with them
  three seconds into a song. Choosing a song in the row plays it now; the song
  that was playing goes back to the front of the queue.
- **Built-in search keyboard on the host.** On a TV or a touch screen, searching
  from the host screen opens the app's own keyboard inside the side panel instead
  of the device's keyboard, so the video and the search results stay in view while
  you type. **Setup → Built-in keyboard** turns it off or on for that device. While
  the keyboard is open, the invite QR above the tabs is hidden to make room; it
  comes back when the keyboard closes.
- **Use the whole host screen with a TV remote.** The arrow keys move between all
  the buttons — playback controls, the up-next row, tabs, search, the keyboard,
  search results and Setup — and OK/Enter presses the one that is highlighted, so a
  TV browser no longer needs its mouse mode. The highlighted button has a bright
  outline. Moving the mouse or touching the screen hides the outline again.
- **Screen background.** **Setup → Screen background** takes a picture or a video
  (the video loops, muted) and shows it on the host screen, in fullscreen and the
  normal view, while nothing is playing or a song is paused. Press play to go back
  to the song. Choose **Fill screen**, **Fit to screen**, **Stretch** or **Tile**
  (a video tiles as **Fit to screen**), and how long the fade takes (3 seconds by
  default, or off). The file stays on that device; it is not uploaded or sent to
  guests.

## [2.6.12] - 2026-12-07

### Fixed
- **Coming back to the app no longer covers the room with "Reconnecting".** When
  a guest returns from another app, a locked screen or a brief network drop, the
  room stays on screen while the connection is checked, and the badge at the top
  shows **reconnecting…**. Most of the time the room is back in under a second
  and nothing else appears. The full **Reconnecting to the room** screen now
  shows only if it takes longer than 5 seconds, or straight away if the phone is
  offline. Buttons tapped during those seconds are not sent; a short message
  says to try again in a moment.
- **Retry now** appears after 15 seconds counted from when the connection
  dropped, not from when the reconnecting screen appeared.

## [2.6.11] - 2026-11-16

### Fixed
- **Joining a room no longer asks you to retry straight away.** While a phone is
  still connecting, the "Joining the room" screen shows a mic-and-music-notes
  animation and the current step. **Retry now** appears only once the join is
  clearly stuck: three failed attempts in a row, 15 seconds without success, or
  the phone being offline. It keeps retrying on its own the whole time.
  **Leave room** stays available so a guest can always back out.

### Added
- This changelog, and a CI check that every change to the site raises the version.

## [2.6.10]

The version live when this changelog was started. Earlier changes are in the git
history of `web/`.
