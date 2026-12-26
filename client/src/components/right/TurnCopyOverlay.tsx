import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';

export const LONG_TURN_HEIGHT_PX = 220;

/**
 * Places the floating copy button below the content for long turns (so it stays convenient
 * at the end of long replies/prompts) and in the header row at the top for short turns.
 */
export function computeCopyPlacement(el: HTMLElement | null): 'top' | 'bottom' {
  if (!el) return 'top';
  const height = el.getBoundingClientRect().height || el.offsetHeight || el.scrollHeight || 0;
  if (height >= LONG_TURN_HEIGHT_PX) return 'bottom';

  let parent = el.parentElement;
  while (parent) {
    const overflowY = typeof getComputedStyle === 'function' ? getComputedStyle(parent).overflowY : '';
    if (overflowY === 'auto' || overflowY === 'scroll') {
      if (parent.clientHeight > 0 && height > parent.clientHeight * 0.55) {
        return 'bottom';
      }
      break;
    }
    parent = parent.parentElement;
  }
  return 'top';
}

async function writeToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall back to execCommand below when Clipboard API is unavailable or denied.
    }
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = typeof document.execCommand === 'function' && document.execCommand('copy') === true;
  } catch {
    ok = false;
  }
  document.body.removeChild(ta);
  return ok;
}

interface TurnCopyOverlayProps {
  /** Plain text / markdown content copied when the button is clicked. Empty disables the button. */
  copyText: string;
  /** Disable showing the button (e.g. while an assistant message is still streaming). */
  disabled?: boolean;
  /** Turn header label (e.g. 'You', 'Assistant', 'Subagent', 'Parent Agent'). */
  headerLabel: string;
  /** Formatted timestamp shown on the right side of the header row. */
  timestampText: string;
  /** Layout alignment: 'user' right-aligns the bubble; 'assistant' spans full width. */
  align?: 'user' | 'assistant';
  /** Optional style on the outer turn wrapper. */
  style?: CSSProperties;
  children: ReactNode;
}

export function TurnCopyOverlay({
  copyText,
  disabled = false,
  headerLabel,
  timestampText,
  align = 'assistant',
  style,
  children,
}: TurnCopyOverlayProps) {
  const contentRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<number | null>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [copied, setCopied] = useState(false);
  const [placement, setPlacement] = useState<'top' | 'bottom'>('top');

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const canCopy = !disabled && copyText.length > 0;
  const visible = canCopy && (hovered || focused || copied);
  const shiftHeaderForTopButton = visible && placement === 'top';

  const updatePlacement = () => {
    setPlacement(computeCopyPlacement(contentRef.current));
  };

  const handleCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!canCopy) return;
    void writeToClipboard(copyText).then(ok => {
      if (!ok) return;
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        setCopied(false);
        timerRef.current = null;
      }, 1600);
    });
  };

  const inner = (
    <div
      data-turn-copy-container="true"
      onMouseEnter={() => {
        updatePlacement();
        setHovered(true);
      }}
      onMouseLeave={() => setHovered(false)}
      style={{
        position: 'relative',
        ...(align === 'user'
          ? { display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-end', maxWidth: '100%' }
          : {}),
        ...style,
      }}
    >
      <div
        data-testid="turn-header"
        style={{
          alignSelf: align === 'user' ? 'stretch' : undefined,
          fontSize: 11,
          color: 'var(--color-text-secondary)',
          marginBottom: 4,
          minHeight: 20,
          fontWeight: 600,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
        }}
      >
        <span>{headerLabel}</span>
        <span
          style={{
            fontWeight: 400,
            fontSize: 10,
            marginRight: shiftHeaderForTopButton ? 28 : 0,
            transition: 'margin-right 0.12s ease',
          }}
        >
          {timestampText}
        </span>
      </div>

      <div
        ref={contentRef}
        data-turn-copy-content="true"
        style={align === 'user'
          ? { display: 'flex', flexDirection: 'column', alignItems: 'flex-end', maxWidth: '100%' }
          : undefined}
      >
        {children}
      </div>

      {/* Always mounted when copyable so keyboard Tab can reach it; hidden with opacity + pointer-events until hover/focus.
          Positioned outside the content body (in the header row for short turns, below the content for long turns)
          so it never covers code-block Copy buttons, ToolBlock controls, or user bubble text. */}
      {canCopy && (
        <div
          data-testid="turn-copy-anchor"
          data-placement={placement}
          style={{
            position: 'absolute',
            right: 0,
            ...(placement === 'bottom'
              ? { top: '100%', paddingTop: 2 }
              : { top: -2 }),
            zIndex: 10,
            opacity: visible ? 1 : 0,
            pointerEvents: visible ? 'auto' : 'none',
            transition: 'opacity 0.12s ease',
          }}
        >
          <button
            type="button"
            data-testid="turn-copy-button"
            data-placement={placement}
            aria-label={copied ? 'Copied message' : 'Copy message'}
            title={copied ? 'Copied!' : 'Copy'}
            onClick={handleCopy}
            onFocus={() => {
              updatePlacement();
              setFocused(true);
            }}
            onBlur={() => setFocused(false)}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: 22,
              height: 22,
              padding: 0,
              borderRadius: 'var(--radius-sm, 6px)',
              border: `1px solid ${copied ? 'var(--color-accent)' : 'var(--color-border)'}`,
              background: 'var(--color-bg-panel)',
              color: copied ? 'var(--color-accent)' : 'var(--color-text-secondary)',
              boxShadow: 'var(--shadow-sm)',
              cursor: 'pointer',
              transition: 'color 0.12s ease, border-color 0.12s ease, background 0.12s ease',
            }}
            onMouseEnter={e => {
              if (!copied) e.currentTarget.style.color = 'var(--color-text-primary)';
            }}
            onMouseLeave={e => {
              if (!copied) e.currentTarget.style.color = 'var(--color-text-secondary)';
            }}
          >
            {copied
              ? <Check size={12} strokeWidth={2} aria-hidden="true" />
              : <Copy size={12} strokeWidth={1.8} aria-hidden="true" />}
          </button>
        </div>
      )}
    </div>
  );

  if (align === 'user') {
    return (
      <div style={{ marginBottom: 14, display: 'flex', justifyContent: 'flex-end' }}>
        {inner}
      </div>
    );
  }

  return <div style={{ marginBottom: 14 }}>{inner}</div>;
}
