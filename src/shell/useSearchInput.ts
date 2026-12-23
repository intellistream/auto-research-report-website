import { useEffect, useState, type ChangeEvent, type CompositionEvent } from "react";

// A composing value belongs to the input, not to a URL, a network request
// or another screen. Discard an unfinished edit if the caller moves on.
export function useSearchInput(value: string, commit: (text: string) => void, active = true) {
  const [draft, setDraft] = useState<{ base: string; text: string }>();
  useEffect(() => { if (!active) setDraft(undefined); }, [active]);
  const composing = draft?.base === value;
  const cancel = () => setDraft(undefined);
  return {
    composing,
    input: {
      value: composing ? draft.text : value,
      onCompositionStart: () => setDraft({ base: value, text: value }),
      onCompositionEnd(event: CompositionEvent<HTMLInputElement>) {
        cancel();
        if (composing && event.currentTarget.value !== value) commit(event.currentTarget.value);
      },
      onBlur: cancel,
      onChange(event: ChangeEvent<HTMLInputElement>) {
        const text = event.currentTarget.value;
        if (draft) setDraft({ base: draft.base, text });
        else if (text !== value) commit(text);
      },
    },
  };
}
