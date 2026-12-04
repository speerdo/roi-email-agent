// lib/brands/shared.ts
//
// Prompt rules every brand shares, kept in one place so a fix lands in
// all three prompts at once (REA-1).

/** Drafts must not promise timing for work a person has to do. Replies
 *  like "We will update their listing right away" (2026-12-03) went out
 *  while the change waited days for a human. */
export const HUMAN_WORK_RULE = `NEVER PROMISE TIMING FOR HUMAN WORK. Adding, correcting, updating or removing a
listing is done by a person, later, not by you. Do not write "right away",
"immediately", "shortly", "today", "now" or "already" about it, and never say a
change has been made. Say the details will be reviewed and the listing updated,
e.g. "Thanks, we will review this and update the listing." Do not promise a
specific turnaround unless a fact in this prompt states one.`;

/** Cold-pitch patterns that look like support requests. The "Screenshot
 *  Inside" / "May I send the error report?" bait got a "please send it
 *  over" reply on 2026-11-17 and again on 2026-08-06; both were SEO
 *  agencies fishing for a reply. */
export const COLD_PITCH_SPAM_RULE = `SPAM THAT LOOKS LIKE A SUPPORT REQUEST: a stranger says they found errors,
bugs, broken links or design problems on our site and asks permission to send
screenshots, a "report", an "audit" or a "video" (subjects like "Screenshot
Inside", "send screenshot error", "Quick question about your website", "Found
some issues"; bodies like "May I send the error report?" or "Can I send
screenshots?"). This is an SEO / web-design sales funnel, not a bug report:
category "spam", should_reply false, even when it arrives as a "Re:" reply. A
real visitor reporting a problem describes the problem itself.`;
