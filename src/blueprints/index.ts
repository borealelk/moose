import type { DiscoveryBlueprint } from '../core/types.js';
import { genericSubjectBlueprint } from './genericSubject.js';
import { musicArtistBlueprint } from './musicArtist.js';

const REGISTRY = new Map<string, DiscoveryBlueprint>([
  [musicArtistBlueprint.name, musicArtistBlueprint],
  [genericSubjectBlueprint.name, genericSubjectBlueprint],
]);

export function getBlueprint(name: string): DiscoveryBlueprint {
  return REGISTRY.get(name) ?? genericSubjectBlueprint;
}

export function listBlueprints(): Array<{
  name: string;
  description: string;
  harvesters: string[];
}> {
  return [...REGISTRY.values()].map((b) => ({
    name: b.name,
    description: b.description,
    harvesters: b.harvesters,
  }));
}
