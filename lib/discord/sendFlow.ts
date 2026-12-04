// lib/discord/sendFlow.ts
//
// The ordered steps of an Approve / Edit-submit send, split at the one
// point that matters: whether the email has left.
//
// Before the send, any failure is safe to report as "send failed": the
// caller reverts the row to 'error' and keeps the buttons so Adam can
// retry. AFTER the send, the customer has the email, so nothing may revert
// the row or leave the buttons live. A transient Discord PATCH failure on
// the card edit used to land in the caller's catch, flip a sent row back to
// 'error' and keep the buttons, so a retry would email the customer twice
// (and, with REA-1, post the listing follow-up twice). Every post-send step
// is therefore guarded and logged here instead of thrown.

export interface SendFlowSteps {
  /** SMTP send. The only step allowed to throw; the caller's catch treats
   *  that as "nothing went out" and reverts the row. */
  send: () => Promise<void>;
  /** Mark the inbound \\Seen in its mailbox. */
  markSeen: () => Promise<void>;
  /** Record status='sent' on the row. */
  markSent: () => Promise<void>;
  /** REA-1 listing follow-up (already never throws; guarded anyway). */
  followup: () => Promise<void>;
  /** Flip the card to "Sent" and strip its buttons. */
  editSentCard: () => Promise<void>;
  /** Log label, e.g. "approve 1234". */
  label: string;
}

export interface SendFlowResult {
  /** False when the row could not be marked sent. It stays 'sending',
   *  which no button can claim, so it cannot be re-sent by accident. */
  recorded: boolean;
  /** Post-send steps that failed, for logs and tests. */
  failedSteps: string[];
}

export async function runSendFlow(steps: SendFlowSteps): Promise<SendFlowResult> {
  await steps.send();

  // ---- The email is out. Nothing below may throw. ----
  const failedSteps: string[] = [];
  const guard = async (name: string, fn: () => Promise<void>): Promise<boolean> => {
    try {
      await fn();
      return true;
    } catch (err) {
      failedSteps.push(name);
      console.error(`[discord] ${steps.label}: ${name} failed after the email was sent:`, (err as Error).message);
      return false;
    }
  };

  await guard('markSeen', steps.markSeen);
  const recorded = await guard('markSent', steps.markSent);
  if (!recorded) {
    console.error(`[discord] ${steps.label}: email SENT but row not marked sent; left in 'sending' so it cannot be re-sent`);
  }
  await guard('followup', steps.followup);
  await guard('editSentCard', steps.editSentCard);
  return { recorded, failedSteps };
}
