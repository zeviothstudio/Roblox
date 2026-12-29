// GET /api/videos : returns every public upload on the SkyeMoz channel.
// The API key stays on the server (Vercel env var YOUTUBE_API_KEY).
const HANDLE = '@skyemozofficial';
const API = 'https://www.googleapis.com/youtube/v3/';
const FRESH_MS = 30 * 60 * 1000;
let cache = null; // { at, data }, reused while the function instance stays warm
let pending = null; // shared by requests that arrive during a refresh

async function yt(path, params) {
  const res = await fetch(API + path + '?' + new URLSearchParams(params), {
    headers: { 'x-goog-api-key': process.env.YOUTUBE_API_KEY },
    signal: AbortSignal.timeout(8000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error('YouTube API error');
    err.status = res.status;
    err.reason = body.error?.errors?.[0]?.reason || 'unknown';
    throw err;
  }
  return body;
}

async function playlist(playlistId) {
  const items = [];
  let pageToken = '';
  do {
    const page = await yt('playlistItems', {
      part: 'contentDetails', playlistId, maxResults: '50', ...(pageToken && { pageToken }),
    });
    items.push(...page.items.map((i) => i.contentDetails.videoId));
    pageToken = page.nextPageToken || '';
  } while (pageToken);
  return items;
}

function seconds(iso = '') {
  const m = iso.match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
  if (!m) return 0;
  const [d, h, min, s] = m.slice(1).map((n) => Number(n || 0));
  return d * 86400 + h * 3600 + min * 60 + s;
}

async function load() {
  const channel = (await yt('channels', { part: 'contentDetails', forHandle: HANDLE })).items?.[0];
  if (!channel) throw Object.assign(new Error('Channel not found'), { status: 404, reason: 'channelNotFound' });

  const ids = await playlist(channel.contentDetails.relatedPlaylists.uploads);

  // The API has no "is a Short" field. The channel's "UUSH" playlist lists its
  // Shorts, but YouTube does not document it, so fall back to length + #shorts.
  let shortIds = null;
  try {
    shortIds = new Set(await playlist('UUSH' + channel.id.slice(2)));
  } catch (e) {
    if (e.reason === 'quotaExceeded') throw e;
  }

  const videos = [];
  for (let i = 0; i < ids.length; i += 50) {
    const page = await yt('videos', { part: 'snippet,contentDetails,status', id: ids.slice(i, i + 50).join(',') });
    for (const v of page.items) {
      if (v.status.privacyStatus !== 'public' || v.snippet.liveBroadcastContent === 'upcoming') continue;
      const duration = seconds(v.contentDetails.duration);
      const isShort = shortIds
        ? shortIds.has(v.id)
        : duration > 0 && duration <= 180 && /#shorts?\b/i.test(v.snippet.title + ' ' + v.snippet.description);
      videos.push({
        id: v.id,
        title: v.snippet.title,
        description: v.snippet.description,
        thumbnails: v.snippet.thumbnails,
        publishedAt: v.snippet.publishedAt,
        url: isShort ? `https://www.youtube.com/shorts/${v.id}` : `https://www.youtube.com/watch?v=${v.id}`,
        duration,
        isShort,
        embeddable: v.status.embeddable !== false,
      });
    }
  }
  videos.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
  return { videos, updatedAt: new Date().toISOString() };
}

module.exports = async function handler(req, res) {
  const fail = (code, message) => {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(code).json({ error: message });
  };
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return fail(405, 'Use GET.');
  }
  // Query strings would skip the CDN cache and spend quota, so refuse them.
  if ((req.url || '').includes('?')) return fail(400, 'This endpoint takes no parameters.');
  if (!process.env.YOUTUBE_API_KEY) return fail(500, 'YouTube is not configured on the server.');

  const ok = (data) => {
    res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=1800, stale-while-revalidate=86400');
    return res.status(200).json(data);
  };
  if (cache && Date.now() - cache.at < FRESH_MS) return ok(cache.data);

  try {
    pending = pending || load().finally(() => { pending = null; });
    cache = { at: Date.now(), data: await pending };
    return ok(cache.data);
  } catch (e) {
    console.error('videos:', e.status || '', e.reason || e.name); // never log the key
    if (cache) return ok(cache.data);
    if (e.reason === 'quotaExceeded') return fail(429, 'YouTube daily limit reached. Try again later.');
    return fail(502, 'Could not load videos from YouTube.');
  }
};
