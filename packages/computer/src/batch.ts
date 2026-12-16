// Copyright (c) 2026 Graziano Labs Corp. SPDX-License-Identifier: Apache-2.0

import { type ConversationId, GenerationTask, type HookRegistration, hook } from "@earendil-works/pi-durable";

// Conversations whose current batch of tool calls has a failed computer or browser action. Claude plans a batch as
// one sequence, so after a failure the rest of it, in either toolset, is answered as not executed instead of run.
// Kept in memory: after a crash in the middle of a batch, its remaining actions run.
const halted = new Set<ConversationId>();

/** Whether an earlier computer or browser action in this conversation's current batch failed. */
export function batchHalted(conversation: ConversationId): boolean {
	return halted.has(conversation);
}

/** Record that an action in this conversation's current batch failed. */
export function haltBatch(conversation: ConversationId): void {
	halted.add(conversation);
}

/** The generation hook that ends a batch: after its tool calls, the next batch starts clean. */
export function endBatchHook(): HookRegistration {
	return hook(GenerationTask, {
		afterTools: (_assistant, _results, api) => {
			halted.delete(api.conversationId);
		},
	});
}
