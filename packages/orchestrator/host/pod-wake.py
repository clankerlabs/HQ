# Wakes a sleeping pod on its first ssh connection. Written by `hq fleet sync`; started by pod-sleep.sh inside the
# pod's own network (`nsenter -n`), on the ports its members' sshd use, while they are stopped.
#
#   pod-wake.py <pod-sleep.sh> <pod> <port> [<port> ...]
#
# The first connection closes every listener (sshd needs the ports), has the host's script wake the pod, waits for
# sshd to answer and hands the connection on, so the person's first ssh works and only takes longer. It reads nothing
# of what is sent and decides nothing on it: sshd asks for the key, as always.
import selectors
import socket
import subprocess
import sys
import threading
import time

WAIT_S = 180


def listeners(ports):
    out = []
    for port in ports:
        for family, anywhere in ((socket.AF_INET, "0.0.0.0"), (socket.AF_INET6, "::")):
            try:
                s = socket.socket(family, socket.SOCK_STREAM)
                s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                if family == socket.AF_INET6:
                    s.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
                s.bind((anywhere, port))
                s.listen(16)
                out.append(s)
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


def main():
    script, pod, *ports = sys.argv[1:]
    held = listeners([int(p) for p in ports])
    if not held:
        return 1
    ready = selectors.DefaultSelector()
    for s in held:
        ready.register(s, selectors.EVENT_READ)
    client = None
    while client is None:
        for key, _ in ready.select():
            try:
                client, _ = key.fileobj.accept()
                break
            except OSError:
                pass
    port = client.getsockname()[1]
    ready.close()
    for s in held:
        s.close()
    woken = subprocess.run(["sh", script, "wake", pod, "ssh"], stdin=subprocess.DEVNULL)
    if woken.returncode != 0:
        return 1
    until = time.monotonic() + WAIT_S
    while time.monotonic() < until:
        try:
            server = socket.create_connection(("127.0.0.1", port), timeout=5)
            server.settimeout(None)
            break
        except OSError:
            time.sleep(0.5)
    else:
        return 1
    threading.Thread(target=pump, args=(client, server), daemon=True).start()
    pump(server, client)
    return 0


sys.exit(main())
