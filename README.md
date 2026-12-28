<p align="center">
  <img src="assets/banner.svg" alt="No Cookies & Ads banner" width="100%">
</p>

<p align="center">
  <a href="https://github.com/Majkey25/no-cookies-ads/releases/latest/download/no-cookies-ads.zip"><img src="https://img.shields.io/badge/download-latest-20b8a6?style=for-the-badge" alt="Download latest release"></a>
  <img src="https://img.shields.io/badge/Chrome-Manifest_V3-111113?style=for-the-badge&logo=googlechrome" alt="Chrome Manifest V3">
</p>

<p align="center">
  <a href="https://github.com/Majkey25/no-cookies-ads/actions/workflows/release.yml"><img src="https://img.shields.io/github/actions/workflow/status/Majkey25/no-cookies-ads/release.yml?branch=main&style=flat-square&label=CI" alt="CI status"></a>
  <a href="https://github.com/Majkey25/no-cookies-ads/releases"><img src="https://img.shields.io/github/v/release/Majkey25/no-cookies-ads?style=flat-square" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/Majkey25/no-cookies-ads?style=flat-square" alt="GPL-3.0 license"></a>
  <img src="https://img.shields.io/badge/telemetry-none-111113?style=flat-square" alt="No telemetry">
</p>

# No Cookies & Ads

Quiet browsing in one Chrome extension. It blocks ads and trackers at the browser request layer, removes page-level advertising and cookie-consent clutter, and asks Chrome to block third-party cookies.

**[Download the latest extension ZIP](https://github.com/Majkey25/no-cookies-ads/releases/latest/download/no-cookies-ads.zip)**

<p align="center">
  <img src="assets/preview.svg" alt="No Cookies & Ads protection dashboard preview" width="100%">
</p>

## Protection

- AdGuard MV3 network filtering for ads, tracking, URL tracking, and malicious requests.
- Default-enabled Brave list additions for extra first-party ads and cookie notices.
- Cosmetic filtering for page ads, overlays, cookie notices, popups, widgets, and other annoyances.
- Chrome third-party-cookie blocking.
- Related Website Sets disabled by default to preserve cookie isolation.
- Strict filter preset enabled by default: Base, Tracking Protection, URL Tracking, Cookie Notices, Popups, Mobile App Banners, Other Annoyances, Widgets, and Czech/Slovak regional coverage.
- Site allowlist, custom user rules, element blocker, diagnostics, and a bounded request log.
- No analytics, no telemetry, no account, and no remote executable code.

The extension does not open unsolicited tabs, windows, or consent popups. Cookie banners are hidden by packaged filtering rules; it does not click **Accept** for you.

Hiding a banner does not reject consent, erase earlier consent, or guarantee that a site stops tracking. Turn off **Protect current site** and reload to review that site's privacy choices. See [privacy, data deletion, and terms of use](PRIVACY.md).

## Cookie strategy

Cookie protection uses four layers:

1. Chrome's `privacy.websites` controls block third-party cookies and disable Related Website Sets when Chrome permits the extension to control them.
2. AdGuard Cookie Notices and annoyances filters remove consent banners and overlays from pages.
3. Packaged Brave-maintained additions provide extra blocking and hiding rules without auto-consent scriptlets.
4. A structural ExtendedCSS fallback hides fixed or sticky cookie, consent, and GDPR containers that the packaged lists miss. It also recognizes common ARIA, test, and consent-data structures.

The fallback uses DOM identifiers and layout, not page-language phrases. It does not click buttons, set consent cookies, or hide ordinary dialogs and static cookie controls.

Chrome MV3 packages static network rules with each extension release. Built-in framework rules cover recurring cookie-dialog gaps without clicking consent controls.

The popup reports when a browser policy, another extension, or the current Chrome build prevents a privacy setting from being controlled. Disabling a privacy toggle clears only this extension's override and restores the browser default.

## How to check what changed

A page can look clean while Chrome still reports that another setting controls third-party cookies. Check the symptom at the layer that handles it.

```mermaid
flowchart TD
    Extension["Extension settings"] --> Network["Network rules"]
    Extension --> Cosmetic["Page filters"]
    Extension --> Browser["Chrome privacy controls"]
    Network --> Request["Block matching requests"]
    Cosmetic --> Page["Hide matching banners"]
    Browser --> Policy["Third-party cookie policy"]
```

For a visible overlay, start with [page filtering](src/adguard-content.js). For the browser policy, start with [the background worker](src/background.js) and check who controls the Chrome setting. Hiding a consent banner by itself says nothing about the cookie policy.

## Scope boundary

Filtering covers browser traffic that Chrome exposes to Manifest V3 extensions. This is not device-wide DNS blocking, a VPN, a proxy, or a firewall. Apps and devices outside Chrome are not filtered.

The Brave layer uses pinned rules from `brave/adblock-lists` through the AdGuard engine. It does not embed Brave's native [`adblock-rust`](https://github.com/brave/adblock-rust) engine, which is integrated directly into the Brave browser.

## Install

1. Open [Releases](https://github.com/Majkey25/no-cookies-ads/releases/latest).
2. Under **Assets**, download `no-cookies-ads.zip`.
3. Extract it.
4. Open `chrome://extensions`.
5. Enable **Developer mode**.
6. Select **Load unpacked**.
7. Choose the extracted folder containing `manifest.json` and `background.js`.

Use the release asset, not GitHub's automatically generated source archive. The release build contains generated AdGuard rules and browser bundles.

## Controls

- **Network + page filtering** -> master filtering switch.
- **Brave list additions** -> extra packaged ad and cookie rules, enabled by default.
- **Block third-party cookies** -> Chrome privacy override.
- **Disable Related Website Sets** -> prevents related-site cookie exceptions.
- **Protect current site** -> quickly allow or protect the active site.
- **Filters** -> Minimal / Recommended / Strict presets or manual selection.
- **Allowlist** -> one domain per line.
- **User rules** -> custom AdGuard filtering rules.
- **Element blocker** -> select and hide a page element.
- **Request log** -> most recent 200 blocked requests, held only in memory.

## Permissions

| Permission | Why it is required |
|---|---|
| `<all_urls>` | Apply request and cosmetic filtering on visited pages. |
| `cookies` | Let AdGuard cookie rules remove blocked cookies. |
| `declarativeNetRequest` + feedback | Load packaged rules and show blocked-request diagnostics. |
| `privacy` | Control third-party cookies and Related Website Sets. |
| `storage` + `unlimitedStorage` | Store settings, filter state, allowlist, and custom rules. |
| `tabs` + `webNavigation` + `scripting` | Current-site controls, document blocking, and the element blocker. |
| `webRequest` | Supply request context required by the AdGuard MV3 engine. |

## Development

Requires Node.js 22 or newer and network access to download the pinned Brave source snapshot during builds.

```bash
npm install
npm test
npm run build
npx playwright install chromium
npm run test:browser
npm run package
```

Build output -> `dist/extension`

Release archives -> `dist/release/no-cookies-ads.zip` + versioned ZIP

Browser regressions load the packaged extension in an isolated Chromium profile. They cover cookie overlays, scrolling, ordinary dialogs, delayed banners, and site allowlisting.

## Credits and license

The filtering engine, ruleset tooling, Assistant, and primary packaged filter assets come from [AdGuard](https://github.com/AdguardTeam). Additional pinned filter rules come from [Brave](https://github.com/brave/adblock-lists). See [NOTICE.md](NOTICE.md).

Majkey25’s original code is available under the [MIT License](LICENSE-MIT). The combined extension with AdGuard is distributed under [GPL-3.0-only](LICENSE). Third-party code and filter lists retain their respective licenses.
