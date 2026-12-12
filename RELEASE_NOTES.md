# No Cookies & Ads v1.3.6

## Fixed

* Changing tabs or navigating to another site no longer lets an old popup switch change the wrong site's protection.
* Saving one preference preserves other recent changes and unsaved editor text.
* The extension checks that Chrome cleared its filtering rules before saving the off setting. If a change fails, it tries to restore the previous settings and warns you when it cannot confirm the result.
* Narrow popups keep the current site switch visible. Keyboard focus stays on the selected filter after a save.

Banner hiding does not accept or reject consent. Disable protection for a site and reload to review its privacy choices.

## Recovery and remaining limits

If the popup shows **Filtering unknown**, follow the message in the popup. **Start engine** and **Stop engine** are under **Advanced and diagnostics**.

Incognito isolation remains unverified in a live browser. This patch does not address the previously reported Zod (GHSA-mrhx-c7xc-m3w5) and elliptic (GHSA-848j-6mx2-7j84) advisories.

## Install

Download `no-cookies-ads.zip`, extract it, open `chrome://extensions`, enable Developer mode, and load the extracted folder.

Use the release asset rather than GitHub's generated source archive. The release contains generated AdGuard rules and browser bundles.
