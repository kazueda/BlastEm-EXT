// In-page MD browser bridge: JavaScript port of the
// service half of md_pico_bridge.py (BRIDGE V12;
// V17 = parallel CORS-proxy race + corsproxy.link
// (fix17, GitHub Pages proxy timeout); V16 = frameset
// expansion (fix15); V15 = abehiroshi host fix + local-proxy error
// fix14 (static hosting): relative proxy template is
// only attempted on localhost (serve.py); on a static
// homepage it is skipped without a wasted 404 round
// trip, and the preferred public proxy is remembered
// in localStorage across visits.
// handling, ROM fix10; V14 = multi-palette, ROM fix9),
// running inside the Web BlastEm page instead of on
// Windows.  The ROM talks to it over the emulated
// IO Port EXT serial registers; this script does the
// fetching (fetch API), HTML -> 38-column layout
// conversion, Shift_JIS encoding and image -> VDP
// tile conversion, then answers with the same
// HELLO / HDR / CHUNK / ACK / END framing.
//
// Fetching arbitrary sites from a web page is subject
// to CORS: sites without Access-Control-Allow-Origin
// cannot be read directly.  The bridge therefore
// tries, in order: direct fetch, then each configured
// CORS proxy template (see the page UI / README).
// A self-hosted proxy (cors-proxy-worker.js) is the
// reliable option; public proxies are best-effort.
'use strict';
(function () {
  var BRIDGE_VERSION = 17;
  var TEXT_COLS = 38;
  var BODY_MAX = 30000;
  var IMG_TILE_BUDGET = 24000;
  var MAX_IMAGES = 6;
  var CHUNK = 256; /* ROM chunk_buf is 512 B; escaped data
   * can double, so 256 raw bytes always fit.  1024 made
   * the ROM reject every chunk (BAD CHUNK LEN, no ACK)
   * and the bridge retry for up to 90 s. */

  var logEl = null;
  function log(msg) {
    if (!logEl) logEl = document.getElementById('bridgelog');
    var line = '[bridge] ' + msg;
    if (window.console) console.log(line);
    if (logEl) {
      logEl.value += line + '\n';
      /* cap the log: value += copies the whole text and
       * scrollHeight forces layout, so an unbounded log
       * gets quadratically slower */
      if (logEl.value.length > 8192)
        logEl.value = logEl.value.slice(-8192);
      logEl.scrollTop = logEl.scrollHeight;
    }
  }

  // ---- wire helpers (same as md_pico_bridge.py) ----
  function crc16(bytes) {
    var crc = 0xFFFF;
    for (var i = 0; i < bytes.length; i++) {
      crc ^= bytes[i] << 8;
      for (var b = 0; b < 8; b++) {
        crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xFFFF
                             : (crc << 1) & 0xFFFF;
      }
    }
    return crc;
  }
  function crcLine(text) {
    var bytes = [];
    for (var i = 0; i < text.length; i++) bytes.push(text.charCodeAt(i) & 0xFF);
    var hex = crc16(bytes).toString(16).toUpperCase();
    while (hex.length < 4) hex = '0' + hex;
    return text + ' *' + hex;
  }
  function escapeBody(data) {
    var out = [];
    for (var i = 0; i < data.length; i++) {
      var b = data[i];
      if (b === 0x1B) { out.push(0x1B, 0x42); }
      else if (b === 0x2B) { out.push(0x1B, 0x41); }
      else if (b <= 3) { out.push(0x1B, 0x50 + b); }
      else out.push(b);
    }
    return new Uint8Array(out);
  }

  // ---- Shift_JIS encoding ----
  function encodeSjis(text) {
    var out = [];
    for (var i = 0; i < text.length; i++) {
      var c = text[i];
      var o = c.charCodeAt(0);
      if (c === '\n' || (o >= 32 && o < 127)) { out.push(o); continue; }
      if (o === 0x00A0) { out.push(0x20); continue; }
      var code = (window.SJIS_MAP || {})[c];
      if (code === undefined) { out.push(0x3F); continue; }
      if (code > 0xFF) out.push(code >> 8, code & 0xFF);
      else out.push(code >= 0xA1 ? code : 0x3F);
    }
    return out;
  }

  // ---- URL normalisation (same fixes as V9/V12) ----
  function normalizeUrl(url) {
    url = (url || '').trim();
    if (url.endsWith(']') && url.indexOf('[') < 0) url = url.slice(0, -1);
    url = url.replace('baboo.boo.net', 'www.baboo.net');
    url = url.replace('mai.cc.jp', 'mai.co.jp');
    /* abehiroshi.la.coocan.jp is the real host;
     * abehiroshi.coocan.jp (no 'la.') accepts the
     * connection then times out / empty-replies
     * (user log 2026-12-28, verified live). */
    url = url.replace('://abehiroshi.coocan.jp',
                      '://abehiroshi.la.coocan.jp');
    if (url.indexOf('abehiroshi.coocan.jp') === 0)
      url = 'abehiroshi.la.coocan.jp' +
            url.slice('abehiroshi.coocan.jp'.length);
    if (url && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url)) url = 'https://' + url;
    return url;
  }

  // ---- fetching with CORS fallbacks ----
  function proxyTemplates() {
    var el = document.getElementById('proxytemplates');
    var text = el ? el.value : '';
    return text.split('\n').map(function (s) { return s.trim(); })
      .filter(function (s) { return s && s.indexOf('{url}') >= 0; });
  }
  function imagesEnabled() {
    var el = document.getElementById('bridgeimages');
    return !el || el.checked;
  }
  var preferredProxy = -1; /* index into proxyTemplates() */
  var localProxyDead = false; /* /proxy absent (GitHub Pages) */
  var directDeadHosts = {};   /* host -> CORS already failed */
  async function fetchVia(url) {
    var templates = proxyTemplates();
    if (preferredProxy < 0) {
      try {
        var saved = localStorage.getItem('mdbridge_proxy');
        if (saved) preferredProxy = templates.indexOf(saved);
      } catch (e) {}
    }
    var order = templates.map(function (_, i) { return i; });
    if (preferredProxy >= 0 && preferredProxy < templates.length) {
      order.splice(order.indexOf(preferredProxy), 1);
      order.unshift(preferredProxy);
    }
    var host = '';
    try { host = new URL(url).host; } catch (e) {}
    /* attempts: [fetchUrl, label, templateIndex(-1=direct)].
     * A relative template is the same-origin proxy served by
     * serve.py; on GitHub Pages it is skipped (not localhost). */
    var attempts = [];
    if (!directDeadHosts[host]) attempts.push([url, 'direct/CORS', -1]);
    var isLocalHost = /^(localhost|127\.0\.0\.1|\[::1\])$/
      .test(location.hostname || '');
    order.forEach(function (i) {
      var t = templates[i];
      var isRelative = !/^https?:\/\//i.test(t);
      if (isRelative && (localProxyDead || !isLocalHost)) return;
      attempts.push([t.replace('{url}', encodeURIComponent(url)),
                     'proxy ' + t.split('?')[0], i]);
    });

    /* One attempt.  ctl is registered so a race winner can
     * abort the losers instead of letting them run on. */
    async function attemptOnce(att, registry) {
      var fetchUrl = att[0], label = att[1], tIndex = att[2];
      var isLocal = tIndex >= 0 && !/^https?:\/\//i.test(templates[tIndex]);
      var ctl = (typeof AbortController !== 'undefined')
        ? new AbortController() : null;
      if (ctl) registry.push(ctl);
      /* Public proxies are flaky (user 2026-12-28: on GitHub
       * Pages corsproxy.site timed out at the old 8 s limit
       * while answering in ~1-3 s at other times), so allow
       * 12 s and race them (below) instead of serial waits. */
      var timeoutMs = tIndex < 0 ? 5000 : isLocal ? 25000 : 12000;
      var timer = ctl ? setTimeout(function () { ctl.abort(); },
                                   timeoutMs) : null;
      try {
        var resp = await fetch(fetchUrl,
          { redirect: 'follow',
            signal: ctl ? ctl.signal : undefined });
        var isMdProxy = resp.headers.get('x-md-proxy');
        if (isLocal && !isMdProxy) {
          localProxyDead = true;
          throw new Error('no local proxy (serve.py not used)');
        }
        if (isLocal && resp.headers.get('x-md-error')) {
          /* serve.py alive but target failed: do not mark
           * the local proxy dead; fall through to public. */
          var ebuf = new Uint8Array(await resp.arrayBuffer());
          throw new Error('target fetch failed: ' +
            new TextDecoder().decode(ebuf).slice(0, 60));
        }
        var buf = new Uint8Array(await resp.arrayBuffer());
        /* A public proxy answering 401/403/429/5xx is the proxy
         * failing, not the target page.  Our own proxies mark
         * X-MD-Proxy and pass the real status in X-MD-Status. */
        if (tIndex >= 0 && !isMdProxy &&
            (resp.status >= 400 || buf.length === 0))
          throw new Error('HTTP ' + resp.status + ', ' +
                          buf.length + ' bytes');
        if (tIndex >= 0) {
          preferredProxy = tIndex;
          try { localStorage.setItem('mdbridge_proxy',
                  templates[tIndex]); } catch (e) {}
          log('fetched via ' + label + ' (' + buf.length + ' bytes)');
        }
        var status = parseInt(resp.headers.get('x-md-status'), 10);
        return {
          status: isNaN(status) ? resp.status : status,
          contentType: resp.headers.get('content-type') || '',
          finalUrl: tIndex < 0 ? (resp.url || url) : url,
          data: buf
        };
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    function failMsg(att, e) {
      var msg = (e && e.name === 'AbortError')
        ? 'timeout' : String((e && e.message) || e);
      log('fetch failed (' + att[1] + '): ' + msg);
      return att[1] + ': ' + msg;
    }
    /* Race a wave of attempts: first success wins, losers are
     * aborted.  Returns {ok:result} or {failures:[...]}. */
    function raceWave(wave) {
      return new Promise(function (resolve) {
        if (!wave.length) { resolve({ failures: [] }); return; }
        var registry = [], failures = [], left = wave.length, done = false;
        wave.forEach(function (att, idx) {
          attemptOnce(att, registry).then(function (r) {
            if (done) return;
            done = true;
            registry.forEach(function (c) {
              try { c.abort(); } catch (e) {}
            });
            resolve({ ok: r });
          }, function (e) {
            if (done) return; /* loser aborted by the winner */
            failures[idx] = failMsg(att, e);
            if (--left === 0 && !done)
              resolve({ failures: failures.filter(Boolean) });
          });
        });
      });
    }

    var failures = [];
    var localAtt = attempts.filter(function (a) {
      return a[2] >= 0 && !/^https?:\/\//i.test(templates[a[2]]);
    });
    var rest = attempts.filter(function (a) {
      return localAtt.indexOf(a) < 0;
    });
    /* Local serve.py proxy first, alone: it is reliable and
     * racing it against public proxies would waste both. */
    if (localAtt.length) {
      var lr = await raceWave(localAtt);
      if (lr.ok) return lr.ok;
      failures = failures.concat(lr.failures);
    }
    /* Wave 1: direct + first two public proxies in parallel
     * (default corsproxy.site + corsproxy.link, both verified
     * live 2026-12-28 for mai/baboo/abehiroshi + images).
     * Wave 2: the remaining proxies.  Then wave 1 once more:
     * a single timeout on a public proxy is usually transient,
     * and the ROM is kept alive by WAIT lines meanwhile. */
    var proxies = rest.filter(function (a) { return a[2] >= 0; });
    var direct = rest.filter(function (a) { return a[2] < 0; });
    var wave1 = direct.concat(proxies.slice(0, 2));
    var wave2 = proxies.slice(2);
    var rounds = [wave1, wave2, wave1];
    for (var r = 0; r < rounds.length; r++) {
      if (!rounds[r].length) continue;
      if (r === 2) log('retrying proxies once: ' + url);
      var res = await raceWave(rounds[r]);
      if (res.ok) return res.ok;
      failures = failures.concat(res.failures);
    }
    if (host && direct.length) directDeadHosts[host] = true;
    var err = new Error('all fetch attempts failed');
    err.attempts = failures;
    throw err;
  }

  // ---- charset decoding ----
  function decodePage(raw, contentType) {
    function dec(label) {
      try { return new TextDecoder(label).decode(raw); }
      catch (e) { return null; }
    }
    if (raw.length >= 3 && raw[0] === 0xEF && raw[1] === 0xBB && raw[2] === 0xBF)
      return dec('utf-8');
    if (raw.length >= 2 && ((raw[0] === 0xFF && raw[1] === 0xFE) ||
                            (raw[0] === 0xFE && raw[1] === 0xFF)))
      return dec('utf-16');
    var head = '';
    for (var i = 0; i < Math.min(raw.length, 4096); i++)
      head += String.fromCharCode(raw[i]);
    var m = head.match(/<meta[^>]+charset\s*=\s*["']?\s*([A-Za-z0-9._-]+)/i);
    var labels = [];
    if (m) labels.push(m[1]);
    var cm = /charset=([A-Za-z0-9._-]+)/i.exec(contentType || '');
    if (cm && !/iso-8859-1|windows-1252|us-ascii/i.test(cm[1])) labels.push(cm[1]);
    for (var j = 0; j < labels.length; j++) {
      var t = dec(labels[j]);
      if (t !== null) return t;
    }
    // Guess: ISO-2022-JP escape, then strict UTF-8, then
    // Shift_JIS vs EUC-JP by replacement/halfwidth score.
    for (var k = 0; k + 1 < raw.length; k++) {
      if (raw[k] === 0x1B && raw[k + 1] === 0x24) return dec('iso-2022-jp');
    }
    try { return new TextDecoder('utf-8', { fatal: true }).decode(raw); }
    catch (e) { /* fall through */ }
    function score(text) {
      var bad = 0;
      for (var n = 0; n < text.length; n++) {
        var o = text.charCodeAt(n);
        if (o === 0xFFFD) bad += 10;
        else if ((o >= 0xFF61 && o <= 0xFF9F) || (o >= 0xE000 && o <= 0xF8FF)) bad += 3;
        else if (o < 32 && o !== 10 && o !== 9 && o !== 13) bad += 5;
      }
      return bad;
    }
    var sjis = dec('shift_jis') || '';
    var euc = dec('euc-jp') || '';
    return score(sjis) <= score(euc) ? sjis : euc;
  }

  // ---- HTML -> layout items (port of _LayoutParser) ----
  var SKIP_TAGS = { script: 1, style: 1, noscript: 1, svg: 1, iframe: 1,
    object: 1, canvas: 1, video: 1, audio: 1, button: 1, select: 1,
    textarea: 1 };
  function htmlToItems(html, baseUrl, suppressTitle) {
    var doc = new DOMParser().parseFromString(html, 'text/html');
    var items = [];
    var runs = [];
    var state = { bold: 0, heading: 0, quote: 0, align: 'L', link: null,
                  liPending: false };
    function attr() { return state.heading ? 'H' : state.bold ? 'B' : '0'; }
    function add(text) {
      if (!text) return;
      var a = attr();
      var last = runs[runs.length - 1];
      if (last && last[0] === a && last[2] === state.link) last[1] += text;
      else runs.push([a, text, state.link]);
    }
    function flush(blank) {
      var r = runs; runs = [];
      while (r.length && !r[0][1].trim()) r.shift();
      while (r.length && !r[r.length - 1][1].trim()) r.pop();
      if (r.length) {
        r[0][1] = r[0][1].replace(/^\s+/, '');
        r[r.length - 1][1] = r[r.length - 1][1].replace(/\s+$/, '');
        var indent = state.quote ? 2 : 0;
        var first = indent;
        if (state.liPending) {
          r.unshift(['0', '・ ', null]);
          indent += 2;
          state.liPending = false;
        }
        items.push(['block', r, state.align, first, indent]);
      }
      if (blank && items.length && items[items.length - 1][0] !== 'blank')
        items.push(['blank']);
    }
    function resolve(url) {
      if (!url) return null;
      url = url.trim();
      if (!url || /^(#|javascript:|mailto:|tel:)/i.test(url)) return null;
      try { return new URL(url, baseUrl).href; } catch (e) { return null; }
    }
    function walk(node) {
      for (var i = 0; i < node.childNodes.length; i++) {
        var child = node.childNodes[i];
        if (child.nodeType === 3) {
          add(child.nodeValue.replace(/\s+/g, ' '));
          continue;
        }
        if (child.nodeType !== 1) continue;
        var tag = child.tagName.toLowerCase();
        if (SKIP_TAGS[tag]) continue;
        if (tag === 'input') {
          var itype = (child.getAttribute('type') || 'text').toLowerCase();
          if (itype === 'text' || itype === 'search' || itype === '')
            add(' [________] ');
          else if (itype === 'submit' || itype === 'button' || itype === 'image')
            add(' [' + ((child.getAttribute('value') ||
                         child.getAttribute('alt') || '送信').trim()) + '] ');
          continue;
        }
        if (tag === 'area') {
          var href = resolve(child.getAttribute('href'));
          var label = (child.getAttribute('alt') || '').trim();
          if (href && label) {
            var saved = state.link;
            state.link = href;
            add(' [' + label + '] ');
            state.link = saved;
          }
          continue;
        }
        if (tag === 'br') { flush(false); continue; }
        if (tag === 'hr') {
          flush(true);
          items.push(['block', [['0', '-'.repeat(34), null]], 'C', 0, 0]);
          items.push(['blank']);
          continue;
        }
        if (tag === 'img') {
          var src = resolve(child.getAttribute('src') ||
                            child.getAttribute('data-src') || '');
          var alt = (child.getAttribute('alt') || '').trim();
          if (src) {
            flush(false);
            items.push(['image', src, alt, state.link]);
            if (alt.length > 1 && alt[0] !== '-' && alt[0] !== '[')
              items.push(['block', [['0', alt, state.link]], 'C', 0, 0]);
          }
          continue;
        }
        // Container / inline tags: save state, recurse, restore.
        var savedState = { bold: state.bold, heading: state.heading,
          quote: state.quote, align: state.align, link: state.link };
        var alignAttr = (child.getAttribute('align') || '').toLowerCase();
        var style = (child.getAttribute('style') || '').toLowerCase()
          .replace(/\s+/g, '');
        if (style.indexOf('text-align:center') >= 0) alignAttr = 'center';
        else if (style.indexOf('text-align:right') >= 0) alignAttr = 'right';
        var newAlign = alignAttr === 'center' ? 'C'
                     : alignAttr === 'right' ? 'R' : null;
        if (tag === 'a') state.link = resolve(child.getAttribute('href'));
        else if (tag === 'b' || tag === 'strong' || tag === 'th') state.bold++;
        else if (tag === 'font') {
          var size = (child.getAttribute('size') || '').trim();
          if (size[0] === '+' || '4567'.indexOf(size) >= 0) state.bold++;
        } else if (/^h[1-6]$/.test(tag)) {
          flush(true); state.heading++;
          if (newAlign) state.align = newAlign;
        } else if (tag === 'li') { flush(false); state.liPending = true; }
        else if (tag === 'blockquote') { flush(true); state.quote++; }
        else if (tag === 'pre') flush(true);
        else if (tag === 'p') { flush(true); if (newAlign) state.align = newAlign; }
        else if (['div', 'section', 'article', 'header', 'footer', 'nav',
                  'main', 'table', 'ul', 'ol', 'dl', 'center', 'figure',
                  'figcaption', 'address', 'form', 'map'].indexOf(tag) >= 0) {
          flush(false);
          if (tag === 'center') state.align = 'C';
          else if (newAlign) state.align = newAlign;
        } else if (tag === 'tr') flush(false);
        else if (tag === 'td' || tag === 'th') {
          if (runs.map(function (r) { return r[1]; }).join('').trim())
            add(' | ');
        }
        if (tag === 'pre') {
          child.textContent.split('\n').forEach(function (part, idx) {
            if (idx) flush(false);
            if (part) add(part.replace(/\t/g, '  '));
          });
        } else {
          walk(child);
        }
        if (/^h[1-6]$/.test(tag) || tag === 'p' || tag === 'blockquote' ||
            tag === 'pre' || tag === 'table' || tag === 'ul' || tag === 'ol')
          flush(true);
        else if (['div', 'section', 'article', 'header', 'footer', 'nav',
                  'main', 'li', 'tr', 'figure', 'figcaption', 'center',
                  'form', 'map'].indexOf(tag) >= 0)
          flush(false);
        state.bold = savedState.bold;
        state.heading = savedState.heading;
        state.quote = savedState.quote;
        state.align = savedState.align;
        state.link = savedState.link;
      }
    }
    if (!suppressTitle && doc.title && doc.title.trim()) {
      state.heading++;
      add(doc.title.trim());
      state.heading--;
      flush(true);
    }
    if (doc.body) walk(doc.body);
    flush(false);
    return items;
  }

  // ---- wrapping / encoding (port of _wrap_block etc.) ----
  function wrapBlock(runs, align, indentFirst, indentRest) {
    var tokens = [];
    runs.forEach(function (run) {
      var a = run[0], text = run[1], link = run[2];
      var i = 0;
      while (i < text.length) {
        var c = text[i];
        if (c === ' ') { tokens.push([a, ' ', link, true]); i++; }
        else if (c.charCodeAt(0) < 128) {
          var j = i;
          while (j < text.length && text.charCodeAt(j) < 128 && text[j] !== ' ') j++;
          while (j - i > TEXT_COLS) {
            tokens.push([a, text.slice(i, i + TEXT_COLS), link, false]);
            i += TEXT_COLS;
          }
          tokens.push([a, text.slice(i, j), link, false]);
          i = j;
        } else { tokens.push([a, c, link, false]); i++; }
      }
    });
    var lines = [], cur = [], width = 0;
    var indent = indentFirst, limit = TEXT_COLS - indent;
    tokens.forEach(function (tok) {
      var w = tok[1].length, isSpace = tok[3];
      if (isSpace && width === 0) return;
      if (width + w > limit && width > 0) {
        lines.push([indent, cur]);
        cur = []; width = 0;
        indent = indentRest; limit = TEXT_COLS - indent;
        if (isSpace) return;
      }
      if (isSpace && width + w > limit) return;
      cur.push([tok[0], tok[1], tok[2]]);
      width += w;
    });
    if (cur.length || !lines.length) lines.push([indent, cur]);
    return lines.map(function (entry) {
      var ind = entry[0], lineRuns = entry[1];
      while (lineRuns.length && !lineRuns[lineRuns.length - 1][1].trim())
        lineRuns.pop();
      var w = lineRuns.reduce(function (s, r) { return s + r[1].length; }, 0);
      var pad = ind;
      if (align === 'C') pad = Math.max(ind, Math.floor((TEXT_COLS - w) / 2));
      else if (align === 'R') pad = Math.max(ind, TEXT_COLS - w);
      if (pad) lineRuns = [['0', ' '.repeat(pad), null]].concat(lineRuns);
      return lineRuns;
    });
  }
  function encodeLine(runs) {
    var out = [0x01, (runs.length ? runs[0][0] : '0').charCodeAt(0)];
    var curAttr = runs.length ? runs[0][0] : '0';
    var curLink = null;
    runs.forEach(function (run) {
      var a = run[0], text = run[1], link = run[2];
      if (link !== curLink) {
        if (curLink !== null) out.push(0x04);
        curLink = link;
        if (link !== null) {
          out.push(0x02);
          var lb = link.slice(0, 200);
          for (var i = 0; i < lb.length; i++)
            out.push(lb.charCodeAt(i) < 128 ? lb.charCodeAt(i) : 0x3F);
          out.push(0x03);
        }
      }
      if (a !== curAttr && link === null) {
        out.push(0x01, a.charCodeAt(0));
        curAttr = a;
      }
      out = out.concat(encodeSjis(text));
    });
    if (curLink !== null) out.push(0x04);
    out.push(0x0A);
    return out;
  }

  // ---- image conversion (canvas instead of Pillow) ----
  /* fix11 / bridge V14: multi-palette images.  Before,
   * every image on a page shared one joint 15-colour
   * palette chosen by naive 3-bit bucket frequency, no
   * dithering: mai.co.jp's photo lost its sky/shirt
   * blues to the title/button/flower colours.  Now all
   * 4 VDP palettes are used (51 colours: pal0 idx6-15,
   * pal1 idx1-15, pal2/3 idx3-15; text/heading/link
   * entries reserved, preserved, and also usable by
   * image pixels), each 8x8 tile picks its best
   * palette, palettes are fitted by tile-cluster
   * k-means snapped to the MD DAC levels, and pixels
   * are mapped with serpentine Floyd-Steinberg at 0.5
   * strength.  Record: 0x07 w h palettes[128]
   * tilepal[w*h] tiles 0x06 (ROM stage2-fix9; old
   * 0x05 records from the Python bridge still work). */
  var MD_LEVELS = [0, 49, 87, 119, 146, 174, 206, 255];
  var PAL_FREE = [[6, 15], [1, 15], [3, 15], [3, 15]];
  var PAL_RESERVED = [
    [[1, 0, 0, 0], [2, 255, 255, 255], [3, 255, 0, 0],
     [4, 0, 255, 0], [5, 0, 0, 255]],
    [],
    [[1, 0, 0, 146], [2, 255, 255, 0]],
    [[1, 0, 0, 0], [2, 0, 255, 255]]
  ];
  function snapChannel(v) {
    var best = 0, bd = 1e9;
    for (var i = 0; i < 8; i++) {
      var d = Math.abs(v - MD_LEVELS[i]);
      if (d < bd) { bd = d; best = i; }
    }
    return best;
  }
  function snapRgb(r, g, b) {
    return [MD_LEVELS[snapChannel(r)], MD_LEVELS[snapChannel(g)],
            MD_LEVELS[snapChannel(b)]];
  }
  function mdWord(r, g, b) {
    return (snapChannel(b) << 9) | (snapChannel(g) << 5) |
           (snapChannel(r) << 1);
  }
  function colorDist2(r, g, b, c) {
    var dr = r - c[0], dg = g - c[1], db = b - c[2];
    return dr * dr * 0.30 + dg * dg * 0.59 + db * db * 0.11;
  }
  /* k-means over weighted samples [r,g,b,w]; centres are
   * snapped to MD levels each round (constrained Lloyd).
   * Deterministic farthest-point seeding when no init. */
  function kmeans(samples, k, init, rounds) {
    var centers = [], i, j;
    if (init && init.length === k) {
      centers = init.map(function (c) {
        return snapRgb(c[0], c[1], c[2]);
      });
    } else {
      var mr = 0, mg = 0, mb = 0, tw = 0;
      samples.forEach(function (sm) {
        mr += sm[0] * sm[3]; mg += sm[1] * sm[3];
        mb += sm[2] * sm[3]; tw += sm[3];
      });
      mr /= tw; mg /= tw; mb /= tw;
      var best = samples[0], bd = 1e18;
      samples.forEach(function (sm) {
        var d = colorDist2(sm[0], sm[1], sm[2], [mr, mg, mb]);
        if (d < bd) { bd = d; best = sm; }
      });
      centers.push(snapRgb(best[0], best[1], best[2]));
      while (centers.length < k) {
        best = samples[0]; bd = -1;
        for (i = 0; i < samples.length; i++) {
          var md = 1e18;
          for (j = 0; j < centers.length; j++) {
            var d2 = colorDist2(samples[i][0], samples[i][1],
                                samples[i][2], centers[j]);
            if (d2 < md) md = d2;
          }
          var score = md * Math.min(samples[i][3], 4);
          if (score > bd) { bd = score; best = samples[i]; }
        }
        centers.push(snapRgb(best[0], best[1], best[2]));
      }
    }
    for (var round = 0; round < rounds; round++) {
      var sum = centers.map(function () { return [0, 0, 0, 0]; });
      samples.forEach(function (sm) {
        var bi = 0, bdd = 1e18;
        for (var j2 = 0; j2 < centers.length; j2++) {
          var d = colorDist2(sm[0], sm[1], sm[2], centers[j2]);
          if (d < bdd) { bdd = d; bi = j2; }
        }
        sum[bi][0] += sm[0] * sm[3]; sum[bi][1] += sm[1] * sm[3];
        sum[bi][2] += sm[2] * sm[3]; sum[bi][3] += sm[3];
      });
      var moved = 0;
      centers = centers.map(function (c, idx) {
        if (!sum[idx][3]) return c;
        var nc = snapRgb(sum[idx][0] / sum[idx][3],
                         sum[idx][1] / sum[idx][3],
                         sum[idx][2] / sum[idx][3]);
        if (nc[0] !== c[0] || nc[1] !== c[1] || nc[2] !== c[2])
          moved++;
        return nc;
      });
      if (!moved) break;
    }
    return centers;
  }
  /* Weighted histogram samples: 4-bit/channel buckets,
   * weight sqrt(count) so rare saturated colours are not
   * drowned by large white/photo backgrounds. */
  function histSamples(pixels) {
    var buckets = {};
    pixels.forEach(function (px) {
      var key = ((px[0] >> 4) << 8) | ((px[1] >> 4) << 4) |
                (px[2] >> 4);
      var b = buckets[key];
      if (!b) b = buckets[key] = [0, 0, 0, 0];
      b[0] += px[0]; b[1] += px[1]; b[2] += px[2]; b[3]++;
    });
    return Object.keys(buckets).map(function (key) {
      var b = buckets[key];
      return [b[0] / b[3], b[1] / b[3], b[2] / b[3],
              Math.sqrt(b[3])];
    });
  }
  /* images: [{tw,th,rgb:Uint8Array(w*h*3)}] ->
   * {palettes: 4x16 displayed RGB, tilePal, indices} */
  function quantizeImages(images, ditherStrength) {
    var tiles = [];
    images.forEach(function (im, ii) {
      var w = im.tw * 8;
      for (var ty = 0; ty < im.th; ty++)
        for (var tx = 0; tx < im.tw; tx++) {
          var px = [];
          for (var y = 0; y < 8; y++)
            for (var x = 0; x < 8; x++) {
              var o = ((ty * 8 + y) * w + tx * 8 + x) * 3;
              px.push([im.rgb[o], im.rgb[o + 1], im.rgb[o + 2]]);
            }
          tiles.push({ im: ii, tx: tx, ty: ty, px: px, pal: 0 });
        }
    });
    var freeCounts = PAL_FREE.map(function (r) {
      return r[1] - r[0] + 1;
    });
    var tileMeans = tiles.map(function (t) {
      var r = 0, g = 0, b = 0;
      t.px.forEach(function (px) { r += px[0]; g += px[1]; b += px[2]; });
      return [r / 64, g / 64, b / 64, 1];
    });
    var means = kmeans(tileMeans, 4, null, 12);
    tiles.forEach(function (t, i) {
      var bi = 0, bd = 1e18;
      means.forEach(function (m, j) {
        var d = colorDist2(tileMeans[i][0], tileMeans[i][1],
                           tileMeans[i][2], m);
        if (d < bd) { bd = d; bi = j; }
      });
      t.pal = bi;
    });
    function paletteEntries(centers, pal) {
      var entries = PAL_RESERVED[pal].map(function (e) {
        return { idx: e[0], rgb: snapRgb(e[1], e[2], e[3]) };
      });
      centers.forEach(function (c, i) {
        entries.push({ idx: PAL_FREE[pal][0] + i, rgb: c });
      });
      return entries;
    }
    function tileError(t, entries) {
      var err = 0;
      t.px.forEach(function (px) {
        var bd = 1e18;
        entries.forEach(function (e) {
          var d = colorDist2(px[0], px[1], px[2], e.rgb);
          if (d < bd) bd = d;
        });
        err += bd;
      });
      return err;
    }
    var centers = [null, null, null, null];
    for (var round = 0; round < 5; round++) {
      for (var pal = 0; pal < 4; pal++) {
        var pxAll = [];
        tiles.forEach(function (t) {
          if (t.pal === pal) pxAll = pxAll.concat(t.px);
        });
        if (!pxAll.length) {
          if (!centers[pal])
            centers[pal] = kmeans(histSamples(tiles[0].px),
                                  freeCounts[pal], null, 4);
          continue;
        }
        centers[pal] = kmeans(histSamples(pxAll), freeCounts[pal],
                              centers[pal], round === 0 ? 14 : 8);
      }
      var entriesAll = centers.map(function (c, pp) {
        return paletteEntries(c, pp);
      });
      var changed = 0;
      tiles.forEach(function (t) {
        var bi = t.pal, bd = 1e18;
        entriesAll.forEach(function (entries, pp) {
          var e = tileError(t, entries);
          if (e < bd) { bd = e; bi = pp; }
        });
        if (bi !== t.pal) { t.pal = bi; changed++; }
      });
      if (!changed && round > 0) break;
    }
    var palettes = [];
    for (var p2 = 0; p2 < 4; p2++) {
      var palArr = [];
      for (var i2 = 0; i2 < 16; i2++) palArr.push([0, 0, 0]);
      PAL_RESERVED[p2].forEach(function (e) {
        palArr[e[0]] = snapRgb(e[1], e[2], e[3]);
      });
      centers[p2].forEach(function (c, i3) {
        palArr[PAL_FREE[p2][0] + i3] = c;
      });
      palettes.push(palArr);
    }
    var entriesFinal = centers.map(function (c, pp) {
      return paletteEntries(c, pp);
    });
    var tilePal = images.map(function (im) {
      return new Array(im.tw * im.th).fill(1);
    });
    tiles.forEach(function (t) {
      tilePal[t.im][t.ty * images[t.im].tw + t.tx] = t.pal;
    });
    var indices = images.map(function (im, ii) {
      var w = im.tw * 8, h = im.th * 8;
      var buf = new Float32Array(w * h * 3);
      for (var i = 0; i < w * h * 3; i++) buf[i] = im.rgb[i];
      var out = new Uint8Array(w * h);
      for (var y = 0; y < h; y++) {
        var dir = (y % 2 === 0) ? 1 : -1;
        for (var xi = 0; xi < w; xi++) {
          var x = dir > 0 ? xi : w - 1 - xi;
          var o = (y * w + x) * 3;
          var pal = tilePal[ii][(y >> 3) * im.tw + (x >> 3)];
          var entries = entriesFinal[pal];
          var be = entries[0], bd = 1e18;
          entries.forEach(function (e) {
            var d = colorDist2(buf[o], buf[o + 1], buf[o + 2], e.rgb);
            if (d < bd) { bd = d; be = e; }
          });
          out[y * w + x] = be.idx;
          if (ditherStrength > 0) {
            var er = (buf[o] - be.rgb[0]) * ditherStrength;
            var eg = (buf[o + 1] - be.rgb[1]) * ditherStrength;
            var eb = (buf[o + 2] - be.rgb[2]) * ditherStrength;
            var spread = [[x + dir, y, 7 / 16],
                          [x - dir, y + 1, 3 / 16],
                          [x, y + 1, 5 / 16],
                          [x + dir, y + 1, 1 / 16]];
            spread.forEach(function (sp) {
              if (sp[0] < 0 || sp[0] >= w || sp[1] >= h) return;
              var oo = (sp[1] * w + sp[0]) * 3;
              buf[oo] += er * sp[2];
              buf[oo + 1] += eg * sp[2];
              buf[oo + 2] += eb * sp[2];
            });
          }
        }
      }
      return out;
    });
    return { palettes: palettes, tilePal: tilePal, indices: indices };
  }
  async function convertImages(sources) {
    var records = {};
    var prepared = [];
    var budget = IMG_TILE_BUDGET;
    /* Fetch + decode all images in parallel (fix10):
     * sequentially this took ~8 s for mai.co.jp's five
     * images, during which no HDR could be sent and
     * the ROM's WAIT_HDR retries expired.  Tile budget
     * is still allocated in document order below. */
    var fetchedAll = await Promise.all(
      sources.slice(0, MAX_IMAGES).map(async function (src) {
        try {
          var fetched = await fetchVia(src);
          if (fetched.status >= 400) return null;
          var bmp = await createImageBitmap(
            new Blob([fetched.data]));
          if (bmp.width <= 2 || bmp.height <= 2) return null;
          var scale = Math.min(256 / bmp.width, 112 / bmp.height, 1.0);
          var w = Math.max(8, Math.floor(bmp.width * scale));
          var h = Math.max(8, Math.floor(bmp.height * scale));
          var tw = Math.min(32, Math.ceil(w / 8));
          var th = Math.min(14, Math.ceil(h / 8));
          var canvas = document.createElement('canvas');
          canvas.width = tw * 8; canvas.height = th * 8;
          var ctx = canvas.getContext('2d');
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          /* preserve aspect (was stretched to tile
           * multiples, distorting e.g. 148x112 -> 152x112) */
          ctx.drawImage(bmp, Math.floor((tw * 8 - w) / 2),
                        Math.floor((th * 8 - h) / 2), w, h);
          var px = ctx.getImageData(0, 0, canvas.width,
                                    canvas.height).data;
          var rgb = new Uint8Array(tw * 8 * th * 8 * 3);
          for (var i = 0, n = tw * 8 * th * 8; i < n; i++) {
            rgb[i * 3] = px[i * 4];
            rgb[i * 3 + 1] = px[i * 4 + 1];
            rgb[i * 3 + 2] = px[i * 4 + 2];
          }
          return { src: src, tw: tw, th: th, rgb: rgb };
        } catch (e) {
          log('image failed ' + src + ': ' + e.message);
          return null;
        }
      }));
    fetchedAll.forEach(function (im) {
      if (!im) return;
      if (im.tw * im.th * 32 > budget) return;
      budget -= im.tw * im.th * 32;
      prepared.push(im);
      log('image ' + im.src + ' -> ' + im.tw + 'x' + im.th + ' tiles');
    });
    if (!prepared.length) return records;
    var q = quantizeImages(prepared, 0.5);
    var paletteBytes = [];
    var uniq = {};
    q.palettes.forEach(function (pal) {
      pal.forEach(function (c) {
        var word = mdWord(c[0], c[1], c[2]);
        paletteBytes.push(word >> 8, word & 0xFF);
        uniq[word] = 1;
      });
    });
    log('image palette: ' + Object.keys(uniq).length +
        ' colours in 4 palettes (was 15 in 1)');
    prepared.forEach(function (im, ii) {
      var tiles = [];
      var w = im.tw * 8;
      for (var ty = 0; ty < im.th; ty++)
        for (var tx = 0; tx < im.tw; tx++)
          for (var row = 0; row < 8; row++)
            for (var half = 0; half < 8; half += 4)
              for (var k = 0; k < 2; k++) {
                var x = tx * 8 + half + k * 2;
                var y = ty * 8 + row;
                var hi = q.indices[ii][y * w + x] & 15;
                var lo = q.indices[ii][y * w + x + 1] & 15;
                tiles.push((hi << 4) | lo);
              }
      records[im.src] = [0x07, im.tw, im.th].concat(
        paletteBytes, q.tilePal[ii], tiles, [0x06]);
    });
    return records;
  }

  function encodeItems(items, imageRecords) {
    var out = [];
    for (var n = 0; n < items.length; n++) {
      var item = items[n];
      if (out.length > BODY_MAX - 512) {
        out = out.concat(encodeLine([['B', '（以下省略）', null]]));
        break;
      }
      if (item[0] === 'blank') {
        if (out.length && !(out[out.length - 1] === 0x0A &&
                            out[out.length - 2] === 0x0A)) out.push(0x0A);
      } else if (item[0] === 'block') {
        wrapBlock(item[1], item[2], item[3], item[4]).forEach(function (line) {
          out = out.concat(encodeLine(line));
        });
      } else if (item[0] === 'image') {
        var rec = imageRecords[item[1]];
        if (!rec || out.length + rec.length > BODY_MAX - 256) {
          var label = item[2] || item[1].split('/').pop();
          out = out.concat(encodeLine([['0', '[画像: ' + label + ']', item[3]]]));
          continue;
        }
        if (item[3]) {
          out.push(0x02);
          var lb = item[3].slice(0, 200);
          for (var i = 0; i < lb.length; i++)
            out.push(lb.charCodeAt(i) < 128 ? lb.charCodeAt(i) : 0x3F);
          out.push(0x03);
        }
        out = out.concat(rec, encodeSjis(item[2].slice(0, 60)), [0x0A]);
        if (item[3]) out.push(0x04);
      }
    }
    return new Uint8Array(out);
  }

  /* Frameset expansion (fix15 / bridge V16).
   * abehiroshi.la.coocan.jp is a frameset (menu.htm +
   * top.htm) whose <noframes> body is literally
   * "<body></body>", so the old converter showed the
   * title and that text (DONE 40B).  A 38-column text
   * display cannot do side-by-side frames, so fetch
   * each frame document and concatenate them in
   * document order under a heading naming the frame,
   * preserving links/images inside each.  Nested
   * framesets recurse (depth <= 3, <= 8 frames total,
   * visited URLs skipped to stop self-reference).
   * A frame that fails to fetch becomes a clickable
   * link instead of vanishing. */
  async function expandFrames(html, baseUrl, depth, state) {
    var doc = new DOMParser().parseFromString(html, 'text/html');
    var frameEls = doc.querySelectorAll('frameset frame[src]');
    if (!frameEls.length || depth > 3) return null;
    var items = [];
    if (doc.title && doc.title.trim()) {
      items.push(['block', [['H', doc.title.trim(), null]], 'L', 0, 0]);
      items.push(['blank']);
    }
    for (var i = 0; i < frameEls.length; i++) {
      if (state.count >= 8) break;
      var src = frameEls[i].getAttribute('src') || '';
      var name = (frameEls[i].getAttribute('name') || '').trim();
      var url;
      try { url = new URL(src, baseUrl).href; } catch (e) { continue; }
      if (state.visited[url]) continue;
      state.visited[url] = 1;
      state.count++;
      var label = 'Frame' + (name ? ' [' + name + ']' : '') +
                  ': ' + src;
      items.push(['block', [['H', label, null]], 'L', 0, 0]);
      items.push(['blank']);
      try {
        var fetched = await fetchVia(url);
        if (fetched.status >= 400)
          throw new Error('HTTP ' + fetched.status);
        var subHtml = decodePage(fetched.data, fetched.contentType);
        var sub = await expandFrames(subHtml, fetched.finalUrl,
                                     depth + 1, state);
        if (sub) items = items.concat(sub);
        else items = items.concat(
          htmlToItems(subHtml, fetched.finalUrl, true));
      } catch (e) {
        log('frame failed ' + url + ': ' + e.message);
        items.push(['block',
          [['0', '[フレーム取得失敗: ' + src + ']', url]], 'L', 0, 0]);
      }
      items.push(['blank']);
    }
    return items;
  }
  async function htmlToLayout(raw, contentType, baseUrl) {
    var html = decodePage(raw, contentType);
    var items = await expandFrames(html, baseUrl, 0,
      { count: 0, visited: {} });
    if (!items) items = htmlToItems(html, baseUrl);
    var sources = [];
    items.forEach(function (item) {
      if (item[0] === 'image' && sources.indexOf(item[1]) < 0)
        sources.push(item[1]);
    });
    var records = imagesEnabled() ? await convertImages(sources) : {};
    return encodeItems(items, records);
  }
  function textToLayout(raw, contentType) {
    var items = [];
    decodePage(raw, contentType).split('\n').forEach(function (ln) {
      if (ln.trim()) items.push(['block', [['0', ln.replace(/\s+$/, ''), null]], 'L', 0, 0]);
      else items.push(['blank']);
    });
    if (!items.length) items.push(['block', [['0', '(empty)', null]], 'L', 0, 0]);
    return encodeItems(items, {});
  }

  // ---- transport to/from the emulator ----
  function rxPush(bytes) {
    if (typeof Module === 'undefined' || !Module._web_bridge_rx_push) return;
    for (var i = 0; i < bytes.length; i++)
      if (!Module._web_bridge_rx_push(bytes[i]))
        log('RX ring full, byte dropped');
  }
  function sendLine(line) {
    var bytes = [];
    for (var i = 0; i < line.length; i++) bytes.push(line.charCodeAt(i) & 0xFF);
    bytes.push(0x0A);
    rxPush(bytes);
  }

  var ackWaiter = null;   // {resolve, timer}
  function waitAck(timeoutMs) {
    return new Promise(function (resolve) {
      var timer = setTimeout(function () {
        ackWaiter = null;
        resolve(null);
      }, timeoutMs);
      ackWaiter = { resolve: function (v) {
        clearTimeout(timer);
        ackWaiter = null;
        resolve(v);
      } };
    });
  }

  async function sendBody(body, status, ctype, charset) {
    var hdr = crcLine('HDR ' + status + ' ' + body.length + ' ' +
                      ctype + ' ' + charset);
    /* Resend HDR until the ROM ACKs it (fix10).  The
     * old code proceeded to chunks on ACK timeout; if
     * the ROM had already given up waiting for HDR
     * (FS_IDLE) every chunk then timed out for 90 s
     * and the new page never displayed.  ROM fix8
     * also revives on a late HDR and re-ACKs a
     * duplicate HDR, so resending always converges. */
    for (var attempt = 0; attempt < 4; attempt++) {
      var wait = waitAck(2000);
      sendLine(hdr);
      var res = await wait;
      if (res && res[0] === 'ACK') break;
      log('HDR not ACKed (attempt ' + (attempt + 1) + '), resend');
    }
    var seq = 0;
    for (var pos = 0; pos < body.length; pos += CHUNK, seq++) {
      var part = escapeBody(body.slice(pos, pos + CHUNK));
      var head = crcLine('CHUNK ' + seq + ' ' + part.length + ' ' +
        ('0000' + crc16(part).toString(16).toUpperCase()).slice(-4));
      for (var tries = 0; tries < 9; tries++) {
        var w = waitAck(10000);
        sendLine(head);
        rxPush(part);
        var r = await w;
        if (r === null) { log('ACK timeout seq ' + seq + ', resend'); continue; }
        if (r[0] === 'ACK' && r[1] === seq) {
          if (seq % 32 === 31) log('sent ' + (seq + 1) + ' chunks...');
          break;
        }
        log(r[0] + ' ' + r[1] + ', resend seq ' + seq);
        if (tries === 8) { log('giving up at seq ' + seq); return; }
      }
    }
    sendLine(crcLine('END ' + body.length));
    log('GET done, ' + seq + ' chunks');
  }

  var getInFlight = null;
  var getQueued = null;
  async function handleGet(url) {
    if (getInFlight) {
      if (getInFlight === url) { log('duplicate GET ignored: ' + url); return; }
      getQueued = url;
      log('GET queued: ' + url);
      return;
    }
    getInFlight = url;
    try {
      await handleGetOnce(url);
    } catch (e) {
      log('GET send failed: ' + e.message);
    }
    getInFlight = null;
    if (getQueued) {
      var next = getQueued;
      getQueued = null;
      handleGet(next);
    }
  }
  async function handleGetOnce(url) {
    log('GET ' + url);
    /* WAIT keepalive (fix10): HDR can only be sent
     * after the page AND its images are fetched and
     * converted, which took ~9 s for mai.co.jp via
     * serve.py.  Without traffic the ROM retries GET
     * (duplicate, ignored here) and then gives up,
     * ignoring the late HDR/chunks.  A WAIT line
     * every 2 s resets the ROM's WAIT_HDR timer and
     * shows FETCHING... BRIDGE WORKING.  It keeps
     * running during sendBody too: ring order means
     * a WAIT can only land between chunk frames,
     * never inside one, and the ROM ignores it
     * outside WAIT_HDR. */
    var waitTimer = setInterval(function () {
      sendLine('WAIT');
    }, 2000);
    try {
      await handleGetBody(url);
    } finally {
      clearInterval(waitTimer);
    }
  }
  async function handleGetBody(url) {
    if (url.indexOf('about:') === 0) {
      var body = new Uint8Array([].concat(
        encodeLine([['H', 'MD BROWSER about:home', null]]),
        encodeLine([['0', 'Bridge V' + BRIDGE_VERSION + ' (in-page) is answering.', null]]),
        encodeLine([['0', '日本語表示テスト：あいうえお漢字', null]]),
        encodeLine([['0', 'Type a URL and press Enter.', null]])));
      await sendBody(body, 200, 'text/plain', 'shift_jis');
      return;
    }
    var status = 200, ctype = 'text/plain', charset = 'shift_jis', body;
    try {
      var fetched = await fetchVia(url);
      status = fetched.status;
      var ct = fetched.contentType.toLowerCase();
      if (ct.indexOf('html') < 0 && ct.indexOf('image/') !== 0) {
        var head = '';
        for (var hi = 0; hi < Math.min(fetched.data.length, 512); hi++)
          head += String.fromCharCode(fetched.data[hi]);
        if (/^\s*(<!doctype\s+html|<html[\s>])/i.test(head))
          ct = 'text/html';
      }
      if (ct.indexOf('html') >= 0) {
        body = await htmlToLayout(fetched.data, fetched.contentType,
                                  fetched.finalUrl);
      } else if (ct.indexOf('image/') === 0) {
        var items = [['block', [['H', url, null]], 'L', 0, 0], ['blank'],
                     ['image', fetched.finalUrl, '', null]];
        var records = imagesEnabled()
          ? await convertImages([fetched.finalUrl]) : {};
        body = encodeItems(items, records);
      } else if (ct.indexOf('text/') === 0 || ct === '') {
        body = textToLayout(fetched.data, fetched.contentType);
      } else {
        body = new Uint8Array(encodeLine(
          [['H', 'UNSUPPORTED: ' + fetched.contentType, null]]));
      }
    } catch (e) {
      log('fetch failed: ' + e.message);
      status = 0;
      var lines = [encodeLine([['H', 'FETCH FAILED', null]])];
      (e.attempts || [String(e.message || e)]).forEach(function (a) {
        lines.push(encodeLine([['0', a.slice(0, 38), null]]));
      });
      lines.push(encodeLine([['0', '公開プロキシが不調の可能性。時間をおいて再試行', null]]));
      lines.push(encodeLine([['0', 'で起動し直してください。', null]]));
      body = new Uint8Array([].concat.apply([], lines));
    }
    log('-> ' + status + ' ' + body.length + ' bytes');
    await sendBody(body, status, ctype, charset);
  }

  function handleLine(line) {
    var text = line.trim();
    if (!text) return;
    var upper = text.toUpperCase();
    if (upper.indexOf('HELLO') === 0) {
      log('[md] ' + text);
      var token = / EXT$/.test(upper) ? ' EXT' : / ED$/.test(upper) ? ' ED' : '';
      sendLine('HELLO BRIDGE V' + BRIDGE_VERSION + token);
    } else if (upper === 'RETRY') {
      if (ackWaiter) ackWaiter.resolve('RETRY');
    } else if (upper.indexOf('ACK') === 0 || upper.indexOf('NAK') === 0) {
      var parts = upper.split(/\s+/);
      if (ackWaiter)
        ackWaiter.resolve([parts[0], parseInt(parts[1], 10)]);
    } else if (upper === 'PING') sendLine('PONG');
    else if (upper === 'STATUS') sendLine('STATUS ONLINE WEB');
    else if (upper === 'SCAN') sendLine('SCAN WEB');
    else if (upper.indexOf('JOIN') === 0) sendLine('OK JOIN WEB');
    else if (upper.indexOf('PASS') === 0) sendLine('OK PASS WEB');
    else if (upper.indexOf('GET ') === 0)
      handleGet(normalizeUrl(text.slice(4).trim()));
    else log('[md] ' + text);
  }

  // Poll the emulator TX ring and assemble command lines.
  var lineBuf = '';
  function pollTx() {
    if (typeof Module === 'undefined' || !Module._web_bridge_tx_pop) return;
    var guard = 0;
    var b;
    while ((b = Module._web_bridge_tx_pop()) >= 0 && guard++ < 4096) {
      if (b === 0x0A) {
        var line = lineBuf;
        lineBuf = '';
        handleLine(line);
      } else if (b !== 0x0D) {
        lineBuf += String.fromCharCode(b);
      }
    }
  }
  setInterval(pollTx, 4); /* ACK latency: stop-and-wait chunks */
  window.MDBridge = { version: BRIDGE_VERSION, log: log,
    _quantizeImages: quantizeImages,
                      fetchVia: fetchVia };
  log('in-page bridge V' + BRIDGE_VERSION + ' ready (IO Port EXT)');
})();
