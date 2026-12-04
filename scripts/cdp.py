#!/usr/bin/env python3
"""Minimal Chrome DevTools Protocol client over a hand-rolled WebSocket.

No node, no websockets package on this machine, so this speaks RFC6455 directly.
Used to drive the CEP panel: evaluate JS in the panel page and read the result.
"""
import base64, json, os, socket, struct, sys, urllib.request

def ws_targets(port=8099):
    with urllib.request.urlopen(f"http://localhost:{port}/json/list", timeout=5) as r:
        return json.load(r)

class WS:
    def __init__(self, url):
        assert url.startswith("ws://")
        rest = url[5:]
        hostport, path = rest.split("/", 1)
        path = "/" + path
        host, port = hostport.split(":")
        self.sock = socket.create_connection((host, int(port)), timeout=900)
        key = base64.b64encode(os.urandom(16)).decode()
        req = (f"GET {path} HTTP/1.1\r\nHost: {hostport}\r\n"
               "Upgrade: websocket\r\nConnection: Upgrade\r\n"
               f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n")
        self.sock.sendall(req.encode())
        buf = b""
        while b"\r\n\r\n" not in buf:
            buf += self.sock.recv(4096)
        if b"101" not in buf.split(b"\r\n")[0]:
            raise RuntimeError("handshake failed: " + buf.decode(errors="replace")[:200])
        self.buf = buf.split(b"\r\n\r\n", 1)[1]

    def _recv(self, n):
        while len(self.buf) < n:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise RuntimeError("socket closed")
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def send(self, text):
        payload = text.encode()
        header = bytearray([0x81])
        n = len(payload)
        if n < 126:
            header.append(0x80 | n)
        elif n < 65536:
            header.append(0x80 | 126); header += struct.pack(">H", n)
        else:
            header.append(0x80 | 127); header += struct.pack(">Q", n)
        mask = os.urandom(4)
        header += mask
        masked = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        self.sock.sendall(bytes(header) + masked)

    def recv(self):
        """Return one complete text message, reassembling continuation frames."""
        data = b""
        while True:
            b0, b1 = self._recv(2)
            fin = b0 & 0x80
            opcode = b0 & 0x0F
            masked = b1 & 0x80
            ln = b1 & 0x7F
            if ln == 126:
                ln = struct.unpack(">H", self._recv(2))[0]
            elif ln == 127:
                ln = struct.unpack(">Q", self._recv(8))[0]
            mask = self._recv(4) if masked else None
            payload = self._recv(ln)
            if mask:
                payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
            if opcode == 0x8:
                raise RuntimeError("server closed the websocket")
            if opcode == 0x9:      # ping -> pong
                continue
            data += payload
            if fin:
                return data.decode("utf-8", errors="replace")

class CDP:
    def __init__(self, ws_url):
        self.ws = WS(ws_url)
        self.id = 0

    def call(self, method, params=None, timeout_note=""):
        self.id += 1
        mid = self.id
        self.ws.send(json.dumps({"id": mid, "method": method, "params": params or {}}))
        while True:
            msg = json.loads(self.ws.recv())
            if msg.get("id") == mid:
                return msg

    def evaluate(self, expr, await_promise=True):
        r = self.call("Runtime.evaluate", {
            "expression": expr,
            "awaitPromise": await_promise,
            "returnByValue": True,
            "timeout": 300000
        })
        if "error" in r:
            raise RuntimeError(json.dumps(r["error"]))
        res = r["result"]
        if res.get("exceptionDetails"):
            d = res["exceptionDetails"]
            desc = (d.get("exception") or {}).get("description") or d.get("text")
            raise RuntimeError("JS exception: " + str(desc))
        return res["result"].get("value")

def connect(port=8099):
    targets = [t for t in ws_targets(port) if t.get("type") == "page"]
    if not targets:
        raise RuntimeError("no page target on port %s" % port)
    c = CDP(targets[0]["webSocketDebuggerUrl"])
    c.call("Runtime.enable")
    return c

if __name__ == "__main__":
    c = connect()
    expr = sys.stdin.read()
    out = c.evaluate(expr)
    print(json.dumps(out, indent=2) if not isinstance(out, str) else out)
