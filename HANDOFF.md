# Handoff notes

Short and current. Not part of the Docker image (`*.md` is ignored there).

## Status (2026-12-21)
Clean-up and smoothness pass released as v1.0.5 (PR #3). Checked against the simulated TVs only; first things to try on the real ones are listed at the end.
Since then: quick bar moved a little lower (nearer the thumb) with a wider gap above the tabs (v1.0.6), and it now
moves down while full screen by the height the browser bars freed (max 90px), so the first tap no longer makes it jump up.

## What changed and why
- **Bedroom (Samsung) could stop connecting for good** after one timed-out attempt (e.g. "Allow" not pressed within 45 s): leftover waiters swallowed the next connection's answer. Each attempt now has its own handshake listener.
- **Starring or reordering apps dropped the TV connection**, so the next key press had to reconnect. Now only a new IP, TV type or pairing reset resets it.
- **LG connection that died silently** (TV switched off at the wall) is dropped after a request gets no answer at all, instead of being reused.
- **Key presses go out at once** (Nagle's delay off on the TV sockets).
- **Live preview**: one frame at a time (no pile-up when SSH capture is slow), old frames freed (memory grew for as long as Live ran), no capture while the app is hidden, and the TV's own capture API is retried every 10 min instead of every frame (it logged a line per frame).
- **Tabs** only redraw the tab, so the preview and Live survive switching tabs. CX Home's list now refreshes after Add/Restore/raw save (it never did since the app opened on the Living Room).
- **Hold to repeat** on volume, channel and arrow keys; Enter sends text fields; mute button shows when muted; volume slider follows the TV.
- **Power** on an LG whose screen is off now turns the screen back on (it sent Wake-on-LAN, which did nothing).
- **Status** is only pushed to phones when it changed; opening the app triggers an immediate check; an open app reloads itself after a new version is deployed.
- **Docker**: health check used `/api/log`, which needs the login when a password is set, so the container showed unhealthy. Now `/healthz`. The server stops at once on redeploy (was waiting 10 s for a forced kill) and saves any pending setting first. `init: true` reaps finished ssh processes.
- **config.json** that cannot be read is copied to `config.json.broken-<time>` before defaults are used (it used to be overwritten, losing pairings).
- **Discovery**: Docker/VPN interfaces skipped by name; a device is only called an LG with some sign that it is one; searches never run twice at once; config only rewritten when something changed.
- **Wake-on-LAN** also goes to each LAN's own broadcast address.
- **CX Home restore** backs up the current tiles first.
- **Static files** use ETags (304 when unchanged). PNG app icons added; the icon's TV stand now renders.
- Removed the unused room-card home screen code and styles.
- **Message to every TV** went away with that screen; it is back under Other TVs, next to All off (2026-12-23). It says which TV showed it.

- **Reboot TV** (LG, Remote tab): `tvpower/power/reboot` over SSH, as Homebrew Channel does, then a plain `reboot` if the TV is still up 20 s later. Waits up to 30 s for Homebrew's startup flag to clear first, to avoid tripping Failsafe Mode. Falls back to telnet, since Failsafe Mode starts no SSH. Status shows "Rebooting…" until the TV has gone away and come back. Tested against simulated TVs only. Samsungs left out: no confirmed network reboot.

## Logos, shortcuts, sleep timer, light sync (2026-12-30, PR #8)
- **App logos** live in `public/brands.js` (ES5, shared with the TV home page). Order: brand logo, TV's own icon, simple glyph, letter. The power symbol is an SVG because many devices lack that character.
- **Shortcuts**: pinned apps sit at the top of the Remote tab, with a Light sync tile first once a Sync Box is paired.
- **Sleep timer** runs on the server and is saved as `room.sleepAt`, so updates do not lose it. More than 10 min overdue = dropped without touching the TV.
- **Hue Sync Box** (`server/huesync.js`): local HTTPS API. The box's certificate is remembered at pairing and checked before the token is sent. Auto start (off by default) acts only when the PlayStation or the TV's HDMI input comes on, and not after sync was turned off by hand.
- The box only sees its own HDMI inputs, so apps built into the LG cannot sync. A streaming stick in the box can.

## Ideas not done
- SSH connection reuse (ControlMaster) would make the SSH live preview faster; needs trying on the real LG first.
- Old `apps.js.before-dashboard-*` backups pile up on the TV; pruning would delete files, so left alone.

## First things to try on the real TVs
Hue Sync Box: Find from inside Docker, button pairing, and whether the PlayStation input reads "linked" on the days sync does not start (auto start relies on it). Tested only against a simulated box so far.
Live preview on the LG (and that it stops when the phone locks), holding volume +/−, Bedroom pairing/reconnect, Find TVs results.
