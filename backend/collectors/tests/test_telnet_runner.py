import asyncio
import os
from io import StringIO
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, patch

from collectors.telnet import runner as telnet_runner

CSV_PATH = os.path.join(os.path.dirname(telnet_runner.__file__), "telnet_servers.csv")


class TelnetRunnerTest(IsolatedAsyncioTestCase):
    def test_each_configured_server_has_its_own_ssid(self):
        servers = telnet_runner.get_telnet_clusters_list(CSV_PATH)
        ssids = [server["ssid"] for server in servers]
        self.assertEqual(len(ssids), len(set(ssids)))
        for ssid in ssids:
            self.assertIn(int(ssid), range(1, 16))

    def test_invalid_and_duplicate_ssids_are_rejected(self):
        for ssids in (("",), ("0",), ("16",), ("x",), ("1", "1")):
            rows = "".join(f"S{i}A,host{i},7300,{ssid}\n" for i, ssid in enumerate(ssids))
            csv = "name,hostname,port,ssid\n" + rows
            with self.subTest(ssids=ssids), patch("builtins.open", return_value=StringIO(csv)):
                with self.assertRaises(ValueError):
                    telnet_runner.get_telnet_clusters_list("unused.csv")

    async def test_each_server_logs_in_with_its_own_ssid(self):
        servers = [
            {"name": "DXUSA", "hostname": "host-a", "port": "7300", "ssid": "1"},
            {"name": "K7AR", "hostname": "host-b", "port": "7374", "ssid": "7"},
        ]
        with (
            patch.object(telnet_runner, "get_telnet_clusters_list", return_value=servers),
            patch.object(telnet_runner.os, "makedirs"),
            patch.object(telnet_runner, "prune_rotated_logs"),
            patch.object(telnet_runner, "open_log_file"),
            patch.object(telnet_runner, "telnet_and_collect", AsyncMock()) as collect,
            patch.object(telnet_runner.settings, "username_for_telnet_clusters", "4X0IARC"),
        ):
            await asyncio.gather(*telnet_runner.run_concurrent_telnet_connections(asyncio.Queue()))
        self.assertEqual([call.args[2] for call in collect.call_args_list], ["4X0IARC-1", "4X0IARC-7"])
