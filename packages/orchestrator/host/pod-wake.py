# Wakes a sleeping pod when somebody connects over ssh or opens its web address. Written by `hq fleet sync`; started by
# pod-sleep.sh inside the pod's own network (`nsenter -n`), on the ports its members use, while they are stopped.
#
#   pod-wake.py <pod-sleep.sh> <pod> <port> | web:<port> ...
#
# The connection that wakes it closes every listener (the pod's own programs need the ports), has the host's script wake
# the pod, waits for the port to answer and hands the connection on, so the first ssh or page works and only takes longer.
#
# On an ssh port every connection wakes: nothing that is sent is read, and sshd asks for the key, as always. A web port is
# behind the host's sign-in, and only a page a person opened wakes: a tab left open asks again and again on its own, and
# would keep the pod up for ever. Such a request gets a page with a link that wakes it, or no more than a refusal.
import queue
import selectors
import socket
import subprocess
import sys
import threading
import time

WAIT_S = {"ssh": 180, "web": 80}  # A page has to answer before the edge gives up on it (100 s).
HEAD_MAX = 65536
WAKE = "hq-wake"
STYLE = "body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:20vh auto;padding:0 1rem}"


def listeners(ports):
    out = {}
    for name in ports:
        kind, port = ("web", int(name[4:])) if name.startswith("web:") else ("ssh", int(name))
        for family, anywhere in ((socket.AF_INET, "0.0.0.0"), (socket.AF_INET6, "::")):
            try:
                s = socket.socket(family, socket.SOCK_STREAM)
                s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                if family == socket.AF_INET6:
                    s.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
                s.bind((anywhere, port))
                s.listen(16)
                out[s] = kind
            except OSError as e:
                print(f"pod-wake: port {port}: {e}", flush=True)
    return out


def pump(source, target):
    try:
        while data := source.recv(65536):
            target.sendall(data)
    except OSError:
        pass
    try:
        target.shutdown(socket.SHUT_WR)
    except OSError:
        pass


def read_head(client):
    """What was sent up to the end of the request's headers, or nothing when they do not come."""
    client.settimeout(5)
    data = b""
    try:
        while b"\r\n\r\n" not in data and len(data) < HEAD_MAX:
            more = client.recv(8192)
            if not more:
                return b""
            data += more
    except OSError:
        return b""
    client.settimeout(None)
    return data if b"\r\n\r\n" in data else b""


def asks(head):
    """(what to do, the address without our own word): `wake`, `offer` a page with the link, or `refuse`."""
    lines = head.split(b"\r\n\r\n", 1)[0].decode("latin-1").split("\r\n")
    words = lines[0].split(" ")
    if len(words) != 3 or words[0] != "GET" or not words[1].startswith("/") or not words[1].isprintable():
        return "refuse", "/", False
    path, _, query = words[1].partition("?")
    kept = [q for q in query.split("&") if q and q != WAKE]
    address = "/" + path.lstrip("/") + ("?" + "&".join(kept) if kept else "")
    headers = {k.strip().lower(): v.strip() for k, _, v in (line.partition(":") for line in lines[1:])}
    mode = headers.get("sec-fetch-mode")
    if mode not in (None, "navigate") or "text/html" not in headers.get("accept", ""):
        return "refuse", address, False
    if WAKE in query.split("&"):
        return "wake", address, True
    # A person's own click or address: a page that loads itself again does not say so. A client that says neither is no tab.
    return "wake" if mode is None or headers.get("sec-fetch-user") == "?1" else "offer", address, False


def answer(client, status, body="", headers=()):
    data = f"<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width'><style>{STYLE}</style>{body}".encode() if body else b""
    head = [f"HTTP/1.1 {status}", "Content-Type: text/html; charset=utf-8", f"Content-Length: {len(data)}", "Cache-Control: no-store", "Connection: close", *headers]
    try:
        client.sendall(("\r\n".join(head) + "\r\n\r\n").encode("latin-1") + data)
        client.shutdown(socket.SHUT_WR)
    except OSError:
        pass
    client.close()


def escaped(address):
    return "".join(c if c.isascii() and (c.isalnum() or c in "/?=._~%:,;@!$()*+-[]") else "&amp;" if c == "&" else f"%{ord(c):02X}" for c in address)


def page(client, chosen):
    """One request of a web port while the pod sleeps: it wakes the pod, or is answered here."""
    head = read_head(client)
    if not head:
        client.close()
        return
    what, address, ours = asks(head)
    if what == "wake":
        chosen.put((client, "web", head, address if ours else None))
    elif what == "offer":
        link = escaped(address) + ("&amp;" if "?" in address else "?") + WAKE
        answer(client, "503 Service Unavailable", f"<title>Asleep</title><h1>This workspace is asleep</h1><p>Nobody used it for a while, so it was stopped. Its files are as you left them.</p><p><a href='{link}'>Wake it up</a></p>")
    else:
        answer(client, "503 Service Unavailable", headers=("Retry-After: 60",))


def connect(port, seconds):
    until = time.monotonic() + seconds
    while time.monotonic() < until:
        try:
            server = socket.create_connection(("127.0.0.1", port), timeout=5)
            server.settimeout(None)
            return server
        except OSError:
            time.sleep(0.5)
    return None


def main():
    script, pod, *ports = sys.argv[1:]
    held = listeners(ports)
    if not held:
        return 1
    ready = selectors.DefaultSelector()
    for s, kind in held.items():
        ready.register(s, selectors.EVENT_READ, kind)
    chosen = queue.SimpleQueue()
    while chosen.empty():
        for key, _ in ready.select(timeout=0.2):
            try:
                client, _ = key.fileobj.accept()
            except OSError:
                continue
            if key.data == "ssh":
                chosen.put((client, "ssh", b"", None))
            else:
                threading.Thread(target=page, args=(client, chosen), daemon=True).start()
    client, kind, head, back = chosen.get()
    port = client.getsockname()[1]
    ready.close()
    for s in held:
        s.close()
    woken = subprocess.run(["sh", script, "wake", pod, kind], stdin=subprocess.DEVNULL)
    server = connect(port, WAIT_S[kind]) if woken.returncode == 0 else None
    if server is None:
        if kind == "web" and woken.returncode == 0:
            answer(client, "503 Service Unavailable", "<title>Starting</title><h1>This workspace is awake</h1><p>Its app has not started yet. This page tries again by itself.</p>", ("Refresh: 10",))
        elif kind == "web":
            answer(client, "503 Service Unavailable", "<title>Asleep</title><h1>This workspace did not wake up</h1><p>Try <code>hq pod wake</code>, which says why.</p>")
        return 1
    if back is not None:
        # Our own word leaves the address before the app sees it.
        server.close()
        answer(client, "303 See Other", headers=(f"Location: {back}",))
        return 0
    if head:
        server.sendall(head)
    threading.Thread(target=pump, args=(client, server), daemon=True).start()
    pump(server, client)
    return 0


if __name__ == "__main__":
    sys.exit(main())
