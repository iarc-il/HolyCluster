"""Cross-check critical scrape target coverage in monitoring configuration."""

import json
import re
import unittest
from pathlib import Path

import yaml
from coverage_comparator.adapters import SERVICES
from coverage_comparator.metrics import SERVICE_ONLY_CAUSES
from prometheus_client import CollectorRegistry
from shared.request_guard import OutboundMetrics


BACKEND = Path(__file__).resolve().parents[1]
MONITORING = BACKEND / "infra/monitoring"


class MonitoringConfigTests(unittest.TestCase):
    def test_grafana_mcp_is_private_and_read_only(self):
        compose = yaml.safe_load((BACKEND / "docker-compose.yml").read_text())
        service = compose["services"]["grafana-mcp"]
        self.assertEqual(service["profiles"], ["grafana-mcp"])
        self.assertEqual(service["ports"], ["127.0.0.1:${GRAFANA_MCP_PORT:-8001}:8000"])
        self.assertEqual(service["image"], "grafana/mcp-grafana:2.3.0-alpine")
        self.assertTrue(service["read_only"])
        self.assertEqual(service["cap_drop"], ["ALL"])
        self.assertEqual(service["environment"]["GRAFANA_URL"], "http://grafana:3000/grafana")
        command = service["command"]
        self.assertIn("--disable-write", command)
        self.assertIn("--enable-query", command)
        self.assertIn("--usage-stats=disabled", command)
        self.assertIn(
            "--allowed-hosts=localhost:${GRAFANA_MCP_PORT:-8001},127.0.0.1:${GRAFANA_MCP_PORT:-8001},localhost:8000,127.0.0.1:8000",
            command,
        )
        self.assertIn("--enabled-tools=search,datasource,prometheus,dashboard,alerting,sql,navigation", command)
        entrypoint = service["entrypoint"][2]
        for name in ("GRAFANA_SERVICE_ACCOUNT_TOKEN", "MCP_GRAFANA_SERVER_TOKEN"):
            self.assertIn(f': "$${{{name}:?', entrypoint)
        self.assertIn('exec /app/mcp-grafana "$$@"', entrypoint)

    def test_coverage_dashboard_lists_every_fixed_service(self):
        dashboard = json.loads((MONITORING / "grafana/dashboards/spot-coverage.json").read_text())
        variables = {variable["name"]: variable for variable in dashboard["templating"]["list"]}
        service = variables["service"]
        self.assertEqual(tuple(service["query"].split(",")), SERVICES)
        self.assertEqual(
            tuple(option["value"] for option in service["options"] if option["value"] != "$__all"),
            SERVICES,
        )

    def test_coverage_dashboard_shows_every_missed_spot_cause(self):
        dashboard = json.loads((MONITORING / "grafana/dashboards/spot-coverage.json").read_text())
        panel = next(panel for panel in dashboard["panels"] if panel["title"] == "Spots we missed — selected range")
        shown = {
            cause
            for target in panel["targets"]
            for cause in re.findall(r'cause="([^"]+)"', target["expr"])
            if f"Value #{target['refId']}" in panel["transformations"][2]["options"]["renameByName"]
        }
        self.assertEqual(shown, set(SERVICE_ONLY_CAUSES))

    def test_missed_spot_examples_show_their_cause(self):
        dashboard = json.loads((MONITORING / "grafana/dashboards/spot-coverage.json").read_text())
        panels = {panel["title"]: panel for panel in dashboard["panels"]}
        examples = panels["Spots we missed — examples"]
        self.assertIn('cause AS "Cause"', examples["targets"][0]["rawSql"])
        summary = panels["Spots we missed — selected range"]
        labels = {
            causes[0]: summary["transformations"][2]["options"]["renameByName"][f"Value #{target['refId']}"]
            for target in summary["targets"]
            for causes in [re.findall(r'cause="([^"]+)"', target["expr"])]
            if len(causes) == 1
        }
        (override,) = [
            override
            for override in examples["fieldConfig"]["overrides"]
            if override["matcher"] == {"id": "byName", "options": "Cause"}
        ]
        mappings = override["properties"][0]["value"]
        shown = {
            value: option["text"]
            for mapping in mappings
            if mapping["type"] == "value"
            for value, option in mapping["options"].items()
        }
        self.assertEqual(shown, {cause: labels[cause] for cause in SERVICE_ONLY_CAUSES})

    def test_missed_spot_examples_show_only_real_problems(self):
        dashboard = json.loads((MONITORING / "grafana/dashboards/spot-coverage.json").read_text())
        panels = {panel["title"]: panel for panel in dashboard["panels"]}
        sql = panels["Spots we missed — examples"]["targets"][0]["rawSql"]
        causes = re.search(r"\bcause IN \(([^)]*)\)", sql)
        self.assertIsNotNone(causes, "Missed spot examples must filter by cause")
        # Banned spotters, web-only spots and malformed spots are expected drops, not problems.
        expected = {"banned", "web_only", "invalid_band", "invalid_callsign", "geo_error"}
        self.assertEqual(set(re.findall(r"'(\w+)'", causes.group(1))), set(SERVICE_ONLY_CAUSES) - expected)

    def test_dashboards_use_dynamic_navigation(self):
        dashboards = [json.loads(path.read_text()) for path in (MONITORING / "grafana/dashboards").glob("*.json")]

        for dashboard in dashboards:
            self.assertIn("HolyCluster", dashboard["tags"], dashboard["title"])
            self.assertEqual(len(dashboard["links"]), 1, dashboard["title"])
            link = dashboard["links"][0]
            self.assertEqual(link["type"], "dashboards", dashboard["title"])
            self.assertEqual(link["tags"], ["HolyCluster"], dashboard["title"])
            self.assertFalse(link["asDropdown"], dashboard["title"])

    def test_target_down_covers_deployed_scrape_jobs(self):
        alerts = yaml.safe_load((MONITORING / "grafana/provisioning/alerting/health.yml").read_text())
        rules = [rule for group in alerts["groups"] for rule in group["rules"]]
        target_rules = [rule for rule in rules if rule["uid"] == "hc-target-down"]
        self.assertEqual(len(target_rules), 1)
        queries = [data for data in target_rules[0]["data"] if data["refId"] == "A"]
        self.assertEqual(len(queries), 1)
        expression = queries[0]["model"]["expr"]
        selector = re.search(r"\bup\s*\{([^}]*)\}", expression)
        self.assertIsNotNone(selector, "Target-down query must select up metrics")
        matcher = re.search(r'\bjob\s*=~\s*"([^"]+)"', selector.group(1))
        self.assertIsNotNone(matcher, "Target-down query must explicitly match scrape jobs")
        alert_jobs = set(matcher.group(1).split("|"))

        scrape = yaml.safe_load((MONITORING / "victoriametrics/scrape.yml").read_text())
        scrape_jobs = {job["job_name"] for job in scrape["scrape_configs"]}
        compose = yaml.safe_load((BACKEND / "docker-compose.yml").read_text())
        deployed_jobs = scrape_jobs & set(compose["services"])
        self.assertTrue({"api", "collector", "coverage"} <= deployed_jobs)
        self.assertEqual(alert_jobs, deployed_jobs)

    def test_outbound_alerts_use_exported_metrics(self):
        alerts = yaml.safe_load((MONITORING / "grafana/provisioning/alerting/health.yml").read_text())
        rules = {rule["uid"]: rule for group in alerts["groups"] for rule in group["rules"]}
        registry = CollectorRegistry()
        OutboundMetrics(registry)
        exported = set()
        for family in registry.collect():
            exported.add(f"{family.name}_total" if family.type == "counter" else family.name)
        for uid, metrics in (
            ("hc-outbound-blocked", {"holycluster_outbound_blocked"}),
            (
                "hc-outbound-rate",
                {"holycluster_outbound_requests_total", "holycluster_outbound_expected_requests_per_hour"},
            ),
        ):
            with self.subTest(uid=uid):
                self.assertFalse(rules[uid]["isPaused"])
                expression = next(data for data in rules[uid]["data"] if data["refId"] == "A")["model"]["expr"]
                used = set(re.findall(r"holycluster_\w+", expression))
                self.assertEqual(used, metrics)
                self.assertLessEqual(used, exported)
