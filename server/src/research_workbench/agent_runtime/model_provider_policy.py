"""Closed provider pairs; self-hosted authorization is not a Go or ZDR claim."""

from dataclasses import dataclass, field
from urllib.parse import urlsplit

from ..retrieval.transport_security import SecretValue
from ..runner import read_gennova_9470_key

GENNOVA_PROVIDER = "gennova-9470"
GENNOVA_BASE_URL = "https://coder-9470.sage.org.ai/gennova-token/v1"
GENNOVA_MODEL = "DeepSeek-V4.1-Flash-1214-W8A8"
GENNOVA_CANONICAL_ID = "gennova-9470/" + GENNOVA_MODEL
GENNOVA_PRIVACY_POLICY = "owner_approved_self_hosted_store_false"
GENNOVA_PRICE_VERSION = "gennova-9470-zero-cash-v1"
GENNOVA_PROXY = "http://127.0.0.1:18081"
OPENCODE_BASE_URLS = frozenset(
    {"https://opencode.ai/inference/go/openai/v1", "https://opencode.ai/inference/go/v1"}
)
FLASH_MODEL = "deepseek-v4.1-flash"
SKIP_REASONS = frozenset({"off", "original_route", "output_limit", "context_limit"})


def validate_gennova_pair(base_url, model, provider=GENNOVA_PROVIDER):
    """No URL normalization, aliases, suffix checks, or cross-provider credentials."""
    try:
        parsed = urlsplit(base_url)
        valid = (
            provider == GENNOVA_PROVIDER
            and base_url == GENNOVA_BASE_URL
            and model == GENNOVA_MODEL
            and parsed.scheme == "https"
            and parsed.hostname == "coder-9470.sage.org.ai"
            and parsed.port in {None, 443}
            and parsed.path == "/gennova-token/v1"
            and not (parsed.username or parsed.password or parsed.query or parsed.fragment)
        )
    except (TypeError, ValueError):
        valid = False
    if not valid:
        raise ValueError("invalid_gennova_provider_pair")


@dataclass(frozen=True)
class ProviderCredential:
    provider: str
    secret: SecretValue = field(repr=False)

    def __post_init__(self):
        if self.provider != GENNOVA_PROVIDER or not isinstance(self.secret, SecretValue):
            raise ValueError("invalid_gennova_credential")
        value = self.secret.value
        if not value or len(value) > 8192 or any(not 33 <= ord(c) <= 126 for c in value):
            raise ValueError("invalid_gennova_credential")


@dataclass(frozen=True)
class Gennova9470Settings:
    mode: str = "off"
    api_key_file: str | None = field(default=None, repr=False)
    credential: ProviderCredential | None = field(default=None, repr=False)

    def __post_init__(self):
        if self.mode not in {"off", "primary"}:
            raise ValueError("invalid_gennova_mode")
        if self.mode == "primary" and not isinstance(self.credential, ProviderCredential):
            raise ValueError("missing_gennova_credential")

    @classmethod
    def from_env(cls, environment):
        mode = environment.get("WORKBENCH_GENNOVA_9470_MODE", "off")
        if mode == "off":
            # Do not even inspect a stale/absent path in the disabled mode.
            return cls()
        if mode != "primary":
            raise ValueError("invalid_gennova_mode")
        path = environment.get("WORKBENCH_GENNOVA_9470_API_KEY_FILE")
        key = read_gennova_9470_key(path)
        return cls(mode, path, ProviderCredential(GENNOVA_PROVIDER, SecretValue(key)))


@dataclass(frozen=True)
class RouteDecision:
    use_primary: bool
    skip_reason: str | None = None


def choose_route(settings, *, base_url, model, max_output_tokens, input_tokens=0):
    if settings.mode == "off":
        return RouteDecision(False, "off")
    if base_url not in OPENCODE_BASE_URLS or model != FLASH_MODEL:
        return RouteDecision(False, "original_route")
    if any(type(n) is not int or n < 0 for n in (max_output_tokens, input_tokens)):
        raise ValueError("invalid_gennova_budget")
    if not max_output_tokens:
        raise ValueError("invalid_gennova_budget")
    if max_output_tokens > 8192:
        return RouteDecision(False, "output_limit")
    if input_tokens + max_output_tokens > 131072:
        return RouteDecision(False, "context_limit")
    return RouteDecision(True)
