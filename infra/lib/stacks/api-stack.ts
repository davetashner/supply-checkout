import { fileURLToPath } from "node:url";
import { ArnFormat, Aws, Duration, Stack, Validations } from "aws-cdk-lib";
import { AccessLogFormat } from "aws-cdk-lib/aws-apigateway";
import {
  ApiMapping,
  CfnStage,
  CorsHttpMethod,
  DomainName,
  HttpApi,
  HttpMethod,
  HttpStage,
  LogGroupLogDestination,
  SecurityPolicy,
} from "aws-cdk-lib/aws-apigatewayv2";
import { HttpLambdaIntegration } from "aws-cdk-lib/aws-apigatewayv2-integrations";
import { Certificate } from "aws-cdk-lib/aws-certificatemanager";
import { ArnPrincipal, Effect, PolicyDocument, PolicyStatement, Role, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import { Alias, Architecture, type IFunction, Runtime } from "aws-cdk-lib/aws-lambda";
import { SqsEventSource } from "aws-cdk-lib/aws-lambda-event-sources";
import { DeduplicationScope, FifoThroughputLimit, Queue, QueueEncryption } from "aws-cdk-lib/aws-sqs";
import { type BundlingOptions, NodejsFunction, OutputFormat } from "aws-cdk-lib/aws-lambda-nodejs";
import { LogGroup } from "aws-cdk-lib/aws-logs";
import { AaaaRecord, ARecord, RecordTarget } from "aws-cdk-lib/aws-route53";
import { ApiGatewayv2DomainProperties } from "aws-cdk-lib/aws-route53-targets";
import { StringParameter } from "aws-cdk-lib/aws-ssm";
import type { Construct } from "constructs";
import {
  ACCOUNT_ROUTES,
  ACCOUNT_SESSION_TAGS,
  API_ENV,
  AUTH_ROUTES,
  BILLING_ROUTES,
  BILLING_SESSION_TAGS,
  DATA_ROUTES,
  IDEMPOTENCY_HEADER,
  OPS_ROUTES,
  OPS_SESSION_TAG,
  PASSWORD_RESET_ROUTES,
  RECEIPT_ROUTES,
  routeKey,
  RECEIPT_SESSION_TAGS,
  TEAM_SESSION_TAG,
  WEBHOOK_ROUTES,
} from "../../../backend/src/api/routes.js";
import { emailResourceNames } from "../../../backend/src/email/names.js";
import {
  COMMITTING_IMPORTS_PARTITION,
  BILLING_READ_ATTRIBUTES,
  COMP_DISCOUNT_AUDIT_ATTRIBUTES,
  BILLING_UPDATE_ATTRIBUTES,
  COMP_ATTRIBUTES,
  CUSTOMER_LINK_TEAM_ATTRIBUTES,
  DATA_ROLE_DENIED_ATTRIBUTES,
  FEEDBACK_ATTRIBUTES,
  FEEDBACK_OWN_ATTRIBUTES,
  FEEDBACK_PREFIX,
  FEEDBACK_READ_ATTRIBUTES,
  FEEDBACK_STATUS_ATTRIBUTES,
  FEEDBACK_STATUS_PREFIX,
  GSI1,
  GSI2,
  GSI3,
  IMPORT_INDEX_ATTRIBUTES,
  INVITE_LIMIT_ATTRIBUTES,
  INVITE_LIMIT_PREFIX,
  PASSWORD_RESET_LIMIT_ATTRIBUTES,
  PASSWORD_RESET_REQUEST_PARTITIONS,
  MEMBER_ROW_ATTRIBUTES,
  MEMBER_SEAT_ATTRIBUTES,
  OPERATOR_AUDIT_PREFIX,
  OPS_AUDIT_INDEX_PREFIX,
  OPS_OWNERS_PREFIX,
  OPS_TEAMS_PARTITION,
  OWNER_OPERATOR_AUDIT_ATTRIBUTES,
  PASSWORD_RESET_RECORD_ATTRIBUTES,
  RECEIPT_RATE_ATTRIBUTES,
  RECEIPT_RATE_PREFIX,
  RECEIPT_TRIAL_CAP_ATTRIBUTES,
  RECEIPT_TRIAL_CAP_PARTITION,
  RECEIPT_USAGE_ATTRIBUTES,
  TEST_MARK_ATTRIBUTES,
  REOPEN_ATTRIBUTES,
  STRIPE_LINK_ATTRIBUTES,
  STRIPE_LINK_PREFIX,
  STRIPE_LINK_READ_ATTRIBUTES,
  STUCK_IMPORT_ATTRIBUTES,
  tableName,
  TOTP_RECORD_ATTRIBUTES,
  WEBHOOK_RECORD_ATTRIBUTES,
  WEBHOOK_RECORD_PREFIX,
} from "../../../backend/src/data/schema.js";
import { TEST_MAIL_DOMAIN_ENV } from "../../../backend/src/data/test-accounts.js";
import { PHOTO_PREFIX, PHOTOS_ENV, photosBucketName } from "../../../backend/src/photos/names.js";
import { BILLING_ENV, BILLING_MAX_RECEIVES, billingResourceNames, OPS_STRIPE_ENV, SEAT_SYNC_MAX_CONCURRENCY, STRIPE_ENV, stripeOpsKeySecretParameter, stripeSecretParameter, stripeWebhookSecretParameter } from "../../../backend/src/billing/names.js";
import { BILLING_WORKER_TAGS } from "../../../backend/src/billing/worker-db.js";
import { type DeploymentConfig, foundationModelOf, RECEIPT_MODEL_ID, RECEIPT_MODEL_REGIONS, receiptsReservedConcurrencyFromContext, receiptTrialReadsPerDayFromContext, stripeModeOf, stripeOpsKeySecretArn, stripeSecretArn, stripeWebhookSecretArn } from "../config.js";
import { domainOutputParameters, hostNames, importZone } from "../domain.js";
import { grantPutDeletionRecords } from "../deletions.js";
import { grantSendEmail } from "../email.js";
import { cognitoJwtAuthorizer, identityOptionsFromContext, identityOutputParameters, LOCAL_DEV_ORIGIN, opsJwtAuthorizer } from "../identity.js";
import { LOG_RETENTION } from "../observability/defaults.js";
import { SupplyCheckoutStack } from "./base-stack.js";

const BACKEND = fileURLToPath(new URL("../../../backend/", import.meta.url));

/** SSM parameters the api stack publishes in its region. */
export const apiOutputParameters = (envName: string) => ({
  /** The HTTP API's ID, for the observability stack's API alarms. */
  apiId: `/supply-checkout/${envName}/api/api-id`,
  /** `https://api.<env domain>` */
  url: `/supply-checkout/${envName}/api/url`,
});

/**
 * Bundles a handler with esbuild: ESM, minified and tree-shaken, AWS SDK v3
 * included (only the clients a handler imports, at the version the tests
 * ran). No Docker: esbuild runs from backend/node_modules.
 */
export const bundling: BundlingOptions = {
  format: OutputFormat.ESM,
  target: "node24",
  minify: true,
  sourceMap: true,
  sourcesContent: false,
  mainFields: ["module", "main"],
  externalModules: [],
  // Some dependencies still call require(); give ESM output one
  banner: "import{createRequire}from'module';const require=createRequire(import.meta.url);",
};

/**
 * The HTTP API with its JWT authorizer and the Lambda functions behind it, in
 * every region (ADR 0006, 0010), at `api.<env domain>`.
 *
 * - Data routes (backend/src/api/routes.ts, docs/api/openapi.yaml): the app's
 *   products and projects documents, and the checkout, return and stock
 *   commands next to them, behind the Cognito JWT authorizer, served by the
 *   `data` function.
 * - Account routes (/me, POST /teams, POST /invites/{inviteId}/accept, and a
 *   team's members): the signed-in user's teams and invites, creating a team
 *   and accepting an invite, and owners managing members and roles, behind
 *   the same authorizer, served by the `account` function.
 * - Auth routes: the sign-in session endpoints, which keep the refresh token
 *   in an HttpOnly cookie, served by the `auth` function. No authorizer: they
 *   run on the cookie, with SameSite=Strict and an Origin check.
 * - Team isolation, second layer (ADR 0005): the data function's own role
 *   can't reach the table (but for the password reset time, below). For each request it assumes the data-access role
 *   with the session tag `teamId=<path team>`, and that role may only touch
 *   items whose partition key is `TEAM#<tag>`, or the team's date index
 *   partition `TEAM#<tag>#PROJECTS` (dynamodb:LeadingKeys). The first layer, the membership check, is in the
 *   handler.
 * - The account function can't use the data-access role: creating a team or
 *   accepting an invite writes items outside any team the caller is in. It
 *   assumes the account-access role instead, with session tags `userId`
 *   (always the token's `sub`), `teamId`, `invitee`, `member` and `inviteLimit`, and that
 *   role may only touch items whose partition key is `USER#<userId>` or
 *   `TEAM#<teamId>`, or GSI2's `INVITEE#<invitee>` (the hashed verified
 *   email), and only update or delete items in `USER#<member>` (another
 *   member's team-switcher row), and only update the day's invite counter in
 *   `INVITELIMIT#<inviteLimit>` (the address an owner is inviting). It may
 *   also send the invite emails (grantSendEmail). The handler tags a team only when the
 *   request is entitled to it, and a member only after an owner's checks
 *   (backend/src/api/account-db.ts).
 *   No Scan, no BatchWriteItem, and never another user's partition.
 * - Sessions from before a password reset (supply-checkout-6uw.33): the
 *   data, account, billing and receipts functions' own roles may read one
 *   attribute, `passwordResetAt`, in `USER#` partitions, and nothing else of
 *   the table (grantPasswordResetRead), to refuse a token whose session began
 *   before the caller's last reset (backend/src/api/session-reset.ts).
 * - Functions are NodejsFunction (Node.js 24, arm64) behind a `live` alias,
 *   ready for CodeDeploy canaries (ADR 0012). The data function has 1 GB of
 *   memory for CPU: its work is JSON and TLS, and more memory means less
 *   latency ("Data API" in docs/infrastructure.md says how to measure p95).
 * - Access logs as JSON, and stage throttling as a ceiling against abuse
 *   (receipt reads also have per-user and per-team limits in the receipts
 *   function, supply-checkout-wxx).
 * - The execute-api endpoint is off: the only way in is the custom domain.
 *   Its DNS records use latency routing from the start, so the second region
 *   (phase 2) adds records instead of replacing them.
 *
 * Reads from SSM in its own region at deploy time: the table's KMS key ARN
 * (data stack), the issuer, web client ID and auth URL (identity stack, which
 * is in the primary region; a second region needs copies), and the `api.`
 * certificate (domain stack).
 */
export class ApiStack extends SupplyCheckoutStack {
  readonly api: HttpApi;
  readonly dataFunction: NodejsFunction;
  readonly authFunction: NodejsFunction;
  /** The password reset routes (supply-checkout-6uw.26): queues requests for the email stack's password reset function, and confirms resets with Cognito. */
  readonly passwordResetFunction: NodejsFunction;
  readonly accountFunction: NodejsFunction;
  readonly dataAccessRole: Role;
  readonly accountAccessRole: Role;
  /** Reads receipt photos with Claude on Bedrock (ADR 0008): the only function that may invoke a model. */
  readonly receiptsFunction: NodejsFunction;
  readonly receiptAccessRole: Role;
  /** Starts Stripe Checkout (ADR 0009): one of only two kinds of function that may read the Stripe secret key. */
  readonly billingFunction: NodejsFunction;
  readonly billingAccessRole: Role;
  /** Stripe's webhook: verifies each event and puts it on the billing queue (ADR 0009). */
  readonly webhookFunction: NodejsFunction;
  /** Verified Stripe events, FIFO per customer, and the events that kept failing. */
  readonly billingQueue: Queue;
  readonly billingDeadLetterQueue: Queue;
  /** Seat syncs for the billing worker (supply-checkout-l50), from the account function and the nightly reconciliation. */
  readonly seatQueue: Queue;
  readonly seatDeadLetterQueue: Queue;
  /** Applies queued events to teams (ADR 0009). */
  readonly billingWorker: NodejsFunction;
  readonly billingWorkerRole: Role;
  readonly opsFunction?: NodejsFunction;
  readonly operatorAccessRole?: Role;
  /** Primary region only: reopens closed teams for the ops function (supply-checkout-6uw.6). */
  readonly opsReopenFunction?: NodejsFunction;
  readonly operatorReopenRole?: Role;

  constructor(scope: Construct, config: DeploymentConfig, region: string) {
    super(scope, { config, region, component: "api", layer: "stateless" });

    const names = hostNames(config);
    const identity = identityOutputParameters(config.envName);
    const outputs = apiOutputParameters(config.envName);
    const ssm = (name: string) => StringParameter.valueForStringParameter(this, name);
    const appOrigin = `https://${names.app}`;
    const origins = identityOptionsFromContext(this.node, config.envName).localhostCallbacks ? [appOrigin, LOCAL_DEV_ORIGIN] : [appOrigin];

    // The global table has the same name in every region; the ARN is this region's replica
    const table = tableName(config.envName);
    const tableArn = Stack.of(this).formatArn({ service: "dynamodb", resource: "table", resourceName: table });

    this.dataFunction = this.handler("DataFunction", "data", {
      memorySize: 1024,
      description: "Products and projects for the app (the data API)",
      environment: { [API_ENV.tableName]: table },
    });
    this.authFunction = this.handler("AuthFunction", "auth", {
      memorySize: 256,
      description: "Sign-in sessions: code exchange, refresh and sign-out with an HttpOnly cookie",
      environment: {
        // Fixed here, not read from SSM (identity.authUrl): the function sends the sign-in grant and the refresh token
        // there, and refuses to start unless it's auth. on the app's domain (supply-checkout-6uw.23)
        [API_ENV.authUrl]: `https://${names.auth}`,
        [API_ENV.clientId]: ssm(identity.webClientId),
        [API_ENV.allowedOrigins]: origins.join(","),
      },
    });

    // Resetting a forgotten password from the app (supply-checkout-6uw.26). Its role may count the
    // requests' limits (UpdateItem in the RESETLIMIT#ADDRESS# and RESETLIMIT#IP# partitions only, below),
    // invoke the password reset function by its fixed name in the primary region, and nothing else: no
    // Cognito admin call (ConfirmForgotPassword is a public call with the web client's ID)
    const passwordResetTarget = emailResourceNames(config.envName).passwordResetFunction;
    this.passwordResetFunction = this.handler("PasswordResetFunction", "password-reset", {
      memorySize: 256,
      description: "Password resets from the app's sign-in screen: queues a request, and confirms a code",
      environment: {
        [API_ENV.tableName]: table,
        [API_ENV.clientId]: ssm(identity.webClientId),
        [API_ENV.issuerUrl]: ssm(identity.issuerUrl),
        [API_ENV.allowedOrigins]: origins.join(","),
        [API_ENV.passwordResetFunction]: passwordResetTarget,
        [API_ENV.passwordResetRegion]: config.primaryRegion,
      },
    });
    this.passwordResetFunction.addToRolePolicy(
      new PolicyStatement({
        sid: "QueuePasswordResets",
        actions: ["lambda:InvokeFunction"],
        resources: [Stack.of(this).formatArn({ service: "lambda", region: config.primaryRegion, resource: "function", resourceName: passwordResetTarget, arnFormat: ArnFormat.COLON_RESOURCE_NAME })],
      }),
    );
    this.passwordResetFunction.addToRolePolicy(
      new PolicyStatement({
        sid: "CountPasswordResets",
        actions: ["dynamodb:UpdateItem"],
        resources: [tableArn],
        conditions: {
          "ForAllValues:StringLike": { "dynamodb:LeadingKeys": [...PASSWORD_RESET_REQUEST_PARTITIONS] },
          "ForAllValues:StringEquals": { "dynamodb:Attributes": [...PASSWORD_RESET_LIMIT_ATTRIBUTES] },
          StringEqualsIfExists: { "dynamodb:ReturnValues": "NONE" },
        },
      }),
    );

    this.accountFunction = this.handler("AccountFunction", "account", {
      memorySize: 512,
      description: "The signed-in user's teams and invites; creates teams, manages members and invites, and accepts invites",
      // TEST_MAIL_DOMAIN: a team a verified address there creates is a test team, for metrics only (supply-checkout-o60.2)
      // STRIPE_MODE: /me says which Stripe the billing functions use, so the prod journeys run billing steps only in the sandbox (supply-checkout-o60.9)
      environment: { [API_ENV.tableName]: table, [API_ENV.issuerUrl]: ssm(identity.issuerUrl), [TEST_MAIL_DOMAIN_ENV]: names.testMail, [STRIPE_ENV.mode]: stripeModeOf(config) },
    });
    const tableKeyStatement = () =>
      new PolicyStatement({
        sid: "TableKeyThroughDynamoDb",
        effect: Effect.ALLOW,
        actions: ["kms:Decrypt", "kms:DescribeKey", "kms:Encrypt", "kms:GenerateDataKey"],
        resources: [ssm(`/supply-checkout/${config.envName}/data/table-key-arn`)],
        conditions: { StringEquals: { "kms:ViaService": `dynamodb.${Aws.REGION}.amazonaws.com` } },
      });
    // The password reset function counts its limits in the table, encrypted with this key
    this.passwordResetFunction.addToRolePolicy(tableKeyStatement());

    // The data-access role: DynamoDB on one team's partitions, chosen by the session tag
    const dataRole = this.dataFunction.role;
    if (!dataRole) throw new Error("The data function has no role");
    const teamTag = `\${aws:PrincipalTag/${TEAM_SESSION_TAG}}`;
    this.dataAccessRole = new Role(this, "DataAccessRole", {
      description: "Assumed by the data function per request, tagged with the team; reaches only that team's items",
      maxSessionDuration: Duration.hours(1),
      assumedBy: new ArnPrincipal(dataRole.roleArn)
        .withConditions({
          // Every session must name exactly one team, and nothing else
          StringLike: { [`aws:RequestTag/${TEAM_SESSION_TAG}`]: "?*" },
          "ForAllValues:StringEquals": { "aws:TagKeys": [TEAM_SESSION_TAG] },
        })
        .withSessionTags(),
      inlinePolicies: {
        TeamPartitionOnly: new PolicyDocument({
          statements: [
            new PolicyStatement({
              sid: "TeamItemsOnly",
              effect: Effect.ALLOW,
              // The team's partition and its date index partition for projects
              // (`#PROJECTS`; the old name's `#SHEETS` went with the sheets aliases,
              // supply-checkout-005.6.5).
              // GetItem also covers TransactGetItems (the membership check).
              // Put, Update and ConditionCheck cover the inventory commands'
              // TransactWriteItems (backend/src/data/commands.ts), whose items
              // are all in the team's partition.
              actions: ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:UpdateItem", "dynamodb:ConditionCheckItem", "dynamodb:Query"],
              resources: [tableArn, `${tableArn}/index/${GSI1}`],
              conditions: {
                "ForAllValues:StringEquals": { "dynamodb:LeadingKeys": [`TEAM#${teamTag}`, `TEAM#${teamTag}#PROJECTS`] },
              },
            }),
            // A team's billing, Stripe, comp, closure and purge attributes on
            // its META item belong to the billing, account, ops and purge
            // functions' roles (supply-checkout-3sv.25). IAM can't condition
            // on the sort key, so this refuses any write naming one of them
            // (in the item, update or condition) on every item in the team's
            // partitions; no item the data routes write uses those names
            // (documents refuse them). ConditionCheckItem only reads, so a
            // transaction may still check them.
            new PolicyStatement({
              sid: "NoTeamBillingWrites",
              effect: Effect.DENY,
              actions: ["dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem"],
              resources: [tableArn],
              conditions: {
                "ForAnyValue:StringEquals": { "dynamodb:Attributes": [...DATA_ROLE_DENIED_ATTRIBUTES] },
              },
            }),
            // Owners read what operators did to their team (ADR 0015): read
            // only, only the team's own OPAUDIT# partition, and only the
            // attributes that don't name the operator
            new PolicyStatement({
              sid: "OwnOperatorAuditReadOnly",
              effect: Effect.ALLOW,
              actions: ["dynamodb:Query"],
              resources: [tableArn],
              conditions: {
                "ForAllValues:StringEquals": {
                  "dynamodb:LeadingKeys": [`${OPERATOR_AUDIT_PREFIX}${teamTag}`],
                  "dynamodb:Attributes": [...OWNER_OPERATOR_AUDIT_ATTRIBUTES],
                },
                StringEquals: { "dynamodb:Select": "SPECIFIC_ATTRIBUTES" },
              },
            }),
            tableKeyStatement(),
          ],
        }),
      },
    });
    this.dataFunction.addToRolePolicy(
      new PolicyStatement({ actions: ["sts:AssumeRole", "sts:TagSession"], resources: [this.dataAccessRole.roleArn] }),
    );
    this.dataFunction.addEnvironment(API_ENV.dataRoleArn, this.dataAccessRole.roleArn);

    const receipts = this.addReceipts(table, tableArn, tableKeyStatement);
    this.receiptsFunction = receipts.fn;
    this.receiptAccessRole = receipts.role;

    // The account-access role: the caller's own partition, plus at most one
    // team and one invitee partition, each chosen by a session tag
    const accountRole = this.accountFunction.role;
    if (!accountRole) throw new Error("The account function has no role");
    const tag = (key: string) => `\${aws:PrincipalTag/${key}}`;
    const accountTags = Object.values(ACCOUNT_SESSION_TAGS);
    this.accountAccessRole = new Role(this, "AccountAccessRole", {
      description: "Assumed by the account function per request, tagged with the user and at most one team, invitee, member and invited address; reaches only those partitions",
      maxSessionDuration: Duration.hours(1),
      assumedBy: new ArnPrincipal(accountRole.roleArn)
        .withConditions({
          // Every session names a user, a team and an invitee (or the unused marker), and nothing else
          StringLike: Object.fromEntries(accountTags.map((key) => [`aws:RequestTag/${key}`, "?*"])),
          "ForAllValues:StringEquals": { "aws:TagKeys": accountTags },
        })
        .withSessionTags(),
      inlinePolicies: {
        CallerPartitionsOnly: new PolicyDocument({
          statements: [
            new PolicyStatement({
              sid: "CallerItemsOnly",
              effect: Effect.ALLOW,
              // GetItem also covers TransactGetItems; Put, Delete, Update and
              // ConditionCheck cover TransactWriteItems (team creation, invite acceptance)
              actions: ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:DeleteItem", "dynamodb:UpdateItem", "dynamodb:ConditionCheckItem", "dynamodb:Query"],
              resources: [tableArn, `${tableArn}/index/${GSI2}`],
              conditions: {
                "ForAllValues:StringEquals": {
                  "dynamodb:LeadingKeys": [
                    `USER#${tag(ACCOUNT_SESSION_TAGS.userId)}`,
                    `TEAM#${tag(ACCOUNT_SESSION_TAGS.teamId)}`,
                    `INVITEE#${tag(ACCOUNT_SESSION_TAGS.invitee)}`,
                  ],
                },
              },
            }),
            // Another member's team-switcher row, which an owner's role change
            // or removal updates or deletes in the same transaction as the
            // membership. No reads or puts in that partition, an update may
            // name only the keys and `role` (so it can't write anything else,
            // and with its attribute_exists(PK) condition can't create a row),
            // and nothing is returned. IAM can't limit the sort key, so a
            // delete could still reach the member's other rows in it; the
            // handler sets the tag only after its checks (docs/infrastructure.md)
            new PolicyStatement({
              sid: "MemberSwitcherRowOnly",
              effect: Effect.ALLOW,
              actions: ["dynamodb:UpdateItem", "dynamodb:DeleteItem"],
              resources: [tableArn],
              conditions: {
                "ForAllValues:StringEquals": {
                  "dynamodb:LeadingKeys": [`USER#${tag(ACCOUNT_SESSION_TAGS.member)}`],
                  "dynamodb:Attributes": [...MEMBER_ROW_ATTRIBUTES],
                },
                StringEqualsIfExists: { "dynamodb:ReturnValues": "NONE" },
              },
            }),
            // The day's invite counter for the address an owner is inviting
            // (the per-invitee rate limit), moved in the same transaction as
            // the invite. Only UpdateItem, only the counter's attributes, and
            // nothing returned, so a session with this tag can't read or
            // write anything else about that address. The handler sets the
            // tag only after an owner's checks, for the address in the invite
            new PolicyStatement({
              sid: "InviteLimitCounterOnly",
              effect: Effect.ALLOW,
              actions: ["dynamodb:UpdateItem"],
              resources: [tableArn],
              conditions: {
                "ForAllValues:StringEquals": {
                  "dynamodb:LeadingKeys": [`${INVITE_LIMIT_PREFIX}${tag(ACCOUNT_SESSION_TAGS.inviteLimit)}`],
                  "dynamodb:Attributes": [...INVITE_LIMIT_ATTRIBUTES],
                },
                StringEqualsIfExists: { "dynamodb:ReturnValues": "NONE" },
              },
            }),
            // A member's report from the Report an issue form (supply-checkout-bmsh.1): written in
            // the same transaction as the user's day counter, into the path's team's own reports
            // partition, which the data-access role has no statement for. PutItem only, so the
            // session can't read, list, change or delete a report (the item is the owner's to
            // triage), only the report's own attributes (no email), and nothing returned. IAM
            // can't limit the sort key; the partition holds nothing else. The handler sets the
            // team tag is the path's; the handler's membership check (authorizeTeam) is what stops
            // a non-member, the tag only limits the session to that team's partition
            new PolicyStatement({
              sid: "WriteFeedbackReport",
              effect: Effect.ALLOW,
              actions: ["dynamodb:PutItem"],
              resources: [tableArn],
              conditions: {
                "ForAllValues:StringEquals": {
                  "dynamodb:LeadingKeys": [`${FEEDBACK_PREFIX}${tag(ACCOUNT_SESSION_TAGS.teamId)}`],
                  "dynamodb:Attributes": [...FEEDBACK_ATTRIBUTES],
                },
                StringEqualsIfExists: { "dynamodb:ReturnValues": "NONE" },
              },
            }),
            // "Your reports" (supply-checkout-loxj): Query only (no Scan, no GetItem, no index), in
            // the path's team's reports partition, naming only the list's attributes (no contact
            // choice, bead or dismissal reason) with a projection required. The partition holds
            // every member's reports and IAM can't filter on `userId`, so the handler's query
            // filters on the token's user. The handler's membership check (authorizeTeam) is what stops
            // a cross-team read; the tag only limits the session to the path's team
            new PolicyStatement({
              sid: "ReadOwnFeedbackReports",
              effect: Effect.ALLOW,
              actions: ["dynamodb:Query"],
              resources: [tableArn],
              conditions: {
                "ForAllValues:StringEquals": {
                  "dynamodb:LeadingKeys": [`${FEEDBACK_PREFIX}${tag(ACCOUNT_SESSION_TAGS.teamId)}`],
                  "dynamodb:Attributes": [...FEEDBACK_OWN_ATTRIBUTES],
                },
                StringEquals: { "dynamodb:Select": "SPECIFIC_ATTRIBUTES" },
              },
            }),
            tableKeyStatement(),
          ],
        }),
      },
    });
    this.accountFunction.addToRolePolicy(
      new PolicyStatement({ actions: ["sts:AssumeRole", "sts:TagSession"], resources: [this.accountAccessRole.roleArn] }),
    );
    this.accountFunction.addEnvironment(API_ENV.accountRoleArn, this.accountAccessRole.roleArn);
    // Invite emails (supply-checkout-5tp): ses:SendEmail on the domain identity and the
    // configuration set only, from noreply@<env domain> only (lib/email.ts)
    grantSendEmail(this.accountFunction, config);
    // A deleted account's record (user ID, time, teams it closed), in the primary region's bucket
    grantPutDeletionRecords(this.accountFunction, config, "user");
    // Profile photos (supply-checkout-6uw.30), in the primary region's bucket
    this.grantPhotos(this.accountFunction, config);

    const billing = this.addBilling(config, table, tableArn, region, appOrigin, ssm(identity.issuerUrl), tableKeyStatement);
    this.billingFunction = billing.fn;
    this.billingAccessRole = billing.role;
    // Every function the app's access tokens reach checks the session against the caller's last password reset
    for (const fn of [this.dataFunction, this.accountFunction, this.billingFunction, this.receiptsFunction]) this.grantPasswordResetRead(fn, tableArn, tableKeyStatement);
    const events = this.addBillingEvents(config, table, tableArn, region, tableKeyStatement);
    this.webhookFunction = events.webhook;
    this.billingQueue = events.queue;
    this.billingDeadLetterQueue = events.deadLetterQueue;
    this.billingWorker = events.worker;
    this.billingWorkerRole = events.role;
    this.seatQueue = events.seatQueue;
    this.seatDeadLetterQueue = events.seatDeadLetterQueue;
    // Seat syncs after a membership change (supply-checkout-l50, backend/src/billing/seats.ts):
    // the account function may send to the seat sync queue, and never to the billing queue
    this.accountFunction.addToRolePolicy(new PolicyStatement({ sid: "QueueSeatSyncs", actions: ["sqs:SendMessage"], resources: [events.seatQueue.queueArn] }));
    this.accountFunction.addEnvironment(BILLING_ENV.seatQueueUrl, events.seatQueue.queueUrl);

    // The API
    this.api = new HttpApi(this, "HttpApi", {
      apiName: `supply-checkout-${config.envName}`,
      description: "Supply Checkout data and sign-in API (docs/api/openapi.yaml)",
      createDefaultStage: false,
      disableExecuteApiEndpoint: true,
      corsPreflight: {
        // The operator page calls the /ops routes from its own origin (supply-checkout-gxlt). CORS is
        // per API, not per route, so API Gateway answers ops.'s preflights and adds
        // Access-Control-Allow-Origin and -Allow-Credentials for it to every route's real responses,
        // the auth routes' included. That's safe because only the auth routes read a cookie
        // (backend/test/cookie-readers.test.ts), the refresh cookie is host-only on api. with
        // Path=/auth, Secure, HttpOnly and SameSite=Strict, and the auth handler checks Origin against
        // ALLOWED_ORIGINS above (app. only, never ops.) before reading it; every other route takes a
        // bearer token only. The page itself never sends cookies (credentials: "omit").
        allowOrigins: [...origins, `https://${names.ops}`],
        allowMethods: [CorsHttpMethod.GET, CorsHttpMethod.PUT, CorsHttpMethod.PATCH, CorsHttpMethod.DELETE, CorsHttpMethod.POST],
        allowHeaders: ["authorization", "content-type", IDEMPOTENCY_HEADER],
        // The auth routes' cookie
        allowCredentials: true,
        maxAge: Duration.hours(1),
      },
    });
    const accessLogs = new LogGroup(this, "AccessLogs", { retention: LOG_RETENTION });
    const stage = new HttpStage(this, "DefaultStage", {
      httpApi: this.api,
      stageName: "$default",
      autoDeploy: true,
      throttle: { rateLimit: 200, burstLimit: 400 },
      accessLogSettings: {
        destination: new LogGroupLogDestination(accessLogs),
        // One JSON object per request. Status and latency are bare numbers, so
        // Logs Insights can take percentiles of them (see "Data API" in docs/infrastructure.md)
        format: AccessLogFormat.custom(
          [
            '{"requestId":"$context.requestId"',
            '"routeKey":"$context.routeKey"',
            '"status":$context.status',
            '"latencyMs":$context.responseLatency',
            '"integrationLatencyMs":"$context.integrationLatency"',
            '"integrationError":"$context.integrationErrorMessage"',
            '"authorizerError":"$context.authorizer.error"',
            '"sub":"$context.authorizer.claims.sub"',
            '"ip":"$context.identity.sourceIp"',
            '"userAgent":"$context.identity.userAgent"',
            '"time":$context.requestTimeEpoch}',
          ].join(","),
        ),
      },
    });

    const authorizer = cognitoJwtAuthorizer(this, { envName: config.envName });
    // RouteSettings is a JSON map in CloudFormation, so it takes CloudFormation's casing
    const routeSettings: Record<string, { ThrottlingRateLimit: number; ThrottlingBurstLimit: number }> = {};
    const dataIntegration = new HttpLambdaIntegration("DataIntegration", this.live(this.dataFunction));
    for (const route of DATA_ROUTES) {
      const added = this.api.addRoutes({ path: route.path, methods: [route.method as HttpMethod], integration: dataIntegration, authorizer });
      // Heavy routes (the CSV import) get their own throttle, below the stage's
      if (route.throttle) {
        stage.node.addDependency(...added);
        routeSettings[routeKey(route)] = { ThrottlingRateLimit: route.throttle.rate, ThrottlingBurstLimit: route.throttle.burst };
      }
    }
    const receiptsIntegration = new HttpLambdaIntegration("ReceiptsIntegration", this.live(this.receiptsFunction));
    for (const route of RECEIPT_ROUTES) {
      const added = this.api.addRoutes({ path: route.path, methods: [route.method as HttpMethod], integration: receiptsIntegration, authorizer });
      stage.node.addDependency(...added);
      routeSettings[routeKey(route)] = { ThrottlingRateLimit: route.throttle.rate, ThrottlingBurstLimit: route.throttle.burst };
    }
    const accountIntegration = new HttpLambdaIntegration("AccountIntegration", this.live(this.accountFunction));
    for (const route of ACCOUNT_ROUTES) {
      const added = this.api.addRoutes({ path: route.path, methods: [route.method as HttpMethod], integration: accountIntegration, authorizer });
      // Route settings name the route, so it must exist first
      stage.node.addDependency(...added);
      routeSettings[routeKey(route)] = { ThrottlingRateLimit: route.throttle.rate, ThrottlingBurstLimit: route.throttle.burst };
    }
    const billingIntegration = new HttpLambdaIntegration("BillingIntegration", this.live(this.billingFunction));
    for (const route of BILLING_ROUTES) {
      const added = this.api.addRoutes({ path: route.path, methods: [route.method as HttpMethod], integration: billingIntegration, authorizer });
      stage.node.addDependency(...added);
      routeSettings[routeKey(route)] = { ThrottlingRateLimit: route.throttle.rate, ThrottlingBurstLimit: route.throttle.burst };
    }
    if (this.isPrimaryRegion) {
      const ops = this.addOps(config, table, tableArn, tableKeyStatement);
      this.opsFunction = ops.fn;
      this.operatorAccessRole = ops.role;
      this.opsReopenFunction = ops.reopen;
      this.operatorReopenRole = ops.reopenRole;
      // A seat sync after an operator reopens a team (backend/src/operator/ops-handler.ts): the ops function may send to the seat sync queue, and never to the billing queue
      ops.fn.addToRolePolicy(new PolicyStatement({ sid: "QueueSeatSyncs", actions: ["sqs:SendMessage"], resources: [events.seatQueue.queueArn] }));
      ops.fn.addEnvironment(BILLING_ENV.seatQueueUrl, events.seatQueue.queueUrl);
      const opsAuthorizer = opsJwtAuthorizer(this, { envName: config.envName });
      const opsIntegration = new HttpLambdaIntegration("OpsIntegration", this.live(ops.fn));
      for (const route of OPS_ROUTES) {
        const added = this.api.addRoutes({ path: route.path, methods: [route.method as HttpMethod], integration: opsIntegration, authorizer: opsAuthorizer });
        stage.node.addDependency(...added);
        routeSettings[routeKey(route)] = { ThrottlingRateLimit: route.throttle.rate, ThrottlingBurstLimit: route.throttle.burst };
      }
    }
    // Stripe's webhook: no authorizer, the Stripe signature is checked in the function
    const webhookIntegration = new HttpLambdaIntegration("WebhookIntegration", this.live(this.webhookFunction));
    for (const route of WEBHOOK_ROUTES) {
      const added = this.api.addRoutes({ path: route.path, methods: [route.method as HttpMethod], integration: webhookIntegration });
      stage.node.addDependency(...added);
      routeSettings[routeKey(route)] = { ThrottlingRateLimit: route.throttle.rate, ThrottlingBurstLimit: route.throttle.burst };
      Validations.of(added[0] as Construct).acknowledge({
        id: "AwsSolutions-APIG4",
        reason: "Stripe calls the webhook without a Cognito token; the function verifies the Stripe-Signature header against the endpoint's signing secret before it does anything.",
      });
    }
    // Password resets (supply-checkout-6uw.26): no authorizer, an Origin check in the function, and their own throttles
    const resetIntegration = new HttpLambdaIntegration("PasswordResetIntegration", this.live(this.passwordResetFunction));
    for (const route of PASSWORD_RESET_ROUTES) {
      const added = this.api.addRoutes({ path: route.path, methods: [route.method as HttpMethod], integration: resetIntegration });
      stage.node.addDependency(...added);
      routeSettings[routeKey(route)] = { ThrottlingRateLimit: route.throttle.rate, ThrottlingBurstLimit: route.throttle.burst };
      Validations.of(added[0] as Construct).acknowledge({
        id: "AwsSolutions-APIG4",
        reason: "Resetting a forgotten password happens before the person can sign in, so there's no token: the function checks the Origin header, and the address's and IP address's limits are applied before anything is sent.",
      });
    }

    (stage.node.defaultChild as CfnStage).routeSettings = routeSettings;
    const authIntegration = new HttpLambdaIntegration("AuthIntegration", this.live(this.authFunction));
    for (const route of AUTH_ROUTES) {
      const [added] = this.api.addRoutes({ path: route.path, methods: [route.method as HttpMethod], integration: authIntegration });
      Validations.of(added as Construct).acknowledge({
        id: "AwsSolutions-APIG4",
        reason: "Sign-in session endpoints run before the app has an access token; they authenticate with the HttpOnly refresh-token cookie (SameSite=Strict) plus an Origin check, in the auth function.",
      });
    }

    // api.<env domain>
    const domain = new DomainName(this, "ApiDomain", {
      domainName: names.api,
      certificate: Certificate.fromCertificateArn(this, "ApiCertificate", ssm(domainOutputParameters(config.envName).apiCertificateArn)),
      securityPolicy: SecurityPolicy.TLS_1_2,
    });
    new ApiMapping(this, "ApiMapping", { api: this.api, domainName: domain, stage });
    const zone = importZone(this, config);
    const target = RecordTarget.fromAlias(new ApiGatewayv2DomainProperties(domain.regionalDomainName, domain.regionalHostedZoneId));
    // Latency records: one per region, told apart by the region (ADR 0010)
    const routing = { zone, recordName: names.api, target, region, setIdentifier: `api-${region}` };
    new ARecord(this, "ApiAlias", routing);
    new AaaaRecord(this, "ApiAliasIpv6", routing);

    new StringParameter(this, "ApiIdParam", { parameterName: outputs.apiId, stringValue: this.api.apiId, description: "HTTP API ID in this region" });
    new StringParameter(this, "ApiUrlParam", { parameterName: outputs.url, stringValue: `https://${names.api}`, description: "API base URL" });
  }

  /**
   * The billing function and the billing-access role it assumes (ADR 0009,
   * supply-checkout-x0l). Owners start Stripe Checkout through it. Its own
   * role can't reach the table (but for the password reset time,
   * grantPasswordResetRead): it may assume the billing-access role, and
   * read the one Stripe secret key for this environment and mode
   * (ssm:GetParameter on that parameter's ARN only). The
   * billing-access role, tagged with the path's team and (once Stripe has
   * made it) the team's Stripe customer, may:
   *
   * - GetItem in `TEAM#<teamId>` (the membership check and the team).
   * - Query in `TEAM#<teamId>`, on the table only, naming only the keys and
   *   `role` with Select SPECIFIC_ATTRIBUTES (MEMBER_SEAT_ATTRIBUTES): the
   *   billed member count that is Checkout's seat quantity.
   * - UpdateItem in `TEAM#<teamId>` naming only the keys and
   *   `stripeCustomerId`, returning nothing (linking the customer).
   * - PutItem in `STRIPE#<stripeCustomer>` naming only the link's
   *   attributes, returning nothing.
   * - GetItem and UpdateItem in `USER#<userId>`, the caller's own `sub`,
   *   naming only the keys and `totpOnAt` (TOTP_RECORD_ATTRIBUTES), reads
   *   projected (Select SPECIFIC_ATTRIBUTES, required) and updates returning nothing: when the caller turned
   *   two-step sign-in on (supply-checkout-8jc.14), which the billing routes
   *   compare with the token's auth_time, and record when there's none.
   *   `userId` is the unused marker otherwise.
   *
   * No other Query, no Scan or DeleteItem, and no other team's or user's partition.
   */
  private addBilling(config: DeploymentConfig, table: string, tableArn: string, region: string, appOrigin: string, issuerUrl: string, tableKeyStatement: () => PolicyStatement) {
    const mode = stripeModeOf(config);
    const fn = this.handler("BillingFunction", "billing", {
      memorySize: 512,
      description: "Starts Stripe Checkout for a team's owner (ADR 0009)",
      environment: {
        [API_ENV.tableName]: table,
        [API_ENV.issuerUrl]: issuerUrl,
        [API_ENV.appUrl]: appOrigin,
        [STRIPE_ENV.secretId]: stripeSecretParameter(config.envName, mode),
        [STRIPE_ENV.mode]: mode,
      },
    });
    const fnRole = fn.role;
    if (!fnRole) throw new Error("The billing function has no role");
    const tag = (key: string) => `\${aws:PrincipalTag/${key}}`;
    const tags = Object.values(BILLING_SESSION_TAGS);
    const team = `TEAM#${tag(BILLING_SESSION_TAGS.teamId)}`;
    const user = `USER#${tag(BILLING_SESSION_TAGS.userId)}`;
    const role = new Role(this, "BillingAccessRole", {
      description: "Assumed by the billing function per request, tagged with the team, its Stripe customer and the caller: reads the team, counts its members' roles, links the customer, and reads and records when the caller turned TOTP on",
      maxSessionDuration: Duration.hours(1),
      assumedBy: new ArnPrincipal(fnRole.roleArn)
        .withConditions({
          // Every session names a team, a customer and a user (or the unused marker), and nothing else
          StringLike: Object.fromEntries(tags.map((key) => [`aws:RequestTag/${key}`, "?*"])),
          "ForAllValues:StringEquals": { "aws:TagKeys": tags },
        })
        .withSessionTags(),
      inlinePolicies: {
        TeamAndCustomerLinkOnly: new PolicyDocument({
          statements: [
            // GetItem also covers TransactGetItems (the membership check)
            new PolicyStatement({
              sid: "TeamReadOnly",
              effect: Effect.ALLOW,
              actions: ["dynamodb:GetItem"],
              resources: [tableArn],
              conditions: { "ForAllValues:StringEquals": { "dynamodb:LeadingKeys": [team] } },
            }),
            // Checkout's seat quantity (supply-checkout-8jc.20): the team's members' keys and roles, counted
            new PolicyStatement({
              sid: "TeamMemberRolesOnly",
              effect: Effect.ALLOW,
              actions: ["dynamodb:Query"],
              resources: [tableArn],
              conditions: {
                "ForAllValues:StringEquals": { "dynamodb:LeadingKeys": [team], "dynamodb:Attributes": [...MEMBER_SEAT_ATTRIBUTES] },
                StringEquals: { "dynamodb:Select": "SPECIFIC_ATTRIBUTES" },
              },
            }),
            // The team's Stripe customer (and the version it moves), in the same transaction as the link
            new PolicyStatement({
              sid: "TeamStripeCustomerOnly",
              effect: Effect.ALLOW,
              actions: ["dynamodb:UpdateItem"],
              resources: [tableArn],
              conditions: {
                "ForAllValues:StringEquals": { "dynamodb:LeadingKeys": [team], "dynamodb:Attributes": [...CUSTOMER_LINK_TEAM_ATTRIBUTES] },
                StringEqualsIfExists: { "dynamodb:ReturnValues": "NONE" },
              },
            }),
            // The customer's link to the team: only the customer Stripe returned (the tag)
            new PolicyStatement({
              sid: "StripeLinkOnly",
              effect: Effect.ALLOW,
              actions: ["dynamodb:PutItem"],
              resources: [tableArn],
              conditions: {
                "ForAllValues:StringEquals": {
                  "dynamodb:LeadingKeys": [`${STRIPE_LINK_PREFIX}${tag(BILLING_SESSION_TAGS.stripeCustomer)}`],
                  "dynamodb:Attributes": [...STRIPE_LINK_ATTRIBUTES],
                },
                StringEqualsIfExists: { "dynamodb:ReturnValues": "NONE" },
              },
            }),
            // When the caller turned two-step sign-in on (supply-checkout-8jc.14): only
            // that attribute, only in their own partition (the tag is the verified sub).
            // Projected: Select required, not IfExists, so a GetItem without a projection
            // (which may carry neither Select nor Attributes) is denied (supply-checkout-3sv.23).
            // totpOnAt (data/two-step.ts), its only caller, always projects
            new PolicyStatement({
              sid: "CallerTotpRecordRead",
              effect: Effect.ALLOW,
              actions: ["dynamodb:GetItem"],
              resources: [tableArn],
              conditions: {
                "ForAllValues:StringEquals": { "dynamodb:LeadingKeys": [user], "dynamodb:Attributes": [...TOTP_RECORD_ATTRIBUTES] },
                StringEquals: { "dynamodb:Select": "SPECIFIC_ATTRIBUTES" },
              },
            }),
            new PolicyStatement({
              sid: "CallerTotpRecordUpdate",
              effect: Effect.ALLOW,
              actions: ["dynamodb:UpdateItem"],
              resources: [tableArn],
              conditions: {
                "ForAllValues:StringEquals": { "dynamodb:LeadingKeys": [user], "dynamodb:Attributes": [...TOTP_RECORD_ATTRIBUTES] },
                StringEqualsIfExists: { "dynamodb:ReturnValues": "NONE" },
              },
            }),
            tableKeyStatement(),
          ],
        }),
      },
    });
    fn.addToRolePolicy(new PolicyStatement({ actions: ["sts:AssumeRole", "sts:TagSession"], resources: [role.roleArn] }));
    fn.addEnvironment(API_ENV.billingRoleArn, role.roleArn);
    // The Stripe secret key: this one parameter only. It's a SecureString under the AWS
    // managed key alias/aws/ssm, whose key policy allows its use through SSM, so no KMS grant here
    fn.addToRolePolicy(
      new PolicyStatement({
        sid: "ReadStripeSecretKey",
        actions: ["ssm:GetParameter"],
        resources: [stripeSecretArn({ partition: Aws.PARTITION, region, account: Aws.ACCOUNT_ID }, config.envName, mode)],
      }),
    );
    return { fn, role };
  }

  /**
   * Stripe's webhook, the billing queue and the billing worker (ADR 0009,
   * supply-checkout-2kl), in every region.
   *
   * - The webhook function verifies an event's Stripe signature with the
   *   endpoint's signing secret, puts it on the queue, and answers. It may
   *   read that one secret and send to that one queue: no table, no Stripe
   *   API key.
   * - The queue is FIFO, grouped by Stripe customer and deduplicated by
   *   event ID. A message that fails BILLING_MAX_RECEIVES times goes to the
   *   dead-letter queue (the "Billing events stuck" alarm). Only the webhook
   *   may send to it.
   * - The seat sync queue (supply-checkout-l50) is FIFO too, grouped by
   *   Stripe customer and deduplicated within the group, with its own
   *   dead-letter queue ("Seat syncs stuck"):
   *   the account function sends one after a membership change, and the
   *   nightly seat reconciliation (observability/ops-checks.ts) one per team.
   *   A seat sync names only a Stripe customer; the worker finds the team
   *   from its link, and takes only seat syncs from this queue
   *   (SEAT_QUEUE_ARN), so neither sender can pass off a Stripe event, and
   *   only seat syncs whose customer and ID match their group and
   *   deduplication ID, so neither can drop another customer's sync.
   * - The worker applies each event, and sets a subscription's seat
   *   quantity to the team's billed members. Its own role can't reach the
   *   table: it may read the Stripe secret key, send owner emails (grantSendEmail), and
   *   assume the billing-worker role tagged with the event, its customer and
   *   (once the link is read) the team. That role may:
   *   - GetItem and PutItem in `WEBHOOK#<eventId>`, naming only the event
   *     records' attributes (WEBHOOK_RECORD_ATTRIBUTES), returning nothing.
   *   - GetItem in `STRIPE#<stripeCustomer>` naming only the keys and `teamId`.
   *   - GetItem and Query in `TEAM#<teamId>` naming only
   *     BILLING_READ_ATTRIBUTES (projected reads only), which include the
   *     test mark (`test`), read only to tag its metrics.
   *   - UpdateItem in `TEAM#<teamId>` naming only BILLING_UPDATE_ATTRIBUTES,
   *     returning nothing.
   *   - PutItem in `OPAUDIT#<teamId>` naming only COMP_DISCOUNT_AUDIT_ATTRIBUTES,
   *     returning nothing: the operator audit of what it did about a comp's
   *     Stripe discount (`ops.comp.discount`, supply-checkout-6e4b). No read,
   *     update or delete there.
   */
  private addBillingEvents(config: DeploymentConfig, table: string, tableArn: string, region: string, tableKeyStatement: () => PolicyStatement) {
    const mode = stripeModeOf(config);
    const names = billingResourceNames(config.envName);
    const where = { partition: Aws.PARTITION, region, account: Aws.ACCOUNT_ID };
    const deadLetterQueue = new Queue(this, "BillingEventsDeadLetterQueue", {
      queueName: names.deadLetterQueue,
      fifo: true,
      encryption: QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(14),
    });
    Validations.of(deadLetterQueue).acknowledge({
      id: "AwsSolutions-SQS3",
      reason: "This is the dead-letter queue: it holds Stripe events the billing worker couldn't apply, for replay.",
    });
    const workerTimeout = Duration.seconds(30);
    const queue = new Queue(this, "BillingEventsQueue", {
      queueName: names.queue,
      fifo: true,
      encryption: QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      // Six times the worker's timeout, as Lambda recommends for an SQS event source
      visibilityTimeout: Duration.seconds(workerTimeout.toSeconds() * 6),
      retentionPeriod: Duration.days(4),
      deadLetterQueue: { queue: deadLetterQueue, maxReceiveCount: BILLING_MAX_RECEIVES },
    });

    const seatDeadLetterQueue = new Queue(this, "SeatSyncsDeadLetterQueue", {
      queueName: names.seatDeadLetterQueue,
      fifo: true,
      encryption: QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(14),
    });
    Validations.of(seatDeadLetterQueue).acknowledge({
      id: "AwsSolutions-SQS3",
      reason: "This is the dead-letter queue: it holds seat syncs the billing worker couldn't apply; the nightly reconciliation fixes their teams anyway.",
    });
    const seatQueue = new Queue(this, "SeatSyncsQueue", {
      queueName: names.seatQueue,
      fifo: true,
      // Deduplicated within a customer's group, so one sender can't drop another customer's sync by sending its ID first (supply-checkout-8jc.26)
      deduplicationScope: DeduplicationScope.MESSAGE_GROUP,
      fifoThroughputLimit: FifoThroughputLimit.PER_MESSAGE_GROUP_ID,
      encryption: QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      visibilityTimeout: Duration.seconds(workerTimeout.toSeconds() * 6),
      retentionPeriod: Duration.days(4),
      deadLetterQueue: { queue: seatDeadLetterQueue, maxReceiveCount: BILLING_MAX_RECEIVES },
    });

    const webhook = this.handler(
      "BillingWebhookFunction",
      "webhook",
      {
        memorySize: 256,
        description: "Stripe's webhook: verifies each event's signature and queues it (ADR 0009)",
        environment: { [STRIPE_ENV.mode]: mode, [BILLING_ENV.webhookSecretId]: stripeWebhookSecretParameter(config.envName, mode), [BILLING_ENV.queueUrl]: queue.queueUrl },
      },
      "billing",
    );
    webhook.addToRolePolicy(new PolicyStatement({ sid: "ReadStripeWebhookSecret", actions: ["ssm:GetParameter"], resources: [stripeWebhookSecretArn(where, config.envName, mode)] }));
    webhook.addToRolePolicy(new PolicyStatement({ sid: "QueueBillingEvents", actions: ["sqs:SendMessage"], resources: [queue.queueArn] }));

    const worker = this.handler(
      "BillingWorkerFunction",
      "worker-entry",
      {
        memorySize: 512,
        timeout: workerTimeout,
        description: "Applies queued Stripe events to teams' plans, seats and status, and emails owners (ADR 0009)",
        environment: { [API_ENV.tableName]: table, [STRIPE_ENV.secretId]: stripeSecretParameter(config.envName, mode), [STRIPE_ENV.mode]: mode },
      },
      "billing",
    );
    worker.addEventSource(new SqsEventSource(queue, { batchSize: 1, reportBatchItemFailures: true }));
    // Capped, so the nightly reconciliation's fan-out stays under Stripe's rate limit (SEAT_SYNC_MAX_CONCURRENCY)
    worker.addEventSource(new SqsEventSource(seatQueue, { batchSize: 1, reportBatchItemFailures: true, maxConcurrency: SEAT_SYNC_MAX_CONCURRENCY }));
    worker.addEnvironment(BILLING_ENV.seatQueueArn, seatQueue.queueArn);
    worker.addToRolePolicy(new PolicyStatement({ sid: "ReadStripeSecretKey", actions: ["ssm:GetParameter"], resources: [stripeSecretArn(where, config.envName, mode)] }));
    // Trial-ending, payment-failed and read-only emails to owners
    grantSendEmail(worker, config);
    const workerFnRole = worker.role;
    if (!workerFnRole) throw new Error("The billing worker has no role");
    const tag = (key: string) => `\${aws:PrincipalTag/${key}}`;
    const tags = Object.values(BILLING_WORKER_TAGS);
    const team = `TEAM#${tag(BILLING_WORKER_TAGS.teamId)}`;
    const role = new Role(this, "BillingWorkerRole", {
      description: "Assumed by the billing worker per event, tagged with the event, its Stripe customer and the customer's team: the event's records, the link, and the team's billing attributes",
      maxSessionDuration: Duration.hours(1),
      assumedBy: new ArnPrincipal(workerFnRole.roleArn)
        .withConditions({
          StringLike: Object.fromEntries(tags.map((key) => [`aws:RequestTag/${key}`, "?*"])),
          "ForAllValues:StringEquals": { "aws:TagKeys": tags },
        })
        .withSessionTags(),
      inlinePolicies: {
        BillingEventScope: new PolicyDocument({
          statements: [
            // Reads here require dynamodb:Select SPECIFIC_ATTRIBUTES, not IfExists (supply-checkout-3sv.24): a GetItem
            // without a projection may carry neither Select nor Attributes, and ForAllValues passes on an empty set, so
            // it would read the whole item. A projected GetItem carries it; each Query sends Select itself
            new PolicyStatement({
              sid: "EventRecordsRead",
              effect: Effect.ALLOW,
              actions: ["dynamodb:GetItem"],
              resources: [tableArn],
              conditions: {
                "ForAllValues:StringEquals": {
                  "dynamodb:LeadingKeys": [`${WEBHOOK_RECORD_PREFIX}${tag(BILLING_WORKER_TAGS.eventId)}`],
                  "dynamodb:Attributes": [...WEBHOOK_RECORD_ATTRIBUTES],
                },
                StringEquals: { "dynamodb:Select": "SPECIFIC_ATTRIBUTES" },
              },
            }),
            new PolicyStatement({
              sid: "EventRecordsOnly",
              effect: Effect.ALLOW,
              actions: ["dynamodb:PutItem"],
              resources: [tableArn],
              conditions: {
                "ForAllValues:StringEquals": {
                  "dynamodb:LeadingKeys": [`${WEBHOOK_RECORD_PREFIX}${tag(BILLING_WORKER_TAGS.eventId)}`],
                  "dynamodb:Attributes": [...WEBHOOK_RECORD_ATTRIBUTES],
                },
                StringEqualsIfExists: { "dynamodb:ReturnValues": "NONE" },
              },
            }),
            new PolicyStatement({
              sid: "StripeLinkTeamOnly",
              effect: Effect.ALLOW,
              actions: ["dynamodb:GetItem"],
              resources: [tableArn],
              conditions: {
                "ForAllValues:StringEquals": {
                  "dynamodb:LeadingKeys": [`${STRIPE_LINK_PREFIX}${tag(BILLING_WORKER_TAGS.stripeCustomer)}`],
                  "dynamodb:Attributes": [...STRIPE_LINK_READ_ATTRIBUTES],
                },
                StringEquals: { "dynamodb:Select": "SPECIFIC_ATTRIBUTES" },
              },
            }),
            new PolicyStatement({
              sid: "TeamBillingReadOnly",
              effect: Effect.ALLOW,
              actions: ["dynamodb:GetItem", "dynamodb:Query"],
              resources: [tableArn],
              conditions: {
                "ForAllValues:StringEquals": { "dynamodb:LeadingKeys": [team], "dynamodb:Attributes": [...BILLING_READ_ATTRIBUTES] },
                StringEquals: { "dynamodb:Select": "SPECIFIC_ATTRIBUTES" },
              },
            }),
            // A comp's Stripe discount (billing/comp-discount.ts): its outcome goes in the team's operator
            // audit. Put only (append-only; the operator audit watch alarms on any overwrite), only the
            // tagged team's partition, only an audit item's attributes, returning nothing
            new PolicyStatement({
              sid: "CompDiscountAuditPutOnly",
              effect: Effect.ALLOW,
              actions: ["dynamodb:PutItem"],
              resources: [tableArn],
              conditions: {
                "ForAllValues:StringEquals": { "dynamodb:LeadingKeys": [`${OPERATOR_AUDIT_PREFIX}${tag(BILLING_WORKER_TAGS.teamId)}`], "dynamodb:Attributes": [...COMP_DISCOUNT_AUDIT_ATTRIBUTES] },
                StringEqualsIfExists: { "dynamodb:ReturnValues": "NONE" },
              },
            }),
            new PolicyStatement({
              sid: "TeamBillingUpdateOnly",
              effect: Effect.ALLOW,
              actions: ["dynamodb:UpdateItem"],
              resources: [tableArn],
              conditions: {
                "ForAllValues:StringEquals": { "dynamodb:LeadingKeys": [team], "dynamodb:Attributes": [...BILLING_UPDATE_ATTRIBUTES] },
                StringEqualsIfExists: { "dynamodb:ReturnValues": "NONE" },
              },
            }),
            tableKeyStatement(),
          ],
        }),
      },
    });
    worker.addToRolePolicy(new PolicyStatement({ actions: ["sts:AssumeRole", "sts:TagSession"], resources: [role.roleArn] }));
    worker.addEnvironment(BILLING_ENV.workerRoleArn, role.roleArn);
    return { webhook, queue, deadLetterQueue, seatQueue, seatDeadLetterQueue, worker, role };
  }

  /**
   * The ops function and the operator-access role it assumes (ADR 0015),
   * primary region only. The function's own role can't reach the table: it
   * may assume the operator-access role (tagged with the team a comp changes,
   * or "."), and call AdminListGroupsForUser on the operator pool. The
   * operator-access role may:
   *
   * - Query GSI3's OPS#TEAMS, OPS#OWNERS#* and OPS#AUDIT#* partitions, and
   *   only for what the index projects (dynamodb:Select), so never a team's
   *   data (its projects, inventory or invites): no base-table read of a
   *   TEAM# partition.
   * - UpdateItem in the tagged team's partition, naming only COMP_ATTRIBUTES
   *   (dynamodb:Attributes) and returning at most those.
   * - PutItem and Query in OPAUDIT#* partitions, never update or delete.
   * - Query GSI1's IMPORTS#COMMITTING partition for STUCK_IMPORT_ATTRIBUTES,
   *   and UpdateItem in the tagged team's partition naming only its GSI1
   *   keys (IMPORT_INDEX_ATTRIBUTES): listing stuck imports and taking one
   *   out of the stuck-import check.
   * - Reports from Report an issue (supply-checkout-3sv.26): Query GSI1's
   *   FEEDBACK#STATUS#* partitions and GetItem in the tagged team's
   *   FEEDBACK# partition, naming only FEEDBACK_READ_ATTRIBUTES (a
   *   projection required), and UpdateItem there naming only
   *   FEEDBACK_STATUS_ATTRIBUTES, returning nothing old or whole.
   *
   * The function's own role may also call AdminGetUser on the app pool (and
   * nothing else there): a report's sender's verified email.
   */
  private addOps(config: DeploymentConfig, table: string, tableArn: string, tableKeyStatement: () => PolicyStatement) {
    const identity = identityOutputParameters(config.envName);
    const ssm = (name: string) => StringParameter.valueForStringParameter(this, name);
    const fn = this.handler(
      "OpsFunction",
      "ops",
      {
        memorySize: 512,
        description: "Platform operators: teams, comps and the operator audit (ADR 0015)",
        environment: {
          [API_ENV.tableName]: table,
          [API_ENV.opsIssuerUrl]: ssm(identity.opsIssuerUrl),
          [API_ENV.opsClientId]: ssm(identity.opsClientId),
          [API_ENV.opsUserPoolId]: ssm(identity.opsUserPoolId),
          [API_ENV.appUserPoolId]: ssm(identity.userPoolId),
        },
      },
      "operator",
    );
    const fnRole = fn.role;
    if (!fnRole) throw new Error("The ops function has no role");
    const tag = `\${aws:PrincipalTag/${OPS_SESSION_TAG}}`;
    const role = new Role(this, "OperatorAccessRole", {
      description: "Assumed by the ops function per request (ADR 0015): the operators' index, teams' receipt counts, one team's comp attributes, and append-only operator audit",
      maxSessionDuration: Duration.hours(1),
      assumedBy: new ArnPrincipal(fnRole.roleArn)
        .withConditions({
          StringLike: { [`aws:RequestTag/${OPS_SESSION_TAG}`]: "?*" },
          "ForAllValues:StringEquals": { "aws:TagKeys": [OPS_SESSION_TAG] },
        })
        .withSessionTags(),
      inlinePolicies: {
        OperatorScope: new PolicyDocument({
          statements: [
            new PolicyStatement({
              sid: "OpsIndexProjectionOnly",
              effect: Effect.ALLOW,
              actions: ["dynamodb:Query"],
              resources: [`${tableArn}/index/${GSI3}`],
              conditions: {
                "ForAllValues:StringLike": { "dynamodb:LeadingKeys": [OPS_TEAMS_PARTITION, `${OPS_OWNERS_PREFIX}*`, `${OPS_AUDIT_INDEX_PREFIX}*`] },
                StringEquals: { "dynamodb:Select": ["ALL_PROJECTED_ATTRIBUTES", "SPECIFIC_ATTRIBUTES"] },
              },
            }),
            // The comp: only UpdateItem, only the tagged team's partition,
            // only the comp attributes (and the keys, type and version its
            // condition names). No PutItem or DeleteItem there, which would
            // replace or remove whole items
            new PolicyStatement({
              sid: "CompAttributesOnly",
              effect: Effect.ALLOW,
              actions: ["dynamodb:UpdateItem"],
              resources: [tableArn],
              conditions: {
                "ForAllValues:StringEquals": {
                  "dynamodb:LeadingKeys": [`TEAM#${tag}`],
                  "dynamodb:Attributes": [...COMP_ATTRIBUTES],
                },
                StringEqualsIfExists: { "dynamodb:ReturnValues": ["NONE", "UPDATED_OLD", "UPDATED_NEW"] },
              },
            }),
            // Stuck imports (docs/journeys.md, J2): list GSI1's committing-imports
            // partition, naming only the keys and progress, as the scheduled
            // check does; and take one out of it by removing its GSI1 keys,
            // naming nothing else. The update's condition (GSI1PK is that
            // partition) keeps it to an import job: IAM can't limit the sort key
            new PolicyStatement({
              sid: "StuckImportsListOnly",
              effect: Effect.ALLOW,
              actions: ["dynamodb:Query"],
              resources: [`${tableArn}/index/${GSI1}`],
              conditions: {
                "ForAllValues:StringEquals": {
                  "dynamodb:LeadingKeys": [COMMITTING_IMPORTS_PARTITION],
                  "dynamodb:Attributes": [...STUCK_IMPORT_ATTRIBUTES],
                },
                StringEquals: { "dynamodb:Select": "SPECIFIC_ATTRIBUTES" },
              },
            }),
            new PolicyStatement({
              sid: "StuckImportIndexKeysOnly",
              effect: Effect.ALLOW,
              actions: ["dynamodb:UpdateItem"],
              resources: [tableArn],
              conditions: {
                "ForAllValues:StringEquals": {
                  "dynamodb:LeadingKeys": [`TEAM#${tag}`],
                  "dynamodb:Attributes": [...IMPORT_INDEX_ATTRIBUTES],
                },
                StringEqualsIfExists: { "dynamodb:ReturnValues": "NONE" },
              },
            }),
            // Teams' test marks (supply-checkout-o60.2): the Test badge on the list and a team's record.
            // GSI3 projects 20 attributes, the most it can, so the mark is read from the META items:
            // only BatchGetItem, only the keys and `test`, and only with a projection. Same residual
            // risk as the counters' statement below: a guessed key's existence, and its `test` if any
            new PolicyStatement({
              sid: "TeamTestMarksReadOnly",
              effect: Effect.ALLOW,
              actions: ["dynamodb:BatchGetItem"],
              resources: [tableArn],
              conditions: {
                "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["TEAM#*"] },
                "ForAllValues:StringEquals": { "dynamodb:Attributes": [...TEST_MARK_ATTRIBUTES] },
                StringEquals: { "dynamodb:Select": "SPECIFIC_ATTRIBUTES" },
              },
            }),
            // Teams' receipt counters (supply-checkout-wxx): a team's record shows its reads by
            // month and in its trial, and GET /ops/receipts ranks every team's month. Only
            // BatchGetItem (exact keys: no Query, so no listing of a team's sort keys), only
            // the keys and `receipts`, which only the USAGE# counters have, and only with a
            // projection (a read without one would return whole items). Residual risk, accepted:
            // IAM can't limit sort keys, so this role could confirm that a guessed key exists in
            // any TEAM# partition (it gets back PK and SK only, no other attributes)
            new PolicyStatement({
              sid: "TeamReceiptCountersReadOnly",
              effect: Effect.ALLOW,
              actions: ["dynamodb:BatchGetItem"],
              resources: [tableArn],
              conditions: {
                "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["TEAM#*"] },
                "ForAllValues:StringEquals": { "dynamodb:Attributes": [...RECEIPT_USAGE_ATTRIBUTES] },
                StringEquals: { "dynamodb:Select": "SPECIFIC_ATTRIBUTES" },
              },
            }),
            // Reports from Report an issue (supply-checkout-3sv.26), the operator page's side of
            // `npm run feedback`. Listing by status: GSI1's FEEDBACK#STATUS#* partitions only,
            // naming only a report's own attributes, with a projection required (StringEquals, not
            // IfExists, so a Query without Select is denied). Nothing else is in those partitions
            new PolicyStatement({
              sid: "FeedbackListReadOnly",
              effect: Effect.ALLOW,
              actions: ["dynamodb:Query"],
              resources: [`${tableArn}/index/${GSI1}`],
              conditions: {
                "ForAllValues:StringLike": { "dynamodb:LeadingKeys": [`${FEEDBACK_STATUS_PREFIX}*`] },
                "ForAllValues:StringEquals": { "dynamodb:Attributes": [...FEEDBACK_READ_ATTRIBUTES] },
                StringEquals: { "dynamodb:Select": "SPECIFIC_ATTRIBUTES" },
              },
            }),
            // One report: GetItem only (no Query, so no listing of a team's reports by key), in the
            // reports partition of the team the session is tagged with (the path's), projected
            new PolicyStatement({
              sid: "FeedbackReportReadOnly",
              effect: Effect.ALLOW,
              actions: ["dynamodb:GetItem"],
              resources: [tableArn],
              conditions: {
                "ForAllValues:StringEquals": {
                  "dynamodb:LeadingKeys": [`${FEEDBACK_PREFIX}${tag}`],
                  "dynamodb:Attributes": [...FEEDBACK_READ_ATTRIBUTES],
                },
                StringEquals: { "dynamodb:Select": "SPECIFIC_ATTRIBUTES" },
              },
            }),
            // Triage or dismiss it: UpdateItem only, in the tagged team's reports partition, naming
            // only the status fields (and the keys and type its condition names), never the text,
            // the sender or the expiry, and returning nothing old or whole. No PutItem or DeleteItem
            new PolicyStatement({
              sid: "FeedbackStatusOnly",
              effect: Effect.ALLOW,
              actions: ["dynamodb:UpdateItem"],
              resources: [tableArn],
              conditions: {
                "ForAllValues:StringEquals": {
                  "dynamodb:LeadingKeys": [`${FEEDBACK_PREFIX}${tag}`],
                  "dynamodb:Attributes": [...FEEDBACK_STATUS_ATTRIBUTES],
                },
                StringEqualsIfExists: { "dynamodb:ReturnValues": ["NONE", "UPDATED_OLD", "UPDATED_NEW"] },
              },
            }),
            new PolicyStatement({
              sid: "OperatorAuditAppendOnly",
              effect: Effect.ALLOW,
              actions: ["dynamodb:PutItem", "dynamodb:Query"],
              resources: [tableArn],
              conditions: { "ForAllValues:StringLike": { "dynamodb:LeadingKeys": [`${OPERATOR_AUDIT_PREFIX}*`] } },
            }),
            tableKeyStatement(),
          ],
        }),
      },
    });
    fn.addToRolePolicy(new PolicyStatement({ actions: ["sts:AssumeRole", "sts:TagSession"], resources: [role.roleArn] }));
    fn.addToRolePolicy(new PolicyStatement({ actions: ["cognito-idp:AdminListGroupsForUser"], resources: [ssm(identity.opsUserPoolArn)] }));
    // A report's sender's verified email (supply-checkout-3sv.26, backend/src/operator/reporter-email.ts): AdminGetUser
    // on the app pool only, one user by their sub. Never ListUsers, which would list every user's address. The ARN is
    // built from the pool ID the function calls with (watched by OperatorAuthorizerUserPoolId), not read from SSM
    const appPool = this.formatArn({ service: "cognito-idp", resource: "userpool", resourceName: ssm(identity.userPoolId) });
    fn.addToRolePolicy(new PolicyStatement({ sid: "ReadReportSender", actions: ["cognito-idp:AdminGetUser"], resources: [appPool] }));
    fn.addEnvironment(API_ENV.opsRoleArn, role.roleArn);
    // The ops restricted Stripe key (ADR 0015 §2, supply-checkout-6uw.4): this one parameter only, never the
    // billing functions' secret key. The owner stores it as a SecureString under the AWS managed key
    // alias/aws/ssm, which needs no KMS grant; until then a team's detail just has no Stripe part
    const mode = stripeModeOf(config);
    fn.addToRolePolicy(
      new PolicyStatement({
        sid: "ReadOpsStripeKey",
        actions: ["ssm:GetParameter"],
        resources: [stripeOpsKeySecretArn({ partition: Aws.PARTITION, region: this.region, account: Aws.ACCOUNT_ID }, config.envName, mode)],
      }),
    );
    fn.addEnvironment(OPS_STRIPE_ENV.secretId, stripeOpsKeySecretParameter(config.envName, mode));
    fn.addEnvironment(STRIPE_ENV.mode, mode);

    // The operator reopen function (supply-checkout-6uw.6). Reopening a team
    // removes its closure fields; IAM can't tell removing an attribute from
    // setting it, so a role that could reopen a team could also close one and
    // have the purge delete it. The operator-access role gets none of them.
    // This function, with no route and only the ops function allowed to
    // invoke it, takes plain values and only removes them. Like the others,
    // its own role can't reach the table: per request it assumes the
    // operator-reopen role, tagged with the team, which may GetItem and
    // UpdateItem only that team's items naming only REOPEN_ATTRIBUTES,
    // returning nothing, and put and query only that team's operator audit.
    const reopen = this.handler(
      "OpsReopenFunction",
      "reopen",
      { memorySize: 256, description: "Reopens a closed team for the ops function, audited (ADR 0015)", environment: { [API_ENV.tableName]: table } },
      "operator",
    );
    const reopenFnRole = reopen.role;
    if (!reopenFnRole) throw new Error("The reopen function has no role");
    const reopenRole = new Role(this, "OperatorReopenRole", {
      description: "Assumed by the operator reopen function per request, tagged with the team (ADR 0015): that team's closure fields, and its operator audit",
      maxSessionDuration: Duration.hours(1),
      assumedBy: new ArnPrincipal(reopenFnRole.roleArn)
        .withConditions({
          StringLike: { [`aws:RequestTag/${OPS_SESSION_TAG}`]: "?*" },
          "ForAllValues:StringEquals": { "aws:TagKeys": [OPS_SESSION_TAG] },
        })
        .withSessionTags(),
      inlinePolicies: {
        ReopenScope: new PolicyDocument({
          statements: [
            new PolicyStatement({
              sid: "ReopenClosureFieldsRead",
              effect: Effect.ALLOW,
              actions: ["dynamodb:GetItem"],
              resources: [tableArn],
              conditions: {
                "ForAllValues:StringEquals": {
                  "dynamodb:LeadingKeys": [`TEAM#${tag}`],
                  "dynamodb:Attributes": [...REOPEN_ATTRIBUTES],
                },
                // A GetItem without a projection names no attributes and would return the whole item: Select
                // must be SPECIFIC_ATTRIBUTES (a ProjectionExpression implies it), required, not IfExists
                // (supply-checkout-3sv.24)
                StringEquals: { "dynamodb:Select": "SPECIFIC_ATTRIBUTES" },
              },
            }),
            new PolicyStatement({
              sid: "ReopenClosureFieldsOnly",
              effect: Effect.ALLOW,
              actions: ["dynamodb:UpdateItem"],
              resources: [tableArn],
              conditions: {
                "ForAllValues:StringEquals": {
                  "dynamodb:LeadingKeys": [`TEAM#${tag}`],
                  "dynamodb:Attributes": [...REOPEN_ATTRIBUTES],
                },
                StringEqualsIfExists: { "dynamodb:ReturnValues": "NONE" },
              },
            }),
            new PolicyStatement({
              sid: "TeamOperatorAuditAppendOnly",
              effect: Effect.ALLOW,
              actions: ["dynamodb:PutItem", "dynamodb:Query"],
              resources: [tableArn],
              conditions: { "ForAllValues:StringEquals": { "dynamodb:LeadingKeys": [`${OPERATOR_AUDIT_PREFIX}${tag}`] } },
            }),
            tableKeyStatement(),
          ],
        }),
      },
    });
    reopen.addToRolePolicy(new PolicyStatement({ actions: ["sts:AssumeRole", "sts:TagSession"], resources: [reopenRole.roleArn] }));
    reopen.addEnvironment(API_ENV.opsReopenRoleArn, reopenRole.roleArn);
    // Only the ops function may invoke it, and only the unqualified function
    fn.addToRolePolicy(new PolicyStatement({ sid: "InvokeReopenOnly", actions: ["lambda:InvokeFunction"], resources: [reopen.functionArn] }));
    fn.addEnvironment(API_ENV.opsReopenFunction, reopen.functionName);
    return { fn, role, reopen, reopenRole };
  }

  /**
   * The receipts function and the receipt-access role it assumes (ADR 0008).
   *
   * - Like the data function, its own role can't reach the table (but for
   *   the password reset time, grantPasswordResetRead). Per request
   *   it assumes the receipt-access role tagged with the path's team and the
   *   caller (`teamId`, and `userId`: always the token's `sub`), which may
   *   read only that team's partition (the membership check, the team's
   *   allowance and the inventory it matches lines against), update only the
   *   receipt counters' attributes there (RECEIPT_USAGE_ATTRIBUTES), and
   *   update only the rate counters' attributes in the caller's own
   *   `RECEIPTRATE#<userId>` partition (RECEIPT_RATE_ATTRIBUTES), returning
   *   nothing, and update only the day's count's attributes in the shared
   *   `RECEIPTTRIALS` partition (RECEIPT_TRIAL_CAP_ATTRIBUTES, the account-wide
   *   trial cap), returning nothing. No puts, no deletes: reading a receipt
   *   saves nothing.
   * - Bedrock: InvokeModel on the receipt model's US inference profile in this
   *   region, and on its foundation model in each region the profile routes
   *   to (RECEIPT_MODEL_REGIONS), only when the call came through that profile
   *   (bedrock:InferenceProfileArn). No other model, no streaming, no `*`.
   * - 29 seconds, just under API Gateway's 30; the model call itself has a
   *   25-second deadline (backend/src/api/receipts-handler.ts).
   * - Reserved concurrency only when the `receiptsReservedConcurrency`
   *   context value is set (off by default): it caps how many reads run at
   *   once, but takes that many from the account's unreserved pool, which
   *   must keep 100, so it needs a concurrency quota the account may not have.
   */
  private addReceipts(table: string, tableArn: string, tableKeyStatement: () => PolicyStatement): { fn: NodejsFunction; role: Role } {
    const fn = this.handler("ReceiptsFunction", "receipts", {
      memorySize: 512,
      description: "Reads receipt photos with Claude on Bedrock for the review screen (ADR 0008); saves nothing",
      timeout: Duration.seconds(29),
      environment: {
        [API_ENV.tableName]: table,
        [API_ENV.receiptModelId]: RECEIPT_MODEL_ID,
        [API_ENV.receiptTrialReadsPerDay]: String(receiptTrialReadsPerDayFromContext(this.node)),
      },
      reservedConcurrentExecutions: receiptsReservedConcurrencyFromContext(this.node),
    });
    const fnRole = fn.role;
    if (!fnRole) throw new Error("The receipts function has no role");
    const teamTag = `\${aws:PrincipalTag/${RECEIPT_SESSION_TAGS.teamId}}`;
    const userTag = `\${aws:PrincipalTag/${RECEIPT_SESSION_TAGS.userId}}`;
    const sessionTags = Object.values(RECEIPT_SESSION_TAGS);
    const role = new Role(this, "ReceiptAccessRole", {
      description: "Assumed by the receipts function per request, tagged with the team and the caller: reads that team's items, counts its receipts and the caller's rate",
      maxSessionDuration: Duration.hours(1),
      assumedBy: new ArnPrincipal(fnRole.roleArn)
        .withConditions({
          // Every session names a team and a user, and nothing else
          StringLike: Object.fromEntries(sessionTags.map((key) => [`aws:RequestTag/${key}`, "?*"])),
          "ForAllValues:StringEquals": { "aws:TagKeys": sessionTags },
        })
        .withSessionTags(),
      inlinePolicies: {
        TeamReadAndReceiptCount: new PolicyDocument({
          statements: [
            // GetItem also covers TransactGetItems (the membership check); Query lists the inventory
            new PolicyStatement({
              sid: "TeamItemsReadOnly",
              effect: Effect.ALLOW,
              actions: ["dynamodb:GetItem", "dynamodb:Query"],
              resources: [tableArn],
              conditions: { "ForAllValues:StringEquals": { "dynamodb:LeadingKeys": [`TEAM#${teamTag}`] } },
            }),
            new PolicyStatement({
              sid: "ReceiptCountOnly",
              effect: Effect.ALLOW,
              actions: ["dynamodb:UpdateItem"],
              resources: [tableArn],
              conditions: {
                "ForAllValues:StringEquals": { "dynamodb:LeadingKeys": [`TEAM#${teamTag}`], "dynamodb:Attributes": [...RECEIPT_USAGE_ATTRIBUTES] },
                StringEqualsIfExists: { "dynamodb:ReturnValues": ["NONE", "UPDATED_NEW"] },
              },
            }),
            // The caller's per-user rate counters (supply-checkout-wxx): only UpdateItem
            // (alone or in a transaction), only the counters' attributes, nothing
            // returned, and only in the partition of the session's user
            new PolicyStatement({
              sid: "CallerReceiptRateOnly",
              effect: Effect.ALLOW,
              actions: ["dynamodb:UpdateItem"],
              resources: [tableArn],
              conditions: {
                "ForAllValues:StringEquals": { "dynamodb:LeadingKeys": [`${RECEIPT_RATE_PREFIX}${userTag}`], "dynamodb:Attributes": [...RECEIPT_RATE_ATTRIBUTES] },
                StringEqualsIfExists: { "dynamodb:ReturnValues": "NONE" },
              },
            }),
            // The account's trial reads for the day (supply-checkout-i1d.3): one fixed
            // partition shared by every trial team, only UpdateItem, only the count's
            // attributes, nothing returned. A session can move the count (as every
            // trial read does) but read nothing from it and write nothing else
            new PolicyStatement({
              sid: "TrialReceiptCapOnly",
              effect: Effect.ALLOW,
              actions: ["dynamodb:UpdateItem"],
              resources: [tableArn],
              conditions: {
                "ForAllValues:StringEquals": { "dynamodb:LeadingKeys": [RECEIPT_TRIAL_CAP_PARTITION], "dynamodb:Attributes": [...RECEIPT_TRIAL_CAP_ATTRIBUTES] },
                StringEqualsIfExists: { "dynamodb:ReturnValues": "NONE" },
              },
            }),
            tableKeyStatement(),
          ],
        }),
      },
    });
    fn.addToRolePolicy(new PolicyStatement({ actions: ["sts:AssumeRole", "sts:TagSession"], resources: [role.roleArn] }));
    fn.addEnvironment(API_ENV.receiptRoleArn, role.roleArn);

    // Invoking through an inference profile needs InvokeModel on the profile and
    // on its foundation model in every region the profile may route to (ADR 0008)
    const profileArn = Stack.of(this).formatArn({ service: "bedrock", resource: "inference-profile", resourceName: RECEIPT_MODEL_ID });
    fn.addToRolePolicy(new PolicyStatement({ sid: "InvokeReceiptProfile", actions: ["bedrock:InvokeModel"], resources: [profileArn] }));
    fn.addToRolePolicy(
      new PolicyStatement({
        sid: "InvokeReceiptModelThroughProfile",
        actions: ["bedrock:InvokeModel"],
        resources: RECEIPT_MODEL_REGIONS.map((r) => `arn:${Stack.of(this).partition}:bedrock:${r}::foundation-model/${foundationModelOf(RECEIPT_MODEL_ID)}`),
        conditions: { StringEquals: { "bedrock:InferenceProfileArn": profileArn } },
      }),
    );
    return { fn, role };
  }

  /**
   * Lets a function refuse a session from before the caller's last password
   * reset (backend/src/api/session-reset.ts, supply-checkout-6uw.33), with its
   * own role: GetItem naming only the keys and `passwordResetAt`
   * (PASSWORD_RESET_RECORD_ATTRIBUTES, which no other item has), and only
   * projected (dynamodb:Select SPECIFIC_ATTRIBUTES required), in `USER#` partitions, and the table's key through DynamoDB. No other
   * action, attribute or partition. The function's own role has no per-user
   * session, so IAM can't name the caller or the sort key: the code reads
   * only `USER#<sub>` / `PASSWORD_RESET` for the verified token's `sub`, and
   * all any other read could see is when another user last reset their
   * password.
   */
  private grantPasswordResetRead(fn: NodejsFunction, tableArn: string, tableKeyStatement: () => PolicyStatement): void {
    fn.addToRolePolicy(
      new PolicyStatement({
        sid: "ReadPasswordResetTime",
        effect: Effect.ALLOW,
        actions: ["dynamodb:GetItem"],
        resources: [tableArn],
        conditions: {
          "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["USER#*"] },
          "ForAllValues:StringEquals": { "dynamodb:Attributes": [...PASSWORD_RESET_RECORD_ATTRIBUTES] },
          // Required, not IfExists: a GetItem without a projection may carry neither key, and would read the whole item
          StringEquals: { "dynamodb:Select": "SPECIFIC_ATTRIBUTES" },
        },
      }),
    );
    fn.addToRolePolicy(tableKeyStatement());
  }

  /**
   * Profile photos (supply-checkout-6uw.30, backend/src/photos): the account
   * function's own role may put, get (which presigned URLs are signed for)
   * and delete objects under photos/ in the primary region's photos bucket,
   * and nothing else of it: no ListBucket, no other prefix, no ACL, tagging
   * or version actions. The object names a random photo ID that the function
   * chooses at run time, so IAM can't narrow it further than the prefix.
   */
  private grantPhotos(fn: NodejsFunction, config: DeploymentConfig): void {
    const bucket = photosBucketName(config.envName, config.primaryRegion, Aws.ACCOUNT_ID);
    fn.addToRolePolicy(
      new PolicyStatement({
        sid: "ProfilePhotos",
        effect: Effect.ALLOW,
        actions: ["s3:PutObject", "s3:GetObject", "s3:DeleteObject"],
        resources: [`arn:${Aws.PARTITION}:s3:::${bucket}/${PHOTO_PREFIX}*`],
      }),
    );
    Validations.of(fn.role as Role).acknowledge({
      id: `AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:s3:::${photosBucketName(config.envName, config.primaryRegion, "<AWS::AccountId>")}/${PHOTO_PREFIX}*]`,
      reason: `Each photo is its own object, named by a random ID the function chooses at run time; the grant is Put, Get and Delete under ${PHOTO_PREFIX} only`,
    });
    fn.addEnvironment(PHOTOS_ENV.bucket, bucket);
    fn.addEnvironment(PHOTOS_ENV.region, config.primaryRegion);
  }

  /** A function from backend/src/<dir>/<name>.ts. */
  private handler(
    id: string,
    name: string,
    props: { memorySize: number; description: string; environment: Record<string, string>; timeout?: Duration; reservedConcurrentExecutions?: number },
    dir = "api",
  ): NodejsFunction {
    // Its own log group and a role that can write only to it (instead of
    // AWSLambdaBasicExecutionRole, which allows every log group)
    const logGroup = new LogGroup(this, `${id}Logs`, { retention: LOG_RETENTION });
    const role = new Role(this, `${id}Role`, {
      assumedBy: new ServicePrincipal("lambda.amazonaws.com"),
      description: `Execution role for the ${name} function`,
    });
    role.addToPolicy(new PolicyStatement({ actions: ["logs:CreateLogStream", "logs:PutLogEvents"], resources: [logGroup.logGroupArn] }));
    return new NodejsFunction(this, id, {
      role,
      logGroup,
      entry: `${BACKEND}src/${dir}/${name}.ts`,
      projectRoot: BACKEND,
      depsLockFilePath: `${BACKEND}package-lock.json`,
      runtime: Runtime.NODEJS_24_X,
      architecture: Architecture.ARM_64,
      memorySize: props.memorySize,
      timeout: props.timeout ?? Duration.seconds(10),
      ...(props.reservedConcurrentExecutions === undefined ? {} : { reservedConcurrentExecutions: props.reservedConcurrentExecutions }),
      description: props.description,
      environment: { NODE_OPTIONS: "--enable-source-maps", ...props.environment },
      bundling,
    });
  }

  /** The `live` alias the API invokes, which CodeDeploy will shift between versions (ADR 0012). */
  private live(fn: NodejsFunction): IFunction {
    return new Alias(this, `${fn.node.id}Live`, { aliasName: "live", version: fn.currentVersion });
  }
}
