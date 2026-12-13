# noodlr-host

Keeps a [noodlr](https://github.com/gobsmacked1/noodlr) GM client connected to your Foundry VTT
world, on the same Linux machine as Foundry, so the table keeps working while no human GM is online.
Much of Foundry and its modules needs *some* GM client connected: players' questions to noodlr,
socketlib's run-as-GM calls (Midi QoL, Item Piles, Lock & Key), teleporting between scenes, creating
combats. This service is that client. It does nothing in the game by itself; what the bot does once
connected is up to noodlr.

It runs headless Chromium on the GPU, logs in as a dedicated bot user, checks every 30 seconds that it
is still connected, and reconnects after a world restart, a Foundry restart or a reboot. Since nobody
watches its screen, it draws the canvas at 1 frame a second (`RENDER_MAX_FPS`), in Foundry's Low
performance mode, with every CSS animation off: about a fifth of one CPU core on an Intel Arc mini PC,
against more than half a core with bursts above two cores at Foundry's default 60 fps.

## What the bot does in the game

The service marks its browser as the hosted bot. noodlr (0.10.0 or later) then treats that client as
the bot, which is **in charge only while no other Gamemaster or Assistant is online**. In charge, it
unpauses the world while a player is connected, pauses it again when the last player leaves, and
says so in chat when it takes over and when a Gamemaster returns. Each of those is a toggle in
noodlr's Text Generation settings, under "When no Gamemaster is online". The same user logged in
from an ordinary browser is just an Assistant GM.

Each session starts with a fresh browser, so the service also hands noodlr the settings a GM
normally enters in their own browser: `NOODLR_MEMORY_SECRET` (so the bot answers players with
campaign memory when it is the primary GM) and `NOODLR_TTS_AUTOREAD`.

## Requirements

- Linux with systemd, Node 22 or newer, and a GPU the service user can render on (group `render`).
  Without a usable GPU, Chromium falls back to software rendering at eight to nine cores.
- Foundry VTT 14 with noodlr installed.
- A Foundry user for the bot with the **Assistant GM** role. A human Gamemaster outranks it, so you
  are the primary GM whenever you are online and the bot is primary only when no Gamemaster is.

## Install

As the account that runs Foundry (here `superuser`), beside `/opt/noodlr-memory`:

```bash
sudo mkdir -p /opt/noodlr-host && sudo chown superuser:superuser /opt/noodlr-host
git clone https://github.com/gobsmacked1/noodlr-host.git /opt/noodlr-host
cd /opt/noodlr-host
npm ci
npm run setup                          # Chromium only, into ./browsers
cp .env.example .env && chmod 600 .env # then fill it in
sudo usermod -aG render superuser      # once, if not already a member
```

Check it before installing the service (read-only; logs in, reports, closes):

```bash
PLAYWRIGHT_BROWSERS_PATH=./browsers node measure.mjs
```

Then the service and the maintenance switch:

```bash
sudo cp systemd/noodlr-gm.service /etc/systemd/system/   # edit User/Group first if needed
sudo ln -sf /opt/noodlr-host/bin/noodlr-maint /usr/local/bin/noodlr-maint
sudo systemctl daemon-reload
sudo systemctl enable --now noodlr-gm
journalctl -u noodlr-gm -f
```

For the world to come back by itself after a reboot, Foundry has to launch it: set `"world"` in
Foundry's `options.json` (Foundry only auto-launches a world already opened on its current version,
so after a Foundry update, launch it once by hand).

## Maintenance

Before updating Foundry, the game system or modules:

```bash
sudo noodlr-maint on      # stops the bot, keeps it stopped, Foundry boots to setup
# ... return to setup in Foundry, update, test ...
sudo noodlr-maint off     # restores auto-launch, starts the bot, brings the world back
noodlr-maint status
```

The switch is a file named `MAINTENANCE` in this folder; the service will not run while it exists.

Foundry auto-launches its world only when the Foundry server starts. With `FOUNDRY_SERVICE` set in
`.env`, `noodlr-maint off` restarts Foundry so the world comes back, but only if no world is
running. Without it, launch the world from Foundry's setup screen after maintenance.

What to read when something does not come back:

```bash
noodlr-maint status                          # switch, service, auto-launch, world
journalctl -u noodlr-gm -n 50                # the bot: waiting / connected / why a session ended
journalctl -u foundryvtt -n 50               # Foundry: world launch, shutdown requests, updates
```

## Updating

```bash
cd /opt/noodlr-host && git pull && npm ci && npm run setup
sudo systemctl restart noodlr-gm
```
