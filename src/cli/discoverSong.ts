import { harvestSongs } from '../harvesters/songs.js';
import { songTitles } from '../extractors/songClaims.js';

const [name, ...songs] = process.argv.slice(2);
if (!name || !songTitles(songs).length) throw Error('Usage: npm run discover:song -- "Artist" "Song"');
const signals = await harvestSongs({
  id: 'preview', blueprint: 'music-artist', externalKey: 'preview', name,
  normalizedName: name.toLowerCase(), context: {}, enrichedMetadata: {},
  harvestedAt: null, resolvedAt: null,
}, {}, songs);
console.log(JSON.stringify(signals.map(s => ({ song: s.title, ...s.payload })), null, 2));
