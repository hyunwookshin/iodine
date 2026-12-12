import { useId, useState } from 'react';
import './PlanningQuestions.css';

type Question = { question: string; options: string[] };
const nonempty = (s: unknown) => typeof s === 'string' && s.trim().length > 0;

export function parseQuestions(text: string) {
  // A complete JSON array at the end of a reply needs no closing fence.
  const match = /```planning-questions\s*(\[[\s\S]*?\])\s*(?:```|$)/.exec(text);
  if (!match) return null;
  try {
    const items = JSON.parse(match[1]);
    if (Array.isArray(items) && items.length > 0 && items.length <= 6 && items.every(q =>
      nonempty(q?.question) && Array.isArray(q.options) && q.options.length >= 2 &&
      q.options.length <= 5 && q.options.every(nonempty) && new Set(q.options).size === q.options.length
    )) return {
      questions: items as Question[],
      before: text.slice(0, match.index).trimEnd(),
      after: text.slice(match.index + match[0].length).trimStart(),
    };
  } catch { /* Leave malformed blocks visible as markdown. */ }
  return null;
}

export function PlanningQuestions({ questions, active, onSend }: {
  questions: Question[]; active: boolean; onSend?: (reply: string) => void;
}) {
  const group = useId();
  const [step, setStep] = useState(0);
  const [sent, setSent] = useState(false);
  const [answers, setAnswers] = useState(() => questions.map(() => ({ choice: -1, text: '' })));
  const update = (patch: Partial<typeof answers[number]>) =>
    setAnswers(prev => prev.map((a, i) => i === step ? { ...a, ...patch } : a));
  const values = questions.map(({ options }, i) => answers[i].choice === options.length
    ? answers[i].text.trim() : options[answers[i].choice] ?? '');
  const current = questions[step];
  const last = step === questions.length - 1;
  if (!active || sent) return <details className="plan-quiz"><summary>Planning questions ({questions.length})</summary>
    <ol>{questions.map((q, i) => <li key={i}>{q.question}</li>)}</ol></details>;

  function confirm() {
    if (!onSend || sent || !values.every(nonempty)) return;
    setSent(true);
    onSend('Planning answers:\n\n' + questions.map((q, i) => `${i + 1}. ${q.question}\n   ${values[i]}`).join('\n\n'));
  }

  return <section className="plan-quiz" aria-label="Planning questions">
    <header aria-live="polite">{current ? `Question ${step + 1} of ${questions.length}` : 'Review your answers'}</header>
    {current ? <fieldset key={step}>
      <legend>{current.question}</legend>
      {[...current.options, 'Other — write your own'].map((option, choice) =>
        <label key={choice}><input type="radio" name={group} checked={answers[step].choice === choice}
          onChange={() => update({ choice })} />{option}</label>)}
      {answers[step].choice === current.options.length && <textarea autoFocus rows={3} aria-label="Your answer"
        placeholder="Write your answer…" value={answers[step].text} onChange={e => update({ text: e.target.value })} />}
    </fieldset> : questions.map((q, i) => <article key={i}>
      <button type="button" onClick={() => setStep(i)} aria-label={`Edit answer ${i + 1}`}>Edit</button>
      <strong>{q.question}</strong><div>{values[i]}</div>
    </article>)}
    <footer>
      <button type="button" disabled={!step} onClick={() => setStep(step - 1)}>Back</button>
      {current ? <button type="button" disabled={!values[step]} onClick={() => setStep(step + 1)}>{last ? 'Review' : 'Next'}</button>
        : <button type="button" disabled={!onSend || !values.every(nonempty)} onClick={confirm}>Confirm &amp; send</button>}
    </footer>
  </section>;
}
