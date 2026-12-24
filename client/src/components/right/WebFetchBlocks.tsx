import type { UIBlock } from '../../types';

export function WebApprovalBlock({
  block,
  onApprove,
  onReject,
  readOnly,
}: {
  block: UIBlock & { type: 'web-approval' };
  onApprove: () => void;
  onReject: () => void;
  readOnly?: boolean;
}) {
  const isPending = block.status === 'pending';
  const isApproved = block.status === 'approved';
  const tone = isPending ? 'accent' : isApproved ? 'success' : 'error';
  const borderColor = isPending ? `var(--tone-${tone}-bg)` : 'var(--color-border)';
  const statusColor = `var(--tone-${tone}-fg)`;
  const statusBg = `var(--tone-${tone}-bg)`;

  return (
    <div
      data-web-approval-id={block.id}
      style={{
        background: 'var(--color-bg-subtle)',
        border: `1px solid ${borderColor}`,
        borderRadius: 6,
        marginBottom: 8,
        overflow: 'hidden',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '7px 10px',
          background: 'var(--color-bg-subtler)',
          borderBottom: '1px solid var(--color-border)',
        }}
      >
        <span style={{ fontSize: 11, fontWeight: 600 }}>Web fetch</span>
        <span
          style={{
            fontSize: 10,
            color: statusColor,
            background: statusBg,
            borderRadius: 'var(--radius-pill)',
            padding: '2px 8px',
          }}
        >
          {isPending ? 'waiting for approval' : isApproved ? 'approved' : 'rejected'}
        </span>
      </div>
      <div style={{ padding: '8px 10px' }}>
        <div style={{ fontSize: 11, color: 'var(--color-text-secondary)', marginBottom: 5 }}>
          Allow one-time read-only HTTPS fetch of this exact URL (no credentials sent):
        </div>
        <pre
          data-web-approval-url="true"
          style={{
            margin: '0 0 6px',
            padding: '7px 9px',
            background: 'var(--color-bg-editor)',
            border: '1px solid var(--color-border)',
            borderRadius: 5,
            fontSize: 11,
            fontFamily: 'monospace',
            color: 'var(--color-code-text)',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-all',
          }}
        >
          {block.url}
        </pre>
        {isPending && !readOnly && (
          <div style={{ display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              onClick={onApprove}
              style={{
                background: 'var(--tone-primary-bg)',
                border: '1px solid transparent',
                borderRadius: 'var(--radius-pill)',
                color: 'var(--tone-primary-fg)',
                fontSize: 11,
                fontWeight: 600,
                padding: '5px 13px',
                cursor: 'pointer',
              }}
            >
              ✓ Approve once
            </button>
            <button
              type="button"
              onClick={onReject}
              style={{
                background: 'transparent',
                border: '1px solid var(--color-border)',
                borderRadius: 'var(--radius-pill)',
                color: 'var(--color-text-primary)',
                fontSize: 11,
                padding: '5px 13px',
                cursor: 'pointer',
              }}
            >
              ✕ Reject
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

export function WebSourceBlock({ block }: { block: UIBlock & { type: 'web-source' } }) {
  const isSafeHttps = /^https:\/\//i.test(block.url);
  return (
    <div
      data-web-source-tool={block.toolCallId}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        padding: '5px 9px',
        marginBottom: 6,
        background: 'var(--color-bg-subtle)',
        border: '1px solid var(--color-border)',
        borderRadius: 6,
        fontSize: 11,
        color: 'var(--color-text-secondary)',
      }}
    >
      <span style={{ fontWeight: 600, flexShrink: 0 }}>Source:</span>
      {isSafeHttps ? (
        <a
          href={block.url}
          target="_blank"
          rel="noopener noreferrer"
          style={{
            color: 'var(--color-preview-link)',
            textDecoration: 'underline',
            wordBreak: 'break-all',
            fontFamily: 'monospace',
            fontSize: 11,
          }}
        >
          {block.url}
        </a>
      ) : (
        <span style={{ wordBreak: 'break-all', fontFamily: 'monospace', fontSize: 11 }}>{block.url}</span>
      )}
    </div>
  );
}

