// Controlled search-and-open site for browser tests.
// Usage: node fixtures/search-site.mjs [port] [--broken]
// --broken serves a wrong detail page so a correct test must fail against it.
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

export const scenario = {
  requirements: 'As a guest, search the catalog for "aurora", open the "Aurora Borealis Field Guide" result, and verify that its detail page shows the title "Aurora Borealis Field Guide" and catalog number FN-1042.',
  title: 'Aurora Borealis Field Guide',
  catalog: 'FN-1042',
};

const items = [
  { slug: 'aurora-borealis-field-guide', title: 'Aurora Borealis Field Guide', catalog: 'FN-1042', summary: 'Where and when to watch the northern lights.' },
  { slug: 'aurora-photography-basics', title: 'Aurora Photography Basics', catalog: 'FN-2210', summary: 'Camera settings for night skies.' },
  { slug: 'tidal-pools-of-the-north', title: 'Tidal Pools of the North', catalog: 'FN-3307', summary: 'Life between the tides.' },
  { slug: 'lichens-and-mosses', title: 'Lichens and Mosses', catalog: 'FN-4415', summary: 'A pocket key to small plants.' },
];

const escape = value => String(value).replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);
const page = (title, body) => `<!doctype html><html lang="en"><meta charset="utf-8"><title>${escape(title)} · Field Notes Library</title>
<body><header><a href="/">Field Notes Library</a></header><main>${body}</main></body></html>`;
// flakyFrom: the detail page turns broken from that request on, so a test passes and then fails.
// botWall: every page shows the message Zoom gives a browser it takes for a bot.
export function startFixture({ port = 0, broken = false, locatorDrift = false, flakyFrom = 0, botWall = false } = {}) {
  let detailRequests = 0;
  const searchForm = (query = '') => `<form action="/search" role="search">
<label for="${locatorDrift ? 'catalog-query' : 'q'}">${locatorDrift ? 'Find in catalog' : 'Search catalog'}</label>
<input id="${locatorDrift ? 'catalog-query' : 'q'}" name="q" type="${locatorDrift ? 'text' : 'search'}" value="${escape(query)}">
<button type="submit">Search</button></form>`;
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    const send = (status, html) => {
      response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(html);
    };
    if (botWall) {
      return send(200, page('Join', `<div role="alert">Automated bots aren't allowed to join this meeting. If this was a mistake and you are a human, sign in to join the meeting.</div>`));
    }
    if (url.pathname === '/') {
      return send(200, page('Home', `<h1>Field Notes Library</h1><p>Search the guest catalog.</p>${searchForm()}`));
    }
    if (url.pathname === '/search') {
      const query = (url.searchParams.get('q') || '').trim().toLowerCase();
      const found = query ? items.filter(item => item.title.toLowerCase().includes(query)) : [];
      const list = found.length
        ? `<ul aria-label="Search results">${found.map(item => `<li><a href="/items/${item.slug}">${escape(item.title)}</a> <span>${escape(item.summary)}</span></li>`).join('')}</ul>`
        : '<p>No results found.</p>';
      return send(200, page('Search', `${searchForm(query)}<h1>Results for “${escape(query)}”</h1><p>${found.length} result(s)</p>${list}`));
    }
    const item = items.find(entry => url.pathname === '/items/' + entry.slug);
    if (item) {
      const affected = item.catalog === scenario.catalog;
      if (affected && flakyFrom && ++detailRequests >= flakyFrom) broken = true;
      const title = affected && (broken === true || broken === 'title') ? 'Aurora Borealis Pocket Atlas' : item.title;
      const catalog = affected && (broken === true || broken === 'catalog') ? 'FN-9999' : item.catalog;
      return send(200, page(title, `<article><h1>${escape(title)}</h1>
<p>Catalog number <strong class="catalog-number sc-x7f2k9q">${escape(catalog)}</strong></p><p>${escape(item.summary)}</p>
<a href="/search?q=aurora">Back to results</a></article>`));
    }
    return send(404, page('Not found', '<h1>Not found</h1>'));
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve({ server, url: `http://127.0.0.1:${server.address().port}/`, close: () => new Promise(done => server.close(done)) });
    });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const fixture = await startFixture({ port: Number(process.argv[2] || 4180), broken: process.argv.includes('--broken') });
  console.log('Fixture at ' + fixture.url + (process.argv.includes('--broken') ? ' (broken)' : ''));
}
