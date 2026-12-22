# Moonsurf browser: every action

All tools except `sleep` and `browser_instance` also take `instanceId` (default: the first connected browser) and `tabId`
(default: the tab in front). Pass both.

## browser_instance

| Action | Options | Notes |
|---|---|---|
| `list` | | `id`, `profileName`, `userAgent`, `downloadDirectory`, … of each connected browser |
| `new` | `mode` (`chrome`, `testing`, `chromium`), `url`, `profile`, `headless`, `extensions`, `closeOtherTabs` | Not with Moonsurf Desktop, which uses the user's own browser |
| `close` | `instanceId` (required) | Not with Moonsurf Desktop |
| `profiles` | | Managed and Chrome profiles |
| `profile_create` | `profile`, `autostart` | A new managed profile is empty: signed in to nothing |
| `profile_delete` | `profile` | |

## browser_tab

| Action | Options | Notes |
|---|---|---|
| `list` | | ID, URL and title of every tab |
| `new` | `url` | Opens in front. Returns `tabId` |
| `activate`, `close` | `tabId` (required) | |
| `close_others` | `keepTabId` | Closes the user's tabs too |

## browser_navigate

| Action | Options | Notes |
|---|---|---|
| `goto` | `url`, `waitUntil` (`load`, `domcontentloaded`) | |
| `reload` | `ignoreCache` | |
| `back`, `forward` | | An error when there is no page to go to |
| `wait` | `selector` or `expression`, `timeout` (ms, default 30000) | Waits until it is on the page or true. It may still be off screen |

## browser_interact

| Action | Options |
|---|---|
| `click`, `move` | `selector`, or `x` and `y` in viewport pixels |
| `hover` | `selector` |
| `type` | `text`, `selector` (clicked first; without it, types where the focus is), `delay` (ms per key, 0 for instant) |
| `press` | `key` (`Enter`, `Tab`, `Escape`, `Backspace`, `Delete`, `ArrowUp`, `ArrowDown`, `ArrowLeft`, `ArrowRight`, `Home`, `End`, `PageUp`, `PageDown`, or a character), `ctrl`, `alt`, `shift`, `meta` |
| `scroll` | `deltaX`, `deltaY`, and where: `selector`, or `x` and `y` |
| `select` | `selector`, and one of `value`, `label`, `index` |
| `upload` | `selector` (the file input), `files` (full paths on the computer the browser runs on) |

## browser_content

| Action | Options | Notes |
|---|---|---|
| `screenshot` | `format` (`png`, `jpeg`, `webp`), `quality` (0 to 100, not for png), `fullPage` | |
| `get` | `selector`, `format` (`html`, `text`) | `text` is the HTML without its tags, so scripts and styles stay in. `innerText` through `browser_execute` is cleaner |
| `query` | `selector` | The first match and its box |
| `attribute` | `selector`, `attribute` | |
| `get_viewport_dom` | `selector`, `maxElements` (500), `domDepth` (2), `minSize`, `includeHidden` | Elements on screen: `layout` has each one's selector and position, `dom` its HTML |
| `pdf` | `landscape`, `printBackground`, `scale` (0.1 to 2), `paperWidth`, `paperHeight` (inches) | Returned as base64 |

## browser_execute

`expression` (required), `awaitPromise` (default true). Returns the value, which must be plain data:
return strings, numbers, arrays or objects, not elements.

## browser_network

| Action | Options |
|---|---|
| `get_cookies` | `urls` (default: this page) |
| `set_cookie` | `name`, `value`, `url`, `domain`, `path`, `secure`, `httpOnly`, `sameSite`, `expires` (Unix time in seconds) |
| `clear_cookies` | `name`, `domain`, `url`, `path`. Without a name it clears **all** cookies |
| `set_headers` | `headers` |
| `intercept` | `enabled`, `patterns` (each `urlPattern`, `resourceType`) |
| `get_storage` | `key` (default: everything in localStorage) |
| `set_storage` | `key`, `value` (localStorage) |
| `clear_storage` | `storageType` (`localStorage`, `sessionStorage`, `all`), `key` |

## browser_emulate

| Action | Options |
|---|---|
| `viewport` | `width`, `height`, `deviceScaleFactor`, `mobile` |
| `device` | `device` (`iPhone 14`, `iPhone 14 Pro Max`, `Pixel 7`, `iPad Pro`) |
| `user_agent` | `userAgent`, `platform` |
| `geolocation` | `latitude`, `longitude`, `accuracy` |
| `timezone` | `timezoneId` (`Asia/Jakarta`) |
| `offline` | `offline` |
| `throttle` | `preset` (`slow-3g`, `fast-3g`, `4g`, `wifi`, `offline`, `none`), or `downloadThroughput`, `uploadThroughput` (bytes per second) and `latency` (ms) |

Emulation stays on the tab. Use it in a tab you opened, and close that tab afterwards.

## browser_debug

| Action | Options |
|---|---|
| `dialog` | `dialogAction` (`accept`, `dismiss`), `promptText`. Set it up before the dialog opens |
| `console` | `level` (`log`, `info`, `warning`, `error`, `all`), `clear`. Starts recording at the first call |
| `performance` | |
| `trace_start`, `trace_stop` | `categories` |
| `downloads` | `state` (`in_progress`, `complete`, `error`, `all`) |
| `download_wait` | `downloadId` (from `downloads`), `timeout` (ms) |

## sleep

`duration` in milliseconds. Waiting for an element or an expression is better when there is one.
