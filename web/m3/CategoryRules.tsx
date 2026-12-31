import { useState } from 'react';
import type { FormEvent } from 'react';
import type { CategoryRule } from '../../shared/category-rules.ts';
import type { Category, Direction } from '../../shared/contracts.ts';
import { useRequest, useSubmission } from '../api.ts';
import { Status } from '../widgets.tsx';

export function CategoryRules({ csrf, revision }: { csrf: string; revision: number }) {
  const rules = useRequest<{ items: CategoryRule[] }>('/category-rules', revision);
  const categories = useRequest<{ items: Category[] }>('/categories', revision);
  const write = useSubmission(csrf);
  if (!rules.data || !categories.data) return <Status error={rules.error ?? categories.error}
    retry={() => { rules.retry(); categories.retry(); }} pending="Loading category rules…" />;
  const active = categories.data.items.filter(category => !category.archivedAt);
  function save(event: FormEvent<HTMLFormElement>, kind: Direction, rule?: CategoryRule) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const values = { name: data.get('name'), needle: data.get('needle'), categoryId: data.get('categoryId'), kind };
    if (rule) void write.submit('/category-rules/' + rule.id, 'PATCH', { ...values, action: 'edit', version: rule.version }, rules.retry);
    else void write.submit('/category-rules', 'POST', values, rules.retry);
  }
  return <section className="panel field-stack" aria-label="Category suggestion rules">
    <h2>Category suggestion rules</h2>
    <p>Match literal text in draft notes. Suggestions only change a category when you choose to use them.</p>
    {write.error && <p role="alert">{write.error}</p>}
    {rules.data.items.map(rule => <article key={rule.id + ':' + rule.version}>
      <RuleForm rule={rule} active={active} busy={write.busy} save={save} />
      <form onSubmit={event => {
        event.preventDefault();
        void write.submit('/category-rules/' + rule.id, 'PATCH',
          { action: 'remove', confirm: true, version: rule.version }, rules.retry);
      }}><label><input type="checkbox" required /> Confirm removal</label>
        <button className="button secondary" disabled={write.busy}>Remove rule</button>
      </form>
    </article>)}
    {rules.data.items.length < 10 ? <RuleForm active={active} busy={write.busy} save={save} /> : <p>Rule limit reached (10).</p>}
  </section>;
}

function RuleForm({ rule, active, busy, save }: {
  rule?: CategoryRule; active: Category[]; busy: boolean;
  save: (event: FormEvent<HTMLFormElement>, kind: Direction, rule?: CategoryRule) => void;
}) {
  const [kind, setKind] = useState<Direction>(rule?.kind ?? 'expense');
  const options = active.filter(category => category.kind === kind);
  const selected = options.some(category => category.id === rule?.categoryId) ? rule?.categoryId : '';
  return <form onSubmit={event => save(event, kind, rule)}><fieldset className="field-stack" disabled={busy}>
    <legend>{rule ? 'Edit ' + rule.name : 'New category rule'}</legend>
    <label>Name<input name="name" defaultValue={rule?.name} required maxLength={60} /></label>
    <label>Notes contain<input name="needle" defaultValue={rule?.needle} required maxLength={120} /></label>
    <label>Type<select value={kind} onChange={event => setKind(event.target.value === 'income' ? 'income' : 'expense')}>
      <option value="expense">Expense</option><option value="income">Income</option></select></label>
    <label>Category<select key={kind} name="categoryId" defaultValue={selected} required>
      <option value="" disabled>Choose an active category</option>
      {options.map(category => <option key={category.id} value={category.id}>{category.name}</option>)}</select></label>
    {rule && !selected && <p>Choose a current category to update this rule.</p>}
    <button className="button primary" disabled={!options.length}>{rule ? 'Save rule' : 'Add rule'}</button>
  </fieldset></form>;
}
