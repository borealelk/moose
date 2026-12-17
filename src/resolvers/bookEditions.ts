import { politeFetch } from '../core/rateLimiter.js';
import type { Work } from '../extractors/connections.js';
export interface Context {
  id?: string;
  name: string;
  members: string[];
  albums: string[];
}

interface CatalogWork {
  key: string;
  title: string;
  author_name?: string[];
}
interface Edition {
  title: string;
  subtitle?: string;
  isbn_13?: string[];
  physical_format?: string;
  languages?: { key: string }[];
}

export const normalize = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const bookKey = (s: string) => normalize(s).replace(/^the /, '');

function sameAuthor(a: string, b: string) {
  const left = normalize(a).split(' ');
  const right = normalize(b).split(' ');
  if (left.length < 2 || left.length !== right.length || left.slice(1).join(' ') !== right.slice(1).join(' ')) return false;
  if (left[0] === right[0]) return true;
  // Allow one adjacent first-name transposition only with an exact surname and title.
  const x = left[0], y = right[0];
  if (x.length < 5 || x.length !== y.length) return false;
  const i = [...x].findIndex((c, j) => c !== y[j]);
  return x.slice(0, i) + x[i + 1] + x[i] + x.slice(i + 2) === y;
}

export function validIsbn(value: string) {
  return /^97[89]\d{10}$/.test(value) &&
    [...value].reduce((sum, digit, i) => sum + Number(digit) * (i % 2 ? 3 : 1), 0) % 10 === 0;
}

function candidates(work: Work, entries: Edition[], albums: string[]) {
  return entries.flatMap(e => {
    const isbn = e.isbn_13?.find(validIsbn);
    if (!isbn || (bookKey(e.title) !== bookKey(work.title) &&
        !(work.type === 'book' && e.subtitle && bookKey(e.title + ' ' + e.subtitle) === bookKey(work.title)))) return [];
    if (e.languages?.length && !e.languages.some(l => l.key === '/languages/eng')) return [];
    const binding = e.physical_format?.toLowerCase();
    if (binding && !/^(hardcover|paperback|hardback|trade paperback|print book)$/.test(binding)) return [];
    const album = work.type === 'comic' && e.subtitle
      ? albums.find(a => normalize(a) === normalize(e.subtitle!)) : undefined;
    if (work.type === 'comic' && !album) return [];
    const title = album ? work.title + ' — ' + album : work.title;
    if (title.length > 180) return [];
    const score = (binding ? 4 : 0) + (e.languages?.length ? 2 : 0) + (e.subtitle ? 0 : 1);
    return [{ isbn, title, album, score }];
  }).sort((a, b) => b.score - a.score || a.isbn.localeCompare(b.isbn));
}

export function retailerOffer(html: string, isbn: string, title: string) {
  for (const match of html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const root = JSON.parse(match[1]);
      for (const group of root['@graph'] ?? [root]) {
        for (const product of group.hasVariant ?? [group]) {
          if (product['@type'] !== 'Product' || product.sku !== isbn ||
              product.offers?.availability !== 'https://schema.org/InStock') continue;
          const url = new URL(product.url);
          if (url.origin !== 'https://www.barnesandnoble.com' || !/^\/w\/[\w-]+\/\d+$/.test(url.pathname)
            || url.searchParams.get('ean') !== isbn) continue;
          if (bookKey(product.name.split(' (')[0]) !== bookKey(title)) continue;
          return url.origin + url.pathname + '?ean=' + isbn;
        }
      }
    } catch { /* Ignore unrelated or malformed structured data. */ }
  }
}

export async function resolveBook(work: Work, ctx: Context, request = politeFetch, checkStock = true) {
  let author = work.author;
  if (!author.includes(' ')) {
    const members = ctx.members.filter(m => normalize(m).split(' ').at(-1) === normalize(author));
    if (members.length !== 1) return;
    author = members[0];
  }
  const trace = { subjectId: ctx.id, subjectName: ctx.name, timeoutMs: 6500, maxAttempts: 1 };
  const lookup = async (path: string) => {
    const response = await request('https://openlibrary.org' + path, { ...trace, provider: 'openlibrary' });
    if (!response.ok) throw new Error('Catalog lookup failed');
    return JSON.parse(response.bodyText);
  };
  const query = encodeURIComponent(work.title + ' ' + author);
  const docs: CatalogWork[] = (await lookup('/search.json?q=' + query + '&fields=key,title,author_name&limit=8')).docs;
  const hit = docs.find(d => /^\/works\/OL\d+W$/.test(d.key) && (bookKey(d.title) === bookKey(work.title) ||
      (work.type === 'book' && work.title.includes(':') && bookKey(d.title) === bookKey(work.title.split(':')[0])))
    && d.author_name?.some(name => sameAuthor(author, name)));
  if (!hit) return;
  const editions = candidates(work, (await lookup(hit.key + '/editions.json?limit=50')).entries, ctx.albums);
  const best = editions[0];
  if (!best) return;
  if (!checkStock) return { isbn: best.isbn, title: best.title, album: best.album };
  // Keep the exact album match even when only a secondhand search is possible.
  for (const { isbn, title, album } of editions.filter(e => e.album === best.album).slice(0, 3)) {
    try {
      const page = await request('https://www.barnesandnoble.com/w/?ean=' + isbn, {
        ...trace, provider: 'bookseller', headers: { Accept: 'text/html' },
      });
      if (page.status === 429 || page.status >= 500) break;
      const buyUrl = page.ok && retailerOffer(page.bodyText, isbn, title);
      if (buyUrl) return { isbn, title, album, buyUrl };
    } catch { break; }
  }
  return { isbn: best.isbn, title: best.title, album: best.album };
}
