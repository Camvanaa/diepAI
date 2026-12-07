# Self-hosted client assets

The upstream client loads these from jsDelivr, Google Fonts and raw.githubusercontent.com, which are often
blocked or slow from mainland China. `tools/deploy-game.sh app` copies them into the deployed client and
rewrites `index.html` to use the local copies. The diep.io game build itself still comes from static.diep.io.

| File | Source | License |
|---|---|---|
| `wail.min.js` | [Qwokka's pinned minified WAIL distribution](https://github.com/Qwokka/wail.min.js/tree/5e32d36bd7a5e0830d1ff4b64d3587aea13f77da); [source project](https://github.com/Qwokka/WAIL) | [Apache-2.0](LICENSE-WAIL.txt) |
| `ubuntu-700-latin.woff2`, `fonts.css` | [Google Fonts](https://fonts.google.com/specimen/Ubuntu), Ubuntu Bold, Latin subset; © 2011 Canonical Ltd. | [Ubuntu Font Licence 1.0](LICENSE-Ubuntu.txt) |
| `icon.png` | [DiepCustom](https://github.com/ABCxFF/diepcustom/blob/fabf3af46b18d203a2eed724e699b5bf9b3447e1/icon.png) | [AGPL-3.0](../../LICENSE) |

The original diep.io WebAssembly game binary is not distributed in this repository. The optional reference client requests the pinned build from the original host and checks its integrity. No license for that binary is granted here.

SHA-256:

```
b5d6f07b47e90d2d86797c91f79553cce2d992a67db5a8c9bbbf344f6e208f5a  wail.min.js
3658a0717e347c1db8d80dd565584b9dc56769fbf87909c50a4a7740206ec5f7  ubuntu-700-latin.woff2
63c813197ae0964f8877165459f2cf65d3e15c22a866e445a5090fe01638bb22  icon.png
```
