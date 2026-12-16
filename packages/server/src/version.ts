// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// gbot's version: the one number shared by @gbot/sdk, @gbot/server and @gbot/computer, and the repository's tag
// (v<VERSION>). `gbot --version` prints it and `GET /v1/health` returns it.
import { readFileSync } from "node:fs";

export const VERSION: string = (
	JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }
).version;
