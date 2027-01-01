# KaraokeNatin (web)

Browser karaoke with a Cloudflare room service and a direct WebRTC backup. One screen hosts and plays the video;
everyone else scans a QR code and their phone becomes a remote — search a song, queue it,
reorder, skip.

This is a stripped-down web port of the [KaraokeNatin desktop
app](https://github.com/nojukuramu/KaraokeNatin) (Tauri + Rust). The desktop version runs a
real server on the host machine. A GitHub Pages site cannot, so this version is built around
that constraint rather than pretending it away.

**This fork’s website URL after deployment:** https://augustof2022.github.io/KaraokeNatinWeb/

Publishing instructions: [repository README](../README.md#publish-your-website).
Upstream source and revision: [UPSTREAM.md](UPSTREAM.md).

---

## Leaving a room

On the host screen, **Leave** opens a confirmation inside the app. Choose
**Keep room open** to cancel or **Close room** to stop playback, disconnect guests,
and return home. This also works when the browser suppresses its own popups.
Guests can use **Leave** to return home without closing the host’s room.

## Versioning

Every change to the published site gets a new version number, fixes included. The
number is shown in the site's footer (e.g. `v2.6.11`), and [CHANGELOG.md](CHANGELOG.md)
says what each version contains. To check whether a fix has reached a phone or TV,
compare its footer with the changelog; **Check for updates** fetches the newest one.

To release a change, from `web/`:

```bash
node tools/bump-version.js patch   # fixes: 2.6.10 → 2.6.11 (or minor / major)
```

That updates the version everywhere it lives (`js/app.js`, `sw.js`, and the `?v=` on
every asset in `index.html`) and opens a `## [x.y.z]` section in `CHANGELOG.md` for
you to fill in. Then:

- **On the pull request**, CI's *Website (version and tests)* job fails if the site's
  shipped files changed without a higher version and a changelog entry
  (`tools/version-bump-check.js`), and runs the full website test suite.
- **On merge to `main`**, the Pages workflow deploys the site, tags the commit
  `web-v<version>` and publishes that version's changelog section as a GitHub Release.

Changes only to `tools/`, docs or tests don't need a new version.

## How rooms connect

The published site uses secure WebSockets to a [Cloudflare Worker](../services/rooms/README.md).
A room code selects one Durable Object. The projector handles admission and sends
each phone its own view of the room. Joining, returning from another app and
rescanning the QR code reuse the same local guest identity where available.
The service sees room messages, including guest names, queue data and shared
backdrops. It stores no message history. YouTube plays directly on the host.

Host Setup shows the app’s estimated daily request budget. At 80% the host sees
a warning. At 95% playback clock updates slow down. When the budget runs out,
or the service cannot be reached, phones try WebRTC automatically. The host
keeps playing even if both connections fail. A working internet connection
is still required for YouTube. Keep the projector tab running.

### Direct WebRTC backup

Two browsers can talk directly over a WebRTC data channel, but they cannot *find* each other
alone — someone has to pass the first connection details across. That is the only job given
away here:

```
Host screen ──── register "kn-ABC123" ────▶  public PeerJS broker  ◀──── "who is kn-ABC123?" ──── Guest phone
     ▲                                       (relays SDP + ICE only)                                  │
     └──────────────── WebRTC data channel, direct, everything else ────────────────────────────┘
```

The room code **is** the host's peer id (`kn-<code>`), so a guest needs nothing but the code
to find the host. The broker sees a handful of connection-setup messages and nothing else —
the queue, names, commands, and playback state never touch it.

The PeerJS wire protocol is implemented directly in [`js/peer.js`](js/peer.js) (~40 lines of
WebSocket); the PeerJS library itself is not used. There are no dependencies of any kind, no
build step, and no CDN — every byte is in this folder.

### What makes the connection hold up

Room connections are the part that actually breaks in the wild, so redundancy is layered:

- **Room services.** The host registers on both brokers. A guest gives the preferred
  broker 750 ms before trying a second socket. Only the first answer starts a peer
  connection. A recently unavailable backup can be skipped for five minutes.
- **STUN and TURN.** The offer and answer each wait up to 150 ms for the first
  network address. Later addresses, including relay routes for mobile networks,
  follow separately. A lost offer is sent again with the same connection ID.
  The optional credential Worker limits requests to ten per minute per public IP.
  A visible HTTP 429 response explains the delay on that device and pauses
  credential requests in that tab for one minute. Other network errors don't
  identify a quota and receive the general connection warning.
- **Heartbeats.** Both sides send a ping every five seconds. After three silent
  intervals a foreground guest checks whether the connection still works.
- **Backoff with jitter** on every reconnect, so a flapping network does not turn into a
  stampede — capped hard while the tab is on screen, because somebody is watching it.
- **Snapshot state.** The host broadcasts the whole room state on every change, so a guest
  that missed messages is correct again the moment one lands — no patch replay to get wrong.
- **Safe reconnecting.** Room controls are blocked while a guest is disconnected or waiting
  for a fresh host snapshot. Commands tapped while offline are not queued for later.
- **Session resume.** The host's room code, token, and queue survive a reload; guests are
  restored with the same identity and prior host approval. Reopening the site or the same
  room link resumes the saved session automatically, within the 12-hour resume window.
  Explicitly leaving, closing the room, or being removed clears the saved session.
  On browsers with Web Locks and BroadcastChannel, a new QR tab can take over
  the saved identity from a hidden tab in the same browser. Two visible tabs
  still get separate identities. A frozen tab may be unable to hand off.

### Coming back

The hard case is not a link that breaks — it is a *page* that stops. A pocketed phone, a
closed lid, a tab left behind for an hour: the socket still reports `open`, the timers that
would have noticed never ran, and the browser says nothing on the way back in. Everything the
page believed about its connection was frozen along with it, so none of it can be trusted.

- **Every wake-up is heard.** Visibility, `focus`, `online`, a bfcache restore (the only
  signal iOS Safari gives), and a clock-gap check for the case none of those fire at all — a
  laptop that slept with this tab in front, where the page never lost focus and every timer in
  it simply stopped. Both roles listen: a host nobody can find is as dead as a guest.
- **Allow time to wake.** A foreground phone gives a silent channel two chances
  to reply. It requests the queue alongside the first probe and ignores snapshots
  buffered before the reply. A completely silent channel has nine seconds
  to recover. A reported disconnect on an established link gets
  four seconds to recover. The host keeps a longer grace period for sleeping guests.
  Slow mobile handshakes still have up to 30 seconds after the answer arrives.
- **One attempt at a time.** Reconnection is a single supervised attempt guarded by a
  generation counter, with every timer owned and cancellable. Wake-ups used to each start a
  fresh attempt without cancelling the one already scheduled — all sharing one connection id,
  so each new attempt made the host discard the previous link, whose close scheduled another
  attempt. A phone picked up twice could sit there retrying forever.
  Recent handshakes now survive wake-event bursts, duplicate offers reuse the same answer,
  and callbacks and ICE candidates from older negotiations cannot replace the current one.
- **A stale id is not a lost room.** A broker holds a peer id for a while after the socket
  behind it dies, so a host that reconnects quickly is told its own room code is taken. It
  waits that out with the same token and never silently renames the room. Existing data
  channels remain usable while invitation brokers reconnect; the host badge says so.
- **The host cleans up after itself.** On wake it re-registers, proves each guest link, and
  re-broadcasts the room — so the guest list is not full of people who left during the nap,
  and everyone still there is looking at the same queue.

Browsers can suspend background tabs and stop closed pages completely. This app retains
membership and reconnects when the page runs again; it cannot keep a stopped browser
connected. Keep the host tab open on the host screen. Continuing playback and serving a
room while the host browser is closed would require an always-running backend.

## Fullscreen and reconnecting

Choose **Fullscreen** on the host screen to see the room code and playback
controls over the video. If the browser cannot put the whole stage in fullscreen,
KaraokeNatin fills the current tab. Select **Exit fullscreen** or press Escape to
return to the previous player size. The host can allow or decline join requests
from the panel beside the fullscreen video.
YouTube’s controls remain usable; the separate embedded player does not forward
double-click or double-tap gestures to the room’s fullscreen control.

Disconnected guests see a reconnecting screen with **Retry now** and **Leave room**.
Room controls return after the connection and a fresh host snapshot arrive. Actions
attempted while disconnected are not queued or replayed.

First-time guests see **Joining the room**, with progress through finding the
host, connecting the devices, and loading the room. Retry preserves a handshake
that is still in progress. The fullscreen host panel shows incoming connections
before an approval request can arrive; approval buttons appear when the guest
connection is ready.

Wi-Fi-to-mobile connections can require a TURN relay. The shared public relay
is a best-effort default. A dedicated Cloudflare TURN integration is prepared in
[`services/turn-credentials`](../services/turn-credentials/README.md); it requires
deployment to a Cloudflare account and the `TURN_CREDENTIALS_URL` Actions variable.
It is inactive until configured. Never place the long-lived TURN API token in
the website. Validate the activated relay on real mobile and Wi-Fi devices.

## Playback performance and buffering

The host plays YouTube directly in the browser. Phone remotes and GitHub Pages
hosting do not relay the video stream. Smooth playback still depends on the host’s
browser, device, Wi-Fi, and connection to YouTube—not only a speed-test result.

YouTube’s own player controls are available on the video. If playback buffers,
open its settings menu and try **Quality → 480p or 360p**, when that menu is
available. The app does not force a resolution; YouTube controls quality selection.
Use the room’s fullscreen button to retain the join QR code and score overlays.
If Chrome shows a memory warning while searching or adding songs, turn on
**Setup → Low-memory search** on the host. It defaults on for recognized TVs,
projectors, non-phone Android browsers, devices reporting at most 2 GB of RAM
and tabs restored after a browser discard. You can also search on a guest
phone and leave the projector playing. **TV performance mode** separately
reduces effects and limits regular search checks to one at a time. Both
preferences are saved on the device.

In the normal view, playback and view controls sit below the host video.
Choose **Minimize player** to make more room for search and the queue. On wide
screens, the video moves into a narrower column. On phones and portrait tablets,
the controls sit beside a compact player above the tabs. **Restore player** brings
the larger view back. Changing the view keeps the same YouTube player running.

In fullscreen they share a bottom overlay, and the Up next row runs along the top.
Pointer movement, a tap/click, a key press or keyboard focus reveals both; they hide
after 10 seconds of inactivity, playing or paused. An active slider drag keeps them up.
If remote focus is on one of them as it hides, focus moves to its round toggle.
Two faint round toggles, at the top and bottom centre, are always shown in fullscreen
and show or hide the Up next row and the controls. The hide button (crossed-out eye)
puts both away; after that, only the toggles bring them back until fullscreen ends.
The fullscreen QR stays visible on the right, below the queue and YouTube's top
menu icons. It allows clicks
and taps through to the player beneath it. YouTube controls the location of its
own quality/settings menu; the app cannot move that cross-origin menu.
Keep the host tab in the foreground. If it still pauses, compare the same video
directly on YouTube on the same device, browser profile, and quality setting.

Playback-clock updates only repaint the progress display and send throttled guest
snapshots. They do not rebuild the queue/leaderboard or rewrite unchanged room
storage every second. Real queue, guest, and sound-setting changes still update
and save immediately. These changes reduce app-side work; they cannot guarantee
that YouTube’s video stream will never buffer.

## Search

Two independent public mirror networks, tried in order, several hosts at a time:

1. **Piped** — `/search?q=…&filter=videos`
2. **Invidious** — `/api/v1/search?q=…&type=video`

Whichever answers first wins, and the winner is remembered for next time. If both tiers are
exhausted the app says search is unavailable rather than spinning — and **pasting a YouTube
link always works**, since that path needs no mirror at all (title lookup falls back through
YouTube's own oembed, then Piped, then Invidious, then a bare playable entry).

### Karaoke only, or all of YouTube

**Setup → Karaoke tracks only** (on by default) sets the search mode for every phone
in the room. On, search behaves as described below: the query is biased towards
karaoke, music videos and clips are hidden, and thin lists are topped up with
karaoke phrasings. Off, the query goes to the mirror exactly as typed and every
result that can play in the embed is shown, so the room can queue any video.
Karaoke tracks are still badged in both modes. Only the host and co-hosts can
change it.

Search does not go through the room: each phone asks the public mirrors
directly, so a search that comes back empty says nothing about the room's
connection.

### Browsing and queue controls

Choose **Show more** to browse additional matches. The app uses remaining
matches first, then requests another page from a public mirror. It skips
duplicate video IDs and remembers three first pages for five minutes in
memory. Availability depends on the mirror. Each search is limited to
eight pages and twelve requests to the search adapter.

Phones and tablets display up to 15 songs per page and larger windows up
to 20. At most two pages stay on screen. TVs, hosts in TV performance mode
and low-memory devices use **Previous** and **Next** with one page of up
to 12 results. Queue positions update through existing room messages.
Guests can remove their own requests. Hosts and co-hosts can remove any
queued song. **Undo** is available for six seconds after removal.

With an empty search, the app suggests topics, channels and up to six
songs using the current queue, local singing history, saved tracks and
recent matches. Artist and genre clues come from titles. Suggestions
require no background searches or player checks. **Clear** under Recent
searches clears the in-memory list and recent suggestions from searches.

### Checking whether songs can play

In **Low-memory search**, the host opens no extra YouTube frames. It checks
the saved verdicts for each page, hides known failures and
marks unknown results **unchecked**. Pasted links also use the cache.
Playback may skip a blocked song. Turn this setting off for the regular
checks below. Guest phones continue to check their own searches.

A mirror returns plenty of videos the host screen can never show: the owner
disabled embedding, the upload is private, the video is gone. Those used to reach
the queue and fail in front of everybody, on the one screen nobody wants to be
fiddling with mid-party.

There is no honest API for the question — oEmbed's 401 is a rumour rather than a
contract, and neither mirror carries the flag — so `js/embed.js` asks it the only
way that matches what the host will do: it hands each id to a real, muted,
offscreen YouTube embed and calls `cueVideoById`. Cueing loads no video stream; it
asks YouTube whether it *would*, which is exactly the question, and a refusal comes
back as the same player error (101/150/100/5) the host would have hit.

Two things keep the vetting from feeling like a wait:

- **Verdicts stream.** Three probes run at once and every result is rendered the
  moment it clears, so the first playable song is on screen in about the time one
  probe takes rather than after the whole list. Answers arrive out of order; rows
  are placed by their original rank, so the list fills in fast *and* stays in the
  mirror's ranking.
- **Verdicts are remembered.** Embeddability is a property of the video, not of
  today, so it is cached in the browser — a repeat search probes nothing at all,
  and the cache survives a reload.

Uncertainty used to be shown on the same reasoning — that hiding a playable song is
worse than showing one that turns out not to be. Rooms disagreed. An "unchecked" row
is usually an unembeddable video whose refusal landed after the probe gave up, and it
fails on the big screen in front of everybody. So they are held back now, with one
exception that matters: if a sweep ends with **nothing** to show, the whole held set is
released, because that is the shape of a blocked IFrame API and not of thirty bad videos.
A pasted link goes through the same gate and is refused up front with a reason.

### Is it actually karaoke?

Asking the mirror for karaoke does not make the mirror deliver it. A search comes back
with the official video, three live performances, a reaction, and — somewhere in there —
the track people can actually sing over. `karaokeScore` in [`js/search.js`](js/search.js)
reads the title and the uploader and returns a confidence, used at two thresholds:

- **Above 0.9** the row is badged **Karaoke**, with a border that shifts through purple,
  pink and orange. In a list of twenty this is the row the room came for, and it has to be
  findable without reading a word. Badging on a hunch would make the badge worthless by
  the third search, so only the ones where the title *and* the uploader agree get one.
- **Below 0.45** the row is not shown at all. A room looking for something to sing has no
  use for a reaction video, and a list where four results in five cannot be sung is a list
  nobody scrolls to the bottom of.

Terms are matched in the languages this app is actually used in — "videoke" and "minus
one" are what a Filipino room searches for, and dropping their results for want of the
word "karaoke" would be a bug that only ever shows up somewhere else. **A pasted link
bypasses all of it**: someone who pastes a URL has already decided, and second-guessing
an explicit instruction is the app arguing with its user.

### When the list comes back thin

Between the embeddability sweep and the karaoke filter, a search that started with twenty
results can end with four on screen, and four is a dead end rather than a choice. So the
same song is asked for again in different words — "… karaoke version with lyrics", "…
videoke minus one" — and the answers are merged. Different words, not the same words
twice: a mirror is deterministic, so re-running one query is a guaranteed way to get the
identical page back. The first page tries up to three rounds if fewer than ten results survive.
Regular searches check up to 24 candidates per page. Low-memory mode stops
as soon as it has a batch of results.

Queries are quietly biased toward karaoke tracks: `anak` goes to the mirror as `anak karaoke`,
because this is a karaoke app and the official music video is almost never what you want. The
bias never appears in the search box — echoing back a query the user did not type reads as a
bug — and is skipped when they already said "karaoke" themselves. See `biasToKaraoke` in
`js/search.js`.

## Scores

A song that plays to the end gets a score on the stage, including in fullscreen.
Score generation is silent: no drumroll, ticking, reaction sounds, or spoken line.

The number is weighted rather than uniform. A flat 65–100 hands out a 97 every third song and
the score stops meaning anything, so the middle is where almost everyone lands, both extremes
are rare enough to be worth a reaction, and **101** exists so that once a night somebody breaks
the machine. **A skipped song is never scored** — half a chorus is not a performance, and
scoring it would make every number in the room worthless within about four songs.

The number counts up, easing out near the final score. The leaderboard then
slides in and moves the singer to their new place. Animations and confetti
remain available. The Room sounds setting controls other room effects;
enabling it does not re-enable score audio.

Scores stack up in a session leaderboard (best score, then average) under **Scores**. Both the
scoring and the leaderboard are on by default and can be switched off by the host under
**Setup**; turning the leaderboard off clears the night's table rather than hiding it. The
sounds have their own switch beside them.

## Games

A tab built for more than it currently holds: a game is a small pool of state on the room
plus a queue entry that means "run me", and nothing about the queue, the player or the
scoreboard knows which game it is looking at.

### Song Roulette

Everyone drops songs into a pot from Search (the ＋ on a result offers the roulette
alongside your playlists). Once there are three, the host or a co-host can drop the pot
into the queue as a single entry — and when that entry reaches the stage the room spins
twice, on the big screen where everyone is already looking: first for **who sings**, then
for **what**. The picked song plays credited to the picked singer and is scored like any
other, and then the room is asked whether it wants another.

Four rules are worth stating because they are the ones people argue about:

- **A picked song leaves the pot — unless the room says otherwise.** A pot of five is five
  rounds by default rather than an unbounded supply with the same song coming up twice.
  But a room that curated twenty good tracks wants them to stay in, so *Keep picked songs
  in the pot* is a switch. With it on, the one that just played is skipped where there is
  anything else to draw: the same song twice running reads as a broken wheel, not as luck.
- **The host can be excluded.** Whoever is running the night is usually not one of the
  people playing, and a wheel that keeps landing on the person holding the laptop stops
  being a game. If excluding them would leave nobody at all, they are back in — a
  roulette with no candidates is a dead end, not a rule being enforced.
- **Nobody gets two rounds running** where anyone else is available. Twice is a
  coincidence the first time and a broken wheel the second.
- **Starting and continuing are different bars.** Three songs to start a roulette, one to
  carry on with the one already running: refusing the second round of a three-song pot
  because the pot is now "too small" would end the game two thirds of the way through it.

### Another round?

Ten seconds, and **everyone in the room votes**. It is a show of hands rather than a race
to a button: the first person to tap would otherwise decide for everybody, which is the
same problem as only the host deciding with the added indignity of being arbitrary. The
tally is live, tapping again changes your mind, and the window runs its full length before
anything happens. A tie goes to spinning again — the offer exists to keep a game going, so
the tie-break should too — and nobody voting at all means the queue carries on, because
silence is not a mandate to hijack it.

The bar stays below the host video in windowed view and moves into the stage for
fullscreen; guests keep their controls in the room body.

### Where it opens

The Games tab is a menu of compact tiles, so it stays readable however many games end up
in it. The roulette opens from its own tile, and *where* it opens is the point:

- **On a phone**, a sheet rising from the bottom — the native shape for "this now, please".
- **On anything wider**, inline, hanging off the tile it belongs to inside the side column.
  A modal on a host screen would black out the one thing the room is watching in order to
  ask a question about it, and the side column is beside the player rather than over it.

It is one panel moved between the two rather than two that can drift apart, and a window
dragged across the breakpoint re-homes it.

## The 10pm rule

Somewhere around ten, a karaoke night stops being the singers' problem and starts being the
neighbours'. Once — at 10pm, once per browser per night — a message slides across the stage and
the volume eases down to half. With **Setup → Use the TV's volume** on (the default since 2.9.0)
the room has no volume of its own to lower and cannot reach the TV's, so the message asks for the
TV to be turned down instead.

Turning it straight back up is allowed and sticks. This is a nudge, not a curfew, and a nudge
that fights you is just a broken volume knob.

## Who can run the room

The host owns the player and the state. Under **Singers** it can also hand out **co-host** to
anyone in the room: a co-host can skip, clear the queue, change the setup, and remove a guest.
Two things stay with the host alone — appointing co-hosts (a co-host that could mint co-hosts
leaves the room with no owner) and being the host at all, which is not a role anyone can hand
back.

Every one of those checks is enforced by the host on the way in, not by hiding a button. A
guest that sends a `CONFIG`, `KICK`, or `CLEAR` down the wire without the standing for it is
refused and told why; `ROLE` is refused for everyone but the host. A UI that hides a control it
does not enforce is not a permission, it is a suggestion.

Removing someone is two things, and doing only the first is why "removed" guests reappear a
second later: the channel is dropped, *and* the reconnect their own retry loop is already
dialling is refused for as long as the room lives.

### The door

**Join approval** is off by default (since 2.8.0): whoever has the code or scans the QR
walks straight in. A room code is six characters from a 32-symbol alphabet against a
public broker: guessable given enough tries. Switching approval on in Setup is what turns
"anyone who guesses the code is in" into "anyone who guesses the code is in a lobby".

Someone waiting there can do exactly two things: say who they are, and ask for a fresh
snapshot. Every other command is refused where it arrives rather than filtered out of a UI
they are under no obligation to be running. They are not sent the room either — no queue,
no guest list, no scores, no roulette pot — because refusing a stranger's commands while
handing them the whole room to read is a lock on a door with the window left open. Refusing
someone drops the channel *and* bans the reconnect, the same treatment a kick gets, so a
refused arrival cannot sit there retrying all night.

Who has been let in survives a host reload with the queue and the room code. Without that, a
host refreshing the page would silently eject the entire room back into the lobby and have to
admit everybody a second time, which is worse than not asking at all. Switching the setting
off opens the door rather than stranding whoever is behind it.

**Max 2 in a row** (under Setup) keeps one person from holding the microphone all night. The
queue is walked once and the first song by a different singer is pulled forward whenever a run
would otherwise reach three — so it reads as "you got bumped one slot", not as a reshuffle. The
song playing right now counts towards the run, because it is the turn people in the room can
actually see.

## Library

Saved songs and playlists live in this browser and nowhere else. Tap ☆ on any search result to
keep it, ＋ to file it into a playlist. The library opens **without a room** (`#/library`), so a
set list can be built on the couch and queued in one tap when the room opens; search works there
too. Playlists can be reordered, renamed, and exported to JSON — local-only storage is one
cleared cache away from gone, so it has to be something you can carry out.

The relationship with a room is one-way: a room borrows from your library, never the reverse.
Nothing another guest does can reach into it.

Importing checks for collisions **before** it writes anything, and asks: skip what is already
here, or import it again. Re-importing the file you just exported is the common case and it is
genuinely ambiguous — silently skipping and silently duplicating are the same surprise from
opposite directions.

### Sharing one

Outside a room, **Share…** offers three roads, because the useful one depends entirely on who
is standing there:

- **As a file** through the system share sheet (messages, mail, AirDrop), falling back to a
  download — every mail and messaging app takes an attachment.
- **As QR codes**, for two phones that cannot reach each other at all. A library does not fit
  in one code, so it becomes a short slideshow of them: the payload is squeezed first (short
  keys, thumbnails dropped since they follow from the video id, playlists holding indices
  rather than whole songs again) and then cut into parts that are scanned **in any order** and
  reassembled at the far end. A 40-song library with a playlist is three codes.
- **Scanning** one, using the browser's own `BarcodeDetector`. Where that is missing (Safari
  and Firefox at the time of writing) the app says so and points at the file, rather than
  showing a camera that will never find anything.

Sharing hands over the same library, not a rearranged one: a song that only ever lived in a
playlist travels with it but does not arrive as a *saved* song.

## Adverts

YouTube serves them inside its own player, and no page may skip, click, or hide one: doing
it breaches their terms and takes the embed down with it. This app plays entirely through
that player by design, so there is nothing honest to be done about an advert except say
that one is running — which at least stops a room staring at an unfamiliar video for twenty
seconds and concluding the app has hung.

There is no flag to read for that, so it is inferred: an advert makes the player's reported
duration disagree wildly with the duration the search mirror gave for the song. It is a
heuristic and it is used for exactly one thing, a label. Nothing skips, scores or advances
on the strength of it, so being wrong costs a caption rather than somebody's turn. The Setup tab explains how ads work.

Open **YouTube account (optional)** under **Host a room** for account setup. **Open YouTube
to sign in** opens YouTube in a separate tab; sign in there using the same host device,
browser, and browser profile, then return and choose **Continue to host**. The panel is
also available in the room's **Setup** tab.

**Start hosting** starts a room immediately. It uses the browser's current YouTube
session; it does not log out an account already signed in. For YouTube guest playback,
use a separate signed-out browser profile. Room guests do not need Google accounts.

Signing in alone does not remove ads. Premium may apply if YouTube recognizes the
host’s signed-in browser session, but browser privacy settings and YouTube determine
whether that session is available to the embedded player. Ad-free playback is not
guaranteed. KaraokeNatin cannot read your YouTube login, verify Premium, or force an
account onto the player. Being signed in to a separate YouTube app or a guest’s phone
does not sign in the host’s browser.

## Statistics

Outside a room, the home screen offers a page about you: average and best score, songs
sung, time at the microphone, sessions joined and hosted, time in rooms, your best night
by average, and a winrate per game. It is built from three append-mostly tables in
[`js/stats.js`](js/stats.js) — a row per session, a row per song, a tally per game — and
everything on the page is derived at read time, so a statistic added later is a new
derivation rather than a migration.

Only *your* songs go in it. Other people's come down the same wire and are none of this
file's business; the score entry carries the singer's client id as well as their name,
because names collide and two Jos on one leaderboard should not become one row in anybody's
history. A round of Song Roulette is won by taking the night's top roulette score, judged
once by the host and written onto the score entry so every phone reads the same verdict
rather than racing the crown it can see.

Your personal history stays in local storage. Use the button at the bottom of
the page to erase it. Room scores are shared with other participants.

## The small things

- **Up next.** Three-quarters of the way through a song (77%), a small card in the corner of
  the stage names what is coming and who queued it, then goes away after a few seconds. It
  exists so the next singer stands up, not so the room stops watching the one still going —
  and it never runs while an advert is playing, since an advert's clock is not the song's.
- **Fullscreen join badge.** The QR and room code stay together on the right below
  YouTube's top menu row, including when the bottom playback controls hide. The badge does not intercept
  clicks or taps on YouTube controls beneath it.
- **Dragging the queue.** Every row has a grab rail. Everyone tries to drag a queue, and one
  that does not move reads as broken rather than as a list with buttons. It is pointer
  events rather than HTML5 drag-and-drop, because the queue that most needs reordering is
  the one on a phone and the drag API has never worked with touch. The drop sends the index
  it landed on, not a swap of two rows: the queue is live, somebody else's song can arrive
  mid-gesture, and the nearest slot is a better answer than refusing the drop.
- **Room tabs** have icons and text labels. They wrap into two rows in narrow
  spaces, so you can reach every tool with a tap or the arrows on a TV remote.
- **Theme** defaults to dark. Choose the sun to switch to light or the moon to
  return to dark. The browser remembers your choice.
- **Motion.** Every duration is roughly half as fast again as it was. A karaoke night is not
  an admin panel, and a panel that snaps into place pulls the eye off the person singing.

The concert artwork and the Latin variable font are local files in
`css/assets/`. [Plus Jakarta Sans](css/assets/Plus-Jakarta-Sans-OFL.txt) uses the SIL Open Font License.

## Install

The app is a PWA — installable on a phone, a desktop, or an Android TV, where it opens
full-screen with no browser chrome. The Install button on the home screen fires the browser's
own prompt where one exists (Chromium), and shows the manual steps where it does not (Safari,
Firefox). A service worker precaches the shell, so the app and your library open with no
network; playback still needs one.

Icons are generated from the desktop app's icon by `tools/make-icons.py` and committed, so the
site keeps its no-build-step promise.

### Staying current

Every stylesheet and script is requested with a `?v=<version>` matching `APP_VERSION`, and the
worker serves CSS and JS network-first. Both exist for the same reason: a cache that answers
for `css/app.css` regardless of the build once paired one deploy's fresh HTML with the previous
deploy's stylesheet, and the home screen laid itself out about 40% wider than the phone showing
it. A versioned URL a stale cache has never seen cannot be answered from it. Bump the number in
`js/app.js`, `sw.js` (`ASSET_V`), and `index.html` together — `tools/version-check.js` fails if
you don't.

Installed, there is no address bar to reload from, so a cached shell would otherwise serve last
month's build forever. The page asks the service worker for a newer one on load, when it comes
back to the foreground (at most every 30 minutes), and on **Check for updates** in the footer
next to the running version. A new build parks itself in `waiting` rather than taking over
mid-song: the app offers it, and a reload swaps it in only once you accept — or a toast says so
if you are in a room at the time.

## Names

A queue is a list of turns and a turn belongs to somebody, so a room will not let an unnamed
guest in. The home screen's Join form asks for a name alongside the code, and someone arriving
straight from a QR link meets the same question before the connection is made.

Remembering the name and asking the question are two separate things, and conflating them was
a bug: the gate used to be skipped entirely when a name was stored, so someone who lent their
phone to a friend — or *was* the friend — joined silently as whoever used it last and found out
when the queue said so. The gate always opens now, with the remembered name already typed into
it and selected, so accepting it is one tap and replacing it is one tap. It can also be changed
from the Invite tab inside a room, where it may be edited but not emptied.

## Files

| Path | What it is |
|---|---|
| `index.html` | Both screens (home, room); no framework |
| `css/app.css` | One stylesheet, mobile-first |
| `js/peer.js` | Broker protocol, WebRTC links, host/guest roles |
| `js/room.js` | Room state and the rules for changing it |
| `js/search.js` | Piped and Invidious paging, caching and link parsing |
| `js/discovery.js` | Local song, topic and channel suggestions |
| `js/player.js` | YouTube IFrame API wrapper (the host plays; everyone probes) |
| `js/embed.js` | Vets search results against a real embed — only playable ones show |
| `js/qr.js` | QR encoder, written from scratch (byte mode, v1–25, ECC L/M) |
| `js/sound.js` | The ticks, the drumroll and the chime — synthesised, no assets |
| `js/games.js` | Song Roulette's rules; the seam any future game plugs into |
| `js/stats.js` | What this phone remembers about its own karaoke nights |
| `js/icons.js` | The icon set — 24×24 line drawings on `currentColor`, no emoji |
| `js/library.js` | Saved songs and playlists, stored in the browser |
| `js/app.js` | Screens, wiring, and the host/guest seam |
| `sw.js` · `manifest.webmanifest` · `icons/` | Makes it installable and offline-capable |
| `tools/` | Tests and the icon generator — not served, not needed at runtime |

## Tests

From this directory, install the test runner and its browser once:

```bash
npm ci --prefix tools
cd tools
npx playwright install chromium
npm test
```

The Pages workflow runs these checks before deploying. The local broker tests
use native WebRTC data channels between browsers on the same machine. They
use host candidates only, so they do not depend on public STUN or TURN servers.
`peer-recovery-test.js` checks relay configuration separately.
A managed browser policy that disables
non-proxied WebRTC UDP can prevent those local peer connections in restricted
cloud environments. This restriction does not affect static-file or PWA checks.

Individual checks below run from `web/` after installing the test runner:

```bash
node tools/qr-test.js         # QR conformance: module counts, block layouts, capacities
node tools/room-reliability-e2e.js # fullscreen approvals, disconnected guests, TV mode
node tools/peer-offline-test.js # real transport rejects offline commands and verifies recovery
node tools/player-controls-test.js # quality controls, sound readback, buffering events
node tools/peer-recovery-test.js # wake/offer/answer races, broker conflicts (no browser)
node tools/session-recovery-e2e.js # browser resume, identity, explicit leave (stand-in transport)
node tools/screen-controls-e2e.js # bottom overlay, auto-hide after 10 s, pause, touch and keyboard behavior
node tools/tv-features-e2e.js # up-next row, built-in keyboard, remote navigation, scroll buttons, background
node --test tools/backdrop-transfer-test.js # a co-host's background sent in acknowledged pieces (no browser)
node tools/cohost-backdrop-e2e.js # a co-host's phone sets the host screen's background (local broker)
node tools/windowed-player-e2e.js # windowed player sizing, older CSS support and fullscreen transitions
node tools/playback-performance-e2e.js # progress without rebuilding the room or rewriting storage
node tools/leave-room-e2e.js  # app confirmation, room teardown, delayed player setup
node tools/youtube-setup-e2e.js # optional account guidance, safe popup, skip, room restore
node tools/e2e.js             # two real browsers, one real WebRTC link (needs playwright)
node tools/reconnect-e2e.js   # leaving the browser and coming back           (playwright)
node tools/player-e2e.js      # playback state machine against a mock player  (playwright)
node tools/library-e2e.js     # library, playlists, export/import, karaoke bias (playwright)
node tools/room-e2e.js        # co-hosts, kicking, setup, turn order, 10pm      (playwright)
node tools/embed-e2e.js       # only embeddable results reach the screen      (playwright)
node tools/install-e2e.js     # manifest, service worker, install button      (playwright)
node tools/games-e2e.js       # the roulette, dragging the queue, statistics  (playwright)
node tools/version-check.js   # one build version across index.html, sw.js, app.js
```

`tools/e2e.js` boots a static server and a local stand-in for the broker
(`tools/broker.js`, a dependency-free WebSocket server), opens a host and a guest in
Chromium, and drives a full session: connect, search, queue, reorder, remove, sever the link
and reconnect, reload the host. It never contacts a public broker, Piped, or YouTube — the
YouTube API is deliberately blocked, which also exercises the degraded-player path.

`tools/reconnect-e2e.js` covers the other half of that: not a link cut, but a page that went
away. It hides the guest tab and restarts the host underneath it, fires a flurry of wake-ups at
a guest whose room has vanished and counts the retry loops that result, kills the host's
signalling socket the way a sleeping laptop does, and squats on the host's peer id with a
foreign token to check the room keeps its code rather than renaming itself. Each check stands
for a way the room used to stay broken; two of them fail outright against the previous
connection code.

`tools/library-e2e.js` builds a library with no room at all, checks it survives a reload and a
round-trip through export/import, and then joins a room to queue a playlist into it. It also
asserts the karaoke bias reaches the wire and never the input box.

`tools/room-e2e.js` is about authority, so its checks come in pairs: the host or a co-host can
do the thing, *and* a plain guest asking for the same thing straight down the wire is refused
rather than merely lacking a button. It also drives the turn cap, and removes a guest and then
waits out their reconnect loop to prove they stay removed. Join approval gets the same
treatment: an arrival is held in the lobby, and a command sent straight down the wire from
there — past whatever the UI is or is not showing — is refused rather than applied. The 10pm rule is tested by moving
the clock rather than waiting for it: the page is told it is ten, and asked to prove it does
the whole thing exactly once however many times it looks.

`tools/games-e2e.js` covers the three features that are about state passing through more
than one pair of hands. It fills a roulette pot from two phones and checks the "added by"
survives the wire and that the same song cannot go in twice; queues a round and watches the
wheel land, credit the singer it picked, and take that song out of the pot; ends the song
and checks the score counts *up* to its number rather than appearing at it, that the
leaderboard follows it onto the stage, and that a plain guest — no co-host badge — is
offered a vote on another round, that their hand reaches the host, that the tally is
visible to the room, and that the window runs its course before anything acts on it. It checks the pot can be told to keep what it
draws, and that even then the same song never comes up twice running. It opens the
roulette on a phone and asserts an overlay with the *same* panel inside it rather than a
second copy, and on a wide screen asserts the opposite — no backdrop, and the stage still
on screen. It then drags a queue row past two others with real pointer events and checks
the reorder reaches every device. Finally it drives the statistics
page: empty first, then with history, and asserts the arithmetic — an average, a winrate, a
best — before erasing the lot and checking the store is really empty. The search assertions
are in the same file because they are the same question from the other end: the official
music video must never reach the list, the four karaoke tracks must all be badged, and a
list that comes back short must provoke a second, differently-worded search.

`tools/install-e2e.js` checks the static installability contract (manifest fields, icon sizes,
a worker with a fetch handler) and then our behaviour around the prompt — deferring it, firing
it on click, remembering a dismissal, and falling back to manual instructions when no prompt
event ever arrives.

`tools/embed-e2e.js` serves an IFrame API stand-in that refuses specific ids the way
YouTube does, and does it faster than it accepts the others — so a result list built
in the order answers arrived would come out visibly wrong. It checks that refused
videos never appear and are counted, that a row is on screen while the sweep is
still running, that the surviving rows sit in the mirror's ranking anyway, that a
repeat search probes nothing and a reload does not lose that, that a pasted
un-embeddable link is refused before it can be saved, and that a blocked IFrame API
hides nothing at all.

`tools/version-check.js` is the cheap one, and it guards a bug that cost a release: every
stylesheet and script in `index.html` carries a `?v=<version>`, and `sw.js` precaches those
exact URLs. Miss a bump and a returning visitor gets new markup with the previous build's CSS.
It fails if the three numbers disagree.

`tools/player-e2e.js` covers playback by serving a stand-in for the IFrame API that behaves
the way YouTube's really does in the two awkward cases: `loadVideoById` landing in `CUED`
instead of playing, and `playVideo` being ignored until the page has seen a user gesture. It
checks the CUED kick, the blocked-autoplay prompt, the tap that clears it, the state
reaching a guest, remote pause, `ENDED` advancing the queue, and volume/mute reaching the
player.

## Known limits

- **The host tab must stay open.** It is the player and the source of truth. It requests a
  screen wake lock where the browser allows one.
- **One tap on the host, once per session.** The desktop app plays straight away because a
  Tauri webview has no autoplay policy; a browser refuses to start audible video until the
  page has seen a user gesture. When the first song is queued from a phone and nobody has
  touched the host screen, the room puts up a tap-to-play prompt instead of appearing to
  hang. After that tap, songs start on their own for the rest of the session.
- **Very restrictive networks can block peer-to-peer entirely.** TURN covers most of it, but
  not a firewall that drops UDP and non-standard TCP alike.
- **Public brokers and mirrors are other people's infrastructure.** They go down. The
  fallbacks are why there are several of each, but "all of them at once" is possible.
- **Embedding is the video owner's choice.** A video that disallows embedding cannot play.
  Search results are now vetted against a real embed before they are shown, so one should
  not reach the queue in the first place — but a video whose permissions change between the
  check and the turn still can, and the room reports it and skips.
- **The room code is the first door, not the only one any more.** Six characters from a
  32-symbol alphabet is guessable given enough tries against a public broker, which is why
  join approval is on by default — a stranger who guesses a code reaches a lobby and can do
  nothing from it. Turn it off and the code is once again the only door. Either way, close
  the room when you are done.
- **Adverts cannot be skipped from here**, and will not be. See *Adverts* above.

## Differences from the desktop app

| | Desktop (Tauri) | This |
|---|---|---|
| Signalling | Rust socket.io server on the host | Public PeerJS broker |
| Guest UI | Served over LAN HTTP by the host | Same static page, `#/r/<code>` |
| State | Rust `RwLock<RoomState>` | Host JS, snapshot-broadcast |
| Search | `rusty_ytdl` in-process | Piped / Invidious mirrors |
| Playlists | Yes | Yes |
| Scoring | Yes | Yes, with a session leaderboard and a count-up reveal |
| Games | No | Song Roulette |
| Statistics | No | Per-device, local-only |
| Mic coverage | Yes | No — a browser cannot mix a microphone into the room |
