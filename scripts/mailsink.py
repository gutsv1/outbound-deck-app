#!/usr/bin/env python3
"""A Mailgun stand-in, so the invite SUCCESS path can be rendered locally.

Local-only. Accepts POST /v3/<domain>/messages, appends what it was handed to
/tmp/mailsink.jsonl, and answers 200 like the real API.

    python3 scripts/mailsink.py &
    cat > .dev.vars <<EOF
    MAILGUN_API_KEY="local-sink-key"
    MAILGUN_DOMAIN="mg.local"
    MAILGUN_FROM="Outbound Deck <no-reply@mg.local>"
    MAILGUN_API_BASE="http://127.0.0.1:8788"
    EOF
    npx wrangler dev --local --port 8787      # .dev.vars is gitignored
    SDR_MAIL=up python3 scripts/shoot10.py

WITHOUT this, MAILGUN_API_KEY is unset and every send answers 502 -- which is
the outage mockup F's banner exists to describe, so the default run is the one
that renders the held:true / held:false pair. Both halves are worth looking
at."""
import json
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import parse_qs

SENT = "/tmp/mailsink.jsonl"


class H(BaseHTTPRequestHandler):
    def do_POST(self):
        n = int(self.headers.get("Content-Length", 0))
        raw = self.rfile.read(n).decode("utf-8", "replace")
        fields = {k: v[0] for k, v in parse_qs(raw).items()}
        with open(SENT, "a") as f:
            f.write(json.dumps({"path": self.path, **fields}) + "\n")
        body = json.dumps({"id": "<local@sink>", "message": "Queued. Thank you."}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass


HTTPServer(("127.0.0.1", 8788), H).serve_forever()
