import { useState } from 'react';
import { ArrowRight, Check } from 'lucide-react';
import type { FormData } from './markdown';

/** The server recognises submitted answers by this first line. */
const PREFIX = 'My answers:';

/** Questions with options to tap and one Submit button, like a small form inside the chat. */
export function AskCard({ form, open, onSubmit }: { form: FormData; open: boolean; onSubmit: (text: string) => void }) {
  const [picked, setPicked] = useState<string[][]>(() => form.questions.map(() => []));
  const [own, setOwn] = useState<string[]>(() => form.questions.map(() => ''));
  const answer = (i: number) => [...picked[i]!, own[i]!.trim()].filter(Boolean);
  const done = form.questions.filter((_, i) => answer(i).length).length;

  const tap = (i: number, option: string) => {
    const multiple = form.questions[i]!.multiple;
    setPicked((all) => all.map((p, n) => (n !== i ? p : p.includes(option) ? p.filter((o) => o !== option) : multiple ? [...p, option] : [option])));
    if (!multiple) setOwn((all) => all.map((t, n) => (n === i ? '' : t)));
  };
  const type = (i: number, text: string) => {
    setOwn((all) => all.map((t, n) => (n === i ? text : t)));
    if (text && !form.questions[i]!.multiple) setPicked((all) => all.map((p, n) => (n === i ? [] : p)));
  };
  const submit = () => onSubmit(`${PREFIX}\n${form.questions.map((q, i) => `${q.question} ${answer(i).join(', ') || 'You decide'}`).join('\n')}`);

  return (
    <form
      className={`ask ${open ? '' : 'closed'}`}
      onSubmit={(e) => {
        e.preventDefault();
        if (open && done) submit();
      }}
    >
      {form.questions.map((q, i) => (
        <fieldset key={i} disabled={!open}>
          <legend>{q.question}</legend>
          {q.multiple && <small>Choose one or more</small>}
          <div className="ask-options">
            {q.options.map((o) => {
              const on = picked[i]!.includes(o);
              return (
                <button key={o} type="button" role={q.multiple ? 'checkbox' : 'radio'} aria-checked={on} className={on ? 'on' : ''} onClick={() => tap(i, o)}>
                  <i className={q.multiple ? 'box' : ''}>{on && <Check size={13} strokeWidth={3} />}</i>
                  <span>{o}</span>
                </button>
              );
            })}
          </div>
          {open && <input value={own[i]} maxLength={300} placeholder="Or type your own answer" aria-label={`Your own answer: ${q.question}`} onChange={(e) => type(i, e.target.value)} />}
        </fieldset>
      ))}
      {open && (
        <div className="ask-actions">
          <button type="button" className="ask-skip" onClick={() => onSubmit(`${PREFIX}\nYou decide everything.`)}>
            You decide
          </button>
          <button type="submit" className="ask-submit" disabled={!done}>
            Submit{form.questions.length > 1 ? ` (${done}/${form.questions.length})` : ''} <ArrowRight size={17} />
          </button>
        </div>
      )}
    </form>
  );
}
