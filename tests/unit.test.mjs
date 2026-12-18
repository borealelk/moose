import { harvestSongs } from '../src/harvesters/songs.ts';
import { songTitles, claimsFromProse } from '../src/extractors/songClaims.ts';
import { wikiEvidence } from '../src/harvesters/wikiEvidence.ts';
import { extractRelationships } from '../src/extractors/relationships.ts';
import { splitArtists } from '../src/core/storyBenchmark.ts';
import { resolveStoryBooks, retailerOffer } from '../src/resolvers/storyBooks.ts';
import { extractConnections } from '../src/extractors/connections.ts';
import { config, providerMode, resolveActiveLlmProvider } from '../src/config.ts';
import { extractLatentObjectLeads } from '../src/extractors/latentExtractor.ts';
import { matchesLeadText } from '../src/resolvers/reverb.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { webhookHeaders } from '../src/core/webhook.ts';

test('signs exact timestamp and UTF-8 body', () => {
  const headers = webhookHeaders('{"name":"Björk"}', 'key', '123');
  assert.equal(headers['X-Moose-Timestamp'], '123');
  assert.equal(headers['X-Moose-Signature'],
    createHmac('sha256', 'key').update('123.{"name":"Björk"}').digest('hex'));
});

test('standalone callbacks do not advertise a signature without a key', () => {
  assert.deepEqual(webhookHeaders('{}'), { 'Content-Type': 'application/json' });
});

test('missing, legacy auto and invalid modes do not activate inherited credentials', t => {
  const original = { ...config.llm };
  t.after(() => Object.assign(config.llm, original));
  Object.assign(config.llm, { openaiApiKey: 'present', geminiApiKey: 'present', ollamaModel: 'present' });
  for (const mode of [undefined, '', 'auto', 'none', 'typo']) {
    config.llm.provider = providerMode(mode);
    assert.equal(resolveActiveLlmProvider(), 'none');
  }
  assert.equal(providerMode('openai'), 'openai');
});

test('deterministic extraction skips the model and rejects names, places and headlines', async t => {
  const prior = config.llm.provider;
  t.after(() => { config.llm.provider = prior; });
  config.llm.provider = 'none';
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw Error('unexpected request'); });
  const signals = [{
    source: 'wikipedia', signalType: 'lore_text', title: 'Tour',
    content: 'Vans Warped Tour 2012. Gretsch Drums. Orange County. Orange 9mm. Orange Blossom Special. Marshall Bruce Mathers III. ' +
      'Marshall Mathers LP. Jackson Once Pitched. Nike Collabs at Paris. Adidas Rock. ' +
      'Gibson Flying V. Fender Stratocaster In London. Boss DS-1 and Orange Rockerverb 50. Nike Air Max 90.',
  }];
  const run = () => extractLatentObjectLeads({ name: 'Artist' }, signals, {}, {});
  const first = await run();
  assert.deepEqual(first.map(lead => lead.name), [
    'Gibson Flying V', 'Fender Stratocaster', 'Orange Rockerverb 50', 'Boss DS-1', 'Nike Air Max 90',
  ]);
  assert.deepEqual(await run(), first);
  assert.equal(fetch.mock.callCount(), 0);
});

test('member matching requires a complete name while tolerating accents and punctuation', () => {
  const by = associatedPerson => ({ associatedPerson });
  assert.equal(matchesLeadText('Fender Champion II 50', 'Fender', by('Will Champion')), false);
  assert.equal(matchesLeadText('Swan Leg Drum Throne', 'Rogers', by('Will Swan')), false);
  assert.equal(matchesLeadText('Tre Cool Signature Drum Sticks', 'Zildjian', by('Tré Cool')), true);
  assert.equal(matchesLeadText('Albert Hammond Jr. Signature', 'Fender', by('Albert Hammond, Jr.')), true);
});

test('a manufacturer alone does not confirm a gear model', () => {
  assert.equal(matchesLeadText('Player II Jaguar', 'Fender', { searchQuery: 'Fender Stratocaster' }), false);
  assert.equal(matchesLeadText('Player II Jaguar', 'Fender', { searchQuery: 'Fender Jaguar' }), true);
  assert.equal(matchesLeadText('WH10V3 Wah', 'Ibanez', { searchQuery: 'Ibanez WH-10' }), true);
  assert.equal(matchesLeadText('WH100 Wah', 'Ibanez', { searchQuery: 'Ibanez WH-10' }), false);
});

test('stories require direct evidence on a matching artist page and deduplicate passages', () => {
  const signal = { source: 'wikipedia', signalType: 'lore_text',
    sourceUrl: 'https://en.wikipedia.org/wiki/Night_Ferry_(band)#History',
    content: "The album's hidden track is based on the J. Jones novel Deep Water ." };
  const extract = patch => extractConnections('Night Ferry', [{ ...signal, ...patch }]);
  assert.deepEqual(extractConnections('Night Ferry', [signal, signal]), [{
    kind: 'Reading list', title: 'Deep Water', sourceUrl: signal.sourceUrl,
    work: { type: 'book', title: 'Deep Water', author: 'J. Jones' },
    story: 'The inspiration for a hidden track came from J. Jones’s novel Deep Water.',
  }]);
  for (const sourceUrl of ['https://en.wikipedia.org/wiki/Night_Ferry_(novel)',
    'https://en.wikipedia.org.evil.test/wiki/Night_Ferry', 'https://en.wikipedia.org/wiki/%ZZ']) {
    assert.deepEqual(extract({ sourceUrl }), []);
  }
  assert.deepEqual(extract({ content: 'The novel Deep Water was a bestseller.' }), []);
  assert.deepEqual(extract({ signalType: 'product' }), []);
});

test('song origin rules use names and places from the passage', () => {
  const [story] = extractConnections('Night Ferry', [{
    source: 'wikipedia', signalType: 'lore_text', sourceUrl: 'https://en.wikipedia.org/wiki/Night_Ferry_(band)',
    content: 'Commenting on the track "Dusk", singer Lea Stone said it was inspired by an encounter she had with North Star’s actor Pat Rose in a cafe in Dublin.',
  }]);
  assert.equal(story.story, 'Singer Lea Stone traced the song back to meeting Pat Rose from North Star in a cafe in Dublin.');
});

test('unseen songs resolve by title, author and ISBN, skipping false positives', async () => {
  const story = extractConnections('Night Ferry', [{ source: 'wikipedia', signalType: 'lore_text',
    sourceUrl: 'https://en.wikipedia.org/wiki/Night_Ferry',
    content: 'The song “Blue Hour” was inspired by the novel Sea Glass by Jessie Jones.' }])[0];
  assert.equal(story.work.song, 'Blue Hour');
  const ctx = { id: 'id', name: 'Night Ferry', members: [], albums: [] };
  const isbn = '9780306406157';
  const url = 'https://www.barnesandnoble.com/w/sea-glass/1?ean=' + isbn;
  const product = { '@type': 'Product', name: 'Sea Glass', sku: isbn, url,
    offers: { availability: 'https://schema.org/InStock' } };
  const html = '<script type="application/ld+json">' + JSON.stringify({ '@graph': [{ hasVariant: [product] }] }) + '</script>';
  const responses = [
    JSON.stringify({ docs: [{ key: '/works/OL1W', title: 'Sea Glass', author_name: ['Jo Jones'] },
      { key: '/works/OL2W', title: 'Sea Glass', author_name: ['Jessie Jones'] }] }),
    JSON.stringify({ entries: [{ title: 'Sea Glass', isbn_13: ['9780306406158', isbn] }] }), html,
  ];
  const calls = [];
  const [result] = await resolveStoryBooks([story], ctx, async u => {
    calls.push(u);
    return { ok: true, status: 200, bodyText: responses.shift() };
  });
  assert.match(calls[1], /OL2W/);
  assert.equal(result.edition.buyUrl, url);
  assert.equal(retailerOffer(html.replace('InStock', 'OutOfStock'), isbn, 'Sea Glass'), undefined);
  assert.equal(retailerOffer(html, isbn, 'Other'), undefined);
  assert.deepEqual(await resolveStoryBooks([story], ctx, async () => { throw Error('offline'); }), [story]);
});

test('comic requires a unique member and an exact album subtitle before an ISBN search', async () => {
  const story = { work: { type: 'comic', title: 'Sea Glass', author: 'Jones' } };
  const ctx = { id: 'id', name: 'Night Ferry', members: ['Jessie Jones'], albums: ['Silver Tide'] };
  const request = async url => {
    if (url.includes('barnesandnoble')) return { ok: false, status: 404 };
    const body = url.includes('search.json')
      ? { docs: [{ key: '/works/OL1W', title: 'Sea Glass', author_name: ctx.members }] }
      : { entries: [{ title: 'Sea Glass', subtitle: 'Silver Tide', isbn_13: ['9780306406157'] }] };
    return { ok: true, bodyText: JSON.stringify(body) };
  };
  const [match] = await resolveStoryBooks([story], ctx, request);
  assert.equal(match.edition.album, 'Silver Tide');
  assert.equal(match.edition.buyUrl, undefined);
  assert.deepEqual(await resolveStoryBooks([story], { ...ctx, albums: ['Silver'] }, request), [story]);
  assert.deepEqual(await resolveStoryBooks([story], { ...ctx, members: ['Jo Jones', 'Jessie Jones'] }, request), [story]);
});

test('blind split excludes known aliases and keeps balanced cohorts independent of input order', () => {
  const candidates = ['folk', 'electronic'].flatMap((category, i) =>
    ['The Déjà Vu (band)', 'North', 'North (group)', 'West', 'South', 'East', 'Bay'].map((name, j) => ({
      category, pageid: 10 * i + j, title: j ? category + ' ' + name : name,
    })));
  const sample = splitArtists(candidates, ['Deja Vu'], 2);
  assert.deepEqual(sample, splitArtists(candidates.reverse(), ['Deja Vu'], 2));
  const names = [...sample.baseline, ...sample.reserve].map(a => a.name);
  assert.equal(new Set(names).size, 8);
  assert.ok(names.every(name => !name.includes('Déjà')));
  for (const cohort of [sample.baseline, sample.reserve]) {
    assert.equal(cohort.filter(a => a.category === 'folk').length, 2);
    assert.equal(cohort.filter(a => a.category === 'electronic').length, 2);
  }
  assert.throws(() => splitArtists(candidates, ['Deja Vu'], 3), /Too few/);
});

test('group disambiguation and cross-media origins generalize to unfamiliar names', () => {
  const find = content => extractConnections('Moonlit Pier', [{ content, source: 'wikipedia',
    signalType: 'lore_text', sourceUrl: 'https://en.wikipedia.org/wiki/Moonlit_Pier_(Icelandic_band)' }]);
  assert.equal(find('They recorded "North" for the soundtrack of the video game Dark Seas.')[0].kind, 'Soundtrack');
  assert.deepEqual(find('They took their name from the novel White Harbour by Kim Tan.')[0].work,
    { type: 'book', title: 'White Harbour', author: 'Kim Tan' });
  assert.deepEqual(find('The singer mentioned the video game Dark Seas and a novel.'), []);
});

const evidence = body => wikiEvidence('<h2 id="Recording">Recording</h2><p>' + body + '</p>',
  'Night Ferry', 'https://en.wikipedia.org/wiki/Night_Ferry', 123);

test('preserves linked works, revision and exact evidence spans past the old section limit', () => {
  const html = '<table><tr><td>They collaborated with <a href="/wiki/Spam">Spam</a>.</td></tr></table>' +
    '<h2 id="On_screen">On screen</h2><p>' + 'Unrelated material. '.repeat(200) + '</p>' +
    '<p>Earlier news. “North” appeared in the film <i><a href="/wiki/South_(film)">South &amp; West</a></i>.' +
    '<sup><a href="#cite_note-2">2</a></sup></p><h2 id="References">References</h2><p>"North" sampled "Noise".</p>' +
    '<li id="cite&#95;note-2"><a href="#cite_ref-2">^</a><a href="https://example.org/interview?a=1&amp;b=2">Interview</a></li>';
  const signals = wikiEvidence(html, 'Night Ferry', 'https://en.wikipedia.org/wiki/Night_Ferry', 123);
  assert.equal(signals.length, 1);
  const [r] = extractRelationships('Night Ferry', signals[0]);
  assert.equal(r.relation, 'featured_in');
  assert.equal(r.to.type, 'film');
  assert.equal(r.to.name, 'South & West');
  assert.equal(r.to.page, 'South_(film)');
  assert.equal(r.evidence.revision, 123);
  assert.deepEqual(r.evidence.references, ['cite_note-2']);
  assert.deepEqual(r.evidence.citationLinks, [{ id: 'cite_note-2', url: 'https://example.org/interview?a=1&b=2' }]);
  assert.match(r.evidence.sourceUrl, /#On_screen$/);
  const passage = signals[0].payload.passages[r.evidence.paragraph];
  assert.equal(passage.text.slice(r.evidence.start, r.evidence.end).trim(), r.evidence.excerpt);
});

test('samples are directional and reject negation, disputed facts and unrelated sentences', () => {
  const relations = body => evidence(body).flatMap(s => extractRelationships('Night Ferry', s));
  for (const phrase of ['"North" sampled "South".', '"South" was sampled in "North".',
    'A DJ sampled "South" for the song "North".']) {
    const [r] = relations(phrase);
    assert.deepEqual([r.from.name, r.relation, r.to.name], ['North', 'samples', 'South']);
  }
  for (const phrase of ['"North" never sampled "South".', '"North" sampled "South".<sup>citation needed</sup>',
    'They played "North". The sample is "South".']) assert.deepEqual(relations(phrase), []);
});

test('roles separate creators from styles and cover songs from their original performers', () => {
  const [s] = evidence('The album artwork was illustrated by <a href="/wiki/Art">Surrealist</a> artist <a href="/wiki/Name">Sam Lee</a>. ' +
    'They released a cover of <a href="/wiki/West">West</a> song "Northern Lights".');
  const rels = extractRelationships('Night Ferry', s);
  assert.deepEqual(rels.map(r => r.to.name), ['Sam Lee', 'Northern Lights']);
  assert.equal(extractConnections('Other', [s]).length, 0);
  assert.equal(extractConnections('Night Ferry', [s, s]).length, 2);
});

test('binds works instead of possessive publishers and retains game names', () => {
  const [signal] = evidence('Their song "Morning" was included on the soundtrack for <a href="/wiki/Pub">Maple</a>’s <i>Cloud Valley</i>. ' +
    'The group took its name from the <a href="/wiki/Drift">Drift</a> video game series.');
  assert.deepEqual(extractRelationships('Night Ferry', signal).map(r => [r.relation, r.to.name]), [
    ['featured_in', 'Cloud Valley'], ['named_after', 'Drift'],
  ]);
});

test('rejects credit modifiers and preserves version and release context', () => {
  const [s] = evidence('The EP <i>Fog</i> was produced by <a href="/wiki/Alto">Alto</a> producer Sam Jones. ' +
    'The demo version of the song "Rise" was included on the soundtrack for the video game <i>Sky</i>. ' +
    'The band collaborated with artist <a href="/wiki/Pat">Pat Lane</a> to create the concept album <i>Tall Towers</i>.');
  const relations = extractRelationships('Night Ferry', s);
  assert.deepEqual(relations.map(r => r.relation), ['produced_by', 'featured_in', 'collaborated_with']);
  assert.equal(relations[0].to.name, 'Sam Jones');
  assert.equal(relations[1].version, 'demo');
  assert.equal(relations[2].release.name, 'Tall Towers');
  const [direct] = evidence('The album <i>Fog</i> was produced by <a href="/wiki/Pat">Pat Lane</a>.');
  assert.equal(extractRelationships('Night Ferry', direct)[0].to.name, 'Pat Lane');
});

test('plain, quoted and linked titles bind the same way without losing provenance', () => {
  for (const label of ['Morning Mist', '"Morning Mist"', '<a href="/wiki/Morning">Morning Mist</a>']) {
    const [s] = evidence('Their single ' + label + ' was featured as a soundtrack in <a href="/wiki/N">Northwind</a>’s video game <i>Low Tide</i>.');
    const [r] = extractRelationships('Night Ferry', s);
    assert.deepEqual([r.from.name, r.relation, r.to.name], ['Morning Mist', 'featured_in', 'Low Tide']);
    assert.equal(s.payload.passages[0].text.slice(r.evidence.start, r.evidence.end).trim(), r.evidence.excerpt);
  }
});

test('cover and sample arguments tolerate modifiers without reversing attribution', () => {
  const [s] = evidence('They covered East Coast’s 1980 hit "Wave". They sampled Ocean’s "Bridge" guitar riff on "Mist".');
  const results = extractRelationships('Night Ferry', s);
  assert.deepEqual(results.map(r => [r.from.name, r.relation, r.to.name]),
    [['Night Ferry', 'covered', 'Wave'], ['Mist', 'samples', 'Bridge']]);
  for (const phrase of ['Before forming Night Ferry, they recorded a cover of "Dusk".',
    'Their record was on the cover of the magazine "Window".',
    'They had a single idea about the film <i>Horizon</i>.',
    'Their song "Wave" might have appeared in the film <i>Horizon</i>.']) {
    assert.deepEqual(extractRelationships('Night Ferry', evidence(phrase)[0]), []);
  }
});

test('a change of performer does not transfer a cover credit or a physical release', () => {
  const [s] = evidence('They released a cover of "Glass" as a limited edition 12-inch vinyl single, by South, who previously covered "Rain". ' +
    'The members of Night Ferry appeared in a video for another band’s cover of "Sun".');
  const results = extractRelationships('Night Ferry', s);
  assert.equal(results.length, 1);
  assert.equal(results[0].to.name, 'Glass');
  assert.equal(results[0].format, 'limited edition 12-inch vinyl single');
});

test('a qualifying brand alone does not identify the object behind an artist name', () => {
  const [s] = evidence('The name was taken from a <a href="/wiki/Example">Example</a> toy train.');
  assert.deepEqual(extractRelationships('Night Ferry', s), []);
});

test('song selection deduplicates without truncation and treats aliases and reversed samples conservatively', () => {
  assert.deepEqual(songTitles(['  Rain ', 'rain', 'Bad|title', 3, 'Haze', 'Dawn', 'Dusk']), ['Rain','Haze','Dawn','Dusk']);
  const evidence = { source: 'genius', tier: 'community', url: 'https://genius.com/1' };
  assert.deepEqual(claimsFromProse('Rain', '"Sun" samples "Rain". The song never sampled "Fire".', evidence), []);
  assert.equal(claimsFromProse('Rain', 'This song was inspired by the novel Clocks by Jo Pratt.', evidence)[0].author, 'Jo Pratt');
});

test('song research isolates annotation leads, strips raw fragments and checks independent direction', async () => {
  const subject = { name: 'Night Ferry', blueprint: 'music-artist', context: { songs: ['Moon Tide'] } };
  const id = '12345678-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const recording = { id, title: 'Moon Tide', 'artist-credit': [{ artist: { name: 'Night Ferry', id } }] };
  const response = body => ({ ok: true, bodyText: JSON.stringify(body) });
  let wikiArtist = 'Night Ferry', direction = 'forward';
  const request = async (url, opts) => {
    const u = new URL(url);
    if (u.hostname === 'api.genius.com') {
      assert.equal(opts.headers.Authorization, 'Bearer dummy');
      if (u.pathname === '/search') return response({ response: { hits: [{ type: 'song', result: {
        title: 'Moon Tide', id: 4, primary_artist: { id: 9, name: 'Night Ferry' },
      } }] } });
      return response({ response: { referents: [{ annotatable: { id: 4 }, fragment: 'PRIVATE_FRAGMENT',
        annotations: [{ id: 10, body: { plain: 'This song samples “Blue Glass”. PRIVATE_BODY' } },
          { id: 11, verified: true, authors: [{ user: { artist: { id: 9 } } }],
            body: { plain: 'The track samples "No Evidence".' } }] }] } });
    }
    assert.equal(opts.headers, undefined);
    if (u.hostname === 'musicbrainz.org') {
      if (u.searchParams.has('query')) return response({ recordings: [recording] });
      return response({ ...recording, relations: [{ type: 'samples material', direction,
        recording: { title: 'Blue Glass', id: '87654321-aaaa-aaaa-aaaa-aaaaaaaaaaaa' } }] });
    }
    if (u.searchParams.get('action') === 'query') return response({ query: { pages: { 7: {
      title: 'Moon Tide (song)', extract: '"Moon Tide" is a song by ' + wikiArtist + '.', pageid: 7,
    } } } });
    return response({ parse: { pageid: 7, text: { '*': '<p>The track samples "Blue Glass".</p>' } } });
  };
  const [s] = await harvestSongs(subject, { musicbrainzId: id }, subject.context.songs, request, 'dummy');
  assert.equal(s.payload.connections.length, 1);
  assert.equal(s.payload.connections[0].corroborated, true);
  assert.equal(s.payload.article[0].passages[0].text, 'The track samples "Blue Glass".');
  assert.deepEqual(s.payload.leads.map(l => [l.tier,l.supported]), [['community',true],['primary',false]]);
  assert.doesNotMatch(JSON.stringify(s), /PRIVATE_|dummy/);
  wikiArtist = 'Night Ferry Tribute';
  direction = 'backward';
  const [other] = await harvestSongs(subject, { musicbrainzId: id }, subject.context.songs, request, 'dummy');
  assert.deepEqual(other.payload.connections, []);
  assert.equal(other.payload.leads[0].supported, false);
  wikiArtist = 'Other Night Ferry';
  assert.deepEqual((await harvestSongs(subject, {}, subject.context.songs, request, ''))[0].payload.connections, []);
  wikiArtist = 'Canadian rock band Night Ferry';
  assert.equal((await harvestSongs(subject, {}, subject.context.songs, request, ''))[0].payload.connections.length, 1);
  const [offline] = await harvestSongs(subject, {}, subject.context.songs, async () => { throw Error('offline'); }, '');
  assert.deepEqual(offline.payload.unavailable, ['wikipedia', 'musicbrainz']);
  assert.deepEqual(offline.payload.connections, []);
  assert.deepEqual(await harvestSongs({ ...subject, blueprint: 'generic' }, {}, [], request, 'dummy'), []);
});

test('generic traversal caps depth and size and breaks cycles and shared descendants', async () => {
  const { traverse } = await import('../src/core/traversal.ts');
  const children = n => ({ owner: ['a','b'], a: ['owner','part'], b: ['part'], part: ['extra'] })[n] ?? [];
  const walk = (depth, nodes) => traverse('owner', n => n, children, { depth, nodes });
  assert.deepEqual(walk(2, 20), [['owner'],['owner','a'],['owner','b'],['owner','a','part']]);
  assert.equal(walk(5, 2).length, 2);
});

test('one artist expands a release batch, checks member identity, skips cached songs and ignores supplied titles', async () => {
  const { expandArtist } = await import('../src/harvesters/artistGraph.ts');
  const id = n => '12345678-aaaa-aaaa-aaaa-aaaaaaaaaaa' + n;
  const name = 'Night Ferry';
  const ctx = { subject: { name, blueprint: 'music-artist', context: { songs: ['Injected'] } },
    accumulatedMetadata: { musicbrainzId: id(0), members: [{ name: 'Pat Lane', mbid: id(1) }] }, existingSignals: [] };
  const credit = [{ artist: { id: id(0), name } }];
  const tracks = ['A','B','C','Hidden','Unrelated'].map((title,i) => ({ recording: { title, id: id(i+2),
    'artist-credit': i === 4 ? [] : credit, relations: i < 3 ? [] : [{ type: 'samples material', direction: 'forward',
      recording: { id: id(9), title: 'Found Object' } }] } }));
  const album = { 'artist-credit': credit, 'release-group': { title: 'Night', id: id(7), 'primary-type': 'Album' },
    media: [{ tracks }] };
  const urls = [];
  let band = 'Night_Ferry';
  const request = async url => {
    urls.push(decodeURIComponent(url));
    const data = url.includes('/release?') ? { releases: [album,album], 'release-count': 8 } :
      url.includes('action=parse') ? { parse: { title: 'Pat Lane', text: {
        '*': '<p>Musician with <a href="/wiki/' + band + '">band</a>.</p><h2>Equipment</h2><p>Lane plays a Fender Jazzmaster guitar.</p>',
      } } } : {};
    return { ok: true, bodyText: JSON.stringify(data) };
  };
  const signals = await expandArtist(ctx, [], request, '');
  assert.equal(urls.length, 6);
  assert.ok(!urls.join().includes('Injected'));
  const gear = signals.find(s => s.source === 'member-equipment');
  assert.equal(gear.payload.member, 'Pat Lane');
  const hits = signals.filter(s => s.payload.connections?.length);
  assert.deepEqual(hits.map(s => s.title), ['Hidden']);
  assert.deepEqual(hits[0].payload.path.map(p => p.name), [name,'Night','Hidden']);
  band = 'Another_Group';
  urls.length = 0;
  assert.deepEqual(hits[0].payload.unavailable, []);
  const page = await expandArtist(ctx, signals, request, '');
  assert.ok(urls[0].includes('offset=2'));
  assert.equal(urls.length, 1); // A completed member is not refetched on the next release page.
  assert.deepEqual(page.map(s => s.signalType), ['catalog_page']);
});

test('artist article supplies candidates when the catalog fails', async () => {
  const { expandArtist } = await import('../src/harvesters/artistGraph.ts');
  const ctx = { subject: { name: 'Night Ferry', blueprint: 'music-artist', context: {} },
    accumulatedMetadata: { musicbrainzId: '12345678-aaaa-aaaa-aaaa-aaaaaaaaaaaa' },
    existingSignals: [{ source: 'wikipedia', title: 'Night Ferry — Overview', content: 'Their single "Moon Tide" charted.' }] };
  const signals = await expandArtist(ctx, [], async () => { throw Error('offline'); }, '');
  assert.deepEqual(signals.filter(s => s.signalType === 'song_evidence').map(s => s.title), ['Moon Tide']);
  const cursor = signals.at(-1).payload;
  assert.equal(cursor.nextOffset, 0);
  assert.equal(cursor.catalogFailures, 1);
  assert.ok(cursor.delaySeconds >= 59);
  assert.deepEqual(cursor.pending[0].retry.unavailable, ['wikipedia','musicbrainz']);
  assert.deepEqual(signals[0].payload.connections, []);
});

test('curation favors corroboration and gives distinct songs a slot', async () => {
  const { discoverStories } = await import('../src/resolvers/storyBooks.ts');
  const connections = ['Rain','Rain','Dawn','Fog','Snow'].map((song, i) =>
    ({ song, story: 'Story ' + i, corroborated: i === 1, title: song, kind: 'Samples' }));
  const stories = await discoverStories({ name: 'Night Ferry' }, [{ signalType: 'song_evidence',
    payload: { connections } }], {}, []);
  assert.deepEqual(stories.map(s => s.story), ['Story 1','Story 2','Story 3','Story 4']);
});

test('independent catalog sources publish before a stalled article and merge fields by authority', async () => {
  const { collectCatalog } = await import('../src/core/catalog.ts');
  const { promise, resolve } = Promise.withResolvers();
  const previews = [];
  const output = collectCatalog({ subject: { name: 'Rain' }, accumulatedMetadata: {}, existingSignals: [] },
    async (patch, listings) => { previews.push(...listings); }, {
      harvestWikipedia: () => promise,
      harvestMusicBrainz: async () => ({ signals: [], metadataPatch: { discogsId: 'fresh', officialLinks: { homepage: 'A' } } }),
      resolveLiveShows: async () => [], resolveVinylListings: async () => ['record'],
      harvestShopifyStore: async () => ({ signals: [] }),
    });
  await new Promise(done => setImmediate(done));
  assert.deepEqual(previews, ['record']);
  resolve({ signals: [], metadataPatch: { discogsId: 'wrong', officialLinks: { wikipedia: 'B' } } });
  const { metadata } = await output;
  assert.equal(metadata.discogsId, 'fresh');
  assert.deepEqual(metadata.officialLinks, { homepage: 'A', wikipedia: 'B' });
});

test('catalog corrects release year regardless of arrival order without changing checkout or similar titles', async () => {
  const { reconcileListings } = await import('../src/reconcilers/entityReconciler.ts');
  const item = (resolver, title, year) => ({ resolver, buyUrl: resolver + title, title,
    metadata: { itemKind: 'discography', albumTitle: title, year } });
  const rows = [item('discogs','Rain','2008'),item('coverart-vinyl','Rain','1998'),
    item('shopify','Rain','2020'),item('shopify','Rain Again','2024')];
  for (const order of [rows, [...rows].reverse()]) {
    const { listings } = reconcileListings(order, { subject: { name: 'River' } });
    assert.equal(listings.find(x => x.buyUrl === 'shopifyRain').metadata.year, '1998');
    assert.equal(listings.find(x => x.buyUrl === 'shopifyRain Again').metadata.year, '2024');
  }
});

test('song work survives serialization, finishes the last page and backs off only the missing provider', async () => {
  const { expandArtist } = await import('../src/harvesters/artistGraph.ts');
  const ctx = { subject: { name: 'Night Ferry', blueprint: 'music-artist', context: {} },
    accumulatedMetadata: {}, existingSignals: [{ source: 'wikipedia', title: 'Night Ferry — Overview',
      content: ['One','Two','Three','Four','Five','Six','Seven','one'].map(s => 'single "' + s + '"').join('. ') }] };
  const calls = [];
  let offline = true;
  const request = async (url, options) => {
    const title = new URL(url).searchParams.get('titles')?.split(' (')[0];
    calls.push([options.provider, title]);
    if (offline && title === 'Two') throw Error('offline');
    return { ok: true, bodyText: '{}' };
  };
  let state = [];
  async function step() {
    const batch = await expandArtist(ctx, JSON.parse(JSON.stringify(state)), request, '');
    state = [...batch, ...state.filter(s => !batch.some(item => item.externalKey === s.externalKey))];
    return batch.at(-1).payload;
  }
  const deferred = await step();
  assert.deepEqual(deferred.pending.map(t => t.title), ['Two']);
  assert.ok(deferred.delaySeconds > 15);
  assert.deepEqual(calls.filter(c => c[0] === 'wikipedia').map(c => c[1]), ['One','Two','Three','Four','Five','Six','Seven']);
  offline = false;
  deferred.pending[0].readyAt = Date.now() - 1;
  deferred.pending[0].retry.ready.wikipedia = 0;
  calls.length = 0;
  assert.equal((await step()).delaySeconds, 0);
  assert.deepEqual(calls, [['wikipedia','Two']]);
  assert.equal(state.filter(s => s.signalType === 'song_evidence').length, 7);
});

test('a large final page drains completely across albums, EPs and singles without a second catalog request', async () => {
  const { expandArtist } = await import('../src/harvesters/artistGraph.ts');
  const id = n => '12345678-aaaa-aaaa-aaaa-' + String(n).padStart(12, '0');
  const name = 'Night Ferry';
  const credit = [{ artist: { name, id: id(0) } }];
  const ctx = { subject: { name, blueprint: 'music-artist', context: {} },
    accumulatedMetadata: { musicbrainzId: id(0) }, existingSignals: [] };
  const releases = ['Album','EP','Single'].map((type, i) => ({
    'release-group': { id: id(900+i), title: 'Release '+i, 'primary-type': type },
    'artist-credit': credit,
    media: [{ tracks: Array.from({ length: i ? 1 : 600 }, (_, j) => ({ recording: {
      id: id(i*600+j+1), title: type + ' Track ' + j, 'artist-credit': credit, relations: [],
    } })) }],
  }));
  const seen = new Set();
  let pages = 0;
  const request = async url => {
    if (url.includes('/release?')) {
      pages++;
      return { ok: true, bodyText: JSON.stringify({ releases, 'release-count': 3 }) };
    }
    const title = new URL(url).searchParams.get('titles').split(' (')[0];
    seen.add(title);
    return { ok: true, bodyText: '{"query":{"pages":{}}}' };
  };
  const batch = await expandArtist(ctx, [], request, '');
  assert.equal(batch.at(-1).payload.delaySeconds, 0);
  assert.equal(batch.length - 1, 602);
  assert.equal(pages, 1);
  assert.equal(seen.size, 602);
  assert.ok(seen.has('Single Track 0') && seen.has('EP Track 0'));
});

test('rolling request window reserves discovery capacity and expires individual requests', async () => {
  const { ProviderRate } = await import('../src/core/providerRate.ts');
  const rate = new ProviderRate(400, 10);
  const start = 1700000000000;
  for (let i = 0; i < 9; i++) rate.start(start + i * 6000, true);
  assert.equal(rate.snapshot(start + 50000, true).remaining, 0);
  assert.equal(rate.snapshot(start + 50000).remaining, 1);
  assert.equal(rate.snapshot(start + 50000, true).waitMs, 10000);
  assert.equal(rate.snapshot(start + 60000, true).requestsLastMinute, 8);
  assert.equal(rate.snapshot(start + 60000, true).remaining, 1);
  assert.equal(new ProviderRate(1500, 1000).snapshot(start).budgetPerMinute, 40);
});

test('provider headers slow requests before exhaustion and honor both Retry-After formats', async () => {
  const { ProviderRate } = await import('../src/core/providerRate.ts');
  const rate = new ProviderRate(400);
  const start = 1700000000000;
  rate.start(start - 250);
  rate.finish(start, 200, new Headers({ 'X-RateLimit-Limit': '20', 'X-RateLimit-Remaining': '4',
    'X-RateLimit-Reset': String(start / 1000 + 40) }));
  assert.equal(rate.snapshot(start).remaining, 2);
  assert.equal(rate.snapshot(start).waitMs, 10000);
  assert.equal(rate.snapshot(start).latencyMs, 250);
  rate.start(start + 10000);
  rate.finish(start + 10000, 200, new Headers({ 'RateLimit-Remaining': '2', 'RateLimit-Reset': '30' }));
  assert.equal(rate.snapshot(start + 10000).remaining, 0);
  assert.equal(rate.snapshot(start + 10000).waitMs, 30000);
  assert.equal(rate.snapshot(start + 40000).waitMs, 0);
  for (const header of ['90', new Date(start + 130000).toUTCString()]) {
    rate.finish(start + 40000, 429, new Headers({ 'Retry-After': header }));
    assert.equal(rate.snapshot(start + 40000).waitMs, 90000);
  }
  const before = rate.snapshot(start + 130000).spacingMs;
  rate.finish(start + 130000, 200, new Headers());
  assert.ok(rate.snapshot(start + 130000).spacingMs < before);
});

test('a blocked provider does not serialize unrelated song lookups', async () => {
  const { promise, resolve } = Promise.withResolvers();
  const wiki = [];
  const subject = { name: 'Night Ferry', blueprint: 'music-artist' };
  const titles = ['Rain','Storm','Glass','Green','Sky'];
  const batch = harvestSongs(subject, {}, titles, async (url, opts) => {
    if (opts.provider === 'musicbrainz') await promise;
    if (opts.provider === 'wikipedia') wiki.push(url);
    return { ok: true, bodyText: '{}' };
  }, '');
  await new Promise(done => setImmediate(done));
  assert.equal(wiki.length, titles.length);
  resolve();
  assert.equal((await batch).length, titles.length);
});

test('a deferred second request resumes from the matched page without repeating search', async () => {
  const { RateDeferred } = await import('../src/core/rateLimiter.ts');
  const ctx = { subject: { name: 'Night Ferry', blueprint: 'music-artist', context: {} },
    accumulatedMetadata: {}, existingSignals: [{ source: 'wikipedia', title: 'Night Ferry — Overview',
      content: 'Their single "Glass" charted.' }] };
  const { expandArtist } = await import('../src/harvesters/artistGraph.ts');
  const calls = [];
  const request = async (url, opts) => {
    if (opts.provider === 'musicbrainz') return { ok: true, bodyText: '{}' };
    const action = new URL(url).searchParams.get('action');
    calls.push(action);
    if (calls.length === 2) throw new RateDeferred(Date.now() + 90000);
    return { ok: true, bodyText: JSON.stringify(action === 'query' ? { query: { pages: { 1: {
      pageid: 1, title: 'Glass (song)', extract: '"Glass" is a song by Night Ferry.' } } } }
      : { parse: { pageid: 1, text: { '*': '<p>The song samples "Silver Rain".</p>' } } }) };
  };
  const first = await expandArtist(ctx, [], request, '');
  const state = first.at(-1).payload;
  assert.ok(state.delaySeconds >= 89);
  state.pending[0].readyAt = 0;
  state.pending[0].retry.ready.wikipedia = 0;
  const second = await expandArtist(ctx, JSON.parse(JSON.stringify(first)), request, '');
  assert.deepEqual(calls, ['query','parse','parse']);
  assert.equal(second.at(-1).payload.delaySeconds, 0);
  assert.equal(second[0].payload.connections.length, 1);
});

test('private lookups count toward the shared rate and long throttles block a second network call', async t => {
  const { politeFetch, withoutHttpTraces, rateSnapshot, RateDeferred } = await import('../src/core/rateLimiter.ts');
  const provider = 'discogs';
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    new Response('slow down', { status: 429, headers: { 'Retry-After': '90' } }));
  await withoutHttpTraces(async () => {
    await politeFetch('https://example.test/private', { provider, maxAttempts: 2 });
    await assert.rejects(politeFetch('https://example.test/private', { provider }), RateDeferred);
  });
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(rateSnapshot(provider).requestsLastMinute, 1);
  assert.ok(rateSnapshot(provider).waitMs > 80000);
  assert.equal(rateSnapshot('musicbrainz').requestsLastMinute, 0);
});

test('shared quotas never consume local slots, but explicit cooldowns still apply', async () => {
  const { ProviderRate } = await import('../src/core/providerRate.ts');
  const rate = new ProviderRate(1500, 40, true);
  const t = 100000;
  const headers = new Headers({ 'x-ratelimit-limit': '1900', 'x-ratelimit-remaining': '107' });
  rate.start(t);
  rate.finish(t + 1, 200, headers);
  assert.equal(rate.snapshot(t + 1).waitMs, 1500);
  headers.set('x-ratelimit-zone', 'global');
  headers.set('retry-after', '60');
  rate.finish(t + 2, 503, headers);
  assert.equal(rate.snapshot(t + 2).waitMs, 60000);
  assert.equal(rate.snapshot(t + 2).remaining, 39);
  headers.delete('retry-after');
  headers.set('x-ratelimit-zone', 'client');
  rate.finish(t + 60002, 200, headers);
  assert.equal(rate.snapshot(t + 60002).remaining, 0);
});

test('catalog retries resume the affected dependency without repeating independent requests', async () => {
  const { collectCatalog } = await import('../src/core/catalog.ts');
  const { RateDeferred } = await import('../src/core/rateLimiter.ts');
  let profiles = 0, articles = 0, albums = 0;
  const until = Date.now() + 120000;
  const api = {
    harvestMusicBrainz: async () => {
      if (++profiles === 1) throw new RateDeferred(until);
      return { signals: [], metadataPatch: { musicbrainzId: 'abc' } };
    },
    harvestWikipedia: async () => {
      articles++;
      return { signals: [], metadataPatch: { wikipediaSummary: 'Early' } };
    },
    harvestShopifyStore: async () => ({ signals: [] }),
    resolveLiveShows: async () => [],
    resolveVinylListings: async (_, metadata) => {
      if (!metadata.musicbrainzId) return [];
      if (++albums === 1) throw new RateDeferred(until);
      return ['record'];
    },
  };
  const run = (meta, pending) => collectCatalog({ subject: { name: 'Rain' },
    accumulatedMetadata: meta, existingSignals: [] }, async () => {}, api, structuredClone(pending));
  const first = await run({});
  assert.equal(first.retries.profile.at, until);
  assert.equal(first.metadata.wikipediaSummary, 'Early');
  await run(first.metadata, first.retries);
  assert.equal(profiles, 1);
  first.retries.profile.at = 0;
  const recovered = await run(first.metadata, first.retries);
  assert.deepEqual(Object.keys(recovered.retries), ['albums']);
  recovered.retries.albums.at = 0;
  const final = await run(recovered.metadata, recovered.retries);
  assert.deepEqual(final.retries, {});
  assert.deepEqual(final.listings, ['record']);
  assert.equal(final.metadata.wikipediaSummary, 'Early');
  assert.deepEqual([profiles, articles, albums], [2, 1, 2]);
});

test('provider storage isolates namespaces, joins concurrent loads and retries failures', async () => {
  const { ProviderCache } = await import('../src/core/providerCache.ts');
  const db = new Map();
  const store = new ProviderCache({ query: async (sql, [provider, key, body]) => {
    const id = provider + key;
    if (sql.startsWith('INSERT')) db.set(id, JSON.parse(body));
    return { rows: db.has(id) ? [{ value: db.get(id) }] : [] };
  } });
  let n = 0;
  const read = (provider, load = async () => ({ n: ++n })) =>
    store.get(provider, 'v1/id', 1000, load, data => !!data?.n);
  await assert.rejects(read('alpha', async () => { throw Error('offline'); }));
  await read('alpha', async () => null);
  assert.equal(db.size, 0);
  assert.deepEqual(await Promise.all([read('alpha'), read('alpha')]), [{ n: 1 }, { n: 1 }]);
  assert.deepEqual(await read('beta'), { n: 2 });
  assert.deepEqual(await read('alpha'), { n: 1 });
  assert.equal(store.stats.joined, 1);
});

test('the original artist, a member and solo work do not automatically receive performance credits', () => {
  const [wrong] = evidence('Other Band has covered Night Ferry’s song "Lights" live. ' +
    'She announced a Night Ferry covers record and she has recorded a cover of "Rain". ' +
    'A director worked for Night Ferry, and has collaborated with <a href="/wiki/Pat">Pat Lane</a>.');
  assert.deepEqual(extractRelationships('Night Ferry', wrong), []);
  const [right] = evidence('Night Ferry has collaborated with <a href="/wiki/Pat">Pat Lane</a> on a long recording project.');
  assert.equal(extractConnections('Night Ferry', [right]).length, 1);
  assert.deepEqual(extractConnections('Night Ferry', [right], ['Pat Lane']), []);
  assert.deepEqual(extractRelationships('Night Ferry', { ...right,
    sourceUrl: 'https://en.wikipedia.org/wiki/Night_Ferry#Solo_careers' }), []);
});

test('punctuation inside a credited work link stays out of the rendered title', () => {
  const [s] = evidence('The band appeared in the documentary <i>Blue Lights,</i> directed by <a href="/wiki/Pat">Pat Lane</a>.');
  const credit = extractConnections('Night Ferry', [s]).find(c => c.kind === 'Directors');
  assert.equal(credit.title, 'Blue Lights');
  assert.equal(credit.story, 'Pat Lane directed Blue Lights.');
});

test('late identity carries article-only work across the catalog transition', async () => {
  const { expandArtist } = await import('../src/harvesters/artistGraph.ts');
  const musicbrainzId = '12345678-aaaa-aaaa-aaaa-000000000001';
  const readyAt = Date.now() + 60000;
  const batch = await expandArtist({
    subject: { name: 'Night Ferry', blueprint: 'music-artist' },
    existingSignals: [], accumulatedMetadata: { musicbrainzId },
  }, [{ signalType: 'catalog_page', externalKey: 'article', payload: {
    pending: [{ title: 'Unreleased', readyAt, retry: { unavailable: ['wikipedia'], ready: { wikipedia: readyAt } } }],
  } }], async () => ({ ok: true, bodyText: JSON.stringify({ releases: [], 'release-count': 0 }) }), '');
  assert.equal(batch.at(-1).externalKey, musicbrainzId);
  assert.equal(batch.at(-1).payload.pending[0].title, 'Unreleased');
  assert.equal(batch.at(-1).payload.pending[0].readyAt, readyAt);
});

test('Wikidata identities require the exact external ID and unambiguous non-deprecated claims', async () => {
  const { harvestWikidata, matchIdentity } = await import('../src/harvesters/wikidata.ts');
  const spotify = '1234567890123456789012', mbid = '12345678-aaaa-aaaa-aaaa-000000000001';
  const claim = (value, rank = 'normal') => ({ rank, mainsnak: { datavalue: { value } } });
  const claims = { P1902: [claim(spotify)], P434: [claim(mbid)], P1953: [claim('72'), claim('73', 'deprecated')] };
  assert.equal(matchIdentity(claims, spotify.toUpperCase() + 'x'), undefined);
  assert.equal(matchIdentity({ ...claims, P1953: [claim('72'), claim('73')] }, spotify).discogsId, undefined);
  const ctx = { subject: { context: { spotifyArtistId: spotify }, name: 'Night Ferry' } };
  const call = hits => harvestWikidata(ctx, async url => ({ ok: true, bodyText: JSON.stringify(
    url.includes('EntityData') ? { entities: { Q42: { claims } } } : { query: { search: hits } }) }));
  assert.equal((await call([{ title: 'Q42' }, { title: 'Q51' }])).signals.length, 0);
  const result = await call([{ title: 'Q42' }]);
  assert.equal(result.metadataPatch.discogsId, '72');
  assert.equal(result.metadataPatch.wikidataIdentity.musicbrainzId, mbid);
  assert.equal(result.metadataPatch.musicbrainzId, undefined);
});

test('Discogs resumes page boundaries and checks credits before seeding titles', async () => {
  const { discogsStep } = await import('../src/harvesters/discogs.ts');
  const paths = [];
  const request = async url => {
    paths.push(url);
    const page = Number(new URL(url).searchParams.get('page'));
    return { status: 200, ok: true, bodyText: JSON.stringify(page ? {
      pagination: { page, pages: 2 }, releases: page === 2 ? [] : [
        { id: 88, role: 'Appearance', type: 'release' },
        { id: 9, role: 'Main', type: 'master', main_release: 10 },
        { id: 10, role: 'Main', type: 'release' }, { id: 11, role: 'Main', type: 'release' },
      ],
    } : {
      id: url.endsWith('/10') ? 10 : 11, title: 'Glass', artists: [{ id: url.endsWith('/10') ? 72 : 71 }],
      tracklist: [{ title: 'Dawn', type_: 'track' }, { title: 'dawn', type_: 'track' },
        { title: 'Guest', type_: 'track', artists: [{ id: 71 }] }, { title: 'Side B', type_: 'heading' }],
    }) };
  };
  const step = cursor => discogsStep({ name: 'Night Ferry' }, '72', structuredClone(cursor), request, 'fixture');
  const page = await step();
  assert.deepEqual(page.cursor.pending, [10, 11]);
  const first = await step(page.cursor);
  assert.deepEqual(first.signal.payload.tracks, ['Dawn']);
  assert.deepEqual(page.cursor.pending, [10, 11]);
  const second = await step(first.cursor);
  assert.equal(second.signal, undefined);
  assert.equal((await step(second.cursor)).cursor, undefined);
  assert.equal(paths.length, 4);
  assert.ok(paths[3].endsWith('page=2'));
});

test('late tracklists reuse matching queued and completed songs and ignore other artists', async () => {
  const { expandArtist } = await import('../src/harvesters/artistGraph.ts');
  const discogs = (artist, tracks) => ({ source: 'discogs', signalType: 'tracklist',
    title: 'Night', payload: { artist, tracks, releaseId: 7 } });
  const previous = [{ signalType: 'catalog_page', externalKey: 'article',
    payload: { pending: [{ title: 'Rain' }], nextOffset: null, delaySeconds: 1 } },
    { signalType: 'song_evidence', title: 'Blue', payload: { unavailable: [] } }];
  const batch = await expandArtist({ subject: { name: 'Night Ferry', blueprint: 'music-artist' },
    accumulatedMetadata: { discogsId: '72' },
    existingSignals: [discogs('72',['Blue','rain','Sky']), discogs('72',['Sky']),discogs('71',['Wind'])] },
    previous, async () => ({ ok: true, bodyText: '{}' }), '');
  assert.deepEqual(batch.filter(s => s.signalType === 'song_evidence').map(s => s.title), ['Rain','Sky']);
});

test('artist verification waits for later releases and never searches a song individually', async () => {
  const { expandArtist } = await import('../src/harvesters/artistGraph.ts');
  const id = n => '12345678-aaaa-aaaa-aaaa-' + String(n).padStart(12, '0');
  const artist = { id: id(1), name: 'Night Ferry' };
  const credit = [{ artist }];
  const ctx = { subject: { name: artist.name, blueprint: 'music-artist' },
    accumulatedMetadata: { musicbrainzId: artist.id, discogsId: '12' },
    existingSignals: [{ source: 'discogs', signalType: 'tracklist', title: 'Night',
      payload: { artist: '12', releaseId: 1, tracks: ['Early','Later','Rare','Missing'] } }] };
  const calls = [], wiki = [];
  const recording = (n, title) => ({ id: id(n), title, 'artist-credit': credit, relations: [] });
  const request = async (url, opts) => {
    const u = new URL(url);
    if (opts.provider === 'wikipedia') {
      wiki.push(u.searchParams.get('titles'));
      return { ok: true, bodyText: '{}' };
    }
    const offset = Number(u.searchParams.get('offset'));
    calls.push([u.pathname, offset, u.searchParams.get('artist'), u.searchParams.has('query')]);
    const data = u.pathname === '/ws/2/release' ? {
      'release-count': 2, 'release-offset': offset, releases: [{ 'artist-credit': credit,
        'release-group': { id: id(9), title: 'Night', 'primary-type': 'Album' },
        media: [{ tracks: [{ recording: recording(2 + offset, offset ? 'Later' : 'Early') }] }] }],
    } : {
      'recording-count': 4, 'recording-offset': offset, recordings: offset === 0 ? [
        { ...recording(5,'Missing'), 'artist-credit': [{ artist: { ...artist, id: id(22) } }] },
        { ...recording(6,'Missing'), disambiguation: 'live' },
      ] : [{ ...recording(7,'Rare'), relations: [{ type: 'samples material', direction: 'forward',
        recording: { title: 'Moon', id: id(32) } }] }, recording(8,'Future')],
    };
    return { ok: true, bodyText: JSON.stringify(data) };
  };
  let previous = [];
  const step = async () => {
    const batch = await expandArtist(ctx, structuredClone(previous), request, '');
    previous = [...batch, ...previous.filter(s => !batch.some(b => b.externalKey === s.externalKey))];
    return batch;
  };
  const first = await step();
  assert.equal(first.at(-1).payload.pending.length, 3);
  assert.deepEqual(first.find(s => s.title === 'Later').payload.unavailable, ['musicbrainz']);
  const second = await step();
  assert.equal(second.find(s => s.title === 'Later').payload.musicbrainz.recordingId, id(3));
  assert.equal((await step()).at(-1).payload.pending.length, 2);
  const final = await step();
  assert.equal(final.at(-1).payload.delaySeconds, 0);
  assert.equal(final.find(s => s.title === 'Missing').payload.musicbrainz.via, 'no-match');
  assert.equal(final.find(s => s.title === 'Rare').payload.sources[0].target, 'Moon');
  assert.equal(wiki.length, 4);
  ctx.existingSignals[0].payload.tracks.push('Future');
  const late = await step();
  assert.equal(late.find(s => s.title === 'Future').payload.musicbrainz.recordingId, id(8));
  assert.deepEqual(calls, [['/ws/2/release',0],['/ws/2/release',1],['/ws/2/recording',0],
    ['/ws/2/recording',2]].map(([path, offset]) => [path,offset,artist.id,false]));
});

test('invalid recording pages leave verification pending without a tight retry loop', async () => {
  const { expandArtist } = await import('../src/harvesters/artistGraph.ts');
  const id = '12345678-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const task = { title: 'Rain', retry: { unavailable: ['musicbrainz'], claims: [] } };
  const prev = [{ signalType: 'catalog_page', externalKey: id, payload: {
    nextOffset: null, pending: [task], catalogReadyAt: 0, catalogFailures: 0, delaySeconds: 1 } }];
  for (const recordings of [[], [{ title: 'Rain', id, 'artist-credit': [{ artist: { id } }] }]]) {
    const batch = await expandArtist({ subject: { name: 'Night Ferry', blueprint: 'music-artist' },
      accumulatedMetadata: { musicbrainzId: id }, existingSignals: [] }, structuredClone(prev),
      async () => ({ ok: true, bodyText: JSON.stringify({ 'recording-offset': 0, 'recording-count': 1, recordings }) }), '');
    assert.equal(batch.length, 1);
    assert.equal(batch[0].payload.pending.length, 1);
    assert.ok(batch[0].payload.delaySeconds >= 59);
  }
});

test('relationship traversal keeps independent paths and resumes a failed branch outside music', async () => {
  const { advanceRelationships } = await import('../src/core/relationships.ts');
  const node = (kind, id) => ({ kind, id, label: id });
  const edge = (relation, target) => ({ relation, target, evidence: 'https://catalog.example/' + target.id });
  const a = node('exhibition','north'), b = node('exhibition','east');
  const object = node('artifact','1'), maker = node('workshop','1'), city = node('place','1');
  const roots = [a,b].map(root => ({ root, links: [edge('displays', object)] }));
  roots.push({ root: a, links: [edge('hosted_in', city)] });
  const calls = [];
  const plan = { depth: 3, canExpand: () => true, expand: async n => {
    calls.push(n.kind);
    if (calls.length === 1) throw Error('temporary outage');
    if (n.kind === 'artifact') return [edge('made_by', maker), edge('made_by', maker)];
    if (n.kind === 'workshop') return [edge('made', object), edge('located_in', city)];
    return [];
  }};
  let state = await advanceRelationships(plan, roots, {}, true, 1000);
  state = await advanceRelationships(plan, roots, structuredClone(state.graph), true, 1000);
  assert.deepEqual(calls, ['artifact','place']);
  assert.equal(state.next, 6000);
  state = await advanceRelationships(plan, roots, structuredClone(state.graph), true, 6000);
  state = await advanceRelationships(plan, roots, state.graph, true, 6000);
  assert.deepEqual(calls, ['artifact','place','artifact','workshop']);
  assert.equal(state.next, Infinity);
  assert.deepEqual(state.paths.filter(p => p.links.length === 3).map(p => p.root.id), ['north','east']);
  assert.ok(state.paths.every(p => p.links.every(l => l.relation !== 'made')));
  const pruned = await advanceRelationships(plan, [], state.graph, true, 7000);
  assert.deepEqual(pruned.graph, {});
});

test('music paths require a credited physical track and preserve forward remixes', async () => {
  const { musicSeeds, followRecording, recordStories } = await import('../src/blueprints/musicRelationships.ts');
  const { sampleClaims } = await import('../src/harvesters/songs.ts');
  const id = n => '12345678-aaaa-aaaa-aaaa-00000000000' + n;
  const target = { title: 'West', id: id(2) };
  const sources = sampleClaims({ title: 'East', id: id(1), relations:
    ['forward','backward'].map(direction => ({ direction, type: 'remix', recording: target })) });
  const roots = musicSeeds([{ signalType: 'song_evidence', title: 'East', payload: { sources } }]);
  assert.equal(roots.length, 1);
  const credit = [{ artist: { name: 'Sun', id: id(3) } }];
  const release = { id: id(4), title: 'Light', 'artist-credit': credit, status: 'Official', date: '1971',
    'release-group': { 'primary-type': 'Album' },
    media: [{ format: '12" Vinyl', tracks: [{ title: 'West', 'artist-credit': credit }] }] };
  const get = changes => followRecording(roots[0].links[0].target, async () => ({
    ok: true, bodyText: JSON.stringify({ ...target, 'artist-credit': credit, relations: [], releases: [{ ...release, ...changes }] }),
  }));
  for (const changes of [{ status: 'Bootleg' }, { 'artist-credit': [] }, { media: [{ format: 'Digital Media' }] },
    { media: [{ format: 'Vinyl', tracks: [{ title: 'West', 'artist-credit': [] }] }] }]) {
    assert.deepEqual((await get(changes)).map(e => e.relation), ['performed_by']);
  }
  const [,pressing] = await get({});
  const [story] = recordStories([{ root: roots[0].root, links: [...roots[0].links, pressing] }]);
  assert.equal(story.kind, 'Remixes');
  assert.equal(story.record.releaseId, id(4));
  assert.match(story.story, /“East” is a remix of “West”/);
});

test('multi-hop credits preserve each direction and avoid offering the same edition twice', async () => {
  const { discoverStories } = await import('../src/resolvers/storyBooks.ts');
  const id = n => '12345678-aaaa-aaaa-aaaa-00000000000' + n;
  const evidence = 'https://musicbrainz.org/recording/';
  const song = (title, number) => ({ signalType: 'song_evidence', title, payload: { sources: [{
    source: 'musicbrainz', tier: 'secondary', url: evidence + id(number), relation: 'samples',
    target: 'Glint', targetId: id(3),
  }] } });
  const graph = {
    [JSON.stringify(['recording',id(3)])]: { links: [{ relation: 'remix_of', evidence: evidence + id(3),
      target: { kind: 'recording', id: id(4), label: 'Glare' } }] },
    [JSON.stringify(['recording',id(4)])]: { links: [{ relation: 'appears_on',
      evidence: 'https://musicbrainz.org/release/' + id(5), target: { kind: 'release', id: id(5), label: 'Sunlight',
        facts: { performer: 'Horizon', year: '1980', format: 'Vinyl' } } }] },
  };
  const stories = await discoverStories({ name: 'Night Ferry' }, [
    song('Shine',1), song('Sky',2), { signalType: 'relationship_graph', payload: { graph } },
  ], {}, []);
  assert.equal(stories.length, 1);
  assert.match(stories[0].story, /“Shine” samples “Glint”. “Glint” is a remix of “Glare”/);
  assert.equal(stories[0].record.releaseId, id(5));
});

test('member equipment needs a matched musician, usage and a named model', async () => {
  const { culturalSeeds, culturalStories } = await import('../src/blueprints/culturalRelationships.ts');
  const sourceUrl = 'https://en.wikipedia.org/wiki/Alex_River#Equipment';
  const item = { source: 'member-equipment', sourceUrl, signalType: 'lore_text',
    payload: { member: 'Alex River', memberId: '1' }, content: 'River played a Fender Jaguar.' };
  const [story] = culturalStories(culturalSeeds([item]));
  assert.deepEqual(story.instrument, { member: 'Alex River', model: 'Fender Jaguar' });
  for (const content of ['River never used a Fender Jaguar.', 'Someone played a Fender Jaguar.',
    'River played a Fender guitar.', 'River reportedly played a Fender Jaguar.']) {
    assert.deepEqual(culturalSeeds([{ ...item, content }]), []);
  }
  assert.deepEqual(culturalSeeds([{ ...item, sourceUrl: sourceUrl.replace('Alex', 'Max') }]), []);
});

test('film lookups retain trailer context and reject conflicting years and television', async () => {
  const { culturalSeeds, culturalStories, followCulture } = await import('../src/blueprints/culturalRelationships.ts');
  const url = 'https://en.wikipedia.org/wiki/East';
  const claim = { source: 'wikipedia', tier: 'secondary', relation: 'featured_in', target: 'trailers for West', url };
  const signal = { title: 'East', signalType: 'song_evidence', payload: { sources: [claim] } };
  const [route] = culturalSeeds([signal]);
  const reply = data => async () => ({ ok: true, bodyText: JSON.stringify(data) });
  const [link] = await followCulture(route.links[0].target, reply({ parse: { title: 'East', text: {
    '*': '<p>The song was featured in the 2010 film trailers for <i><a href="/wiki/West_(film)">West</a></i>.</p>',
  } } }));
  assert.equal(link.relation, 'trailer');
  const movie = year => reply({ query: { pages: { 1: { title: 'West (film)', extract: 'West is a ' + year + ' drama film.' } } } });
  assert.deepEqual(await followCulture(link.target, movie(2011)), []);
  const [release] = await followCulture(link.target, movie(2010));
  const [story] = culturalStories([{ root: route.root, links: [...route.links, link, release] }]);
  assert.match(story.story, /in a trailer for West/);
  assert.deepEqual(culturalSeeds([{ ...signal, payload: { sources: [{ ...claim, medium: 'other' }] } }]), []);
});

test('a memoir volume requires a matching edition subtitle even when the work title is shorter', async () => {
  const { resolveBook } = await import('../src/resolvers/bookEditions.ts');
  const request = subtitle => async url => ({ ok: true, bodyText: JSON.stringify(url.includes('search.json')
    ? { docs: [{ title: 'Waves', author_name: ['Sky Ford'], key: '/works/OL123W' }] }
    : { entries: [{ title: 'Waves', subtitle, isbn_13: ['9781684151578'] }] }) });
  const book = { type: 'book', title: 'Waves: Part One', author: 'Sky Ford' };
  const ctx = { name: 'Sky Ford', members: [], albums: [] };
  assert.equal(await resolveBook(book, ctx, request('Part Two'), false), undefined);
  assert.equal((await resolveBook(book, ctx, request('Part One'), false)).isbn, '9781684151578');
});

test('a second resolved film replaces its unqualified song mention', async () => {
  const { discoverStories } = await import('../src/resolvers/storyBooks.ts');
  const { culturalSeeds } = await import('../src/blueprints/culturalRelationships.ts');
  const graph = {};
  const signals = ['North', 'South'].map(song => {
    const url = 'https://en.wikipedia.org/wiki/' + song;
    const target = song + ' Film';
    const signal = { title: song, signalType: 'song_evidence', payload: {
      sources: [{ source: 'wikipedia', tier: 'secondary', relation: 'featured_in', target, url }],
      connections: [{ song, kind: 'On screen', title: target, sourceUrl: url, story: 'Mention' }],
    } };
    const id = culturalSeeds([signal])[0].links[0].target.id;
    graph[JSON.stringify(['placement', id])] = { links: [{ relation: 'film', evidence: url,
      target: { kind: 'film', id: target, label: target } }] };
    graph[JSON.stringify(['film', target])] = { links: [{ relation: 'released', evidence: url,
      target: { kind: 'movie', id: target, label: target, facts: { year: '1999' } } }] };
    return signal;
  });
  signals.push({ signalType: 'relationship_graph', payload: { graph } });
  const stories = await discoverStories({ name: 'Night Ferry' }, signals, {}, []);
  assert.deepEqual(stories.map(s => s.film?.title), ['North Film', 'South Film']);
});

test('linked credits preserve film roles across clauses and skip unrelated works', async () => {
  const { filmCredits } = await import('../src/extractors/filmCredits.ts');
  const { paragraph } = await import('../src/harvesters/wikiEvidence.ts');
  const work = '<i><a href="/wiki/Sky_%26_Sea_(film)">Sky &amp; Sea</a></i>';
  const catalog = new Set(['rain']);
  const parse = text => filmCredits(paragraph(text + work + '.'), catalog);
  const [credit] = parse('Their single "Rain", which appeared on the soundtrack to <a href="/wiki/Pat_West">Pat West</a>’s ');
  assert.deepEqual(credit, { song: 'Rain', title: 'Sky & Sea', link: 'Sky & Sea (film)', year: '', usage: 'soundtrack' });
  assert.equal(parse('The band released the single "Rain" exclusively for the 2009 movie ')[0].usage, 'created_for');
  assert.equal(parse('"Rain" was used in a trailer for the film ')[0].usage, 'trailer');
  for (const text of ['"Sun" was featured in the film ', '"Rain" was never included in the film ',
    'A cover of "Rain" was used in the film ', '"Rain" was re-recorded by another band for the film ',
    'They mentioned "Rain". Another track appeared in the film ', 'The group’s side project released "Rain" for the film ']) {
    assert.deepEqual(parse(text), []);
  }
  const p = paragraph('The track was included in the film ' + work + '.');
  assert.deepEqual(filmCredits(p, catalog), []);
  assert.equal(filmCredits(p, catalog, 'Rain')[0].song, 'Rain');
  assert.deepEqual(filmCredits({ ...p, disputed: true }, catalog, 'Rain'), []);
});

test('book authors must resolve to one artist or member with a publication predicate', async () => {
  const { culturalSeeds } = await import('../src/blueprints/culturalRelationships.ts');
  const { paragraph } = await import('../src/harvesters/wikiEvidence.ts');
  const run = (names, prose) => culturalSeeds([
    { signalType: 'member_roster', payload: { members: names.map(name => ({ name })) } },
    { signalType: 'lore_text', source: 'wikipedia', sourceUrl: 'https://en.wikipedia.org/wiki/North',
      payload: { passages: [paragraph(prose + ' <i>After Dark</i>.')] } },
  ], 'North');
  const title = 'In 2002 West published her debut novel,';
  assert.equal(run(['Pat West'], title)[0].links[0].target.facts.author, 'Pat West');
  assert.deepEqual(run(['Pat West', 'Sky West'], title), []);
  assert.deepEqual(run(['Pat West'], 'West reviewed the novel,'), []);
  assert.deepEqual(run(['Pat West'], 'West reportedly published her novel,'), []);
});

test('introductory clauses keep equipment tied to the player, excluding copies and third parties', async () => {
  const { culturalSeeds } = await import('../src/blueprints/culturalRelationships.ts');
  const get = content => culturalSeeds([{ source: 'member-equipment', signalType: 'lore_text',
    sourceUrl: 'https://en.wikipedia.org/wiki/Pat_West', payload: { member: 'Pat West', memberId: 'abc' }, content }]);
  assert.equal(get('During the tour, West played a Fender Jaguar.')[0].links[0].target.label, 'Fender Jaguar');
  assert.deepEqual(get('West said that Morgan played a Fender Jaguar.'), []);
  assert.deepEqual(get('West played a Fender Jaguar copy.'), []);
});

test('article turns retain low-ranked sections and paragraph tails after a restart', async () => {
  const { articlePage, articleCursor } = await import('../src/harvesters/articlePages.ts');
  const html = Array.from({ length: 17 }, (_, i) => '<h2 id="part'+i+'">Part '+i+'</h2>' +
    Array.from({ length: 16 }, (_, j) => '<p>Paragraph '+i+' line '+j+' with enough prose to preserve.</p>').join('')).join('');
  let rest = wikiEvidence(html, 'Bridge', 'https://en.wikipedia.org/wiki/Bridge');
  const keys = new Set(), seen = [];
  while (rest.length) {
    const batch = articlePage('Bridge', rest, 250);
    for (const s of batch.signals) {
      assert.ok(!keys.has(s.externalKey));
      keys.add(s.externalKey);
      seen.push(...s.payload.passages.map(p => p.text));
    }
    rest = JSON.parse(JSON.stringify(articleCursor('Bridge', batch.remaining))).payload.remaining;
  }
  assert.equal(new Set(seen).size, 17 * 16);
  assert.equal(seen.length, 17 * 16);
});

test('member credits require attributable actions, named targets and unambiguous identities', async () => {
  const { memberCredits } = await import('../src/extractors/memberCredits.ts');
  const { paragraph } = await import('../src/harvesters/wikiEvidence.ts');
  const read = (text, members = ['Pat Lane']) => memberCredits('Night Ferry', members, paragraph(text),
    'https://en.wikipedia.org/wiki/Pat_Lane').map(r => r.links[0].relation);
  assert.deepEqual(read('Lane formed a side project called <a href="/wiki/Rain_(band)">Rain</a>.'), ['formed']);
  assert.deepEqual(read('Pat Lane composed the score for the film <a href="/wiki/West_(film)">West</a>.'), ['scored']);
  assert.deepEqual(read('In 2005, Lane published her memoir, <i>Paper Clouds</i>.'), ['authored']);
  assert.deepEqual(read('Lane composed the song "North".'), ['composed']);
  assert.deepEqual(read('Lane composed the song "North".', ['Pat Lane','Sam Lane']), []);
  assert.deepEqual(read('Lane never composed the song "North".'), []);
  assert.deepEqual(read('Lane said that Morgan composed the song "North".'), []);
  assert.deepEqual(read('Lane reviewed the film <a href="/wiki/West_(film)">West</a>.'), []);
});

test('linked members progress without releases and biography evidence requires a backlink', async () => {
  const { articleMembers } = await import('../src/harvesters/memberPages.ts');
  const { expandArtist } = await import('../src/harvesters/artistGraph.ts');
  const roster = articleMembers('<table class="infobox"><tr><th>Members</th><td><a href="/wiki/Pat_Lane">Pat Lane</a>' +
    '<a href="/wiki/Alex_Sky">Alex Sky</a></td></tr><tr><th>Label</th><td><a href="/wiki/Rain">Rain</a></td></tr></table>');
  assert.equal(roster.length, 2);
  const ctx = { subject: { name: 'Bridge', blueprint: 'music-artist' }, accumulatedMetadata: {},
    existingSignals: [{ source: 'wikipedia', title: 'Bridge', content: '', payload: { memberPages: roster } }] };
  const visited = [];
  const request = async url => {
    const name = new URL(url).searchParams.get('page');
    visited.push(name);
    const band = name === 'Pat Lane' ? 'Bridge' : 'Other';
    return { ok: true, bodyText: JSON.stringify({ parse: { title: name, text: {
      '*': '<p>Member of <a href="/wiki/'+band+'">a popular group</a>.</p><p>Lane composed the song "North".</p>',
    } } }) };
  };
  const one = await expandArtist(ctx, [], request, '');
  assert.ok(one.some(s => s.source === 'member-article'));
  const two = await expandArtist(ctx, JSON.parse(JSON.stringify(one)), request, '');
  assert.ok(!two.some(s => s.source === 'member-article'));
  await expandArtist(ctx, two, request, '');
  assert.deepEqual(visited, ['Pat Lane','Alex Sky']);
});

test('an artist affiliation cannot inherit an artwork credit', () => {
  const [section] = wikiEvidence('<p>The album featured artwork from <a href="/wiki/Pat_Lane">Pat Lane</a> of <a href="/wiki/South_(band)">South</a>.</p>',
    'North', 'https://en.wikipedia.org/wiki/North');
  assert.deepEqual(extractRelationships('North', section).filter(r => r.relation === 'artwork_by').map(r => r.to.name), ['Pat Lane']);
});

test('article placements distinguish covers, preserve dates and deduplicate an enriched story', async () => {
  const { culturalSeeds } = await import('../src/blueprints/culturalRelationships.ts');
  const { discoverStories } = await import('../src/resolvers/storyBooks.ts');
  const signals = wikiEvidence('<p>The band’s cover of the folk song "West" was featured in the 1995 film <i><a href="/wiki/Sea_(film)">Sea</a></i>.</p>',
    'North', 'https://en.wikipedia.org/wiki/North');
  const [root] = culturalSeeds(signals, 'North');
  assert.equal(root.root.facts.version, 'cover');
  const film = root.links[0].target;
  assert.equal(film.facts.year, '1995');
  const graph = { [JSON.stringify(['film',film.id])]: { links: [{ relation: 'released', evidence: 'https://en.wikipedia.org/wiki/Sea_(film)',
    target: { kind: 'movie', id: 'Sea', label: 'Sea', facts: { year: '1995' } } }] } };
  const stories = await discoverStories({ name: 'North' }, [...signals, { signalType: 'relationship_graph', payload: { graph } }], {}, []);
  assert.equal(stories.length, 1);
  assert.match(stories[0].story, /cover of/);
});

test('demand controls research shares while foreground keeps the overall budget', async () => {
  const { ProviderRate } = await import('../src/core/providerRate.ts');
  const r = new ProviderRate(100, 100);
  const now = 1700000000000;
  for (const [active, expected] of [[0,100],[1,40],[2,40],[3,5]]) {
    r.setDemand(active);
    assert.equal(r.snapshot(now, true).budgetPerMinute, expected);
  }
  for (let i=0; i<5; i++) r.start(now,true);
  assert.equal(r.snapshot(now,true).remaining,0);
  assert.equal(r.snapshot(now).remaining,95);
  r.setDemand(0);
  assert.equal(r.snapshot(now,true).remaining,95);
});

test('circuit opens after consecutive failures, honors cooldown and closes on a successful probe', async () => {
  const { ProviderRate } = await import('../src/core/providerRate.ts');
  const now = 1700000000000;
  const rate = new ProviderRate(400);
  for (const status of [0,502,503]) {
    rate.start(now);
    rate.finish(now,status,new Headers());
  }
  const snapshot = rate.snapshot(now);
  assert.equal(snapshot.circuit,'open');
  assert.equal(snapshot.waitMs,30000);
  assert.equal(rate.snapshot(now+30000).circuit,'half-open');
  rate.start(now+30000);
  rate.finish(now+30001,200,new Headers());
  assert.equal(rate.snapshot(now+30001).circuit,'closed');
});

test('a cancelled job aborts its in-flight provider call without retrying', async t => {
  const { withRequestScope, withoutHttpTraces, politeFetch } = await import('../src/core/rateLimiter.ts');
  const controller = new AbortController();
  let attempts = 0;
  t.mock.method(globalThis,'fetch',async (_,init) => {
    attempts++;
    controller.abort(Error('cancelled job'));
    init.signal.throwIfAborted();
  });
  await assert.rejects(withRequestScope(controller.signal,false,() => withoutHttpTraces(() =>
    politeFetch('https://example.test', { provider:'bookseller',maxAttempts:3 }))),/cancelled job/);
  assert.equal(attempts,1);
});

test('song research prioritizes verified catalog and article tracks ahead of unverified Discogs leads', async () => {
  const { expandArtist } = await import('../src/harvesters/artistGraph.ts');
  const lookedUp = [];
  const mbid = '11111111-1111-4111-8111-111111111111';
  const recId = '22222222-2222-4222-8222-222222222222';
  const request = async url => {
    const parsed = new URL(url);
    if (parsed.hostname === 'en.wikipedia.org') {
      lookedUp.push(parsed.searchParams.get('titles') ?? '');
      return { ok: true, status: 200, bodyText: JSON.stringify({ query: { pages: {} } }) };
    }
    return { ok: false, status: 404, bodyText: '' };
  };
  const previous = [{
    source: 'musicbrainz', signalType: 'catalog_page', externalKey: mbid, title: 'Echoes', content: '',
    payload: {
      pending: [
        { title: 'Discogs Deep Track', path: [{ kind: 'album', id: 'discogs:99', name: 'LP' }] },
        { title: 'Article Single' },
        { title: 'Verified Track', catalog: [], verification: { via: 'release', recordingId: recId } },
      ],
      nextOffset: null, round: 1, catalogFailures: 0, catalogReadyAt: 0, delaySeconds: 1,
    },
  }];
  await expandArtist({
    subject: { name: 'Echoes', blueprint: 'music-artist' },
    accumulatedMetadata: { musicbrainzId: mbid, discogsId: '42' },
    existingSignals: [],
  }, previous, request, '');
  const idx = name => lookedUp.findIndex(q => q.includes(name));
  assert.ok(idx('Verified Track') >= 0 && idx('Article Single') > idx('Verified Track'));
  assert.ok(idx('Discogs Deep Track') > idx('Article Single'));
});

test('culturalSeeds collapses duplicate book_reference when memberCredits already authored the same book', async () => {
  const { culturalSeeds } = await import('../src/blueprints/culturalRelationships.ts');
  const text = 'Billy Corgan published his poetry book, Blinking with Fists, in 2004.';
  const start = text.indexOf('Blinking with Fists');
  const signals = [
    { source: 'musicbrainz', signalType: 'member_roster', title: 'Members', content: '',
      payload: { members: [{ name: 'Billy Corgan', mbid: '33333333-3333-4333-8333-333333333333' }] } },
    { source: 'wikipedia', signalType: 'lore_text', title: 'The Smashing Pumpkins', content: text,
      sourceUrl: 'https://en.wikipedia.org/wiki/The_Smashing_Pumpkins#Post-breakup',
      payload: { passages: [{ text, disputed: false, mentions: [
        { text: 'Blinking with Fists', style: 'italic', start, end: start + 'Blinking with Fists'.length },
      ] }] } },
  ];
  const books = culturalSeeds(signals, 'The Smashing Pumpkins').filter(r => r.links[0]?.target.kind === 'book');
  assert.equal(books.length, 1);
  assert.equal(books[0].links[0].relation, 'authored');
  assert.equal(books[0].root.label, 'Billy Corgan');
});

test('recordStories deduplicates multiple remixes resolving to the same recording and physical release', async () => {
  const { recordStories } = await import('../src/blueprints/musicRelationships.ts');
  const targetRec = '44444444-4444-4444-8444-444444444444';
  const releaseId = '55555555-5555-4555-8555-555555555555';
  const makePath = (song, recId) => ({
    root: { kind: 'recording', id: recId, label: song },
    links: [
      { relation: 'remix_of', evidence: 'https://musicbrainz.org/recording/' + recId,
        target: { kind: 'recording', id: targetRec, label: 'Hurricane' } },
      { relation: 'appears_on', evidence: 'https://musicbrainz.org/release/' + releaseId,
        target: { kind: 'release', id: releaseId, label: 'This Is War',
          facts: { performer: 'Thirty Seconds to Mars', format: '12" Vinyl', year: '2009' } } },
    ],
  });
  const stories = recordStories([
    makePath('Hurricane (Remix A)', '66666666-6666-4666-8666-666666666666'),
    makePath('Hurricane (Remix B)', '77777777-7777-4777-8777-777777777777'),
  ]);
  assert.equal(stories.length, 1);
  assert.equal(stories[0].song, 'Hurricane (Remix A)');
});

test('discoveryEval computes coverage, truncation and baseline deltas offline', async () => {
  const { evaluateSnapshot, diffScorecards } = await import('../src/core/discoveryEval.ts');
  const wiki = 'https://en.wikipedia.org/wiki/Sample_Band';
  const makeSong = (n) => ({
    source: 'song-research', signalType: 'song_evidence', title: 'Track ' + n, externalKey: 'song-' + n,
    content: 'Story ' + n,
    payload: { connections: [{ kind: 'Samples', title: 'Inside “Track ' + n + '”', song: 'Track ' + n,
      story: 'Story ' + n, sourceUrl: wiki }] },
  });
  const before = evaluateSnapshot([
    { name: 'Sample Band', signals: [makeSong(1), makeSong(2)] },
    { name: 'Empty Band', signals: [] },
  ]);
  const after = evaluateSnapshot([
    { name: 'Sample Band', signals: [makeSong(1), makeSong(2), makeSong(3), makeSong(4)] },
    { name: 'Empty Band', signals: [] },
  ]);
  assert.equal(before.artistsWithStories, 1);
  assert.equal(before.coveragePct, 50);
  assert.equal(before.truncatedStories, 0);
  assert.equal(after.totalUniqueCandidates, 4);
  assert.equal(after.totalSelectedStories, 4);
  assert.equal(after.truncatedStories, 0);
  assert.equal(after.artistsTruncated, 0);
  const diff = diffScorecards(before, after);
  assert.equal(diff.totalSelectedStories, 2);
  assert.equal(diff.truncatedStories, 0);
  assert.equal(diff.byKind.Samples, 2);
});

test('culturalStories attaches structured project metadata for member side projects', async () => {
  const { culturalStories } = await import('../src/blueprints/culturalRelationships.ts');
  const [story] = culturalStories([{
    root: { kind: 'member', id: 'm1', label: 'Daron Malakian' },
    links: [{
      relation: 'formed',
      evidence: 'https://en.wikipedia.org/wiki/System_of_a_Down#Hiatus',
      target: { kind: 'project', id: 'p1', label: 'Scars on Broadway' },
    }],
  }]);
  assert.equal(story.kind, 'Other projects');
  assert.deepEqual(story.project, { member: 'Daron Malakian', name: 'Scars on Broadway', relation: 'formed' });
});

test('mediaCredits extracts video game and TV placements into In games and On TV stories', async () => {
  const { culturalSeeds, culturalStories } = await import('../src/blueprints/culturalRelationships.ts');
  const gameText = 'Their song "Exit" was featured in the 2004 video game Driv3r.';
  const tvText = 'Their song "Baby Blue" was featured in the television series Breaking Bad.';
  const mkMention = (text, phrase, extra) => {
    const start = text.indexOf(phrase);
    return { text: phrase, start, end: start + phrase.length, ...extra };
  };
  const signals = [
    { source: 'wikipedia', signalType: 'lore_text', title: 'Test Band', content: gameText,
      sourceUrl: 'https://en.wikipedia.org/wiki/Test_Band#Media',
      payload: { passages: [
        { text: gameText, disputed: false, mentions: [
          mkMention(gameText, 'Exit', { style: 'quoted' }),
          mkMention(gameText, 'Driv3r', { style: 'italic', page: 'Driv3r' }),
        ] },
        { text: tvText, disputed: false, mentions: [
          mkMention(tvText, 'Baby Blue', { style: 'quoted' }),
          mkMention(tvText, 'Breaking Bad', { style: 'italic', page: 'Breaking_Bad' }),
        ] },
      ] } },
  ];
  const stories = culturalStories(culturalSeeds(signals, 'Test Band'));
  assert.equal(stories.length, 2);
  assert.equal(stories[0].kind, 'In games');
  assert.equal(stories[0].title, 'Driv3r');
  assert.equal(stories[0].song, 'Exit');
  assert.equal(stories[1].kind, 'On TV');
  assert.equal(stories[1].title, 'Breaking Bad');
  assert.equal(stories[1].song, 'Baby Blue');
});
