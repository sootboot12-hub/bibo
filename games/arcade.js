const grid = document.querySelector('#games');
const search = document.querySelector('#search');
const status = document.querySelector('#status');
const details = document.querySelector('#game-info');
const submit = document.querySelector('#submit');
const template = document.querySelector('#card');
const filters = document.querySelectorAll('[data-filter]');
const views = document.querySelectorAll('[data-view]');
const covers = ['find', 'harbor', 'bamboo', 'kitsune', 'sunrise', 'summit'];
const storageKey = 'bibo.arcade.v1';
let games = [];
let filter = 'all';
let layout = 'grid';
const favorites = new Set();
let recent = [];

try {
  const saved = JSON.parse(localStorage.getItem(storageKey));
  if (saved?.layout === 'list') layout = 'list';
  if (Array.isArray(saved?.favorites)) saved.favorites.forEach(url => favorites.add(url));
  if (Array.isArray(saved?.recent)) recent = saved.recent;
} catch { /* Private browsing or unreadable local data. */ }

function save() {
  try {
    localStorage.setItem(storageKey, JSON.stringify({ layout, favorites: [...favorites], recent }));
  } catch { /* The controls still work in memory. */ }
}

function describe(game) {
  const url = new URL(game.url);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid game link');
  const local = url.origin === 'https://bibo.run';
  const chapter = local && !url.hash && Number(url.searchParams.get('chapter'));
  const cover = local && !url.hash ? covers[(chapter || 1) - 1] : null;
  const type = !local ? 'Web game' : url.hash ? 'AR trail' : chapter ? 'AR chapter' : 'AR game';
  const label = [type, game.place || (!local ? url.hostname : chapter ? '6 stops' : '')].filter(Boolean).join(' · ');
  const href = local ? '../' + url.search + url.hash : url.href;
  return { ...game, cover, label, href, local, host: url.hostname };
}

function launch(link, game) {
  link.href = game.href;
  link.setAttribute('aria-label', 'Play ' + game.title + (game.local ? '' : ' on ' + game.host));
  link.onclick = () => {
    recent = [game.url, ...recent.filter(url => url !== game.url)].slice(0, 40);
    save();
    if (details.open) details.close();
  };
}

function showInfo(game) {
  document.querySelector('#game-title').textContent = game.title;
  const creator = document.querySelector('#creator');
  creator.textContent = '@' + game.creator;
  creator.href = 'https://github.com/' + encodeURIComponent(game.creator);
  document.querySelector('#description').textContent = game.description;
  document.querySelector('#destination').textContent = game.label +
    (game.local && game.href !== '../' ? ' · Starts a new trail' : '');
  const start = document.querySelector('#start');
  start.textContent = game.local ? 'Play now' : 'Play on ' + game.host + ' ↗';
  launch(start, game);
  details.showModal();
}

function card(game) {
  const tile = template.content.firstElementChild.cloneNode(true);
  const cover = tile.querySelector('.cover');
  cover.textContent = game.title.split(/\s+/).slice(0, 2).map(word => word[0]).join('').toUpperCase();
  if (game.cover) {
    const img = new Image();
    img.alt = '';
    img.src = './covers/' + game.cover + '.webp';
    img.onerror = () => img.remove();
    cover.append(img);
  }
  tile.querySelector('h2').textContent = game.title;
  tile.querySelector('small').textContent = game.label;
  launch(tile.querySelector('.launch'), game);

  const info = tile.querySelector('.details');
  info.setAttribute('aria-label', 'Details for ' + game.title);
  info.onclick = () => showInfo(game);
  const favorite = tile.querySelector('.favorite');
  favorite.setAttribute('aria-label', 'Favorite ' + game.title);
  favorite.setAttribute('aria-pressed', favorites.has(game.url));
  favorite.onclick = () => {
    if (!favorites.delete(game.url)) favorites.add(game.url);
    save();
    favorite.setAttribute('aria-pressed', favorites.has(game.url));
    if (filter === 'favorites') {
      const next = tile.nextElementSibling || tile.previousElementSibling;
      tile.remove();
      if (!next) render();
      (next?.querySelector('.favorite') || document.querySelector('[data-filter="favorites"]')).focus();
    }
  };
  return tile;
}

function render() {
  const query = search.value.trim().toLowerCase();
  const matches = games.filter(game => {
    if (filter === 'favorites' && !favorites.has(game.url)) return false;
    if (filter === 'recent' && !recent.includes(game.url)) return false;
    return [game.title, '@' + game.creator, game.label, game.description].join(' ').toLowerCase().includes(query);
  });
  if (filter === 'recent') matches.sort((a, b) => recent.indexOf(a.url) - recent.indexOf(b.url));
  grid.replaceChildren(...matches.map(card));
  status.hidden = matches.length > 0;
  status.textContent = query ? 'No matches. Try another title, creator or place.'
    : filter === 'favorites' ? 'Tap the heart on a game to save it here.'
    : filter === 'recent' ? 'Games you launch will appear here.' : 'No games available.';
}

function changeView(view) {
  layout = view;
  grid.dataset.layout = view;
  for (const button of views) button.setAttribute('aria-pressed', button.dataset.view === view);
}

async function load() {
  const response = await fetch('./catalog.json');
  if (!response.ok) throw new Error('Catalog unavailable');
  games = (await response.json()).map(describe);
  document.querySelector('#count').textContent = games.length;
  for (const button of filters) button.onclick = () => {
    filter = button.dataset.filter;
    for (const tab of filters) tab.setAttribute('aria-pressed', tab === button);
    render();
  };
  search.addEventListener('input', render);
  window.addEventListener('pageshow', event => {
    if (event.persisted && filter === 'recent') render();
  });
  render();
}

changeView(layout);
for (const button of views) button.onclick = () => {
  changeView(button.dataset.view);
  save();
};
document.querySelector('#add').onclick = () => submit.showModal();
if (location.hash === '#submit') submit.showModal();
load().catch(() => {
  search.disabled = true;
  status.hidden = false;
  status.textContent = 'Could not load the arcade. Check your connection and refresh.';
});
