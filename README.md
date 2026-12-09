# Website Screenshot Monitor

**100% Gratis** website monitoring met GitHub Actions. Screenshots worden automatisch opgeslagen in Cloudflare R2 en deelbaar met collega's via een publieke URL.

## Features

- ✅ Volledig gratis (GitHub Actions + Cloudflare R2 free tier)
- ✅ Automatisch uploaden naar Cloudflare R2
- ✅ Deelbaar met collega's via publieke URL
- ✅ Elk uur screenshots (via cron-job.org)
- ✅ Meerdere websites tegelijk
- ✅ Georganiseerd per website en datum

## Setup

### Stap 1: Cloudflare account + R2 bucket

1. Ga naar **[dash.cloudflare.com/sign-up](https://dash.cloudflare.com/sign-up)** en maak een gratis account
2. Klik in het linker menu op **"R2 Object Storage"**
3. Klik **"Create bucket"**
4. Naam: `screenshots` → **"Create bucket"**

### Stap 2: Publieke toegang aanzetten

1. Open je bucket → ga naar **"Settings"**
2. Scroll naar **"Public access"**
3. Klik **"Allow Access"** bij **"R2.dev subdomain"**
4. Noteer de publieke URL (bijv. `https://pub-abc123.r2.dev`) — dit is de link voor je collega's

### Stap 3: R2 API token aanmaken

1. Ga naar **R2 Overview** (linker menu)
2. Klik op **"Manage R2 API Tokens"**
3. Klik **"Create API token"**
4. Permissions: **"Object Read & Write"**
5. Scope: beperkt tot je `screenshots` bucket
6. Klik **"Create API Token"**
7. **Noteer deze waarden:**
   - **Access Key ID**
   - **Secret Access Key**
8. Noteer ook je **Account ID** (rechter zijbalk op de R2 overzichtspagina)

### Stap 4: GitHub Secrets instellen

1. Ga naar je GitHub repo → **"Settings"** → **"Secrets and variables"** → **"Actions"**
2. Voeg deze 4 secrets toe:

   | Secret name | Waarde |
   |-------------|--------|
   | `R2_ACCOUNT_ID` | Je Cloudflare Account ID |
   | `R2_ACCESS_KEY_ID` | Access Key ID uit stap 3 |
   | `R2_SECRET_ACCESS_KEY` | Secret Access Key uit stap 3 |
   | `R2_BUCKET_NAME` | `screenshots` (of de naam die je koos) |

### Stap 5: Test!

1. Ga naar **"Actions"** tab
2. Klik op **"Website Screenshots"**
3. Klik **"Run workflow"** → **"Run workflow"**
4. Wacht 2-3 minuten
5. Check je R2 bucket of de publieke URL!

## Folder structuur in R2

```
screenshots/
├── hln/
│   ├── 2024-01-15/
│   │   ├── hln_2024-01-15T10-00-00.webp        # volledig screenshot
│   │   ├── hln_2024-01-15T10-00-00.thumb.webp  # miniatuur voor de tijdlijn
│   │   └── hln_2024-01-15T10-00-00.titels.json # welke artikels er toen op stonden
│   └── 2024-01-16/
│       └── ...
├── ad/
│   ├── 2024-01-15/
│   │   └── ad_2024-01-15T10-00-00.webp
│   └── ...
└── vk/
    └── ...
```

Collega's kunnen screenshots bekijken via: `https://pub-abc123.r2.dev/hln/2024-01-15/`

### Miniaturen

Bij elk screenshot wordt een miniatuur van 200x130px (~5 KB) bewaard. De tijdlijn in
de viewer toont die miniaturen in plaats van de volledige screenshots (100-300 KB),
waardoor een site openen vrijwel meteen gaat in plaats van 10-15 seconden.

Screenshots van vóór deze wijziging hebben nog geen miniatuur. Die haal je in met:

```bash
npm run thumbs -- --days 30      # laatste 30 dagen
npm run thumbs -- --days 0       # volledige geschiedenis
npm run thumbs -- --dry-run      # enkel tellen
```

Of via GitHub Actions → **Miniaturen bijwerken** → *Run workflow* (die werkt daarna
ook meteen de viewer bij). Zonder miniatuur valt de viewer terug op het volledige
screenshot, dus de tijdlijn blijft altijd werken.

### Titels op de homepage

Bij elke desktopscreenshot wordt ook bewaard wélke artikels er op dat moment op de
homepage stonden: `hln_<tijd>.titels.json`, naast het beeld. Het wordt uitgelezen uit
dezelfde, al geladen pagina, vlak na de opname — beeld en titels horen dus bij
hetzelfde moment.

```json
{
  "v": 1, "site": "hln", "tijd": "2026-10-28T13-50-51", "url": "https://www.hln.be/",
  "breedte": 1366, "hoogte": 8000, "schaal": 0.7028,
  "artikels": [
    { "u": "https://www.hln.be/buitenland/…~ab558194/", "t": "Minstens 30 doden na …",
      "x": 195, "y": 444, "b": 678, "h": 508,
      "bk": "hln_site_home_prios", "br": "data-list", "bt": "sixpack", "bl": "artikelgroep 1",
      "ip": 2, "ci": "5ddefcb", "ty": "article" }
  ]
}
```

De velden `bk` t/m `ty` zeggen in welk blok de teaser staat. Ze zijn er alleen als de
pagina ze geeft (en ontbreken in oudere bestanden):

| Veld | CSV-kolom | Betekenis |
|------|-----------|-----------|
| `bk` | `blok` | De naam van het blok bij de site, ruw (`hln_site_home_prios`, `Homepage.Voorpagina`) |
| `br` | `blok_bron` | Waar die naam vandaan komt (tabel hieronder) |
| `bt` | `blok_type` | Het soort blok, als de site dat zegt (`sixpack`, `ticker`, `standard-flexible`) |
| `bl` | `blok_label` | Het opschrift dat de lezer ziet: de kop boven de link of een `aria-label` |
| `ip` | `positie_in_blok` | De nummering van de site zelf (`data-position`) |
| `ci` | `content_id` | Het artikel-id bij de site |
| `ty` | `artikeltype` | `article`, `video`, `interview`, … in de termen van de site |

In de CSV komen daar nog bij: `blok_volgorde` (de hoeveelste blok op het scherm) en
`positie_bron`: `site` als `positie_in_blok` van de site komt, `berekend` als het de
schermvolgorde binnen het blok is.

| Uitgever | `blok_bron` | Blok | Positie |
|----------|-------------|------|---------|
| DPG (HLN, AD, NU, De Morgen, Volkskrant, Trouw, Parool, Humo, indebuurt, Libelle, Margriet, …) | `data-list` | `data-list`, op de link of een element eromheen | `data-position` |
| NOS, NOS Sport | `data-tracking` | `nestId1` | `elementPos` |
| NRC | `data-block`, `data-aside-action` | `data-block-role`/`-label`, zijkolom `data-aside-action` | `data-item-position` |
| Sporza | `analyticsid`, anders `kop` | `analyticsid` | berekend |
| Mediahuis (Nieuwsblad, GvA, De Standaard, De Telegraaf) | `section-id` | `section[id]` | berekend |
| RTL | `data-block-type` | `data-block-type` | berekend |
| VRT NWS, Linda | `kop`, `sectie-nummer` | de kop boven de link, of `sectie-<n>` | berekend |

Bloknamen zijn de interne namen van de sites, en die kunnen zonder aankondiging
veranderen; vergelijk ze dus binnen één merk, niet tussen merken. Een artikel dat in
twee blokken staat, staat er ook twee keer in.

- `artikels` staat in paginavolgorde. `x`/`y`/`b`/`h` is de plek van de link op de
  pagina, in pixels van de desktopviewport (1366 breed). Vermenigvuldig met `schaal`
  voor pixels in de bewaarde webp; wat lager staat dan `hoogte` staat niet op het beeld.
- `u` is de link zonder `#…` en zonder volgparameters (`utm_…`), zodat hij te koppelen
  is aan de URL uit een RSS-feed. Koppel op URL, niet op titel: een teasertitel wijkt
  vaak af van de artikeltitel.
- Wat telt als artikel: een zichtbare link naar het eigen domein, buiten menu, kop en
  voet van de site (een `<header>` binnen een `<article>` hoort bij de teaser), met een
  titel van minstens 15 tekens en drie woorden. Haalt een site
  te veel ruis binnen, zet dan `artikelPatroon` in `websites.json` (een regex op de URL).
- Het is een extraatje, geen voorwaarde: het uitlezen heeft harde grenzen (5 seconden,
  400 links, 300 tekens per titel). Lukt het niet, dan is er geen titelbestand en
  blijft de screenshot gewoon staan; een mislukte upload van een titelbestand laat de
  run niet falen. Typisch 10–40 KB en enkele tientallen milliseconden per opname.
- Enkel desktop; de mobiele opnames krijgen (nog) geen titelbestand.
- `cleanup-r2.js` behandelt het als de miniatuur: het volgt zijn screenshot en gaat mee
  weg bij retentie of thinning.

**Downloaden als CSV.** Het makkelijkst in de Nieuwsmonitor zelf, op
`chef.rigby.be/homepages/titels` (achter de login, niet gelinkt): één CSV per dag. Elke
run zet daarvoor de titels van die run in één bestand, `titels/<datum>/run_<tijd>.csv`
in de bucket; de Nieuwsmonitor plakt die van een dag aan elkaar. Die runbestanden
worden niet uitgedund en blijven dus ook bestaan als de tussentijdse opnames na 15
dagen wegvallen. Voor runs van vóór deze bestanden, of zonder login, kan het ook via
GitHub Actions → **Titels exporteren** → *Run workflow*, kies het
aantal dagen (en eventueel enkele sites). Onderaan de afgelopen run staat bij *Artifacts*
`titels-export.zip`, met één CSV per dag: één rij per artikel per opname, met `site`,
`merk`, `datum`, `tijd`, `positie` (volgorde op het scherm, van boven naar onder), `titel`,
`url`, de plek (`x`, `y`, `breedte`, `hoogte`), `op_beeld` (staat het binnen de
screenshot) en het blok (`blok` t/m `blok_bron`, zie de tabellen hierboven). Scheidingsteken `;`, zodat Excel hem met dubbelklikken goed opent. Lokaal
kan het ook, met de R2-variabelen gezet:

```bash
npm run titels -- --days 15 --sites hln,nos   # schrijft naar ./export
```

## Vergelijk titels

De viewer heeft naast de tijdlijn per site een tweede pagina: **Vergelijk titels**
(via de Website-keuzelijst, of rechtstreeks op `/vergelijk`). Daar liggen meerdere
merken naast elkaar, telkens de opname die het dichtst bij hetzelfde moment ligt.

- Enkel **mobiele** screenshots: die zijn smal genoeg om er vijf of zes te laten passen
- Een *moment* is een groepje opnames dat hoogstens **15 minuten** uit elkaar ligt
  (instelbaar op 5, 10, 15 of 30). Sites draaien niet synchroon, dus exact gelijke
  tijdstippen bestaan amper
- Boven elke kolom staat het echte tijdstip van die opname; wijkt het meer dan vijf
  minuten af van het midden van het moment, dan kleurt het roze
- Heeft een titel geen opname binnen de marge, dan blijft die kolom leeg in plaats van
  een beeld van een ander uur te tonen
- Standaard staan **AD, NU.nl, VK en HLN** naast elkaar; kies je een cluster in de
  werkbalk, dan neemt hij de titels van dat cluster. Met de chips voeg je titels toe of
  haal je ze weg (maximum acht)
- Pijltjestoetsen, de schuifbalk en de pijlknoppen springen naar het vorige/volgende
  moment; "samen scrollen" houdt alle kolommen op dezelfde diepte
- De datumknop opent een kalender (dezelfde als in de tijdlijn): dagen zonder opnames
  staan er grijs bij en zijn niet klikbaar
- **Twee standen**, als tabs bovenaan (zoals in de homepagevergelijker van de
  Nieuwsmonitor): *Titels naast elkaar* (alles hierboven) en *Eén titel door de tijd*.
- **Eén titel door de tijd** (`modus=tijd`): één titel op verschillende dagen en uren.
  Ze opent op hetzelfde uur op de gekozen dag, de dag ervoor, twee dagen en een week
  eerder (een dag zonder opnames schuift naar de dag ervoor). In de rij erboven kies je
  de titel (de momenten blijven staan), zet **+ dag** dezelfde titel op een dag uit de
  kalender erbij, op het uur van de nieuwste kolom, en zet **+ eerder** er een kolom
  *een uur*, *een dag* of *een week* vóór de oudste bij. Elke kolom heeft eigen pijltjes:
  ‹ › een opname verder of terug (ook over middernacht heen), « » hetzelfde uur op de
  vorige of volgende dag met opnames. De kop zegt de dag, met het uur ernaast.
- In *Titels naast elkaar* kan je een kolom nog altijd vastzetten met het speldje: ze
  schuift dan niet meer mee, met dezelfde pijltjes (het kruisje maakt ze weer los).
  Dezelfde titel nog eens erbij kiezen kan daar niet meer: dat is de andere stand.
- De kolommen staan **van oud naar nieuw**, oudste links. Er wordt opnieuw gesorteerd
  bij elke wijziging (titel of moment erbij, vastzetten, pijltjes), niet bij het schuiven.
- In de link is een vastgezette kolom `titel@jjjj-mm-ddTuu:mm`; de korte vorm
  `titel@uu:mm` (de dag van de datumknop) blijft werken. Een link met één titel op meer
  momenten opent vanzelf door de tijd:
  `?view=vergelijk&modus=tijd&cmp=nu@2026-11-05T08:00,nu@2026-11-11T08:00`
- De link is deelbaar: `?view=vergelijk&cmp=hln,dm,humo&date=2026-03-05&t=09:00`

## Deeplinks: naar één moment verwijzen

Het adres in de balk is altijd een volledige verwijzing naar wat je ziet: kies een
titel, een dag en een opname, en de link die je kopieert opent bij iemand anders
precies dat beeld. Andersom kan een andere tool er ook een bouwen.

| Parameter | Betekenis | Voorbeeld |
|-----------|-----------|-----------|
| `site` | de titel in de tijdlijn (het `name`-veld uit `websites.json`) | `site=hln` |
| `cluster` | het clusterfilter; laat je het weg, dan volgt het de cluster van `site` | `cluster=ADR` |
| `date` | de dag (`YYYY-MM-DD`) | `date=2026-09-02` |
| `t` | het **tijdstip** waar de link naar wijst | `t=14:35` |
| `view` | `vergelijk` opent de vergelijkpagina (net als het pad `/vergelijk`) | `view=vergelijk` |
| `cmp` | de titels op de vergelijkpagina, met komma's — een volledige selectie; `titel@jjjj-mm-ddTuu:mm` (of `titel@uu:mm`) is een vastgezette kolom | `cmp=ad,nu,vk,hln` |
| `plus` | titels die er sowieso bij moeten, naast de titel uit `site` | `plus=nos` |
| `modus` | `tijd` opent de vergelijkpagina op *Eén titel door de tijd* (met `site`: die titel) | `modus=tijd` |
| `mobile` | `1` opent de mobiele opnames | `mobile=1` |

**Een vergelijking rond één titel.** `site` + `view=vergelijk` zonder `cmp` bouwt de
selectie zelf op: die titel staat vooraan, de rest komt uit haar cluster (maximaal
vijf kolommen). Zo hoeft de verwijzende tool niet te weten welke titels bij elkaar
horen — dat staat in `websites.json` en nergens anders. Staat een titel alleen in
haar cluster (NU.nl, RTL), dan vullen AD, NU.nl, VK en HLN aan, want met één kolom
valt er niets te vergelijken. `plus` zet er nog een titel bij die in een ander
cluster hoort. Een expliciete `cmp` wint altijd.

Over `t`: niet elke minuut heeft een opname, dus de viewer zoekt de opname die er
het **dichtst bij** ligt — op de vergelijkpagina het moment dat er het dichtst bij
ligt. Een link mag dus gerust naar 14:35 wijzen terwijl er om 14:30 en 15:00
gefotografeerd is. Geschreven mag worden `14:35`, `14:35:07`, `14-35-00` of `1435`;
staat er iets onleesbaars, dan valt de viewer terug op de eerste opname van die dag.
Zonder `date` geldt het tijdstip op de nieuwste dag. `tijd=` mag ook.

Dit is de haak waarmee de **Nieuwsmonitor** (chef.rigby.be) doorlinkt: daar staat bij
elk bericht hoe laat het verscheen, en die link opent hier de homepage van dat merk op
dat moment. Andersom staat er bovenaan in de header een link terug naar de
Nieuwsmonitor.

```
https://screenshots.rigby.be/?site=hln&date=2026-09-02&t=14:35
https://screenshots.rigby.be/?site=ad&view=vergelijk&plus=nos&date=2026-09-02&t=14:35
https://screenshots.rigby.be/?view=vergelijk&cmp=ad,nu,vk,hln&date=2026-09-02&t=14:35
```

De tweede link is wat de Nieuwsmonitor stuurt: *AD is mijn titel, NOS is het merk
waarvan ik de regel aanklikte, en dit is het moment.* Het adres in de balk wordt
daarna de derde vorm — met de volledige selectie erin, klaar om door te sturen.

## Automatisch publiceren

Twee workflows zetten een wijziging meteen live, allebei ook handmatig te starten
via Actions → *Run workflow*:

| Workflow | Draait bij een push naar de standaardbranch die raakt aan | Doet |
|----------|-----------------------------------------------------------|------|
| **Viewer publiceren** | `src/generate-index.js`, `websites.json` | zet `index.html` opnieuw in R2 |
| **Worker publiceren** | `worker/**` | `wrangler deploy` naar Cloudflare |

De Worker-workflow heeft twee extra GitHub-secrets nodig
(*Settings → Secrets and variables → Actions → New repository secret*):

- **`CLOUDFLARE_API_TOKEN`** — maak je op
  [dash.cloudflare.com/profile/api-tokens](https://dash.cloudflare.com/profile/api-tokens)
  → *Create Token* → sjabloon **"Edit Cloudflare Workers"** → bij *Account Resources*
  je eigen account kiezen → *Continue* → *Create Token*. Het token is daarna één keer
  zichtbaar, dus meteen kopiëren.
- **`CLOUDFLARE_ACCOUNT_ID`** — dezelfde waarde als `R2_ACCOUNT_ID`; staat ook rechts op
  de Workers & Pages-overzichtspagina in het Cloudflare-dashboard.

Een deploy overschrijft de Worker-code, maar laat de secrets die met
`wrangler secret put` zijn gezet (Google-login) ongemoeid.

## Websites aanpassen

Bewerk `websites.json`:

```json
[
  {
    "name": "hln",
    "url": "https://www.hln.be"
  },
  {
    "name": "ad",
    "url": "https://www.ad.nl"
  }
]
```

## Betrouwbare scheduling via cron-job.org (aanbevolen)

GitHub Actions cron is onbetrouwbaar — runs worden vaak 1-3 uur uitgesteld bij hoge load. Gebruik **[cron-job.org](https://cron-job.org)** als externe trigger voor betrouwbare, stipte uitvoering.

### Stap 1: GitHub Personal Access Token (PAT) maken

1. Ga naar **[github.com/settings/tokens](https://github.com/settings/tokens)**
2. Klik **"Generate new token"** → **"Generate new token (classic)"**
3. Naam: `cron-job-screenshot-trigger`
4. Expiration: kies een passende duur (of "No expiration")
5. Selecteer scope: **`repo`** (volledige repo access nodig voor workflow dispatch)
6. Klik **"Generate token"**
7. **Kopieer het token** — je ziet het maar één keer!

### Stap 2: Account maken op cron-job.org

1. Ga naar **[cron-job.org](https://cron-job.org)** en maak een gratis account
2. Het gratis plan ondersteunt cronjobs tot elke minuut

### Stap 3: Cronjob aanmaken

1. Klik **"Create cronjob"**
2. Vul in:
   - **Title:** `Screenshot workflow trigger`
   - **URL:**
     ```
     https://api.github.com/repos/OWNER/REPO/actions/workflows/screenshot.yml/dispatches
     ```
     Vervang `OWNER` door je GitHub-gebruikersnaam en `REPO` door de repository-naam.
   - **Schedule:** Every **1 hour** (of kies je gewenst interval)
   - **Request method:** `POST`
3. Ga naar het tabblad **"Advanced"**:
   - **Headers:**
     ```
     Authorization: Bearer JOUW_GITHUB_PAT
     Accept: application/vnd.github.v3+json
     ```
     Vervang `JOUW_GITHUB_PAT` door het token uit stap 1.
   - **Request body:**
     ```json
     {"ref":"main"}
     ```
4. Klik **"Save"**

### Stap 4: Testen

1. Klik op de cronjob en kies **"Test run"**
2. Je zou status **204** moeten krijgen (= success, no content)
3. Check je GitHub Actions tab — de workflow zou nu moeten starten

> **Tip:** De `schedule` in de workflow YAML blijft als fallback staan. Zelfs als cron-job.org een keer faalt, pikt GitHub Actions het uiteindelijk op.

## Schedule aanpassen (fallback)

De ingebouwde GitHub Actions cron in `.github/workflows/screenshot.yml` dient als fallback.
Dit interval is **niet betrouwbaar** voor stipte uitvoering — gebruik cron-job.org (zie hierboven).

```yaml
schedule:
  # Elk uur (standaard, fallback)
  - cron: '0 * * * *'

  # Elke 30 minuten:
  # - cron: '*/30 * * * *'

  # Elke 6 uur:
  # - cron: '0 */6 * * *'

  # Dagelijks om 9:00 UTC:
  # - cron: '0 9 * * *'
```

## Problemen?

### Cron-job.org geeft geen 204 response
- Check of je GitHub PAT geldig is en de `repo` scope heeft
- Check of de URL klopt: `https://api.github.com/repos/OWNER/REPO/actions/workflows/screenshot.yml/dispatches`
- Check of de `ref` in de body overeenkomt met een bestaande branch (standaard: `main`)

### Workflow draait niet elk uur (zonder cron-job.org)
- Dit is een **bekend probleem** met GitHub Actions scheduled workflows
- GitHub garandeert geen stipte uitvoering — delays van 1-3+ uur komen vaak voor
- Oplossing: gebruik cron-job.org (zie sectie hierboven)

### "Upload failed" of R2 fouten
- Check of alle 4 R2 secrets correct zijn ingesteld in GitHub
- Check of het API token "Object Read & Write" permissions heeft
- Check of de bucket naam klopt

### Screenshots niet in R2
- Check of de secrets correct zijn ingesteld in GitHub
- Kijk in de Actions log voor foutmeldingen
