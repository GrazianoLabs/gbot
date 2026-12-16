// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// An OAuth access token kept fresh from a refresh token, for an MCP server's `authorization` header. See "MCP
// servers" in docs/PROGRAMMERS_MANUAL.md.

export interface RefreshingTokenOptions {
	/** The token endpoint. Default Google's, `https://oauth2.googleapis.com/token`. */
	readonly tokenUrl?: string;
	readonly clientId: string;
	readonly clientSecret?: string;
	readonly refreshToken: string;
	/** Renew this long before the token expires, in ms. Default 60000. */
	readonly marginMs?: number;
	readonly fetch?: typeof fetch;
	readonly now?: () => number;
}

/**
 * A function that returns `Bearer <access token>`, renewing the token with the refresh token when it is about to
 * expire. Pass it as a header value: `headers: { authorization: refreshingToken({ ... }) }`.
 */
export function refreshingToken(options: RefreshingTokenOptions): () => Promise<string> {
	for (const field of ["clientId", "refreshToken"] as const) {
		if (typeof options[field] !== "string" || options[field] === "") {
			throw new TypeError(`refreshingToken: \`${field}\` is missing`);
		}
	}
	const now = options.now ?? Date.now;
	const fetcher = options.fetch ?? fetch;
	let token: { value: string; expiresAt: number } | undefined;
	let pending: Promise<string> | undefined;
	const renew = async () => {
		const body = new URLSearchParams({
			grant_type: "refresh_token",
			refresh_token: options.refreshToken,
			client_id: options.clientId,
			...(options.clientSecret === undefined ? {} : { client_secret: options.clientSecret }),
		});
		const response = await fetcher(options.tokenUrl ?? "https://oauth2.googleapis.com/token", {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body,
		});
		const answer = (await response.json().catch(() => ({}))) as {
			access_token?: string;
			expires_in?: number;
			error?: string;
		};
		if (!response.ok || typeof answer.access_token !== "string") {
			throw new Error(`refreshing the OAuth token failed: ${response.status} ${answer.error ?? ""}`.trim());
		}
		token = { value: answer.access_token, expiresAt: now() + (answer.expires_in ?? 3600) * 1000 };
		return answer.access_token;
	};
	return async () => {
		if (token === undefined || now() >= token.expiresAt - (options.marginMs ?? 60_000)) {
			pending ??= renew().finally(() => {
				pending = undefined;
			});
			await pending;
		}
		return `Bearer ${token?.value}`;
	};
}
