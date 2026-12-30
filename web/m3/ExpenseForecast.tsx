import { useState } from 'react';
import type { ExpenseForecast as Forecast, ForecastBucket, ForecastDays } from '../../shared/upcoming-expense-forecast.ts';
import { useRequest } from '../api.ts';
import { Money, Status } from '../widgets.tsx';

export function ExpenseForecast({ revision }: { revision: number }) {
  const [days, setDays] = useState<ForecastDays>(30);
  const result = useRequest<Forecast>('/expense-forecast?days=' + days, revision);
  return <>
    <div className="page-heading"><div><h1>Upcoming expenses</h1>
      <p>Planning estimates from active planned payments and monthly reminders. These amounts are separate from your ledger and balances.</p>
    </div>
      <label className="month-select"><span>Forecast period (IST)</span>
        <select value={days} onChange={event => {
          const value = event.target.value;
          setDays(value === '90' ? 90 : value === '60' ? 60 : 30);
        }}>
          <option value={30}>30 days</option><option value={60}>60 days</option><option value={90}>90 days</option>
        </select>
      </label>
    </div>
    {!result.data ? <Status error={result.error} retry={result.retry} pending="Loading upcoming expenses…" /> : <>
      <p>From <time dateTime={result.data.asOfDate}>{result.data.asOfDate}</time> through{' '}
        <time dateTime={result.data.throughDate}>{result.data.throughDate}</time> (IST), including both dates.</p>
      <ForecastSection title="Upcoming" bucket={result.data.upcoming} empty="No upcoming expenses in this period." />
      <ForecastSection title="Overdue" bucket={result.data.overdue} empty="No overdue expenses." />
    </>}
    <aside className="panel" aria-label="Forecast assumptions">
      <p>Monthly estimates keep the reminder’s original day, or use the last day of a shorter month. An overdue series shows only its next unresolved occurrence. Later dates are left out until you complete it.</p>
      <p>Completed or cancelled plans and archived reminders are excluded. This view does not schedule or make payments.</p>
    </aside>
  </>;
}

function ForecastSection({ title, bucket, empty }: { title: string; bucket: ForecastBucket; empty: string }) {
  return <section className="panel field-stack" aria-label={title}>
    <h2>{title} <Money value={bucket.totalPaise} /></h2>
    {!bucket.dates.length && <p>{empty}</p>}
    {bucket.dates.map(group => <div className="field-stack" key={group.dueDate}>
      <h3><time dateTime={group.dueDate}>{group.dueDate}</time> <Money value={group.totalPaise} /></h3>
      <ul>{group.items.map(item => <li key={item.source + ':' + item.id}>
        {item.title} · {item.source === 'planned' ? 'Planned payment'
          : title === 'Overdue' ? 'Monthly reminder' : 'Projected monthly reminder'} · <Money value={item.amountPaise} />
      </li>)}</ul>
    </div>)}
  </section>;
}
