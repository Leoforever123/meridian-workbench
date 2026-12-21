import type { MeridianDatabase } from '../database.js';
import { queryStream } from './streams.js';

export const venues = [
  {
    id: 'OSDI',
    title: 'Operating Systems Design and Implementation',
    url: 'https://www.usenix.org/conferences/byname/190',
    platform: 'usenix',
  },
  {
    id: 'NSDI',
    title: 'Networked Systems Design and Implementation',
    url: 'https://www.usenix.org/conferences/byname/150',
    platform: 'usenix',
  },
  {
    id: 'arXiv Systems',
    title: 'Operating systems, networking and distributed computing',
    url: 'https://arxiv.org/list/cs.OS/recent',
    platform: 'arxiv',
  },
  {
    id: 'arXiv AI',
    title: 'Artificial intelligence and machine learning',
    url: 'https://arxiv.org/list/cs.AI/recent',
    platform: 'arxiv',
  },
];

export function listVenues(ledger: MeridianDatabase) {
  return venues.map((v) => {
    const { total, unread } = queryStream(ledger, { scope: { kind: 'venue', venue: v.id }, limit: 1 });
    return { ...v, total, unread };
  });
}
