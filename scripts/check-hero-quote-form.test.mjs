import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

function loadHeroHtml() {
  const distIndexPath = path.resolve(process.cwd(), 'dist', 'index.html');
  if (!existsSync(distIndexPath)) {
    return null;
  }
  return readFileSync(distIndexPath, 'utf8');
}

test('Hero.astro source defines a real GET quote form with wired hints and explainer', () => {
  const source = readFileSync(
    path.resolve(process.cwd(), 'src', 'components', 'Hero.astro'),
    'utf8'
  );
  assert.match(source, /<form[^>]*method="get"/);
  assert.match(source, /data-hero-quote-form/);
  assert.match(source, /aria-describedby="hero-quote-explainer"/);
  assert.match(
    source,
    /id="hero-pickup"[\s\S]*?name="from"[\s\S]*?aria-describedby="hero-pickup-hint"/
  );
  assert.match(
    source,
    /id="hero-dropoff"[\s\S]*?name="to"[\s\S]*?aria-describedby="hero-dropoff-hint"/
  );
  assert.match(
    source,
    /id="hero-vehicle"[\s\S]*?name="vehicle"[\s\S]*?aria-describedby="hero-vehicle-hint"/
  );
  assert.match(source, /<button[^>]*type="submit"/);
  assert.doesNotMatch(source, /var trackedLinks\s*=/);
});

test('built dist/index.html submits typed values, sanitized attribution, and GA event', (t) => {
  const html = loadHeroHtml();
  if (!html) {
    t.skip('dist/index.html not built yet; run npm run build first');
    return;
  }

  const dom = new JSDOM(html, {
    url: 'https://cartransport.au/?utm_source=google&utm_medium=cpc&utm_campaign=hero_test&utm_content=bad@example.invalid&gclid=gclid_123&email=secret@example.invalid',
    runScripts: 'outside-only',
  });
  const { window } = dom;
  try {
    const form = window.document.querySelector('form[data-hero-quote-form]');
    assert.ok(form, 'Expected hero quote form in built dist/index.html');
    assert.equal(form.getAttribute('method'), 'get');
    assert.equal(form.getAttribute('action'), 'https://quoting.cartransport.au/quote/vehicle');

    const explainerId = form.getAttribute('aria-describedby');
    const explainer = explainerId ? window.document.getElementById(explainerId) : null;
    assert.ok(explainer && explainer.textContent.trim().length > 20, 'Expected visible explainer');

    for (const [inputId, expectedName] of [
      ['hero-pickup', 'from'],
      ['hero-dropoff', 'to'],
      ['hero-vehicle', 'vehicle'],
    ]) {
      const input = window.document.getElementById(inputId);
      assert.ok(input, `Expected #${inputId}`);
      assert.equal(input.getAttribute('name'), expectedName);
      const label = window.document.querySelector(`label[for="${inputId}"]`);
      assert.ok(label, `Expected label for #${inputId}`);
      const hintId = input.getAttribute('aria-describedby');
      const hint = hintId ? window.document.getElementById(hintId) : null;
      assert.ok(hint && hint.textContent.trim().length > 0, `Expected hint #${hintId}`);
    }

    const heroScript = [...window.document.scripts].find((s) =>
      s.textContent.includes('data-hero-quote-form')
    );
    assert.ok(heroScript, 'Expected inline hero quote submit script');
    const trackedEvents = [];
    window.mmTrack = (name, params) => trackedEvents.push([name, params]);
    window.eval(heroScript.textContent);

    window.document.getElementById('hero-pickup').value = '  Brisbane QLD 4000  ';
    window.document.getElementById('hero-dropoff').value = 'Sydney NSW 2000';
    window.document.getElementById('hero-vehicle').value = 'Toyota Camry';

    form.addEventListener('submit', (event) => event.preventDefault());
    form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));

    const params = new URLSearchParams(new window.FormData(form));
    assert.equal(params.get('from'), 'Brisbane QLD 4000');
    assert.equal(params.get('to'), 'Sydney NSW 2000');
    assert.equal(params.get('vehicle'), 'Toyota Camry');
    assert.equal(params.get('source_site'), 'cartransport.au');
    assert.equal(params.get('source_path'), '/');
    assert.equal(params.get('intent_type'), 'quote_vehicle');
    assert.match(params.get('lead_intent_id'), /^li_cartransport_au_[a-z0-9]+_[a-z0-9]+$/);
    assert.equal(params.get('utm_source'), 'google');
    assert.equal(params.get('utm_medium'), 'cpc');
    assert.equal(params.get('utm_campaign'), 'hero_test');
    assert.equal(params.get('gclid'), 'gclid_123');
    assert.equal(params.has('utm_content'), false, 'PII email in utm_content must be stripped');
    assert.equal(params.has('email'), false, 'Unapproved PII param must not be forwarded');

    assert.equal(trackedEvents.length, 1);
    assert.equal(trackedEvents[0][0], 'quote_vehicle_click');
    assert.equal(trackedEvents[0][1].cta_location, 'hero_quote_card');
  } finally {
    window.close();
  }
});

test('built hero quote form reads persisted sessionStorage attribution when landing params are absent', (t) => {
  const html = loadHeroHtml();
  if (!html) {
    t.skip('dist/index.html not built yet; run npm run build first');
    return;
  }

  const dom = new JSDOM(html, {
    url: 'https://cartransport.au/',
    runScripts: 'outside-only',
  });
  const { window } = dom;
  try {
    window.sessionStorage.setItem(
      'mh_lead_attribution_v1',
      JSON.stringify({
        params: { utm_source: 'bing', msclkid: 'msclk_789', fbclid: 'should-not-pass' },
        landingPath: '/about/',
        capturedAt: Date.now(),
      })
    );
    const form = window.document.querySelector('form[data-hero-quote-form]');
    const heroScript = [...window.document.scripts].find((s) =>
      s.textContent.includes('data-hero-quote-form')
    );
    window.eval(heroScript.textContent);

    form.addEventListener('submit', (event) => event.preventDefault());
    form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));

    const params = new URLSearchParams(new window.FormData(form));
    assert.equal(params.get('utm_source'), 'bing');
    assert.equal(params.get('msclkid'), 'msclk_789');
    assert.equal(params.has('fbclid'), false, 'Placeholder click ID must be dropped');
  } finally {
    window.close();
  }
});
