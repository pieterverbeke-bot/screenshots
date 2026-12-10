#!/usr/bin/env node

import puppeteer from 'puppeteer';
import sharp from 'sharp';
import { readFileSync, existsSync, mkdirSync, statSync, unlinkSync, writeFileSync } from 'fs';
import { basename, dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { TITELS_SUFFIX, leesTitels, titelsBestand } from './titels.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = join(__dirname, '..');
const SCREENSHOTS_DIR = join(ROOT_DIR, 'screenshots');
const WEBSITES_FILE = join(ROOT_DIR, 'websites.json');

// Configuratie
const CONFIG = {
  desktopViewport: {
    width: 1366,
    height: 768
  },
  fullPage: true,
  timeout: 60000,
  scrollDelay: 350,
  waitAfterScroll: 2500,
  // WebP compressie (0-100), 70 geeft hogere resolutie (70% web kwaliteit)
  webpQuality: 70,
  // Resize na capture: breedte verkleinen om bestandsgrootte te reduceren (100-300 KB target)
  resizeWidth: 960,
  // Maximale hoogte in pixels (beperkt extreem lange full-page screenshots)
  maxHeight: 8000,
  // Tijdzone voor bestandsnamen
  timezone: 'Europe/Brussels',
  // Aantal sites die tegelijk verwerkt worden (3 is optimaal voor GitHub Actions 2-core runners)
  concurrency: 3,
  // Minimale bestandsgrootte in KB — screenshots kleiner dan dit zijn waarschijnlijk blanco pagina's
  minFileSizeKB: 10,
  // Miniatuur voor de tijdlijn in de viewer: klein bestand (~4-8 KB) zodat de
  // filmstrip niet de volledige screenshots (100-300 KB elk) moet downloaden
  thumbWidth: 200,
  thumbHeight: 130,
  thumbQuality: 60,
  // Mobiel viewport (iPhone 14/15 formaat)
  mobileViewport: {
    width: 390,
    height: 844
  },
  // Resize-breedte voor mobiele screenshots (match viewport breedte)
  mobileResizeWidth: 390
};

// Stel een realistische desktop user-agent in.
// De standaard Puppeteer-UA bevat de token "HeadlessChrome", die door Cloudflare
// hard geblokkeerd wordt op o.a. Mediahuis-sites (Nieuwsblad, GvA) — de pagina toont
// dan "Sorry, you have been blocked". We strippen "Headless" uit de echte browser-UA
// (zodat de Chrome-versie automatisch meeschaalt) en zetten de bijbehorende
// client-hints (Sec-CH-UA), want die verraden anders alsnog "HeadlessChrome".
async function applyDesktopUserAgent(page, browser) {
  const fullUA = await browser.userAgent();
  const desktopUA = fullUA.replace(/HeadlessChrome/g, 'Chrome');
  const major = (desktopUA.match(/Chrome\/(\d+)/) || [, '149'])[1];
  try {
    await page.setUserAgent(desktopUA, {
      brands: [
        { brand: 'Not/A)Brand', version: '8' },
        { brand: 'Chromium', version: major },
        { brand: 'Google Chrome', version: major },
      ],
      fullVersion: `${major}.0.0.0`,
      platform: 'Linux',
      platformVersion: '6.6.0',
      architecture: 'x86',
      model: '',
      mobile: false,
    });
  } catch {
    // Oudere Puppeteer of CDP-fout: val terug op alleen de UA-string
    await page.setUserAgent(desktopUA);
  }
}

// Stel een consistente mobiele user-agent in (Android Chrome).
// Eerder werd een iPhone Safari-UA gebruikt, maar Puppeteer stuurt daarbij nog steeds
// de standaard Sec-CH-UA client-hints mét "HeadlessChrome" — een tegenstrijdige,
// bot-achtige fingerprint (iOS Safari-UA + Chromium-hints) waar de DPG/Sourcepoint
// consent-flow op mobiel op reageert (privacy gate blijft staan). Met een Android
// Chrome-UA kloppen UA en client-hints met elkaar en lekt er geen "HeadlessChrome".
async function applyMobileUserAgent(page, browser) {
  const fullUA = await browser.userAgent();
  const major = (fullUA.match(/Chrome\/(\d+)/) || [, '149'])[1];
  const mobileUA = `Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Mobile Safari/537.36`;
  try {
    await page.setUserAgent(mobileUA, {
      brands: [
        { brand: 'Not/A)Brand', version: '8' },
        { brand: 'Chromium', version: major },
        { brand: 'Google Chrome', version: major },
      ],
      fullVersion: `${major}.0.0.0`,
      platform: 'Android',
      platformVersion: '14.0.0',
      architecture: '',
      model: 'Pixel 7',
      mobile: true,
    });
  } catch {
    await page.setUserAgent(mobileUA);
  }
}

// Genereer timestamp in GMT+1 (België/Nederland)
function getLocalTimestamp() {
  const now = new Date();
  const options = {
    timeZone: CONFIG.timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  };

  const parts = new Intl.DateTimeFormat('nl-BE', options).formatToParts(now);
  const get = (type) => parts.find(p => p.type === type)?.value || '00';

  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}-${get('minute')}-${get('second')}`;
}

// Scroll naar beneden om alle lazy-loaded afbeeldingen te laden
async function autoScroll(page) {
  try {
    // Detecteer viewport hoogte voor adaptieve scroll-stap
    const viewportHeight = await page.evaluate(() => window.innerHeight);
    const scrollStep = Math.max(200, Math.floor(viewportHeight * 0.6));

    await page.evaluate(async (scrollDelay, step) => {
      await new Promise((resolve) => {
        let totalHeight = 0;
        const maxScrolls = 60;
        let scrollCount = 0;

        const timer = setInterval(() => {
          const scrollHeight = document.body.scrollHeight;
          window.scrollBy(0, step);
          totalHeight += step;
          scrollCount++;

          if (totalHeight >= scrollHeight || scrollCount >= maxScrolls) {
            clearInterval(timer);
            // Wacht 5 seconden onderaan zodat IntersectionObservers tijd hebben om te vuren
            // en afbeeldingen onderaan de pagina beginnen laden
            setTimeout(() => {
              window.scrollTo(0, 0);
              resolve();
            }, 5000);
          }
        }, scrollDelay);
      });
    }, CONFIG.scrollDelay, scrollStep);
  } catch (error) {
    // Scroll errors negeren (sommige sites redirecten tijdens scroll)
    console.log(`⚠️  Scroll interrupted: ${error.message}`);
  }
}

// Forceer laden van lazy-loaded afbeeldingen (voor sites als VRT die custom lazy loading gebruiken)
async function forceLoadLazyImages(page) {
  try {
    const forced = await page.evaluate(() => {
      let count = 0;

      // Helper: check of een src een placeholder is (base64 pixel, lege string, etc.)
      function isPlaceholder(src) {
        if (!src || src === '' || src === window.location.href || src.endsWith('/')) return true;
        if (src.startsWith('data:image/svg') || src.startsWith('data:image/gif') || src.startsWith('data:image/png')) return true;
        if (src.includes('placeholder') || src.includes('blank.') || src.includes('pixel.') || src.includes('spacer.')) return true;
        return false;
      }

      // data-src → src (inclusief gevallen waar src een placeholder is)
      document.querySelectorAll('img[data-src]').forEach(img => {
        if (isPlaceholder(img.getAttribute('src'))) {
          img.src = img.dataset.src;
          count++;
        }
      });

      // Extra lazy-load attributen: data-lazy-src, data-original, data-image
      ['data-lazy-src', 'data-original', 'data-image', 'data-hi-res-src'].forEach(attr => {
        document.querySelectorAll(`img[${attr}]`).forEach(img => {
          if (isPlaceholder(img.getAttribute('src'))) {
            img.src = img.getAttribute(attr);
            count++;
          }
        });
      });

      // data-srcset → srcset (voor img en source elementen)
      document.querySelectorAll('img[data-srcset]').forEach(img => {
        if (!img.srcset) { img.srcset = img.dataset.srcset; count++; }
      });
      document.querySelectorAll('source[data-srcset]').forEach(source => {
        if (!source.srcset) { source.srcset = source.dataset.srcset; count++; }
      });
      document.querySelectorAll('img[data-lazy-srcset]').forEach(img => {
        if (!img.srcset) { img.srcset = img.getAttribute('data-lazy-srcset'); count++; }
      });
      document.querySelectorAll('source[data-lazy-srcset]').forEach(source => {
        if (!source.srcset) { source.srcset = source.getAttribute('data-lazy-srcset'); count++; }
      });

      // Verwijder loading="lazy" om native lazy loading uit te schakelen
      document.querySelectorAll('img[loading="lazy"]').forEach(img => {
        img.loading = 'eager';
        count++;
      });

      // Verwijder decoding="async" om directe decodering te forceren
      document.querySelectorAll('img[decoding="async"]').forEach(img => {
        img.decoding = 'sync';
      });

      // VRT-specifiek: ze gebruiken vaak noscript/picture met verborgen bronnen
      document.querySelectorAll('noscript').forEach(ns => {
        const tmp = document.createElement('div');
        tmp.innerHTML = ns.textContent;
        const imgs = tmp.querySelectorAll('img');
        imgs.forEach(img => {
          if (img.src && !document.querySelector(`img[src="${CSS.escape(img.src)}"]`)) {
            const parent = ns.parentElement;
            if (parent) { parent.appendChild(img); count++; }
          }
        });
      });

      // Data-background / data-bg voor elementen met lazy CSS background-image
      document.querySelectorAll('[data-bg]').forEach(el => {
        if (!el.style.backgroundImage || el.style.backgroundImage === 'none') {
          el.style.backgroundImage = `url('${el.getAttribute('data-bg')}')`;
          count++;
        }
      });
      document.querySelectorAll('[data-background-image]').forEach(el => {
        if (!el.style.backgroundImage || el.style.backgroundImage === 'none') {
          el.style.backgroundImage = `url('${el.getAttribute('data-background-image')}')`;
          count++;
        }
      });

      // React/Next.js blur-up patronen: vervang kleine placeholder-afbeeldingen door de echte
      // Sommige React image components gebruiken een tiny base64 placeholder in src
      // en de echte URL in een data-attribuut of sibling element
      document.querySelectorAll('img').forEach(img => {
        const src = img.getAttribute('src') || '';
        // Detecteer base64 placeholder die kleiner is dan ~200 bytes (typisch voor LQIP)
        if (src.startsWith('data:image/') && src.length < 300) {
          // Zoek een echte URL in data-attributen
          for (const attr of img.attributes) {
            if (attr.name !== 'src' && attr.value && attr.value.startsWith('http') && attr.value.match(/\.(jpg|jpeg|png|webp|avif)/i)) {
              img.src = attr.value;
              count++;
              break;
            }
          }
        }
      });

      // Picture/source elementen: zorg dat alle source elementen een srcset hebben
      document.querySelectorAll('picture > source').forEach(source => {
        if (!source.srcset || source.srcset === '') {
          // Check data-attributen voor de echte srcset
          for (const attr of source.attributes) {
            if (attr.name !== 'srcset' && attr.name.includes('src') && attr.value && !attr.value.startsWith('data:')) {
              source.srcset = attr.value;
              count++;
              break;
            }
          }
        }
      });

      // Picture fallback: als de img in een <picture> niet geladen is, verwijder media-attributen
      // en wijs eerste geldige source-URL direct toe aan de img (VRT NWS, Nieuwsblad)
      document.querySelectorAll('picture').forEach(picture => {
        const img = picture.querySelector('img');
        if (!img) return;
        if (img.complete && img.naturalHeight > 0 && !isPlaceholder(img.getAttribute('src'))) return;

        // Verwijder media-attributen die niet matchen zodat sources altijd beschikbaar zijn
        picture.querySelectorAll('source[media]').forEach(source => {
          source.removeAttribute('media');
        });

        // Zoek eerste geldige URL uit source srcsets als img nog niet geladen is
        if (!img.complete || img.naturalHeight === 0 || isPlaceholder(img.getAttribute('src'))) {
          const sources = picture.querySelectorAll('source[srcset]');
          for (const source of sources) {
            const srcset = source.getAttribute('srcset');
            if (!srcset) continue;
            const firstUrl = srcset.split(',')[0].trim().split(/\s+/)[0];
            if (firstUrl && (firstUrl.startsWith('http') || firstUrl.startsWith('/'))) {
              img.src = firstUrl;
              count++;
              break;
            }
          }
        }
      });

      // DPG Media / moderne sites: content-visibility kan afbeeldingen buiten viewport blokkeren
      document.querySelectorAll('[style*="content-visibility"]').forEach(el => {
        el.style.contentVisibility = 'visible';
        count++;
      });

      // Forceer img elementen zonder src maar met srcset om te laden
      document.querySelectorAll('img:not([src])').forEach(img => {
        if (img.srcset || img.dataset.srcset) {
          // Haal eerste URL uit srcset
          const srcset = img.srcset || img.dataset.srcset;
          const firstUrl = srcset.split(',')[0].trim().split(/\s+/)[0];
          if (firstUrl && firstUrl.startsWith('http')) {
            img.src = firstUrl;
            count++;
          }
        }
      });

      // Zoek verborgen/collapsed containers met afbeeldingen en maak ze zichtbaar
      document.querySelectorAll('img').forEach(img => {
        if (!img.complete || img.naturalHeight === 0) {
          // Check of een parent element display:none of visibility:hidden heeft
          let parent = img.parentElement;
          for (let i = 0; i < 5 && parent; i++) {
            const style = window.getComputedStyle(parent);
            if (style.contentVisibility === 'auto' || style.contentVisibility === 'hidden') {
              parent.style.contentVisibility = 'visible';
              count++;
            }
            parent = parent.parentElement;
          }
        }
      });

      // Shadow DOM: zoek afbeeldingen in shadow roots (Web Components)
      function findShadowImages(root) {
        const imgs = [];
        const walk = (node) => {
          if (node.shadowRoot) {
            node.shadowRoot.querySelectorAll('img').forEach(img => imgs.push(img));
            node.shadowRoot.querySelectorAll('*').forEach(walk);
          }
        };
        root.querySelectorAll('*').forEach(walk);
        return imgs;
      }
      const shadowImgs = findShadowImages(document);
      shadowImgs.forEach(img => {
        if (isPlaceholder(img.getAttribute('src'))) {
          for (const attr of ['data-src', 'data-lazy-src', 'data-original']) {
            const val = img.getAttribute(attr);
            if (val && !isPlaceholder(val)) { img.src = val; count++; break; }
          }
        }
        if (img.loading === 'lazy') { img.loading = 'eager'; count++; }
      });

      return count;
    });
    if (forced > 0) {
      console.log(`🖼️  Force-loaded ${forced} lazy image(s)`);
    }
  } catch (error) {
    console.log(`⚠️  Force-load lazy images error: ${error.message}`);
  }
}

// Wacht tot alle afbeeldingen geladen zijn (inclusief Shadow DOM)
async function waitForImages(page) {
  try {
    await page.evaluate(async () => {
      // Verzamel alle images, inclusief die in shadow roots
      const images = Array.from(document.querySelectorAll('img'));
      const walk = (node) => {
        if (node.shadowRoot) {
          node.shadowRoot.querySelectorAll('img').forEach(img => images.push(img));
          node.shadowRoot.querySelectorAll('*').forEach(walk);
        }
      };
      document.querySelectorAll('*').forEach(walk);
      await Promise.all(
        images.map((img) => {
          // Controleer of het beeld daadwerkelijk geladen is (niet alleen complete=true met placeholder)
          if (img.complete && img.naturalHeight > 0) return Promise.resolve();
          // Afbeelding zonder src hoeft niet te wachten
          if (!img.src && !img.srcset) return Promise.resolve();
          return new Promise((resolve) => {
            img.addEventListener('load', resolve);
            img.addEventListener('error', resolve);
            // Timeout na 8 seconden per afbeelding (verhoogd voor trage CDN's)
            setTimeout(resolve, 8000);
          });
        })
      );
    });
  } catch {
    // Pagina kan al genavigeerd zijn
  }
}

// Verwijder CSS blur/filter effecten die overblijven van LQIP (Low Quality Image Placeholder) lazy loading.
// Sites als VRT NWS gebruiken een blur-up patroon: een klein, wazig beeld wordt getoond terwijl
// het volledige beeld laadt. Soms blijft de CSS filter hangen, zelfs als het beeld geladen is.
async function removeBlurEffects(page) {
  try {
    const removed = await page.evaluate(() => {
      let count = 0;

      // 1. Verwijder filter:blur() van alle elementen (img, picture, div containers, etc.)
      const allElements = document.querySelectorAll('img, picture, figure, [class*="image"], [class*="lazy"], [class*="blur"], [class*="placeholder"], [class*="progressive"], [class*="lqip"]');
      allElements.forEach(el => {
        const style = window.getComputedStyle(el);
        if (style.filter && style.filter.includes('blur')) {
          el.style.filter = 'none';
          count++;
        }
        // Check ook inline styles
        if (el.style.filter && el.style.filter.includes('blur')) {
          el.style.filter = 'none';
          count++;
        }
      });

      // 2. Verwijder blur van alle elementen met hoge z-index of position (overlay placeholders)
      document.querySelectorAll('*').forEach(el => {
        const style = window.getComputedStyle(el);
        if (style.filter && style.filter.includes('blur')) {
          el.style.filter = 'none';
          count++;
        }
      });

      // 3. Verwijder opacity:0 van img elementen (sommige lazy loaders verstoppen de echte afbeelding)
      document.querySelectorAll('img').forEach(img => {
        const style = window.getComputedStyle(img);
        if (img.complete && img.naturalWidth > 0 && parseFloat(style.opacity) < 0.1) {
          img.style.opacity = '1';
          count++;
        }
      });

      // 4. Verwijder CSS classes die blur toepassen (veelvoorkomende patronen)
      const blurClassPatterns = ['blur', 'blurred', 'is-blurred', 'lazy-blur', 'lqip', 'placeholder'];
      document.querySelectorAll('img, picture, figure, [class*="image"]').forEach(el => {
        blurClassPatterns.forEach(pattern => {
          el.classList.forEach(cls => {
            if (cls.toLowerCase().includes(pattern)) {
              el.classList.remove(cls);
              count++;
            }
          });
        });
      });

      return count;
    });

    if (removed > 0) {
      console.log(`🔮 Removed ${removed} blur/filter effect(s)`);
    }

    // 5. Voeg een CSS override toe als vangnet: verwijder alle blur filters en transitions op afbeeldingen
    await page.addStyleTag({
      content: `
        img, picture, picture > source, figure, [class*="image"], [class*="lazy"], [class*="blur"],
        [class*="placeholder"], [class*="progressive"], [class*="lqip"] {
          filter: none !important;
          -webkit-filter: none !important;
        }
        img {
          opacity: 1 !important;
          transition: none !important;
          animation: none !important;
        }
        /* Override content-visibility: auto zodat afbeeldingen buiten viewport ook renderen */
        * {
          content-visibility: visible !important;
        }
      `
    });
  } catch (error) {
    console.log(`⚠️  Remove blur effects error: ${error.message}`);
  }
}

// Scroll elke nog niet geladen afbeelding individueel in beeld om IntersectionObserver te triggeren
async function scrollImagesToLoad(page) {
  try {
    const unloadedCount = await page.evaluate(() => {
      return document.querySelectorAll('img:not([complete])').length +
        Array.from(document.querySelectorAll('img')).filter(img =>
          !img.complete || img.naturalHeight === 0
        ).length;
    });

    if (unloadedCount === 0) return;

    await page.evaluate(async () => {
      const images = Array.from(document.querySelectorAll('img'));
      const unloaded = images.filter(img => !img.complete || img.naturalHeight === 0);

      for (const img of unloaded) {
        img.scrollIntoView({ behavior: 'instant', block: 'center' });
        // Korte pauze zodat IntersectionObserver kan vuren
        await new Promise(r => setTimeout(r, 150));
      }

      // Scroll terug naar boven
      window.scrollTo(0, 0);
    });

    console.log(`🔍 Scrolled ${unloadedCount} unloaded image(s) into view`);
  } catch (error) {
    console.log(`⚠️  scrollImagesToLoad error: ${error.message}`);
  }
}

// Dispatch synthetische scroll/resize/visibility events om framework-listeners te triggeren
// die afbeeldingen laden op basis van scroll-positie of pagina-zichtbaarheid.
async function dispatchVisibilityEvents(page) {
  try {
    await page.evaluate(() => {
      // Scroll en resize events triggeren framework lazy-loaders (VRT, DPG Media)
      window.dispatchEvent(new Event('scroll', { bubbles: true }));
      window.dispatchEvent(new Event('resize', { bubbles: true }));
      window.dispatchEvent(new Event('scrollend', { bubbles: true }));
      document.dispatchEvent(new Event('scroll', { bubbles: true }));

      // Zorg dat de pagina als zichtbaar wordt beschouwd (sommige frameworks stellen
      // het laden van afbeeldingen uit tot de pagina zichtbaar is)
      try {
        Object.defineProperty(document, 'hidden', { value: false, configurable: true });
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      } catch(e) { /* properties kunnen al correct zijn */ }
      document.dispatchEvent(new Event('visibilitychange'));
    });
  } catch (error) {
    console.log(`⚠️  dispatchVisibilityEvents error: ${error.message}`);
  }
}

// Detecteer en wacht op Cloudflare "Verify you are human" challenge
async function handleCloudflareChallenge(page) {
  try {
    const isChallengePage = await page.evaluate(() => {
      const bodyText = document.body?.innerText || '';
      const title = document.title || '';
      return (
        bodyText.includes('Verify you are human') ||
        bodyText.includes('Controleer of u een mens bent') ||
        bodyText.includes('confirm you are human') ||
        bodyText.includes('Just a moment') ||
        title.includes('Just a moment') ||
        !!document.querySelector('#challenge-running') ||
        !!document.querySelector('#challenge-stage') ||
        !!document.querySelector('.cf-turnstile') ||
        !!document.querySelector('iframe[src*="challenges.cloudflare.com"]')
      );
    });

    if (!isChallengePage) return false;

    console.log(`🛡️  Cloudflare challenge detected, waiting for resolution...`);

    // Probeer de Turnstile checkbox te klikken als die er is
    try {
      const turnstileFrame = await page.$('iframe[src*="challenges.cloudflare.com"]');
      if (turnstileFrame) {
        const frame = await turnstileFrame.contentFrame();
        if (frame) {
          const checkbox = await frame.$('input[type="checkbox"]');
          if (checkbox) {
            await checkbox.click();
            console.log(`🛡️  Clicked Turnstile checkbox`);
          }
        }
      }
    } catch {
      // Frame access kan falen door cross-origin, dat is normaal
    }

    // Wacht tot de challenge-pagina verdwijnt (max 15 seconden)
    await page.waitForFunction(() => {
      const bodyText = document.body?.innerText || '';
      const title = document.title || '';
      return (
        !bodyText.includes('Verify you are human') &&
        !bodyText.includes('Controleer of u een mens bent') &&
        !bodyText.includes('confirm you are human') &&
        !title.includes('Just a moment') &&
        !document.querySelector('#challenge-running')
      );
    }, { timeout: 15000 });

    console.log(`🛡️  Cloudflare challenge passed!`);
    await new Promise(resolve => setTimeout(resolve, 2000));
    return true;
  } catch (error) {
    console.log(`⚠️  Cloudflare challenge timeout or error: ${error.message}`);
    return false;
  }
}

// Klik gericht een 'Akkoord'/accepteer-knop op de pagina, ÓÓK als die in een shadow DOM zit.
// De DPG myprivacy.dpgmedia consent-pagina is opgebouwd uit web components, waardoor de knop
// in een shadow root zit en met een gewone querySelector niet gevonden wordt (vandaar dat de
// eerdere pogingen "geen accepteer-knop gevonden" rapporteerden). Klikt NOOIT
// "Instellingen"/"Inloggen"/"Weiger". Retourneert {clicked: tekst} of {clicked: null, found: [...]}.
// Met `alleenVinden` klikt hij niet zelf, maar geeft hij het midden van de knop terug (x, y in het
// venster), zodat de aanroeper er met de muis op kan klikken — zie handleDPGPrivacyGate.
async function clickAcceptDeep(context, { alleenVinden = false } = {}) {
  return context.evaluate((alleenVinden) => {
    const acceptPatterns = [
      /^akkoord$/i, /^akkoord en sluiten$/i, /^accepteren$/i, /^accepteer$/i,
      /^alles accepteren$/i, /^alle cookies accepteren$/i, /^alles aanvaarden$/i,
      /^ik ga akkoord$/i, /^ja,? ik accepteer$/i, /^doorgaan$/i, /^accept(\s|$)/i, /^agree$/i,
    ];
    const rejectPattern = /instelling|inloggen|log in|weiger|meer opties|beheer|aanpassen|settings|manage|opties|keuze|voorkeuren/i;

    // Verzamel klikbare elementen in document + alle (open) shadow roots
    const clickables = [];
    const walk = (root) => {
      try {
        root.querySelectorAll('button, a, [role="button"], input[type="submit"], input[type="button"]').forEach(e => clickables.push(e));
        root.querySelectorAll('*').forEach(e => { if (e.shadowRoot) walk(e.shadowRoot); });
      } catch { /* sommige roots zijn niet toegankelijk */ }
    };
    walk(document);

    const isVisible = (el) => {
      const r = el.getBoundingClientRect();
      const s = window.getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0';
    };
    const labelOf = (el) => {
      const t = (el.textContent || el.value || '').trim();
      const a = (el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title'))) || '';
      return (t || a.trim());
    };

    for (const el of clickables) {
      const label = labelOf(el);
      if (!label || label.length > 40) continue;
      if (rejectPattern.test(label)) continue;
      if (acceptPatterns.some(p => p.test(label)) && isVisible(el)) {
        if (alleenVinden) {
          el.scrollIntoView({ block: 'center', inline: 'center' });
          const r = el.getBoundingClientRect();
          return { clicked: label, x: r.x + r.width / 2, y: r.y + r.height / 2 };
        }
        el.click();
        return { clicked: label };
      }
    }
    // Niets gevonden → geef de zichtbare knoplabels terug voor diagnostiek
    const found = [...new Set(clickables.filter(isVisible).map(labelOf).filter(Boolean))].slice(0, 25);
    return { clicked: null, found };
  }, alleenVinden).catch(() => ({ clicked: null, found: [] }));
}

// Dezelfde DPG-gate, maar ín de pagina in plaats van als redirect: een shadow-host zonder
// [aria-modal] die de knoppen Inloggen / Akkoord / Instellen draagt en de pagina op één
// schermhoogte vergrendelt (`body { height: 100vh }`). Gezien op de magazinetitels (Libelle,
// Linda, Margriet, Flair, Veronica Superguide), desktop én mobiel. Ook hier telt enkel een echte
// muisklik; de auto-clicker in de pagina (installConsentKiller) klikt uit script en wordt
// genegeerd. Zoekt het diepst geneste shadow-host met de gate-tekst, en daarin de knop.
// Retourneert de tekst van de aangeklikte knop, of null als er geen gate staat.
async function clickInPageGate(page) {
  const knop = await page.evaluate(() => {
    const GATE_TEXT_RE = /jouw privacy-instellingen|gebruiken cookies om informatie/i;
    const ACCEPT_RE = /^(akkoord|akkoord en sluiten|accepteren|alles accepteren|alle cookies accepteren|ik ga akkoord)$/i;
    const deepText = (root, depth = 0) => {
      if (depth > 6) return '';
      let txt = '';
      try {
        txt += root.textContent || '';
        root.querySelectorAll('*').forEach(e => { if (e.shadowRoot) txt += ' ' + deepText(e.shadowRoot, depth + 1); });
      } catch { /* niet-toegankelijke root */ }
      return txt;
    };
    const findHost = (root, depth = 0) => {
      if (depth > 6) return null;
      try {
        for (const e of root.querySelectorAll('*')) {
          if (!e.shadowRoot) continue;
          const nested = findHost(e.shadowRoot, depth + 1);
          if (nested) return nested;
          if (GATE_TEXT_RE.test(deepText(e.shadowRoot))) return e;
        }
      } catch { /* niet-toegankelijke root */ }
      return null;
    };
    const host = findHost(document);
    if (!host) return null;
    const knoppen = [];
    const walk = (root) => {
      root.querySelectorAll('button, a, [role="button"]').forEach(e => knoppen.push(e));
      root.querySelectorAll('*').forEach(e => { if (e.shadowRoot) walk(e.shadowRoot); });
    };
    walk(host.shadowRoot);
    for (const el of knoppen) {
      const label = (el.textContent || '').trim();
      if (!ACCEPT_RE.test(label)) continue;
      const s = window.getComputedStyle(el);
      let r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0 || s.display === 'none' || s.visibility === 'hidden') continue;
      if (r.bottom > window.innerHeight || r.top < 0) {
        el.scrollIntoView({ block: 'center', inline: 'center' });
        r = el.getBoundingClientRect();
      }
      return { label, x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }
    return null;
  }).catch(() => null);
  if (!knop) return null;
  // De klik kan de pagina herladen; wacht daar even op, maar niet lang als het niet gebeurt
  const navigatie = page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 4000 }).catch(() => {});
  try {
    await page.mouse.move(knop.x - 25, knop.y - 15, { steps: 4 });
    await page.mouse.click(knop.x, knop.y, { delay: 60 });
  } catch (error) {
    console.log(`⚠️  Muisklik op DPG-gate in de pagina mislukt: ${error?.message}`);
    return null;
  }
  await navigatie;
  return knop.label;
}

// Detecteer en handel DPG Media privacy gate af (redirect naar myprivacy.dpgmedia.* of iframe)
async function handleDPGPrivacyGate(page) {
  const url = page.url();

  // Case 1: Volledig geredirect naar myprivacy.dpgmedia.be of .nl consent-pagina.
  // De "Akkoord"-knop zit in een shadow DOM; met clickAcceptDeep piercen we die.
  // Bij klik navigeert de pagina via de callbackUrl terug naar de site (consent gezet).
  // De klik moet een échte muisklik zijn: sinds begin december 2026 negeert deze pagina een
  // klik uit script (`el.click()`, isTrusted=false) — er vertrekt dan geen consent-aanvraag en
  // de pagina blijft staan, waarna de opname de wazige voorvertoning achter de gate toonde
  // (HLN, Humo, RTL, NU, Libelle… op desktop). We zoeken de knop dus in de pagina en klikken
  // op zijn coördinaten via de muis van de browser.
  if (url.includes('myprivacy.dpgmedia')) {
    console.log(`🔒 DPG privacy gate redirect detected: ${url}`);
    for (let attempt = 0; attempt < 4; attempt++) {
      // Wacht tot de web components gerenderd zijn (eerste poging iets langer)
      await new Promise(resolve => setTimeout(resolve, attempt === 0 ? 2500 : 1500));
      // Start navigatie-wacht VOOR de klik (klik triggert onmiddellijk een redirect terug)
      const navigationPromise = page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 12000 }).catch(() => {});
      const result = await clickAcceptDeep(page, { alleenVinden: true });
      if (result.clicked) {
        try {
          await page.mouse.move(result.x - 25, result.y - 15, { steps: 4 });
          await page.mouse.click(result.x, result.y, { delay: 60 });
        } catch (error) {
          console.log(`⚠️  Muisklik op DPG consent mislukt: ${error?.message}`);
        }
        console.log(`🔒 Clicked DPG consent: "${result.clicked}"`);
        await navigationPromise;
        await new Promise(resolve => setTimeout(resolve, 2500));
        if (!page.url().includes('myprivacy.dpgmedia')) {
          console.log(`🔒 Terug op site na consent (${page.url().slice(0, 60)})`);
          return;
        }
        // Nog steeds op de consent-pagina → volgende poging
      } else {
        console.log(`🔒 DPG consent-knop niet gevonden (poging ${attempt + 1}); zichtbare knoppen: ${JSON.stringify(result.found)}`);
      }
    }
    return;
  }

  // Case 1b: dezelfde gate in de pagina zelf, in een shadow-host (magazinetitels)
  const inPagina = await clickInPageGate(page);
  if (inPagina) {
    console.log(`🔒 DPG-gate in de pagina aangeklikt met de muis: "${inPagina}"`);
    await new Promise(resolve => setTimeout(resolve, 2000));
    return;
  }

  // Case 2: Privacy gate als iframe op de pagina (myprivacy.dpgmedia of Sourcepoint iframe)
  for (const frame of page.frames()) {
    const frameUrl = frame.url();
    if (frameUrl.includes('myprivacy.dpgmedia') || frameUrl.includes('sourcepoint') || frameUrl.includes('sp-prod') || frameUrl.includes('privacy-mgmt.com') || frameUrl.includes('cdn.privacy-mgmt')) {
      console.log(`🔒 DPG/Sourcepoint privacy gate iframe detected: ${frameUrl.slice(0, 80)}...`);
      try {
        // Wacht tot er een knop in het iframe verschijnt (mobiel laadt trager)
        await frame.waitForSelector('button', { timeout: 5000 }).catch(() => {});
        const clicked = await clickAcceptButton(frame);
        if (clicked) {
          console.log(`🔒 Clicked DPG iframe consent: "${clicked}"`);
          await new Promise(resolve => setTimeout(resolve, 2000));
          return; // Consent gelukt, stoppen
        } else {
          console.log(`⚠️  Consent button niet gevonden in iframe: ${frameUrl.slice(0, 80)}`);
        }
      } catch (err) {
        console.log(`⚠️  Iframe consent access mislukt: ${err?.message || 'unknown error'}`);
      }
      // Niet returnen als klik mislukte — probeer andere iframes of Case 3
    }
  }

  // Case 3: Privacy gate overlay op de pagina zelf (niet via iframe/redirect)
  const hasPrivacyWall = await page.evaluate(() => {
    return !!document.querySelector('[class*="privacy-wall"], [class*="privacy-gate"], [id*="privacy-wall"], [id*="privacy-gate"], [data-testid*="privacy"]');
  }).catch(() => false);

  if (hasPrivacyWall) {
    console.log(`🔒 DPG privacy wall overlay detected`);
    const clicked = await clickAcceptButton(page);
    if (clicked) {
      console.log(`🔒 Clicked DPG overlay consent: "${clicked}"`);
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
  }
}

// Probeer consent te geven via knoppen in een blokkerende overlay voordat die overlay verwijderd wordt.
// Alleen actief als er een overlay met z-index >= 900 is die > 30% van het scherm bedekt.
// Dit voorkomt dat removeRemainingOverlays de overlay verwijdert zonder consent te geven,
// waardoor de pagina blanco blijft (zoals bij indebuurt.nl sites).
async function tryConsentBeforeRemoval(page) {
  try {
    // Stap 1: Detecteer of er een blokkerende overlay is
    const hasBlockingOverlay = await page.evaluate(() => {
      const viewportArea = window.innerWidth * window.innerHeight;
      const selectors = [
        'div[style*="z-index"]', 'div[style*="position: fixed"]', 'div[style*="position:fixed"]',
        '[class*="overlay"]', '[class*="modal"]', '[class*="popup"]', '[class*="backdrop"]',
        'iframe[style*="z-index"]',
      ];
      const els = document.querySelectorAll(selectors.join(','));
      for (const el of els) {
        const style = window.getComputedStyle(el);
        if (style.position !== 'fixed' && style.position !== 'absolute') continue;
        const z = parseInt(style.zIndex, 10);
        if (isNaN(z) || z < 900) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width * rect.height > viewportArea * 0.3) return true;
      }
      return false;
    }).catch(() => false);

    if (!hasBlockingOverlay) return; // Geen overlay → geen actie nodig

    console.log(`🔒 Blocking overlay detected, waiting for CMP to load...`);
    await new Promise(resolve => setTimeout(resolve, 3000));

    // Stap 2: Probeer dismissPopups opnieuw (CMP iframe kan nu geladen zijn)
    await dismissPopups(page);

    // Check of overlay nog steeds aanwezig is na dismissPopups
    const stillBlocked = await page.evaluate(() => {
      const viewportArea = window.innerWidth * window.innerHeight;
      const selectors = [
        'div[style*="z-index"]', 'div[style*="position: fixed"]', 'div[style*="position:fixed"]',
        '[class*="overlay"]', '[class*="modal"]', '[class*="popup"]', '[class*="backdrop"]',
        'iframe[style*="z-index"]',
      ];
      const els = document.querySelectorAll(selectors.join(','));
      for (const el of els) {
        const style = window.getComputedStyle(el);
        if (style.position !== 'fixed' && style.position !== 'absolute') continue;
        const z = parseInt(style.zIndex, 10);
        if (isNaN(z) || z < 900) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width * rect.height > viewportArea * 0.3) return true;
      }
      return false;
    }).catch(() => false);

    if (!stillBlocked) {
      console.log(`🔒 Overlay dismissed via consent button`);
      return;
    }

    // Stap 3: Probeer accept-knoppen in waarschijnlijke consent-iframes (ad-iframes overslaan)
    for (const frame of page.frames()) {
      if (!isPotentialConsentFrame(frame, page.mainFrame())) continue;
      try {
        const clicked = await clickAcceptButton(frame);
        if (clicked) {
          console.log(`🔒 Clicked consent in iframe: "${clicked}"`);
          await new Promise(resolve => setTimeout(resolve, 2000));
          return;
        }
      } catch {
        // Cross-origin iframe, negeren
      }
    }

    // Stap 4: Zoek accept-knoppen binnen de overlay zelf (bredere tekstpatronen)
    const clickedInOverlay = await page.evaluate(() => {
      const acceptPatterns = [
        /akkoord/i, /accepteren/i, /accept/i, /agree/i, /toestaan/i,
        /alle cookies/i, /consent/i, /ga verder/i, /doorgaan/i,
        /i understand/i, /got it/i, /continue/i, /^ok$/i,
      ];
      // Een link naar een andere pagina is nooit een consentknop, maar een teaser:
      // de video "Akkoord met links over belastingplan" op NU.nl (nov 2026) werd zo
      // aangeklikt, en dan fotografeerden we de videopagina in plaats van de homepage.
      const gaatWeg = (el) => {
        if (location.hostname.includes('myprivacy')) return false;
        const a = el.closest('a[href]');
        const href = a ? a.getAttribute('href') || '' : '';
        return !!a && href !== '' && !href.startsWith('#') && !/^javascript:/i.test(href);
      };
      const buttons = [...document.querySelectorAll('button, a, [role="button"], input[type="submit"]')];
      for (const btn of buttons) {
        const text = (btn.textContent || btn.value || '').trim();
        if (text.length > 50 || text.length === 0) continue; // Skip lange teksten en lege knoppen
        if (gaatWeg(btn)) continue;
        if (acceptPatterns.some(p => p.test(text))) {
          const rect = btn.getBoundingClientRect();
          const style = window.getComputedStyle(btn);
          if (rect.width > 0 && rect.height > 0 &&
              style.display !== 'none' && style.visibility !== 'hidden') {
            btn.click();
            return text;
          }
        }
      }
      return null;
    }).catch(() => null);

    if (clickedInOverlay) {
      console.log(`🔒 Clicked consent button: "${clickedInOverlay}"`);
      await new Promise(resolve => setTimeout(resolve, 2000));
      return;
    }

    // Stap 5: Probeer TCF API als laatste redmiddel (zonder tcString vereiste)
    const tcfResult = await page.evaluate(() => {
      if (typeof window.__tcfapi === 'function') {
        return new Promise(resolve => {
          // Probeer postCustomConsent direct — niet wachten op tcString
          // (op mobiel kan TCF API beschikbaar zijn maar nog niet geïnitialiseerd)
          try {
            window.__tcfapi('postCustomConsent', 2,
              () => resolve('tcf-postCustomConsent'),
              [1,2,3,4,5,6,7,8,9,10], // Standard TCF purposes
              [], []
            );
          } catch {
            resolve(null);
          }

          // Fallback: probeer Sourcepoint-specifieke API
          try {
            if (window._sp_ && window._sp_.executeMessaging) {
              window._sp_.executeMessaging();
              resolve('sp-executeMessaging');
            }
          } catch { /* negeren */ }

          // Timeout na 3s
          setTimeout(() => resolve(null), 3000);
        });
      }
      return null;
    }).catch(() => null);

    if (tcfResult) {
      console.log(`🔒 Granted consent via TCF API: ${tcfResult}`);
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
  } catch (error) {
    console.log(`⚠️  tryConsentBeforeRemoval error: ${error.message}`);
  }
}

// Verwijder hardnekkige overlays/modals/popups uit de DOM (laatste redmiddel voor schone screenshots)
async function removeRemainingOverlays(page) {
  try {
    const removed = await page.evaluate(() => {
      const removedElements = [];

      // 0. DPG consent-gate-modals EERST accepteren i.p.v. verwijderen. Verwijderen triggert
      // DPG's re-render (de gate komt terug, soms in een andere vorm, net vóór de screenshot —
      // gezien op De Morgen mobiel). De gate-inhoud zit in een shadow root, dus deepText/deep-walk.
      const deepText = (root, depth = 0) => {
        if (depth > 6) return '';
        let t = '';
        try {
          t += root.textContent || '';
          root.querySelectorAll('*').forEach(e => { if (e.shadowRoot) t += ' ' + deepText(e.shadowRoot, depth + 1); });
        } catch { /* niet-toegankelijk */ }
        return t;
      };
      const deepClickAccept = (root, depth = 0) => {
        if (depth > 6) return false;
        try {
          for (const el of root.querySelectorAll('button, a, [role="button"], input[type="submit"], input[type="button"]')) {
            const label = ((el.textContent || el.value || '').trim() || (el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title'))) || '').trim();
            if (!label || label.length > 40) continue;
            if (/instelling|inloggen|log in|weiger|meer opties|beheer|aanpassen|voorkeuren/i.test(label)) continue;
            if (!/^(akkoord|akkoord en sluiten|accepteren|alles accepteren|alle cookies accepteren|ik ga akkoord)$/i.test(label)) continue;
            const r = el.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) { el.click(); return true; }
          }
          for (const e of root.querySelectorAll('*')) {
            if (e.shadowRoot && deepClickAccept(e.shadowRoot, depth + 1)) return true;
          }
        } catch { /* niet-toegankelijk */ }
        return false;
      };
      const gateModals = new Set();
      for (const modal of document.querySelectorAll('[aria-modal="true"], dialog, [role="dialog"]')) {
        if (/jouw privacy-instellingen|gebruiken cookies om informatie/i.test(deepText(modal))) {
          gateModals.add(modal);
          if (deepClickAccept(modal)) removedElements.push('consent-modal geaccepteerd (Akkoord)');
        }
      }

      // 1. Sluit open <dialog> elementen
      document.querySelectorAll('dialog[open]').forEach(d => {
        if (gateModals.has(d)) return; // consent-gate: geklikt, niet sluiten/verwijderen
        d.close();
        removedElements.push('dialog');
      });

      // 2. Verwijder bekende popup/overlay containers
      const overlaySelectors = [
        // Sourcepoint consent containers
        'div[id^="sp_message_container"]',
        'div[class*="sp_message"]',
        '.message-overlay',
        // DPG Media specifieke overlays
        '[class*="privacy-gate"]',
        '[class*="privacy-wall"]',
        '[id*="privacy-gate"]',
        '[id*="privacy-wall"]',
        // Notificatie/abonnement prompts
        '[class*="notification-prompt"]',
        '[class*="push-notification"]',
        '[class*="newsletter-popup"]',
        '[class*="subscribe-popup"]',
        // Login/registratie walls
        '[class*="regwall"]',
        '[class*="loginwall"]',
        '[class*="paywall-overlay"]',
        // App promotie banners
        '[class*="smart-banner"]',
        '[class*="app-banner"]',
        '[class*="app-promotion"]',
        // Generieke modal/popup patronen
        '[aria-modal="true"]',
        '[role="dialog"]',
        '[class*="consent-overlay"]',
        '[class*="cookie-wall"]',
        '[id*="consent-overlay"]',
      ];

      for (const selector of overlaySelectors) {
        document.querySelectorAll(selector).forEach(el => {
          if (gateModals.has(el)) return; // consent-gate: geklikt, niet verwijderen (voorkomt re-render)
          el.remove();
          removedElements.push(selector);
        });
      }

      // 3. Verwijder fixed/absolute overlays die het scherm bedekken (gericht zoeken, niet alle elementen)
      const overlayTagsAndSelectors = [
        'div[style*="z-index"]',
        'div[style*="position: fixed"]',
        'div[style*="position:fixed"]',
        'section[style*="z-index"]',
        'aside[style*="position: fixed"]',
        'aside[style*="position:fixed"]',
        'iframe[style*="z-index"]',
        '[class*="overlay"]',
        '[class*="modal"]',
        '[class*="popup"]',
        '[class*="backdrop"]',
        '[class*="curtain"]',
      ];
      const candidates = document.querySelectorAll(overlayTagsAndSelectors.join(','));
      const viewportArea = window.innerWidth * window.innerHeight;
      for (const el of candidates) {
        // Consent-gates (geklikt in stap 0) niet verwijderen — dat triggert DPG's re-render
        if (gateModals.has(el) || [...gateModals].some(g => el.contains(g) || g.contains(el))) continue;
        const style = window.getComputedStyle(el);
        const pos = style.position;
        if (pos !== 'fixed' && pos !== 'absolute') continue;
        const zIndex = parseInt(style.zIndex, 10);
        if (isNaN(zIndex) || zIndex < 900) continue;
        const rect = el.getBoundingClientRect();
        const elArea = rect.width * rect.height;
        if (elArea > viewportArea * 0.3) {
          el.remove();
          removedElements.push(`z-index:${zIndex} (${Math.round(elArea / viewportArea * 100)}% viewport)`);
        }
      }

      // 4. Herstel scrolling op body/html (vaak geblokkeerd door modals)
      document.documentElement.style.overflow = '';
      document.body.style.overflow = '';
      document.documentElement.style.position = '';
      document.body.style.position = '';
      // Verwijder ook overflow:hidden classes die DPG sites vaak toevoegen. `sp-message-open` is
      // Sourcepoints eigen lock (`.sp-message-open body { position: fixed !important }`, VRT/Sporza):
      // blijft die staan, dan is de pagina maar één scherm hoog en knipt de full-page screenshot af.
      document.documentElement.classList.remove('has-overlay', 'modal-open', 'no-scroll', 'overflow-hidden', 'sp-message-open');
      document.body.classList.remove('has-overlay', 'modal-open', 'no-scroll', 'overflow-hidden');

      return removedElements;
    });

    if (removed.length > 0) {
      console.log(`🧹 Removed ${removed.length} overlay(s): ${removed.join(', ')}`);
    }
  } catch (error) {
    console.log(`⚠️  Overlay removal error: ${error.message}`);
  }
}

// Laatste, gerichte afhandeling van een hardnekkige consent/privacy gate vlak vóór de screenshot.
// Pakt specifiek de DPG/Sourcepoint CMP ("Jouw privacy-instellingen" met een "Akkoord"-knop) aan:
// 1) detecteer of de gate (nog) zichtbaar is (tekst, Sourcepoint-container of consent-iframe);
// 2) klik ALLEEN de expliciete accepteer-knop (nooit "Instellingen"/"Inloggen") in álle frames;
// 3) als de gate blijft staan: verwijder de gate-overlay/iframe zodat hij niet in beeld komt.
// De functie is een no-op op sites zonder gate, dus veilig voor alle andere sites.
async function dismissConsentGate(page) {
  // Is er nog een ÉCHTE DPG/Sourcepoint privacy gate zichtbaar?
  // Bewust eng gehouden: alleen de myprivacy-redirect, de letterlijke DPG-gate-tekst of een
  // Sourcepoint-container. NIET matchen op generieke "consent"/"cmp" iframes, want bijna elke
  // nieuwssite (bv. Nieuwsblad met Didomi + ad-iframes) heeft die — dat zou deze (relatief dure)
  // functie onnodig laten draaien terwijl de consent al is afgehandeld.
  const gateVisible = async () => {
    if (page.url().includes('myprivacy.dpgmedia')) return true; // nog op de DPG consent-pagina
    return page.evaluate(() => {
      const txt = document.body?.innerText || '';
      if (/jouw privacy-instellingen/i.test(txt)) return true;
      if (document.querySelector('[id^="sp_message_container"], iframe[id^="sp_message_iframe"]')) return true;
      // DM/Humo: gate-modal met inhoud in een shadow root — body.innerText ziet die tekst niet,
      // dus per (zeldzame) modal-host de shadow-tekst checken.
      const deepText = (root, depth = 0) => {
        if (depth > 6) return '';
        let t = '';
        try {
          t += root.textContent || '';
          root.querySelectorAll('*').forEach(e => { if (e.shadowRoot) t += ' ' + deepText(e.shadowRoot, depth + 1); });
        } catch { /* niet-toegankelijk */ }
        return t;
      };
      for (const modal of document.querySelectorAll('[aria-modal="true"], dialog, [role="dialog"]')) {
        if (/jouw privacy-instellingen|gebruiken cookies om informatie/i.test(deepText(modal))) return true;
      }
      return false;
    }).catch(() => false);
  };

  if (!(await gateVisible())) return; // geen gate → niets doen (no-op op de meeste sites)

  // Accepteer de gate. Drie methodes, in volgorde van voorkeur:
  //  1. clickAcceptDeep(page)       — shadow-DOM traversal (DPG myprivacy-redirect)
  //  2. clickAcceptInGateFrames(page) — Sourcepoint-iframe (DPG desktop paygate in iframe)
  //  3. clickAcceptButton(page)     — native Puppeteer click (CDP pointer events; Sourcepoint vereist
  //                                   soms echte pointer events i.p.v. synthetische JS el.click())
  for (let round = 0; round < 3; round++) {
    const navP = page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 8000 }).catch(() => {});
    const deep = await clickAcceptDeep(page);
    let clicked = !!deep.clicked;
    if (deep.clicked) {
      console.log(`🔒 Consent gate "Akkoord" geklikt (shadow): "${deep.clicked}"`);
      await navP;
    }
    if (!clicked) {
      const framed = await clickAcceptInGateFrames(page);
      if (framed) { clicked = true; console.log(`🔒 Consent gate "Accepteren" geklikt (iframe): "${framed}"`); }
    }
    if (!clicked) {
      const native = await clickAcceptButton(page);
      if (native) { clicked = true; console.log(`🔒 Consent gate geklikt (native Puppeteer): "${native}"`); }
    }
    if (!clicked) console.log(`🔒 Consent gate geen accepteer-knop gevonden (ronde ${round + 1})`);
    await new Promise(r => setTimeout(r, clicked ? 2000 : 800));
    if (!(await gateVisible())) { if (clicked) console.log(`🔒 Consent gate verdwenen na accepteren`); return; }
  }

  // Laatste redmiddel: verwijder de gate-overlay/iframe zodat hij niet in de screenshot staat
  const removed = await page.evaluate(() => {
    let n = 0;
    // 1) Sourcepoint / message containers
    document.querySelectorAll('[id^="sp_message_container"], [id^="sp_message_iframe"], [class*="message-container"]').forEach(e => { e.remove(); n++; });
    // 2) Consent-iframes op basis van src
    document.querySelectorAll('iframe').forEach(f => {
      if (/sp-prod|sourcepoint|privacy-mgmt|myprivacy\.dpgmedia|consent|cmp\./i.test(f.src || '')) {
        const container = f.closest('div[style*="position"], div[class*="overlay"], div[class*="modal"], div[class*="gate"]') || f;
        container.remove(); n++;
      }
    });
    // 3) Main-DOM modal: vind de "privacy-instellingen"-knoppen en verwijder hun overlay-voorouder
    const accept = [...document.querySelectorAll('button, [role="button"]')].find(b => /^akkoord$/i.test((b.textContent || '').trim()));
    if (accept) {
      let el = accept;
      for (let i = 0; i < 12 && el && el !== document.body; i++) {
        const s = window.getComputedStyle(el);
        const r = el.getBoundingClientRect();
        if ((s.position === 'fixed' || s.position === 'absolute') && r.width > 200 && r.height > 150) { el.remove(); n++; break; }
        el = el.parentElement;
      }
    }
    // Herstel scrollen dat de gate vaak blokkeert
    document.documentElement.style.overflow = '';
    document.body.style.overflow = '';
    document.documentElement.classList.remove('has-overlay', 'modal-open', 'no-scroll', 'overflow-hidden', 'sp-message-open');
    document.body.classList.remove('has-overlay', 'modal-open', 'no-scroll', 'overflow-hidden');
    return n;
  }).catch(() => 0);
  if (removed > 0) console.log(`🔒 Consent gate verwijderd als laatste redmiddel (${removed} element(en))`);
}

// Frames die mogelijk een consent/CMP bevatten (herkenning op URL). Ad-/tracking-iframes
// (DoubleClick, googlesyndication, …) matchen niet, zodat we niet elke — vaak tientallen —
// ad-iframe hoeven te doorzoeken met clickAcceptButton. Dat was de hoofdoorzaak van de trage
// captures op ad-zware sites (Nieuwsblad, GvA). about:blank/lege frames houden we wél aan,
// want sommige CMP's renderen via srcdoc zonder herkenbare URL.
const CONSENT_FRAME_RE = /didomi|sourcepoint|sp-prod|sp_message|privacy-mgmt|onetrust|cookiebot|cookielaw|consensu|usercentrics|trustarc|quantcast|fundingchoices|myprivacy\.dpgmedia|cdn\.privacy|consent|cmp/i;

// Bepaalt of een frame de moeite waard is om op consent-knoppen te doorzoeken.
// Alleen frames met een herkenbare CMP-URL. (DPG's gate is een hoofd-document, niet een frame,
// en wordt door handleDPGPrivacyGate afgehandeld; about:blank ad-frames slaan we over voor snelheid.)
function isPotentialConsentFrame(frame, mainFrame) {
  if (frame === mainFrame) return false;
  return CONSENT_FRAME_RE.test(frame.url() || '');
}

// Klik "Accepteren" in een (Sourcepoint) consent-iframe. Alleen bedoeld om aangeroepen te worden
// als er ÉCHT een DPG/Sourcepoint-gate zichtbaar is (zie dismissConsentGate → gateVisible). Dan is
// het veilig om naast de CMP-URL-frames óók about:blank/lege frames te doorzoeken: Sourcepoint
// rendert de paygate-knop soms in een srcdoc/about:blank iframe. Buiten een actieve gate zou dit de
// (vele) ad-iframes raken, dus dáár gebruiken we het strengere isPotentialConsentFrame. Retourneert
// de tekst van de geklikte knop, of null.
async function clickAcceptInGateFrames(page) {
  for (const frame of page.frames()) {
    if (frame === page.mainFrame()) continue;
    const u = frame.url() || '';
    if (u !== '' && u !== 'about:blank' && !CONSENT_FRAME_RE.test(u)) continue;
    try {
      const clicked = await clickAcceptButton(frame);
      if (clicked) return clicked;
    } catch { /* frame verdwenen / cross-origin — volgende proberen */ }
  }
  return null;
}

// Installeer een PERMANENTE CSS-regel die de Sourcepoint/DPG consent-gate verbergt, geïnjecteerd op
// document-start (evaluateOnNewDocument) zodat hij actief is voordat de CMP iets rendert.
//
// Waarom verbergen i.p.v. verwijderen? Sourcepoint heeft een watchdog die de modal opnieuw injecteert
// zodra je het element uit de DOM haalt (dat is waarom een one-shot removal vlak vóór de screenshot
// faalde — de modal kwam terug). Door het element met `display:none` te verbergen blijft het in de DOM,
// dus de watchdog is tevreden en her-injecteert niet — terwijl het visueel volledig weg is. Volledig
// race-vrij: er zit geen async-stap tussen het verbergen en de screenshot.
//
// De content van DPG-sites laadt gewoon achter de gate, dus verbergen volstaat (geen consent nodig om
// de pagina te tonen). De normale "Akkoord"-klik-flow blijft bestaan voor échte consent waar dat kan.
// Selector voor de Sourcepoint/DPG consent-gate (in beide helpers hieronder gebruikt).
const GATE_KILL_SELECTOR = [
  'div[id^="sp_message_container"]',          // Sourcepoint first-layer message (DPG paygate)
  'iframe[id^="sp_message_iframe"]',          // Sourcepoint message-iframe (op id)
  'iframe[src*="privacy-mgmt"]',              // Sourcepoint message-iframe (op src, id-onafhankelijk)
  'iframe[src*="sourcepoint"]',
  'iframe[src*="myprivacy.dpgmedia"]',        // DPG myprivacy gate als iframe
  '[class*="sp_veil"]',                       // Sourcepoint achtergrond-veil/backdrop
  '[class*="message-overlay"]',
].join(', ');

async function installConsentKiller(page) {
  await page.evaluateOnNewDocument((SEL) => {
    // 1) Stylesheet-regel als eerste verdediging (vangt de meeste gevallen).
    const CSS = SEL + '{display:none!important;visibility:hidden!important;opacity:0!important;pointer-events:none!important;}';
    const ensureStyle = () => {
      let s = document.getElementById('__dpg_gate_killer');
      if (!s) { s = document.createElement('style'); s.id = '__dpg_gate_killer'; s.textContent = CSS; }
      if (!s.isConnected) (document.head || document.documentElement).appendChild(s);
    };
    // 2) Inline !important op het element zelf — verslaat ÉLKE stylesheet-specificiteit, óók
    //    Sourcepoint's eigen `#sp_message_container_x { ... !important }`. We VERWIJDEREN niets:
    //    de CMP-watchdog let op DOM-aanwezigheid, dus verbergen i.p.v. verwijderen voorkomt
    //    her-injectie (precies waarom de eerdere removal-aanpak faalde). De guard (display !== none)
    //    voorkomt een mutation-lus.
    const applyHide = (el) => {
      el.style.setProperty('display', 'none', 'important');
      el.style.setProperty('visibility', 'hidden', 'important');
      el.style.setProperty('opacity', '0', 'important');
      el.style.setProperty('pointer-events', 'none', 'important');
    };
    // Per-element attribuut-observer: als Sourcepoint ná ons zijn eigen inline-stijl schrijft om de
    // gate weer te tonen, draaien we dat onmiddellijk terug. Scoped op het gate-element zelf, dus
    // goedkoop (geen subtree-brede attribuut-observatie).
    const guard = (el) => {
      if (el.__dpgGuarded) return;
      el.__dpgGuarded = true;
      try {
        new MutationObserver(() => {
          if (el.style.getPropertyValue('display') !== 'none') applyHide(el);
        }).observe(el, { attributes: true, attributeFilter: ['style', 'class'] });
      } catch { /* el kan al weg zijn */ }
    };
    const hideInline = () => {
      document.querySelectorAll(SEL).forEach(el => {
        if (el.style.getPropertyValue('display') !== 'none') applyHide(el);
        guard(el);
      });
    };
    const run = () => { ensureStyle(); hideInline(); };
    run();
    // MutationObserver (childList) verbergt gates die later/asynchroon (her)verschijnen. De callback
    // krijgt gebatchte mutaties, dus hij draait per microtask-batch — goedkoop genoeg voor ad-zware sites.
    try {
      new MutationObserver(run).observe(document.documentElement, { childList: true, subtree: true });
    } catch { /* documentElement nog niet beschikbaar — DOMContentLoaded vangt het op */ }
    document.addEventListener('DOMContentLoaded', run, { once: true });

    // 3) In-page auto-clicker voor de DPG privacy gate (De Morgen, Humo). Deze gate gebruikt GEEN
    //    Sourcepoint-markup (CSS-hide hierboven mist hem) en verschijnt vaak pas NA alle consent-passes
    //    van de Node-pipeline. Omdat dit script permanent in de pagina leeft, klikt het "Akkoord" op
    //    het moment dat de gate verschijnt — ongeacht de timing. Draait ook in iframes en op de
    //    myprivacy.dpgmedia-redirectpagina (evaluateOnNewDocument geldt voor alle frames/navigaties).
    const ACCEPT_RE = /^(akkoord|akkoord en sluiten|accepteren|alles accepteren|alle cookies accepteren|ik ga akkoord)$/i;
    const REJECT_RE = /instelling|inloggen|log in|weiger|meer opties|beheer|aanpassen|voorkeuren/i;
    const deepClickAccept = (root) => {
      const clickables = [];
      const walk = (r) => {
        try {
          r.querySelectorAll('button, a, [role="button"], input[type="submit"], input[type="button"]').forEach(e => clickables.push(e));
          r.querySelectorAll('*').forEach(e => { if (e.shadowRoot) walk(e.shadowRoot); });
        } catch { /* niet-toegankelijke root */ }
      };
      walk(root);
      for (const el of clickables) {
        const label = ((el.textContent || el.value || '').trim() || (el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title'))) || '').trim();
        if (!label || label.length > 40 || REJECT_RE.test(label) || !ACCEPT_RE.test(label)) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) { el.click(); return true; }
      }
      return false;
    };
    // Tekst van een element INCLUSIEF shadow roots. Nodig omdat de DM/Humo-gate een
    // aria-modal-host is met de volledige inhoud (titel + knoppen) in een shadow root:
    // gewone textContent ziet die tekst niet.
    const deepText = (root, depth = 0) => {
      if (depth > 6) return '';
      let txt = '';
      try {
        txt += root.textContent || '';
        root.querySelectorAll('*').forEach(e => { if (e.shadowRoot) txt += ' ' + deepText(e.shadowRoot, depth + 1); });
      } catch { /* niet-toegankelijke root */ }
      return txt;
    };
    const GATE_TEXT_RE = /jouw privacy-instellingen|gebruiken cookies om informatie/i;
    let lastClickScan = 0;
    const scanForGate = () => {
      const now = Date.now();
      if (now - lastClickScan < 1500) return; // throttle: deep-walk is duur op grote pagina's
      lastClickScan = now;
      // Op de myprivacy-redirectpagina: altijd proberen (pagina is klein, volledig web components)
      if (location.hostname.includes('myprivacy')) { deepClickAccept(document); return; }
      // Inline gate: herkenbaar aan DPG-gate-markup of de letterlijke gate-titel in het document
      const gateEl = document.querySelector('[data-testid*="privacy-gate"], [class*="privacy-gate"], [id*="privacy-gate"], [class*="privacy-wall"]');
      if (gateEl) { deepClickAccept(gateEl); return; }
      // DM/Humo: de gate is een [aria-modal]-host met inhoud in een shadow root. Per modal-host
      // (zeldzaam element, dus goedkoop) de shadow-tekst checken en alleen bij gate-tekst klikken —
      // zo klikken we nooit in nieuwsbrief- of andere modals.
      for (const modal of document.querySelectorAll('[aria-modal="true"], dialog, [role="dialog"]')) {
        if (GATE_TEXT_RE.test(deepText(modal))) { if (deepClickAccept(modal)) return; }
      }
      // Algemeen vangnet: sommige sites (HLN) renderen de gate in een shadow-host die geen
      // [aria-modal]/[role="dialog"] heeft. Zoek het diepst-geneste shadow-host element waarvan
      // de inhoud de gate-tekst bevat (diepste match wint, zodat we niet de hele app-shell pakken).
      const findDeepestGateHost = (root, depth = 0) => {
        if (depth > 6) return null;
        let result = null;
        try {
          root.querySelectorAll('*').forEach(e => {
            if (result) return;
            if (e.shadowRoot) {
              const nested = findDeepestGateHost(e.shadowRoot, depth + 1);
              if (nested) { result = nested; return; }
              if (GATE_TEXT_RE.test(deepText(e.shadowRoot))) result = e;
            }
          });
        } catch { /* niet-toegankelijke root */ }
        return result;
      };
      const gateHost = findDeepestGateHost(document);
      if (gateHost) { if (deepClickAccept(gateHost)) return; }
      if (document.body && /jouw privacy-instellingen/i.test(document.body.textContent || '')) {
        deepClickAccept(document);
      }
    };
    const scheduleScan = (() => {
      let pending = false;
      return () => {
        if (pending) return;
        pending = true;
        setTimeout(() => { pending = false; scanForGate(); }, 400);
      };
    })();
    try {
      new MutationObserver(scheduleScan).observe(document.documentElement, { childList: true, subtree: true });
    } catch { /* zie boven */ }
    document.addEventListener('DOMContentLoaded', scheduleScan, { once: true });
  }, GATE_KILL_SELECTOR);
}

// Laatste synchrone garantie vlak vóór page.screenshot(): verberg ALLE modals/overlays.
// Op screenshot-moment is élke modal ongewenst (doel = de site vastleggen), dus geen tekst-check:
// dat dekt ook lege modal-shells waarvan de shadow-inhoud (DPG-gate op De Morgen) nog aan het
// renderen is — de oorzaak van de run-tot-run flakiness. Verbergen i.p.v. verwijderen, om
// re-injectie door CMP-watchdogs te vermijden. Retourneert wat verborgen werd (voor de log).
async function scrubGateBeforeShot(page) {
  const hidden = await page.evaluate((SEL) => {
    const report = [];
    const hide = (el, label) => {
      if (el.style.getPropertyValue('display') === 'none') return;
      el.style.setProperty('display', 'none', 'important');
      el.style.setProperty('visibility', 'hidden', 'important');
      el.style.setProperty('opacity', '0', 'important');
      el.style.setProperty('pointer-events', 'none', 'important');
      if (label) report.push(label);
    };
    const hideWithBackdrop = (modal, label) => {
      hide(modal, label);
      // Verberg ook de fixed/absolute voorouder die als backdrop/dim-laag fungeert
      let el = modal.parentElement;
      for (let i = 0; i < 8 && el && el !== document.body; i++) {
        const s = window.getComputedStyle(el);
        if (s.position === 'fixed' || s.position === 'absolute') { hide(el, null); break; }
        el = el.parentElement;
      }
    };
    document.querySelectorAll(SEL).forEach(el => hide(el, 'sourcepoint'));
    document.querySelectorAll('[data-testid*="privacy-gate"], [class*="privacy-gate"], [id*="privacy-gate"], [class*="privacy-wall"]').forEach(el => hide(el, 'privacy-gate'));
    // Alle modal-hosts, ongeacht inhoud (incl. lege shells/shadow-varianten van de DPG-gate)
    document.querySelectorAll('[aria-modal="true"], dialog[open], [role="dialog"]').forEach(el => {
      hideWithBackdrop(el, `modal<${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}.${(el.className || '').toString().slice(0, 40)}>`);
    });
    // Algemeen vangnet: gate gerenderd in een shadow-host zonder [aria-modal]/[role="dialog"]
    // (gezien op HLN). Zoek het diepst-geneste shadow-host met de gate-tekst (deepste match wint,
    // zodat we niet de hele app-shell verbergen) en verberg die + zijn fixed/absolute voorouder.
    const GATE_TEXT_RE_SCRUB = /jouw privacy-instellingen|gebruiken cookies om informatie/i;
    const deepTextScrub = (root, depth = 0) => {
      if (depth > 6) return '';
      let txt = '';
      try {
        txt += root.textContent || '';
        root.querySelectorAll('*').forEach(e => { if (e.shadowRoot) txt += ' ' + deepTextScrub(e.shadowRoot, depth + 1); });
      } catch { /* niet-toegankelijke root */ }
      return txt;
    };
    const findDeepestGateHost = (root, depth = 0) => {
      if (depth > 6) return null;
      let result = null;
      try {
        root.querySelectorAll('*').forEach(e => {
          if (result) return;
          if (e.shadowRoot) {
            const nested = findDeepestGateHost(e.shadowRoot, depth + 1);
            if (nested) { result = nested; return; }
            if (GATE_TEXT_RE_SCRUB.test(deepTextScrub(e.shadowRoot))) result = e;
          }
        });
      } catch { /* niet-toegankelijke root */ }
      return result;
    };
    const gateShadowHost = findDeepestGateHost(document);
    if (gateShadowHost) {
      hideWithBackdrop(gateShadowHost, `gate-shadow-host<${gateShadowHost.tagName.toLowerCase()}${gateShadowHost.id ? '#' + gateShadowHost.id : ''}>`);
    }
    // Vangnet voor een INLINE gerenderde gate (geen modal): zoek de gate-titel in headings,
    // ook binnen shadow roots, en verberg de licht-DOM-host + overlay-voorouder.
    const GATE_RE = /jouw privacy-instellingen/i;
    const findGateHost = (root, host, depth = 0) => {
      if (depth > 6) return null;
      try {
        for (const h of root.querySelectorAll('h1, h2, h3, h4, strong, b')) {
          if (GATE_RE.test(h.textContent || '')) return host || h;
        }
        for (const e of root.querySelectorAll('*')) {
          if (e.shadowRoot) {
            const found = findGateHost(e.shadowRoot, host || e, depth + 1);
            if (found) return found;
          }
        }
      } catch { /* niet-toegankelijk */ }
      return null;
    };
    const gateEl = findGateHost(document, null);
    if (gateEl) {
      let el = gateEl;
      for (let i = 0; i < 12 && el && el !== document.body; i++) {
        const s = window.getComputedStyle(el);
        const r = el.getBoundingClientRect();
        if ((s.position === 'fixed' || s.position === 'absolute') && r.width > 200 && r.height > 150) { hideWithBackdrop(el, 'gate-via-heading'); break; }
        // Shadow-host van de gate: ook zonder fixed-positie verbergen (inline variant op mobiel)
        if (i === 11 || el.parentElement === document.body) { hide(gateEl === el ? el : gateEl, 'gate-host-inline'); break; }
        el = el.parentElement;
      }
    }
    // Promobalken die onderaan het scherm vastgeplakt zijn (DPG "temptation-module" van pexi,
    // bv. de Black Friday-balk SUBSCRIBE_BLACKFRIDAY_PAGE_BOTTOM_AD/_HL). Een fixed element
    // landt in een full-page screenshot midden in de pagina en dekt daar artikels af.
    // Enkel de fixed varianten: de inline temptation-modules (knop "Abonneren" in de kop) blijven.
    document.querySelectorAll('[data-pexi-template], [data-module="temptation-module"]').forEach(el => {
      const s = window.getComputedStyle(el);
      if (s.position === 'fixed' || s.position === 'sticky') {
        hide(el, `promo<${el.getAttribute('data-pexi-template') || el.getAttribute('data-tm-third-party-template') || 'temptation-module'}>`);
      }
    });
    // Algemeen vangnet: een fixed balk die aan de onderrand van het venster hangt (promo,
    // app-banner, nieuwsbrief). Bovenaan vastgezette koppen blijven staan — die horen bij de site
    // en komen in een opname vanaf y=0 gewoon bovenaan terecht.
    const vh = window.innerHeight;
    for (const el of document.querySelectorAll('body *')) {
      const s = window.getComputedStyle(el);
      if (s.position !== 'fixed' || s.display === 'none' || s.visibility === 'hidden') continue;
      const r = el.getBoundingClientRect();
      if (r.width < 200 || r.height < 40) continue;
      if (r.bottom < vh - 4 || r.bottom > vh + 4) continue; // niet aan de onderrand
      if (r.top < vh * 0.4) continue;                         // te hoog: geen balk maar een paneel/menu
      hide(el, `onderbalk<${el.tagName.toLowerCase()}.${(el.className || '').toString().slice(0, 40)}>`);
    }
    // Herstel scroll-lock die de gate soms instelt
    document.documentElement.style.overflow = '';
    document.body.style.overflow = '';
    document.documentElement.classList.remove('has-overlay', 'modal-open', 'no-scroll', 'overflow-hidden', 'sp-message-open');
    document.body.classList.remove('has-overlay', 'modal-open', 'no-scroll', 'overflow-hidden');
    return report;
  }, GATE_KILL_SELECTOR).catch(() => []);
  if (hidden.length > 0) console.log(`🫥 Scrub verborg vlak voor screenshot: ${hidden.join(', ')}`);
}

// Generieke functie om accept-knoppen te vinden en klikken (werkt op page of frame)
async function clickAcceptButton(context) {
  // Stap 1: Probeer via evaluate (synthetische JS click)
  const result = await context.evaluate(() => {
    const acceptPatterns = [
      /^akkoord$/i,
      /^accepteren$/i,
      /^accept$/i,
      /^agree$/i,
      /alle cookies accepteren/i,
      /alles aanvaarden/i,
      /alles accepteren/i,
      /accept(eer)? (en )?door/i,
      /ik ga akkoord/i,
      /ja,? ik accepteer/i,
      /toestaan/i,
      /doorgaan/i,
      /^verder$/i,
      /^ga verder$/i,
      /^ik begrijp het$/i,
    ];

    // Inclusief div/span voor Sourcepoint mobiel (rendert soms geen <button> elementen)
    // Geen links naar een andere pagina: dat is een teaser, geen consentknop (zie tryConsentBeforeRemoval)
    const gaatWeg = (el) => {
      if (location.hostname.includes('myprivacy')) return false;
      const a = el.closest('a[href]');
      const href = a ? a.getAttribute('href') || '' : '';
      return !!a && href !== '' && !href.startsWith('#') && !/^javascript:/i.test(href);
    };
    const elements = [...document.querySelectorAll('button, a, [role="button"], input[type="submit"], input[type="button"], div[class*="button"], span[class*="button"]')];
    for (const el of elements) {
      if (gaatWeg(el)) continue;
      const text = (el.textContent || el.value || '').trim();
      if (acceptPatterns.some(p => p.test(text))) {
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        if (rect.width > 0 && rect.height > 0 &&
            style.display !== 'none' && style.visibility !== 'hidden') {
          el.click();
          return text;
        }
      }
    }
    return null;
  });

  if (result) return result;

  // Stap 2: Fallback — native Puppeteer click op Sourcepoint/consent selectors
  // Synthetische el.click() mist soms op mobiel omdat consent-frameworks volledige
  // pointer-events vereisen (pointerdown → mousedown → pointerup → mouseup → click)
  const nativeClickSelectors = [
    // Sourcepoint class-gebaseerde selectors
    'button.sp_choice_type_11',
    'button.sp_choice_type_ACCEPT_ALL',
    // Sourcepoint data-attribute selectors (mobiele variant)
    '[data-choice-type="11"]',
    '[data-choice-type="ACCEPT_ALL"]',
    // Sourcepoint message-component buttons
    '.message-button',
    '[class*="message-button"]',
    // Titel-gebaseerde selectors
    'button[title*="kkoord"]',
    'button[title*="ccept"]',
    'button[title="Akkoord"]',
    'button[title="Accepteren"]',
    'button[title="Alle cookies accepteren"]',
    // aria-label selectors
    '[aria-label*="kkoord"]',
    '[aria-label*="ccept"]',
  ];

  for (const selector of nativeClickSelectors) {
    try {
      const el = await context.$(selector);
      if (el) {
        const isVisible = await context.evaluate(btn => {
          const rect = btn.getBoundingClientRect();
          const style = window.getComputedStyle(btn);
          return rect.width > 0 && rect.height > 0 &&
                 style.display !== 'none' && style.visibility !== 'hidden';
        }, el);
        if (isVisible) {
          await el.click();
          const text = await context.evaluate(btn => (btn.textContent || btn.title || '').trim(), el);
          return text || selector;
        }
      }
    } catch { /* selector niet gevonden, probeer volgende */ }
  }

  // Stap 3: Laatste fallback — klik de eerste zichtbare, voldoende grote knop
  // Consent popups bevatten typisch 1-3 knoppen; de eerste prominente is meestal "accept"
  try {
    const allButtons = await context.$$('button, [role="button"]');
    for (const btn of allButtons) {
      const info = await context.evaluate(el => {
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        if (rect.width < 60 || rect.height < 20) return null;
        if (style.display === 'none' || style.visibility === 'hidden') return null;
        return { text: (el.textContent || '').trim(), width: rect.width, height: rect.height };
      }, btn);
      if (info && info.text.length > 0 && info.text.length < 50) {
        await btn.click();
        console.log(`🔒 clickAcceptButton fallback: clicked "${info.text}" (${info.width}x${info.height})`);
        return info.text;
      }
    }
  } catch { /* negeren */ }

  return null;
}

// Probeer cookie/consent popups weg te klikken (meerdere rondes voor opeenvolgende popups)
async function dismissPopups(page) {
  // Veelgebruikte selectors voor consent-knoppen (Didomi, Sourcepoint, OneTrust, CookieBot, generiek)
  const consentSelectors = [
    // Didomi (NU.nl, AD, DPG Media sites)
    '#didomi-notice-agree-button',
    '.didomi-continue-without-agreeing',
    '[data-testid="notice-accept-btn"]',
    // DPG Media privacy gate (verschijnt NA cookie consent)
    '[data-testid="privacy-gate-agree-button"]',
    'button[class*="privacy-gate"]',
    '.privacy-gate button',
    '[id*="privacy-gate"] button',
    // Sourcepoint (inclusief v2 patronen)
    'button[title="Akkoord"]',
    'button[title="Accept"]',
    'button[title="Accepteren"]',
    'button[title="Alle cookies accepteren"]',
    'button[title="Alles accepteren"]',
    '[class*="sp_choice_type_11"]',
    '[class*="sp_choice_type_ACCEPT_ALL"]',
    'div[id^="sp_message_container"] button[title*="kkoord"]',
    'div[id^="sp_message_container"] button[title*="ccept"]',
    // OneTrust
    '#onetrust-accept-btn-handler',
    // CookieBot
    '#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll',
    '#CybotCookiebotDialogBodyButtonAccept',
    // Quantcast / TCF
    'button.css-47sehv',
    '.qc-cmp2-summary-buttons button:first-child',
    // DPG notificatie/abonnement popups (verschijnen na consent)
    '[data-testid="close-button"]',
    '[class*="notification-prompt"] button[class*="close"]',
    '[class*="newsletter"] button[class*="close"]',
    '[class*="subscribe"] button[class*="close"]',
    // Nieuwsblad/DPG specifieke popups (notificaties, nieuwsbrief, abonnement)
    '[class*="banner--cookie"]',
    '[class*="banner--notification"]',
    '[class*="cmp-modal"] button',
    'button[data-testid="button-close"]',
    'button[class*="modal__close"]',
    '[class*="message-component"] button[class*="close"]',
    '[class*="piano-"] button[class*="close"]',
    '[id*="piano"] button[class*="close"]',
    // Generieke sluiten/weigeren knoppen voor popups
    '[aria-label="Sluiten"]',
    '[aria-label="Close"]',
    '[aria-label="close"]',
    '[aria-label="Sluit"]',
    'button[class*="dismiss"]',
    // Generieke selectors op tekst en class/id patronen
    'button[id*="accept" i]',
    'button[id*="agree" i]',
    'button[id*="consent" i]',
    'button[class*="accept" i]',
    'button[class*="agree" i]',
    'button[class*="consent" i]',
    'a[id*="accept" i]',
    'a[class*="accept" i]',
  ];

  // Meerdere rondes: soms verschijnt een tweede popup (privacy gate) na de eerste (cookie consent)
  for (let round = 0; round < 3; round++) {
    let clickedSomething = false;

    // Stap 1: Probeer consent-knoppen in iframes (Sourcepoint/Didomi renderen vaak in iframe, vooral op mobiel)
    // Alleen waarschijnlijke consent-frames doorzoeken — ad-iframes overslaan voor snelheid.
    for (const frame of page.frames()) {
      if (!isPotentialConsentFrame(frame, page.mainFrame())) continue;
      try {
        const clicked = await clickAcceptButton(frame);
        if (clicked) {
          console.log(`🍪 Dismissed popup in iframe: "${clicked}"`);
          await new Promise(resolve => setTimeout(resolve, 1500));
          clickedSomething = true;
          break;
        }
      } catch {
        // Cross-origin iframe, negeren
      }
    }

    if (clickedSomething) continue; // Volgende ronde voor eventuele volgende popup

    // Stap 2: Probeer consent-knoppen op de main page via selectors
    for (const selector of consentSelectors) {
      try {
        const button = await page.$(selector);
        if (button) {
          const isVisible = await page.evaluate(el => {
            const rect = el.getBoundingClientRect();
            const style = window.getComputedStyle(el);
            return rect.width > 0 && rect.height > 0 &&
                   style.display !== 'none' && style.visibility !== 'hidden';
          }, button);
          if (isVisible) {
            await button.click();
            console.log(`🍪 Dismissed popup via: ${selector}`);
            await new Promise(resolve => setTimeout(resolve, 1000));
            clickedSomething = true;
            break; // Probeer volgende ronde voor eventuele volgende popup
          }
        }
      } catch {
        // Negeer fouten per selector, probeer volgende
      }
    }

    // Stap 3: Fallback - zoek knoppen op tekst
    if (!clickedSomething) {
      try {
        const dismissed = await page.evaluate(() => {
          const textPatterns = [
            /^akkoord$/i,
            /^accepteren$/i,
            /^accept(eer)? all(es?)?$/i,
            /^alle cookies accepteren$/i,
            /^accept$/i,
            /^agree$/i,
            /^ik ga akkoord$/i,
            /^ja,? ik accepteer$/i,
            /^alles accepteren$/i,
            /^alles aanvaarden$/i,
            /^toestaan$/i,
            /^nee,? bedankt$/i,
            /^niet nu$/i,
            /^later$/i,
            /^sluiten$/i,
            /^sluit$/i,
            /^no,? thanks$/i,
            /^overslaan$/i,
            /^misschien later$/i,
            /^nu niet$/i,
            /^ik wil geen meldingen$/i,
            /^weigeren$/i,
          ];

          // Geen links naar een andere pagina (zie tryConsentBeforeRemoval)
          const gaatWeg = (el) => {
            const a = el.closest('a[href]');
            const href = a ? a.getAttribute('href') || '' : '';
            return !!a && href !== '' && !href.startsWith('#') && !/^javascript:/i.test(href);
          };
          const buttons = [...document.querySelectorAll('button, a[role="button"], [class*="button"]')];
          for (const btn of buttons) {
            if (gaatWeg(btn)) continue;
            const text = (btn.textContent || '').trim();
            if (textPatterns.some(pattern => pattern.test(text))) {
              const rect = btn.getBoundingClientRect();
              const style = window.getComputedStyle(btn);
              if (rect.width > 0 && rect.height > 0 &&
                  style.display !== 'none' && style.visibility !== 'hidden') {
                btn.click();
                return text;
              }
            }
          }
          return null;
        });
        if (dismissed) {
          console.log(`🍪 Dismissed popup via text: "${dismissed}"`);
          await new Promise(resolve => setTimeout(resolve, 1000));
          clickedSomething = true;
        }
      } catch {
        // Negeer fouten
      }
    }

    // Als er niets meer te klikken valt, stoppen
    if (!clickedSomething) break;
  }
}

// Herken een pagina die we niet willen opslaan: een bot-blok- of challengepagina, of een pagina
// waarvan de opmaak niet geladen is. Geeft de reden terug, of null als de pagina in orde lijkt.
// Met `opmaak: false` enkel de blok-/challengetekst — vlak na goto kan de CSS nog onderweg zijn.
async function detectBlockedPage(page, { opmaak = true } = {}) {
  return page.evaluate((opmaak) => {
    const txt = (document.title || '') + ' ' + (document.body ? (document.body.innerText || '').slice(0, 1500) : '');
    if (/you have been blocked|attention required!?\s*\|\s*cloudflare|access denied|pardon our interruption/i.test(txt)) {
      return 'bot-blokpagina';
    }
    // Cloudflare-challenge die niet vanzelf verdween (De Telegraaf: "Performing security verification"
    // met een "Verify you are human"-vakje). Die proberen we niet te passeren: zo'n opname vervalt.
    if (/performing security verification|verify you are human|controleer of u een mens bent|just a moment(\.\.\.|…)|checking your browser/i.test(txt)) {
      return 'Cloudflare-challenge';
    }
    if (!opmaak) return null;

    const cssLinks = document.querySelectorAll('link[rel="stylesheet"]').length;
    const loadedLinkedSheets = [...document.styleSheets].filter(s => s.href).length;
    if (cssLinks > 0 && loadedLinkedSheets === 0) return 'stylesheets geblokkeerd (ongestylede pagina)';
    // Nieuwsblad injecteert CSS via JS (geen <link>-tags), dus bovenstaande check mist het als
    // die JS geblokkeerd is. Vangnet: tel stylesheets exclusief onze eigen geïnjecteerde styles —
    // nul site-stylesheets betekent een kale, ongestylede pagina (geen echte site heeft géén CSS).
    const siteSheets = [...document.styleSheets].filter(s => {
      const n = s.ownerNode;
      if (!n) return true;
      if (n.id === '__dpg_gate_killer') return false;
      if ((n.textContent || '').includes('content-visibility: visible')) return false;
      return true;
    }).length;
    if (siteSheets === 0) return 'geen geladen stylesheets (ongestylede pagina)';

    // Kijk naar het resultaat in plaats van naar de stylesheets: De Standaard, Nieuwsblad en De
    // Telegraaf bleven ongestyled terwijl er wél stylesheets stonden (losse <style>-blokken van
    // Didomi en CSS-modules, een font-CSS van een ander domein), dus de checks hierboven zagen niets.
    // Zonder de CSS van de site staan links in de browserstandaard: blauw (rgb(0, 0, 238)) en
    // onderstreept. Op een gestylede homepage is dat hoogstens een handvol links (RTL: 8 op 157).
    const links = [...document.querySelectorAll('a[href]')].filter(a => {
      const r = a.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && (a.textContent || '').trim();
    }).slice(0, 200);
    if (links.length >= 20) {
      const kaal = links.filter(a => {
        const s = getComputedStyle(a);
        return s.color === 'rgb(0, 0, 238)' && s.textDecorationLine.includes('underline');
      }).length;
      if (kaal / links.length > 0.5) return `ongestylede pagina (${kaal}/${links.length} links in browserstandaard)`;
    }
    return null;
  }, opmaak).catch(() => null);
}

// Laad pagina en maak klaar voor screenshot (consent-afhandeling, overlays, scroll).
// Staan we nog op de pagina waar we binnenkwamen? Een klik in de consentrondes kan
// op een teaser belanden (NU.nl, nov 2026: een video met "Akkoord" in de titel), en
// dan fotograferen we een video- of artikelpagina. Vergeleken wordt met het adres na
// de redirects en de DPG-gate (vk.nl wordt volkskrant.nl), op host en pad. Geeft het
// nieuwe adres terug als we weg zijn, anders null.
function weggeklikt(page, binnen) {
  if (!binnen) return null;
  try {
    const nu = new URL(page.url());
    const start = new URL(binnen);
    if (nu.hostname.includes('myprivacy')) return null; // die handelt capturePage nog af
    const pad = (u) => u.pathname.replace(/\/+$/, '');
    // Alleen dieper de site in (of naar een ander domein) telt: een site die zijn
    // eigen adres achteraf inkort of herschrijft, is niet weggeklikt.
    const dieper = pad(nu) !== pad(start) && pad(nu).length > pad(start).length;
    return nu.hostname === start.hostname && !dieper ? null : page.url();
  } catch {
    return null;
  }
}

async function loadAndPrepare(page, website, waitUntil = 'networkidle2', { isMobile = false } = {}) {
  const { name, url } = website;

  // Houd geweigerde stylesheets bij: bij een ongestylede pagina zegt de log dan wáárom
  // (bv. "403 www.standaard.be ×6" = de bot-bescherming weigert de CSS, niet de pagina zelf).
  const cssFouten = [];
  const hostVan = u => { try { return new URL(u).host; } catch { return u.slice(0, 40); } };
  page.on('response', res => {
    if (res.status() >= 400 && res.request().resourceType() === 'stylesheet') {
      cssFouten.push(`${res.status()} ${hostVan(res.url())}`);
    }
  });
  page.on('requestfailed', req => {
    if (req.resourceType() === 'stylesheet') {
      cssFouten.push(`${req.failure()?.errorText || 'mislukt'} ${hostVan(req.url())}`);
    }
  });

  console.log(`📸 ${name}: Navigating to ${url} (waitUntil: ${waitUntil})`);
  await page.goto(url, {
    waitUntil,
    timeout: CONFIG.timeout
  });

  // Bij domcontentloaded (sites die networkidle2 nooit halen, zoals De Morgen) keert goto vroeg
  // terug — geef CMP/gate-JS even de tijd om te vuren zodat de consent-passes hieronder hem zien
  // i.p.v. dat de gate pas ná de hele pipeline verschijnt.
  if (waitUntil === 'domcontentloaded') {
    await new Promise(resolve => setTimeout(resolve, 3000));
  }

  // Cloudflare "Verify you are human" challenge afhandelen
  await handleCloudflareChallenge(page);

  // Vroege uitstap: een blok- of challengepagina hoeft niet eerst door alle consent- en
  // lazy-load-passes hieronder (een halve minuut per poging) voor we hem toch weggooien.
  const vroegBlok = await detectBlockedPage(page, { opmaak: false });
  if (vroegBlok) {
    throw new Error(`blocked page: ${vroegBlok}`);
  }

  // DPG privacy gate afhandelen (redirect of iframe)
  await handleDPGPrivacyGate(page);

  // Hier staan we op de homepage zelf: wat hierna nog van adres verandert, is weggeklikt
  const binnen = page.url().includes('myprivacy.dpgmedia') ? null : page.url();

  if (isMobile) {
    // Mobiel: extra wachttijd voor consent-iframes die later laden op kleinere viewports
    await new Promise(resolve => setTimeout(resolve, 4000));
  }

  console.log(`📸 ${name}: Dismissing popups...`);
  await dismissPopups(page);

  // Na cookie consent kan DPG privacy gate pas verschijnen, dus opnieuw checken
  await handleDPGPrivacyGate(page);

  // Probeer consent te geven als er een blokkerende overlay is (voorkomt blanco screenshots)
  await tryConsentBeforeRemoval(page);

  // Laatste redmiddel: verwijder hardnekkige overlays/modals die niet via klikken weggaan
  console.log(`📸 ${name}: Cleaning up remaining overlays...`);
  await removeRemainingOverlays(page);

  // Mobiel: DPG JS kan privacy gate opnieuw renderen nadat overlay verwijderd is — opnieuw proberen
  if (isMobile) {
    await new Promise(resolve => setTimeout(resolve, 1500));
    await handleDPGPrivacyGate(page);
    await dismissPopups(page);
    await removeRemainingOverlays(page);
  }

  // Wacht na consent zodat frameworks (DPG Media/Nieuwsblad) afbeeldingen kunnen activeren
  await new Promise(resolve => setTimeout(resolve, 2000));
  await forceLoadLazyImages(page);
  await dispatchVisibilityEvents(page);

  console.log(`📸 ${name}: Scrolling to load all images...`);
  await autoScroll(page);

  // Forceer laden van lazy-loaded afbeeldingen (VRT, Nieuwsblad, etc.)
  console.log(`📸 ${name}: Force-loading lazy images...`);
  await forceLoadLazyImages(page);

  // Trigger framework-listeners die afbeeldingen laden op basis van scroll/resize/visibility
  await dispatchVisibilityEvents(page);

  // Geef browser tijd om DOM-wijzigingen te verwerken en netwerk-verzoeken te starten
  await new Promise(resolve => setTimeout(resolve, 1000));

  console.log(`📸 ${name}: Waiting for images to load...`);
  await waitForImages(page);

  // Tweede pass: scroll niet-geladen afbeeldingen individueel in beeld
  // Dit vangt IntersectionObserver-gebaseerde lazy loading die de eerste scroll gemist heeft
  console.log(`📸 ${name}: Scrolling unloaded images into view...`);
  await scrollImagesToLoad(page);

  // Na individueel scrollen opnieuw force-loaden en events dispatchen
  await forceLoadLazyImages(page);
  await dispatchVisibilityEvents(page);

  // Wacht tot alle getriggerde netwerk-verzoeken zijn afgerond (alle afbeeldingen geladen)
  console.log(`📸 ${name}: Waiting for network to settle...`);
  try {
    await page.waitForNetworkIdle({ idleTime: 500, timeout: 8000 });
  } catch { /* Timeout is ok — sommige sites laden continu (ads, trackers) */ }

  await waitForImages(page);

  // Derde pass voor hardnekkige lazy-loaded afbeeldingen (DPG Media, VRT NWS)
  const unloadedCount = await page.evaluate(() =>
    Array.from(document.querySelectorAll('img')).filter(img =>
      !img.complete || img.naturalHeight === 0
    ).length
  ).catch(() => 0);

  if (unloadedCount > 3) {
    console.log(`📸 ${name}: ${unloadedCount} images still unloaded, doing third pass...`);
    await scrollImagesToLoad(page);
    await forceLoadLazyImages(page);
    await new Promise(resolve => setTimeout(resolve, 2000));
    await waitForImages(page);
  }

  // Verwijder CSS blur/filter effecten van LQIP lazy loading (VRT NWS, React blur-up, etc.)
  console.log(`📸 ${name}: Removing blur/placeholder effects...`);
  await removeBlurEffects(page);

  // Extra wachttijd voor eventuele animaties
  await new Promise(resolve => setTimeout(resolve, CONFIG.waitAfterScroll));

  // Laatste cleanup: scrollen kan nieuwe popups triggeren (notificatie-prompts, etc.)
  await dismissPopups(page);
  await removeRemainingOverlays(page);

  // Mobiel: extra DPG privacy gate check — kan pas verschijnen nadat andere overlays verwijderd zijn
  if (isMobile) {
    await handleDPGPrivacyGate(page);
  }

  // Allerlaatste stap vóór de screenshot: een hardnekkige DPG/Sourcepoint consent gate
  // ("Jouw privacy-instellingen") gericht accepteren of, als dat niet lukt, verwijderen.
  // Dit vangt de gate die te laat verschijnt om door de eerdere passes afgehandeld te worden.
  await dismissConsentGate(page);

  // Bot-block detectie (Cloudflare/Akamai blokkeert GitHub-runner-IP's intermitterend, gezien op
  // Nieuwsblad/GvA/VRT/De Standaard/De Telegraaf): een blok- of challengepagina, of een pagina
  // waarvan de CSS geweigerd werd. Een throw triggert de bestaande retry in takeScreenshot; lukt
  // die ook niet, dan vervalt de opname (een gat in de tijdlijn i.p.v. een kapot beeld).
  const blockReason = await detectBlockedPage(page);
  if (blockReason) {
    const telling = cssFouten.reduce((m, f) => m.set(f, (m.get(f) || 0) + 1), new Map());
    const css = [...telling].map(([f, n]) => (n > 1 ? `${f} ×${n}` : f)).join(', ');
    throw new Error(`blocked page: ${blockReason}${css ? ` — CSS geweigerd: ${css}` : ''}`);
  }

  // Weggeklikt naar een andere pagina: liever opnieuw (takeScreenshot probeert nog eens)
  // dan een beeld van de verkeerde pagina onder de naam van de homepage.
  const weg = weggeklikt(page, binnen);
  if (weg) throw new Error(`weggeklikt van de homepage naar ${weg.slice(0, 100)}`);
}

// Schrijf een miniatuur naast het screenshot (`naam.thumb.webp`).
// De viewer toont in de tijdlijn 80x52px-thumbnails; zonder miniatuur wordt daar
// het volledige screenshot (100-300 KB) gedownload, wat het openen van een site traag maakt.
// Faalt dit, dan blijft het screenshot gewoon geldig — de viewer valt terug op het origineel.
// Staat de pagina vlak voor de opname nog altijd op de DPG-toestemmingspagina, dan is er geen
// homepage om te fotograferen. Die pagina toont achter haar venster een wazige voorvertoning van
// de site, en met het venster verborgen ziet dat eruit als een onscherpe, afgekapte homepage van
// ruim 10 KB — net groot genoeg om door `minFileSizeKB` te glippen. Dan liever een gat in de
// tijdlijn: 'blocked page' geeft één nieuwe poging en laat de opname anders vervallen.
function magNietOpGateStaan(page) {
  if (page.url().includes('myprivacy.dpgmedia')) {
    throw new Error('blocked page: DPG privacy gate niet gepasseerd');
  }
}

async function writeThumbnail(filepath) {
  const thumbPath = filepath.replace(/\.webp$/, '.thumb.webp');
  try {
    await sharp(filepath)
      .resize(CONFIG.thumbWidth, CONFIG.thumbHeight, { fit: 'cover', position: 'top' })
      .webp({ quality: CONFIG.thumbQuality })
      .toFile(thumbPath);
    return thumbPath;
  } catch (error) {
    console.log(`⚠️  Miniatuur maken mislukt voor ${basename(filepath)}: ${error.message}`);
    return null;
  }
}

// Neem een desktopscreenshot op een verse pagina.
async function capturePage(browser, website, timestamp) {
  const { name } = website;

  const page = await browser.newPage();
  try {
    await page.setViewport(CONFIG.desktopViewport);

    // Realistische desktop user-agent — anders blokkeert Cloudflare de standaard
    // "HeadlessChrome"-UA (o.a. Nieuwsblad, GvA tonen dan de "you have been blocked"-pagina).
    await applyDesktopUserAgent(page, browser);

    // Override IntersectionObserver zodat alle lazy-loaded elementen (vooral React-gebaseerde
    // image components zoals bij VRT NWS) meteen als zichtbaar worden beschouwd.
    // Dit voorkomt dat afbeeldingen als blurred placeholders blijven hangen.
    await page.evaluateOnNewDocument(() => {
      // Bewaar de originele IntersectionObserver als fallback
      const OriginalIO = window.IntersectionObserver;

      window.IntersectionObserver = function(callback, options) {
        // Wrap de callback zodat alle entries als zichtbaar worden gemeld
        const wrappedCallback = (entries, observer) => {
          const modified = entries.map(entry => {
            if (!entry.isIntersecting) {
              // Maak een nieuw object met isIntersecting=true
              // We gebruiken Object.defineProperties omdat IntersectionObserverEntry readonly is
              const fake = {};
              for (const key of ['boundingClientRect', 'intersectionRect', 'rootBounds', 'target', 'time']) {
                fake[key] = entry[key];
              }
              fake.isIntersecting = true;
              fake.intersectionRatio = 1;
              return fake;
            }
            return entry;
          });
          callback(modified, observer);
        };

        // Maak een echte IntersectionObserver met de gewrapte callback
        const instance = new OriginalIO(wrappedCallback, options);

        // Override observe() zodat de callback ook onmiddellijk wordt getriggerd
        // wanneer een element wordt geobserveerd. Dit voorkomt dat frameworks
        // (VRT NWS, Nieuwsblad) nooit het "zichtbaar"-signaal krijgen als de browser
        // de IO-callback uitstelt voor elementen buiten de viewport.
        const originalObserve = instance.observe.bind(instance);
        instance.observe = function(target) {
          originalObserve(target);
          // Trigger callback direct na observe() via microtask
          setTimeout(() => {
            try {
              wrappedCallback([{
                target,
                isIntersecting: true,
                intersectionRatio: 1,
                boundingClientRect: target.getBoundingClientRect(),
                intersectionRect: target.getBoundingClientRect(),
                rootBounds: null,
                time: performance.now()
              }], instance);
            } catch(e) { /* element kan al verwijderd zijn */ }
          }, 0);
        };

        return instance;
      };

      // Kopieer prototype en statische properties van de originele IO
      window.IntersectionObserver.prototype = OriginalIO.prototype;

      // Override content-visibility: auto zodat afbeeldingen buiten viewport ook renderen
      // (voorkomt dat de browser afbeeldingen skip die buiten het zichtbare gebied vallen)
      const style = document.createElement('style');
      style.textContent = '* { content-visibility: visible !important; }';
      (document.head || document.documentElement).appendChild(style);
    });

    // Permanente verberger voor de DPG/Sourcepoint privacy-gate (race-vrij, vanaf document-start)
    await installConsentKiller(page);

    console.log(`📸 ${name}: Loading page...`);
    await loadAndPrepare(page, website, website.waitUntil || 'networkidle2');

    const filename = `${name}_${timestamp}.webp`;
    const filepath = join(SCREENSHOTS_DIR, filename);

    console.log(`📸 ${name}: Taking screenshot...`);
    // Als de pagina ondertussen naar de DPG myprivacy-consentpagina is geredirect (gebeurt laat bij
    // domcontentloaded-sites zoals De Morgen): gate alsnog accepteren zodat we de site screenshotten.
    if (page.url().includes('myprivacy.dpgmedia')) {
      console.log(`🔒 ${name}: op myprivacy-pagina vlak voor screenshot — gate opnieuw afhandelen`);
      await handleDPGPrivacyGate(page);
    }
    magNietOpGateStaan(page);
    // Beperk hoogte om WebP dimensielimiet (16383px) te voorkomen
    const desktopScrollHeight = await page.evaluate(() => document.documentElement.scrollHeight);
    const desktopCaptureHeight = Math.min(desktopScrollHeight, CONFIG.maxHeight);

    // Allerlaatste gate-scrub, bewust NA de scrollHeight-meting zodat er geen async-stap meer
    // tussen de scrub en de screenshot zit (modals verschijnen soms in dat gat — DM-flakiness).
    await scrubGateBeforeShot(page);

    const rawBuffer = await page.screenshot({
      clip: { x: 0, y: 0, width: CONFIG.desktopViewport.width, height: desktopCaptureHeight },
      type: 'webp',
      quality: 80 // hoge kwaliteit voor tussenresultaat, sharp doet de finale compressie
    });

    // Guard: voorkom crash in sharp bij lege buffer (bv. "Input Buffer is empty")
    if (!rawBuffer || rawBuffer.length === 0) {
      throw new Error('Screenshot produced an empty buffer — page may not have rendered');
    }

    // Welke artikels stonden er nu op? Ná de screenshot, zodat er niets tussen de
    // laatste gate-scrub en de opname zit; de pagina is hier nog dezelfde. Faalt dit,
    // dan is er geen titelbestand, maar de opname gaat gewoon door (zie titels.js).
    const titels = await leesTitels(page, website);

    // Resize en comprimeer met sharp voor kleinere bestanden (target: 100-300 KB)
    const metadata = await sharp(rawBuffer).metadata();
    const targetWidth = CONFIG.resizeWidth;
    const maxHeight = CONFIG.maxHeight;

    let pipeline = sharp(rawBuffer);

    // Bereken of hoogte beperkt moet worden
    if (metadata.width && metadata.height) {
      const scaledHeight = Math.round(metadata.height * (targetWidth / metadata.width));
      if (scaledHeight > maxHeight) {
        // Crop naar maximale hoogte na resize
        pipeline = pipeline.resize(targetWidth, maxHeight, { fit: 'cover', position: 'top' });
      } else {
        pipeline = pipeline.resize(targetWidth, null, { fit: 'inside', withoutEnlargement: true });
      }
    } else {
      pipeline = pipeline.resize(targetWidth, null, { fit: 'inside', withoutEnlargement: true });
    }

    await pipeline.webp({ quality: CONFIG.webpQuality }).toFile(filepath);

    const stats = statSync(filepath);
    const fileSizeKB = Math.round(stats.size / 1024);

    // Detecteer blanco screenshots (1 KB = vrijwel zeker een lege pagina)
    if (fileSizeKB < CONFIG.minFileSizeKB) {
      unlinkSync(filepath);
      throw new Error(`Screenshot too small: ${fileSizeKB} KB (likely blank page)`);
    }

    await writeThumbnail(filepath);

    if (titels) {
      // Van paginapixels naar pixels in de bewaarde webp, en hoe ver die reikt
      const breedteBeeld = Math.min(metadata.width || CONFIG.desktopViewport.width, targetWidth);
      const schaal = Math.round((breedteBeeld / CONFIG.desktopViewport.width) * 10000) / 10000;
      const hoogte = Math.min(desktopCaptureHeight, Math.floor(maxHeight / schaal));
      try {
        writeFileSync(
          filepath.replace(/\.webp$/, TITELS_SUFFIX),
          JSON.stringify(titelsBestand(website, timestamp, titels, { breedte: CONFIG.desktopViewport.width, hoogte, schaal }))
        );
        console.log(`📰 ${name}: ${titels.artikels.length} titel(s) bewaard`);
      } catch (error) {
        console.log(`⚠️  ${name}: titelbestand schrijven mislukt — ${error.message}`);
      }
    }

    console.log(`✅ ${name}: Saved ${filename} (${fileSizeKB} KB)`);
    return filename;
  } finally {
    await page.close();
  }
}

// Neem een mobiele screenshot op een verse pagina.
async function capturePageMobile(browser, website, timestamp) {
  const { name } = website;

  const page = await browser.newPage();
  try {
    await page.setViewport({ ...CONFIG.mobileViewport, isMobile: true, hasTouch: true });

    // Consistente mobiele user-agent (Android Chrome) zodat sites hun mobiele versie serveren
    // zonder dat de client-hints "HeadlessChrome" verraden — voorkomt dat de DPG privacy gate
    // op mobiel blijft staan.
    await applyMobileUserAgent(page, browser);

    // Zelfde IntersectionObserver override als desktop
    await page.evaluateOnNewDocument(() => {
      const OriginalIO = window.IntersectionObserver;
      window.IntersectionObserver = function(callback, options) {
        const wrappedCallback = (entries, observer) => {
          const modified = entries.map(entry => {
            if (!entry.isIntersecting) {
              const fake = {};
              for (const key of ['boundingClientRect', 'intersectionRect', 'rootBounds', 'target', 'time']) {
                fake[key] = entry[key];
              }
              fake.isIntersecting = true;
              fake.intersectionRatio = 1;
              return fake;
            }
            return entry;
          });
          callback(modified, observer);
        };
        const instance = new OriginalIO(wrappedCallback, options);

        // Override observe() — trigger callback onmiddellijk bij observatie
        const originalObserve = instance.observe.bind(instance);
        instance.observe = function(target) {
          originalObserve(target);
          setTimeout(() => {
            try {
              wrappedCallback([{
                target,
                isIntersecting: true,
                intersectionRatio: 1,
                boundingClientRect: target.getBoundingClientRect(),
                intersectionRect: target.getBoundingClientRect(),
                rootBounds: null,
                time: performance.now()
              }], instance);
            } catch(e) { /* element kan al verwijderd zijn */ }
          }, 0);
        };

        return instance;
      };
      window.IntersectionObserver.prototype = OriginalIO.prototype;
      const style = document.createElement('style');
      style.textContent = '* { content-visibility: visible !important; }';
      (document.head || document.documentElement).appendChild(style);
    });

    // Permanente verberger voor de DPG/Sourcepoint privacy-gate (race-vrij, vanaf document-start)
    await installConsentKiller(page);

    console.log(`📱 ${name}: Loading mobile page...`);
    await loadAndPrepare(page, website, website.waitUntil || 'networkidle2', { isMobile: true });

    const filename = `${name}_${timestamp}_mobile.webp`;
    const filepath = join(SCREENSHOTS_DIR, filename);

    console.log(`📱 ${name}: Taking mobile screenshot...`);
    if (page.url().includes('myprivacy.dpgmedia')) {
      console.log(`🔒 ${name}: op myprivacy-pagina vlak voor mobile screenshot — gate opnieuw afhandelen`);
      await handleDPGPrivacyGate(page);
    }
    magNietOpGateStaan(page);
    // Beperk hoogte om WebP dimensielimiet (16383px) te voorkomen — mobiele pagina's
    // worden bij 390px breed extreem lang, waardoor Chrome een lege buffer retourneert
    const mobileScrollHeight = await page.evaluate(() => document.documentElement.scrollHeight);
    const mobileCaptureHeight = Math.min(mobileScrollHeight, CONFIG.maxHeight);

    // Allerlaatste gate-scrub, NA de scrollHeight-meting (geen async-gat tot de screenshot)
    await scrubGateBeforeShot(page);

    const rawBuffer = await page.screenshot({
      clip: { x: 0, y: 0, width: CONFIG.mobileViewport.width, height: mobileCaptureHeight },
      type: 'webp',
      quality: 80
    });

    if (!rawBuffer || rawBuffer.length === 0) {
      throw new Error('Mobile screenshot produced an empty buffer');
    }

    const metadata = await sharp(rawBuffer).metadata();
    const targetWidth = CONFIG.mobileResizeWidth;
    const maxHeight = CONFIG.maxHeight;

    let pipeline = sharp(rawBuffer);

    if (metadata.width && metadata.height) {
      const scaledHeight = Math.round(metadata.height * (targetWidth / metadata.width));
      if (scaledHeight > maxHeight) {
        pipeline = pipeline.resize(targetWidth, maxHeight, { fit: 'cover', position: 'top' });
      } else {
        pipeline = pipeline.resize(targetWidth, null, { fit: 'inside', withoutEnlargement: true });
      }
    } else {
      pipeline = pipeline.resize(targetWidth, null, { fit: 'inside', withoutEnlargement: true });
    }

    await pipeline.webp({ quality: CONFIG.webpQuality }).toFile(filepath);

    const stats = statSync(filepath);
    const fileSizeKB = Math.round(stats.size / 1024);

    if (fileSizeKB < CONFIG.minFileSizeKB) {
      unlinkSync(filepath);
      throw new Error(`Mobile screenshot too small: ${fileSizeKB} KB (likely blank page)`);
    }

    await writeThumbnail(filepath);

    console.log(`✅ ${name}: Saved mobile ${filename} (${fileSizeKB} KB)`);
    return filename;
  } finally {
    await page.close();
  }
}

async function takeScreenshot(browser, website) {
  const { name } = website;
  const timestamp = getLocalTimestamp();
  const maxAttempts = 2;

  // Desktop screenshot
  let desktopResult = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const filename = await capturePage(browser, website, timestamp);
      desktopResult = { success: true, name, filename };
      break;
    } catch (error) {
      if (attempt < maxAttempts && (error?.message?.includes('too small') || error?.message?.includes('blocked page') || error?.message?.includes('weggeklikt'))) {
        console.log(`⚠️  ${name}: ${error?.message?.includes('blocked page') ? 'Block detected' : 'Blank page detected'} (${error?.message}), retrying (attempt ${attempt + 1}/${maxAttempts})...`);
        await new Promise(r => setTimeout(r, 5000));
        continue;
      }
      console.error(`❌ ${name}: Screenshot failed — ${error?.message}`);
      desktopResult = { success: false, name, error: error?.message };
    }
  }

  // Mobiele screenshot (onafhankelijk van desktop resultaat)
  let mobileFilename = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      mobileFilename = await capturePageMobile(browser, website, timestamp);
      break;
    } catch (error) {
      if (attempt < maxAttempts && (error?.message?.includes('too small') || error?.message?.includes('empty buffer') || error?.message?.includes('blocked page') || error?.message?.includes('weggeklikt'))) {
        console.log(`⚠️  ${name}: Mobile screenshot failed (${error?.message}), retrying (attempt ${attempt + 1}/${maxAttempts})...`);
        await new Promise(r => setTimeout(r, 5000));
        continue;
      }
      console.error(`⚠️  ${name}: Mobile screenshot failed — ${error?.message}`);
    }
  }

  if (desktopResult) {
    desktopResult.mobileFilename = mobileFilename;
    return desktopResult;
  }
  return { success: false, name, error: 'Desktop screenshot failed', mobileFilename };
}

// Verwerk websites in parallelle batches
async function processInBatches(browser, websites, concurrency) {
  const results = [];
  for (let i = 0; i < websites.length; i += concurrency) {
    const batch = websites.slice(i, i + concurrency);
    console.log(`\n⚡ Batch ${Math.floor(i / concurrency) + 1}: ${batch.map(w => w.name).join(', ')}`);
    const batchResults = await Promise.allSettled(
      batch.map(website => takeScreenshot(browser, website))
    );
    for (const result of batchResults) {
      if (result.status === 'fulfilled') {
        results.push(result.value);
      } else {
        console.error(`❌ Batch error: ${result.reason?.message}`);
      }
    }
  }
  return results;
}

async function main() {
  console.log('🚀 Website Screenshot Monitor\n');
  console.log(`⏰ ${new Date().toISOString()}\n`);

  // Maak screenshots directory
  if (!existsSync(SCREENSHOTS_DIR)) {
    mkdirSync(SCREENSHOTS_DIR, { recursive: true });
  }

  // Laad websites
  if (!existsSync(WEBSITES_FILE)) {
    console.error('❌ websites.json not found!');
    console.log('Create a websites.json file with your websites:');
    console.log(JSON.stringify([{ name: 'example', url: 'https://example.com' }], null, 2));
    process.exit(1);
  }

  const allWebsites = JSON.parse(readFileSync(WEBSITES_FILE, 'utf-8'));

  if (allWebsites.length === 0) {
    console.log('⚠️  No websites configured in websites.json');
    process.exit(0);
  }

  // Handmatige test-override: SITES_FILTER=naam1,naam2 screenshot alleen die sites
  // (omzeilt de planning). Leeg bij cron → normale planning hieronder.
  const sitesFilter = (process.env.SITES_FILTER || '').split(',').map(s => s.trim()).filter(Boolean);

  // Filter websites op basis van interval en huidige tijd (Brussels-tijdzone)
  const now = new Date();
  const currentMinute = parseInt(
    new Intl.DateTimeFormat('nl-BE', { timeZone: CONFIG.timezone, minute: '2-digit' }).format(now),
    10
  );
  const currentHour = parseInt(
    new Intl.DateTimeFormat('nl-BE', { timeZone: CONFIG.timezone, hour: '2-digit', hour12: false }).format(now),
    10
  );
  const isOnTheHour = currentMinute < 15;

  let websites;
  if (sitesFilter.length > 0) {
    // Test-override actief: negeer de planning, neem precies de opgegeven sites
    websites = allWebsites.filter(w => sitesFilter.includes(w.name));
    const unknown = sitesFilter.filter(n => !allWebsites.some(w => w.name === n));
    if (unknown.length > 0) console.log(`⚠️  Onbekende site(s) in SITES_FILTER: ${unknown.join(', ')}`);
  } else if (isOnTheHour) {
    // Op het hele uur: alle sites (behalve halfHour-sites), filter interval > 60 op basis van uur
    websites = allWebsites.filter(w => {
      if (w.halfHour) return false; // deze draaien op het halve uur
      if (w.skipHours && w.skipHours.includes(currentHour)) return false;
      const interval = w.interval || 60;
      if (interval <= 60) return true;
      // Voor interval > 60 (bv. 180 = elke 3 uur): alleen als het uur deelbaar is door (interval/60)
      const hourCycle = interval / 60;
      const offset = w.offset || 0;
      return ((currentHour - offset + 24) % hourCycle) === 0;
    });
  } else {
    // Half-uur run: sites met interval <= 30 + halfHour-sites die op dit uur gepland staan
    websites = allWebsites.filter(w => {
      if (w.skipHours && w.skipHours.includes(currentHour)) return false;
      const interval = w.interval || 60;
      if (!w.halfHour && interval <= 30) return true;
      if (w.halfHour) {
        // halfHour + interval <= 60: elk uur, maar dan op het halve uur (i.p.v. het hele uur)
        if (interval <= 60) return true;
        // halfHour + interval > 60 (bv. 240): elk N uur, op het halve uur
        const hourCycle = interval / 60;
        const offset = w.offset || 0;
        return ((currentHour - offset + 24) % hourCycle) === 0;
      }
      return false;
    });
  }

  console.log(`📋 Found ${allWebsites.length} website(s) configured, ${websites.length} scheduled this run (minute=${currentMinute}, hour=${currentHour}, ${isOnTheHour ? 'full run' : 'half-hour run'})`);
  console.log(`⚡ Concurrency: ${CONFIG.concurrency} sites per batch\n`);

  // Start browser met realistische instellingen.
  // Met een DISPLAY (xvfb in de workflow) draait Chrome headed: dat verwijdert de headless-
  // fingerprint die Cloudflare/Akamai bot-detectie triggert (blocks op Nieuwsblad/GvA/VRT).
  // Zonder DISPLAY (lokaal) valt hij terug op headless.
  const browser = await puppeteer.launch({
    headless: process.env.DISPLAY ? false : 'new',
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-blink-features=AutomationControlled',
      '--window-size=1920,1080',
      '--lang=nl-NL,nl,en'
    ]
  });

  let results = [];

  try {
    results = await processInBatches(browser, websites, CONFIG.concurrency);
  } finally {
    await browser.close();
  }

  // Summary
  console.log('\n' + '='.repeat(50));
  const successful = results.filter(r => r.success).length;
  const failed = results.filter(r => !r.success).length;
  console.log(`📊 Done: ${successful} successful, ${failed} failed`);

  // Niet falen als minstens 1 screenshot is gelukt (zodat upload doorgaat)
  if (successful === 0) {
    console.error('❌ All screenshots failed!');
    process.exit(1);
  }

  if (failed > 0) {
    console.log('⚠️  Some screenshots failed, but continuing with upload...');
  }
}

main().catch(error => {
  console.error('Fatal error:', error);
  process.exit(1);
});
