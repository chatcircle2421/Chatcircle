# Phase 2 – Pending items (chatcircle)

Status: Phase 2 is on hold. Phase 3 will not start until Phase 2 is approved.

## Decisions needed from you
1. **Database migration** (`phase2_identity`): ✅ DECIDED – KEEP. Applied to Supabase project `iassgvuwwtllwkuzchze`. Self-test passed 48/48, test data cleaned up.
2. **Phone OTP provider**: mock codes (development only, never in production) or real Twilio Verify (credentials go in Supabase secrets, never in code)?
3. **Email OTP**: currently disabled at project level. Enable it? Recommended only with a custom SMTP provider, because the built-in sender has strict limits.
4. **Google Sign-In**: pending until OAuth credentials are provided.

## Phase 2 status (updated)
- All 17 Phase 2 screens are merged into index.html (drafts in _build/p2_screens.html). Phase 1 screens unchanged.
- phase2.js and config.js are wired in. Shipped config has devTestSignIn: false.
- End-to-end test: PASSED 22/22 (dev-only test sign-in, test build copy only; shipped config has devTestSignIn: false). Test accounts and their rows were deleted afterward. Audit log entries (13) were kept as the audit trail.
- Previously: End-to-end test was BLOCKED. Test accounts created with raw SQL could not sign in (auth returned invalid_credentials). Test accounts were deleted (verified 0 left). Needs a proper test-account method (Admin API via a Supabase secret, or the OTP decision).

## Work not yet done
- Phase 2 approval: waiting for user. Phase 2 security review is still not done.
- Phase 2 screens are not merged into the app. Drafts: `_build/p2_screens.html`, `_build/p2_sheet.html`.
- Client logic is not wired. Drafts: `_build/phase2_unmerged/phase2.js`, `_build/phase2_unmerged/config.js`.
- The brief requires 17 screens. Phase 2 drafts cover 13 screens plus 1 sheet, so at least 4 are still missing.
- No Phase 2 screenshots (light or dark).
- No end-to-end test of sign-in, age gate, profile setup, privacy, blocking, or reporting.

## Known issues to remember
- Email sign-in hit Supabase's built-in email rate limit during testing. Wait before retrying, or set up custom SMTP.
- Four temporary test accounts were created in the live auth table during testing and then deleted. Verified: 0 left.

## Phase 1 (separate, still open)
- Re-run the smoke test to completion.
- Confirm screenshots in `assets/` (`shot-groups-dark.png`, `shot-theme-dark.png` not confirmed).
- Fix unhandled buttons (Wellness "Start session", Subscription "Current", friend request Accept/Decline, Thoughts Corner post, Groups FAB, Home theme toggle, etc.).
- Reconcile screen count: 27 found vs 29 required.
- Write the Phase 1 report.
