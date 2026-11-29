import asyncio
import csv
import os
import sys

from loguru import logger

from shared.logging import prune_rotated_logs

from ..logging_setup import open_log_file
from ..metrics import metrics, validate_telnet_source
from ..settings import settings
from .client import telnet_and_collect


def get_telnet_clusters_list(csv_path: str):
    servers = None
    try:
        with open(csv_path, "r") as f:
            filtered_lines = (line for line in f if not line.lstrip().startswith("#"))
            reader = csv.DictReader(filtered_lines)
            servers = list(reader)
            names = set()
            ssids = set()
            for server in servers:
                name = server.get("name")
                validate_telnet_source(name)
                if name in names:
                    raise ValueError("Duplicate Telnet source name")
                names.add(name)
                # Each node gets its own SSID so a callsign is never logged in on more than one node,
                # because the DX cluster network refuses a callsign on more than 3 nodes.
                ssid = server.get("ssid") or ""
                if not ssid.isdigit() or not 1 <= int(ssid) <= 15:
                    raise ValueError(f"Telnet source {name} needs an SSID from 1 to 15")
                if ssid in ssids:
                    raise ValueError("Duplicate Telnet source SSID")
                ssids.add(ssid)
            logger.debug(f"{servers=}")
    except FileNotFoundError:
        logger.error(f"The file {csv_path} was not found.")

    return servers


def run_concurrent_telnet_connections(output_queue: asyncio.Queue, spot_tracker=None):
    """
    Reads a list of Telnet servers from a CSV file and launches a separate
    async task to connect to each server concurrently.
    All tasks push spots to the shared output_queue.
    """
    if settings.username_for_telnet_clusters == "":
        logger.error("USERNAME_FOR_TELNET_CLUSTERS must not be empty")
        sys.exit(1)
    if "-" in settings.username_for_telnet_clusters:
        logger.error("USERNAME_FOR_TELNET_CLUSTERS must be a base callsign; each node adds its own SSID")
        sys.exit(1)

    script_dir = os.path.dirname(os.path.abspath(__file__))
    csv_path = os.path.join(script_dir, "telnet_servers.csv")
    logger.debug(f"{script_dir=}")
    logger.debug(f"{csv_path=}")

    global_log_filename = "all_clusters.log"
    log_dir = os.path.join(settings.log_dir, "collectors")
    logger.debug(f"{global_log_filename=}")
    logger.debug(f"{log_dir=}")
    os.makedirs(log_dir, exist_ok=True)
    telnet_log_dir = os.path.join(log_dir, "telnet")
    os.makedirs(telnet_log_dir, exist_ok=True)
    global_log_file = os.path.join(telnet_log_dir, global_log_filename)
    logger.debug(f"{telnet_log_dir=}")
    logger.debug(f"{global_log_file=}")

    servers = get_telnet_clusters_list(csv_path)
    for server in servers:
        metrics.register_telnet_source(server["name"])
    active_log_paths = [global_log_file]
    active_log_paths.extend(
        os.path.join(telnet_log_dir, server["hostname"], "cluster.log") for server in servers if server.get("hostname")
    )
    prune_rotated_logs(telnet_log_dir, max_bytes=settings.log_max_bytes, active_paths=active_log_paths)
    open_log_file(log_filename_prefix=global_log_file)
    tasks = []
    for server in servers:
        host = server.get("hostname")
        port = int(server.get("port"))
        if not host or not port:
            logger.error(f"Skipping server with missing host or port: {server}")
            continue

        cluster_log_dir = os.path.join(telnet_log_dir, host)
        logger.debug(f"{cluster_log_dir=}")
        os.makedirs(cluster_log_dir, exist_ok=True)

        task = asyncio.create_task(
            telnet_and_collect(
                host,
                port,
                f"{settings.username_for_telnet_clusters}-{server['ssid']}",
                cluster_log_dir,
                output_queue,
                source=server["name"],
                spot_tracker=spot_tracker,
            ),
            name=host,
        )
        tasks.append(task)
        logger.debug(f"Starting connection to {host}:{port}")

    return tasks
