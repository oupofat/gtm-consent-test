# GTM consent test (ajc.com, GTM-WT4CBT7)

Checks that the ad tags in the ajc.com GTM container respect OneTrust Targeting consent.

It loads a page twice in a fresh browser, once opted in through OneTrust and once opted out. Then it reports which ad tags fired in each run.

## Run it on GitHub (nothing to install)

1. Open the **Actions** tab in this repo.
2. Click **OneTrust consent test** on the left.
3. Click **Run workflow**. Change the page or wait time if you want. To test as a visitor from a specific place, put it in **geo**, for example `us,ca` for California (leave it blank to use GitHub's server location). Then click the green **Run workflow** button.
4. When the run finishes (a few minutes), click it to see the results table. To download the spreadsheet, scroll to **Artifacts** at the bottom and click **consent-test-results**. It downloads a zip with `consent-report-*.csv` (opens in Excel), the full host lists and the screenshots.

A red X on the run means at least one gated ad tag fired when opted out.

## Reading the results

1. **OnetrustActiveGroups** shows which consent groups were on. When opted in, Targeting (4xOT) should be on. When opted out, it should be off.
2. **Saved consent** reads the `OptanonConsent` cookie, where OneTrust stores the visitor's choice. When opted out, every category should be saved as off except Strictly Necessary (1xOT).
3. **Privacy signals** shows the signals the ad stack can read to learn about the opt out: the US Privacy string, GPP, and Prebid's consent settings. If they don't change when opted out, the ad stack has no way to know.
4. **Gated ad tags:**
   * ✅ PASS: fired opted in, didn't fire opted out.
   * ❌ FAIL: fired when opted out.
   * "not seen either way": that tag doesn't load on this page, or its host list needs adjusting.
5. **Ad cookies** lists every cookie set by the gated ad tags. ✅ blocked means it was not set when opted out. ❌ means it was still set.
6. **Known ungated** lists tags we already know aren't gated yet (some Floodlight tags and Pressboard). These are for information only.
7. **Still running when opted out** lists every other third party vendor that was still called after opting out, grouped as ad serving, header bidding and cookie sync, or analytics. These are outside this GTM change. Some may be allowed, so treat it as a list to review. Hosts not in the vendor list show under **Unlabeled**. The **Loaded by** column shows what brought each one onto the page (for example Google Tag Manager, Google Ad Manager, Prebid, AJC site code, or an iframe).
8. **Analytics detail** shows what Amplitude and Google Analytics actually sent in each run: script loads versus data, event names, which kind of ID was attached (never the value), and Google's consent flag.

## Before and after

* **Before the release:** outside California, the gated tags should FAIL, since that's the current bug.
* **After the release:** they should PASS.

GitHub's servers are in the US, but the state isn't known. The current live setup only applies consent in California, so "before" results can vary.

## Notes

* If the run says **OneTrust never loaded**, the site likely blocked GitHub's server. Check `screenshots/blocked-*.png` in the Artifacts.
* Ad requests from outside GTM (Prebid, header bidding syncs) aren't part of this change, so they aren't checked.
* The host list for each tag is at the top of `consent-test.js`. Some hosts (Rockerbox, MNTN, Twitter) are best guesses. If one shows "not seen either way" where it should load, check the opted in host list in the results file and update it.

## Run it on your own computer (optional)

Requires Node.js.

    npm install
    npx playwright install chromium
    node consent-test.js --url https://www.ajc.com/ --wait 65
