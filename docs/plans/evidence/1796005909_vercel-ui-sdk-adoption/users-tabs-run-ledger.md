# User-management tabs verification

**Accepted for U.** The maintainer approved the 26,962 gzip bytes added on direct user-management entry over the dataset build (`229915aa0a`). This is 30 bytes above the [review threshold](../../archive/1796005909_vercel-ui-sdk-adoption.md#6-acceptance-and-rollback-for-every-slice). The threshold remains unchanged for later routes.

The change replaces the text-keyed `TabRow` on `/users`. Member and group totals remain visible, but they are not tab identities. The router still owns the selection, filters and history. The member toolbar, dialogs and invitation permission checks have not moved.

## History and changing counts

The departing invitation panel must unmount when the URL switches back to members. With SDK presence alone, its scope effect rewrote the restored member URL and removed `invite_scope=all`. The project-admin test caught this on Back. Tying the mount to `tab === "invitations"` preserves the exact previous entry without letting the invitation list request global data.

In the route test, the server's member total changed from 21 to 22 while the member tab had focus and the role panel was selected. Focus stayed on the renamed member tab and the role panel stayed visible. The project-admin case also checked the invitation export contents, not just the requested scope.

## Authenticated browser checks

Two fresh Chromium sessions signed in through the login form to the built SPA. Each started on page 2 of 23 active employees matching `Roster`, with `invite_scope=all` in the URL. The dedicated QA backend held two invitations issued by different accounts; no invitation email was sent.

- Arrow keys focused **邀请记录** without changing the selected members panel, the three visible rows or the URL. No invitation list or statistics request ran. Enter issued one list GET and one statistics GET, both HTTP 200. The project admin received only their own invitation (`scope=me`); the super admin received both (`scope=all`). Back and reload restored the original URL and the same three rows for both roles.
- Pointer and Space activation selected the intended panel. At 390 × 844, the focused, unselected tab had a visible ring in light and dark themes, and the wrapped tablist remained fully visible. The selected tab named its panel; the SDK stylesheet carried the active document nonce under `style-src` without `unsafe-inline`.
- A new member search changed the focused tab's count from 0 to 9 when the real response arrived. Chromium retained the same focused DOM node. Escape closed **邀请新成员** without sending or creating an invitation. Focus landed on `BODY` rather than the opener in both D and U; this is an existing dialog limitation, not a change to tab focus.

## Route transfer

Measured the accepted D build and U with the [pilot method](jobs-tabs-run-ledger.md#route-transfer): follow static imports, exclude the SPA entry, and count HTTP 200 JavaScript bodies served with gzip level 1. Each decompressed response matched its build artifact. For navigation from jobs, also exclude chunks already loaded by jobs. These are byte counts, not timings.

| Route                  | D gzip bytes | U gzip bytes |  Change |
| ---------------------- | -----------: | -----------: | ------: |
| Direct users           |       51,774 |       78,736 | +26,962 |
| Users after jobs       |       49,923 |       49,620 |    −303 |
| Direct jobs            |       38,792 |       38,792 |       0 |
| Direct dataset details |      580,812 |      580,807 |      −5 |

The 35 mapped SDK modules stayed in one lazy chunk. Only jobs, dataset details and users import it. An anonymous deep link to `/users?tab=invitations&invite_scope=all` showed the login form without loading the SDK or requesting member or invitation data.

In the same document, navigating from jobs to users and then opening invitations fetched the shared chunk only once and no additional JavaScript on invitation activation. Cold annotation and review each loaded their editor canvases without the SDK. In each editor, returning to users and then going Back restored the canvas without the users tablist or a stray dialog. `?` opened editor help and Escape returned focus to **快捷键**.

## Local checks

- `pnpm --filter web test src/pages/Users/UsersPage.test.tsx` passed all 25 cases. The existing operational Playwright scenario now uses the tab role for **邀请记录**; it was listed, not run with its cross-feature filtering fixture.
- `pnpm --filter web lint:css-tokens` passed with the two pre-existing advisory warnings in `TrainingComparisonResults.tsx`. Formatting passed for the changed Web files, changelog and user guide.
- `pnpm --filter web build --manifest --sourcemap hidden` passed. The repository's four bundle-size budgets passed against those same assets. Other browsers and remote CI were not run.
