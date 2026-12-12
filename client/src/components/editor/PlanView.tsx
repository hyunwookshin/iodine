import { useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

const API_BASE = import.meta.env.DEV ? 'http://localhost:3001' : '';

export function PlanView({ body, revision }: { body: string; revision: string }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const steps = new Map<number, number>();
  body.split('\n').forEach((line, i) => {
    if (/^\s*[-*+] \[[ xX]\] /.test(line)) steps.set(i + 1, steps.size + 1);
  });

  async function toggle(step: number, checked: boolean) {
    setPending(true);
    setError('');
    try {
      const response = await fetch(`${API_BASE}/api/agent/plan/step`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision, step, checked }),
      });
      if (!response.ok) throw new Error();
      const plan = await response.json();
      window.dispatchEvent(new CustomEvent('iodine:plan', { detail: { ...plan, previous: revision } }));
    } catch {
      setError('Could not save progress. The plan may have changed.');
    } finally { setPending(false); }
  }

  return <div className="md-body" style={{ height: '100%', overflow: 'auto', padding: 24, boxSizing: 'border-box' }}>
    {error && <p role="alert">{error}</p>}
    <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={{
      img: ({ alt }) => <span>{alt}</span>,
      li: ({ node, children, ...props }) => {
        const step = steps.get(node?.position?.start.line ?? 0);
        return <li {...props} data-step={step}>{children}</li>;
      },
      input: ({ checked }) => <input type="checkbox" checked={!!checked} disabled={pending}
        onChange={e => {
          const step = Number(e.currentTarget.closest('li')?.dataset.step);
          if (step) void toggle(step, e.currentTarget.checked);
        }} />,
    }}>{body}</ReactMarkdown>
  </div>;
}
