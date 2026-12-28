#!/usr/bin/env python3
"""Local server for the MD browser Web BlastEm page.

Serves this folder AND a same-origin CORS proxy at
/proxy?url=<encoded target>, so the in-page bridge can
read sites that send no Access-Control-Allow-Origin
(mai.co.jp, baboo.net, ...).  Public CORS proxies are
unreliable (allorigins/codetabs were down or timing out
when checked on 2026-12-28), so for local use this is
the dependable route:

    python serve.py 8000
    -> open http://localhost:8000/

Standard library only.  Binds 127.0.0.1 only: the proxy
fetches arbitrary URLs, so it must not be exposed to
the LAN.  On GitHub Pages there is no /proxy; the
bridge detects that (no X-MD-Proxy header), skips it,
and falls back to the public proxies / your own
Cloudflare Worker (cors-proxy-worker.js).
"""
import ssl
import sys
import urllib.error
import urllib.parse
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

USER_AGENT = (
    "Mozilla/5.0 (Linux; Android 13; Pixel 7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/120.0 Mobile Safari/537.36 MD-Browser-Bridge/1.0"
)
MAX_BYTES = 16 * 1024 * 1024


def ssl_context(verify=True):
    if not verify:
        return ssl._create_unverified_context()
    try:
        import certifi

        return ssl.create_default_context(cafile=certifi.where())
    except ImportError:
        return ssl.create_default_context()


def fetch_target(url):
    """Return (status, content_type, body)."""
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": USER_AGENT,
            "Accept-Encoding": "identity",
        },
    )
    try:
        resp = urllib.request.urlopen(
            req, timeout=15, context=ssl_context(True)
        )
    except urllib.error.HTTPError as e:
        resp = e  # target's own 404 etc. is still a page
    except (urllib.error.URLError, ssl.SSLError) as e:
        # urllib wraps certificate failures in URLError, so
        # catching ssl.SSLError alone misses them (this is
        # how abehiroshi.la.coocan.jp, whose certificate has
        # expired, kept failing in fix12 even though the
        # fallback below already existed).  Same policy as
        # md_pico_bridge.py V5+: verified first (certifi if
        # available), unverified retry only after a
        # certificate-verify failure, and never silently.
        reason = getattr(e, "reason", e)
        is_cert = (
            isinstance(reason, ssl.SSLCertVerificationError)
            or "CERTIFICATE_VERIFY_FAILED" in str(e)
            or "certificate has expired" in str(e)
        )
        if not is_cert:
            raise
        print(
            "[proxy] TLS certificate verify failed (%s); "
            "retrying WITHOUT verification: %s" % (reason, url),
            flush=True,
        )
        try:
            resp = urllib.request.urlopen(
                req, timeout=15, context=ssl_context(False)
            )
        except urllib.error.HTTPError as e:
            resp = e
    with resp:
        body = resp.read(MAX_BYTES + 1)[:MAX_BYTES]
        return (
            resp.status,
            resp.headers.get("Content-Type", "application/octet-stream"),
            body,
        )


class Handler(SimpleHTTPRequestHandler):
    # blastem.wasm.gz must be served as a plain gzip file, NOT
    # with Content-Encoding: gzip: the page decompresses it
    # itself (fix16, GitHub 25 MB web-upload limit).  Without
    # this, guess_type('blastem.wasm.gz') reports encoding
    # 'gzip' and the browser would decompress transparently
    # (the page tolerates that too, but keep it explicit).
    extensions_map = {
        **SimpleHTTPRequestHandler.extensions_map,
        ".gz": "application/gzip",
        ".wasm": "application/wasm",
    }

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(Path(__file__).parent), **kwargs)

    def end_headers(self):
        # Avoid stale blastem.js/wasm/bridge.js after updates.
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path != "/proxy":
            return super().do_GET()
        url = urllib.parse.parse_qs(parsed.query).get("url", [""])[0]
        # abehiroshi.la.coocan.jp is the real host; without
        # "la." the server accepts then times out (2026-12-28).
        if "://abehiroshi.coocan.jp" in url:
            url = url.replace("://abehiroshi.coocan.jp",
                              "://abehiroshi.la.coocan.jp", 1)
            print("[proxy] corrected host ->", url, flush=True)
        if not url.lower().startswith(("http://", "https://")):
            return self.send_error(400, "usage: /proxy?url=<encoded URL>")
        try:
            status, ctype, body = fetch_target(url)
        except Exception as e:  # DNS, timeout, reset, ...
            print("[proxy] FAILED", url, repr(e), flush=True)
            # Mark X-MD-Proxy + X-MD-Error so the bridge knows
            # serve.py is alive (a bare 502 made it mark the
            # local proxy dead for the whole session) but the
            # target failed.  The client may already have
            # aborted (its timeout raced ours): writing then
            # raised ConnectionAbortedError with a traceback.
            body = ("proxy fetch failed: %s" % e).encode()
            try:
                self.send_response(502)
                self.send_header("Content-Type", "text/plain")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Access-Control-Allow-Origin", "*")
                self.send_header("X-MD-Proxy", "1")
                self.send_header("X-MD-Error", "1")
                self.end_headers()
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionAbortedError, OSError):
                pass
            return
        print("[proxy] %s -> %d %s %d bytes" % (url, status, ctype, len(body)), flush=True)
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("X-MD-Proxy", "1")
        self.send_header("X-MD-Status", str(status))
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionAbortedError, OSError):
            pass  # client aborted; not a server error


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
    ThreadingHTTPServer.daemon_threads = True
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    print("MD browser page + CORS proxy: http://localhost:%d/" % port)
    print("Ctrl+C to stop.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
