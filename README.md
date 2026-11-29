<p align="center">

# 🐟 Cat Fish 3D

**A beautiful 3D pond tapping game for your cat!**

Turn any tablet into a koi pond. Fish swim, drift and dart through sun-dappled
water while your cat paws at them — every tap makes ripples, every catch pops
with points, combos and sounds.

</p>

<p align="center">
  <img src="screenshot.png" alt="Cat Fish 3D gameplay — fish swimming in a 3D pond with lily pads" width="800">
</p>

<p align="center">

### 🎮 [PLAY NOW](https://r3naldocreates.github.io/CatFish/) — no install, runs right in the browser

</p>

---

## How to play

| | |
|---|---|
| 🐟 | Tap a fish = **+1 point** |
| 💥 | Tap it twice within 2s = it pops = **+3 points** |
| 🔗 | Chain pops within 4s = **combo bonus** up to +4 |
| ⭐ | Boss fish — big and translucent, 4 taps in 5s = **+10** |
| ✦ | Golden fish — glowing, 3 taps in 3s = **+15** |
| 🪷 | Fish hiding under lily pads can't be tapped |
| 🪰 | A fly buzzes past every now and then (pure decoration) |

## Features

- **True 3D pond** rendered with three.js — top-down camera, caustic light
  patterns, rising bubbles, light streaks and soft shadows under every fish
- **Spine-rigged fish** — bodies bend in a traveling wave just like real
  swimming, with a faster tail beat when they dart away from a paw
- **Cat-first controls** — multi-touch so every paw lands independently, big
  forgiving hit boxes, vibration on catches, and a screen wake lock so the
  tablet never dims mid-play
- **Choose your pond floor** — Sand, Sand & Stones, or Rock Pools
- **Tuned quality levels** from Low to Ultra for any device
- Forever Mode for endless play, or 30s–5min rounds with high scores
- Purrfect for humans too — try catching the golden fish yourself

## Running locally

No build step — it's plain static files:

```bash
python -m http.server 8738
# then open http://localhost:8738
```

(or just open `index.html` directly in a browser)

## Tech & assets

- [three.js](https://threejs.org) (vendored in `lib/`) — MIT license
- Procedurally generated fish — no model files, all geometry and animation in code
- Pond floor textures and lily pad artwork by [@R3naldoCreates](https://github.com/R3naldoCreates)

---

<p align="center">
Made with 🧶 for cats everywhere · <a href="https://r3naldocreates.github.io/CatFish/">r3naldocreates.github.io/CatFish</a>
</p>
