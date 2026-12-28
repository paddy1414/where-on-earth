# Where on Earth

A GeoGuessr-style game on real Google Street View. Solo or multiplayer rooms, a time limit with a speed bonus, and regions from worldwide down to a single country. A dependency-free Node.js server runs the rooms, keeps each round's answer secret until the reveal, and times and scores every guess.

## Run it anywhere

```bash
MAPS_KEY=AIza... npm start      # serves on port 7790
node server.js --port 8080      # or pick a port
npm test                        # end-to-end server tests
```

## Home Assistant add-on

This folder is a Home Assistant add-on. See DOCS.md for setup and the Maps key.

1. Copy this whole `where_on_earth` folder into the `addons` share of Home Assistant (Samba share or the SSH / File editor add-on), so it ends up at `/addons/where_on_earth/`.
2. **Settings → Add-ons → Add-on Store**, then **⋮ → Check for updates**. "Where on Earth" appears under **Local add-ons**.
3. Install it, set **maps_key** on the **Configuration** tab, start it, and press **Open web UI**.

## Files

```
server.js         web server + game rooms (HTTP actions, live updates over Server-Sent Events)
public/index.html the game page
public/places.json countries and ~30,000 towns used to pick Street View spots
config.yaml, build.yaml, Dockerfile   Home Assistant add-on packaging
test/             end-to-end tests (node --test)
```

Town data: GeoNames via the `cities.json` package (CC BY 4.0).
