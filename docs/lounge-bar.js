/* ── Ohara · lounge-bar.js — a friend's progress while you read ─────────
   Loaded after social.js by chapter.html and reader.html. Shows a small panel
   when the novel being read is your pick in a lounge. It can be minimized to a
   tab at the side of the screen, and stays that way until it is opened again.

   reader.html doesn't load style.css, so the styles are here and use the
   colour names of either page.
*/

const _BAR_KEY = 'ohara-lounge-bar'; // 'min' while minimized

const _BAR_CSS = `
.lb { position: fixed; z-index: 80; right: 0; bottom: calc(16px + env(safe-area-inset-bottom)); font-size: 13px; line-height: 1.35; }
.lb, .lb * { box-sizing: border-box; }
.lb [hidden] { display: none !important; }
.lb-panel { position: relative; width: 230px; max-height: 40vh; overflow-y: auto; margin-right: 16px; padding: 4px 12px 6px;
  background: var(--bg-card, var(--bg)); color: var(--ink); border: 1px solid var(--border); border-radius: 8px; box-shadow: 0 4px 18px rgba(0,0,0,.35); }
.lb a { display: block; padding: 6px 0; color: inherit; text-decoration: none; }
.lb a:first-of-type .lb-name { padding-right: 28px; }
.lb-name, .lb-note { display: block; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.lb-note { color: var(--ink-dim, var(--dim)); font-size: 12px; }
.lb-track { display: block; height: 4px; margin: 5px 0; border-radius: 2px; background: var(--border); overflow: hidden; }
.lb-track span { display: block; height: 100%; background: var(--gold); }
.lb button { font: inherit; color: var(--ink-dim, var(--dim)); background: none; border: 0; cursor: pointer; }
.lb-min { position: absolute; z-index: 1; top: 0; right: 0; width: 40px; height: 36px; }
.lb-min svg { width: 16px; height: 16px; vertical-align: middle; }
.lb .lb-tab { display: block; min-width: 40px; min-height: 44px; padding: 6px 8px; color: var(--gold); font-weight: 700;
  background: var(--bg-card, var(--bg)); border: 1px solid var(--border); border-right: 0; border-radius: 8px 0 0 8px; box-shadow: 0 4px 18px rgba(0,0,0,.35); }
.lb-tab .lb-track { width: 24px; margin: 4px auto 0; }
.lb :is(a, button):focus-visible { outline: 2px solid var(--gold); outline-offset: -2px; }
@media print { .lb { display: none; } }
`;

function _barPercent(r) {
  return r.place && r.place.at && r.total ? Math.min(100, Math.max(1, Math.round(r.place.chapter / r.total * 100))) : 0;
}

// "Ch 1,204 · 17 ahead", or the other novel's name when they read a different one
function _barNote(r, slug) {
  if (!r.novel) return 'Hasn\'t picked a novel yet';
  const other = r.novel !== slug && r.title ? `${r.title} · ` : '';
  if (!r.place || !r.place.at) return `${other}Not started`;
  const at = `Ch ${r.place.chapter.toLocaleString()}`;
  if (r.novel !== slug) return `${other}${at}`;
  const gap = r.place.chapter - getProgress(slug).chapter;
  return `${at} · ${gap === 0 ? 'same as you' : `${Math.abs(gap).toLocaleString()} ${gap > 0 ? 'ahead' : 'behind'}`}`;
}

async function startLoungeBar(slug) {
  if (typeof auth === 'undefined' || !auth.currentUser || !navigator.onLine) return;
  let box = null, novels = null;

  function build() {
    const style = document.createElement('style');
    style.textContent = _BAR_CSS;
    document.head.appendChild(style);
    box = document.createElement('aside');
    box.className = 'lb';
    box.setAttribute('aria-label', 'Lounge progress');
    box.innerHTML = `
      <div class="lb-panel">
        <button type="button" class="lb-min" aria-label="Minimize lounge progress" title="Minimize">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 6l6 6-6 6M19 5v14"/></svg>
        </button>
        <div class="lb-rows"></div>
      </div>
      <button type="button" class="lb-tab"></button>`;
    const size = (min, focus) => {
      box.querySelector('.lb-panel').hidden = min;
      box.querySelector('.lb-tab').hidden = !min;
      document.body.style.paddingBottom = min ? '' : '120px'; // the page's last buttons scroll clear of it
      if (focus) box.querySelector(min ? '.lb-tab' : '.lb-min').focus({ preventScroll: true });
    };
    box.querySelector('.lb-min').addEventListener('click', () => { localStorage.setItem(_BAR_KEY, 'min'); size(true, true); });
    box.querySelector('.lb-tab').addEventListener('click', () => { localStorage.removeItem(_BAR_KEY); size(false, true); });
    document.body.appendChild(box);
    size(localStorage.getItem(_BAR_KEY) === 'min');
  }

  async function refresh() {
    const readers = await loungeReaders(slug);
    if (!readers.length) { // none, or the lounge has closed
      if (box) { box.remove(); box = null; document.body.style.paddingBottom = ''; }
      return;
    }
    novels ||= (await loadIndex()).novels;
    const filterOn = sessionStorage.getItem('ohara-filter') !== 'off';
    for (const r of readers) {
      const novel = novels.find(n => n.slug === r.novel);
      r.total = novel ? novel.totalChapters : 0;
      r.title = !novel || (filterOn && hasBlockedTag(novel)) ? '' : novel.title;
    }
    if (!box) build();
    const track = r => `<span class="lb-track"><span style="width:${_barPercent(r)}%"></span></span>`;
    box.querySelector('.lb-rows').innerHTML = readers.map(r => `
      <a href="lounge.html?id=${encodeURIComponent(r.lounge)}" title="Open lounge">
        <strong class="lb-name">${esc(r.name)}</strong>${track(r)}<span class="lb-note">${esc(_barNote(r, slug))}</span>
      </a>`).join('');
    const tab = box.querySelector('.lb-tab');
    tab.innerHTML = readers.length > 1 ? String(readers.length) : `${esc(r0(readers))}${track(readers[0])}`;
    tab.title = 'Show lounge progress';
    tab.setAttribute('aria-label', `Show progress of ${readers.map(r => r.name).join(', ')}`);
  }
  const r0 = readers => [...readers[0].name.trim()][0].toUpperCase();
  const quietly = () => refresh().catch(e => console.warn('[ohara] lounge bar not updated:', e));

  await quietly();
  keepFresh(quietly, 30);
}
