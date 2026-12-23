import React, { useEffect, useId, useRef, useState } from 'react';
import { Check, Copy, X } from 'lucide-react';

/** Shared looks and small parts of the PC screen. */

const BUTTON = 'inline-flex items-center justify-center gap-2 rounded-lg text-sm font-semibold whitespace-nowrap transition-colors disabled:opacity-50';
export const primaryButton = `${BUTTON} bg-accent text-ink hover:bg-accent-strong`;
export const quietButton = `${BUTTON} bg-raised text-fg hover:bg-line`;
export const plainButton = `${BUTTON} text-muted hover:text-fg hover:bg-raised`;

/** "http://192.168.1.20:3000" with a copy button. */
export const CopyAddress: React.FC<{ value: string; label: string; testId?: string }> = ({ value, label, testId }) => {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    navigator.clipboard
      ?.writeText(value)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1800);
      })
      .catch(() => {});
  };
  return (
    <div className="flex items-center gap-1 rounded-lg bg-ink border border-line pl-3 pr-1 py-1">
      <code className="flex-1 min-w-0 text-sm text-fg break-all select-all" data-testid={testId}>
        {value}
      </code>
      <button type="button" onClick={copy} aria-label={copied ? 'Copied' : label} className={`${plainButton} p-2 shrink-0`}>
        {copied ? <Check className="w-4 h-4 text-live" /> : <Copy className="w-4 h-4" />}
      </button>
    </div>
  );
};

/** One choice out of a few, side by side. */
export function Segmented<T extends string | number>(props: {
  label: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange: (value: T) => void;
}) {
  const { label, value, options, onChange } = props;
  return (
    <div className="inline-flex flex-wrap gap-1 p-1 rounded-lg bg-ink border border-line" role="group" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === value}
          onClick={() => onChange(option.value)}
          className={`px-3 py-1.5 rounded-md text-sm transition-colors whitespace-nowrap ${
            option.value === value ? 'bg-line text-fg font-semibold' : 'text-muted hover:text-fg'
          }`}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export const Switch: React.FC<{ checked: boolean; disabled?: boolean; label: string; onChange: (checked: boolean) => void }> = ({
  checked,
  disabled,
  label,
  onChange
}) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    aria-label={label}
    disabled={disabled}
    onClick={() => onChange(!checked)}
    className={`relative w-11 h-6 rounded-full shrink-0 transition-colors disabled:opacity-50 ${checked ? 'bg-accent' : 'bg-line'}`}
  >
    <span
      className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full transition-transform ${checked ? 'translate-x-5 bg-ink' : 'bg-muted'}`}
    />
  </button>
);

/** A modal window: Esc, the close button or a click outside closes it. */
export const Dialog: React.FC<{
  title: string;
  onClose: () => void;
  width?: string;
  testId?: string;
  footer?: React.ReactNode;
  children: React.ReactNode;
}> = ({ title, onClose, width = 'max-w-xl', testId, footer, children }) => {
  const ref = useRef<HTMLDialogElement | null>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => dialog?.close();
  }, []);

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      data-testid={testId}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onMouseDown={(event) => {
        if (event.target === ref.current) onClose();
      }}
      className={`m-auto w-[calc(100%-3rem)] ${width} max-h-[calc(100dvh-3rem)] rounded-2xl border border-line bg-surface text-fg backdrop:bg-black/70 overflow-hidden`}
    >
      <div className="flex flex-col max-h-[calc(100dvh-3rem)]">
        <div className="flex items-center justify-between gap-4 pl-6 pr-4 py-4 border-b border-line">
          <h2 id={titleId} className="text-lg font-semibold">
            {title}
          </h2>
          <button type="button" onClick={onClose} aria-label="Close" className={`${plainButton} p-2`}>
            <X className="w-5 h-5" />
          </button>
        </div>
        <div className="p-6 overflow-y-auto">{children}</div>
        {footer && <div className="px-6 py-4 border-t border-line">{footer}</div>}
      </div>
    </dialog>
  );
};
