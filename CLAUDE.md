# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A static, front-end-only web app to control a Nobis pellet stove. It replaces the Nobis-fi mobile app. There is **no backend, no build step, and no dependencies**: plain ES modules served as static files. The browser calls the Micronova "Agua IOT" cloud (`https://nobis.agua-iot.com`, customer code `700700`) directly. That host sends `Access-Control-Allow-Origin: *`, which is the whole reason no server is needed. Don't add a backend or a bundler unless the user asks. The user wanted it front-end only.

UI text, error messages, comments and the README are in **French**. Keep it that way.

## Commands

```bash
npm start                                   # static server on http://localhost:8080 (npx http-server)
python3 -m http.server 8080                 # alternative; opening index.html via file:// breaks ES modules
npm test                                    # node --test test/*.test.js
node --test --test-name-pattern="mode démo" test/agua.test.js   # single test
```

No linter or formatter is configured. Deployment target is GitHub Pages from the repo root (`.nojekyll` is present).

## Architecture

Data flows in layers. Each one only talks to the next:

- **`js/agua.js` (`AguaClient`)**: the Agua IOT protocol, ported from the Python library `py-agua-iot`.
  - **Login**: `/appSignup` (expects 201), then `/userLogin` (`local: true`, `Authorization: <appId>`). Every request carries the `customer_code` and `id_brand` headers.
  - **Later calls**: they send the JWT in `Authorization`. On 401 the client calls `/refreshToken` (expects 201). If the refresh fails, it throws `AguaError` with `auth: true`, and the UI goes back to the login screen.
  - **Asynchronous reads and writes**: `/deviceGetBufferReading` and `/deviceRequestWriting` return an `idRequest`. The client then polls `/deviceJobStatus/<id>` until `jobAnswerStatus === 'completed'`. Each operation takes several seconds.
  - **Register map**: the stove is described by a register map (`reg_key` → offset, mask, formula, formula_inverse, set_min, set_max, plus on/off values taken from `enc_val`).
    - Read: `value = evaluate(formula, raw[offset] & mask)`.
    - Write: `evaluate(formula_inverse, v)`.
    - Power on/off writes `value_on` / `value_off` of `status_managed_get`.
    - All ENG `enc_val` descriptions are also kept as `labels` (value → text) and returned by `limits()`; the fan UI uses them (e.g. 0 = `AUTO`).
  - **Session object**: tokens, `appId`, the device and the register map live in one serializable `session` object. The client hands it back through the `onSession` callback. `app.js` saves it to `localStorage` or `sessionStorage`. **The password is never stored**, and a test asserts it.
- **`js/formula.js`**: a safe arithmetic evaluator for the register formulas (`#` = raw value; the operators are `+ - * x /`, and the result is truncated to an integer). Never use `eval`.
- **`js/stove.js` (`toState`)**: maps raw `reg_key` values to a UI state object. It also holds the French labels for status codes and alarms. Register keys differ between models, so it falls back across alternatives (e.g. `temp_air_get` → `temp_air2_get`, `temp_gas_flue_get` → `temp_probe_k_get`). `fans()` lists adjustable fans: known keys (`vent_front_set`/`vent_front2_set`, `vent_rear_set`/`vent_rear2_set`) then any other `*_set` key matching fan/vent, excluding flue/exhaust fans. A fan is shown only if it was read and has sane limits.
- **`js/demo.js` (`DemoBackend`)**: a simulated stove with the same duck-typed interface as `AguaClient` (`readAll`, `write`, `setOn`, `limits`, `device`). Any new backend capability must be added to both.
- **`js/app.js`**: all DOM logic.
  - **Polling**: 30 s in real mode, 4 s in demo mode. It pauses when the tab is hidden.
  - **Commands are serialized** through a promise queue, because the stove handles one write at a time. A refresh follows each command, and polling skips while a command is running.
  - **Updates are optimistic.**
  - **Setpoint debounce**: setpoint changes, from buttons or from dragging the SVG dial, are debounced by 1.2 s before being sent.
- **`sw.js`**: network-first service worker for the app shell, with a 3 s timeout before falling back to the cache; navigations always fall back to the cached `index.html`. It only handles same-origin GET requests and never caches cloud calls. When you add or rename a shell file, update `SHELL` there and bump `CACHE`.
- **PWA**: `manifest.webmanifest` lists separate `any` and `maskable` icons (`icons/icon-maskable-*.png` is full-bleed with the flame inside the safe zone; source in `icons/icon-maskable.svg`), a `#programmation` shortcut and the install screenshots in `screenshots/`. `app.js` shows an install button on `beforeinstallprompt` and registers the service worker in any secure context (HTTPS or localhost).

## Tests

`test/agua.test.js` stubs `globalThis.fetch` with a fake Agua IOT cloud that mimics the real response shapes and status codes. Protocol changes in `agua.js` should be reflected there. Nothing can be tested against the real cloud without the user's Nobis-fi credentials.
