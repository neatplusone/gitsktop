import type { CSSProperties, ReactNode } from "react";

interface Props {
  children: ReactNode;
  /** Optional extra className merged onto the wrapper. Use when the
   *  surrounding parent relies on the wrapping span carrying layout
   *  classes (e.g. ellipsis truncation). */
  className?: string;
  /** Optional inline style passthrough — same reason as className. */
  style?: CSSProperties;
}

/**
 * Wraps an email-like value so the Appearance → "Blur emails" preference
 * can hide it with a CSS blur globally. The blur rule lives in
 * `src/styles/tokens.css` and keys off the `data-blur-emails="true"`
 * attribute on `<html>` (mirrored by `PreferencesContext`). Hovering
 * the element un-blurs it via the same CSS, so the user can still read
 * the address with a mouse-over.
 *
 * Renders an inline span — safe to drop anywhere text appears, including
 * inside flex/grid cells with `text-overflow: ellipsis`.
 */
export function PrivateEmail({ children, className, style }: Props) {
  const cls = className
    ? `private-email ${className}`
    : "private-email";
  return (
    <span className={cls} style={style}>
      {children}
    </span>
  );
}
