export function createTerminalSubmitter(
  paste: (text: string, offset: number, onAccepted: (count: number) => void) => Promise<void>,
  pressEnter: () => Promise<void>,
) {
  let pending: { text: string; accepted: number; pasted: boolean } | null = null;
  let sending = false;

  // A second tap must never enqueue a second command. Only an explicit retry
  // of the same draft can finish a known prefix or an outstanding Enter.
  async function submit(text: string): Promise<boolean> {
    if (sending || !text || (pending && pending.text !== text)) return false;
    sending = true;
    const draft = pending ??= { text, accepted: 0, pasted: false };
    try {
      if (!draft.pasted) {
        await paste(text, draft.accepted, (count) => { draft.accepted += count; });
        draft.pasted = true;
      }
      await pressEnter();
      pending = null;
      return true;
    } catch {
      return false;
    } finally {
      sending = false;
    }
  }

  return Object.assign(submit, { discard: () => { pending = null; } });
}
