import { existsSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import type { Pool, PoolClient } from 'pg';
import { CURRENCY, LOCALE, TIME_ZONE, currentIndiaMonth } from '../shared/money.ts';
import { consumeToken, login, logout, register, requestReset, sessionFor } from './auth.ts';
import type { Session } from './auth.ts';
import { check, HttpError } from './error.ts';
import { dashboard, createTransaction, history, transaction, updateTransaction, voidTransaction } from './ledger.ts';
import { migrationHealth } from './migration-readiness.ts';
import { account, accounts, categories, createAccount, createCategory, runCommand, updateAccount, updateCategory } from './model.ts';
import type { Scope } from './model.ts';
import { fixedWindow, matchesToken, readSessionCookie } from './security.ts';
import * as schema from './validation.ts';
import { runCsvImportCommand } from './m2/csv-command.ts';
import { loadBoundedImportSnapshot } from './m2/csv-snapshot.ts';
import { previewCsvImport } from './m2/csv-preview.ts';
import { readCategoryReport } from './m2/category-query.ts';
import { readReportingExclusion, reportingExclusionInput, setReportingExclusion } from './m2/reporting-exclusions.ts';
import { readStatementComparison } from './m2/reconciliation-query.ts';
import { readPersonalCsv } from './m2/personal-export.ts';
import { personalXlsxMime, readPersonalXlsx } from './m3/personal-xlsx.ts';
import { assignmentInput, createLabel, labelInput, readTransactionLabels, setTransactionLabel } from './m2/labels.ts';
import { budgetInput, budgetQuery, readBudgets, saveBudget } from './m3/budgets.ts';
import { archiveGoal, createGoal, goalArchive, goalEdit, goalInput, readGoals, updateGoal } from './m3/goals.ts';
import { closePlannedPayment, createPlannedPayment, plannedPaymentClose, plannedPaymentEdit,
  plannedPaymentInput, readPlannedPayments, updatePlannedPayment } from './m3/planned-payments.ts';
import { archiveReminder, completeReminder, createReminder, readReminders, reminderArchive,
  reminderComplete, reminderInput } from './m3/recurring-reminders.ts';
import { archiveTemplate, createTemplate, readTemplateDraft, readTemplates, templateArchive,
  templateInput } from './m3/transaction-templates.ts';
import { forecastQuery, readExpenseForecast } from './m3/upcoming-expense-forecast.ts';
import { changeSavedFilter, createSavedFilter, readSavedFilterForApply, readSavedFilters,
  savedFilterChange, savedFilterCreate } from './m3/saved-history-filters.ts';
import { categoryRuleChange, categoryRuleInput, changeCategoryRule, createCategoryRule, readCategoryRules } from './m3/category-rules.ts';
import { bulkExpenseInput, reassignExpenseCategory } from './m3/bulk-expense-category.ts';

import { formatSplitHistoryCsv, readSplitHistoryExport } from './m3/expense-category-split-export.ts';
import { cloneFixtureTransaction, fixtureCloneInput } from './m3/expense-category-split-clone.ts';
import { expenseCategorySplitService } from './m3/expense-category-split-service.ts';
import { expenseSplitStorageInput } from './m3/expense-category-split-storage.ts';
import { foreignAccountDrafts, foreignAccountDraftBody } from './m4/foreign-account-drafts.ts';
import { foreignTransferDrafts, foreignTransferDraftBody } from './m4/foreign-transfer-drafts.ts';
import { foreignCurrencyAccounts, foreignCurrencyAccountBody } from './m4/foreign-currency-accounts.ts';
import { personalCurrencyExportContract, personalCurrencyExportMime, readPersonalCurrencyJson } from './m4/personal-currency-export.ts';
import { foreignCurrencyTransferRecords, foreignCurrencyTransferBody, foreignCurrencyQuoteBody, personalCurrencyV3Contract } from './m4/foreign-currency-transfers.ts';

import { manualDebtFixture, manualDebtOpeningBody, manualDebtRepaymentBody } from './m4/manual-debt-fixture.ts';

import { manualCardFixture, manualCardStatementBody, manualCardCreditBody } from './m4/manual-card-fixture.ts';
import { manualInvestmentFixture, manualInvestmentHoldingBody, manualInvestmentValuationBody, manualInvestmentAsOfQuery } from './m4/manual-investment-fixture.ts';

type Options = { pool: Pool; origin: string; localTest: boolean; staticDirectory?: string; hostedIngressToken?: string;
  enableCsvImport?: boolean; enableCategoryReports?: boolean; enableReconciliation?: boolean; enablePersonalCsv?: boolean;
  enableLabels?: boolean; enableBudgets?: boolean; enableGoals?: boolean; enablePlannedPayments?: boolean; enableRecurringReminders?: boolean; enableTransactionTemplates?: boolean; enableExpenseForecast?: boolean; enableSavedHistoryFilters?: boolean; enableCategoryRules?: boolean; enableBulkExpenseCategory?: boolean; enableReportingExclusions?: boolean; expenseSplitFixture?: 'synthetic-only'; foreignAccountDraftFixture?: 'synthetic-only'; foreignTransferDraftFixture?: 'synthetic-only'; realCurrencyReleaseFixture?: 'synthetic-only'; realCurrencyTransferReleaseFixture?: 'synthetic-only'; manualDebtFixtureMode?: 'synthetic-only'; manualInvestmentFixtureMode?: 'synthetic-only'; manualCardFixtureMode?: 'synthetic-only' };
type State = { session?: Session; token?: string; scope?: Scope };
type Res = Response<unknown, State>;
const unsafe = (method: string) => !['GET', 'HEAD', 'OPTIONS'].includes(method);
export function createApp({ pool, origin, localTest, staticDirectory, hostedIngressToken,
  enableCsvImport = false, enableCategoryReports = false, enableReconciliation = false, enablePersonalCsv = false,
  enableLabels = false, enableBudgets = false, enableGoals = false, enablePlannedPayments = false, enableRecurringReminders = false, enableTransactionTemplates = false, enableExpenseForecast = false, enableSavedHistoryFilters = false, enableCategoryRules = false, enableBulkExpenseCategory = false, enableReportingExclusions = false, expenseSplitFixture, foreignAccountDraftFixture, foreignTransferDraftFixture, realCurrencyReleaseFixture, realCurrencyTransferReleaseFixture, manualDebtFixtureMode, manualInvestmentFixtureMode, manualCardFixtureMode }: Options) {
  const app = express();
  const api = express.Router();
  const auth = express.Router();
  const privateApi = express.Router();
  const requiredHost = new URL(origin).host;
  const hosted = hostedIngressToken !== undefined;
  const protectFixtureSplits = !hosted && localTest === true && expenseSplitFixture === 'synthetic-only' && new URL(origin).hostname === '127.0.0.1';
  // Only the dedicated disposable CI starter supplies this explicit option.
  const m4DraftEnabled = !hosted && localTest === true && foreignAccountDraftFixture === 'synthetic-only'
    && origin === 'http://127.0.0.1:4173'
    && ['refs/heads/m4-foreign-account-ui-qualification', 'refs/heads/m4-foreign-transfer-ui-qualification'].includes(process.env.GITHUB_REF ?? '')
    && process.env.EXPENSEER_CI_M4_FOREIGN_DRAFT_UI === '1';
  const m4Drafts = m4DraftEnabled ? foreignAccountDrafts(pool) : null;
  const m4Transfers = m4Drafts && foreignTransferDraftFixture === 'synthetic-only'
    && process.env.GITHUB_REF === 'refs/heads/m4-foreign-transfer-ui-qualification'
    && process.env.EXPENSEER_CI_M4_FOREIGN_TRANSFER_UI === '1' ? foreignTransferDrafts(pool) : null;
  // No normal startup/configuration caller. Actual ISO-code model and export
  // can be reached only by the explicit disposable CI rehearsal.
  const m4Release = !hosted && localTest === true && realCurrencyReleaseFixture === 'synthetic-only'
    && origin === 'http://127.0.0.1:4173'
    && process.env.CI === 'true' && process.env.GITHUB_ACTIONS === 'true'
    && process.env.GITHUB_REF_TYPE === 'branch'
    && ['refs/heads/m4-real-currency-api-qualification','refs/heads/m4-real-currency-ui-qualification','refs/heads/m4-real-currency-transfer-api-qualification','refs/heads/m4-real-currency-transfer-ui-qualification','refs/heads/m4-real-currency-v3-admission-qualification','refs/heads/m4-currency-ledger-admission-qualification'].includes(process.env.GITHUB_REF ?? '')
    && process.env.EXPENSEER_CI_M4_REAL_CURRENCY_API === '1'
    ? { enabled: true, exportContract: personalCurrencyExportContract } : null;
  const realAccounts = m4Release ? foreignCurrencyAccounts(pool, m4Release) : null;
  const m4TransferRelease = m4Release && realCurrencyTransferReleaseFixture === 'synthetic-only'
    && ['refs/heads/m4-real-currency-transfer-api-qualification','refs/heads/m4-real-currency-transfer-ui-qualification','refs/heads/m4-real-currency-v3-admission-qualification','refs/heads/m4-currency-ledger-admission-qualification'].includes(process.env.GITHUB_REF ?? '')
    && process.env.EXPENSEER_CI_M4_REAL_TRANSFER_API === '1'
    ? { enabled: true, exportContract: personalCurrencyV3Contract } : null;
  const realTransfers = m4TransferRelease ? foreignCurrencyTransferRecords(pool, m4TransferRelease) : null;
  const v3AccountAdmission = m4TransferRelease && ['refs/heads/m4-real-currency-v3-admission-qualification','refs/heads/m4-currency-ledger-admission-qualification'].includes(process.env.GITHUB_REF ?? '')
    && process.env.EXPENSEER_CI_M4_V3_ACCOUNT_ADMISSION === '1' ? foreignCurrencyAccounts(pool,m4TransferRelease) : null;
  async function realCurrencyFixtureIdentity(req: Request, owner: Scope): Promise<boolean> {
    if (!realAccounts || req.socket.remoteAddress !== '127.0.0.1') return false;
    const identity = await pool.query(`SELECT 1 FROM public.users u JOIN pg_catalog.pg_roles r ON r.rolname=current_user
      WHERE u.id=$1 AND right(u.email,13)='@example.test'
      AND current_database()='expenseer_test' AND current_user='expenseer_test'
      AND current_user=session_user AND inet_server_addr()=inet '127.0.0.1' AND inet_server_port()=55432
      AND NOT r.rolsuper AND NOT r.rolbypassrls AND NOT r.rolcreatedb AND NOT r.rolcreaterole`, [owner.userId]);
    return identity.rowCount === 1;
  }
  // Explicit fixture API qualification only; ordinary start/config has no caller.
  const debtFixture = !hosted && localTest===true && manualDebtFixtureMode==='synthetic-only'
    && origin==='http://127.0.0.1:4173' && process.env.CI==='true' && process.env.GITHUB_ACTIONS==='true'
    && process.env.GITHUB_REF_TYPE==='branch' && ['refs/heads/m4-manual-debt-api-qualification','refs/heads/m4-manual-debt-ui-qualification'].includes(process.env.GITHUB_REF??'')
    && process.env.EXPENSEER_CI_M4_DEBT_FIXTURE==='1' && process.env.EXPENSEER_CI_M4_DEBT_API==='1'
    && process.platform==='linux' && process.getuid?.()!==0 ? manualDebtFixture(pool) : null;
  const investmentFixture = !hosted && localTest===true && manualInvestmentFixtureMode==='synthetic-only'
    && origin==='http://127.0.0.1:4173' && process.env.CI==='true' && process.env.GITHUB_ACTIONS==='true'
    && process.env.GITHUB_REF_TYPE==='branch' && ['refs/heads/m4-manual-investment-api-qualification','refs/heads/m4-manual-investment-ui-qualification'].includes(process.env.GITHUB_REF??'')
    && process.env.EXPENSEER_CI_M4_INVESTMENT_FIXTURE==='1' && process.env.EXPENSEER_CI_M4_INVESTMENT_API==='1'
    && process.platform==='linux' && process.getuid?.()!==0 ? manualInvestmentFixture(pool) : null;
  const cardFixture = !hosted && localTest===true && manualCardFixtureMode==='synthetic-only'
    && origin==='http://127.0.0.1:4173' && process.env.CI==='true' && process.env.GITHUB_ACTIONS==='true'
    && process.env.GITHUB_REF_TYPE==='branch' && ['refs/heads/m4-manual-card-statement-api-qualification','refs/heads/m4-manual-card-statement-ui-qualification'].includes(process.env.GITHUB_REF??'')
    && process.env.EXPENSEER_CI_M4_CARD_FIXTURE==='1' && process.env.EXPENSEER_CI_M4_CARD_API==='1'
    && (process.env.GITHUB_REF!=='refs/heads/m4-manual-card-statement-ui-qualification'||process.env.EXPENSEER_CI_M4_CARD_UI==='1')
    && process.platform==='linux' && process.getuid?.()!==0 ? manualCardFixture(pool) : null;
  const forecastEnabled = !hosted && localTest && enableExpenseForecast && enablePlannedPayments && enableRecurringReminders;
  const cookieOptions = { httpOnly: true, sameSite: 'strict' as const, path: '/api/v1', secure: hosted };
  const apiRate = fixedWindow(300, 60_000);
  const authRate = fixedWindow(36, 60_000);
  const principalRate = fixedWindow(12, 60_000);
  app.disable('x-powered-by');
  app.disable('etag');

  app.use((req, res, next) => {
    res.set({
      'Cache-Control': 'no-store',
      Pragma: 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    });
    if (req.headers.host !== requiredHost) {
      return next(new HttpError(400, 'invalid_host',
        hosted ? 'Use the configured Expenseer URL.' : 'Use the configured local Expenseer URL.'));
    }
    if (hostedIngressToken !== undefined && (req.socket.remoteAddress !== '127.0.0.1'
        || req.get('X-Forwarded-Proto') !== 'https'
        || !matchesToken(req.get('X-Expenseer-Ingress'), hostedIngressToken))) {
      return next(new HttpError(403, 'ingress_denied', 'Expenseer preview ingress is required.'));
    }
    next();
  });

  api.use((req, res, next) => {
    const ip = req.socket.remoteAddress ?? 'local';
    if (!apiRate(ip)) {
      res.set('Retry-After', '60');
      return next(new HttpError(429, 'rate_limited', 'Too many requests. Try again in a minute.'));
    }
    if (unsafe(req.method) && (req.get('Origin') !== origin || req.get('Sec-Fetch-Site') === 'cross-site')) {
      return next(new HttpError(403, 'origin_denied', 'Open Expenseer from its local URL to continue.'));
    }
    if (unsafe(req.method) && !req.is('application/json')) {
      return next(new HttpError(415, 'unsupported_media_type', 'Send a JSON request.'));
    }
    next();
  });
  api.use(express.json({ limit: '16kb' }));
  api.get('/health', async (_req, res) => {
    const health = await migrationHealth(sql => pool.query<{ name: string }>(sql));
    res.status(health.status).json(health.body);
  });

  auth.use((req, res, next) => {
    if (unsafe(req.method) && req.path !== '/logout' && !authRate(req.socket.remoteAddress ?? 'local')) {
      res.set('Retry-After', '60');
      return next(new HttpError(429, 'rate_limited', 'Too many authentication attempts. Try again in a minute.'));
    }
    next();
  });

  function limitPrincipal(req: Request, res: Response, email: string) {
    if (!principalRate(req.path + '\n' + email)) {
      res.set('Retry-After', '60');
      throw new HttpError(429, 'rate_limited', 'Too many attempts. Try again in a minute.');
    }
  }

  async function authenticated(req: Request, res: Res, next: NextFunction) {
    const token = readSessionCookie(req.get('Cookie'));
    const session = token ? await sessionFor(pool, token, hosted) : undefined;
    if (!session || !token) throw new HttpError(401, 'sign_in_required', 'Sign in to continue.');
    if (unsafe(req.method) && !matchesToken(req.get('X-CSRF-Token'), session.csrfToken)) {
      throw new HttpError(403, 'csrf_denied', 'Refresh this page and try again.');
    }
    res.locals.session = session;
    res.locals.token = token;
    next();
  }

  function requireLocalMode() {
    if (hosted || !localTest) throw new HttpError(404, 'not_found', 'This route is unavailable.');
  }

  function requireLocalEnrollment() {
    if (hosted) throw new HttpError(404, 'not_found', 'This route is unavailable.');
  }

  auth.get('/local-mode', (_req, res) => {
    res.json({ syntheticCodes: !hosted && localTest });
  });

  auth.post('/register', async (req, res) => {
    requireLocalEnrollment();
    const input = check(schema.registration, req.body);
    limitPrincipal(req, res, input.email);
    res.status(202).json({ accepted: true, ...await register(pool, input, localTest) });
  });

  auth.post('/verify', async (req, res) => {
    requireLocalMode();
    const { token } = check(schema.verification, req.body);
    await consumeToken(pool, 'verify', token);
    res.json({ verified: true });
  });

  auth.post('/login', async (req, res) => {
    const input = check(schema.loginInput, req.body);
    limitPrincipal(req, res, input.email);
    if (hosted && !input.email.endsWith('@example.test')) {
      throw new HttpError(401, 'invalid_credentials', 'Check the email and password.');
    }
    const token = await login(pool, input.email, input.password, readSessionCookie(req.get('Cookie')));
    res.cookie('expenseer_session', token, { ...cookieOptions, maxAge: 8 * 60 * 60 * 1000 });
    res.json({ signedIn: true });
  });

  auth.post('/reset-request', async (req, res) => {
    requireLocalEnrollment();
    const { email } = check(schema.emailInput, req.body);
    limitPrincipal(req, res, email);
    res.status(202).json({ accepted: true, ...await requestReset(pool, email, localTest) });
  });

  auth.post('/reset', async (req, res) => {
    requireLocalMode();
    const { token, password } = check(schema.passwordReset, req.body);
    await consumeToken(pool, 'reset', token, password);
    res.json({ reset: true });
  });

  auth.get('/me', authenticated, async (req, res: Res) => {
    const { name, workspaceId, workspaceName, plan, showArchivedAccounts, csrfToken, isAdmin, userId } = res.locals.session!;
    const realCurrencyOwner = realAccounts && workspaceId && !isAdmin && plan === 'free'
      && await realCurrencyFixtureIdentity(req, { workspaceId, userId })
      && await realAccounts.available({ workspaceId, userId });
    const realTransferOwner = realCurrencyOwner && realTransfers && workspaceId
      && await realTransfers.available({ workspaceId, userId });
    const debtFixtureOwner = debtFixture && req.socket.remoteAddress==='127.0.0.1' && workspaceId && !isAdmin && plan==='free'
      ? await debtFixture.status({workspaceId,userId}) : null;
    const investmentFixtureOwner=investmentFixture&&req.socket.remoteAddress==='127.0.0.1'&&workspaceId&&!isAdmin&&plan==='free'
      ?await investmentFixture.status({workspaceId,userId}):null;
    const cardFixtureOwner=cardFixture&&req.socket.remoteAddress==='127.0.0.1'&&workspaceId&&!isAdmin&&plan==='free'
      ?await cardFixture.status({workspaceId,userId}):null;
    const features = {
      ...(cardFixtureOwner?.available?{manualCardFixture:true}:{}),
      ...(cardFixtureOwner?.hasRecords?{manualCardFixtureRecords:true}:{}),
      ...(investmentFixtureOwner?.available?{manualInvestmentFixture:true}:{}),
      ...(investmentFixtureOwner?.hasRecords?{manualInvestmentFixtureRecords:true}:{}),
      ...(debtFixtureOwner ? {manualDebtFixture:true} : {}),
      ...(debtFixtureOwner?.hasRecords ? {manualDebtFixtureRecords:true} : {}),
      // The previous Settings UI speaks v2 only. The separate v3 marker is
      // available to future UI; do not advertise an incomplete legacy download.
      ...(realCurrencyOwner && !realTransferOwner ? { realCurrencyAccounts: true } : {}),
      ...(realTransferOwner ? { realCurrencyTransferRecords: true, realCurrencyExportV3: true } : {}),
      ...(realTransferOwner && v3AccountAdmission ? { realCurrencyAccountAdmissionV3:true } : {}),
      ...(!hosted && enableReconciliation && workspaceId && !isAdmin && plan === 'free' ? { reconciliation: true } : {}),
      ...(m4Transfers && req.socket.remoteAddress === '127.0.0.1' && workspaceId && !isAdmin && plan === 'free' ? { foreignTransferDrafts: true } : {}),
      ...(m4Drafts && req.socket.remoteAddress === '127.0.0.1' && workspaceId && !isAdmin && plan === 'free' ? { foreignAccountDrafts: true } : {}),
      ...(!hosted && enablePersonalCsv && workspaceId && !isAdmin && plan === 'free' && !realTransferOwner && !debtFixtureOwner?.hasRecords && !investmentFixtureOwner?.legacyUnavailable && !cardFixtureOwner?.legacyUnavailable ? { personalCsv: true } : {}),
      ...(protectFixtureSplits && req.socket.remoteAddress === '127.0.0.1' && workspaceId && !isAdmin && plan === 'free' && !realTransferOwner && !debtFixtureOwner?.hasRecords && !investmentFixtureOwner?.legacyUnavailable && !cardFixtureOwner?.legacyUnavailable ? { personalXlsx: true } : {}),
      ...(!hosted && enableLabels && workspaceId && !isAdmin && plan === 'free' ? { labels: true } : {}),
      ...(!hosted && enableBudgets && workspaceId && !isAdmin && plan === 'free' ? { budgets: true } : {}),
      ...(!hosted && localTest && enableGoals && workspaceId && !isAdmin && plan === 'free' ? { goals: true } : {}),
      ...(!hosted && localTest && enablePlannedPayments && workspaceId && !isAdmin && plan === 'free' ? { plannedPayments: true } : {}),
      ...(!hosted && localTest && enableRecurringReminders && workspaceId && !isAdmin && plan === 'free' ? { recurringReminders: true } : {}),
      ...(!hosted && localTest && enableTransactionTemplates && workspaceId && !isAdmin && plan === 'free' ? { transactionTemplates: true } : {}),
      ...(forecastEnabled && workspaceId && !isAdmin && plan === 'free' ? { expenseForecast: true } : {}),
      ...(!hosted && localTest && enableSavedHistoryFilters && workspaceId && !isAdmin && plan === 'free' ? { savedHistoryFilters: true } : {}),
      ...(!hosted && localTest && enableCategoryRules && workspaceId && !isAdmin && plan === 'free' ? { categoryRules: true } : {}),
      ...(!hosted && localTest && enableReportingExclusions && workspaceId && !isAdmin && plan === 'free' ? { reportingExclusions: true } : {}),
      ...(!hosted && localTest && enableBulkExpenseCategory && workspaceId && !isAdmin && plan === 'free' ? { bulkExpenseCategory: true } : {}),
    };
    res.json({ name, workspaceName, plan, showArchivedAccounts, csrfToken, isAdmin,
      currency: CURRENCY, locale: LOCALE, timeZone: TIME_ZONE,
      ...(Object.keys(features).length ? { features } : {}),
    });
  });

  auth.post('/logout', authenticated, async (_req, res: Res) => {
    await logout(pool, res.locals.token!);
    res.clearCookie('expenseer_session', cookieOptions);
    res.json({ signedOut: true });
  });
  api.use('/auth', auth);

  api.get('/admin/overview', authenticated, async (_req, res: Res) => {
    if (!res.locals.session?.isAdmin) throw new HttpError(403, 'admin_required', 'Operational admin access is required.');
    const counts = (await pool.query(`SELECT (SELECT count(*)::text FROM users) AS users,
      (SELECT count(*)::text FROM users WHERE verified_at IS NOT NULL) AS "verifiedUsers",
      (SELECT count(*)::text FROM workspaces) AS workspaces,
      (SELECT count(*)::text FROM sessions WHERE expires_at > now()) AS "activeSessions"`)).rows[0];
    const plans = (await pool.query(`SELECT p.code, p.name, count(s.workspace_id)::text AS "activeSubscriptions"
      FROM plans p LEFT JOIN subscriptions s ON s.plan_code = p.code AND s.status = 'active'
      GROUP BY p.code, p.name ORDER BY p.code`)).rows;
    res.json({ counts, plans });
  });

  privateApi.use(authenticated, (_req, res: Res, next) => {
    const session = res.locals.session!;
    if (session.isAdmin || !session.workspaceId || session.plan !== 'free') {
      throw new HttpError(403, 'workspace_required', 'Personal workspace ownership is required.');
    }
    res.locals.scope = { workspaceId: session.workspaceId, userId: session.userId };
    next();
  });

  const scope = (res: Res) => res.locals.scope!;
  const id = (req: Request) => check(schema.identifier, req.params.id);
  function command<T>(req: Request, res: Res, operation: string, payload: unknown, execute: (client: PoolClient) => Promise<T>) {
    const key = check(schema.identifier, req.get('Idempotency-Key'));
    return runCommand(pool, { scope: scope(res), operation, key, payload }, execute);
  }

  if(cardFixture){
    const requireCardRequest=(req:Request)=>{
      if(req.socket.remoteAddress!=='127.0.0.1')throw new HttpError(404,'not_found','This API route is unavailable.');
      if(Object.keys(req.query).length)throw new HttpError(400,'invalid_input','No manual card statement fixture filters are supported.');
    };
    const requireRecordedDate=(date:string)=>{
      const parts=new Intl.DateTimeFormat('en-CA',{timeZone:TIME_ZONE,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date());
      const today=parts.find(p=>p.type==='year')!.value+'-'+parts.find(p=>p.type==='month')!.value+'-'+parts.find(p=>p.type==='day')!.value;
      if(date>today)throw new HttpError(400,'invalid_input','Statement closing and recorded credit dates cannot be in the future.');
    };
    privateApi.get('/fixture/manual-card-statements',async(req,res:Res)=>{
      requireCardRequest(req);res.json(await cardFixture.overview(scope(res)));
    });
    privateApi.post('/fixture/manual-card-statements',async(req,res:Res)=>{
      requireCardRequest(req);
      const input=check(manualCardStatementBody,req.body),key=check(schema.identifier,req.get('Idempotency-Key'));
      requireRecordedDate(input.periodEnd);
      res.status(201).json(await cardFixture.create(scope(res),{id:key,accountId:input.accountId,periodStart:input.periodStart,periodEnd:input.periodEnd,dueDate:input.dueDate,billedAmount:input.billedAmount,billedPrincipal:input.billedPrincipal,minimumDueAtIssue:input.minimumDueAtIssue}));
    });
    privateApi.post('/fixture/manual-card-credits',async(req,res:Res)=>{
      requireCardRequest(req);
      const input=check(manualCardCreditBody,req.body),key=check(schema.identifier,req.get('Idempotency-Key'));
      requireRecordedDate(input.creditedDate);
      res.status(201).json(await cardFixture.recordCredit(scope(res),{id:key,accountId:input.accountId,statementId:input.statementId,creditedDate:input.creditedDate,amountCredited:input.amountCredited}));
    });
    privateApi.get('/exports/manual-card-statement-fixture-v1.json',async(req,res:Res)=>{
      requireCardRequest(req);
      const body=await cardFixture.exportJson(scope(res));
      res.set({'Content-Type':'application/json','Content-Disposition':'attachment; filename="expenseer-manual-card-statement-fixture-v1.json"'}).send(body);
    });
  }

  if(investmentFixture){
    const requireInvestmentRequest=(req:Request,asOf=false)=>{
      if(req.socket.remoteAddress!=='127.0.0.1')throw new HttpError(404,'not_found','This API route is unavailable.');
      if(!asOf&&Object.keys(req.query).length)throw new HttpError(400,'invalid_input','No manual investment fixture filters are supported.');
    };
    privateApi.get('/fixture/manual-investments',async(req,res:Res)=>{
      requireInvestmentRequest(req);res.json(await investmentFixture.overview(scope(res)));
    });
    privateApi.get('/fixture/manual-investments/as-of',async(req,res:Res)=>{
      requireInvestmentRequest(req,true);
      const {asOf}=check(manualInvestmentAsOfQuery,req.query);
      res.json(await investmentFixture.asOf(scope(res),asOf));
    });
    privateApi.post('/fixture/manual-investments',async(req,res:Res)=>{
      requireInvestmentRequest(req);
      const input=check(manualInvestmentHoldingBody,req.body),key=check(schema.identifier,req.get('Idempotency-Key'));
      res.status(201).json(await investmentFixture.create(scope(res),{id:key,label:input.label,acquiredDate:input.acquiredDate,historicalCost:input.historicalCost}));
    });
    privateApi.post('/fixture/manual-investment-valuations',async(req,res:Res)=>{
      requireInvestmentRequest(req);
      const input=check(manualInvestmentValuationBody,req.body),key=check(schema.identifier,req.get('Idempotency-Key'));
      res.status(201).json(await investmentFixture.recordValue(scope(res),{id:key,holdingId:input.holdingId,date:input.date,recordedValue:input.recordedValue}));
    });
    privateApi.get('/exports/manual-investment-fixture-v1.json',async(req,res:Res)=>{
      requireInvestmentRequest(req);
      const body=await investmentFixture.exportJson(scope(res));
      res.set({'Content-Type':'application/json','Content-Disposition':'attachment; filename="expenseer-manual-investment-fixture-v1.json"'}).send(body);
    });
  }

  if (debtFixture) {
    const requireDebtRequest=(req:Request)=>{
      if(req.socket.remoteAddress!=='127.0.0.1') throw new HttpError(404,'not_found','This API route is unavailable.');
      if(Object.keys(req.query).length) throw new HttpError(400,'invalid_input','No manual debt fixture filters are supported.');
    };
    privateApi.get('/fixture/manual-debts',async(req,res:Res)=>{
      requireDebtRequest(req);
      res.json(await debtFixture.overview(scope(res)));
    });
    privateApi.post('/fixture/manual-debts',async(req,res:Res)=>{
      requireDebtRequest(req);
      const input=check(manualDebtOpeningBody,req.body),key=check(schema.identifier,req.get('Idempotency-Key'));
      res.status(201).json(await debtFixture.create(scope(res),{id:key,label:input.label,openingDate:input.openingDate,openingPrincipal:input.openingPrincipal}));
    });
    privateApi.post('/fixture/manual-debt-repayments',async(req,res:Res)=>{
      requireDebtRequest(req);
      const input=check(manualDebtRepaymentBody,req.body),key=check(schema.identifier,req.get('Idempotency-Key'));
      res.status(201).json(await debtFixture.repay(scope(res),{id:key,debtId:input.debtId,date:input.date,principal:input.principal,interestAndFees:input.interestAndFees}));
    });
    privateApi.get('/exports/manual-debt-fixture-v1.json',async(req,res:Res)=>{
      requireDebtRequest(req);
      const body=await debtFixture.exportJson(scope(res));
      res.set({'Content-Type':'application/json','Content-Disposition':'attachment; filename="expenseer-manual-debt-fixture-v1.json"'}).send(body);
    });
  }

  if (m4Release && realAccounts) {
    const requireRealCurrencyRequest = async (req: Request, res: Res) => {
      if (req.socket.remoteAddress !== '127.0.0.1') throw new HttpError(404, 'not_found', 'This API route is unavailable.');
      if (Object.keys(req.query).length) throw new HttpError(400, 'invalid_input', 'No currency account or export filters are supported.');
      if (!await realCurrencyFixtureIdentity(req, scope(res))) throw new HttpError(404, 'not_found', 'This API route is unavailable.');
    };
    privateApi.get('/foreign-accounts', async (req, res: Res) => {
      await requireRealCurrencyRequest(req, res);
      res.json({ items: await realAccounts.list(scope(res)), openingAccountsOnly: true });
    });
    privateApi.get('/foreign-accounts/:id', async (req, res: Res) => {
      await requireRealCurrencyRequest(req, res);
      res.json(await realAccounts.read(scope(res), id(req)));
    });
    privateApi.post('/foreign-accounts', async (req, res: Res) => {
      await requireRealCurrencyRequest(req, res);
      const input = check(foreignCurrencyAccountBody, req.body);
      const key = check(schema.identifier, req.get('Idempotency-Key'));
      res.status(201).json(await realAccounts.create(scope(res), { ...input, id: key }));
    });
    privateApi.get('/exports/personal-currency-v2.json', async (req, res: Res) => {
      await requireRealCurrencyRequest(req, res);
      const body = await readPersonalCurrencyJson(pool, scope(res), m4Release);
      res.set({ 'Content-Type': personalCurrencyExportMime,
        'Content-Disposition': 'attachment; filename="expenseer-personal-currency-v2.json"' }).send(body);
    });
    if(v3AccountAdmission){
      privateApi.post('/foreign-accounts-v3',async(req,res:Res)=>{
        await requireRealCurrencyRequest(req,res);
        const input=check(foreignCurrencyAccountBody,req.body);
        const key=check(schema.identifier,req.get('Idempotency-Key'));
        res.status(201).json(await v3AccountAdmission.create(scope(res),{...input,id:key}));
      });
    }
    if (realTransfers) {
      privateApi.get('/foreign-transfers', async (req, res: Res) => {
        await requireRealCurrencyRequest(req, res);
        res.json(await realTransfers.overview(scope(res)));
      });
      privateApi.get('/foreign-transfers/:id', async (req, res: Res) => {
        await requireRealCurrencyRequest(req, res);
        res.json(await realTransfers.read(scope(res), id(req)));
      });
      privateApi.post('/foreign-transfers/quote', async (req, res: Res) => {
        await requireRealCurrencyRequest(req, res);
        res.json(await realTransfers.quote(scope(res), check(foreignCurrencyQuoteBody, req.body)));
      });
      privateApi.post('/foreign-transfers', async (req, res: Res) => {
        await requireRealCurrencyRequest(req, res);
        const input = check(foreignCurrencyTransferBody, req.body);
        const key = check(schema.identifier, req.get('Idempotency-Key'));
        res.status(201).json(await realTransfers.record(scope(res), { ...input, id: key }));
      });
      privateApi.get('/exports/personal-currency-v3.json', async (req, res: Res) => {
        await requireRealCurrencyRequest(req, res);
        const body = await realTransfers.exportJson(scope(res));
        res.set({ 'Content-Type': personalCurrencyExportMime,
          'Content-Disposition': 'attachment; filename="expenseer-personal-currency-v3.json"' }).send(body);
      });
    }
  }

  if (m4Drafts) {
    const requireM4Loopback = (req: Request) => {
      if (req.socket.remoteAddress !== '127.0.0.1') throw new HttpError(404, 'not_found', 'This API route is unavailable.');
    };
    privateApi.get('/fixture/foreign-account-drafts', async (req, res: Res) => {
      requireM4Loopback(req);
      if (Object.keys(req.query).length) throw new HttpError(400, 'invalid_input', 'No draft filters are supported.');
      const owner = scope(res);
      const [items, currencies] = await Promise.all([m4Drafts.list(owner), m4Drafts.catalogue(owner)]);
      res.json({ draftOnly: true, items, currencies });
    });
    privateApi.post('/fixture/foreign-account-drafts', async (req, res: Res) => {
      requireM4Loopback(req);
      const input = check(foreignAccountDraftBody, req.body);
      const key = check(schema.identifier, req.get('Idempotency-Key'));
      try {
        res.status(201).json(await m4Drafts.create(scope(res), { ...input, id: key }));
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === '23505') {
          throw new HttpError(409, 'duplicate_draft_name', 'A fictional account draft already uses that name.');
        }
        throw error;
      }
    });
    privateApi.get('/fixture/foreign-account-drafts/:id', async (req, res: Res) => {
      requireM4Loopback(req);
      res.json(await m4Drafts.read(scope(res), id(req)));
    });
  }

  if (m4Transfers) {
    const requireM4TransferLoopback = (req: Request) => {
      if (req.socket.remoteAddress !== '127.0.0.1') throw new HttpError(404, 'not_found', 'This API route is unavailable.');
    };
    privateApi.get('/fixture/foreign-transfer-drafts', async (req, res: Res) => {
      requireM4TransferLoopback(req);
      if (Object.keys(req.query).length) throw new HttpError(400, 'invalid_input', 'No draft filters are supported.');
      res.json(await m4Transfers.overview(scope(res)));
    });
    privateApi.get('/fixture/foreign-transfer-drafts/:id', async (req, res: Res) => {
      requireM4TransferLoopback(req);
      res.json(await m4Transfers.read(scope(res), id(req)));
    });
    privateApi.post('/fixture/foreign-transfer-drafts', async (req, res: Res) => {
      requireM4TransferLoopback(req);
      const input = check(foreignTransferDraftBody, req.body);
      const key = check(schema.identifier, req.get('Idempotency-Key'));
      res.status(201).json(await m4Transfers.record(scope(res), { ...input, id: key }));
    });
  }

  privateApi.patch('/preferences', async (req, res: Res) => {
    const input = check(schema.preferences, req.body);
    const { workspaceId, userId } = scope(res);
    await pool.query('UPDATE memberships SET show_archived_accounts = $3 WHERE workspace_id = $1 AND user_id = $2',
      [workspaceId, userId, input.showArchivedAccounts]);
    res.json(input);
  });

  privateApi.get('/dashboard', async (req, res: Res) => {
    const { month } = check(schema.dashboardQuery, req.query);
    res.json(await dashboard(pool, scope(res).workspaceId, month ?? currentIndiaMonth()));
  });

  privateApi.get('/accounts', async (_req, res: Res) => {
    res.json({ items: await accounts(pool, scope(res).workspaceId) });
  });
  privateApi.get('/accounts/:id', async (req, res: Res) => {
    res.json(await account(pool, scope(res).workspaceId, id(req)));
  });
  privateApi.post('/accounts', async (req, res: Res) => {
    const input = check(schema.accountInput, req.body);
    res.status(201).json(await command(req, res, 'account.create', input,
      client => createAccount(client, scope(res).workspaceId, input)));
  });
  privateApi.patch('/accounts/:id', async (req, res: Res) => {
    const accountId = id(req);
    const patch = check(schema.accountPatch, req.body);
    res.json(await command(req, res, 'account.update', { accountId, patch },
      client => updateAccount(client, scope(res).workspaceId, accountId, patch)));
  });

  privateApi.get('/categories', async (_req, res: Res) => {
    res.json({ items: await categories(pool, scope(res).workspaceId) });
  });
  privateApi.post('/categories', async (req, res: Res) => {
    const input = check(schema.categoryInput, req.body);
    res.status(201).json(await command(req, res, 'category.create', input,
      client => createCategory(client, scope(res).workspaceId, input)));
  });
  privateApi.patch('/categories/:id', async (req, res: Res) => {
    const categoryId = id(req);
    const patch = check(schema.categoryPatch, req.body);
    res.json(await command(req, res, 'category.update', { categoryId, patch },
      client => updateCategory(client, scope(res).workspaceId, categoryId, patch)));
  });

  privateApi.get('/transactions', async (req, res: Res) => {
    res.json(await history(pool, scope(res).workspaceId, schema.historyFilters(req.query)));
  });
  privateApi.get('/exports/transactions', async (req, res: Res) => {
    res.set('Content-Disposition', 'attachment; filename="expenseer-transactions.json"');
    res.json(await history(pool, scope(res).workspaceId, schema.historyFilters(req.query)));
  });
  async function isSyntheticSplitOwner(req: Request, res: Res) {
    if (!protectFixtureSplits || req.socket.remoteAddress !== '127.0.0.1') return false;
    const session = await sessionFor(pool, res.locals.token!, true);
    const owner = scope(res);
    return !!session && !session.isAdmin && session.plan === 'free' && session.userId === owner.userId
      && session.workspaceId === owner.workspaceId;
  }
  privateApi.get('/transactions/:id', async (req, res: Res) => {
    const item = await transaction(pool, scope(res).workspaceId, id(req));
    res.json(await isSyntheticSplitOwner(req, res) ? { ...item, syntheticCloneSource: true } : item);
  });
  privateApi.post('/transactions', async (req, res: Res) => {
    const input = check(schema.postingInput, req.body);
    res.status(201).json(await command(req, res, 'transaction.create', input,
      client => createTransaction(client, scope(res).workspaceId, input)));
  });
  privateApi.patch('/transactions/:id', async (req, res: Res) => {
    const transactionId = id(req);
    const input = check(schema.postingPatch, req.body);
    res.json(await command(req, res, 'transaction.update', { transactionId, ...input },
      client => updateTransaction(client, scope(res).workspaceId, transactionId, input.version, input.transaction, protectFixtureSplits)));
  });
  privateApi.post('/transactions/:id/void', async (req, res: Res) => {
    const transactionId = id(req);
    const input = check(schema.voidInput, req.body);
    res.json(await command(req, res, 'transaction.void', { transactionId, ...input },
      client => voidTransaction(client, scope(res).workspaceId, transactionId, input.version)));
  });
  if (protectFixtureSplits) {
    const splits = expenseCategorySplitService(pool, { hosted, localTest, enabled: true });
    const replaceSplitBody = expenseSplitStorageInput.omit({ transactionId: true });
    const clearSplitBody = expenseSplitStorageInput.pick({ version: true });

    const syntheticSplitOwner = async (req: Request, res: Res, next: NextFunction) => {
      if (!await isSyntheticSplitOwner(req, res)) {
        throw new HttpError(404, 'not_found', 'This API route is unavailable.');
      }
      next();
    };

    privateApi.get('/exports/personal.xlsx', syntheticSplitOwner, async (req, res: Res) => {
      if (Object.keys(req.query).length) throw new HttpError(400, 'invalid_input', 'Personal XLSX export accepts no filters.');
      const workbook = await readPersonalXlsx(pool, scope(res));
      res.set({ 'Cache-Control': 'private, no-store', 'Content-Type': personalXlsxMime,
        'Content-Disposition': 'attachment; filename="expenseer-personal.xlsx"' }).send(workbook);
    });

    privateApi.get('/exports/split-history-v1.json', syntheticSplitOwner, async (req, res: Res) => {
      const page = await readSplitHistoryExport(pool, scope(res), schema.historyFilters(req.query));
      res.set('Content-Disposition', 'attachment; filename="expenseer-split-history-v1.json"').json(page);
    });
    privateApi.get('/exports/split-history-v1.csv', syntheticSplitOwner, async (req, res: Res) => {
      const page = await readSplitHistoryExport(pool, scope(res), schema.historyFilters(req.query));
      const csv = formatSplitHistoryCsv(page);
      res.set({ 'Content-Disposition': 'attachment; filename="expenseer-split-history-v1.csv"',
        'Content-Type': 'text/csv; charset=utf-8' });
      if (page.nextCursor) res.set('X-Expenseer-Next-Cursor', page.nextCursor);
      res.send(csv);
    });

    privateApi.post('/transactions/:id/fixture-clone', syntheticSplitOwner, async (req, res: Res) => {
      const sourceId = id(req);
      const input = check(fixtureCloneInput, req.body);
      res.status(201).json(await command(req, res, 'transaction.fixture-clone', { sourceId, ...input },
        client => cloneFixtureTransaction(client, scope(res), sourceId, input)));
    });

    privateApi.get('/transactions/:id/expense-category-split', syntheticSplitOwner, async (req, res: Res) => {
      res.json(await splits.read(scope(res), id(req)));
    });
    privateApi.put('/transactions/:id/expense-category-split', syntheticSplitOwner, async (req, res: Res) => {
      const input = check(replaceSplitBody, req.body);
      res.json(await splits.replace(scope(res), req.get('Idempotency-Key'), { ...input, transactionId: id(req) }));
    });
    privateApi.delete('/transactions/:id/expense-category-split', syntheticSplitOwner, async (req, res: Res) => {
      const input = check(clearSplitBody, req.body);
      res.json(await splits.clear(scope(res), req.get('Idempotency-Key'), { ...input, transactionId: id(req) }));
    });
  }
  if (!hosted && localTest && enableReportingExclusions) {
    privateApi.get('/transactions/:id/reporting-exclusion', async (req, res: Res) => {
      res.json(await readReportingExclusion(pool, scope(res), id(req)));
    });
    privateApi.patch('/transactions/:id/reporting-exclusion', async (req, res: Res) => {
      const transactionId = id(req);
      const input = check(reportingExclusionInput, req.body);
      res.json(await command(req, res, 'transaction.reporting-exclusion', { transactionId, ...input },
        client => setReportingExclusion(client, scope(res), transactionId, input)));
    });
  }
  if (!hosted && enableCsvImport) {
    privateApi.post('/imports/csv/preview', async (req, res: Res) => {
      const result = await previewCsvImport(pool, scope(res), req.body);
      res.status(result.ok ? 200 : 400).json(result);
    });
    privateApi.post('/imports/csv/confirm', async (req, res: Res) => {
      const key = check(schema.identifier, req.get('Idempotency-Key'));
      const receipt = await runCsvImportCommand(pool, scope(res), key, req.body, loadBoundedImportSnapshot);
      res.status(201).json(receipt);
    });
  }
  if (!hosted && enableCategoryReports) {
    privateApi.get('/reports/categories', async (req, res: Res) => {
      const allocationAware = await isSyntheticSplitOwner(req, res);
      const report = await readCategoryReport(pool, scope(res), req.query, !hosted && localTest && enableReportingExclusions,
        allocationAware);
      res.json(allocationAware ? { ...report, allocationAware: true } : report);
    });
  }
  if (!hosted && enableReconciliation) {
    // POST keeps statement balances out of URLs and uses the standard CSRF guard.
    privateApi.post('/accounts/:id/reconcile', async (req, res: Res) => {
      res.json(await readStatementComparison(pool, scope(res), req.params.id, req.body));
    });
  }
  if (!hosted && enablePersonalCsv) {
    privateApi.get('/exports/personal.csv', async (req, res: Res) => {
      if (Object.keys(req.query).length) throw new HttpError(400, 'invalid_input', 'Personal CSV export accepts no filters.');
      const csv = await readPersonalCsv(pool, scope(res));
      res.set({ 'Cache-Control': 'private, no-store', 'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="expenseer-personal.csv"' }).send(csv);
    });
  }
  if (!hosted && enableLabels) {
    privateApi.post('/labels', async (req, res: Res) => {
      const input = check(labelInput, req.body);
      res.status(201).json(await command(req, res, 'label.create', input,
        client => createLabel(client, scope(res).workspaceId, input.name)));
    });
    privateApi.get('/transactions/:id/labels', async (req, res: Res) => {
      res.json(await readTransactionLabels(pool, scope(res).workspaceId, id(req)));
    });
    privateApi.patch('/transactions/:id/labels', async (req, res: Res) => {
      const transactionId = id(req);
      const input = check(assignmentInput, req.body);
      res.json(await command(req, res, 'transaction.label', { transactionId, ...input },
        client => setTransactionLabel(client, scope(res).workspaceId, transactionId, input)));
    });
  }
  if (!hosted && enableBudgets) {
    privateApi.get('/budgets', async (req, res: Res) => {
      const { month } = check(budgetQuery, req.query);
      const allocationAware = await isSyntheticSplitOwner(req, res);
      const budgets = await readBudgets(pool, scope(res).workspaceId, month, allocationAware);
      res.json(allocationAware ? { ...budgets, allocationAware: true } : budgets);
    });
    privateApi.patch('/budgets', async (req, res: Res) => {
      const input = check(budgetInput, req.body);
      res.json(await command(req, res, 'budget.save', input, client => saveBudget(client, scope(res).workspaceId, input)));
    });
  }
  if (!hosted && localTest && enableGoals) {
    privateApi.get('/goals', async (_req, res: Res) => {
      res.json(await readGoals(pool, scope(res).workspaceId));
    });
    privateApi.post('/goals', async (req, res: Res) => {
      const input = check(goalInput, req.body);
      res.status(201).json(await command(req, res, 'goal.create', input,
        client => createGoal(client, scope(res).workspaceId, input)));
    });
    privateApi.patch('/goals/:id', async (req, res: Res) => {
      const goalId = id(req);
      const input = check(goalEdit, req.body);
      res.json(await command(req, res, 'goal.update', { goalId, ...input },
        client => updateGoal(client, scope(res).workspaceId, goalId, input)));
    });
    privateApi.post('/goals/:id/archive', async (req, res: Res) => {
      const goalId = id(req);
      const input = check(goalArchive, req.body);
      res.json(await command(req, res, 'goal.archive', { goalId, ...input },
        client => archiveGoal(client, scope(res).workspaceId, goalId, input.version)));
    });
  }
  if (!hosted && localTest && enablePlannedPayments) {
    privateApi.get('/planned-payments', async (_req, res: Res) => {
      res.json(await readPlannedPayments(pool, scope(res).workspaceId));
    });
    privateApi.post('/planned-payments', async (req, res: Res) => {
      const input = check(plannedPaymentInput, req.body);
      res.status(201).json(await command(req, res, 'plan.create', input,
        client => createPlannedPayment(client, scope(res).workspaceId, input)));
    });
    privateApi.patch('/planned-payments/:id', async (req, res: Res) => {
      const planId = id(req);
      const input = check(plannedPaymentEdit, req.body);
      res.json(await command(req, res, 'plan.update', { planId, ...input },
        client => updatePlannedPayment(client, scope(res).workspaceId, planId, input)));
    });
    privateApi.post('/planned-payments/:id/close', async (req, res: Res) => {
      const planId = id(req);
      const input = check(plannedPaymentClose, req.body);
      res.json(await command(req, res, 'plan.close', { planId, ...input },
        client => closePlannedPayment(client, scope(res).workspaceId, planId, input)));
    });
  }
  if (!hosted && localTest && enableRecurringReminders) {
    privateApi.get('/recurring-reminders', async (_req, res: Res) => {
      res.json(await readReminders(pool, scope(res).workspaceId));
    });
    privateApi.post('/recurring-reminders', async (req, res: Res) => {
      const input = check(reminderInput, req.body);
      res.status(201).json(await command(req, res, 'reminder.create', input,
        client => createReminder(client, scope(res).workspaceId, input)));
    });
    privateApi.post('/recurring-reminders/:id/complete', async (req, res: Res) => {
      const reminderId = id(req);
      const input = check(reminderComplete, req.body);
      res.json(await command(req, res, 'reminder.complete', { reminderId, ...input },
        client => completeReminder(client, scope(res).workspaceId, reminderId, input)));
    });
    privateApi.post('/recurring-reminders/:id/archive', async (req, res: Res) => {
      const reminderId = id(req);
      const input = check(reminderArchive, req.body);
      res.json(await command(req, res, 'reminder.archive', { reminderId, ...input },
        client => archiveReminder(client, scope(res).workspaceId, reminderId, input.version)));
    });
  }
  if (!hosted && localTest && enableTransactionTemplates) {
    privateApi.get('/transaction-templates', async (_req, res: Res) => {
      res.json(await readTemplates(pool, scope(res).workspaceId));
    });
    privateApi.get('/transaction-templates/:id/draft', async (req, res: Res) => {
      res.json(await readTemplateDraft(pool, scope(res).workspaceId, id(req)));
    });
    privateApi.post('/transaction-templates', async (req, res: Res) => {
      const input = check(templateInput, req.body);
      res.status(201).json(await command(req, res, 'template.create', input,
        client => createTemplate(client, scope(res).workspaceId, input)));
    });
    privateApi.post('/transaction-templates/:id/archive', async (req, res: Res) => {
      const templateId = id(req);
      const input = check(templateArchive, req.body);
      res.json(await command(req, res, 'template.archive', { templateId, ...input },
        client => archiveTemplate(client, scope(res).workspaceId, templateId, input.version)));
    });
  }
  if (forecastEnabled) {
    privateApi.get('/expense-forecast', async (req, res: Res) => {
      const { days } = check(forecastQuery, req.query);
      res.json(await readExpenseForecast(pool, scope(res).workspaceId, days));
    });
  }
  if (!hosted && localTest && enableSavedHistoryFilters) {
    privateApi.get('/saved-history-filters', async (_req, res: Res) => {
      res.json(await readSavedFilters(pool, scope(res)));
    });
    privateApi.get('/saved-history-filters/:id/apply', async (req, res: Res) => {
      res.json(await readSavedFilterForApply(pool, scope(res), id(req)));
    });
    privateApi.post('/saved-history-filters', async (req, res: Res) => {
      const input = check(savedFilterCreate, req.body);
      res.status(201).json(await command(req, res, 'saved-filter.create', input,
        client => createSavedFilter(client, scope(res), input)));
    });
    privateApi.patch('/saved-history-filters/:id', async (req, res: Res) => {
      const filterId = id(req);
      const input = check(savedFilterChange, req.body);
      res.json(await command(req, res, 'saved-filter.change', { filterId, ...input },
        client => changeSavedFilter(client, scope(res), filterId, input)));
    });
  }
  if (!hosted && localTest && enableCategoryRules) {
    privateApi.get('/category-rules', async (_req, res: Res) => {
      res.json(await readCategoryRules(pool, scope(res).workspaceId));
    });
    privateApi.post('/category-rules', async (req, res: Res) => {
      const input = check(categoryRuleInput, req.body);
      res.status(201).json(await command(req, res, 'category-rule.create', input,
        client => createCategoryRule(client, scope(res).workspaceId, input)));
    });
    privateApi.patch('/category-rules/:id', async (req, res: Res) => {
      const ruleId = id(req);
      const input = check(categoryRuleChange, req.body);
      res.json(await command(req, res, 'category-rule.change', { ruleId, ...input },
        client => changeCategoryRule(client, scope(res).workspaceId, ruleId, input)));
    });
  }
  if (!hosted && localTest && enableBulkExpenseCategory) {
    privateApi.post('/bulk-expense-category', async (req, res: Res) => {
      const input = check(bulkExpenseInput, req.body);
      res.json(await command(req, res, 'expense.bulk-category', input,
        client => reassignExpenseCategory(client, scope(res).workspaceId, input, protectFixtureSplits)));
    });
  }
  api.use(privateApi);
  api.use((_req, _res, next) => next(new HttpError(404, 'not_found', 'This API route is unavailable.')));
  app.use('/api/v1', api);
  app.use('/api', (_req, _res, next) => next(new HttpError(404, 'not_found', 'This API version is unavailable.')));

  if (staticDirectory && existsSync(join(staticDirectory, 'index.html'))) {
    app.use(express.static(staticDirectory, { cacheControl: false, dotfiles: 'deny', etag: false, lastModified: false }));
    app.get(['/', '/demo', '/register', '/sign-in', '/reset', '/verify', '/app', '/app/{*path}'], (_req, res) => {
      res.sendFile(join(staticDirectory, 'index.html'), { cacheControl: false, lastModified: false });
    });
    app.get('/{*page}', (req, res, next) => {
      if (req.accepts(['json', 'html']) !== 'html') return next();
      res.status(404).sendFile(join(staticDirectory, 'index.html'), { cacheControl: false, lastModified: false });
    });
  }
  app.use((_req, _res, next) => next(new HttpError(404, 'not_found', 'This page is unavailable. Build the web app before opening it.')));
  app.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(error);
    const details = error as { code?: string; type?: string };
    let failure: HttpError;
    if (error instanceof HttpError) failure = error;
    else if (details.type === 'entity.parse.failed') failure = new HttpError(400, 'invalid_json', 'The JSON body is invalid.');
    else if (details.type === 'entity.too.large') failure = new HttpError(413, 'payload_too_large', 'The request exceeds 16 KiB.');
    else if (details.code === '23505') failure = new HttpError(409, 'name_in_use', 'A record with this name already exists.');
    else if (['ECONNREFUSED', 'ECONNRESET', '28P01', '3D000', '42P01', '57P01', '53300'].includes(details.code ?? '')) {
      failure = new HttpError(503, 'database_unavailable', 'The local database is unavailable. Check the server configuration and migrations.');
    } else {
      console.error('Expenseer request failed', details.code ?? (error instanceof Error ? error.name : 'unknown'));
      failure = new HttpError(500, 'internal_error', 'Expenseer could not complete this request.');
    }
    res.status(failure.status).json({ error: { code: failure.code, message: failure.message, fields: failure.fields } });
  });
  return app;
}
