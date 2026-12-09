"""One parse per child; limits apply before parser and imaging imports."""

import json
import resource
import sys

resource.setrlimit(resource.RLIMIT_AS, (1536 * 1024 * 1024, 1536 * 1024 * 1024))
resource.setrlimit(resource.RLIMIT_CPU, (150, 150))
resource.setrlimit(resource.RLIMIT_FSIZE, (64 * 1024 * 1024, 64 * 1024 * 1024))
resource.setrlimit(resource.RLIMIT_NOFILE, (128, 128))

from .errors import ParseError, issue  # noqa: E402
from .parsing import parse_document  # noqa: E402


def main():
    try:
        options = json.loads(sys.stdin.read(262144))
        result = parse_document(sys.argv[1], sys.argv[2], options)
        output = dict(ok=True, result=result)
    except ParseError as error:
        output = dict(ok=False, error=error.problem)
    except MemoryError:
        output = dict(ok=False, error=issue("parse_resource_limit", "service", retryable=True))
    except Exception:
        output = dict(ok=False, error=issue("parser_failed", "service", retryable=True))
    sys.stdout.write(json.dumps(output, ensure_ascii=False))


if __name__ == "__main__":
    main()
