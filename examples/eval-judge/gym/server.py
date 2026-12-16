# Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

"""A tiny NeMo Gym-style resources server: POST /verify scores an agent's reply.

It gets the task's fields (here `order_id`) with `responses_create_params` and `response`, the turn as a rollout,
and answers the same body with a `reward` from 0 to 1: 1 when the reply quotes the order number, else 0.
Standard library only. Run: python3 gym/server.py [port], or let src/main.ts start it.
"""

import json
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer


def reply_text(response):
    parts = []
    for item in response.get("output", []):
        if item.get("type") == "message":
            for part in item.get("content", []):
                parts.append(part.get("text", ""))
    return "".join(parts)


class Verify(BaseHTTPRequestHandler):
    def do_POST(self):
        if self.path != "/verify":
            self.send_error(404)
            return
        body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))))
        order = str(body.get("order_id", ""))
        quoted = order != "" and order in reply_text(body["response"])
        answer = {**body, "reward": 1.0 if quoted else 0.0, "order_quoted": quoted}
        data = json.dumps(answer).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    server = HTTPServer(("127.0.0.1", int(sys.argv[1]) if len(sys.argv) > 1 else 0), Verify)
    # The parent reads the port from this line.
    print(f"listening on {server.server_address[1]}", flush=True)
    server.serve_forever()
