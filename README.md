# TV Dashboard

One app to control and customize every TV in the house, from your phone.

| Room | TV | How it's controlled | What you get |
| --- | --- | --- | --- |
| **Living Room** | LG OLED65CXPUA (webOS 5, rooted) | LG network API + root SSH | Remote, volume slider, apps, inputs, keyboard, on-screen messages, **live preview**, screen off/on, **reboot**, **CX Home tile editor** |
| **Bedroom** | Samsung QN65Q60TAF (2020, Tizen 5.5) | Samsung network API (one-time "Allow") | Remote, apps, inputs, keyboard, now playing, open URLs, Game Night, **TV Home launcher app** |
| **Spare Room** | Samsung UN55JU6500 (2015, Tizen 2.3) | Encrypted remote (one-time PIN) | Remote keys, volume, inputs, power off (no root: firmware 1580) |

The app opens straight on the Living Room remote, with power, HDMI 1 and volume right under the live preview. The other TVs sit in a strip at the bottom, next to **Find TVs**, **Message** (shown on every TV that can: LG only, Samsung has no on-screen messages) and **All off**. Hold the volume, channel or arrow keys to repeat them, like on a real remote. At the top of the Remote tab, **shortcuts** open your pinned (★) apps in one tap, and every TV has a **sleep timer** (30, 60 or 90 minutes; the LG warns you a minute before). When a new version is deployed, an open app reloads itself the next time it is idle.

Limits set by the TVs themselves: Samsung doesn't allow screen capture over the network, so live preview is LG-only. On every TV, copy-protected video (Netflix, Disney+) shows black in captures. The Samsung Home button can't be taken over without root.

---

## 1. Run it on the Ubuntu server (Portainer)

The image is built by GitHub and published at `ghcr.io/drnoisewater/tv-dashboard`, so the server only pulls it.

**One-time setup in Portainer**
1. On the server: `sudo mkdir -p /opt/tv-dashboard/data` (pairing tokens and settings live here and survive every update).
2. Portainer → **Stacks → Add stack** → name `tv-dashboard` → **Repository**:
   - Repository URL: `https://github.com/DrNoisewater/tv-dashboard`
   - Reference: `refs/heads/main`
   - Compose path: `docker-compose.yml`
   - Turn on **GitOps updates** → Mechanism **Polling** → Fetch interval `5m`, and turn on **Re-pull image**.
   - Optional environment variables: `DASHBOARD_PASSWORD` (login for the phone UI), `DATA_PATH` (if your data folder isn't `/opt/tv-dashboard/data`, e.g. `/home/you/tv-dashboard/data`).
3. **Deploy the stack.**

Open **http://192.168.1.241:8890** on your phone and use *Add to Home Screen* to get a full-screen app. It also works over Tailscale. The version shows at the bottom of ⚙︎ Settings.

The stack uses `network_mode: host` because finding TVs (SSDP) and Wake-on-LAN don't work from a bridged container.

### How releases and updates work
- Every merge to `main` runs the tests, then the **Release** workflow picks the next version (patch by default; put `[minor]` or `[major]` in the merge commit message for bigger bumps), publishes the image, creates a GitHub release, and commits the new image tag into `docker-compose.yml`.
- Portainer sees that commit within its polling interval, pulls the new image and redeploys. Nothing to do on the server.
- **Update right now:** Stacks → tv-dashboard → **Pull and redeploy**.
- **Roll back:** revert the release commit on GitHub (Portainer redeploys the older tag), or detach the stack from git and set `image:` to any older tag from the repo's *Packages* page.
- Without Portainer: `docker compose pull && docker compose up -d` in a checkout of this repo.

### Give it the LG root key (Living Room)
CX Home editing, Reboot and the SSH preview fallback use root SSH on the TV:

```sh
sudo mkdir -p /opt/tv-dashboard/data/ssh
sudo cp ~/.ssh/<your LG key> /opt/tv-dashboard/data/ssh/id_ed25519
sudo chmod 600 /opt/tv-dashboard/data/ssh/id_ed25519
```
If you use a password instead (Homebrew Channel SSH), enter it under Living Room → Settings → SSH.

## 2. First-time pairing (once per TV)

| TV | Steps |
| --- | --- |
| Living Room | Settings tab → **Pair now** → accept the prompt on the TV. |
| Bedroom | Turn the TV on → Settings tab → **Pair now** → choose **Allow** on the TV. |
| Spare Room | Settings tab → **1. Show PIN on TV** → type the PIN → **2. Submit PIN**. |

Tokens are saved in `config.json` in the data folder and are never sent to the browser.

**IP addresses.** The Samsungs are on Wi-Fi without static IPs, so the dashboard finds them by model number and updates their IPs when DHCP changes them. Use **Find TVs** to search now. A DHCP reservation on the R7000 for each TV is still the most reliable option.

**Reboot (Living Room).** Remote tab → *Screen and power* → **Reboot TV**. It uses the root SSH key set up in section 1; in Homebrew Channel's Failsafe Mode, where SSH is off, it uses Homebrew's emergency telnet shell instead.

**Power on.** MAC addresses fill in automatically. Wake-on-LAN also needs a setting on each TV:
- LG: General → Devices → TV Management → **Turn on via Wi-Fi** (or "Mobile TV On").
- Q60T: General → Network → Expert Settings → **Power On with Mobile**.
- JU6500: 2015 Samsungs on Wi-Fi often ignore Wake-on-LAN. Power-off works; power-on may need the IR remote or HDMI-CEC.

## Hue Sync Box

If a Philips Hue HDMI Sync Box feeds the Living Room TV, the app can turn light sync on and off (one tap at the top of the Remote tab; the rest is in the **Lights** drop-down), pick Video, Game or Music, set brightness and strength, and switch inputs.

1. Living Room → Remote tab → **Set up Hue Sync Box** at the bottom (or ⚙︎ Settings).
2. Tap **Find**, or type the box's address.
3. Tap **Pair**, hold the button on the front of the box until its light turns green, then let go.

Turn on **Start light sync by itself** if it sometimes does not start with the PlayStation. It only acts when the PlayStation (or the TV's HDMI input) comes on, so turning sync off by hand is respected. The box's key is kept on the server and never sent to the phone.

## 3. Game Night

Settings (⚙︎) → enter the Game Night web address (your Portainer stack's URL).
- **Living Room** launches the installed `com.gamenight.tv` app.
- **Bedroom** opens the address in the Samsung browser. If you sideload a Game Night `.wgt` later, enter its Tizen app ID to launch it directly.

## 4. Customizing

### Living Room: CX Home editor
Living Room → **Customize** shows the tiles in CX Home's installed `apps.js` on the TV. From there you can:
- **Add a tile** for any installed app. This copies the app's own icon, so it is the easy way to finish the Game Night tile.
- **Rename** or **remove** tiles, or **restore** any backup.
- Edit **apps.js directly** in the advanced editor. It is checked before saving.

Every save, and every restore, first writes `apps.js.before-dashboard-<time>` on the TV. The tile order you arranged on the TV lives inside CX Home and is not touched; new tiles appear last. Tap **Reopen CX Home on TV** to see the changes.

From the earlier handoff: if the Game Night tile already exists, it appears in this list. If it doesn't, **Add an installed app → Game Night** adds it.

### Bedroom: your own home screen
1. Pin apps with ★ in the Apps tab and order them in Customize. They also become the quick buttons on the room card.
2. Build the launcher on any machine with Python 3:
   ```sh
   cd tv-launcher-samsung && ./build.sh http://192.168.1.241:8890 bedroom
   ```
3. On the TV: Apps → press **1 2 3 4 5** → Developer mode **On** → Host PC IP = your Windows PC → restart the TV.
4. On Windows, install `TVHome-bedroom.wgt` with **TizenBrew Device Manager**, or with Tizen Studio, which signs it with your Samsung certificate. TizenTube, Jellyfin and Moonlight can be installed the same way.
5. On the TV, move **TV Home** to the front of the app row.

The launcher's tiles come from the dashboard, so pins and order you change on your phone show up on the TV without reinstalling. You can also open `http://192.168.1.241:8890/tv/bedroom` in any TV browser.

### Spare Room: root status
Firmware is **1580**, and SamyGO's public J-series root only works up to **1480**. Their downgrade method also needs root first, so there is no public root path for this TV right now. Keep automatic updates **off** in case a newer exploit appears. Until then, the dashboard's remote (keys, volume, inputs, power off) is the way to control it.

## 5. Files
```
server/            Node 22, no npm dependencies
  drivers/lg.js             LG SSAP + SSH capture
  drivers/samsung.js        Samsung 2016+ websocket/REST
  drivers/samsung-legacy.js 2015 encrypted remote (via helper/samsung_legacy.py)
  cxhome.js                 CX Home editor over SSH
  huesync.js                Hue HDMI Sync Box
  discovery.js              SSDP + subnet sweep, model → room matching
public/            phone UI (index.html/app.js) and on-TV home page (tv.html)
tv-launcher-samsung/  Tizen launcher source + build.sh
test/              mock LG + Samsung TVs; `npm test` exercises the whole API
data/              created at runtime (on the server: /opt/tv-dashboard/data): config.json, ssh/ (keep private)
.github/workflows/ CI on pull requests; Release on every merge to main
```

Tested here against simulated TVs, not your real ones. Things to watch on the first real run: the LG pairing prompt, the Q60T "Allow" prompt, and the JU6500 PIN pairing, which relies on the `samsungtvws` library installed in the image. Logs: ⚙︎ → Activity, or `docker logs tv-dashboard`.
