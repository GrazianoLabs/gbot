# multi-agent2: the milestone 4 server

One gbot server that hosts two always-on agents, reachable from anywhere:

- **mail-assistant**, a personal assistant you email or message on Telegram. An email gets its answer as a reply in
  the same thread, and a Telegram message gets a short plain-text answer. The agent is defined in
  [`../email-agent/src/agent.ts`](../email-agent/src/agent.ts).
- **researcher**, a research assistant you email. It answers carefully, says how sure it is, and keeps answers short
  enough to read on a phone. With a GitHub token it can also read repositories, issues and pull requests through
  GitHub's MCP server, read-only. The agent is defined in [`../multi-agent/src/agents.ts`](../multi-agent/src/agents.ts).

Both agents share one process, one port, one Cloudflare Tunnel, one SendGrid domain and one Inbound Parse URL. Each
keeps its own SQLite storage, transcript and memory. This is the setup that runs on nucbox.

| File | What it is |
| --- | --- |
| [`gbot.config.ts`](gbot.config.ts) | The server's config, read by `gbot serve` |
| [`src/main.ts`](src/main.ts) | The same config run offline, as a test you can read |
| [`package.json`](package.json) | `start` runs `src/main.ts`, and `serve` runs `gbot serve` in this directory |

The first part of this README is a tutorial that runs everything on your laptop, offline. The second part puts the
agents on a server, on the internet. The [Programmer's Manual](../../docs/PROGRAMMERS_MANUAL.md) has the full
reference for each piece.

---

## Part 1: Tutorial

You need Node.js 22.19 or later and pnpm 10. Clone the repository and install once:

```bash
git clone https://github.com/marcoeg/gbot ~/gbot
cd ~/gbot
pnpm install
```

### Step 1: Run the example offline

```bash
pnpm --filter @gbot/example-multi-agent2 start
```

Without `ANTHROPIC_API_KEY`, both agents run on an echo model that repeats what it is given. That way you can watch
the plumbing without spending anything. The program starts the server from `gbot.config.ts` with a temporary storage
and a fake SendGrid. Then it plays the owner. You should see:

```text
agents: ["mail-assistant","researcher"]
http mail-assistant: "echo: Hello mail-assistant"
http researcher: "echo: Hello researcher"
webhook 200: email to mail-assistant
webhook 200: email to the researcher
sendgrid: from gbot-assistant <bot@agent.example.com>, "Re: A question": "echo: Subject: A question\n\nWhat do you do?"
sendgrid: from gbot-researcher <research@agent.example.com>, "Re: A question": "echo: Subject: A question\n\nWhat do you do?"
replies sent: 2
```

Line by line:

1. `GET /v1/agents` lists the agents this server hosts.
2. Each agent has its own API under `/v1/agents/<name>/`. A `POST .../messages` with `"wait": true` returns the answer.
3. Two emails arrive at the **same** Inbound Parse URL, one addressed to `bot@`, the other to `research@`. gbot sends
   each email to the agent whose address it was sent to.
4. Each agent replies as `Re: <subject>` from its own address, with its own display name. Here the fake SendGrid
   prints the reply instead of sending it.

Set `ANTHROPIC_API_KEY` and run it again, and Claude Haiku 5.5 writes the answers instead.

### Step 2: Run the real server, still on your machine

`src/main.ts` is a test. The real thing is `gbot serve`, which reads `gbot.config.ts` and runs until you stop it:

```bash
cd ~/gbot/examples/multi-agent2
export GBOT_TOKEN=$(openssl rand -hex 32)
node ../../packages/server/src/cli.ts serve --faux
```

`--faux` uses echo models, so you don't need any keys. `pnpm serve` runs the same command. The server prints:

```text
gbot: mail-assistant, researcher serving on http://127.0.0.1:8080, storage .../examples/multi-agent2/.data
```

In a second terminal, use the same `GBOT_TOKEN`:

```bash
curl -s localhost:8080/v1/health
curl -s localhost:8080/v1/agents/researcher/messages \
  -H "Authorization: Bearer $GBOT_TOKEN" -H 'content-type: application/json' \
  -d '{"text":"What can you do?","wait":true}'
```

While the server is stopped, you can also talk to one agent in the terminal:
`node ../../packages/server/src/cli.ts chat --config gbot.config.ts --agent mail-assistant --faux`.

Stop the server with Ctrl-C and start it again. Nothing is lost: the storage in `.data/` holds one SQLite file per
agent (`mail-assistant.sqlite`, `researcher.sqlite`) with its transcript, memory and pending work.

### Step 3: Read the config

[`gbot.config.ts`](gbot.config.ts) is short. These are the ideas in it:

- **`agents: [...]`** lists the agents one server hosts. Each entry has its own `agent`, `model` and channels.
- **Every secret comes from the environment.** Nothing in the file is specific to one machine, so the same file
  runs on your laptop, on nucbox, or anywhere else.
- **Each channel turns on only when its secret is set:**

  | Set this | And you get |
  | --- | --- |
  | `ANTHROPIC_API_KEY` | Claude answers (without it, `gbot serve` needs `--faux`) |
  | `SENDGRID_API_KEY` | Email for both agents, from `GBOT_EMAIL_FROM` and `GBOT_RESEARCH_FROM` |
  | `TELEGRAM_BOT_TOKEN` | Telegram for mail-assistant |
  | `GITHUB_TOKEN` | GitHub's MCP server for the researcher, read-only (`x-mcp-readonly`) |
  | `HONEYCOMB_API_KEY` | Traces and metrics sent to Honeycomb |

- **The model** is `GBOT_MODEL` for both agents (default `claude-haiku-5-5`). `GBOT_RESEARCH_MODEL` gives the
  researcher another model, such as `claude-sonnet-5-5`.

---

## Part 2: Set it up for real

What you need:

- A Linux machine that stays on. It needs no open port and no root.
- A domain whose DNS is on Cloudflare (the free plan is enough). Below, `example.com` stands for it.
- An Anthropic API key.
- For email, a SendGrid account. For Telegram, a Telegram account. For GitHub lookups, a GitHub account.

The server will be `https://gbot.example.com`, and the agents' addresses will be `bot@agent.example.com` and
`research@agent.example.com`.

### 1. Install

```bash
git clone https://github.com/marcoeg/gbot ~/gbot && cd ~/gbot
pnpm install
pnpm check
```

Keep the config in this directory. It imports `@gbot/server`, which resolves only inside the workspace.

### 2. Make the secrets file

Keep the secrets outside the repository, readable only by you:

```bash
mkdir -p ~/.config/gbot && chmod 700 ~/.config/gbot
touch ~/.config/gbot/gbot.env ~/.config/gbot/tunnel.env && chmod 600 ~/.config/gbot/*.env
```

`~/.config/gbot/gbot.env` holds `KEY=value` lines, with no `export`. These are all the variables this config reads:

```bash
# The model
ANTHROPIC_API_KEY=sk-ant-...
GBOT_MODEL=claude-haiku-5-5
# The API's bearer token: openssl rand -hex 32
GBOT_TOKEN=...

# Email (step 4)
SENDGRID_API_KEY=SG....
GBOT_EMAIL_SECRET=...                       # openssl rand -hex 32
GBOT_EMAIL_FROM=bot@agent.example.com
GBOT_RESEARCH_FROM=research@agent.example.com
GBOT_EMAIL_OWNERS=you@example.com           # separate several with commas

# Telegram (step 5)
TELEGRAM_BOT_TOKEN=123456:ABC...
GBOT_TELEGRAM_SECRET=...                    # openssl rand -hex 32
GBOT_TELEGRAM_OWNERS=123456789              # your Telegram user ID
GBOT_TELEGRAM_WEBHOOK_URL=https://gbot.example.com/v1/telegram/mail-assistant/webhook

# GitHub for the researcher (step 6)
GITHUB_TOKEN=github_pat_...

# Honeycomb (step 7)
HONEYCOMB_API_KEY=...
```

Leave out the lines of any channel you don't use. That channel then stays off.

If you prefer one `~/.env` file with `export KEY=value` lines, as on nucbox, that works too: run `source ~/.env`
instead of the `set -a` lines below.

### 3. Open a Cloudflare Tunnel

`gbot serve` listens on `127.0.0.1:8080` only. `cloudflared` keeps an outbound connection to Cloudflare, and
Cloudflare sends requests for `gbot.example.com` down it, so nothing on your network is opened.

1. In the Cloudflare dashboard, open **Zero Trust → Networks → Tunnels** and create a tunnel of type
   **Cloudflared**. Copy its token into `~/.config/gbot/tunnel.env` as `TUNNEL_TOKEN=...`.
2. In the tunnel's **Routes** tab, add a published application with hostname `gbot.example.com` and service
   `http://localhost:8080`.
3. Install `cloudflared` as your own user:

   ```bash
   mkdir -p ~/.local/bin
   curl -fsSL -o ~/.local/bin/cloudflared \
     https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64
   chmod +x ~/.local/bin/cloudflared
   ```

4. Start it:

   ```bash
   (set -a; . ~/.config/gbot/tunnel.env; exec ~/.local/bin/cloudflared tunnel --no-autoupdate run)
   ```

   The tunnel turns **Healthy** in the dashboard once the log says `Registered tunnel connection`.

### 4. Email: one SendGrid domain for both agents

Both agents share the domain `agent.example.com` and one Inbound Parse URL. gbot routes each email by its recipient.

1. **Sending.** In SendGrid, open **Settings → Sender Authentication → Authenticate Your Domain** for
   `agent.example.com`, and add the three CNAME records it shows to Cloudflare as **DNS only** (grey cloud). Create an
   API key with only **Mail Send** access and put it in `gbot.env` as `SENDGRID_API_KEY`.
2. **Receiving.** Add an MX record `agent.example.com → mx.sendgrid.net` (priority 10, DNS only). In SendGrid, open
   **Settings → Inbound Parse → Add Host & URL**, pick `agent.example.com`, leave the subdomain empty, and set the
   URL to:

   ```text
   https://gbot.example.com/v1/email/inbound/<GBOT_EMAIL_SECRET>
   ```

   Turn the spam check off, and leave "POST the raw, full MIME message" off.
3. Put your own address in `GBOT_EMAIL_OWNERS`. Mail from anyone else is dropped, and so is mail that passed neither
   DKIM nor SPF.

Each agent signs its email with a display name: "gbot-assistant" for mail-assistant, "gbot-researcher" for the
researcher.

### 5. Telegram for mail-assistant

1. Message **@BotFather** in Telegram, send `/newbot`, and put the token it gives you in `TELEGRAM_BOT_TOKEN`.
2. Message **@userinfobot** to learn your user ID, and put it in `GBOT_TELEGRAM_OWNERS`.
3. Make the webhook secret with `openssl rand -hex 32` and put it in `GBOT_TELEGRAM_SECRET`.
4. Set `GBOT_TELEGRAM_WEBHOOK_URL` to `https://gbot.example.com/v1/telegram/mail-assistant/webhook`. On a server with
   several agents, the path names the agent. gbot registers the webhook with Telegram at every start.

### 6. GitHub for the researcher

Create a fine-grained token at
[github.com/settings/personal-access-tokens](https://github.com/settings/personal-access-tokens/new) for the
repositories the researcher may read. Give it read access to Contents, Issues, Pull requests and Metadata, and put it
in `GITHUB_TOKEN`. At start the log says `researcher: mcp: github connected, 22 tools`.

### 7. Honeycomb (optional)

Sign up at [honeycomb.io](https://ui.honeycomb.io/signup), create an **ingest** API key, and put it in
`HONEYCOMB_API_KEY`. Traces go to the `gbot` dataset, and metrics go to `gbot-metrics`. When Honeycomb can't be
reached, gbot logs it and carries on.

### 8. Start it by hand

```bash
cd ~/gbot/examples/multi-agent2
(set -a; . ~/.config/gbot/gbot.env; exec node ../../packages/server/src/cli.ts serve \
  --data ~/.local/share/gbot/multi-agent2)
```

`--data` keeps the storage out of the checkout. Without it, the storage goes to `examples/multi-agent2/.data`. Then
check each link of the chain, in a second terminal:

```bash
curl -s localhost:8080/v1/health                  # gbot: {"ok":true,"agents":["mail-assistant","researcher"]}
curl -s https://gbot.example.com/v1/health        # the tunnel, from any network
```

Then try each channel:

- Email `bot@agent.example.com` from your owner address, and wait for a reply in the same thread.
- Email `research@agent.example.com` and ask about a GitHub repository.
- Open your bot in Telegram, press **Start**, and send it a message.

### 9. Keep it running

Two systemd user services start gbot and the tunnel at boot, and restart them if they fail.

`~/.config/systemd/user/gbot.service`:

```ini
[Unit]
Description=gbot multi-agent2
After=network-online.target

[Service]
WorkingDirectory=%h/gbot/examples/multi-agent2
EnvironmentFile=%h/.config/gbot/gbot.env
# The full path to node: find it with `command -v node`.
ExecStart=/usr/bin/node ../../packages/server/src/cli.ts serve --data %h/.local/share/gbot/multi-agent2
Restart=on-failure
RestartSec=5
TimeoutStopSec=60

[Install]
WantedBy=default.target
```

`~/.config/systemd/user/gbot-tunnel.service`:

```ini
[Unit]
Description=Cloudflare Tunnel for gbot
After=network-online.target

[Service]
EnvironmentFile=%h/.config/gbot/tunnel.env
ExecStart=%h/.local/bin/cloudflared tunnel --no-autoupdate run
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now gbot gbot-tunnel
loginctl enable-linger "$USER"        # start them at boot, before anyone logs in
journalctl --user -u gbot -f          # gbot's log
```

Stop any servers you started by hand first, or the service can't take port 8080.

To update: `cd ~/gbot && git pull && pnpm install && systemctl --user restart gbot`. The storage stays, and on start
gbot finishes whatever the previous process accepted but didn't answer.

### Moving it to another machine

The addresses, the bot and the tunnel can be served by only one machine at a time. If two machines run them, traffic
is split between them. To move the server:

1. Stop gbot and `cloudflared` on the old machine.
2. Copy the secrets file. To keep the conversations, also copy the storage directory (the `--data` directory, with one
   `.sqlite` file per agent) while gbot is stopped.
3. Install and start on the new machine as above. The tunnel token is the same, so Cloudflare sends traffic to the
   new connector.

### When something is wrong

| Symptom | Likely cause |
| --- | --- |
| `gbot serve` refuses to start and asks for a key | `ANTHROPIC_API_KEY` is not set. Use `--faux` to run without it |
| `Cannot find package '@gbot/server'` | The config was copied outside the workspace. Run it from `examples/multi-agent2` |
| The public health check gets `502` | `cloudflared` runs, but gbot doesn't, or it listens on another port |
| The public health check gets `530` (error 1033) | `cloudflared` is not running |
| `401` from the API | The client's token is not `GBOT_TOKEN` |
| An email gets no reply, and the log says `email: dropped` | The sender is not in `GBOT_EMAIL_OWNERS`, or it failed DKIM and SPF |
| `email: dropped: no agent has the address ...` | The email went to an address that is neither `GBOT_EMAIL_FROM` nor `GBOT_RESEARCH_FROM` |
| The start stops with a Telegram error | A wrong `TELEGRAM_BOT_TOKEN`, or `GBOT_TELEGRAM_WEBHOOK_URL` is not reachable through the tunnel |
| No `mcp: github connected` line | `GITHUB_TOKEN` is not set, or GitHub refused it |

More in the manual: [Several agents on one server](../../docs/PROGRAMMERS_MANUAL.md#several-agents-on-one-server),
[Email](../../docs/PROGRAMMERS_MANUAL.md#email), [Telegram](../../docs/PROGRAMMERS_MANUAL.md#telegram),
[MCP servers](../../docs/PROGRAMMERS_MANUAL.md#mcp-servers) and
[Running gbot on a server](../../docs/PROGRAMMERS_MANUAL.md#running-gbot-on-a-server).
