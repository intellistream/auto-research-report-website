"""The local send grant retry window must not be spent by grant preparation itself."""

import sqlite3
from types import SimpleNamespace

import pytest

from research_workbench.agent_runtime import answer_send
from research_workbench.agent_storage import optional_work


def busy_error():
    error = sqlite3.OperationalError("database is locked")
    error.sqlite_errorcode = sqlite3.SQLITE_BUSY
    return error


def fake_state(waits):
    event = SimpleNamespace(is_set=lambda: False, wait=waits.append)
    return SimpleNamespace(thread_cancel_event=event)


def test_slow_grant_then_first_busy_still_retries(monkeypatch):
    clock = [10.0]
    monkeypatch.setattr(answer_send, "monotonic", lambda: clock[0])
    waits, attempts = [], []

    def grant(service, state, call_id, answer_input):
        attempts.append(call_id)
        if len(attempts) == 1:
            # Replay/fences/connection setup can exceed the old entry-based window.
            clock[0] += 0.15
            raise busy_error()
        return "granted"

    monkeypatch.setattr(answer_send, "_grant", grant)
    state = fake_state(waits)

    assert answer_send.authorize_answer_send(object(), state, "call") == "granted"
    assert attempts == ["call", "call"]
    assert waits == [pytest.approx(0.005)]


def test_retry_window_is_bounded_after_first_busy(monkeypatch):
    clock = [10.0]
    monkeypatch.setattr(answer_send, "monotonic", lambda: clock[0])
    waits, attempts = [], []

    def grant(service, state, call_id, answer_input):
        attempts.append(call_id)
        clock[0] += 0.15
        raise busy_error()

    monkeypatch.setattr(answer_send, "_grant", grant)
    state = fake_state(waits)

    with pytest.raises(sqlite3.OperationalError):
        answer_send.authorize_answer_send(object(), state, "call")
    assert attempts == ["call", "call"]
    assert sum(waits) <= answer_send.ANSWER_SEND_RETRY_SECONDS


def test_retry_window_respects_optional_deadline(monkeypatch):
    clock = [10.0]
    monkeypatch.setattr(answer_send, "monotonic", lambda: clock[0])
    monkeypatch.setattr(optional_work, "monotonic", lambda: clock[0])
    waits, attempts = [], []

    def grant(service, state, call_id, answer_input):
        attempts.append(call_id)
        clock[0] += 0.02
        raise busy_error()

    monkeypatch.setattr(answer_send, "_grant", grant)
    state = fake_state(waits)
    token = answer_send.deadline.set(10.03)
    try:
        with pytest.raises(sqlite3.OperationalError):
            answer_send.authorize_answer_send(object(), state, "call")
    finally:
        answer_send.deadline.reset(token)
    assert attempts == ["call", "call"]
    assert sum(waits) <= 0.01


def test_non_retryable_error_is_not_retried(monkeypatch):
    monkeypatch.setattr(answer_send, "monotonic", lambda: 10.0)
    waits, attempts = [], []

    def grant(service, state, call_id, answer_input):
        attempts.append(call_id)
        raise sqlite3.OperationalError("no such table")

    monkeypatch.setattr(answer_send, "_grant", grant)
    state = fake_state(waits)

    with pytest.raises(sqlite3.OperationalError):
        answer_send.authorize_answer_send(object(), state, "call")
    assert attempts == ["call"]
    assert waits == []
