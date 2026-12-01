# 盐线：猎杀协议 — Saltline: Hunting Protocol

English | [简体中文](README.zh-CN.md)

*Saltline: Hunting Protocol* is a small browser first-person shooter: one level in a rainy container port. Cut three uplink relays while drones ("Gulls") and robot dogs ("Hounds") hunt you.
<img width="1685" height="906" alt="image" src="https://github.com/user-attachments/assets/8dd32149-90f4-4d69-a573-4411a49a9ba9" />

## Demo
https://king001gg.github.io/saltline-hunting-protocol/

## Where it comes from

- Built by **Claude Fable 5.2**. The run was set up by Felix Rieseberg (Anthropic) and shared on X on 2026-11-09:
  https://x.com/felixrieseberg/status/2119925633564463609
- Original playable artifact: https://claude.ai/artifact/BGY1SztrAYcJQHSsnHHGmp
- Per his post: one prompt, no human feedback, about 8 hours, about 2.7M output and 445M input tokens (heavily cached), about $550 at API pricing. Models, sounds and textures are all made in code. These numbers are his own and not checked here.

All credit for the game goes to its original author. This repo is a mirror plus a systemic gameplay layer. If you are the author and want it taken down, open an issue.

## What changed from the artifact

- The player-facing UI (HUD, menus, settings, boot/status messages, radio lines and objective text) was translated into Simplified Chinese; in-world signage and weapon markings are left as original art.
- A new **systemic gameplay layer** (`src/systems.js`) adds region power breakers, maintenance terminals, a drainage sluice, a crane-suspended container, noise decoys, silent takedowns and a Harbormaster alert director. It hooks into the existing game through `window.__G` plus a few small hooks in `src/game.js` (enemy perception, relay cutting, cut prompt, wave suppression).
- The claude.ai frame-runtime scripts were removed from `<head>`, and a doctype, charset and viewport tag were added so the page runs as a plain web page.

The original level, renderer, player, weapon and enemy models are preserved.

## Systemic controls

- **E** — interact / cut a relay (hold 2.4 seconds)
- **Q** — start a 2.2-second overload sequence; fast, but very loud. Leaving the relay cancels it.
- **G** — throw a noise decoy
- **F** — silent takedown when behind a Hound
- **Breaker panels** — cut a region's power; darkness reduces Gull vision, but Hounds switch to hearing
- **Maintenance terminals** — start a 3.4-second hack; stay at the terminal. Requires regional power and is silent.
- **Drainage sluice (Yard)** — flood the yard: slows you, amplifies footsteps, shorts the power
- **Crane panel (Shed)** — after the logistics relay is cut, drop a container for cover or a route
- **Network resync** — after each relay cut, the other relays lock for 15 seconds; E, Q and terminal hacks are all blocked until the network resyncs.

## Failure and difficulty

- **Death** — health reaches zero and the original "Signal lost" screen appears; retry restores the player.
- **Evacuation window** — after the last relay is cut, the boat waits 90 seconds in lockdown (120 seconds otherwise). If the window closes, the mission fails with "Evacuation window closed".
- **Capture** — if a Hound downs you at close range while the port is in lockdown, the run ends as a capture rather than a normal death.
- **Hardcore retry** — retrying a death preserves the alert level, regional power and flood state; the director sends the same pressure back. A fresh deploy, restart or redeploy is still a clean run.

See [`docs/design/systemic-v1.md`](docs/design/systemic-v1.md) for the design and current implementation status.

## Run it

```sh
python3 -m http.server 8731
```

Then open http://localhost:8731 and click the page to capture the mouse and start the sound.

The game is split into a small shell (`index.html`), `src/styles.css`, `src/game.js` (the original bundled game and three.js) and `src/systems.js` (the systemic layer). It loads fonts from Google Fonts; there are no other outside assets.
