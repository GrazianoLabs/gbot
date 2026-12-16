// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// The live view page: asks the server whether its token is good and whether viewers may take control, then shows
// the screen with noVNC, reconnecting whenever the connection drops (for example while the VM restarts).
import RFB from "/novnc/core/rfb.js";

const token = decodeURIComponent(location.hash.slice(1));
const screen = document.getElementById("screen");
const status = document.getElementById("status");
const mode = document.getElementById("mode");
const target = document.getElementById("target");
const name = document.getElementById("name");
let retry = 1000;

function show(text, up = false) {
	status.textContent = text;
	status.className = up ? "up" : "";
}

async function start() {
	if (token === "") return show("this link has no token; open the link that gbot view printed");
	let session;
	try {
		const response = await fetch("/session", { headers: { Authorization: `Bearer ${token}` } });
		if (response.status === 403) return show("this link's token is wrong; gbot view prints a new one each time it starts");
		session = await response.json();
	} catch {
		show("cannot reach gbot view; retrying");
		return later();
	}
	mode.textContent = session.control ? "you have control" : "view only";
	target.textContent = session.vnc;
	connect(session.control);
}

function connect(control) {
	const url = new URL("/websockify", location.href);
	url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
	url.hash = "";
	url.search = new URLSearchParams({ token }).toString();
	const rfb = new RFB(screen, url.href, { shared: true });
	rfb.viewOnly = !control;
	rfb.focusOnClick = control;
	rfb.scaleViewport = true;
	rfb.resizeSession = false;
	rfb.background = "var(--bg)";
	show("connecting");
	rfb.addEventListener("connect", () => {
		retry = 1000;
		show("live", true);
	});
	rfb.addEventListener("desktopname", (event) => {
		name.textContent = event.detail.name;
		document.title = `${event.detail.name} · gbot view`;
	});
	rfb.addEventListener("disconnect", () => {
		show("waiting for the screen (is the VM running?)");
		later();
	});
}

function later() {
	setTimeout(start, retry);
	retry = Math.min(retry * 2, 10_000);
}

start();
