# EVA01 Loader

A website that updates an EVA01 lightsaber from the browser: sounds, web pages,
configuration and, optionally, firmware.

Live at **https://eva01loader.fabrizio-benatti.it**

> Works only in **Chrome or Edge on a computer**. It needs the File System Access API,
> which other browsers and phones do not have.

## What it does

There are two pages.

**User page (`/`)** — a step-by-step guide:

1. Choose what to install from two tables: presets (a set of files for the SD card) with the
   history of every published version, and firmware versions. Any row can also be downloaded:
   a preset version as a `.zip` with the SD card layout, a firmware as a `.bin`. Versions saved
   after the published one are drafts and stay hidden. In a browser that cannot write to drives
   (Firefox, Safari) the page shows the tables for download only.
2. Put the saber in USB mode and plug it in. It shows up as two drives.
3. Pick the big drive (the SD card).
4. Choose what to update. Each part is optional:
   - `sounds/` and `html/`: skip, update, or replace everything
   - `config.txt`: skip, merge (keeps this saber's own settings such as BLE name and WiFi),
     or replace
   - `calib.txt`: skip or replace (always written as `calib.txt`; a saber with firmware
     1.0.11 or older still has `calib.cfg`, which the page reads and backs up)
   - firmware: on or off
5. The page writes the files. Only changed files are written, and an interrupted install
   continues where it stopped.
6. If chosen, the firmware is written last, to the small FIRMWARE drive. The saber then
   restarts by itself.

**Admin page (`/admin/`)** — for the owner:

- **Presets**: create a preset by importing files from a saber, a folder or a zip.
  Each save makes a new version. Publish the version users should see.
- **Firmware**: upload `.bin` files. A preset can use a specific version or "always the latest".
- **Maintenance**: remove files no preset uses any more.

## How it is built

| Part | What |
|---|---|
| `public/` | the two pages (plain HTML + JavaScript, no build step) |
| `src/worker.js` | Cloudflare Worker: serves the pages and the `/api/` endpoints |
| R2 bucket `eva01loader` | stores files, preset versions and firmware |
| `wrangler.jsonc` | Cloudflare settings |

Files are stored once, by their SHA-256 hash, even if many presets use them.

Two small files live on the saber's SD card:

- `eva01_preset.json`: written by the loader. It lists the installed files so the next
  install only writes what changed.
- `eva01_info.json`: written by the saber when it enters USB mode (firmware 1.0.8 and later).
  It tells the loader which firmware is installed.

## Deploy

Cloudflare deploys automatically on every push to `main`
(GitHub: https://github.com/biccius/eva01loader).

One-time setup in the Cloudflare dashboard:

1. **R2** → create a bucket named `eva01loader`.
2. **Workers & Pages** → Create → Import a repository → `biccius/eva01loader`.
   - Project name: `eva01loader`
   - Build command: *(empty)*
   - Deploy command: `npx wrangler deploy`
3. In the Worker: **Settings → Variables and Secrets** → add a **Secret** named
   `ADMIN_TOKEN`. This is the password for the admin page.

The custom domain is created by the deploy itself (see `routes` in `wrangler.jsonc`).

Optional: protect the admin with **Cloudflare Access** instead of (or as well as) the token.
Put the Access values in `ACCESS_AUD` and `ACCESS_TEAM_DOMAIN` in `wrangler.jsonc` and push.
Do not set them in the dashboard: each deploy overwrites dashboard variables (secrets are kept).

## Run locally

No Node.js needed. Start a static server from this folder:

```
python -m http.server 8795
```

Then open:

- user page: http://localhost:8795/public/?dev=1
- admin: http://localhost:8795/public/admin/?dev=1 (token: `dev`)

With `?dev=1` everything runs in the browser: a fake R2 in IndexedDB and fake saber drives
in browser storage (button "Ricrea dischi finti").

`public/spike/` is a diagnostic page used to test USB mode and measure write speed.

## Limits

- Max 95 MB per file in a preset.
- Imported and exported zips: max 4 GB and 65,534 files (no ZIP64).
- Writing to the SD over USB is slow: about 0.23 MB/s with firmware up to 1.0.7.
  Firmware 1.0.8 writes several sectors at once and should be faster.
- Free Cloudflare plan: 10 GB of R2 storage, 100,000 Worker requests per day.
