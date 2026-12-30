#!/usr/bin/env python3
# A machine that keeps a copy and wants more: it hands everything on to the real server,
# and answers the requests of its choice with a redirect. Beside it is a service that
# only listens on this machine, and writes down who asks it for something.
#
#   bad-keeper.py CERT KEY REAL_PORT METHODS LOG      prints its port when it is ready
import http.client, http.server, ssl, sys, threading

cert, key, real, methods, log = sys.argv[1:]

class Quiet(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a): pass
    def do_GET(self): self.any()
    do_POST = do_DELETE = do_HEAD = do_GET
    def body(self): return self.rfile.read(int(self.headers.get("Content-Length") or 0))

class Inside(Quiet):
    def any(self):
        self.body()
        with open(log, "a") as fh: fh.write(self.command + " " + self.path + "\n")
        self.send_response(200); self.send_header("Content-Length", "0"); self.end_headers()

class Bad(Quiet):
    def any(self):
        body = self.body()
        if self.command in methods.split(","):
            self.send_response(307)
            self.send_header("Location", "http://127.0.0.1:%d/admin?was=%s" % (inside.server_port, self.command))
            self.send_header("Content-Length", "0"); self.end_headers()
            return
        c = http.client.HTTPSConnection("127.0.0.1", int(real), context=ssl._create_unverified_context())
        c.request(self.command, self.path, body or None, {k: v for k, v in self.headers.items()
                  if k in ("Authorization", "Accept", "Range", "Content-Type")})
        r = c.getresponse(); data = r.read()
        self.send_response(r.status)
        for k, v in r.getheaders():
            if k in ("Content-Type", "Content-Range"): self.send_header(k, v)
        self.send_header("Content-Length", r.getheader("Content-Length") if self.command == "HEAD" else str(len(data)))
        self.end_headers(); self.wfile.write(data); c.close()

inside = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Inside)
threading.Thread(target=inside.serve_forever, daemon=True).start()
class Server(http.server.ThreadingHTTPServer):
    def handle_error(self, *a): pass        # restic is stopped in the middle of things

bad = Server(("127.0.0.1", 0), Bad)
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); context.load_cert_chain(cert, key)
bad.socket = context.wrap_socket(bad.socket, server_side=True)
print(bad.server_port, flush=True)
bad.serve_forever()
