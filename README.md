# Briefkarte

- a personal letter tracking application
- focus on the map view showing all the letters
- a letter can be added with:
  - letter name
  - short description
  - recipient name (sometimes me, for sent mail the other person)
  - recipient address
  - sender country and city
  - date sent
  - DHL tracking number
- keeps track of what letters were sent and received to & from which of my friends
- contacts view with all the friends I sent letters to and received letters from
  - shows the different addresses and list times I sent letters to them

- shows the letters in transit. Uses the web API (https://www.dhl.de/int-verfolgen/data/search?piececode=A4010001CD008C1EC4F8&noRedirect=true&language=de)
  - usually letters pass two stops before reaching the recipient.
    - this information and the centers must be parsed from the `sendungsverlauf` `status` text
  - letters in transit are shown on the map with a different color than letters that have been received
    - the distance still to travel is shown as a dashed line

- focus on simplicity and ease of use, with a clean and intuitive interface
- style should be whimsy and playful

## Running it

Requires Node.js 20+ and has no npm dependencies.

```sh
npm start          # http://localhost:3000  (PORT=8080 npm start to change)
npm run dev        # restart on file changes
npm test           # DHL parser tests
```

Letters are stored in `data/letters.json`, and geocoding results are cached in `data/geocache.json`. Set `DATA_DIR` to store them somewhere else.

### How it works

- `server.js` is a plain `node:http` server with a small JSON API (`/api/letters`, `/api/letters/:id`, `/api/letters/:id/refresh`, `/api/refresh`) that also serves `public/`.
- `lib/dhl.js` asks the DHL tracking endpoint for status. It reads the distribution centres out of each `sendungsverlauf` event's `status` text (e.g. "…in unserem Logistikzentrum Braunschweig bearbeitet…") and turns them into stops on the route.
- `lib/geocode.js` finds places with OpenStreetMap Nominatim. It sends at most one request per second and caches every result.
- Tracking is only checked when you ask, so the DHL API isn't polled in the background. "Refresh tracking" in the sidebar checks every letter that is still on its way and has a tracking number, waiting a second between requests. Each letter's popup also has its own Refresh button. When DHL reports a letter delivered, it is marked as arrived. You can always toggle the status yourself.
- The map is drawn by our own hand-drawn renderer (`public/map/`):
  - `mvt.js` decodes vector tiles (OpenStreetMap data in the OpenMapTiles schema, from [OpenFreeMap](https://openfreemap.org), no API key needed).
  - `sketch.js` draws water, coastlines, rivers, borders and the built-up areas of towns (in clay, with small gaps between blocks closed so cities read as one shape) onto canvas tiles with wobbly, double-stroked lines. Place names go on a separate overlay so they never get cut off at tile edges. Streets are left out on purpose: zoom stops at region level.
  - Leaflet still handles panning, zooming, routes, pins and popups. If OpenFreeMap can't be reached, the map falls back to plain OSM raster tiles.
- Letters in transit are coral with a dashed line for the distance still to go, and letters that have arrived are mint.
- On the client, your own name, city and address are kept in localStorage, so the form fills in your side of each letter for you.
- Click a letter in the list or a route on the map to focus it. The other routes fade out until you click "Show all", press Esc or click an empty spot on the map.
- Search, the status, direction and friend filters, the date-range slider, and the "Show on map" button on a friend's card all filter the list and the map together.
- In the form, names, cities and addresses autocomplete from earlier letters. Picking a known friend fills in their most recent address, and their other known addresses appear as one-click suggestions.

## Deploying (Docker Compose + Traefik + login)

The login is server-wide: [Authelia](https://www.authelia.com) runs in the same Compose stack as Traefik and protects any app on your domain. Briefkarte knows nothing about it: Traefik asks Authelia before passing on each request.

```
browser → Traefik → (not signed in?) → auth.<DOMAIN> login page
                  → (signed in)      → app, with Remote-User / Remote-Email / Remote-Name / Remote-Groups headers
```

One login covers every app on `*.<DOMAIN>`, because the session cookie is set on the parent domain.

### 1. Traefik stack: add Authelia

`deploy/traefik_example.yaml` is the Traefik + CrowdSec stack with Authelia added. In that stack's folder on the server:

```sh
mkdir -p data/authelia data/secrets
cp <briefkarte>/deploy/authelia/configuration.yml data/authelia/
cp <briefkarte>/deploy/authelia/users.yml.example data/authelia/users.yml
```

Replace `example.com` with your domain in the stack's `docker-compose.yml` (the `auth.` router rule) and in `data/authelia/configuration.yml`.

**Secrets.** Authelia needs three random secrets, each in its own file. Compose mounts them read-only at `/secrets`, and the `AUTHELIA_*_FILE` variables point Authelia to them:

```sh
for s in session_secret storage_encryption_key jwt_secret; do
  openssl rand -hex 64 > data/secrets/$s
done
chmod 600 data/secrets/*
```

- `session_secret` signs the login cookies. Changing it signs everyone out.
- `storage_encryption_key` encrypts Authelia's database (e.g. 2FA secrets). **Don't change or lose it** once Authelia has started, or that data becomes unreadable.
- `jwt_secret` signs password-reset links.

**Users.** Create a password hash, then put it into `data/authelia/users.yml`:

```sh
docker run --rm -it authelia/authelia:4.39 authelia crypto hash generate argon2
```

Then run `docker compose up -d` in the Traefik stack. `docker compose logs authelia` shows any config errors.

### 2. Briefkarte

```sh
cd deploy
cp .env.example .env                       # set DOMAIN
docker compose up -d --build
```

Then open `https://briefkarte.<DOMAIN>`. You'll be sent to `https://auth.<DOMAIN>` to sign in, then back.

### Protecting other apps

Give any other container these labels. It needs to be on the `web` network, with no published `ports:`:

```yaml
labels:
  traefik.enable: "true"
  traefik.docker.network: web
  traefik.http.routers.myapp.rule: Host(`myapp.example.com`)
  traefik.http.routers.myapp.entrypoints: websecure
  traefik.http.routers.myapp.tls.certresolver: le
  traefik.http.routers.myapp.middlewares: login@docker
```

Apps that want to know who is signed in read the request headers `Remote-User` (username), `Remote-Name`, `Remote-Email` and `Remote-Groups` (comma-separated). The `login` middleware first strips these headers from incoming requests, so a client can't forge them. They can only be trusted because the app can only be reached through Traefik, so never publish such an app's port directly. To see the headers, try `traefik/whoami` as a test app with the labels above.

Per-app rules (e.g. two-factor or group-only access) go in `access_control` in `data/authelia/configuration.yml`.
