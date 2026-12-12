# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: Apache-2.0
"""
CLOUDWATCH_APM_MODE with ADOT's bundled CloudWatch plugin for OpenTelemetry. The mock collector
receives both the Application Signals metrics and the OTLP metrics exporter output, so the tests tell
them apart by instrumentation scope.
"""
from typing import Dict, List, Set

from mock_collector_client import ResourceScopeMetric, ResourceScopeSpan
from requests import Response
from typing_extensions import override

from amazon.base.contract_test_base import ContractTestBase
from amazon.utils.application_signals_constants import AWS_LOCAL_SERVICE, ERROR_METRIC, FAULT_METRIC, LATENCY_METRIC
from opentelemetry.proto.trace.v1.trace_pb2 import Span

SPAN_METRICS_SCOPE: str = "cloudwatch.plugin.otel.span_metrics"
SPAN_METRICS_CALLS: str = "traces.span.metrics.calls"
APP_SIGNALS_SCOPE: str = "AwsSpanMetricsProcessor"
SPAN_MARKER: str = "aws.otel.span.metrics.schema"
APP_SIGNALS_METRICS: Set[str] = {LATENCY_METRIC, ERROR_METRIC, FAULT_METRIC}


class ApmModeTestBase(ContractTestBase):
    """Shared setup; subclasses set the mode. Has no tests of its own."""

    apm_mode: str = ""

    @override
    @staticmethod
    def get_application_image_name() -> str:
        return "aws-application-signals-tests-http-app"

    @override
    def get_application_network_aliases(self) -> List[str]:
        return ["backend"]

    @override
    def get_application_otel_service_name(self) -> str:
        return "apm-mode-" + self.apm_mode

    @override
    def get_application_extra_environment_variables(self) -> Dict[str, str]:
        # The base configuration sets OTEL_METRICS_EXPORTER=none explicitly, which turns span metrics
        # off with a warning. Point the OTLP metrics exporter at the mock collector (gRPC, like the
        # rest of the contract tests, so the mode's HTTP :4318 default does not apply).
        return {
            "CLOUDWATCH_APM_MODE": self.apm_mode,
            "OTEL_METRICS_EXPORTER": "otlp",
            "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT": "http://collector:4315",
        }

    def call_success(self) -> None:
        response: Response = self.send_request("GET", "success")
        self.assertEqual(200, response.status_code)

    @staticmethod
    def scopes_of(metrics: List[ResourceScopeMetric], metric_name: str) -> Set[str]:
        return {m.scope_metrics.scope.name for m in metrics if m.metric.name.lower() == metric_name.lower()}

    def assert_server_spans_marked(self, spans: List[ResourceScopeSpan]) -> None:
        server_spans = [s.span for s in spans if s.span.kind == Span.SPAN_KIND_SERVER]
        self.assertTrue(server_spans, "expected SERVER spans")
        for span in server_spans:
            keys = {kv.key for kv in span.attributes}
            self.assertIn(SPAN_MARKER, keys)
            self.assertIn(AWS_LOCAL_SERVICE, keys)


class ApmModeDualTest(ApmModeTestBase):
    """CLOUDWATCH_APM_MODE=dual: Application Signals metrics and the plugin span metrics."""

    apm_mode = "dual"

    def test_emits_application_signals_and_span_metrics(self):
        self.call_success()
        metrics: List[ResourceScopeMetric] = self.mock_collector_client.get_metrics(
            {LATENCY_METRIC, SPAN_METRICS_CALLS}
        )
        self.assertEqual({APP_SIGNALS_SCOPE}, self.scopes_of(metrics, LATENCY_METRIC))
        self.assertEqual({SPAN_METRICS_SCOPE}, self.scopes_of(metrics, SPAN_METRICS_CALLS))
        self.assert_server_spans_marked(self.mock_collector_client.get_traces())


class ApmModeV2Test(ApmModeTestBase):
    """CLOUDWATCH_APM_MODE=v2: only the plugin span metrics; spans keep the aws.* attributes."""

    apm_mode = "v2"

    def test_emits_only_span_metrics(self):
        self.call_success()
        metrics: List[ResourceScopeMetric] = self.mock_collector_client.get_metrics({SPAN_METRICS_CALLS})
        self.assertEqual({SPAN_METRICS_SCOPE}, self.scopes_of(metrics, SPAN_METRICS_CALLS))
        self.assertFalse([m for m in metrics if m.scope_metrics.scope.name == APP_SIGNALS_SCOPE])
        self.assertFalse([m for m in metrics if m.metric.name.lower() in APP_SIGNALS_METRICS])
        self.assert_server_spans_marked(self.mock_collector_client.get_traces())
