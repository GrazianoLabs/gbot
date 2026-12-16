// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0
//
// Key names to the fields of CDP's Input.dispatchKeyEvent, for a US keyboard layout.

export interface KeyDefinition {
	/** DOM `key`, such as `Enter` or `a`. */
	readonly key: string;
	/** DOM `code`, such as `Enter` or `KeyA`. */
	readonly code: string;
	readonly keyCode: number;
	/** The text the key types without modifiers, if any. */
	readonly text?: string;
	readonly location?: number;
}

export type Modifier = "Alt" | "Control" | "Meta" | "Shift";

/** CDP's modifier bit for each modifier key. */
export const MODIFIER_BITS: Readonly<Record<Modifier, number>> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };

const MODIFIER_NAMES: Readonly<Record<string, Modifier>> = {
	alt: "Alt",
	option: "Alt",
	ctrl: "Control",
	control: "Control",
	meta: "Meta",
	cmd: "Meta",
	command: "Meta",
	super: "Meta",
	win: "Meta",
	shift: "Shift",
};

const NAMED: Readonly<Record<string, KeyDefinition>> = {
	Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
	Tab: { key: "Tab", code: "Tab", keyCode: 9 },
	Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
	Delete: { key: "Delete", code: "Delete", keyCode: 46 },
	Escape: { key: "Escape", code: "Escape", keyCode: 27 },
	Insert: { key: "Insert", code: "Insert", keyCode: 45 },
	Home: { key: "Home", code: "Home", keyCode: 36 },
	End: { key: "End", code: "End", keyCode: 35 },
	PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
	PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
	ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
	ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
	ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
	ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
	Space: { key: " ", code: "Space", keyCode: 32, text: " " },
	Alt: { key: "Alt", code: "AltLeft", keyCode: 18, location: 1 },
	Control: { key: "Control", code: "ControlLeft", keyCode: 17, location: 1 },
	Meta: { key: "Meta", code: "MetaLeft", keyCode: 91, location: 1 },
	Shift: { key: "Shift", code: "ShiftLeft", keyCode: 16, location: 1 },
};

const ALIASES: Readonly<Record<string, string>> = {
	return: "Enter",
	enter: "Enter",
	tab: "Tab",
	backspace: "Backspace",
	back_space: "Backspace",
	delete: "Delete",
	del: "Delete",
	escape: "Escape",
	esc: "Escape",
	insert: "Insert",
	home: "Home",
	end: "End",
	pageup: "PageUp",
	page_up: "PageUp",
	prior: "PageUp",
	pagedown: "PageDown",
	page_down: "PageDown",
	next: "PageDown",
	up: "ArrowUp",
	arrowup: "ArrowUp",
	down: "ArrowDown",
	arrowdown: "ArrowDown",
	left: "ArrowLeft",
	arrowleft: "ArrowLeft",
	right: "ArrowRight",
	arrowright: "ArrowRight",
	space: "Space",
	spacebar: "Space",
	" ": "Space",
};

const PUNCTUATION: Readonly<Record<string, readonly [code: string, keyCode: number, shifted: string]>> = {
	"`": ["Backquote", 192, "~"],
	"-": ["Minus", 189, "_"],
	"=": ["Equal", 187, "+"],
	"[": ["BracketLeft", 219, "{"],
	"]": ["BracketRight", 221, "}"],
	"\\": ["Backslash", 220, "|"],
	";": ["Semicolon", 186, ":"],
	"'": ["Quote", 222, '"'],
	",": ["Comma", 188, "<"],
	".": ["Period", 190, ">"],
	"/": ["Slash", 191, "?"],
};
const SHIFTED_DIGITS = ")!@#$%^&*(";

/** The definition of a key name such as `Enter`, `Page_Down`, `a`, `A`, `5`, `F5` or `/`. */
export function keyDefinition(name: string): KeyDefinition {
	const named = NAMED[name] ?? NAMED[ALIASES[name.toLowerCase()] ?? ""];
	if (named !== undefined) return named;
	const modifier = MODIFIER_NAMES[name.toLowerCase()];
	if (modifier !== undefined) return NAMED[modifier] as KeyDefinition;
	const fn = /^[fF]([1-9]|1[0-2])$/.exec(name);
	if (fn !== null) {
		const n = Number(fn[1]);
		return { key: `F${n}`, code: `F${n}`, keyCode: 111 + n };
	}
	if (name.length === 1) {
		const lower = name.toLowerCase();
		if (lower >= "a" && lower <= "z") {
			return {
				key: name,
				code: `Key${lower.toUpperCase()}`,
				keyCode: lower.toUpperCase().charCodeAt(0),
				text: name,
			};
		}
		if (name >= "0" && name <= "9")
			return { key: name, code: `Digit${name}`, keyCode: name.charCodeAt(0), text: name };
		const digit = SHIFTED_DIGITS.indexOf(name);
		if (digit >= 0) return { key: name, code: `Digit${digit}`, keyCode: 48 + digit, text: name };
		for (const [base, [code, keyCode, shifted]] of Object.entries(PUNCTUATION)) {
			if (name === base || name === shifted) return { key: name, code, keyCode, text: name };
		}
		// Anything else, such as é, is typed as text.
		return { key: name, code: "", keyCode: 0, text: name };
	}
	throw new Error(`unknown key ${JSON.stringify(name)}`);
}

/** A chord such as `ctrl+shift+t`: its modifiers, and its key unless it is only modifiers. */
export function parseChord(chord: string): { readonly modifiers: readonly Modifier[]; readonly key?: KeyDefinition } {
	// `+` alone, or a chord ending in `++`, means the plus key.
	const parts =
		chord === "+" ? ["+"] : chord.endsWith("++") ? [...chord.slice(0, -2).split("+"), "+"] : chord.split("+");
	const modifiers: Modifier[] = [];
	let key: KeyDefinition | undefined;
	for (const part of parts) {
		const modifier = part === "+" ? undefined : MODIFIER_NAMES[part.toLowerCase()];
		if (modifier !== undefined) {
			if (!modifiers.includes(modifier)) modifiers.push(modifier);
		} else if (key !== undefined) {
			throw new Error(`a chord has one key besides its modifiers, not ${JSON.stringify(chord)}`);
		} else {
			key = part === "+" ? { key: "+", code: "Equal", keyCode: 187, text: "+" } : keyDefinition(part);
		}
	}
	if (key === undefined && modifiers.length === 0) throw new Error(`empty key chord ${JSON.stringify(chord)}`);
	return key === undefined ? { modifiers } : { modifiers, key };
}

/** The CDP modifier bitmask for these modifiers. */
export function modifierBits(modifiers: readonly Modifier[]): number {
	return modifiers.reduce((bits, modifier) => bits | MODIFIER_BITS[modifier], 0);
}

/** Parse a modifiers string such as `ctrl+shift`, as the click tools take it. */
export function parseModifiers(text: string | undefined): Modifier[] {
	if (text === undefined || text.trim() === "") return [];
	return text
		.split(/[+\s]+/)
		.filter(Boolean)
		.map((name) => {
			const modifier = MODIFIER_NAMES[name.toLowerCase()];
			if (modifier === undefined) throw new Error(`unknown modifier ${JSON.stringify(name)}`);
			return modifier;
		});
}
