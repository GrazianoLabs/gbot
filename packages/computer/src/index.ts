// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

export {
	BROWSER_INPUTS,
	BROWSER_NOT_EXECUTED,
	type Browser,
	type BrowserCall,
	type BrowserInputs,
	type BrowserResult,
	type BrowserTarget,
	type BrowserUseOptions,
	browserUse,
	type CoordinateTarget,
	describeTabs,
	type RefTarget,
} from "./browser-use.ts";
export { CdpConnection, CdpError, devtoolsEndpoint } from "./cdp.ts";
export { type CdpBrowser, type CdpBrowserOptions, cdpBrowser, checkUrl } from "./cdp-browser.ts";
export {
	ComputerUse,
	type ComputerUseOptions,
	computerUse,
	type Desktop,
	keyNames,
	type MouseButton,
	NOT_EXECUTED,
	type Point,
	type ScrollDirection,
} from "./computer-use.ts";
export { type DesktopBrowserOptions, desktopBrowser } from "./desktop-browser.ts";
export { type FakeBrowser, type FakeBrowserOptions, type FakePage, fakeBrowser } from "./fake-browser.ts";
export { encodePng, type FakeDesktop, type FakeDesktopOptions, fakeDesktop } from "./fake-desktop.ts";
export { type FakeVncServer, type FakeVncServerOptions, fakeVncServer } from "./fake-vnc.ts";
export {
	type FirecrackerVmOptions,
	firecrackerComputer,
	firecrackerHome,
	firecrackerHostProblem,
	firecrackerVm,
	guestMac,
	type MicrovmConfigOptions,
	microvmConfig,
} from "./firecracker.ts";
export { type KeyDefinition, keyDefinition, type Modifier, parseChord } from "./keys.ts";
export { type LocalComputer, type LocalComputerOptions, localComputer } from "./local.ts";
export {
	type MicroVm,
	type MicrovmComputer,
	type MicrovmComputerOptions,
	microvmComputer,
	type ProcessOptions,
	quote as shellQuote,
} from "./microvm.ts";
export { claimTap, DEFAULT_TAP, type TapLink, type TapPoolOptions, tapPool } from "./tap-pool.ts";
export { type TestVm, type TestVmOptions, testVm } from "./test-vm.ts";
export {
	BROWSER_MEMBERS,
	BROWSER_TOOL_PREFIX,
	BROWSER_TOOLSET,
	type BrowserMember,
	type BrowserResultDetails,
	type BrowserState,
	type BrowserStateChange,
	type BrowserTab,
	COMPUTER_MEMBERS,
	COMPUTER_TOOLSET,
	type ComputerMember,
	OPTIONAL_BROWSER_MEMBERS,
	type OptionalBrowserMember,
	toClientToolsetRequest,
	withClientToolsets,
} from "./toolset.ts";
export { parseCursor, type XdotoolDesktopOptions, xdotoolCommands, xdotoolDesktop } from "./xdotool.ts";
