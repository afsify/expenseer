export type TransactionLabel = { id: string; name: string; attached: boolean };
export type TransactionLabels = { version: number; voided: boolean; labels: TransactionLabel[] };

export const labelLimits = { name: 40, workspace: 100, transaction: 20 } as const;
