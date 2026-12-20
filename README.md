# Model Pins

A SillyTavern extension for switching between a few favourite models in one click, mid-conversation, without opening the API Connections panel and searching the provider's model list.

<img src="screenshot.png" width="480" alt="The pin button next to the wand in the chat bar, with the pin menu open">

Each pin remembers the model **and** the connection profile it was pinned on, so the list can span providers.

## Using it

**Switching.** Click the thumbtack next to the wand in the chat bar. A small menu opens with your pins: model name on the left, connection profile on the right, a check mark on the one in use. Click a row to switch. The next message or swipe uses that model.

**Pinning.** Select the model as usual, then either:

- click the thumbtack in the heading above the model field in API Connections, or
- open the pin menu and click "Pin current model".

Both do the same thing, and both unpin when the current model is already pinned.

**Removing.** Click the × on a row.

**No limit.** Pin as many as you like; a long list scrolls inside the menu. There are no settings.

## What a switch does

| The pin lives on | What happens |
|---|---|
| the profile already in use | Only the model changes. Instant; preset and everything else stay as they are. |
| another profile | That profile is loaded first, exactly as if picked in the Connection Profile dropdown (so its preset, post-processing and so on come with it), then the extension makes sure the connection is up (pressing Connect itself when SillyTavern's "Auto-connect" is off), then the model is set. Usually about a second. If the connection cannot be established within 10 seconds you get an error instead of "Switched", with the profile loaded. On a Custom (OpenAI-compatible) endpoint SillyTavern cannot tell a dead endpoint from one that works but offers no model list, so there a failed check gives "Switched ..., but the connection could not be verified" instead. |
| no profile (pinned while none was selected, or after the connection was changed by hand) | Only the model changes, and only while the same API is in use. On another API the pin tells you so and does nothing. |

If nothing is connected when you click a pin (typically right after opening SillyTavern with "Auto-connect" off), the extension connects first in every case above, then sets the model, with the same error or warning if the provider does not answer. When a connection is already up, it is left alone. While not connected on a source whose model list comes from the provider, the menu's last entry is greyed out ("not connected"): there is no model in use to pin yet.

Things worth knowing:

- "The profile already in use" means the profile is selected *and* the API and endpoint URL still match it. If you changed either by hand, the profile is reloaded before the model is set, and a model pinned in that state is saved without a profile.
- If the pinned model is no longer offered by the provider, nothing similar is picked in its place: you get an error, and you stay on your current model (same profile) or on the loaded profile's own model (other profile).
- If the pin's profile was deleted, the pin shows "missing profile", gives an error when clicked, and can be removed with its ×. Renaming a profile is followed automatically.
- While a switch is in progress, the pin controls and the send, continue and swipe buttons cannot be clicked (keyboard shortcuts are not blocked). While a reply is generating, the pin button is disabled.
- Two pins that would look identical (same short name, same profile) show their full model ids instead. The full id is always in the row's tooltip.

## Scope

- Works with any API that the `/model` command supports. The pin toggle in API Connections is added for Chat Completion sources; for anything else use "Pin current model" in the menu.
- Not included: per-chat or per-character pin lists, renaming pins, reordering (pins stay in the order they were added), keyboard shortcuts.

## How it works

No SillyTavern core file is touched and no core module is imported. The extension reads and changes the connection only through SillyTavern's own slash commands (`/model`, `/profile`, `/api`, `/api-url`) via `SillyTavern.getContext()`, plus, after loading a profile, the current API's own Connect button when nothing else reconnects. (Loading a profile that carries a saved API key rotates that key, and SillyTavern drops the connection when a key rotates; only its "Auto-connect" option reconnects by itself.) So it should keep working across updates.

Pins are stored with the other extension settings, under `extension_settings.modelPins`:

```json
{
  "pins": [
    { "model": "moonshotai/Kimi-K3-TEE", "profileId": "<connection profile id>", "api": "custom" }
  ]
}
```

Files:

- `manifest.json`: extension manifest
- `index.js`: all behaviour
- `style.css`: button, menu and toggle styling (uses the theme's colours)
- `screenshot.png`: the picture at the top of this file

## Install

The folder lives at `public/scripts/extensions/third-party/model-pins/` inside the SillyTavern checkout, which SillyTavern's own `.gitignore` excludes, so `git pull` on SillyTavern leaves it alone. Reload the page after changing any file.

This folder is its own git repository with no remote. SillyTavern's extension update check expects an `origin` remote, so until one is added it logs "Getting extension version failed" in the server console for this extension. That is harmless; the extension loads normally.
