import { TIME_ZONE } from './money.ts';

export type PaymentStatus = 'planned' | 'completed' | 'cancelled';
export type PlannedPayment = {
  id: string; title: string; amountPaise: string; dueDate: string; note: string;
  status: PaymentStatus; version: number;
};

const istDate = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });

export function indiaCalendarDate(at = new Date()) {
  const parts = istDate.formatToParts(at);
  return ['year', 'month', 'day'].map(part => parts.find(value => value.type === part)?.value).join('-');
}

export function paymentStatusLabel(payment: Pick<PlannedPayment, 'status' | 'dueDate'>, today: string) {
  if (payment.status === 'completed') return 'Completed';
  if (payment.status === 'cancelled') return 'Cancelled';
  return payment.dueDate < today ? 'Overdue' : 'Planned';
}
