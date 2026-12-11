# CLAUDE.md — Website Screenshot Monitor

## Project Overview

Automated website screenshot monitoring system that captures full-page desktop screenshots of Belgian/Dutch news and media websites, uploads them to Cloudflare R2, and serves them via a Cloudflare Worker with optional Google login restricted to the persgroep.net domain. Triggered hourly via cron-job.org (external) or GitHub Actions workflow dispatch.

## Repository Structure

```
screenshots/
├── src/
│   ├── take-screenshots.js   # Puppeteer screenshot capture (main entrypoint)
│   ├── titels.js             # Leest de artikeltitels uit de geladen homepage
│   ├── titels-csv.js         # Titelbestanden → CSV (gedeeld door upload en export)
│   ├── upload-to-r2.js       # Batch upload screenshots to Cloudflare R2
│   ├── cleanup-r2.js         # Delete R2 objects older than retention period
│   ├── generate-index.js     # Build and upload index.html viewer to R2
│   ├── generate-thumbs-r2.js # One-off backfill of thumbnails for existing R2 objects
│   ├── export-titels.js      # Titelbestanden uit R2 → CSV per dag (workflow "Titels exporteren")
│   └── r2-client.js          # Shared R2/S3 client factory + listAllObjects helper
├── worker/
│   ├── src/index.js          # Cloudflare Worker: auth + R2 proxy
│   └── wrangler.toml         # Wrangler config (R2 binding, worker name)
├── .github/
│   └── workflows/
│       ├── screenshot.yml     # GitHub Actions workflow (workflow_dispatch only)
│       ├── thumbnails.yml     # Manual thumbnail backfill (workflow_dispatch only)
│       ├── export-titels.yml  # Titels als CSV downloaden (workflow_dispatch, artifact)
│       ├── deploy-viewer.yml  # Publiceert index.html na een viewer-wijziging
│       └── deploy-worker.yml  # Publiceert de Worker na een wijziging in worker/
├── websites.json             # List of websites to screenshot
├── get-refresh-token.js      # One-time helper for Google Drive OAuth (unused in main flow)
└── package.json              # ESM project, Node 20+
```

## Key Conventions

### Module System
- All source files use **ES modules** (`"type": "module"` in package.json). Use `import`/`export`, not `require()`.
- Path resolution uses `import.meta.url` + `fileURLToPath` instead of `__dirname`.

### Language
- Comments, console output, and variable names are in **Dutch** (Belgian/Dutch project). Keep new code consistent with existing Dutch comments and log messages.

### Screenshot Pipeline (GitHub Actions)
The workflow runs these steps sequentially:
1. `node src/take-screenshots.js` — capture screenshots to local `screenshots/` dir
2. `node src/upload-to-r2.js` — upload all `.webp`/`.jpg` to R2 under `{website}/{date}/{filename}`
3. `node src/cleanup-r2.js & node src/generate-index.js & wait` — cleanup old objects and regenerate `index.html` in parallel

### R2 Object Key Structure
```
{websiteName}/{YYYY-MM-DD}/{websiteName}_{timestamp}.webp        # volledig screenshot
{websiteName}/{YYYY-MM-DD}/{websiteName}_{timestamp}.thumb.webp  # miniatuur (tijdlijn)
{websiteName}/{YYYY-MM-DD}/{websiteName}_{timestamp}.titels.json # artikels op de homepage (enkel desktop)
titels/{YYYY-MM-DD}/run_{timestamp}.csv                           # alle titels van één run (upload-to-r2.js)
```
Example: `hln/2026-03-05/hln_2026-03-05T10-00-00.webp`

- Elke opname heeft een miniatuur van 200x130px (~5 KB) naast het volledige beeld.
  De viewer laadt die in de tijdlijn; ontbreekt de miniatuur (oudere opnames), dan
  valt hij terug op het volledige screenshot. `cleanup-r2.js` verwijdert een miniatuur
  samen met zijn bronscreenshot — miniaturen worden nooit apart uitgedund
- Een titelbestand (`.titels.json`, formaat in de README onder "Titels op de homepage")
  volgt zijn screenshot op dezelfde manier (`VOLG_SUFFIXEN` in `cleanup-r2.js`). Het is
  een extraatje: `leesTitels()` in `src/titels.js` geeft bij een fout of na 5 s `null`
  terug in plaats van te gooien, en `upload-to-r2.js` laat de run niet falen op een
  mislukt titelbestand. Hou dat zo — een opname mag nooit sneuvelen op de titels.
  Het uitlezen gebeurt bewust ná `page.screenshot()`: tussen de laatste gate-scrub en
  de opname mag geen async-stap zitten
- `titels/<datum>/run_<tijd>.csv`: de titels van één run, zonder BOM. De Nieuwsmonitor
  (`/homepages/titels`, `worker/src/titels-download.ts` in de repo `nieuwsmonitor`)
  leest elk runbestand op kolomnaam en zet de kolommen uit zijn eigen lijst
  (`TITEL_KOLOMGROEPEN`) in de download; `blok_soort` rekent hij zelf uit. Een nieuwe
  kolom in `KOLOMMEN` (`titels-csv.js`) komt daar dus pas in als ze ook in die lijst
  staat, en een kolom hernoemen breekt de download. `cleanup-r2.js` dunt deze map niet
  uit; de retentie geldt wel
- De `.titels.json` naast een opname voedt ook de homepagevergelijker in de Nieuwsmonitor
  (`/homepages/opbouw`): de velden `y`, `bk`, `bl`, `bt`, `br`, `ty`, `u` en `t` zijn dus een koppelvlak
- De blokinfo per teaser (`blokVan()` en de hulpjes in `titels.js`, tabel per uitgever in
  de README) leest elke uitgever op zijn eigen manier; de eerste regel die iets vindt,
  wint. Komt er een merk bij, kijk dan naar `blok_bron` in de CSV: `kop` of
  `sectie-nummer` betekent dat er geen attribuut van de site gebruikt wordt
- `index.html` at the bucket root is the viewer page (excluded from cleanup)
- Images get `cache-control: public, max-age=31536000, immutable` (timestamp in filename = immutable)
- `index.html` gets `cache-control: public, max-age=300, s-maxage=60`

### Screenshot Configuration (`src/take-screenshots.js`)
Key constants in the `CONFIG` object:
- `desktopViewport`: 1366×768px
- `webpQuality`: 70 (WebP quality, 0–100)
- `resizeWidth`: 960px (resize after capture via sharp)
- `maxHeight`: 8000px (cap on full-page height)
- `concurrency`: 3 (parallel browser tabs, tuned for GitHub Actions 2-core runners)
- `minFileSizeKB`: 10 (screenshots below this threshold are treated as blank/failed)
- `thumbWidth`/`thumbHeight`/`thumbQuality`: 200x130px, kwaliteit 60 (miniatuur voor de tijdlijn)
- `timezone`: `Europe/Brussels` (all timestamps use Belgian time)

### websites.json Schema
Each entry has:
```json
{
  "name": "hln",          // Used as R2 folder prefix and filename prefix
  "label": "HLN",         // Display name in the viewer
  "url": "https://...",   // Full URL to screenshot
  "land": "België",       // Country
  "medium": "nieuwsmedia",// Media type
  "cluster": "België",    // Grouping in viewer
  "interval": 30,         // Screenshot interval in minutes (30, 60, 120, 180, 240)
  "halfHour": true,       // Optioneel: draai op het halve uur i.p.v. het hele
  "skipHours": [0, 1],    // Optioneel: sla deze uren over (Brusselse tijd)
  "offset": 1,            // Optioneel: faseverschuiving voor interval > 60
  "artikelPatroon": "~a[0-9a-f]+/"  // Optioneel: regex; enkel links die matchen tellen als artikel (titels.json)
}
```
- `name` must be **lowercase, URL-safe** (used in filenames and R2 keys). De
  Nieuwsmonitor kent elke naam ook (`screenshot` in `worker/src/merken.ts`, en de lijst
  in `worker/test/screenshots.test.ts`): een site erbij, eraf of hernoemd hoort daar
  mee te veranderen, anders telt haar top 10 niet mee op /analyse
- De planning zit in `main()` van `take-screenshots.js`. Elke run is een **hele-uur-run**
  (minuut < 15) of een **halve-uur-run**:
  - `interval: 30` → beide runs
  - `interval: 60` → één run per uur: het hele uur, of het halve uur met `halfHour: true`
  - `interval > 60` → enkel als `(uur - offset) % (interval / 60) === 0`
- **`halfHour` is het verdeelmechanisme**: het verplaatst werk van de ene run naar de
  andere zonder het dagtotaal te wijzigen. Piek nu: 25 sites op het hele uur (21 elk
  uur, plus om de drie uur de vier AD-regiosites), 20 op het halve uur. De 34
  indebuurt-sites zijn op 11 december 2026 geschrapt; in hun plaats kwamen HBVL, De
  Tijd en FD (elk uur, op het halve uur) en de acht regionale titels van Mediahuis
  Nederland (cluster "Mediahuis regio": om de drie uur op het halve uur, in twee
  groepen van vier via `offset`). Bewust zuinig: een run op het hele uur duurde toen
  al 35 tot 55 minuten, tegen een grens van 55, en de Mediahuis-sites hebben bijna
  altijd een tweede poging nodig (CSS geweigerd, Cloudflare-challenge op mobiel) —
  elf sites kostten in een proefrun twintig minuten. Wie ze vaker wil, kijkt eerst
  naar de duur van de runs
- **Twee titels zijn enkel vergelijkbaar als ze in dezelfde run zitten.** Daarom staan alle
  ADR-titels op het hele uur; zet een nieuwe ADR-titel dus niet op `halfHour`
- De Schema-pagina in de viewer toont per site het interval én het moment, zodat dit
  afleesbaar is zonder websites.json te openen

### Concurrency Patterns
- Screenshot capture: `concurrency: 3` parallel Puppeteer tabs via manual batching
- R2 uploads: `UPLOAD_CONCURRENCY = 6` via `Promise.allSettled` batches
- Cleanup + index generation: run in parallel with `&` in shell

### Error Handling
- Scripts call `process.exit(1)` on fatal errors or if any upload fails
- Screenshots below `minFileSizeKB` are skipped (blank page detection)
- `cleanup-r2.js`: objects with unparseable date paths are kept (safe default)

## Required GitHub Secrets

| Secret | Description |
|--------|-------------|
| `R2_ACCOUNT_ID` | Cloudflare Account ID |
| `R2_ACCESS_KEY_ID` | R2 API token Access Key |
| `R2_SECRET_ACCESS_KEY` | R2 API token Secret Key |
| `R2_BUCKET_NAME` | R2 bucket name (e.g. `screenshots`) |
| `R2_PUBLIC_URL` | Public R2 URL (e.g. `https://pub-xxx.r2.dev`) — used by generate-index.js |
| `CLOUDFLARE_API_TOKEN` | API-token met "Edit Cloudflare Workers" — enkel voor deploy-worker.yml |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare Account ID (zelfde waarde als `R2_ACCOUNT_ID`) |

## Cloudflare Worker

Located in `worker/`. Deployed separately from the main workflow.

- **De viewer draait nu in de Nieuwsmonitor**, op `chef.rigby.be/homepages`, achter
  de login en met de kop daarvan (`src/homepages.ts` in de repo `superchef`). Die
  Worker leest dezelfde bucket (binding `SCREENSHOTS`), vervangt de `<header>` van
  `index.html` door die van de monitor en serveert de opnames op hun gewone pad
  `/{site}/{datum}/{bestand}`. Deze Worker stuurt de viewerpaden (`isViewerPath()`)
  met hun query door naar dat blad (`/vergelijk` → `?view=vergelijk`); de
  afbeeldingen blijft hij hier serveren voor oude directe links.
  Gevolg voor de viewer: de opnames moeten paden vanaf de root blijven
  (`baseUrl = ''`), en de `<header>` moet één blok blijven — die wordt in zijn
  geheel vervangen. Wie de kop of het werkbalk-`top` aanpast, kijkt ook naar
  `KOP_STYLE` daar

- Acts as a **proxy** for the R2 bucket with optional **Google login (OAuth/OIDC)**
- Access is restricted to verified Google accounts on the `persgroep.net` domain (`ALLOWED_DOMAIN` in `worker/src/index.js`)
- OAuth uses the authorization code flow with PKCE; on success an HMAC-signed session cookie (HttpOnly) is set, living 30 days
- Requires three secrets: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `AUTH_SECRET` (via `npx wrangler secret put ...`); if any is missing, the viewer is public
- Afmelden gebeurt via `/logout` (of `/afmelden`): beide cookies worden gewist en de
  loginpagina toont "Je bent afgemeld". De viewer bevat daarvoor een verborgen blok
  `#account-slot`; de Worker vult het e-mailadres in en maakt het zichtbaar
- Afbeeldingen worden in de edge-cache (`caches.default`) bewaard, zodat herhaalde
  bezoeken niet telkens R2 aanspreken
- `isViewerPath()` bepaalt welke paden dezelfde `index.html` uit R2 serveren: `/`,
  `/index.html` en `/vergelijk` (`/vergelijken`). Een nieuw pad hoort daar thuis, niet
  als apart object in de bucket
- Cloudflare Web Analytics: de beacon-snippet staat vlak voor `</body>` in zowel de viewer
  (`src/generate-index.js`) als de loginpagina (`worker/src/index.js`). Token wijzigen → op beide plekken
- Google Cloud Console: create a "Web application" OAuth client with redirect URI `https://<worker-domain>/auth/callback`
- Deploy: automatisch via `.github/workflows/deploy-worker.yml` bij elke push naar de
  standaardbranch die `worker/**` raakt; handmatig met `npm run deploy-worker`
  (`cd worker && npx wrangler deploy`). Een deploy laat de secrets in Cloudflare staan
- R2 binding name in wrangler.toml: `SCREENSHOTS_BUCKET`

## Development Workflow

### Running Locally
```bash
npm ci
# Requires R2 env vars to be set
R2_ACCOUNT_ID=... R2_ACCESS_KEY_ID=... R2_SECRET_ACCESS_KEY=... R2_BUCKET_NAME=... \
  node src/take-screenshots.js
```
Screenshots are saved to `screenshots/` (gitignored).

### Adding Websites
Edit `websites.json` — add a new object following the schema above. The `name` field becomes the R2 folder and filename prefix.

### Adjusting Retention
Change `RETENTION_DAYS` in `src/cleanup-r2.js` (currently 15 days).

### Backfilling Thumbnails
Nieuwe screenshots krijgen hun miniatuur automatisch. Voor bestaande R2-objecten:
```bash
npm run thumbs -- --days 30   # of --days 0 voor alles, --dry-run om te tellen
```
Kan ook via GitHub Actions → "Miniaturen bijwerken" (workflow_dispatch).

### Triggering the Workflow
- **Primary**: cron-job.org POSTs to the GitHub API `workflow_dispatch` endpoint every hour
- **Fallback**: Manual trigger via GitHub Actions UI ("Run workflow")
- The workflow YAML has no `schedule:` — it is `workflow_dispatch`-only

## Important Notes

- Do **not** add a `schedule:` trigger back to the workflow — cron-job.org is the reliable scheduler
- Chrome draait **headed onder xvfb** in de workflow (`xvfb-run` in screenshot.yml; `take-screenshots.js` detecteert `DISPLAY`). Dit vermijdt de headless-fingerprint waarop Cloudflare/Akamai GitHub-runners blokkeren (Nieuwsblad/GvA/VRT-blocks, geblokkeerde CSS/afbeeldingen). Niet terugzetten naar pure headless zonder hertest
- De DPG-toestemmingspagina (`myprivacy.dpgmedia.be/.nl`, een redirect op desktop) negeert sinds
  begin december 2026 een klik uit script (`el.click()`): er vertrekt dan geen consent-aanvraag.
  `handleDPGPrivacyGate()` zoekt de knop daarom met `clickAcceptDeep(page, { alleenVinden: true })`
  en klikt op zijn coördinaten met `page.mouse`. Staat de pagina vlak voor de opname nog op die
  gate, dan gooit `magNietOpGateStaan()` `blocked page` (retry, anders een gat) — anders bewaren we
  de wazige voorvertoning achter de gate als "homepage" (10–30 KB, 0 titels)
- Dezelfde gate staat op de magazinetitels (Libelle, Linda, Margriet, Flair, Veronica Superguide)
  soms ín de pagina, in een shadow-host zonder `[aria-modal]`, en vergrendelt die dan op één
  schermhoogte (`body { height: 100vh }`) — de opname is dan scherp maar afgekapt (20–50 KB,
  desktop en mobiel). `clickInPageGate()` (Case 1b in `handleDPGPrivacyGate()`) klikt die ook
  met de muis. De auto-clicker van `installConsentKiller` klikt uit script en helpt hier niet meer
- `installConsentKiller` injecteert op document-start een permanente Sourcepoint-verberger (CSS + inline `!important`) én een in-page auto-clicker die de DPG privacy gate ("Jouw privacy-instellingen") accepteert zodra die verschijnt — ook ná alle Node-consent-passes (De Morgen, Humo)
- `scrubGateBeforeShot()` verbergt vlak voor de opname ook promobalken die onderaan het venster
  vastgeplakt zijn (DPG/pexi `temptation-module` met `position: fixed`, bv. de Black Friday-balk
  op AD/HLN, plus elke andere fixed balk aan de onderrand). In een full-page screenshot landen die
  anders midden in de pagina, over de artikels. Inline temptation-modules (de knop "Abonneren" in
  de kop) en vastgezette koppen bovenaan blijven staan
- `detectBlockedPage()` beslist of een opname weg moet: een bot-blokpagina, een Cloudflare-challenge
  ("Performing security verification", De Telegraaf) of een ongestylede pagina gooit `blocked page`
  → één retry, en faalt die ook, dan vervalt de opname (gat in de tijdlijn i.p.v. een kapot beeld).
  De opmaakcheck kijkt naar het resultaat, niet naar de stylesheets: staat meer dan de helft van
  de zichtbare links in de browserstandaard (blauw `rgb(0, 0, 238)` + onderstreept), dan ontbreekt
  de site-CSS. Dat vangt ook De Standaard/Nieuwsblad, waar losse `<style>`-blokken (Didomi,
  CSS-modules) bleven staan terwijl de hoofd-CSS geweigerd werd. De log noemt de geweigerde
  stylesheets (`CSS geweigerd: 403 www.standaard.be ×6`). Een challenge proberen we niet te passeren
- The `screenshots/` directory is gitignored — never commit local screenshots
- `get-refresh-token.js` is a legacy helper for Google Drive OAuth; Google Drive upload is no longer part of the active pipeline
- The viewer (`index.html`) is generated client-side from a JSON data blob embedded in the HTML; it supports filtering by cluster, website, and date range
- De standaardweergave staat bovenaan het viewer-script: `DEFAULT_SITE` (`ad`, en het
  clusterfilter volgt de cluster van die site) en `DEFAULT_COMPARE`
  (`ad, nu, vk, hln` op de vergelijkpagina). Een `site`- of `cmp`-parameter in de URL
  wint daarvan; een `site` zonder `cluster` zet het clusterfilter mee om, zodat een
  gedeelde link over clusters heen werkt
- De werkbalkknop `#view-toggle` springt heen en terug tussen de tijdlijn en de
  vergelijkpagina en onthoudt in `lastSiteTab` waar je vandaan kwam; hij blijft
  zichtbaar in `cmp-mode` (in tegenstelling tot de `.toolbar-hideable`-secties)
- De pagina **Vergelijk titels** (`__vergelijk__`, net als `__schema__` een vaste pagina in
  dezelfde navigatie, ook bereikbaar op `/vergelijk`) legt meerdere merken naast elkaar.
  Enkel mobiele opnames — die passen met vijf of zes naast elkaar. `cmpBuildMoments()`
  groepeert de opnames van de gekozen titels in "momenten": vensters waarin alle opnames
  hoogstens `cmpState.tol` minuten (standaard 15) uit elkaar liggen, per titel de eerste
  opname in dat venster. Vensters die volledig in een ander venster passen, vallen weg.
  `cmpState.modus` is `'titels'` of `'tijd'`; in `'tijd'` is elke kolom vastgezet
  (`titel@jjjj-mm-ddTuu:mm`, altijd met dag), van één titel, en zijn er geen momenten:
  de rij `#cmp-moment-row` maakt plaats voor `#cmp-tijd-row` (`cmpRenderModus()`).
  Wie `isVirtualSite()` uitbreidt, moet ook de plekken nalopen die een tijdlijn of hero
  verwachten (`renderFilmstrip`, `initSectionHero`, `navigateHero`, de mobielknop)
- De datumkeuze is één kalender-popover (`calOpen()`/`calToggle()`, markup `#cal-pop`) die
  zowel de tijdlijn als de vergelijkpagina bedient. De aanroeper geeft de dagen mee die
  opnames hebben; de rest van de maand blijft staan maar is niet klikbaar. De dagknoppen
  hebben `aspect-ratio: 1`, dus de grid-kolommen moeten `minmax(0, 1fr)` zijn en lege
  cellen een gewone `.cal-blank` — anders blaast de automatische minimumbreedte de
  kalender op
- Die JSON-blob bewaart per website/datum enkel het tijdstip (`HH-MM-SS`) van elke opname;
  de client bouwt de bestandsnaam op in `decodeEntry()`. Een `*`-prefix betekent
  "miniatuur beschikbaar", een `!`-prefix "letterlijke bestandsnaam" (afwijkend patroon).
  Wijzigt het bestandsnaampatroon, pas dan `encodeEntry()` én `decodeEntry()` samen aan
- De viewer laadt bewust getemperd: miniaturen via `IntersectionObserver`, volledige
  screenshots zonder miniatuur met maximaal 2 tegelijk, en de peek-/preload-beelden pas
  nadat de hero geladen is. Zo krijgt het zichtbare beeld voorrang op de rest
- Het RI&G-merkteken (vier isometrische blokken) staat als inline SVG in
  `src/generate-index.js` (`RIG_LOGO_SVG`) én in `worker/src/index.js`. `RIG_FAVICON` is
  dezelfde tekening op een witte tegel — leesbaar op een donkere tabbalk — als data-URI.
  In de header staat het merkteken op een wit tegeltje (`.brand-mark`), want de
  huisstijlkleuren van het logo verdwijnen anders in de gradient. Pas je het aan, doe dat
  dan op beide plekken
- `generate-index.js` bouwt twee datastructuren: desktop en mobiel (`_mobile.`-suffix).
  De knop "Mobiele versie" wisselt ertussen; de vergelijkpagina gebruikt altijd de mobiele
- **Deeplinks** zijn het koppelvlak met de Nieuwsmonitor (chef.rigby.be/homepages, repo
  `superchef`): `?site=&cluster=&date=&t=&view=vergelijk&cmp=&plus=&mobile=`. `t`
  (alias `tijd`) is een tijdstip, geen opname: `parseClock()` leest `14:35`,
  `14:35:07`, `14-35-00` en `1435`, en `jumpToMoment()` (tijdlijn) resp.
  `cmpGotoTime()` (vergelijkpagina) kiest wat er het dichtst bij ligt. Onleesbaar of
  ontbrekend → het oude gedrag (eerste opname van de dag / nieuwste opname). Wijzigt
  dit contract, pas dan ook `screenshots.ts` in de superchef-repo aan, die deze
  links bouwt
- `site` + `view=vergelijk` zónder `cmp` bouwt de selectie zelf op: `cmpSitesAround()`
  zet die titel vooraan en vult aan uit haar cluster (`plus=` eerst, dan het cluster,
  en bij een cluster van één titel de `DEFAULT_COMPARE`-vier). Zo hoeft de
  Nieuwsmonitor enkel "dit is mijn titel" te sturen en blijft de clusterindeling in
  `websites.json` staan. Een expliciete `cmp` wint. Het clusterfilter volgt `site`
  ook op de vergelijkpagina (`siteCluster` in het init-blok)
- `updateUrl()` schrijft in de tijdlijn nu óók `date` en `t` van de getoonde opname,
  zodat het adres in de balk altijd terugleidt naar dat beeld; `activateThumb()` doet
  dat via `scheduleUrlUpdate()` (250 ms debounce, anders schrijft elke pijltjestoets)
- **Pas op met backslashes in het viewer-script**: dat staat in een template literal in
  `generate-index.js`, dus `\d` belandt als `d` in de pagina en een regex als `/\d{2}/`
  werkt daar niet. Schrijf `[0-9]` (of verdubbel de backslash). Zelfde reden waarom
  `/\.webp$/` in de gegenereerde pagina `/.webp$/` is — daar toevallig onschadelijk

## Lazy Loading & Image Loading Strategy (`src/take-screenshots.js`)

De screenshot-tool gebruikt een multi-pass strategie om lazy-loaded afbeeldingen te forceren:

### IntersectionObserver Override
- `evaluateOnNewDocument` overschrijft `window.IntersectionObserver` zodat alle entries `isIntersecting=true` rapporteren
- **Belangrijk**: `observe()` triggert de callback ook onmiddellijk via `setTimeout(0)`, zodat frameworks (VRT NWS, DPG Media) direct het "zichtbaar"-signaal krijgen — zelfs als de browser de IO-callback zou uitstellen voor elementen buiten de viewport
- Dit is de primaire fix voor het laden van hero-afbeeldingen op VRT en Nieuwsblad

### Synthetische Events
- `dispatchVisibilityEvents()` dispatcht `scroll`, `resize`, `scrollend` en `visibilitychange` events op window/document
- Zet `document.visibilityState` op `'visible'` voor frameworks die laden uitstellen tot de pagina zichtbaar is
- Wordt aangeroepen na elke `forceLoadLazyImages()` pass

### Force-Load Lazy Images (multi-pass)
1. `data-src` / `data-srcset` / `data-lazy-src` → echte `src`/`srcset`
2. `loading="lazy"` → `loading="eager"`
3. VRT-specifiek: `<noscript>` extractie
4. `<picture>` fallback: verwijdert niet-matchende `media`-attributen van `<source>` en wijst eerste geldige URL direct toe aan `<img>`
5. Shadow DOM traversal: zoekt afbeeldingen in Web Component shadow roots
6. `content-visibility: auto/hidden` → `visible` op parent-containers

### Post-Consent Wachttijd
- Na consent-afhandeling (DPG privacy gate, cookie popups) wordt 2 seconden gewacht
- Gevolgd door een vroege `forceLoadLazyImages()` + `dispatchVisibilityEvents()` pass
- Dit geeft DPG Media frameworks (Nieuwsblad, HLN) tijd om te re-renderen na consent

