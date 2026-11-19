import {
	type AgentChange,
	type AnyTask,
	defineExtension,
	type Extension,
	type ModelRef,
	type ToolRegistration,
} from "@earendil-works/pi-durable";

/**
 * What an agent author writes. gbot stores the agent's choices per conversation (pi-durable's `pi.agent` document) and
 * installs its code as extensions in the registry, so a restarted server resolves the same agent by name.
 */
export interface AgentDefinition {
	/** Lowercase letters, digits and dashes; also names the agent's storage and its extension. */
	readonly name: string;
	readonly model: ModelRef;
	readonly instructions?: string;
	/** Extensions the agent selects, such as pi-durable's `CodingTools`. */
	readonly extensions?: readonly Extension[];
	/** The agent's own tools, installed as the extension `gbot.agent.<name>`. */
	readonly tools?: readonly ToolRegistration[];
	/** Durable tasks the agent can start, such as reminders. Installed with the agent's own extension. */
	readonly tasks?: readonly AnyTask[];
}

const AGENT_NAME = /^[a-z][a-z0-9-]{0,62}$/;

export function defineAgent(definition: AgentDefinition): AgentDefinition {
	if (!AGENT_NAME.test(definition.name)) {
		throw new TypeError(
			`Invalid agent name "${definition.name}": use 1 to 63 lowercase letters, digits or dashes, starting with a letter`,
		);
	}
	return Object.freeze({ ...definition });
}

const extensions = new WeakMap<AgentDefinition, Extension>();

/** The extension that carries the agent's own tools and tasks. The same object every call, as the registry expects. */
export function agentExtension(agent: AgentDefinition): Extension {
	let extension = extensions.get(agent);
	if (extension === undefined) {
		extension = defineExtension({
			name: `gbot.agent.${agent.name}`,
			tools: agent.tools ?? [],
			tasks: agent.tasks ?? [],
		});
		extensions.set(agent, extension);
	}
	return extension;
}

/** What a running agent can change without new code: its model and its instructions. */
export interface AgentRedefinition {
	readonly model?: ModelRef;
	/** `null` removes the instructions. */
	readonly instructions?: string | null;
}

/**
 * The same agent with another model or other instructions. It shares the original's extension, so a registry that has
 * the original installed runs the new definition without installing anything.
 */
export function redefineAgent(agent: AgentDefinition, change: AgentRedefinition): AgentDefinition {
	const { instructions: _instructions, ...rest } = agent;
	const instructions = change.instructions === undefined ? agent.instructions : (change.instructions ?? undefined);
	const next = Object.freeze({
		...rest,
		...(change.model === undefined ? {} : { model: change.model }),
		...(instructions === undefined ? {} : { instructions }),
	});
	extensions.set(next, agentExtension(agent));
	return next;
}

/** Every extension the agent needs installed, in selection order. */
export function agentExtensions(agent: AgentDefinition): readonly Extension[] {
	return [...(agent.extensions ?? []), agentExtension(agent)];
}

/** The pi-durable agent change that selects this agent on a conversation. */
export function agentChoices(agent: AgentDefinition): AgentChange {
	return {
		model: agent.model,
		instructions: agent.instructions ?? null,
		extensions: agentExtensions(agent),
	};
}
