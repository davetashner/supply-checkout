import { Duration } from "aws-cdk-lib";
import { Metric } from "aws-cdk-lib/aws-cloudwatch";
import {
  type BusinessMetricName,
  METRICS_NAMESPACE,
  REGION_DIMENSION,
} from "../../../backend/src/observability/names.js";

// Metrics the alarms read, each for one region: each region's alarms read only
// their own region.

export const FIVE_MINUTES = Duration.minutes(5);

/**
 * A business metric the backend sends (backend/src/observability). Counts
 * add up (Sum); a gauge, such as a scheduled check's finding, is read at its
 * Maximum, and its SampleCount says whether the check ran at all.
 */
export function business(name: BusinessMetricName, region: string, period = FIVE_MINUTES, statistic: "Sum" | "Maximum" | "SampleCount" | "p95" = "Sum"): Metric {
  return new Metric({
    namespace: METRICS_NAMESPACE,
    metricName: name,
    dimensionsMap: { [REGION_DIMENSION]: region },
    statistic,
    period,
    region,
    label: `${name} (${region})`,
  });
}

/**
 * A Lambda metric across every function in the region: the account-level
 * series, which has no dimensions. The account holds only this app
 * (ADR 0003), so it is the app's total.
 */
export function lambda(name: "Invocations" | "Errors" | "Throttles" | "Duration", region: string, statistic = "Sum"): Metric {
  return new Metric({ namespace: "AWS/Lambda", metricName: name, statistic, period: FIVE_MINUTES, region, label: `Lambda ${name} (${region})` });
}

/** A metric of one HTTP API, across its routes (the ApiId dimension alone). */
export function apiGateway(name: "Count" | "5xx" | "4xx" | "Latency", apiId: string, region: string, statistic = "Sum", period = FIVE_MINUTES): Metric {
  return new Metric({ namespace: "AWS/ApiGateway", metricName: name, dimensionsMap: { ApiId: apiId }, statistic, period, region });
}
