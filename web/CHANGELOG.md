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

## [2.12.0] - 2027-01-01

### Added
- Search shows what’s playing, who requested a song and its queue position.
  Remove your own request from search and use Undo if you change your mind.
  Hosts and co-hosts can remove anyone’s requests.
- Choose Show more for additional matches. TVs and low-memory devices show
  up to 12 songs per page with Previous and Next controls.
- Empty searches offer suggestions based on the queue, songs sung on this
  device, saved songs and recent matches. Suggestions run locally.

## [2.11.0] - 2027-01-01

### Added
- Rooms use a Cloudflare WebSocket connection first. Guests can rejoin with
  their saved identity and approval. WebRTC remains available as a backup.
- Host Setup shows the estimated daily room budget. Warnings appear at 80%
  and 95%. Near the limit only playback clock updates slow down. The host
  keeps its queue and local controls if room services become unavailable.

## [2.10.6] - 2027-01-01

### Fixed
- **Low-memory search** in host **Setup** avoids opening extra YouTube players
  on projectors and TVs. It uses smaller thumbnails and labels unchecked results.
  YouTube may skip a song that cannot play in an embedded player.
- Adding a song keeps existing rows in the queue and fullscreen view.
- Scanning the QR code again in the same browser can pick up your identity
  from a hidden tab. Returning from another app requests the current queue
  while checking the connection.
- Joining starts sooner on slow networks. Phones can try a second room service
  after 750 ms and temporarily skip an unresponsive backup.
- A phone reconnecting after a drop tries the last working service first.
  **Retry now** becomes available after five seconds or sooner after repeated failures.
- If the connection service reports too many requests, the app explains the
  one-minute pause and retries automatically. Current playback continues.

## [2.10.4] - 2026-12-31

### Fixed
- **Phones can join rooms again.** The public service that introduces a phone to the
  host started disconnecting any phone whose join request had a detail it does not
  know, so joining retried forever. The request now has only what the service accepts.

## [2.10.3] - 2026-12-31

### Changed
- **The 2.10.2 memory changes are undone**; the app works as it did in 2.10.1. TV
  performance mode no longer turns itself on in Chrome on small devices (it can still
  be turned on in Setup), searches check up to three results at once unless that mode
  is on and a song is playing, and background pictures chosen on the host screen are
  kept at their original size.

## [2.10.2] - 2026-12-31

### Fixed
- **Less memory used on projectors and TV boxes in Chrome**, where the browser could
  close the room for using too much. Chrome hides the device's name and Android
  version, so TV performance mode did not turn itself on there. It now also turns on
  for devices with about 2 GB of memory or less, and for a TV, projector or old
  Android that Chrome identifies when asked. A choice already made in Setup is kept.
- **TV performance mode checks search results one at a time**, whether or not a song
  is playing, so at most two YouTube players are open at once instead of four.
  Results still appear as they are found, but a full search takes longer.
- **Large background pictures are scaled down on the host screen** to at most 1920 px
  on the long side, as pictures sent from a phone already were. One that is already
  set is scaled the next time the app opens. Animated GIFs are kept as they are.

## [2.10.1] - 2026-12-22

### Added
- A **Minimize player** button keeps the song playing while you browse or edit the queue.
  Use **Restore player** to return to the larger stage.
- **Fullscreen** fills the browser tab on devices that cannot put the entire stage in
  native fullscreen. The room code, join requests and controls stay available.
- A **How to play** guide and a shortcut from an empty queue to song search.

### Changed
- The home screen has a dark concert theme, larger host and join buttons, and a
  stage microphone that stays in view when you turn your phone sideways.
  The light theme and saved theme preference are still available.
- The room adapts to TVs, portrait tablets, phones and short landscape windows.
  Tabs have visible names, and the guest remote keeps navigation within reach.
- The app caches its new typeface and stage artwork for offline startup.

## [2.9.0] - 2026-12-21

### Added
- **Hide the fullscreen controls yourself.** A new button with a crossed-out eye,
  next to the exit-fullscreen button, puts away the controls and the Up next
  row at once. They then stay away when the mouse moves or a key is pressed,
  until you bring them back.
- **Two round toggles in fullscreen.** A faint round button at the top centre
  shows or hides the Up next row, and one at the bottom centre shows or hides
  the controls. They never hide in fullscreen, and a TV remote reaches them
  once everything else is hidden.
- **"Use the TV's volume" in Setup, on by default.** Songs play at full volume,
  so the TV's (or phone's) own volume buttons are the only volume: at the
  device's maximum, the song is at its maximum. The room's volume slider is
  hidden; mute stays. Turn the setting off to get the slider back, so phones
  can change the volume. A web page cannot read or change the device's own
  volume, so this is how the two stop disagreeing. At 10 PM the room now asks
  for the TV to be turned down instead of lowering its own volume, unless the
  setting is off.

### Changed
- **Song titles are readable again.** In search results, the queue and the
  library, the star, + and Add buttons now sit on their own line under the
  title and channel, and a title can take up to three lines instead of being
  cut short on one. The song playing now can take two lines.
- **Fullscreen controls hide after 10 seconds when paused too**, not only while
  a song plays. They also hide when a TV remote has left focus on them; focus
  then moves to the round toggle, so one press of OK brings them back.

## [2.8.0] - 2026-12-21

### Added
- **A co-host can set the screen background from their phone.** In **Setup →
  Screen background**, a co-host chooses a picture or a short video on their
  phone and it appears on the host screen. They can also change its size and
  fade, or remove it. Pictures are scaled down on the phone to at most 1920 px
  on the long side before sending. Videos can be up to **10 seconds** and
  **20 MB**: a 10-second clip recorded in 1080p or 720p on most phones fits; 4K
  clips are refused. The phone shows its progress while sending. The host screen
  checks it can play the file before replacing the current background, and the
  phone is told why if it cannot. The file is kept on the host device only.
- **Scroll buttons on the TV screen.** When the open tab in the side panel (search
  results, Setup, the queue) is longer than the screen, two round buttons appear
  at its bottom right that scroll it up or down by most of a screen. They work
  with a TV remote (press right from the list to reach them, then OK) as well as
  with a mouse or touch.

### Changed
- **Fullscreen controls and the Up next row stay up for 10 seconds** after a song
  starts or the screen is touched, instead of 3.
- **New rooms let guests straight in.** Join approval is now off by default, so
  anyone with the code or the QR joins without waiting in a lobby. Switch on
  **Setup → Join approval** to have guests wait until you let them in. A room
  that is already open keeps its current setting.

### Fixed
- **A guest that reloads the page always gets its own place back.** Now and then
  a phone that rejoined did not learn which guest it was, so it could not see its
  own songs as its own or vote, until it left and joined again. The host screen
  now tells each phone who it is with every update.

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
