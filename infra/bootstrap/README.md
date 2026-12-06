# CI bootstrap

`ci-role.yaml` creates the only infrastructure that must exist before the first `sst deploy`
(ADR-0009, ADR-0007, `docs/architecture.md` §15 step 2):

- Permissions boundary `<app>-ci-boundary`, stamped on every role of the app by `infra/ci.ts`.
  Whatever policy a commit attaches, a role reaches only this app, one region, no IAM management
  and no role assumption.
- Deploy role `<app>-github-deploy`, assumed by `.github/workflows/deploy.yml` on `main`, with the
  managed policies `<app>-ci-deploy-{sst-home,app-resources,named,edge,dns-and-iam}`.
- Role `<app>-qa-runner`, assumed by `deploy.yml` (smoke) and `scenarios.yml` (full suite and
  evaluation) on `main`: it can only invoke `function:<app>-poc-qa-driver` and read the app's logs.
  Its sessions last up to two hours (`MaxSessionDuration: 7200`); `scenarios.yml` asks for
  `QA_RUNNER_SESSION_SECONDS` (repository variable, 3600 when unset): set it to 7200 after applying
  this template.
- Key-value store `<app>-poc-router`, the routing table of the Router (`infra/web.ts`).
- Response headers policy `<app>-poc-console` (CSP, HSTS, `X-Frame-Options DENY`, nosniff,
  referrer), which the deploy role cannot change. Its CSP is `CONSOLE_CSP` of `infra/ci-spec.ts`:
  uploads only to `Media`, images and audio only from `Media`, `Evidence` and `Seed` (the design
  partner's logos under `Seed/brand/`), scripts from the app and the AWS WAF SDK
  (`https://*.sdk.awswaf.com`) and calls to AWS WAF's token hosts (`https://*.token.awswaf.com`):
  the silent challenge of the sign-up (ADR-0025 §4; unused since the Router moved to the shared edge ACL
  `demos-borde`, which challenges nothing, ADR-0030). Wildcards because the integration URL is born
  with the web ACL, after this template is applied. The AWS WAF guide ("Using the JavaScript API
  with content security policies") allowlists the apex `https://*.awswaf.com` in `script-src`,
  `script-src-elem` and `connect-src`; the console narrows it to the SDK and token hosts it uses.
- Origin request policy `<app>-poc-api`: not referenced. It forwards the viewer's Host, and a
  Lambda URL answers 403 AccessDeniedException to it, so `/api/*` uses AWS's
  `AllViewerExceptHostHeader`, which also forwards `CloudFront-Viewer-Address`
  (`infra/web-spec.ts`). Removing it from the template deletes the policy: the operator's call.
- Optionally the GitHub OIDC provider, only for an account that has none.

Explanations live here, not in the template: CloudFormation accepts 51,200 bytes inline and IAM
6,144 characters per managed policy (`ci-role.test.ts` checks both; `ci-role-fences.test.ts` checks
every fixed name of `docs/architecture.md` §1 against a statement with its exact ARN).

## Parameters

| Parameter | Value | Notes |
|---|---|---|
| `AppName` | `aws-cds-hackathon-poc-cuadrilla` | Default; every name and fence derives from it |
| `BucketPrefix` | `aws-cds-hackathon-poc-cua` | Recomputed by `infra/ci-spec.test.ts` (`bucketPrefix`) |
| `AppDomain` | `cuadrilla.demo.craftech.io` | SES identity and DNS records |
| `AgentNamePrefix` | `aws_cds_hackathon_poc_cuadrilla` | Runtime AgentCore creates under the Harness |
| `GitHubOrg` / `GitHubRepo` | `craftech-io` / `aws-cds-hackathon-poc-cuadrilla` | Trust of both roles |
| `GitHubOrgId` / `GitHubRepoId` | Mandatory, numeric | Provided by the operator (`gh api …`); no default |
| `WhatsAppPhoneNumberArn` | Empty by default; set with the live transport (`docs/pending.md` P-01) | ARN of the app's own number; while empty, the boundary grants no End User Messaging Social action at all |
| `RouterCachePolicyId` | `none` | Only when a cache policy must be changed by id |

## How every statement is fenced

```text
The demos account is SHARED with another project, so every statement is scoped to this app:

  tag    aws:ResourceTag/sst:app = <app>, stamped by the provider default tags (sst.config.ts)
         and by infra/tags.ts on awsnative.*. Used wherever the service authorizes by tag
         (Lambda, SQS, SNS, EventBridge, Scheduler, Cognito, SES, Bedrock, AgentCore…).
  name   ARN prefix where the physical name keeps the app name whole (DynamoDB, SNS, SQS, event
         buses, schedule groups, the budget, CloudFront functions, the vector bucket kb-<app>-*,
         Transcribe jobs and vocabularies cuadrilla-poc-*), where tags cannot be used (S3, by
         BucketPrefix) or are not there yet (reads before and right after a create) or no longer
         (a deleted Lambda function, by BucketPrefix and its truncated name).
  path   every IAM role and policy of the app lives under /<app>/ (infra/ci.ts). The path is part
         of the ARN and cannot be forged with a tag, so it fences IAM.
  ARN    fixed names: the WhatsApp topic <app>-wa-inbound, the configuration set <app>-email-poc,
         the QA driver <app>-poc-qa-driver, the WhatsApp number (parameter), the Router key-value
         store and cache policy.
```

What each group of statements is for:

| Statement | Why |
|---|---|
| `TaggedAppResources` / `CreateTaggedAsThisApp` | Everything after creation only on resources tagged as the app; creation (including the manual's Knowledge Base) only when the request tags the new resource as the app. Ingestion jobs of `seed:load` act on the tagged Knowledge Base |
| `NamedAppResources` | DynamoDB tables `<app>-*`, buckets `<BucketPrefix>*` (S3 cannot be conditioned on tags; this covers `Manual/manual/*`, `Seed/*` and the vocabulary file `Seed/transcribe/*`, which Transcribe reads with the deploy role's credentials) and the vector bucket `kb-<app>-*` (S3 Vectors reserves every name that starts with `aws`) |
| `NoResourceLevelDeployVocabulary{Create,TagKeys,TagReads}` | Transcribe has no resource type for `CreateVocabulary`, `TagResource`, `UntagResource` and `ListTagsForResource`: `Resource *`, fenced by `aws:RequestTag/Project` on create, by `aws:TagKeys` (only the app's tag keys) on tag and untag; the tag read has no condition because the provider calls it right after the create and on every refresh. Same four statements in the deploy role and in the boundary |
| `VocabulariesOfThisApp` | `Get/Update/DeleteVocabulary` by ARN `vocabulary/cuadrilla-poc-*` |
| `TranscriptionJobsOfThisApp` / `NoResourceLevelRuntime` (boundary) | App roles read and delete only `transcription-job/cuadrilla-poc-*`; `StartTranscriptionJob` has no resource type, so it is on `*` in the boundary and fenced by output bucket and key in the role policies (`infra/iam-capabilities.ts`) |
| `WhatsAppOfThisNumber` (boundary) | `SendWhatsAppMessage`, `PostWhatsAppMessageMedia` and `GetWhatsAppMessageMedia` only on `WhatsAppPhoneNumberArn`; omitted while it is empty. No role ever gets `PutWhatsAppBusinessAccountEventDestinations` or a WABA association: the operator applies the event destination with `scripts/channels/waba-event-destination.ts` |
| `TopicsAndQueuesOfThisApp`, `SchedulerGroupsOfThisApp`, `EventBusesOfThisApp` | The provider reads a named topic, queue, group or bus before IAM can see its tags |
| `ProjectBudget` / `DenyBudgetsOfOtherProjects` | The app has no budget since P-07 (2026-10-14); the statement stays so the deploy can delete `<app>-poc-monthly`, and no other budget of the account is reachable. Drop it once `describe-budgets` no longer lists that budget |
| `DenyPublicFunctionUrlsBesidesTheEdge` | A Function URL with `AuthType NONE` only on `Bff`; the mocks, the QA driver and every other function keep `AWS_IAM` |
| `HarnessUnderlyingRuntime` | The runtime AgentCore creates under the Harness, named `harness_<AgentNamePrefix>*` |
| `CedarPoliciesOfThisAppsEngine` | Cedar policies are untaggable children of the engine and their names are unique across every engine of the account: only this app's engine (`<AgentNamePrefix>_<DeployStage>*`, named by `infra/policy-rules.ts`), the engine ARN itself included, never another app's |
| `AppInferenceProfileCreate` / `AppInferenceProfiles` | The app's inference profile `<app>-poc-sonnet-5-5` (ADR-0028): create and tag on `application-inference-profile/*` (plus the global profile and the foundation model it copies, which the create also authorizes) only when the request tags it `Project` = the app with no key outside the app's tag keys, in one statement so both conditions hold together; get, delete, list tags and untag only on a profile tagged `Project` = the app. Deploy role only (named-resources policy): no role of the app creates or deletes a profile. In the boundary, `InvokeModels` names `application-inference-profile/*` of the region (the Harness, Memory and `ToolEvidence` call through it) and their `bedrock:GetInferenceProfile` rides `TaggedAppResources`: the profile carries `sst:app` from the provider's default tags |
| `CloudControlTransport` | `awsnative.*` resources go through the Cloud Control API, IAM prefix `cloudformation` |
| Edge policy | CloudFront functions `<app>-poc-*`, the bootstrap key-value store and the declared cache policy only; reads of the origin request and cache policies of `/api/*` |
| `WebAclsOfThisApp` (edge policy) | Create, update, delete, tag and associate only the web ACLs `<app>-*` of both scopes (`<app>-poc-auth` on the user pool; it also deletes the old `<app>-poc-edge`). AWS WAF has no tag fence on create, so the fence is the name |
| `SharedEdgeWafLookup`, `SharedEdgeWafRead` (edge policy) | `ListWebACLs` on `*` and `GetWebACL` on `global/webacl/demos-borde/*` only: the deploy finds the account's shared edge ACL by name and puts its ARN on the Router's distribution (`cloudfront:UpdateDistribution`, already allowed). Never creates, changes or deletes it (ADR-0030) |
| `ManagedRuleGroupReads` (edge policy) | Read AWS's managed rule groups the ACLs reference (IP reputation, anonymous IP list, Bot Control) and check capacity. No action on AWS WAF API keys exists anywhere: no CAPTCHA (ADR-0025 §4) |
| `WebAclLookupByResource` (edge policy) | `GetWebACLForResource` on `*`: reading back the user pool's association asks for its ACL before knowing it (`webacl/*/*`); read only |
| `CognitoWebAclAssociation` | `AssociateWebACL` and `GetWebACLForResource` of Cognito on the account's pools: Cognito's check of the association does not see the pool's tags and the pool's ARN has an opaque id, so the fence is the web ACL (`WebAclsOfThisApp`) |
| `CognitoWebAclDisassociation` | `DisassociateWebACL` of Cognito only on a pool tagged `sst:app` = this app |
| `EventSourceMappingsOfThisApp` | Create, update and delete event source mappings only onto functions `<app>-*` (`lambda:FunctionArn`): the installer queue and the `Leads` stream |
| `GoneFunctionsOfThisApp` | `GetFunction`, `GetFunctionConfiguration` and `DeleteFunction` by name, only on a function with no `sst:app` tag (`Null`). A deleted function has no tag, so under `TaggedAppResources` alone the provider's wait after `DeleteFunction` got 403 instead of 404 and the function stayed in the SST state (`CostGuard`, 2026-10-18). SST cuts the app name in Lambda names (64 characters): `function:<BucketPrefix>*-poc-*` covers every function but the two triggers it cuts to 20 and 22 characters, named on their own (`…-poc-AuthPostConfirmationFunction-*`, `…-poc-AuthPostAuthenticationFunction-*`). `ci-role-fences.test.ts` recomputes every name |
| `SesEventDestinationsOfThisApp` | Event destinations only on the configuration set `<app>-email-poc`: EventBridge for ChannelEvents and CloudWatch by `kind` for the cut of the sign-up |
| `WebAclReadsOfThisApp` (boundary) | App roles may read only the app's pool web ACL (the QaDriver's `waf.probe`); the Router's ACL is the account's shared `demos-borde` (ADR-0030) |
| `sns:Publish` in `NoResourceLevelRuntime` (boundary) | An SMS straight to a phone number has no resource ARN (the SMS code of every sign-in, ADR-0029). Only the `Bff` holds it in its own policy, next to a Deny of every topic ARN (`infra/iam-capabilities.ts` `SMS_CODE_GRANTS`) |
| `NamedTargets` (boundary) | `GuestAccountDeletion` has the fixed name `<app>-poc-guest-account-deletion`: the operator invokes it by name (`npm run leads:delete`) and app roles only through their own grants. It also lets a role put events on the account's shared lead bus `demos-leads` (`events:PutEvents`, only that bus; ADR-0031): `LeadStream` holds it. One statement for both, to keep the boundary under 6,144 characters |

What is deliberately absent: every SES receipt-rule action and any inbound mail bucket (this app
never receives email, ADR-0003; the only active rule set of the account belongs to another project),
`phone-number-id/*`, and Amazon Polly (the synthetic voice notes are generated once by the operator
with `npm run seed:voices` and committed with their data sheet; CI never calls Polly).

## Apply

Once per account, operator present, never from CI. First the read-only pre-checks of step 0 (SES
in production, OIDC provider, SST bootstrap, models, cost tag). The active SES receipt rule set is
neither read nor touched: it belongs to the other project.

```bash
aws --profile craftech-demos sesv2 get-account
aws --profile craftech-demos iam list-open-id-connect-providers
aws --profile craftech-demos ssm get-parameter --name /sst/bootstrap --query Parameter.Name
```

Then the repository ids (`gh api orgs/craftech-io --jq .id` → 60447213 and
`gh api repos/craftech-io/aws-cds-hackathon-poc-cuadrilla --jq .id`) and the stack. Pass
`CreateOidcProvider=true` only when `token.actions.githubusercontent.com` is not listed. To enable
the live WhatsApp transport (P-01), apply again with `WhatsAppPhoneNumberArn=<arn of phoneNumbers[].arn>`.

```bash
aws --profile craftech-demos cloudformation deploy \
  --stack-name aws-cds-hackathon-poc-cuadrilla-ci-bootstrap \
  --template-file infra/bootstrap/ci-role.yaml \
  --capabilities CAPABILITY_NAMED_IAM \
  --parameter-overrides CreateOidcProvider=false GitHubOrgId=60447213 GitHubRepoId=<id> \
  --tags Project=aws-cds-hackathon-poc-cuadrilla ManagedBy=cloudformation Owner=craftech
```

The same command applies every later change. Edit statements, not the `Description` of a managed
policy: IAM cannot change it in place and the replacement fails with `already exists`.

**Wave 2b (own sign-up, WAF, leads).** The template changed (web ACLs, Cognito association, event
source mappings, SES event destinations, the CSP with AWS WAF's hosts and the origin request and
cache policies of `/api/*`; the cache policy keeps `Authorization` on the console's `GET` queries): the operator applies it again with the command above **before** the push that deploys
the wave, loads the new secrets `OriginVerifyKey` and `LeadConfig` (`infra/secrets.ts`), and checks
the new statements with `simulate-principal-policy` (below). Before the pool changes, the operator
records whether the live pool distinguishes case in usernames (it cannot change on an existing pool;
the email always arrives lowercased, so either value keeps one account per email):

```bash
aws --profile craftech-demos cognito-idp describe-user-pool --user-pool-id <id> --query UserPool.UsernameConfiguration
```

**Wave 3 (ADR-0028, the app's inference profile).** The template changed (`AppInferenceProfileCreate` and
`AppInferenceProfiles` in the deploy role, `application-inference-profile/*` in the boundary's `InvokeModels`): the
operator applies it again with the command above **before** the push that deploys the model change,
after the read-only pre-checks of `docs/architecture.md` §17 items 5 and 6 (global profile `ACTIVE`,
tokens-per-minute quota of Sonnet 5.5, and the AWS Marketplace subscription if it is the model's first
use in the account), and checks the new statements with `simulate-principal-policy` (below). The first
CI deploy after the model change may fail once on the Memory update (IAM propagation): rerun the job,
never a local deploy (`docs/architecture.md` §16). After the first deploy that creates the runtime, and
after every deploy that replaces it, the operator gives the `…-DEFAULT` log group of the runtime its 30
days (`docs/architecture.md` §17 item 15, `DEFAULT_RUNTIME_LOG_RETENTION` of `infra/agentcore-spec.ts`).

**Deleted functions (`GoneFunctionsOfThisApp`).** The named-resources policy changed: the operator
applies the template again with the command above before the next push, and checks it with
`simulate-principal-policy` (below). Until then the state-repair step of `deploy.yml` covers
`CostGuardFunction` only.

The SST bootstrap of the account and the stage passphrase are created by the operator's first
`npx sst secret set ... --stage poc` (step 3), never by CI.

## Verify

```bash
aws --profile craftech-demos iam get-role --role-name aws-cds-hackathon-poc-cuadrilla-github-deploy
aws --profile craftech-demos iam get-role --role-name aws-cds-hackathon-poc-cuadrilla-qa-runner
aws --profile craftech-demos iam get-policy --policy-arn arn:aws:iam::776805327629:policy/aws-cds-hackathon-poc-cuadrilla-ci-boundary
```

The deploy role must be denied on resources of the other project of the shared account and on the
receipt rule API:

```bash
aws --profile craftech-demos iam simulate-principal-policy \
  --policy-source-arn arn:aws:iam::776805327629:role/aws-cds-hackathon-poc-cuadrilla-github-deploy \
  --action-names dynamodb:Scan dynamodb:DeleteTable \
  --resource-arns <arn of a table of another project>
aws --profile craftech-demos iam simulate-principal-policy \
  --policy-source-arn arn:aws:iam::776805327629:role/aws-cds-hackathon-poc-cuadrilla-github-deploy \
  --action-names ses:SetActiveReceiptRuleSet ses:CreateReceiptRule
```

Repeat with `cloudfront:UpdateFunction` on a function ARN of another project, with
`budgets:ModifyBudget` on another budget, with `transcribe:DeleteVocabulary` on a vocabulary
outside `cuadrilla-poc-*`, and with `bedrock-agentcore:CreatePolicy`, `UpdatePolicy` and
`DeletePolicy` on a policy engine (and one of its policies) whose name does not start with
`aws_cds_hackathon_poc_cuadrilla_poc`. `simulate-principal-policy` does not model every condition key, so a real
deploy is the final check.

The wave-2b statements: the deploy role is allowed on its own web ACLs and denied on another's, and
has no action on AWS WAF API keys:

```bash
aws --profile craftech-demos iam simulate-principal-policy \
  --policy-source-arn arn:aws:iam::776805327629:role/aws-cds-hackathon-poc-cuadrilla-github-deploy \
  --action-names wafv2:CreateWebACL wafv2:UpdateWebACL wafv2:AssociateWebACL \
  --resource-arns                   arn:aws:wafv2:us-east-1:776805327629:regional/webacl/aws-cds-hackathon-poc-cuadrilla-poc-auth/x
aws --profile craftech-demos iam simulate-principal-policy \
  --policy-source-arn arn:aws:iam::776805327629:role/aws-cds-hackathon-poc-cuadrilla-github-deploy \
  --action-names wafv2:UpdateWebACL wafv2:DeleteWebACL wafv2:CreateAPIKey \
  --resource-arns <arn of a web ACL of another project>
```

The wave-3 statements: the deploy role creates an inference profile only with the app's `Project`
tag, and deletes only a profile tagged as the app:

```bash
aws --profile craftech-demos iam simulate-principal-policy \
  --policy-source-arn arn:aws:iam::776805327629:role/aws-cds-hackathon-poc-cuadrilla-github-deploy \
  --action-names bedrock:CreateInferenceProfile bedrock:TagResource \
  --resource-arns arn:aws:bedrock:us-east-1:776805327629:application-inference-profile/x \
  --context-entries "ContextKeyName=aws:RequestTag/Project,ContextKeyValues=aws-cds-hackathon-poc-cuadrilla,ContextKeyType=string" \
                    "ContextKeyName=aws:TagKeys,ContextKeyValues=Project,Stage,ContextKeyType=stringList"
aws --profile craftech-demos iam simulate-principal-policy \
  --policy-source-arn arn:aws:iam::776805327629:role/aws-cds-hackathon-poc-cuadrilla-github-deploy \
  --action-names bedrock:DeleteInferenceProfile \
  --resource-arns arn:aws:bedrock:us-east-1:776805327629:application-inference-profile/x \
  --context-entries "ContextKeyName=aws:ResourceTag/Project,ContextKeyValues=another-project,ContextKeyType=string"
```

The first must be `allowed` and the second `implicitDeny`.

`GoneFunctionsOfThisApp`: a function of this app that no longer exists (no tag in the context) is
`allowed`; the same name with another app's tag, and another app's name, are `implicitDeny`:

```bash
aws --profile craftech-demos iam simulate-principal-policy \
  --policy-source-arn arn:aws:iam::776805327629:role/aws-cds-hackathon-poc-cuadrilla-github-deploy \
  --action-names lambda:GetFunction lambda:GetFunctionConfiguration lambda:DeleteFunction \
  --resource-arns arn:aws:lambda:us-east-1:776805327629:function:aws-cds-hackathon-poc-cuadrilla-poc-CostGuardFunction-kunowwve \
                  arn:aws:lambda:us-east-1:776805327629:function:aws-cds-hackathon-po-poc-AuthPostAuthenticationFunction-x
aws --profile craftech-demos iam simulate-principal-policy \
  --policy-source-arn arn:aws:iam::776805327629:role/aws-cds-hackathon-poc-cuadrilla-github-deploy \
  --action-names lambda:GetFunction lambda:DeleteFunction \
  --resource-arns arn:aws:lambda:us-east-1:776805327629:function:aws-cds-hackathon-po-poc-AuthPostAuthenticationFunction-x \
  --context-entries "ContextKeyName=aws:ResourceTag/sst:app,ContextKeyValues=another-project,ContextKeyType=string"
aws --profile craftech-demos iam simulate-principal-policy \
  --policy-source-arn arn:aws:iam::776805327629:role/aws-cds-hackathon-poc-cuadrilla-github-deploy \
  --action-names lambda:GetFunction lambda:DeleteFunction \
  --resource-arns arn:aws:lambda:us-east-1:776805327629:function:aws-cds-hackathon-poc-other-poc-BffFunction-x
```

## Residual risks

Stated instead of hidden.

- **Demo recipients.** `ses:Recipients` in the runtime policies lists the SES mailbox simulator;
  the registered demo recipients of `SeedOverrides` are fenced in code (the recipient fence of the
  SES client), not in IAM, when the secret is not readable at deploy time.
- **Public Function URL.** `Bff` answers on a Function URL with `AuthType NONE` behind the Router
  and authenticates every call with the Cognito id token. Its name is fenced by
  `DenyPublicFunctionUrlsBesidesTheEdge`. Called directly it answers 403 before parsing: the Router
  adds `x-cuadrilla-origin` with `OriginVerifyKey` on every origin request. That value lives in the
  distribution's configuration, readable by whoever can read CloudFront in the account (ADR-0025,
  residual risk 2); rotating it is `sst secret set` and a deploy.
- **Managed rule group reads on `*`.** `ManagedRuleGroupReads` describes and lists AWS's managed
  rule groups account-wide; they are AWS's, carry no data of any project and grant nothing on a web
  ACL.
- **Managed rule set references.** `WebAclsOfThisApp` also lists `<scope>/managedruleset/*/*`,
  because AWS WAF authorizes `CreateWebACL` and `UpdateWebACL` on every managed rule group the ACL
  references; the same call is still authorized on the web ACL ARN, fenced by the app's prefix.
- **Cognito association on `userpool/*`.** The deploy role could attach one of this app's web ACLs
  to another project's pool (never another project's ACL, never a detach). Only this repository's
  IaC runs with the role.
- **Transcribe tagging on `*`.** `TagResource` with `aws:RequestTag/Project` could, in theory, tag
  a Transcribe resource of another project with this app's `Project`; it cannot remove or change
  that project's other tags (`aws:TagKeys` limits the keys) and grants nothing on it afterwards,
  because every later action is fenced by the `cuadrilla-poc-*` ARN.
- **Tag on create.** A service authorizes `TagResource` during a create call with the request tags
  only, which IAM cannot tell apart from tagging an existing untagged resource. A resource of
  another SST app carries its own `sst:app`, which the role cannot overwrite
  (`DenyRetaggingOtherApps`); an untagged resource of the listed services could be claimed.
  Closing that needs one account per project or an SCP.
- **Two Lambda names shorter than the app.** SST keeps only 20 and 22 characters of the app name in
  `AuthPostAuthentication` and `AuthPostConfirmation`, characters every app of the account shares, so
  another app with the same logical names and stage would match those two patterns. The `Null` tag
  condition keeps `GoneFunctionsOfThisApp` off every function another SST app owns (its `sst:app` is
  there); only a function that does not exist, or one created untagged outside SST, is reachable.
- **Account-wide actions** with no resource-level permissions (CloudFront creates, `sst-asset-*`
  objects, listings, the Transcribe actions above), each justified next to its statement.
- A missing permission fails closed: the deploy stops with AccessDenied naming the action. The
  fix is a new statement with its justification, scoped by tag, name, IAM path or ARN, never a
  broader wildcard.
