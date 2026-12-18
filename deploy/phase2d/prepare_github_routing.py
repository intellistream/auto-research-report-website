"""Prepare a private Xray candidate for the workbench's pinned GitHub connections."""

import argparse
import json
import os
from pathlib import Path


def configure(config):
    matches = [
        item
        for item in config["inbounds"]
        if str(item.get("port")) == "18080" and item.get("listen") == "127.0.0.1"
    ]
    if len(matches) != 1 or matches[0].get("protocol") != "socks":
        raise ValueError("expected one loopback SOCKS/HTTP listener on port 18080")
    routing = config["routing"]
    if routing.get("domainStrategy", "AsIs") != "AsIs":
        raise ValueError("keep numeric destinations with AsIs routing")

    # This listener is shared. Preserve every other domain's existing routing.
    excluded = {"full:opencode.ai"}
    github_route = False
    for rule in routing["rules"]:
        for domain in rule.get("domain", []):
            if domain == "domain:github.com" and rule.get("outboundTag"):
                github_route = True
            elif domain.startswith(("domain:", "full:")):
                excluded.add(domain)
            else:
                raise ValueError("review non-literal domain rules before enabling TLS routing")
    if not github_route:
        raise ValueError("missing GitHub domain route")

    # Select the existing route from TLS SNI. Never replace the gateway's pinned IP.
    policy = {
        "enabled": True,
        "destOverride": ["tls"],
        "routeOnly": True,
        "domainsExcluded": sorted(excluded),
    }
    listener = matches[0]
    if "sniffing" in listener and listener["sniffing"] != policy:
        raise ValueError("review the existing sniffing policy before changing it")
    listener["sniffing"] = policy


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("candidate", type=Path)
    args = parser.parse_args()
    config = json.loads(args.source.read_bytes())
    configure(config)
    # Includes the upstream's private settings. Never print it or overwrite a live file.
    fd = os.open(args.candidate, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as output:
        json.dump(config, output, indent=2)
        output.write("\n")
