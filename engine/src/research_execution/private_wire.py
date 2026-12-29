"""Bounded local duplex frames. Never log frames or accept executable objects."""

import ctypes
import json
import os
import socket
import stat
import struct
import sys
from pathlib import Path
from uuid import UUID

MAX_FRAME = 12 * 1024 * 1024


class ChannelUnavailable(Exception):
    def __init__(self):
        super().__init__("Private channel unavailable")


def require(value):
    if not value:
        raise ChannelUnavailable()


def unique(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs))
    return result


def decode(raw):
    def invalid(_):
        raise ChannelUnavailable()

    return json.loads(raw.decode("utf-8"), object_pairs_hook=unique, parse_constant=invalid)


def receive(sock):
    def exact(size):
        data = bytearray()
        while len(data) < size:
            part = sock.recv(size - len(data))
            require(part)
            data.extend(part)
        return bytes(data)

    size = struct.unpack("!I", exact(4))[0]
    require(0 < size <= MAX_FRAME)
    return decode(exact(size))


def send(sock, value):
    raw = json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()
    require(0 < len(raw) <= MAX_FRAME)
    sock.sendall(struct.pack("!I", len(raw)) + raw)


def peer(sock, uid, gid):
    if sys.platform == "linux":
        _, actual_uid, actual_gid = struct.unpack(
            "3i", sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)
        )
    elif sys.platform == "darwin":
        libc = ctypes.CDLL(None, use_errno=True)
        function = libc.getpeereid
        function.argtypes = [
            ctypes.c_int,
            ctypes.POINTER(ctypes.c_uint),
            ctypes.POINTER(ctypes.c_uint),
        ]
        function.restype = ctypes.c_int
        actual_uid, actual_gid = ctypes.c_uint(), ctypes.c_uint()
        require(function(sock.fileno(), ctypes.byref(actual_uid), ctypes.byref(actual_gid)) == 0)
        actual_uid, actual_gid = actual_uid.value, actual_gid.value
    else:
        raise ChannelUnavailable()
    require((actual_uid, actual_gid) == (uid, gid))


def pathname(path):
    path = Path(path)
    require(path.is_absolute() and ".." not in path.parts and "\0" not in str(path))
    require(not any(p.is_symlink() for p in [path, *path.parents]))
    require(len(os.fsencode(path)) < (104 if sys.platform == "darwin" else 108))
    return path


def endpoint(path, uid, gid):
    path = pathname(path)
    info = path.lstat()
    require(stat.S_ISSOCK(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o660)
    require((info.st_uid, info.st_gid) == (uid, gid))
    return path


class Duplex:
    """One thread owns a connection; nested control lookups are synchronous."""

    def __init__(self, sock, challenge, run, attempt, handler=None):
        require(str(UUID(run)) == run and str(UUID(attempt)) == attempt and run != attempt)
        self.sock, self.challenge, self.run, self.attempt = sock, challenge, run, attempt
        self.handler = handler
        self.outgoing = self.incoming = self.identity = 0

    def write(self, kind, value):
        self.outgoing += 1
        send(
            self.sock,
            dict(
                version=1,
                challenge=self.challenge,
                run=self.run,
                attempt=self.attempt,
                sequence=self.outgoing,
                kind=kind,
                value=value,
            ),
        )

    def read(self):
        frame = receive(self.sock)
        require(
            type(frame) is dict
            and set(frame)
            == {"version", "challenge", "run", "attempt", "sequence", "kind", "value"}
        )
        require(
            type(frame["version"]) is int
            and frame["version"] == 1
            and frame["challenge"] == self.challenge
        )
        require((frame["run"], frame["attempt"]) == (self.run, self.attempt))
        require(type(frame["sequence"]) is int and frame["sequence"] == self.incoming + 1)
        self.incoming += 1
        return frame["kind"], frame["value"]

    def dispatch(self, kind, value):
        require(
            kind == "request"
            and type(value) is dict
            and set(value) == {"id", "method", "body"}
            and callable(self.handler)
        )
        try:
            result = self.handler(value["method"], value["body"])
        except Exception:
            self.write("response", {"id": value["id"], "ok": False, "body": None})
            raise ChannelUnavailable() from None
        self.write("response", {"id": value["id"], "ok": True, "body": result})

    def call(self, method, body=None):
        self.identity += 1
        identity = self.identity
        self.write("request", {"id": identity, "method": method, "body": body})
        while True:
            kind, value = self.read()
            if kind == "response":
                require(
                    type(value) is dict
                    and set(value) == {"id", "ok", "body"}
                    and value["id"] == identity
                    and value["ok"] is True
                )
                return value["body"]
            self.dispatch(kind, value)
