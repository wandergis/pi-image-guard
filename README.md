# pi-image-guard

A [Pi](https://pi.dev) extension that keeps images from eating the context window.

Images break a long session in four separate ways, and each one needs a different
repair:

| Failure | What happens | What this does |
|---|---|---|
| **One file is huge** | A tool returns a 2000×1229 PNG at 3.2 MB; twenty-seven of them is 57 MB | Re-encodes anything over the cap to WebP |
| **They pile up** | Every image is small, but after a few hundred turns the request body is over the provider's limit | Trims history against a byte budget |
| **One file is corrupt** | The header is valid, the scan data is not — the provider answers 502, and the image is in history, so **every later turn fails** | Full decode, not a header read; replaces what cannot be decoded |
| **The model retypes it** | A tool result contains a giant `data:` URL as text; the model copies it into the next call and drops a few characters | Extracts it into a real image block the model cannot retype |

## Install

```bash
pi install git:github.com/wandergis/pi-image-guard
```

Or from npm:

```bash
pi install npm:pi-image-guard
```

Or point Pi at this directory while developing:

```bash
pi install /absolute/path/to/pi-image-guard
```

## Dependencies

`sharp` is optional. With it you get validation **and** compression. Without it,
`pi-image-guard` still trims history — the budget half does not touch pixels — but
oversized images stay oversized. If `sharp` is missing, `/imageguard status` says
so on the first line.

## Commands

```
/imageguard status              settings, image library, this run's counters
/imageguard on | off            master switch
/imageguard compress on | off   re-encode images over the size cap
/imageguard width <px>          longest edge after re-encoding (default 2000)
/imageguard quality <1-100>     re-encode quality (default 90)
/imageguard format <fmt>        webp | jpeg | png (default webp)
/imageguard bytes <size>        size cap per image, e.g. 300kb or 1mb
/imageguard count <n>           image count that triggers a trim (default 24)
/imageguard repair              re-check every image in the transcript on the next request
/imageguard reset               restore every default
```

`repair` exists for a session that was already carrying a corrupt image before you
installed this. The guard watches new tool results; it cannot fix damage that
predates it without being asked.

## Configuration

Settings live in `~/.pi/agent/image-guard.json` (`$PI_AGENT_DIR` overrides the
directory). Everything is optional — a missing or corrupt file falls back to the
defaults rather than breaking the session.

```json
{
  "enabled": true,
  "compress": {
    "enabled": true,
    "maxBytes": 307200,
    "maxEdge": 2000,
    "quality": 90,
    "format": "webp"
  },
  "budget": {
    "enabled": true,
    "highBytes": 12582912,
    "highCount": 24,
    "lowRatio": 0.5
  },
  "dataUrl": {
    "enabled": true,
    "minChars": 1024,
    "maxPerTurn": 2
  }
}
```

## Why the budget trims a suffix, not a window

Prompt caching keys on a prefix. A sliding window — "keep the newest N images" —
moves the change point every single turn: one image in, one image out, and the
cached prefix shrinks to nothing.

So the rule is positional. Walk from the newest message backwards, keep images
while the running totals fit, and drop **every** image older than that boundary.
Land under the low-water mark in one pass, not exactly on the high one — the
headroom is what buys the next several turns without another trim.

The same input always produces the same output, so trimming an already-trimmed
transcript changes nothing.

## Why it decodes every image

Size is not a proxy for validity. A 4 KB truncated JPEG has nothing wrong with its
header and everything wrong with its pixels. `sharp(...).metadata()` reports
dimensions for it happily; the provider then rejects the request. Decoding every
pixel is the only check that agrees with what the provider will do.

Images that fail are replaced with a line of text saying what was there and why it
is gone, so the model can decide whether to ask for it again.

## What it deliberately does not do

- **Touch `read` results.** Pi's own `images.autoResize` already owns those; a
  second pass would re-encode the same pixels twice.
- **Compress what the user pasted.** `autoResize` caps those already. Corrupt
  pastes are still removed — they poison every later request.
- **Edit images.** No cropping, no annotation, no format conversion for its own
  sake. It resizes, it re-encodes, it drops.

## License

MIT
