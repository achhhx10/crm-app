import React from 'react';
import { cn } from '../../lib/utils';

export type TextareaVariant = 'default' | 'error';
export type TextareaSize = 'sm' | 'default' | 'lg';

export interface TextareaProps
  extends Omit<React.TextareaHTMLAttributes<HTMLTextAreaElement>, 'size'> {
  /** `error` paints the border/ring in the destructive colour. */
  variant?: TextareaVariant;
  size?: TextareaSize;
  /** Force `aria-invalid="true"` without changing the palette. */
  invalid?: boolean;
  /** Helper text, wired to `aria-describedby` automatically. */
  description?: React.ReactNode;
  /** Error text: implies `invalid`, paints `variant="error"` and is announced. */
  error?: React.ReactNode;
}

const variantStyles: Record<TextareaVariant, string> = {
  default: 'border-input hover:border-muted-foreground/60',
  error: 'border-destructive hover:border-destructive focus-visible:ring-destructive',
};

const sizeStyles: Record<TextareaSize, string> = {
  sm: 'min-h-[44px] px-2.5 py-1.5 text-xs',
  default: 'min-h-[60px] px-3 py-2 text-sm',
  lg: 'min-h-[120px] px-4 py-3 text-base',
};

/**
 * Shared multi-line field.
 *
 * Same focus ring and disabled treatment as `Input`, plus the accessibility
 * plumbing every raw `<textarea>` in the app had to repeat by hand:
 * `aria-invalid` follows `invalid`/`error`, and `description`/`error` are
 * appended to any caller-provided `aria-describedby` (never overwritten).
 *
 * ```tsx
 * <Textarea
 *   id="notes"
 *   rows={3}
 *   error={errors.notes}
 *   description="4000 caractères maximum."
 * />
 * ```
 */
export function Textarea({
  variant = 'default',
  size = 'default',
  invalid = false,
  description,
  error,
  className = '',
  id,
  'aria-describedby': ariaDescribedBy,
  'aria-invalid': ariaInvalid,
  ...props
}: TextareaProps) {
  const generatedId = React.useId();
  const fieldId = id ?? `textarea-${generatedId}`;
  const descriptionId = `${fieldId}-description`;
  const errorId = `${fieldId}-error`;
  const isError = variant === 'error' || Boolean(error);
  const describedBy = [ariaDescribedBy, description ? descriptionId : null, error ? errorId : null]
    .filter(Boolean)
    .join(' ') || undefined;

  const field = (
    <textarea
      data-slot="textarea"
      id={fieldId}
      className={cn(
        'flex w-full rounded-md border bg-surface-raised text-foreground ring-offset-background placeholder:text-muted-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:border-border disabled:bg-muted disabled:text-muted-foreground',
        variantStyles[isError ? 'error' : 'default'],
        sizeStyles[size],
        className
      )}
      aria-invalid={invalid || isError ? true : ariaInvalid}
      aria-describedby={describedBy}
      {...props}
    />
  );

  if (!description && !error) return field;

  return (
    <div className="space-y-1">
      {field}
      {description && (
        <p id={descriptionId} className="text-xs text-muted-foreground">
          {description}
        </p>
      )}
      {error && (
        <p id={errorId} role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
