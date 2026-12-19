const grid = document.querySelector('#games');
const search = document.querySelector('#search');
const status = document.querySelector('#status');

function element(tag, text, className = '') {
  const el = document.createElement(tag);
  el.textContent = text;
  el.className = className;
  return el;
}

function card(game) {
  const url = new URL(game.url);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid game link');
  const local = url.origin === 'https://bibo.run';
  const type = !local ? 'Web game' : url.hash ? 'AR trail' : url.search ? 'AR chapter' : 'AR game';
  const tile = document.createElement('article');
  const play = element('a', local ? 'Play now →' : 'Play on ' + url.hostname + ' ↗', 'play');
  play.href = local ? '../' + url.search + url.hash : url.href;
  play.rel = 'noopener noreferrer';
  const author = element('a', '@' + game.creator);
  author.href = 'https://github.com/' + encodeURIComponent(game.creator);
  const credit = element('small', 'By ');
  credit.append(author);
  tile.append(element('span', type + (game.place ? ' · ' + game.place : ''), 'tag'),
    element('h3', game.title), element('p', game.description), credit, play);
  return tile;
}

async function load() {
  const response = await fetch('./catalog.json');
  if (!response.ok) throw new Error('Catalog unavailable');
  const games = await response.json();
  function render() {
    const query = search.value.trim().toLowerCase();
    const matches = games.filter(game =>
      [game.title, '@' + game.creator, game.place, game.description].join(' ').toLowerCase().includes(query));
    grid.replaceChildren(...matches.map(card));
    status.hidden = matches.length > 0;
    status.textContent = matches.length ? '' : 'No games found. Try a different title or place.';
  }
  render();
  search.addEventListener('input', render);
}

load().catch(() => {
  search.disabled = true;
  status.hidden = false;
  status.textContent = 'Could not load the arcade. Check your connection and refresh.';
});
