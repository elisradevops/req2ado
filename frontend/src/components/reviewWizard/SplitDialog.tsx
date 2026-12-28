import { useMemo, useState } from 'react';
import { Split } from 'lucide-react';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import { TextArea, TextField } from '../../ui/TextField';
import { splitPreview, splitSuggestions } from '../../utils/splitRequirement';

// "Split into two requirements": the reviewer chooses where the second requirement starts (a suggested code, or the cursor in the text)
// and what its Customer ID is. Both parts are shown before anything changes.
export function SplitDialog({
  title,
  text,
  codes,
  busy,
  onSplit,
  onClose,
}: {
  title: string;
  text: string;
  // The codes the reader saw inside this item, if any.
  codes: ReadonlyArray<string>;
  busy: boolean;
  onSplit: (at: number, customerId: string | null) => void;
  onClose: () => void;
}): React.ReactElement {
  const suggestions = useMemo(() => splitSuggestions(text, codes), [text, codes]);
  const [at, setAt] = useState(suggestions[0]?.at ?? 0);
  const [customerId, setCustomerId] = useState(suggestions[0]?.code ?? '');
  const parts = splitPreview(text, at, customerId.trim() || null);

  return (
    <Dialog
      open
      stacked
      onOpenChange={(open) => !open && onClose()}
      title="Split into two requirements"
      description={title}
      maxWidthClassName="max-w-[760px]"
      // The stacked panel has a fixed height: the body takes it and scrolls, so the buttons stay at the bottom.
      unpadded
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={busy || !parts} onClick={() => parts && onSplit(at, customerId.trim() || null)}>
            <Split className="h-4 w-4" aria-hidden="true" />
            Split
          </Button>
        </>
      }
    >
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 py-1">
        <TextArea
          label="Click in the text where the second requirement starts"
          readOnly
          rows={6}
          value={text}
          onClick={(event) => setAt(event.currentTarget.selectionStart)}
          onKeyUp={(event) => setAt(event.currentTarget.selectionStart)}
          fullWidth
        />
        {suggestions.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 text-meta text-ink-2">
            <span>Or cut before:</span>
            {suggestions.map((suggestion) => (
              <Button
                key={suggestion.at}
                size="sm"
                variant="outline"
                aria-pressed={suggestion.at === at}
                onClick={() => {
                  setAt(suggestion.at);
                  setCustomerId(suggestion.code);
                }}
              >
                {suggestion.label}
              </Button>
            ))}
          </div>
        )}
        <TextField label="Customer ID of the second requirement" value={customerId} onChange={(event) => setCustomerId(event.target.value)} />
        {parts ? (
          <div className="grid gap-3 md:grid-cols-2">
            {(
              [
                ['This item keeps', parts.first],
                ['New item gets', parts.second],
              ] as const
            ).map(([label, part]) => (
              <section key={label} aria-label={label} className="rounded-md border border-hairline p-2.5">
                <h3 className="text-meta font-semibold text-ink-2">{label}</h3>
                <p className="max-h-40 overflow-auto whitespace-pre-wrap text-sm text-ink-1 [overflow-wrap:anywhere]">{part}</p>
              </section>
            ))}
          </div>
        ) : (
          <p className="text-sm text-ink-2">Choose a place with text on both sides.</p>
        )}
      </div>
    </Dialog>
  );
}
