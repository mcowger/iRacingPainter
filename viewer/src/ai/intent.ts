/**
 * Every tool the model is shown takes `i`, a few words on what the call is for, which the chat shows. Only the
 * declarations in the request have it: the tools' own schemas do not, so calls from a codemode script need none.
 */
import type { Message } from "@earendil-works/pi-ai";

const INTENT_PROPERTY = {
  type: "string",
  description:
    "Shown to the user: 2 to 6 words on what this call is for, starting with a present participle, " +
    "such as Checking the sponsor layers",
};

/** The messages with `i` first among each tool's parameters, so that it arrives first. */
export function withIntent(messages: Message[]): Message[] {
  return messages.map((message) =>
    message.role !== "system" || !message.toolsAdded
      ? message
      : {
          ...message,
          toolsAdded: message.toolsAdded.map((tool) => {
            const { properties, required = [] } = tool.parameters as { properties?: object; required?: string[] };
            return {
              ...tool,
              parameters: {
                ...tool.parameters,
                properties: { i: INTENT_PROPERTY, ...properties },
                required: ["i", ...required],
              },
            };
          }),
        },
  );
}

export function intentOf(args: Record<string, unknown>): string | undefined {
  if (typeof args.i !== "string") return;
  return args.i.trim().replace(/\.+$/, "").slice(0, 200) || undefined;
}
