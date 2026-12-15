import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export async function search(query, cutoff) {
  assert(process.env.EPOCHAL_API_KEY, 'Set EPOCHAL_API_KEY for research');
  const res = await fetch('https://api.epochal.com/v1/time-portal/search', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(45000),
    headers: {
      'Content-Type': 'application/json',
      'Accept-Datetime': cutoff,
      'x-api-key': process.env.EPOCHAL_API_KEY,
    },
    body: JSON.stringify({ query, num_results: 10 }),
  });
  if (!res.ok) throw Error('Epochal search failed with HTTP ' + res.status);
  return res.json();
}

export function sources(replies, cutoff) {
  const seen = new Set(),
    items = [];
  for (const r of replies) {
    assert(Date.parse(r.as_of) === Date.parse(cutoff), 'archive cutoff mismatch');
    for (const row of r.results) {
      if (!(Date.parse(row.published_at) <= Date.parse(cutoff)) || !row.snippet?.trim()) continue;
      const url = new URL(row.url);
      if (url.protocol !== 'https:' || url.username || url.password || seen.has(url.href)) continue;
      seen.add(url.href);
      items.push({
        id: 'S' + (items.length + 1),
        url: url.href,
        title: row.title,
        published: row.published_at,
        snippet: row.snippet.slice(0, 1200),
      });
    }
  }
  return items;
}
