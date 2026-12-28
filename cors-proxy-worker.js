// Optional self-hosted CORS proxy for the in-page MD
// browser bridge.  Deploy as a Cloudflare Worker
// (free tier is enough), then put its URL into the
// page's proxy settings as:
//   https://<your-worker>.workers.dev/?url={url}
//
// It fetches the target server-side and returns the
// body with Access-Control-Allow-Origin: *, which is
// what the browser needs to let the page read sites
// that do not send CORS headers themselves.
export default {
  async fetch(request) {
    const url = new URL(request.url).searchParams.get('url');
    if (!url || !/^https?:\/\//i.test(url)) {
      return new Response('usage: ?url=<encoded target URL>',
                          { status: 400 });
    }
    const resp = await fetch(url, {
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Linux; Android 13; Pixel 7) ' +
          'AppleWebKit/537.36 (KHTML, like Gecko) ' +
          'Chrome/120.0 Mobile Safari/537.36 MD-Browser-Bridge/1.0'
      }
    });
    const headers = new Headers(resp.headers);
    headers.set('Access-Control-Allow-Origin', '*');
    headers.set('X-MD-Proxy', '1');
    headers.set('X-MD-Status', String(resp.status));
    headers.delete('content-security-policy');
    headers.delete('x-frame-options');
    // Always 200: the bridge reads the target's real
    // status from X-MD-Status, and a non-2xx here would
    // look like the proxy itself failing.
    return new Response(resp.body, { status: 200, headers });
  }
};
