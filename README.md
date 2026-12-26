<p align="center">
  <img src="docs/logo.svg" width="72" alt="" />
</p>

<h1 align="center">Briefkarte</h1>

<p align="center">A small, playful tracker for the letters you send to and get from friends, drawn on a hand-sketched map.</p>

## Features

- **Map of every letter.** Routes are coral with a dashed line while a letter is in transit, and mint once it has arrived.
- **DHL tracking.** Reads the distribution centres from DHL's tracking data and shows them as stops on the route.
- **Friends view.** Lists everyone you've written to or heard from, with their addresses and letter history.
- **Filters.** Search, status, direction, friend and date range filter the list and the map together.
- **Hand-drawn map.** Vector tiles rendered with wobbly lines, no API key needed.

## Quick start

Requires Node.js 20+. There are no npm dependencies.

```sh
npm start      # http://localhost:3000 (set PORT to change)
npm run dev    # restart on file changes
npm test       # run the tests
```

Data is stored in `data/letters.json`, and geocoding results are cached in `data/geocache.json`. Set `DATA_DIR` to store them somewhere else.

## Deploy

The GitHub workflow publishes an image to `ghcr.io/<owner>/brief-karte` on every push. The app listens on port 80 inside the container and keeps its data in `/app/data`.

```yaml
services:
  briefkarte:
    image: ghcr.io/<owner>/brief-karte:latest   # or `build: .` to build from this repo
    restart: unless-stopped
    ports:
      - "8080:80"
    volumes:
      - ./data:/app/data
```

Run `docker compose up -d`, then open http://localhost:8080.

## How it works

| Path | What it does |
| --- | --- |
| `server.js` | Plain `node:http` server: a small JSON API under `/api/` that also serves `public/`. |
| `lib/dhl.js` | Fetches DHL tracking status and parses distribution centres out of the `sendungsverlauf` status text. |
| `lib/geocode.js` | Geocodes places with OpenStreetMap Nominatim, at most one request per second, and caches every result. |
| `public/map/` | The map renderer: `mvt.js` decodes [OpenFreeMap](https://openfreemap.org) vector tiles and `sketch.js` draws them. Leaflet handles panning, zooming and pins. |

Tracking is only checked when you ask for it, so DHL is never polled in the background. A letter is marked as arrived when DHL reports it delivered, and you can always change the status yourself.
