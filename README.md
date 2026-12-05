# EVA01 Loader

Sito per `eva01loader.fabrizio-benatti.it`:

- **pagina utente** (`/`): procedura guidata che installa un preset sulla SD della spada in
  modalità USB e, se scelto, il firmware sul disco FIRMWARE;
- **admin** (`/admin/`): crea e versiona i preset, gestisce la libreria firmware.

Funziona solo con **Chrome o Edge su computer** (File System Access API).

## Struttura

```
wrangler.jsonc      configurazione del Worker (assets + R2)
src/worker.js       API (/api/...) e accesso admin
public/             file statici serviti così come sono
  index.html        pagina utente          js/client.js
  admin/index.html  admin                  js/admin.js
  js/lib/           codice condiviso: model (componenti, unione config), zip, fsx (dischi),
                    esp (controllo firmware), api, dev (modalità sviluppo)
  spike/            pagina di prova della fase 0 (diagnostica della modalità USB)
```

### Come sono salvati i dati (R2)

| Chiave | Contenuto |
|---|---|
| `blobs/<sha256>` | contenuto di un file; file uguali esistono una volta sola |
| `presets/<id>/<n>.json` | manifest della versione n (non si modifica mai) |
| `index.json` | preset, versioni, versione pubblicata, libreria firmware |

Un preset è un elenco di file `{ path, size, sha256 }`. Il componente (sounds, html, config,
calib, altri file) si ricava dal percorso: stessa regola in `public/js/lib/model.js` e
`src/worker.js`. Alcuni file non entrano mai in un preset e non vengono mai toccati sulla SD:
`config.txt.bak`, `error_log.txt`, `System Volume Information/`, ecc.

Sulla SD la pagina utente scrive `eva01_preset.json` con l'impronta di ogni file installato:
così le volte successive scrive solo i file cambiati e un'installazione interrotta riprende.

## Prova in locale (senza Node)

Con il server statico che ha come radice `html/eva01loader/` (voce `eva01loader` di
`.claude/launch.json`, porta 8795):

```
python -m http.server 8795 --directory html/eva01loader
```

- admin: <http://localhost:8795/public/admin/?dev=1>
- utente: <http://localhost:8795/public/?dev=1>

Con `?dev=1` la pagina carica il vero `src/worker.js` nel browser con un R2 finto in IndexedDB,
e i dischi della spada sono cartelle finte in OPFS (pulsante "Ricrea dischi finti").
Senza `?dev=1` le pagine parlano con `/api/` del server: in locale serve `npx wrangler dev`.

## Pubblicazione su Cloudflare

Serve Node.js (per `npx wrangler`), oppure il collegamento Git dal pannello Cloudflare.

1. Crea il bucket R2: `npx wrangler r2 bucket create eva01loader`
2. Proteggi l'admin con **Cloudflare Access** (Zero Trust → Access → Applications →
   Self-hosted): dominio `eva01loader.fabrizio-benatti.it`, percorsi `admin` e `api/admin`,
   regola "Allow" con la tua email.
   Copia il **tag AUD** dell'applicazione e il dominio del team (`<team>.cloudflareaccess.com`)
   in `ACCESS_AUD` e `ACCESS_TEAM_DOMAIN` di `wrangler.jsonc`.
3. Facoltativo, accesso con token (utile per script o se Access non c'è):
   `npx wrangler secret put ADMIN_TOKEN`. La pagina admin chiede il token se Access non
   lascia passare.
4. Pubblica dalla cartella `html/eva01loader`: `npx wrangler deploy`.
   Il dominio personalizzato è in `routes`; la zona `fabrizio-benatti.it` deve essere
   sullo stesso account Cloudflare.

### Pubblicazione automatica da GitHub

Il codice sta su <https://github.com/biccius/eva01loader>. Con **Workers Builds** ogni push su
`main` viene pubblicato da Cloudflare:

1. Pannello Cloudflare → R2 → crea il bucket `eva01loader` (una volta sola).
2. Workers & Pages → Create → **Import a repository** → GitHub → `biccius/eva01loader`.
   Nome del progetto `eva01loader` (deve coincidere con `name` in `wrangler.jsonc`),
   comando di build vuoto, comando di deploy `npx wrangler deploy`, cartella radice `/`.
3. Il dominio `eva01loader.fabrizio-benatti.it` viene creato dal deploy (`routes`).
4. `ADMIN_TOKEN` va in Settings → Variables and Secrets come **Secret**: i segreti restano tra
   un deploy e l'altro. Le variabili normali invece le comanda `wrangler.jsonc`: i valori di
   `ACCESS_AUD` e `ACCESS_TEAM_DOMAIN` vanno scritti lì e committati (non sono segreti).

Senza `ACCESS_*` e senza `ADMIN_TOKEN` l'admin risponde sempre 401: le API pubbliche
(elenco preset, manifest, download) funzionano comunque.

## Limiti noti

- Un singolo file del preset può pesare al massimo 95 MB (limite delle richieste dei Worker).
- Zip importati ed esportati senza ZIP64: massimo 4 GB e 65 534 file.
- La scrittura sulla SD via USB MSC dipende dal firmware: fino alla 1.0.8 `usbmscsdmmc.cpp`
  scriveva un settore alla volta (0,23 MB/s misurati); dalla build successiva scrive 8 settori
  per volta. La pagina misura la velocità reale e la usa per le stime successive.
- Entrando in modalità USB la spada scrive `eva01_info.json` sulla SD
  (`fw_version`, `fw_build`, `fw_hash`, `device_id`). Con firmware più vecchi la pagina non sa
  che versione c'è. `fw_hash` è lo SHA-256 dell'ELF che sta nei byte 0xB0–0xCF del `.bin`:
  l'admin lo estrae al caricamento del firmware e il client lo usa per dire "già installato".
