# AWS CDK v2 Blueprint (TypeScript & Python)

Teams standardizing on **AWS Cloud Development Kit (CDK v2)** instead of Terraform can deploy the exact same single-table, zero-`Scan`, `~$0/mo` idle MeterHold control plane directly from `aws-cdk-lib`—without installing any third-party CDK construct package.

Every resource below mirrors [`infra/terraform`](../../infra/terraform) 1-for-1:
- **DynamoDB (`PAY_PER_REQUEST`):** `PK` (`S`) / `SK` (`S`), Point-in-Time Recovery (PITR), AWS-managed SSE, `ttl` attribute, optional DynamoDB Streams (`NEW_AND_OLD_IMAGES`), and sparse `GSI1` (`INCLUDE`: `reservationId`, `tenantId`, `period`, `estMicroUsd`, `status`, `runId`, `rootRunId`).
- **Compute:** 512 MB `ARM_64` `NODEJS_22_X` Lambda (`index.handler`, 10s timeout) deployed from the official `v0.6.0` `lambda.zip` release asset (or local `pnpm run build:lambda`) with a 14-day CloudWatch LogGroup.
- **Zero-`Scan` Least-Privilege IAM:** Explicit `GetItem`, `PutItem`, `UpdateItem`, `TransactWriteItems` on the base table and `Query` strictly on `table/index/GSI1` *(do **not** call `table.grantReadWriteData(fn)`, which grants `dynamodb:Scan` and table-wide `Query`)*.
- **EventBridge & Ingress:** Dedicated EventBridge bus (`BudgetBreached`, `BudgetThresholdReached`), IAM-signed Function URL (`function_url`) or API Gateway HTTP API (`http_api`) with `AWS_IAM`, `ENFORCEMENT_MODE` (`"shadow"` or `"enforce"`), and opt-in CloudWatch ops alarms (`TreatMissingData.NOT_BREACHING`).

---

## 1. Fetch & Verify the `v0.6.0` `lambda.zip` Artifact

Download `lambda.zip` once in your CI pipeline (or build locally from source via `pnpm run build:lambda` -> `infra/terraform/build/`):

```bash
curl -fsSL -o lambda.zip.tmp -- "https://github.com/meterhold/meterhold/releases/download/v0.6.0/lambda.zip"
openssl dgst -sha256 -binary lambda.zip.tmp | openssl base64 -A
# Verify against the published release SHA-256 before moving into place:
mv -f lambda.zip.tmp lambda.zip
```

---

## 2. TypeScript AWS CDK v2 Stack (`aws-cdk-lib`)

```ts
import * as cdk from "aws-cdk-lib";
import * as apigwv2 from "aws-cdk-lib/aws-apigatewayv2";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as cw_actions from "aws-cdk-lib/aws-cloudwatch-actions";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as sns from "aws-cdk-lib/aws-sns";
import { Construct } from "constructs";

export interface MeterHoldStackProps extends cdk.StackProps {
  readonly namePrefix?: string;
  readonly environmentName?: string;
  /** Path to verified v0.6.0 lambda.zip (or directory containing index.mjs). */
  readonly lambdaAssetPath: string;
  readonly defaultHardCapUsd?: number;
  readonly defaultRunHardCapUsd?: number;
  readonly softWarnPct?: number;
  /** Start Day-1 rollouts in "shadow", then flip to "enforce" with zero table migration. */
  readonly enforcementMode?: "enforce" | "shadow";
  readonly autoThrottleOnSoftWarn?: boolean;
  readonly trustBaggageHeaders?: boolean;
  readonly enableLedgerStream?: boolean;
  /** Opt-in: standard AWS CloudWatch custom metric/alarm charges (~$2.10/mo outside Free Tier). */
  readonly enableOpsAlarms?: boolean;
  readonly ingressType?: "http_api" | "function_url";
  readonly alertWebhookSnsArn?: string;
  readonly sharedKeySecretArn?: string;
  readonly controlPlaneEventBusArn?: string;
}

export class MeterHoldStack extends cdk.Stack {
  public readonly table: dynamodb.Table;
  public readonly apiFunction: lambda.Function;
  public readonly eventBus: events.EventBus;
  public readonly endpointUrl: string;

  constructor(scope: Construct, id: string, props: MeterHoldStackProps) {
    super(scope, id, props);

    const prefix = props.namePrefix ?? "meterhold";
    const envName = props.environmentName ?? "prod";
    const baseName = `${prefix}-${envName}`;
    const ingressType = props.ingressType ?? "http_api";
    const enforcementMode = props.enforcementMode ?? "enforce";
    const defaultHardCapUsd = props.defaultHardCapUsd ?? 500;
    const softWarnPct = props.softWarnPct ?? 80;

    // 1. Single-table on-demand DynamoDB ledger + sparse GSI1 (includes rootRunId)
    this.table = new dynamodb.Table(this, "CapTable", {
      tableName: baseName,
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      partitionKey: { name: "PK", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "SK", type: dynamodb.AttributeType.STRING },
      timeToLiveAttribute: "ttl",
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      stream: props.enableLedgerStream ? dynamodb.StreamViewType.NEW_AND_OLD_IMAGES : undefined,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    this.table.addGlobalSecondaryIndex({
      indexName: "GSI1",
      partitionKey: { name: "GSI1PK", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "GSI1SK", type: dynamodb.AttributeType.NUMBER },
      projectionType: dynamodb.ProjectionType.INCLUDE,
      nonKeyAttributes: [
        "reservationId",
        "tenantId",
        "period",
        "estMicroUsd",
        "status",
        "runId",
        "rootRunId",
      ],
    });

    // 2. EventBridge bus + monthly threshold/breach rules
    this.eventBus = new events.EventBus(this, "CapBus", { eventBusName: baseName });
    const alertTopic = props.alertWebhookSnsArn
      ? sns.Topic.fromTopicArn(this, "AlertTopic", props.alertWebhookSnsArn)
      : undefined;

    for (const [ruleId, suffix, detailType] of [
      ["BudgetBreachedRule", "budget-breached", "BudgetBreached"],
      ["BudgetThresholdRule", "budget-threshold", "BudgetThresholdReached"],
    ] as const) {
      const rule = new events.Rule(this, ruleId, {
        ruleName: `${baseName}-${suffix}`,
        eventBus: this.eventBus,
        eventPattern: {
          source: ["compositelogic.meterhold"],
          detailType: [detailType],
        },
      });
      if (alertTopic) {
        rule.addTarget(new targets.SnsTopic(alertTopic));
      }
    }

    // 3. 14-day CloudWatch LogGroup + strict zero-Scan IAM role + 512 MB ARM64 Node.js 22 Lambda
    const logGroup = new logs.LogGroup(this, "LambdaLogs", {
      logGroupName: `/aws/lambda/${baseName}`,
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const role = new iam.Role(this, "LambdaRole", {
      roleName: baseName,
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
    });

    role.addToPolicy(
      new iam.PolicyStatement({
        sid: "TableItemWrites",
        actions: [
          "dynamodb:GetItem",
          "dynamodb:PutItem",
          "dynamodb:UpdateItem",
          "dynamodb:TransactWriteItems",
        ],
        resources: [this.table.tableArn],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: "OpenLeaseIndex",
        actions: ["dynamodb:Query"],
        resources: [`${this.table.tableArn}/index/GSI1`],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: "BudgetEvents",
        actions: ["events:PutEvents"],
        resources: [
          this.eventBus.eventBusArn,
          ...(props.controlPlaneEventBusArn ? [props.controlPlaneEventBusArn] : []),
        ],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: "FunctionLogs",
        actions: ["logs:CreateLogStream", "logs:PutLogEvents"],
        resources: [logGroup.logGroupArn],
      }),
    );
    if (props.sharedKeySecretArn) {
      role.addToPolicy(
        new iam.PolicyStatement({
          sid: "SharedKeySecret",
          actions: ["secretsmanager:GetSecretValue"],
          resources: [props.sharedKeySecretArn],
        }),
      );
    }

    this.apiFunction = new lambda.Function(this, "ApiFunction", {
      functionName: baseName,
      role,
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      handler: "index.handler",
      code: lambda.Code.fromAsset(props.lambdaAssetPath),
      memorySize: 512,
      timeout: cdk.Duration.seconds(10),
      logGroup,
      environment: {
        TABLE_NAME: this.table.tableName,
        EVENT_BUS_NAME: this.eventBus.eventBusName,
        DEFAULT_HARD_CAP_MICRO_USD: String(Math.floor(defaultHardCapUsd * 1_000_000)),
        BREACH_ALERT_COOLDOWN_SECONDS: "300",
        SOFT_WARN_PCT: String(softWarnPct),
        DEFAULT_RUN_HARD_CAP_MICRO_USD:
          props.defaultRunHardCapUsd === undefined
            ? ""
            : String(Math.floor(props.defaultRunHardCapUsd * 1_000_000)),
        CONTROL_PLANE_EVENT_BUS_ARN: props.controlPlaneEventBusArn ?? "",
        METERHOLD_SHARED_KEY_SECRET_ARN: props.sharedKeySecretArn ?? "",
        TRUST_BAGGAGE_HEADERS: props.trustBaggageHeaders ? "true" : "false",
        AUTO_THROTTLE_ON_SOFT_WARN: props.autoThrottleOnSoftWarn ? "true" : "false",
        ENFORCEMENT_MODE: enforcementMode,
      },
    });

    // 4. Ingress: IAM-signed Function URL or IAM-authorized API Gateway HTTP API
    if (ingressType === "function_url") {
      const fnUrl = this.apiFunction.addFunctionUrl({
        authType: lambda.FunctionUrlAuthType.AWS_IAM,
      });
      this.apiFunction.addPermission("AllowAccountFunctionUrl", {
        principal: new iam.AccountRootPrincipal(),
        action: "lambda:InvokeFunctionUrl",
        functionUrlAuthType: lambda.FunctionUrlAuthType.AWS_IAM,
      });
      this.apiFunction.addPermission("AllowAccountInvokeViaUrl", {
        principal: new iam.AccountRootPrincipal(),
        action: "lambda:InvokeFunction",
        invokedViaFunctionUrl: true,
      });
      this.endpointUrl = fnUrl.url;
    } else {
      const httpApi = new apigwv2.CfnApi(this, "HttpApi", {
        name: baseName,
        protocolType: "HTTP",
      });
      const integration = new apigwv2.CfnIntegration(this, "LambdaIntegration", {
        apiId: httpApi.ref,
        integrationType: "AWS_PROXY",
        integrationUri: this.apiFunction.functionArn,
        payloadFormatVersion: "2.0",
      });
      new apigwv2.CfnRoute(this, "DefaultRoute", {
        apiId: httpApi.ref,
        routeKey: "$default",
        target: `integrations/${integration.ref}`,
        authorizationType: "AWS_IAM",
      });
      const apiLogs = new logs.LogGroup(this, "HttpApiLogs", {
        logGroupName: `/aws/apigateway/${baseName}`,
        retention: logs.RetentionDays.TWO_WEEKS,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
      new apigwv2.CfnStage(this, "DefaultStage", {
        apiId: httpApi.ref,
        stageName: "$default",
        autoDeploy: true,
        accessLogSettings: {
          destinationArn: this.formatArn({
            service: "logs",
            resource: "log-group",
            resourceName: apiLogs.logGroupName,
            arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
          }),
          format: JSON.stringify({
            requestId: "$context.requestId",
            ip: "$context.identity.sourceIp",
            method: "$context.httpMethod",
            path: "$context.path",
            status: "$context.status",
          }),
        },
      });
      this.apiFunction.addPermission("AllowHttpApi", {
        principal: new iam.ServicePrincipal("apigateway.amazonaws.com"),
        action: "lambda:InvokeFunction",
        sourceArn: `arn:${this.partition}:execute-api:${this.region}:${this.account}:${httpApi.ref}/*/*`,
      });
      this.endpointUrl = httpApi.attrApiEndpoint;
    }

    // 5. Opt-in CloudWatch Logs metric filters & alarms (treatMissingData = NOT_BREACHING)
    if (props.enableOpsAlarms) {
      const metricNamespace = `MeterHold/${baseName}`;
      const filterSpecs = [
        ["InternalErrorFilter", "internal_error", "InternalErrorCount"],
        ["EventPublishFailedFilter", "event_publish_failed", "EventPublishFailedCount"],
        ["BudgetDeniedFilter", "budget_denied", "BudgetDeniedCount"],
        ["LateSettlementFilter", "late_settlement", "LateSettlementCount"],
        ["ShadowWouldDenyFilter", "shadow_would_deny", "ShadowWouldDenyCount"],
        ["ShadowWouldDowngradeFilter", "shadow_would_downgrade", "ShadowWouldDowngradeCount"],
      ] as const;

      for (const [filterId, eventName, metricName] of filterSpecs) {
        new logs.MetricFilter(this, filterId, {
          logGroup,
          metricNamespace,
          metricName,
          filterPattern: logs.FilterPattern.stringValue("$.event", "=", eventName),
          metricValue: "1",
        });
      }

      const alarms = [
        new cloudwatch.Alarm(this, "LambdaErrorsAlarm", {
          alarmName: `${baseName}-lambda-errors`,
          metric: this.apiFunction.metricErrors({
            period: cdk.Duration.minutes(5),
            statistic: "Sum",
          }),
          threshold: 0,
          evaluationPeriods: 1,
          comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
          treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        }),
        new cloudwatch.Alarm(this, "LambdaDurationP95Alarm", {
          alarmName: `${baseName}-lambda-duration-p95`,
          metric: this.apiFunction.metricDuration({
            period: cdk.Duration.minutes(5),
            statistic: "p95",
          }),
          threshold: 1000,
          evaluationPeriods: 2,
          comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
          treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        }),
        new cloudwatch.Alarm(this, "InternalErrorLogsAlarm", {
          alarmName: `${baseName}-internal-error-logs`,
          metric: new cloudwatch.Metric({
            namespace: metricNamespace,
            metricName: "InternalErrorCount",
            period: cdk.Duration.minutes(5),
            statistic: "Sum",
          }),
          threshold: 0,
          evaluationPeriods: 1,
          comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
          treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        }),
      ];

      if (alertTopic) {
        const snsAction = new cw_actions.SnsAction(alertTopic);
        for (const alarm of alarms) {
          alarm.addAlarmAction(snsAction);
        }
      }
    }

    new cdk.CfnOutput(this, "TableName", { value: this.table.tableName });
    new cdk.CfnOutput(this, "FunctionName", { value: this.apiFunction.functionName });
    new cdk.CfnOutput(this, "EventBusName", { value: this.eventBus.eventBusName });
    new cdk.CfnOutput(this, "EndpointUrl", { value: this.endpointUrl });
    if (this.table.tableStreamArn) {
      new cdk.CfnOutput(this, "TableStreamArn", { value: this.table.tableStreamArn });
    }
  }
}
```

---

## 3. Python AWS CDK v2 Stack (`aws-cdk-lib`)

```python
from __future__ import annotations

import json
import math
from aws_cdk import (
    ArnFormat,
    CfnOutput,
    Duration,
    RemovalPolicy,
    Stack,
    aws_apigatewayv2 as apigwv2,
    aws_cloudwatch as cloudwatch,
    aws_cloudwatch_actions as cw_actions,
    aws_dynamodb as dynamodb,
    aws_events as events,
    aws_events_targets as targets,
    aws_iam as iam,
    aws_lambda as lambda_,
    aws_logs as logs,
    aws_sns as sns,
)
from constructs import Construct


class MeterHoldStack(Stack):
    def __init__(
        self,
        scope: Construct,
        construct_id: str,
        *,
        lambda_asset_path: str,
        name_prefix: str = "meterhold",
        environment_name: str = "prod",
        default_hard_cap_usd: float = 500.0,
        default_run_hard_cap_usd: float | None = None,
        soft_warn_pct: int = 80,
        enforcement_mode: str = "enforce",
        auto_throttle_on_soft_warn: bool = False,
        trust_baggage_headers: bool = False,
        enable_ledger_stream: bool = False,
        enable_ops_alarms: bool = False,
        ingress_type: str = "http_api",
        alert_webhook_sns_arn: str | None = None,
        shared_key_secret_arn: str | None = None,
        control_plane_event_bus_arn: str | None = None,
        **kwargs,
    ) -> None:
        super().__init__(scope, construct_id, **kwargs)

        if enforcement_mode not in ("enforce", "shadow"):
            raise ValueError("enforcement_mode must be 'enforce' or 'shadow'")
        if ingress_type not in ("http_api", "function_url"):
            raise ValueError("ingress_type must be 'http_api' or 'function_url'")

        base_name = f"{name_prefix}-{environment_name}"

        # 1. Single-table on-demand DynamoDB ledger + sparse GSI1 (includes rootRunId)
        self.table = dynamodb.Table(
            self,
            "CapTable",
            table_name=base_name,
            billing_mode=dynamodb.BillingMode.PAY_PER_REQUEST,
            partition_key=dynamodb.Attribute(name="PK", type=dynamodb.AttributeType.STRING),
            sort_key=dynamodb.Attribute(name="SK", type=dynamodb.AttributeType.STRING),
            time_to_live_attribute="ttl",
            point_in_time_recovery_specification=dynamodb.PointInTimeRecoverySpecification(
                point_in_time_recovery_enabled=True
            ),
            encryption=dynamodb.TableEncryption.AWS_MANAGED,
            stream=(
                dynamodb.StreamViewType.NEW_AND_OLD_IMAGES
                if enable_ledger_stream
                else None
            ),
            removal_policy=RemovalPolicy.RETAIN,
        )
        self.table.add_global_secondary_index(
            index_name="GSI1",
            partition_key=dynamodb.Attribute(name="GSI1PK", type=dynamodb.AttributeType.STRING),
            sort_key=dynamodb.Attribute(name="GSI1SK", type=dynamodb.AttributeType.NUMBER),
            projection_type=dynamodb.ProjectionType.INCLUDE,
            non_key_attributes=[
                "reservationId",
                "tenantId",
                "period",
                "estMicroUsd",
                "status",
                "runId",
                "rootRunId",
            ],
        )

        # 2. EventBridge bus + monthly threshold/breach rules
        self.event_bus = events.EventBus(self, "CapBus", event_bus_name=base_name)
        alert_topic = (
            sns.Topic.from_topic_arn(self, "AlertTopic", alert_webhook_sns_arn)
            if alert_webhook_sns_arn
            else None
        )
        for rule_id, suffix, detail_type in (
            ("BudgetBreachedRule", "budget-breached", "BudgetBreached"),
            ("BudgetThresholdRule", "budget-threshold", "BudgetThresholdReached"),
        ):
            rule = events.Rule(
                self,
                rule_id,
                rule_name=f"{base_name}-{suffix}",
                event_bus=self.event_bus,
                event_pattern=events.EventPattern(
                    source=["compositelogic.meterhold"],
                    detail_type=[detail_type],
                ),
            )
            if alert_topic is not None:
                rule.add_target(targets.SnsTopic(alert_topic))

        # 3. 14-day CloudWatch LogGroup + strict zero-Scan IAM role + 512 MB ARM64 Node.js 22 Lambda
        log_group = logs.LogGroup(
            self,
            "LambdaLogs",
            log_group_name=f"/aws/lambda/{base_name}",
            retention=logs.RetentionDays.TWO_WEEKS,
            removal_policy=RemovalPolicy.DESTROY,
        )

        role = iam.Role(
            self,
            "LambdaRole",
            role_name=base_name,
            assumed_by=iam.ServicePrincipal("lambda.amazonaws.com"),
        )
        role.add_to_policy(
            iam.PolicyStatement(
                sid="TableItemWrites",
                actions=[
                    "dynamodb:GetItem",
                    "dynamodb:PutItem",
                    "dynamodb:UpdateItem",
                    "dynamodb:TransactWriteItems",
                ],
                resources=[self.table.table_arn],
            )
        )
        role.add_to_policy(
            iam.PolicyStatement(
                sid="OpenLeaseIndex",
                actions=["dynamodb:Query"],
                resources=[f"{self.table.table_arn}/index/GSI1"],
            )
        )
        bus_resources = [self.event_bus.event_bus_arn]
        if control_plane_event_bus_arn:
            bus_resources.append(control_plane_event_bus_arn)
        role.add_to_policy(
            iam.PolicyStatement(
                sid="BudgetEvents",
                actions=["events:PutEvents"],
                resources=bus_resources,
            )
        )
        role.add_to_policy(
            iam.PolicyStatement(
                sid="FunctionLogs",
                actions=["logs:CreateLogStream", "logs:PutLogEvents"],
                resources=[log_group.log_group_arn],
            )
        )
        if shared_key_secret_arn:
            role.add_to_policy(
                iam.PolicyStatement(
                    sid="SharedKeySecret",
                    actions=["secretsmanager:GetSecretValue"],
                    resources=[shared_key_secret_arn],
                )
            )

        self.api_function = lambda_.Function(
            self,
            "ApiFunction",
            function_name=base_name,
            role=role,
            runtime=lambda_.Runtime.NODEJS_22_X,
            architecture=lambda_.Architecture.ARM_64,
            handler="index.handler",
            code=lambda_.Code.from_asset(lambda_asset_path),
            memory_size=512,
            timeout=Duration.seconds(10),
            log_group=log_group,
            environment={
                "TABLE_NAME": self.table.table_name,
                "EVENT_BUS_NAME": self.event_bus.event_bus_name,
                "DEFAULT_HARD_CAP_MICRO_USD": str(math.floor(default_hard_cap_usd * 1_000_000)),
                "BREACH_ALERT_COOLDOWN_SECONDS": "300",
                "SOFT_WARN_PCT": str(soft_warn_pct),
                "DEFAULT_RUN_HARD_CAP_MICRO_USD": (
                    ""
                    if default_run_hard_cap_usd is None
                    else str(math.floor(default_run_hard_cap_usd * 1_000_000))
                ),
                "CONTROL_PLANE_EVENT_BUS_ARN": control_plane_event_bus_arn or "",
                "METERHOLD_SHARED_KEY_SECRET_ARN": shared_key_secret_arn or "",
                "TRUST_BAGGAGE_HEADERS": "true" if trust_baggage_headers else "false",
                "AUTO_THROTTLE_ON_SOFT_WARN": "true" if auto_throttle_on_soft_warn else "false",
                "ENFORCEMENT_MODE": enforcement_mode,
            },
        )

        # 4. Ingress: IAM-signed Function URL or IAM-authorized API Gateway HTTP API
        if ingress_type == "function_url":
            fn_url = self.api_function.add_function_url(
                auth_type=lambda_.FunctionUrlAuthType.AWS_IAM
            )
            self.api_function.add_permission(
                "AllowAccountFunctionUrl",
                principal=iam.AccountRootPrincipal(),
                action="lambda:InvokeFunctionUrl",
                function_url_auth_type=lambda_.FunctionUrlAuthType.AWS_IAM,
            )
            self.api_function.add_permission(
                "AllowAccountInvokeViaUrl",
                principal=iam.AccountRootPrincipal(),
                action="lambda:InvokeFunction",
                invoked_via_function_url=True,
            )
            self.endpoint_url = fn_url.url
        else:
            http_api = apigwv2.CfnApi(
                self,
                "HttpApi",
                name=base_name,
                protocol_type="HTTP",
            )
            integration = apigwv2.CfnIntegration(
                self,
                "LambdaIntegration",
                api_id=http_api.ref,
                integration_type="AWS_PROXY",
                integration_uri=self.api_function.function_arn,
                payload_format_version="2.0",
            )
            apigwv2.CfnRoute(
                self,
                "DefaultRoute",
                api_id=http_api.ref,
                route_key="$default",
                target=f"integrations/{integration.ref}",
                authorization_type="AWS_IAM",
            )
            api_logs = logs.LogGroup(
                self,
                "HttpApiLogs",
                log_group_name=f"/aws/apigateway/{base_name}",
                retention=logs.RetentionDays.TWO_WEEKS,
                removal_policy=RemovalPolicy.DESTROY,
            )
            apigwv2.CfnStage(
                self,
                "DefaultStage",
                api_id=http_api.ref,
                stage_name="$default",
                auto_deploy=True,
                access_log_settings=apigwv2.CfnStage.AccessLogSettingsProperty(
                    destination_arn=self.format_arn(
                        service="logs",
                        resource="log-group",
                        resource_name=api_logs.log_group_name,
                        arn_format=ArnFormat.COLON_RESOURCE_NAME,
                    ),
                    format=json.dumps(
                        {
                            "requestId": "$context.requestId",
                            "ip": "$context.identity.sourceIp",
                            "method": "$context.httpMethod",
                            "path": "$context.path",
                            "status": "$context.status",
                        }
                    ),
                ),
            )
            self.api_function.add_permission(
                "AllowHttpApi",
                principal=iam.ServicePrincipal("apigateway.amazonaws.com"),
                action="lambda:InvokeFunction",
                source_arn=f"arn:{self.partition}:execute-api:{self.region}:{self.account}:{http_api.ref}/*/*",
            )
            self.endpoint_url = http_api.attr_api_endpoint

        # 5. Opt-in CloudWatch Logs metric filters & alarms (TreatMissingData.NOT_BREACHING)
        if enable_ops_alarms:
            metric_namespace = f"MeterHold/{base_name}"
            for filter_id, event_name, metric_name in (
                ("InternalErrorFilter", "internal_error", "InternalErrorCount"),
                ("EventPublishFailedFilter", "event_publish_failed", "EventPublishFailedCount"),
                ("BudgetDeniedFilter", "budget_denied", "BudgetDeniedCount"),
                ("LateSettlementFilter", "late_settlement", "LateSettlementCount"),
                ("ShadowWouldDenyFilter", "shadow_would_deny", "ShadowWouldDenyCount"),
                ("ShadowWouldDowngradeFilter", "shadow_would_downgrade", "ShadowWouldDowngradeCount"),
            ):
                logs.MetricFilter(
                    self,
                    filter_id,
                    log_group=log_group,
                    metric_namespace=metric_namespace,
                    metric_name=metric_name,
                    filter_pattern=logs.FilterPattern.string_value("$.event", "=", event_name),
                    metric_value="1",
                )

            alarms = [
                cloudwatch.Alarm(
                    self,
                    "LambdaErrorsAlarm",
                    alarm_name=f"{base_name}-lambda-errors",
                    metric=self.api_function.metric_errors(
                        period=Duration.minutes(5),
                        statistic="Sum",
                    ),
                    threshold=0,
                    evaluation_periods=1,
                    comparison_operator=cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
                    treat_missing_data=cloudwatch.TreatMissingData.NOT_BREACHING,
                ),
                cloudwatch.Alarm(
                    self,
                    "LambdaDurationP95Alarm",
                    alarm_name=f"{base_name}-lambda-duration-p95",
                    metric=self.api_function.metric_duration(
                        period=Duration.minutes(5),
                        statistic="p95",
                    ),
                    threshold=1000,
                    evaluation_periods=2,
                    comparison_operator=cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
                    treat_missing_data=cloudwatch.TreatMissingData.NOT_BREACHING,
                ),
                cloudwatch.Alarm(
                    self,
                    "InternalErrorLogsAlarm",
                    alarm_name=f"{base_name}-internal-error-logs",
                    metric=cloudwatch.Metric(
                        namespace=metric_namespace,
                        metric_name="InternalErrorCount",
                        period=Duration.minutes(5),
                        statistic="Sum",
                    ),
                    threshold=0,
                    evaluation_periods=1,
                    comparison_operator=cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
                    treat_missing_data=cloudwatch.TreatMissingData.NOT_BREACHING,
                ),
            ]
            if alert_topic is not None:
                sns_action = cw_actions.SnsAction(alert_topic)
                for alarm in alarms:
                    alarm.add_alarm_action(sns_action)

        CfnOutput(self, "TableName", value=self.table.table_name)
        CfnOutput(self, "FunctionName", value=self.api_function.function_name)
        CfnOutput(self, "EventBusName", value=self.event_bus.event_bus_name)
        CfnOutput(self, "EndpointUrl", value=self.endpoint_url)
        if self.table.table_stream_arn:
            CfnOutput(self, "TableStreamArn", value=self.table.table_stream_arn)
```

---

## 4. Recommended Zero-Risk Day-1 Cutover Sequence

1. **Deploy in Observe-Only Shadow Mode (`enforcementMode: "shadow"`):** Every LLM call and `RunTranche` runs without `429` budget cutoffs or model downgrades while recording exact counterfactual `wouldBlockMicroUsd`, `shadowDeniedCount`, and `shadowDowngradedCount` (and still deduplicating paid tool actions).
2. **Inspect Shadow Telemetry & Export Reconciled GAAP Ledger:**
   ```bash
   npx meterhold@latest status --tenant acme-corp --table meterhold-prod
   npx meterhold@latest export-ledger --tenant acme-corp --table meterhold-prod --format csv > acme-ledger.csv
   ```
3. **Cut Over Per-Tenant or Globally to `"enforce"` (Zero Migration):**
   - Per-tenant pilot: keep `enforcementMode: "shadow"` or `"enforce"` and toggle individual tenants with `npx meterhold@latest set-state --tenant acme-corp --state SHADOW|ACTIVE --table meterhold-prod`.
   - Stack-wide cutover: redeploy CDK with `enforcementMode: "enforce"`. Because Shadow Mode commits standard `RES#` and `LEDGER` items without mutating `ACTIVE` status on soft-warn, cutover requires zero table cleanup.

See also [Security Review & IAM](../SECURITY_REVIEW.md), [Single-Table DynamoDB Data Model](../DATA_MODEL.md), [Python SDK Guide](./python-sdk.md), [`RunTranche` & Streams Guide](./run-tranche-and-streams.md), and [Troubleshooting](./troubleshooting.md).
