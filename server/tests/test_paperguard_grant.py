"""Functional issuer interop with OpenSSL. No real session, identities or keys."""

import base64
import json
import subprocess
import time
from types import SimpleNamespace

import pytest

from research_workbench.paperguard_grant import _sign


def test_grant_is_scoped_to_personal_checks(tmp_path):
    key = tmp_path / "history-signing.pem"
    tmp_path.chmod(0o700)
    subprocess.run(
        ["/usr/bin/openssl", "genrsa", "-out", str(key), "2048"],
        check=True,
        capture_output=True,
    )
    key.chmod(0o600)
    member = SimpleNamespace(status="active", user_id="test-owner")
    nonce = "a" * 43
    before = int(time.time())
    assertion = _sign(tmp_path, member, nonce)
    header, claims, signature = assertion.split(".")
    data = json.loads(base64.urlsafe_b64decode(claims + "==="))
    assert before + 30 <= data.pop("exp") <= time.time() + 30
    assert data == {
        "aud": "https://paperguard.sage.org.ai",
        "iss": "https://workbench.sage.org.ai",
        "sub": member.user_id,
        "jti": nonce,
    }
    pub, sig = tmp_path / "public.pem", tmp_path / "test.sig"
    sig.write_bytes(base64.urlsafe_b64decode(signature + "==="))
    subprocess.run(
        ["/usr/bin/openssl", "pkey", "-in", str(key), "-pubout", "-out", str(pub)],
        check=True,
        capture_output=True,
    )
    subprocess.run(
        ["/usr/bin/openssl", "dgst", "-sha256", "-verify", str(pub), "-signature", str(sig)],
        input=f"{header}.{claims}".encode("ascii"),
        capture_output=True,
        check=True,
    )
    member.status = "disabled"
    with pytest.raises(ValueError):
        _sign(tmp_path, member, nonce)
