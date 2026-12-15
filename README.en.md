[🇪🇸 Español](README.md) | [🇬🇧 English](README.en.md)

<p align="center">
  <img src="extension/icons/icon128.png" alt="volumeBooster" width="128">
</p>

<h1 align="center">volumeBooster</h1>

<p align="center">
  <a href="https://github.com/FranciscoFdez05/volumeBooster/releases/latest"><img src="https://img.shields.io/github/v/release/FranciscoFdez05/volumeBooster?label=version" alt="Version"></a>
  <img src="https://img.shields.io/badge/JavaScript-no%20dependencies-F7DF1E" alt="JavaScript, no dependencies">
  <img src="https://img.shields.io/badge/Manifest-V3-0F766E" alt="Manifest V3">
  <img src="https://img.shields.io/badge/Chromium-116%2B-4285F4" alt="Chromium 116 or later">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue" alt="MIT License"></a>
</p>

---

An extension for Vivaldi and other Chromium browsers that raises a tab's volume up to 500% and lets you choose which videos or audio elements on the page are boosted.

<p align="center">
  <img src="docs/images/popup.png" alt="volumeBooster popup with two tracks, one of them turned off" width="340">
</p>

## ✨ Features ✨

- **Per-tab volume**: from 0% to 500%, with quick buttons and a reset.
- **Per-track control**: every `<audio>` and `<video>` has its own volume and a switch to leave it untouched.
- **Two boost modes**: per track or full tab. In Auto, the extension switches to full tab when a track cannot be boosted on its own.
- **Per-site memory**: settings are stored in the browser and reapplied when you return. You can turn this off, and nothing is stored in incognito.
- **Vivaldi web panels**: the popup lets you choose between the current tab and each open panel, with independent volumes.
- **Limiter**: reduces distortion when boosting. On by default.
- **Badge and keyboard shortcuts**: the icon shows the percentage when it is not 100%, and shortcuts can be changed.
- **Light when idle**: on pages without settings it does not watch the content or create audio nodes.

## 🖥 Requirements

| To | You need |
|---|---|
| **Use it** | A browser based on Chromium 116 or later (Vivaldi, Chrome, Edge, Brave...) |
| **Run the tests** | Python 3.10 or later, with `requirements-dev.txt` |

## 📦 Installation guide ⚙

1. Download [**volumeBooster.zip**](https://github.com/FranciscoFdez05/volumeBooster/releases/latest/download/volumeBooster.zip) and unzip it into a folder you will not delete: the browser loads the extension from there.
2. Open `vivaldi://extensions` (`chrome://extensions` in other browsers) and turn on **Developer mode**.
3. Click **Load unpacked** and select the `volumeBooster` folder, the one that contains `manifest.json`.
4. Reload any tabs you already had open.

### Updating

Download the new ZIP, replace the contents of the same folder and click the extension's reload button at `vivaldi://extensions`. If you keep the folder in the same place, your saved settings are kept. Changes in each version are listed in the [CHANGELOG](CHANGELOG.md) (in Spanish).

### From source

```bash
git clone https://github.com/FranciscoFdez05/volumeBooster.git
```

Follow the same steps, but select the repository's `extension` folder.

## 📋 Usage guide 🕹

The popup is in Spanish only. The names below are the ones it shows.

1. Open a page with audio or video and click the volumeBooster icon.
2. Move the slider or use the quick buttons. Above 300% a warning appears: that volume can distort and damage speakers or hearing.
3. Under **Pistas** (tracks), adjust each element or turn its switch off to leave its sound unchanged. The track volume is multiplied by the tab volume (200% and 50% give 100%), up to 500%.
4. **Reset** returns the tab and its tracks to 100%.

### Modes

| Mode | What it does | When to use it |
|---|---|---|
| **Auto** | Uses per-track mode and switches to full tab if needed | Default |
| **Por pista** (per track) | Boosts each element separately | To boost some tracks and not others |
| **Pestaña completa** (full tab) | Captures and boosts all the tab's audio | When no tracks are detected or the audio comes from another domain |

If the badge is gray, tab capture is not active yet: open the popup to start it. The browser only allows capture after you use the extension on that page.

### Shortcuts

| Shortcut | Action |
|---|---|
| `Alt+Shift+Up` | Raise by 25% |
| `Alt+Shift+Down` | Lower by 25% |
| `Alt+Shift+0` | Reset |

Change them at `vivaldi://extensions/shortcuts` (`chrome://extensions/shortcuts` in other browsers).

### In Vivaldi

- **Web panels**: if any is open, the popup shows the **Controlar** (control) list to choose between the current tab and the panel. Panels only support per-track boosting.
- **Tab tiling**: the popup acts on the active tab.
- **Shortcuts that do not respond**: Vivaldi sometimes does not deliver shortcuts to extensions. Try restarting it or setting the shortcut to **Global** at `vivaldi://extensions/shortcuts`.

### Known limitations

- **CORS in per-track mode**: the browser does not allow processing audio from another domain unless its server permits it. Those tracks can only be boosted in full tab mode.
- **Tracks with no signal**: if an already boosted element switches to audio from another domain without CORS, it stays silent until the page is reloaded. The popup warns you.
- **DRM content**: protected content may not be boosted in either mode.
- **Audio that per-track mode cannot reach**: it does not detect media in closed shadow DOM, in iframes the extension cannot access, media the page plays without adding it to the document, or sounds generated with Web Audio. Use full tab mode.
- **Full tab mode when returning to a site**: the setting is remembered, but you have to open the popup to restart capture.
- **One capture per tab**: this mode fails if another extension is already capturing the tab.
- **Web panels with audio from another domain**: Vivaldi does not allow capturing a panel, so that audio can only be boosted by opening the page in a tab.
- **Internal pages**: it does not work on `vivaldi://` or `chrome://` pages or in the extension store.

## 🤝 Contributing 🤝

1. Fork the repository.
2. Create a branch: `git checkout -b feature/new-feature`.
3. Check that the tests pass. They use a real Chromium and measure the audio output:

   ```bash
   python -m venv .venv
   source .venv/bin/activate    # On Windows: .venv\Scripts\activate
   pip install -r requirements-dev.txt
   playwright install chromium
   python -m pytest tests
   ```

4. Commit and open a Pull Request.

## 📜 License

This project is licensed under the MIT License. See the [LICENSE](LICENSE) file.

---

Developed with ❤ by [Francisco](https://github.com/FranciscoFdez05)
