"""Shared storage and worker admission checks for research and assistant writes."""

import shutil

from .archive_backup import RECOVERY_GENERATION_BLOCK


def storage_ready(config):
    try:
        return all(
            shutil.disk_usage(path).free >= config.minimum_free_bytes
            for path in (config.data_dir, config.artifact_root)
        )
    except OSError:
        return False


def generation_ready(state, worker):
    if worker is None or not callable(getattr(worker, "ready", None)):
        return False
    config = getattr(state, "workbench_config", None)
    return bool(
        not getattr(state, "maintenance_failed", False)
        and (
            config is None
            or (
                not getattr(config, "maintenance", False)
                and not (config.data_dir / RECOVERY_GENERATION_BLOCK).exists()
                and storage_ready(config)
            )
        )
        and worker.ready()
    )
