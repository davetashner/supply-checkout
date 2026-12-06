// The ops API: what platform operators do (ADR 0015, docs/api/openapi.yaml).
//
//   GET    /ops/teams?q=&cursor=        Teams in team ID order, or those matching q
//                                       (name or ID), with their owners' emails;
//                                       each request reads a bounded number of them
//   GET    /ops/teams/{teamId}          One team's account record and owners (audited),
//                                       with its Stripe subscription and latest invoices
//                                       on the ops restricted key (stripe-detail.ts), and
//                                       its receipt reads by month and in its trial
//   GET    /ops/receipts?month=&limit=  The teams that read the most receipts in a month,
//                                       with their estimated cost (audited)
//   GET    /ops/sources?from=&to=&by=   Teams created in a date range by the campaign tags
//                                       they came from, with how many are trialing, paying,
//                                       comped or closed (audited)
//   PUT    /ops/teams/{teamId}/comp     Comp a team or change or extend its comp
//   DELETE /ops/teams/{teamId}/comp     End a comp early
//   POST   /ops/teams/{teamId}/reopen   Reopen a closed team, through the
//                                       operator reopen function (reopen-handler.ts)
//   GET    /ops/audit?month=|teamId=    The operator audit trail
//   GET    /ops/imports                 Imports stuck part-way (the "Imports stuck" alarm)
//   POST   /ops/teams/{teamId}/imports/{importId}/clear
//                                       Take a stuck import out of the check (audited)
//   GET    /ops/feedback?status=&cursor=&limit=
//                                       Reports from Report an issue, oldest first (audited)
//   GET    /ops/feedback/{teamId}/{reportId}
//                                       One report (audited), with its sender's verified
//                                       email when they agreed to be contacted
//   POST   /ops/feedback/{teamId}/{reportId}/dismiss
//   POST   /ops/feedback/{teamId}/{reportId}/record
//                                       Dismiss a new report with a reason, or record the
//                                       bead it became (audited, with an Idempotency-Key)
//
// Who gets in, on every request:
// 1. API Gateway's ops JWT authorizer checks the token against the operator
//    pool (issuer) and its `ops` client (audience). A customer's token fails
//    it, and the ops pool's tokens fail the customer authorizer.
// 2. This handler checks the claims again: an unexpired access token from the
//    operator pool's issuer, for the `ops` client, whose `cognito:groups`
//    names the operators group. The pool requires TOTP, so every token it
//    issues comes from a session that used MFA.
// 3. Cognito, now: GetUser with the token (refused once it's revoked or the
//    user is disabled) and AdminListGroupsForUser (still an operator). So a
//    removed, disabled or signed-out operator is refused on the next request.
//
// What an operator reaches: the team routes never honor this pool or group,
// and this code has no TeamContext (the lint config keeps team-context
// functions out of it). Every DynamoDB call runs on the operator-access role
// (ops-db.ts), which can read only GSI3's projection and teams' receipt
// counters (by key, `receipts` only), change only comp attributes, read only
// reports' own attributes and change only their status fields (in
// `FEEDBACK#<the path's team>`, supply-checkout-3sv.26), and only append
// audit items. Every change is audited in its own
// transaction (data/operator.ts). Log lines carry the action, the team ID,
// the operator's `sub` and the status: never emails, names, tokens or a
// report's text (a report's team is logged; its sender isn't).
//
// A report's sender's email (supply-checkout-3sv.26) is looked up only for a
// report with `contactOk`, after the read's audit item (`ops.feedback.email`)
// is written, with AdminGetUser on the app pool (reporter-email.ts), the
// function role's only permission on that pool. A failed lookup leaves the
// report readable, with the email unavailable, and logs the error's name.
//
// After an operator reopens a team, it queues a seat sync for the team's
// Stripe customer (billing/seats.ts), as the account function does after an
// owner reopens one: members may have left while it was closed. Best effort,
// like there: the reopen stands, and a sync that couldn't be queued is logged
// and counted (SeatSyncQueueFailures); the nightly reconciliation puts it
// right. Its only other permission for that is sqs:SendMessage on the seat
// sync queue.
//
// After every comp change (set, extend or end; a replay too), it queues a
// message with reason `comp` on the same queue for the team's Stripe customer,
// from the team's index entry, never the request (supply-checkout-6e4b). The
// billing worker, which holds the Stripe secret key, then makes the team's
// subscription's comp discount match the comp (billing/comp-discount.ts), and
// audits what it did (`ops.comp.discount`). This function never writes to
// Stripe: its restricted key stays read-only. The answer says whether it was
// queued (`stripeDiscount`: `queued`, `no_stripe_customer` or `not_queued`);
// one that couldn't be is logged and counted like a seat sync, and the
// nightly reconciliation puts it right.

import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyStructuredResultV2, Context } from "aws-lambda";
import {
  clearStuckImport,
  ConflictError,
  endComp,
  getOpsReceiptUsage,
  getOpsTeam,
  InvalidInputError,
  liveComp,
  listOperatorAudit,
  listOpsOwnersOf,
  type Campaign,
  opsTeamMarks,
  listOpsSources,
  type OpsTeamMarks,
  listOpsReceiptUsage,
  listOpsTeams,
  listStuckImportsForOps,
  NotFoundError,
  type Operator,
  opsTeamStripeCustomer,
  type OperatorAuditEvent,
  type OperatorAuditSummary,
  type OpsOwner,
  type OpsTeam,
  setComp,
  type FeedbackReport,
  type FeedbackOutcome,
  listOpsFeedback,
  getOpsFeedback,
  dismissOpsFeedback,
  recordOpsFeedbackBead,
} from "../data/index.js";
import { OPERATORS_GROUP } from "../identity/names.js";
import { STUCK_IMPORT_AFTER_MINUTES } from "../ops/names.js";
import type { SeatSyncQueue } from "../billing/seat-queue.js";
import { BusinessMetric, type Observability } from "../observability/index.js";
import { ApiError, errorFor as apiErrorFor, errorResponse, header, json, jsonBody } from "../api/http.js";
import { IDEMPOTENCY_HEADER, OPS_ROUTES, type OpsRoute, routeKey } from "../api/routes.js";
import type { OperatorDirectory } from "./cognito.js";
import type { Reopener } from "./reopen-client.js";
import type { DbForOps } from "./ops-db.js";
import { type OpsStripe, opsStripeDetail } from "./stripe-detail.js";
import type { ReporterEmail } from "./reporter-email.js";

export type OpsEvent = APIGatewayProxyEventV2WithJWTAuthorizer;

export interface OpsHandlerDeps {
  readonly dbFor: DbForOps;
  readonly directory: OperatorDirectory;
  /** Reopens a closed team through the operator reopen function: this function's role can't write closure fields. */
  readonly reopen: Reopener;
  /** Queues a seat sync after a reopen (see the top). */
  readonly seats?: SeatSyncQueue;
  /**
   * The Stripe client on the ops restricted key, read from SSM Parameter Store on
   * first use (stripe-detail.ts). Without it, or if reading it fails, a team's
   * detail comes back with `stripe: { error: "unavailable" }`.
   */
  readonly stripe?: () => Promise<OpsStripe>;
  /** Looks up a report's sender's verified email in the app pool (reporter-email.ts). Without it, the email is `unavailable`. */
  readonly reporterEmail?: ReporterEmail;
  /** How long a team's detail waits for Stripe (OPS_STRIPE_DEADLINE_MS by default). */
  readonly stripeDeadlineMs?: number;
  /** The operator pool's issuer URL. */
  readonly issuerUrl: string;
  /** The operator pool's `ops` client ID. */
  readonly clientId: string;
  readonly obs: Observability;
  readonly now?: () => number;
}

const ROUTES = new Map(OPS_ROUTES.map((r) => [routeKey(r), r.action]));
const SUB = /^[A-Za-z0-9_-]{1,128}$/;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
/** A full report ID: 32 hex digits (feedbackIdFor). */
const REPORT_ID = /^[0-9a-f]{32}$/;

/** Operators only: one answer for every way of not being one. */
const notOperator = () => new ApiError(403, "permission_denied", "Operators only");
const signInAgain = () => new ApiError(401, "unauthenticated", "Sign in again");

/**
 * The groups in a token's `cognito:groups` claim. API Gateway hands JWT claims
 * to Lambda as strings, so an array arrives as `[a b]`; a real array is taken
 * as it is.
 */
export function groupsClaim(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
  if (typeof value !== "string") return [];
  return value.replace(/^\[|\]$/g, "").split(/[\s,]+/).filter(Boolean);
}

export function errorFor(error: unknown): ApiError {
  if (error instanceof InvalidInputError) return new ApiError(400, "bad_request", error.message);
  if (error instanceof NotFoundError) return new ApiError(404, "not_found", error.message);
  if (error instanceof ConflictError) return new ApiError(409, "aborted", error.message);
  return apiErrorFor(error);
}

/** A team as the ops routes return it. */
export function opsTeamBody(team: OpsTeam, now: Date, owners?: OpsOwner[], test: boolean | null = false, campaign: Campaign | null = null) {
  return {
    id: team.teamId,
    name: team.name,
    // A test team (supply-checkout-o60.2), or null if the mark couldn't be read: only a badge, nothing an operator can do depends on it
    test,
    // The campaign tags of the link its owner came from (supply-checkout-kajm), or null: none, or they couldn't be read
    source: campaign?.source ?? null,
    medium: campaign?.medium ?? null,
    campaign: campaign?.campaign ?? null,
    plan: team.plan,
    seats: team.seats,
    status: team.status,
    trialEndsAt: team.trialEndsAt ?? null,
    ownerCount: team.owners,
    closedAt: team.closedAt ?? null,
    createdAt: team.createdAt,
    stripeCustomerId: team.stripeCustomerId ?? null,
    version: team.version,
    comp:
      team.compPlan === undefined
        ? null
        : {
            plan: team.compPlan,
            seats: team.compSeats ?? null,
            until: team.compUntil ?? null,
            reason: team.compReason ?? null,
            by: team.compBy ?? null,
            at: team.compAt ?? null,
            live: liveComp(team, now) !== undefined,
          },
    ...(owners ? { owners: owners.map((o) => ({ userId: o.userId, email: o.email ?? null, joinedAt: o.joinedAt ?? null })) } : {}),
  };
}

/** A report as the ops routes return it: without its type or TTL. */
export function opsFeedbackBody(report: FeedbackReport) {
  return {
    reportId: report.reportId,
    shortId: report.shortId,
    teamId: report.teamId,
    userId: report.userId,
    role: report.role,
    createdAt: report.createdAt,
    category: report.category,
    message: report.message,
    expected: report.expected,
    contactOk: report.contactOk === true,
    context: report.context ?? {},
    status: report.status,
    beadId: report.beadId || null,
    statusAt: report.statusAt ?? null,
    dismissReason: report.dismissReason ?? null,
  };
}

/** An audit event as the ops routes return it: without its type or TTL. */
function auditBody(event: OperatorAuditEvent | OperatorAuditSummary) {
  const { expiresAt, type, ...rest } = event as Partial<OperatorAuditEvent>;
  void expiresAt;
  void type;
  return rest;
}

export function createOpsHandler(deps: OpsHandlerDeps) {
  const now = deps.now ?? Date.now;
  const { obs } = deps;

  /** The verified operator, or 401/403. Cognito is asked on every request. */
  async function operator(event: OpsEvent): Promise<Operator> {
    const claims = event.requestContext.authorizer?.jwt?.claims;
    if (!claims) throw signInAgain();
    if (claims.iss !== deps.issuerUrl || claims.client_id !== deps.clientId) throw signInAgain();
    if (claims.token_use !== "access") throw new ApiError(401, "unauthenticated", "Use an access token");
    const exp = Number(claims.exp);
    if (!Number.isFinite(exp) || exp * 1000 <= now()) throw new ApiError(401, "unauthenticated", "Your session expired; sign in again");
    const sub = claims.sub;
    if (typeof sub !== "string" || !SUB.test(sub)) throw signInAgain();
    if (!groupsClaim(claims["cognito:groups"]).includes(OPERATORS_GROUP)) throw notOperator();
    const token = (header(event, "authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
    if (!token) throw signInAgain();
    const user = await deps.directory.getUser(token);
    if (user.sub !== sub) throw signInAgain();
    if (!(await deps.directory.groupsFor(user.username)).includes(OPERATORS_GROUP)) throw notOperator();
    return { sub };
  }

  function importIdFrom(event: OpsEvent): string {
    const value = event.pathParameters?.importId;
    if (typeof value !== "string" || !ID.test(value)) throw new ApiError(400, "bad_request", "Invalid import ID");
    return value;
  }

  function reportIdFrom(event: OpsEvent): string {
    const value = event.pathParameters?.reportId;
    if (typeof value !== "string" || !REPORT_ID.test(value)) throw new ApiError(400, "bad_request", "Invalid report ID");
    return value;
  }

  /**
   * The sender's email for a report with contactOk, or why not: `not_found`
   * (no native user by that sub: a deleted account, or a Google or Apple
   * user, whom `npm run feedback -- show` finds), `unverified`, or
   * `unavailable` (no lookup configured, or Cognito failed). Never throws.
   */
  async function senderEmail(report: FeedbackReport): Promise<{ email: string | null; emailNote: string | null }> {
    if (!report.contactOk) return { email: null, emailNote: null };
    if (!deps.reporterEmail) return { email: null, emailNote: "unavailable" };
    try {
      const found = await deps.reporterEmail(report.userId);
      return found.email === null ? { email: null, emailNote: found.why } : { email: found.email, emailNote: null };
    } catch (error) {
      obs.logger.warn("Reporter email unavailable", { teamId: report.teamId, code: String((error as { name?: unknown } | null)?.name ?? "Error").slice(0, 64) });
      return { email: null, emailNote: "unavailable" };
    }
  }

  const feedbackOutcome = (o: FeedbackOutcome) => ({ eventId: o.eventId, replayed: o.replayed, report: opsFeedbackBody(o.report) });

  const stuckBefore = () => new Date(now() - STUCK_IMPORT_AFTER_MINUTES * 60_000);

  function teamIdFrom(event: OpsEvent): string {
    const value = event.pathParameters?.teamId;
    if (typeof value !== "string" || !ID.test(value)) throw new ApiError(400, "bad_request", "Invalid team ID");
    return value;
  }

  function limitFrom(value: string | undefined): number | undefined {
    if (value === undefined) return undefined;
    if (!/^\d{1,3}$/.test(value) || Number(value) < 1 || Number(value) > 100) throw new ApiError(400, "bad_request", "limit is a number from 1 to 100");
    return Number(value);
  }

  type Result = { response: APIGatewayProxyStructuredResultV2; teamId?: string };

  /** A seat sync for the reopened team's Stripe customer, if it has one. Never throws (see the top). */
  async function queueSeatSync(op: Operator, teamId: string): Promise<void> {
    if (!deps.seats) return;
    try {
      const customer = await opsTeamStripeCustomer(deps.dbFor(op.sub), op, teamId);
      if (customer) await deps.seats(customer, "membership");
    } catch (error) {
      obs.logger.warn("Seat sync not queued", { teamId, code: (error as { name?: string } | null)?.name ?? "Unknown" });
      obs.count(BusinessMetric.SeatSyncQueueFailures, 1, { teamId });
    }
  }

  /** A comp discount sync for the team's Stripe customer (see the top). Never throws. */
  async function queueCompSync(op: Operator, teamId: string): Promise<"queued" | "no_stripe_customer" | "not_queued"> {
    if (!deps.seats) return "not_queued";
    try {
      const customer = await opsTeamStripeCustomer(deps.dbFor(op.sub), op, teamId);
      if (!customer) return "no_stripe_customer";
      await deps.seats(customer, "comp");
      return "queued";
    } catch (error) {
      obs.logger.warn("Comp discount sync not queued", { teamId, code: (error as { name?: string } | null)?.name ?? "Unknown" });
      obs.count(BusinessMetric.SeatSyncQueueFailures, 1, { teamId });
      return "not_queued";
    }
  }

  /**
   * The test mark and campaign tags of `teamIds` (opsTeamMarks), or undefined
   * if they can't be read: the badge and the source are left unknown (null),
   * and the list or record still comes back. Never throws.
   */
  async function teamMarks(db: ReturnType<DbForOps>, op: Operator, teamIds: readonly string[]): Promise<Map<string, OpsTeamMarks> | undefined> {
    try {
      return await opsTeamMarks(db, op, teamIds);
    } catch (error) {
      obs.logger.warn("Test marks unavailable", { teams: teamIds.length, code: String((error as { name?: unknown } | null)?.name ?? "Error").slice(0, 64) });
      return undefined;
    }
  }

  /** A team's body with its marks: the test badge is false for a team with no marks found, null if they couldn't be read. */
  const withMarks = (team: OpsTeam, at: Date, owners: OpsOwner[], marks: Map<string, OpsTeamMarks> | undefined) =>
    opsTeamBody(team, at, owners, marks ? (marks.get(team.teamId)?.test ?? false) : null, marks?.get(team.teamId)?.campaign ?? null);

  const actions: Record<OpsRoute["action"], (event: OpsEvent, op: Operator) => Promise<Result>> = {
    async listTeams(event, op) {
      const q = event.queryStringParameters ?? {};
      const db = deps.dbFor(op.sub);
      const at = new Date(now());
      const page = await listOpsTeams(db, op, { q: q.q, cursor: q.cursor, limit: limitFrom(q.limit) }, at);
      const ids = page.teams.map((t) => t.teamId);
      const [owners, marks] = await Promise.all([listOpsOwnersOf(db, op, ids), teamMarks(db, op, ids)]);
      const teams = page.teams.map((team) => withMarks(team, at, owners.get(team.teamId) ?? [], marks));
      return { response: json(200, { teams, ...(page.cursor ? { cursor: page.cursor } : {}) }) };
    },
    async getTeam(event, op) {
      const teamId = teamIdFrom(event);
      const at = new Date(now());
      const db = deps.dbFor(op.sub);
      const { team, owners } = await getOpsTeam(db, op, teamId, at);
      // The customer on the team's index entry, never one from the request; never throws
      const stripe = await opsStripeDetail(teamId, team.stripeCustomerId, { stripe: deps.stripe, obs, deadlineMs: deps.stripeDeadlineMs, now: at });
      // Part of the record's read, which getOpsTeam audited. If the counters can't be read, the
      // record still comes back, with receipts: null, as Stripe's part does when it's unavailable
      const receipts = await getOpsReceiptUsage(db, op, teamId, at).catch((error: unknown) => {
        obs.logger.warn("Receipt usage unavailable", { teamId, code: String((error as { name?: unknown } | null)?.name ?? "Error").slice(0, 64) });
        return null;
      });
      const marks = await teamMarks(db, op, [teamId]);
      return { teamId, response: json(200, { team: withMarks(team, at, owners, marks), stripe, receipts }) };
    },
    async setComp(event, op) {
      const teamId = teamIdFrom(event);
      const body = jsonBody(event, ["plan", "seats", "until", "months", "reason", "expectedVersion"]);
      const outcome = await setComp(deps.dbFor(op.sub, teamId), op, teamId, { ...body, idempotencyKey: header(event, IDEMPOTENCY_HEADER) } as Parameters<typeof setComp>[3], new Date(now()));
      return { teamId, response: json(200, { ...outcome, stripeDiscount: await queueCompSync(op, teamId) }) };
    },
    async endComp(event, op) {
      const teamId = teamIdFrom(event);
      const body = jsonBody(event, ["reason", "expectedVersion"]);
      const outcome = await endComp(deps.dbFor(op.sub, teamId), op, teamId, { ...body, idempotencyKey: header(event, IDEMPOTENCY_HEADER) } as Parameters<typeof endComp>[3], new Date(now()));
      return { teamId, response: json(200, { ...outcome, stripeDiscount: await queueCompSync(op, teamId) }) };
    },
    async listStuckImports(event, op) {
      if (event.body) jsonBody(event, []);
      const imports = await listStuckImportsForOps(deps.dbFor(op.sub), op, stuckBefore());
      return { response: json(200, { imports, stuckAfterMinutes: STUCK_IMPORT_AFTER_MINUTES }) };
    },
    async clearStuckImport(event, op) {
      const teamId = teamIdFrom(event);
      const importId = importIdFrom(event);
      const body = jsonBody(event, ["reason"]);
      const outcome = await clearStuckImport(deps.dbFor(op.sub, teamId), op, teamId, importId, { reason: body.reason, idempotencyKey: header(event, IDEMPOTENCY_HEADER), startedBefore: stuckBefore() }, new Date(now()));
      return { teamId, response: json(200, outcome) };
    },
    async reopenTeam(event, op) {
      const teamId = teamIdFrom(event);
      const body = jsonBody(event, ["reason", "expectedVersion"]);
      const answer = await deps.reopen({ operatorSub: op.sub, teamId, reason: body.reason, expectedVersion: body.expectedVersion, idempotencyKey: header(event, IDEMPOTENCY_HEADER) });
      if (!answer.ok) {
        const { kind, message } = answer.error;
        if (kind === "bad_request") throw new ApiError(400, "bad_request", message);
        if (kind === "not_found") throw new ApiError(404, "not_found", message);
        throw new ApiError(409, "aborted", message, kind === "team_deleting" ? "team_deleting" : undefined);
      }
      // A replay too: harmless, since the quantity is recomputed, and it covers a first try whose sync wasn't queued
      await queueSeatSync(op, teamId);
      return { teamId, response: json(200, answer.outcome) };
    },
    async listReceiptUsage(event, op) {
      const q = event.queryStringParameters ?? {};
      const at = new Date(now());
      const month = q.month ?? at.toISOString().slice(0, 7);
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new ApiError(400, "bad_request", "month is YYYY-MM");
      const usage = await listOpsReceiptUsage(deps.dbFor(op.sub), op, { month, limit: limitFrom(q.limit) }, at);
      return { response: json(200, usage) };
    },
    async listSources(event, op) {
      if (event.body) jsonBody(event, []);
      const q = event.queryStringParameters ?? {};
      const report = await listOpsSources(deps.dbFor(op.sub), op, { from: q.from, to: q.to, by: q.by }, new Date(now()));
      return { response: json(200, report) };
    },
    async listFeedback(event, op) {
      if (event.body) jsonBody(event, []);
      const q = event.queryStringParameters ?? {};
      const page = await listOpsFeedback(deps.dbFor(op.sub), op, { status: q.status, cursor: q.cursor, limit: limitFrom(q.limit) }, new Date(now()));
      return { response: json(200, { reports: page.items.map(opsFeedbackBody), ...(page.cursor ? { cursor: page.cursor } : {}) }) };
    },
    async getFeedback(event, op) {
      const teamId = teamIdFrom(event);
      const reportId = reportIdFrom(event);
      // Tagged with the path's team: the role reads reports in FEEDBACK#<tag> only
      const report = await getOpsFeedback(deps.dbFor(op.sub, teamId), op, teamId, reportId, new Date(now()));
      // Only after the read (and its ops.feedback.email audit) is written
      const contact = await senderEmail(report);
      return { teamId, response: json(200, { report: opsFeedbackBody(report), ...contact }) };
    },
    async dismissFeedback(event, op) {
      const teamId = teamIdFrom(event);
      const reportId = reportIdFrom(event);
      const body = jsonBody(event, ["reason"]);
      const outcome = await dismissOpsFeedback(deps.dbFor(op.sub, teamId), op, teamId, reportId, { reason: body.reason, idempotencyKey: header(event, IDEMPOTENCY_HEADER) }, new Date(now()));
      return { teamId, response: json(200, feedbackOutcome(outcome)) };
    },
    async recordFeedback(event, op) {
      const teamId = teamIdFrom(event);
      const reportId = reportIdFrom(event);
      const body = jsonBody(event, ["beadId"]);
      const outcome = await recordOpsFeedbackBead(deps.dbFor(op.sub, teamId), op, teamId, reportId, { beadId: body.beadId, idempotencyKey: header(event, IDEMPOTENCY_HEADER) }, new Date(now()));
      return { teamId, response: json(200, feedbackOutcome(outcome)) };
    },
    async listAudit(event, op) {
      const q = event.queryStringParameters ?? {};
      if (q.teamId !== undefined && q.month !== undefined) throw new ApiError(400, "bad_request", "Give teamId or month, not both");
      if (q.teamId !== undefined && !ID.test(q.teamId)) throw new ApiError(400, "bad_request", "Invalid team ID");
      const month = q.teamId === undefined ? (q.month ?? new Date(now()).toISOString().slice(0, 7)) : undefined;
      const page = await listOperatorAudit(deps.dbFor(op.sub), op, { teamId: q.teamId, month, cursor: q.cursor, limit: limitFrom(q.limit) });
      return { teamId: q.teamId, response: json(200, { events: page.items.map(auditBody), ...(page.cursor ? { cursor: page.cursor } : {}) }) };
    },
  };

  return async (event: OpsEvent, context?: Context): Promise<APIGatewayProxyStructuredResultV2> => {
    void context;
    const started = now();
    const action = ROUTES.get(event.routeKey);
    let status = 500;
    let operatorSub = "";
    let teamId = "";
    try {
      if (!action) throw new ApiError(404, "not_found", "No such route");
      const op = await operator(event);
      operatorSub = op.sub;
      const result = await actions[action](event, op);
      teamId = result.teamId ?? "";
      status = result.response.statusCode ?? 200;
      return result.response;
    } catch (error) {
      const apiError = errorFor(error);
      status = apiError.status;
      if (apiError.status >= 500) obs.logger.error("Request failed", error as Error);
      return errorResponse(apiError);
    } finally {
      // IDs only: the team in the path, and the operator's sub once verified
      obs.logger.info("Ops request", { route: event.routeKey, action: action ?? "", teamId: teamId || (ID.test(event.pathParameters?.teamId ?? "") ? event.pathParameters?.teamId : ""), operator: operatorSub, status, ms: now() - started });
    }
  };
}
