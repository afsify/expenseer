export type ForecastDays = 30 | 60 | 90;
export type ForecastSource = 'planned' | 'recurring';
export type ForecastItem = { id: string; title: string; source: ForecastSource; amountPaise: string };
export type ForecastBucket = {
  totalPaise: string;
  dates: { dueDate: string; totalPaise: string; items: ForecastItem[] }[];
};
export type ExpenseForecast = {
  days: ForecastDays; asOfDate: string; throughDate: string; overdue: ForecastBucket; upcoming: ForecastBucket;
};
