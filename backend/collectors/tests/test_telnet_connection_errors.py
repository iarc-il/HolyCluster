import asyncio
import errno
import socket
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, MagicMock, patch

from collectors.telnet import client as telnet


class TelnetConnectionErrorsTest(IsolatedAsyncioTestCase):
    async def collect_once(self, connect_errors):
        """Run one connection attempt to a host with one address per error."""
        addresses = [(f"192.0.2.{i + 1}", 8000) for i in range(len(connect_errors))]
        errors = dict(zip(addresses, connect_errors))

        async def sock_connect(sock, address):
            raise errors[address]

        loop = asyncio.get_running_loop()
        infos = [(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", address) for address in addresses]
        with (
            patch.object(loop, "getaddrinfo", AsyncMock(return_value=infos)),
            patch.object(loop, "sock_connect", side_effect=sock_connect),
            patch.object(telnet, "metrics", MagicMock()),
            patch.object(telnet, "open_task_log_file", return_value=MagicMock()),
            patch.object(telnet, "get_valkey_client", return_value=AsyncMock()),
            patch.object(telnet, "capture_exception") as capture,
            patch.object(telnet, "record_reconnect_failure", return_value=1) as reconnect_failure,
            patch.object(telnet.asyncio, "sleep", side_effect=asyncio.CancelledError),
        ):
            await telnet.telnet_and_collect("cluster.test", 8000, "", "/tmp", asyncio.Queue(), source="DXUSA")
        return capture, reconnect_failure

    async def test_every_address_unavailable_is_an_outage(self):
        capture, reconnect_failure = await self.collect_once(
            [
                ConnectionRefusedError(errno.ECONNREFUSED, "Connect call failed"),
                OSError(errno.ENETUNREACH, "Network is unreachable"),
            ]
        )
        capture.assert_not_called()
        reconnect_failure.assert_called_once()

    async def test_unexpected_error_on_one_address_remains_reported(self):
        unexpected = OSError(errno.EMFILE, "Too many open files")
        capture, reconnect_failure = await self.collect_once(
            [ConnectionRefusedError(errno.ECONNREFUSED, "Connect call failed"), unexpected]
        )
        capture.assert_called_once()
        self.assertEqual(capture.call_args.args[0].errno, errno.EMFILE)
        reconnect_failure.assert_not_called()
