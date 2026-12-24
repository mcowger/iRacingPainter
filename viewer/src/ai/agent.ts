/** One pi agent session per project: its chat and its runs. */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AssistantMessage, ImageContent, Message, TextContent } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  createAgentSession,
  createCodemodeExtension,
  DefaultResourceLoader,
  type SessionEntry,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
// Bun embeds the file in a compiled binary and gives its path there.
import quickjsWasm from "quickjs-wasi/quickjs.wasm" with { type: "file" };
// Not exported by the package, but its Bun build needs it.
import { setEmbeddedQuickJSWasmPath } from "../../node_modules/@earendil-works/pi-coding-agent/dist/config.js";
import skill from "../livery/SKILL.md" with { type: "text" };
import type { Engine, EngineEnv } from "../livery/types.ts";
import { HttpError } from "../web/http.ts";
import type { Activity, ChatEntry, ProjectEvent, ToolCallInfo, Usage } from "./api.ts";
import { imageContent, prunedImages } from "./images.ts";
import type { Chosen, Models } from "./models.ts";
import type { Meta, Projects } from "./projects.ts";
import { intentOf, withIntent } from "./intent.ts";
import { PI_TOOLS, systemPrompt } from "./prompt.ts";
import { liveryTools, readTool } from "./tools.ts";

setEmbeddedQuickJSWasmPath(quickjsWasm as unknown as string);

const BUILTIN_SKILL = "iracing-livery-design";
/** A request that never answers is retried by pi after this long. */
const HTTP_IDLE_MS = 120_000;
/** A reply that stops arriving partway is not covered by that, so the run is aborted after this long. */
const STALL_MS = 180_000;
/** An image request has no stream to watch, so it is given up after this long. */
const IMAGE_TIMEOUT_MS = 300_000;
/** Long sessions are compacted at this many tokens, well before a large model's window: every request resends them. */
const COMPACT_AT = 200_000;
const MIN_RESERVE = 16_384; // pi's own, for models with small windows
const MAX_CHAT_TEXT = 4000;
/** Ends a user message that has uploads, naming them for the model and for the chat. */
const ATTACHED = /\n*\[attached: (uploads\/[^\]]*)\]$/;

export interface AgentDeps {
  dir: string; // the AI dir
  projects: Projects;
  models: Models;
  engine: Engine;
  env: () => EngineEnv;
  stallMs?: number;
  imageTimeoutMs?: number;
}

interface Run {
  id: string;
  listeners: Set<(event: ProjectEvent) => void>;
  session?: Promise<AgentSession>;
  live?: AgentSession;
  imaging?: boolean; // whether the session was opened with generate_image
  running: boolean;
  stopped: boolean;
  done: Promise<void>;
  calls: Map<string, ToolCallInfo & { started: number }>;
  heard: number; // when the session last reported anything
  activity: Omit<Activity, "elapsed"> & { since: number };
}

const summary = (args: Record<string, unknown>) =>
  String(
    args.code ??
      args.path ??
      args.from ??
      args.first ??
      args.pattern ??
      args.layer ??
      ((args.views ?? args.paths) as string[] | undefined)?.join(", ") ??
      "",
  ).slice(0, 200);

const textOf = (content: string | (TextContent | ImageContent | { type: string })[]) =>
  typeof content === "string"
    ? content
    : content.flatMap((c) => (c.type === "text" ? [(c as TextContent).text] : [])).join("\n");

function userEntry(message: Extract<Message, { role: "user" }>): ChatEntry {
  const text = textOf(message.content);
  const attached = ATTACHED.exec(text);
  return {
    id: `u${message.timestamp}`,
    role: "user",
    text: text.replace(ATTACHED, ""),
    images: attached ? attached[1].split(", ") : [],
  };
}

/** Nothing to show for a turn that only calls tools. */
function assistantEntry(message: AssistantMessage): ChatEntry | undefined {
  let text = textOf(message.content);
  if (message.stopReason === "error")
    text = [text, message.errorMessage ?? "the model request failed"].filter(Boolean).join("\n\n");
  if (message.stopReason === "aborted") text = [text, "Stopped."].filter(Boolean).join("\n\n");
  if (text) return { id: `a${message.timestamp}`, role: "assistant", text, images: [] };
}

const toolCall = (name: string, args: Record<string, unknown>): ToolCallInfo => ({
  name,
  summary: summary(args),
  intent: intentOf(args),
});

function toolEntry(
  id: string,
  call: ToolCallInfo,
  result?: { content: (TextContent | ImageContent)[]; details?: unknown },
  error = false,
): ChatEntry {
  const text = result ? textOf(result.content) : "";
  const details = result?.details as { images?: string[]; save?: string[]; ms?: number } | undefined;
  return {
    id,
    role: "tool",
    text: text.length > MAX_CHAT_TEXT ? `${text.slice(0, MAX_CHAT_TEXT)}…` : text,
    images: details?.images ?? [],
    save: details?.save,
    tool: { ...call, ms: details?.ms, done: result !== undefined, error },
  };
}

function usageOf(entries: SessionEntry[]): Usage {
  const total = { input: 0, output: 0, cost: 0 };
  for (const entry of entries) {
    const usage =
      entry.type === "message"
        ? (entry.message as Partial<AssistantMessage>).usage
        : (entry as { usage?: AssistantMessage["usage"] }).usage;
    if (!usage) continue;
    total.input += usage.input + usage.cacheRead + usage.cacheWrite;
    total.output += usage.output;
    total.cost += usage.cost.total;
  }
  return total;
}

export class Agents {
  private runs = new Map<string, Run>();

  constructor(private deps: AgentDeps) {}

  private run(id: string): Run {
    let run = this.runs.get(id);
    if (!run) {
      run = {
        id,
        listeners: new Set(),
        running: false,
        stopped: false,
        done: Promise.resolve(),
        calls: new Map(),
        heard: 0,
        activity: { phase: "waiting", since: 0, chars: 0 },
      };
      this.runs.set(id, run);
    }
    return run;
  }

  running(id: string) {
    return this.runs.get(id)?.running ?? false;
  }

  private emit(run: Run, event: ProjectEvent) {
    if (!run.listeners.size) return;
    if (event.type === "entry") event.entry.text = this.deps.models.redact(event.entry.text);
    if (event.type === "error") event.message = this.deps.models.redact(event.message);
    for (const listener of run.listeners) listener(event);
  }

  /** Report what the run is doing. The phase's clock restarts only when the phase or tool changes. */
  private doing(run: Run, phase: Activity["phase"], { tool, attempt, chars = 0 }: Partial<Activity> = {}) {
    // Nothing replaces "stopping" until the next run.
    if (run.stopped && phase !== "stopping") return;
    const before = run.activity;
    run.activity =
      before.phase === phase && before.tool === tool && before.attempt === attempt
        ? { ...before, chars: before.chars + chars }
        : { phase, tool, attempt, chars, since: Date.now() };
    this.reportActivity(run, this.emit.bind(this, run));
  }

  private reportActivity(run: Run, send: (event: ProjectEvent) => void) {
    const { since, ...activity } = run.activity;
    send({ type: "activity", activity: { ...activity, elapsed: Date.now() - since } });
  }

  private sessions(id: string) {
    const dir = this.deps.projects.dir(id);
    return SessionManager.continueRecent(dir, join(dir, "session"));
  }

  private manager(id: string) {
    return this.runs.get(id)?.live?.sessionManager ?? this.sessions(id);
  }

  history(id: string): { transcript: ChatEntry[]; usage: Usage } {
    const entries = this.manager(id).getBranch();
    const chat = new Map<string, ChatEntry>();
    const calls = new Map<string, ToolCallInfo>();
    const add = (entry: ChatEntry | undefined) => entry && chat.set(entry.id, entry);
    const messages = entries.flatMap((e) => (e.type === "message" ? [e.message as Message] : []));
    for (const [at, message] of messages.entries()) {
      if (message.role === "user") add(userEntry(message));
      else if (message.role === "assistant") {
        // A failure that was retried: what came next speaks for it.
        if (message.stopReason === "error" && messages[at + 1]?.role === "assistant") continue;
        add(assistantEntry(message));
        for (const part of message.content) {
          if (part.type !== "toolCall") continue;
          const call = toolCall(part.name, part.arguments);
          calls.set(part.id, call);
          add(toolEntry(part.id, call));
        }
      } else if (message.role === "toolResult") {
        const call = calls.get(message.toolCallId) ?? { name: message.toolName, summary: "" };
        add(toolEntry(message.toolCallId, call, message, message.isError));
      }
    }
    const secrets = this.deps.models.secrets();
    const running = this.running(id);
    const transcript = [...chat.values()];
    for (const entry of transcript) {
      entry.text = this.deps.models.redact(entry.text, secrets);
      // A call without a result and nothing running was cut off.
      if (entry.tool && !entry.tool.done && !running) Object.assign(entry.tool, { done: true, error: true });
    }
    return { transcript, usage: usageOf(entries) };
  }

  /** Call the listener with the status now and every later event; returns how to stop. */
  watch(id: string, listener: (event: ProjectEvent) => void) {
    const run = this.run(id);
    listener({ type: "status", running: run.running, usage: usageOf(this.manager(id).getBranch()) });
    if (run.running) this.reportActivity(run, listener);
    run.listeners.add(listener);
    return () => void run.listeners.delete(listener);
  }

  private status(run: Run) {
    this.emit(run, { type: "status", running: run.running, usage: usageOf(this.manager(run.id).getBranch()) });
  }

  /** Start a run, or steer the one going. Resolves once the message is accepted. */
  async send(meta: Meta, text: string, uploads: string[]) {
    const { projects, models } = this.deps;
    const images = await Promise.all(
      uploads.map(async (name) => imageContent(await projects.file(meta.id, `uploads/${name}`))),
    );
    const message = uploads.length ? `${text}\n\n[attached: ${uploads.map((n) => `uploads/${n}`).join(", ")}]` : text;
    const chosen = await models.chosen();
    await projects.touch(meta.id);
    const run = this.run(meta.id);
    if (run.running) {
      if (run.stopped) throw new HttpError(409, "still stopping: send it again in a moment");
      const session = await run.session!;
      await session.steer(message, images);
      return;
    }
    // A session's tools are fixed when it opens, so one opened with or without an image model is opened anew.
    if (run.session && run.imaging !== !!chosen.image) {
      const old = run.session;
      run.session = run.live = undefined;
      void old.then(
        (session) => session.dispose(),
        () => {},
      );
    }
    run.running = true;
    run.stopped = false;
    this.status(run);
    run.activity = { phase: "waiting", chars: 0, since: Date.now() };
    this.reportActivity(run, this.emit.bind(this, run));
    run.done = (async () => {
      let watchdog: Timer | undefined;
      try {
        const session = await (run.session ??= this.open(meta, run, chosen));
        const { model } = chosen;
        if (
          session.model?.provider !== model.provider ||
          session.model.id !== model.id ||
          session.model.baseUrl !== model.baseUrl
        )
          await session.setModel(chosen.model);
        session.setThinkingLevel(chosen.thinking);
        const { provider, id, contextWindow } = chosen.model;
        session.settingsManager.applyOverrides({
          compaction: {
            modelOverrides: {
              [`${provider}/${id}`]: { reserveTokens: Math.max(MIN_RESERVE, contextWindow - COMPACT_AT) },
            },
          },
        });
        const stallMs = this.deps.stallMs ?? STALL_MS;
        run.heard = Date.now();
        watchdog = setInterval(
          () => {
            // Tools may rightly be silent for long, and so may compaction.
            if (run.calls.size || session.isCompacting || Date.now() - run.heard < stallMs) return;
            clearInterval(watchdog);
            this.emit(run, { type: "error", message: "the model stopped responding: send a message to continue" });
            void session.abort();
          },
          Math.min(stallMs, 5000),
        );
        if (!run.stopped) await session.prompt(message, { images });
      } catch (error) {
        if (!run.live) run.session = undefined; // try again next time
        console.error(`irpaint: agent: ${models.redact((error as Error).message)}`);
        this.emit(run, { type: "error", message: (error as Error).message });
      } finally {
        clearInterval(watchdog);
        run.running = false;
        this.status(run);
      }
    })();
  }

  async stop(id: string) {
    const run = this.runs.get(id);
    if (!run?.running) return;
    run.stopped = true;
    this.doing(run, "stopping");
    const session = await run.session?.catch(() => undefined);
    session?.clearQueue();
    await session?.abort();
    await run.done;
  }

  async forget(id: string) {
    await this.stop(id);
    const run = this.runs.get(id);
    (await run?.session?.catch(() => undefined))?.dispose();
    this.runs.delete(id);
  }

  async close() {
    await Promise.all([...this.runs.keys()].map((id) => this.forget(id)));
  }

  private async resources(meta: Meta, settingsManager: SettingsManager, tools: ToolDefinition[]) {
    const { dir, projects } = this.deps;
    const builtin = join(dir, "cache", "skills", BUILTIN_SKILL);
    await mkdir(builtin, { recursive: true });
    await writeFile(join(builtin, "SKILL.md"), skill as unknown as string);
    const loader = new DefaultResourceLoader({
      cwd: projects.dir(meta.id),
      agentDir: join(dir, "agent"),
      settingsManager,
      // Only what is listed here: nothing installed for the user's own pi, or written into a project.
      extensionFactories: [
        createCodemodeExtension({ mode: "on" }),
        (pi) => void pi.on("context", ({ messages }) => ({ messages: prunedImages(messages) })),
      ],
      noExtensions: true,
      noSkills: true,
      additionalSkillPaths: [builtin, join(dir, "skills")],
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      appendSystemPrompt: [],
      systemPrompt: systemPrompt(meta, BUILTIN_SKILL, tools),
    });
    await loader.reload();
    return loader;
  }

  private async open(meta: Meta, run: Run, chosen: Chosen): Promise<AgentSession> {
    const { dir, projects, models } = this.deps;
    const cwd = projects.dir(meta.id);
    const tools = [
      readTool(cwd),
      ...liveryTools({
        meta,
        projects,
        engine: this.deps.engine,
        env: this.deps.env,
        searchKey: () => models.searchKey(),
        generateImages:
          chosen.image &&
          ((context, options) =>
            models.generateImages(context, { ...options, timeoutMs: this.deps.imageTimeoutMs ?? IMAGE_TIMEOUT_MS })),
        emit: (event) => this.emit(run, event),
      }),
    ];
    const settingsManager = SettingsManager.inMemory({
      images: { autoResize: false },
      httpIdleTimeoutMs: HTTP_IDLE_MS,
    });
    const { session } = await createAgentSession({
      cwd,
      agentDir: join(dir, "agent"),
      modelRuntime: models.runtime,
      model: chosen.model,
      thinkingLevel: chosen.thinking,
      resourceLoader: await this.resources(meta, settingsManager, tools),
      sessionManager: this.sessions(meta.id),
      settingsManager,
      tools: [...Object.keys(PI_TOOLS), ...tools.map((t) => t.name)],
      customTools: tools,
    });
    await session.bindExtensions({});
    const convert = session.agent.convertToLlm;
    session.agent.convertToLlm = async (messages) => withIntent(await convert(messages));
    // Stored keys stay out of the session file, should a command print one.
    const after = session.agent.afterToolCall;
    session.agent.afterToolCall = async (context, signal) => {
      const changed = await after?.(context, signal);
      const secrets = models.secrets();
      const content = (changed?.content ?? context.result.content).map((c) =>
        c.type === "text" ? { ...c, text: models.redact(c.text, secrets) } : c,
      );
      // Kept with the result, so that the chat still shows it after a reload.
      const started = run.calls.get(context.toolCall.id)?.started;
      const details = changed?.details ?? context.result.details;
      return { ...changed, content, details: started ? { ...(details as object), ms: Date.now() - started } : details };
    };
    session.subscribe((event) => {
      run.heard = Date.now();
      // Calls made by a codemode script are not in the session, so the chat shows only the script.
      if ("parentToolCallId" in event && event.parentToolCallId) return;
      const executing = () =>
        this.doing(run, "executing", { tool: [...run.calls.values()].map((c) => c.name).join(", ") });
      if (event.type === "message_update") {
        const update = event.assistantMessageEvent;
        if (update.type === "thinking_delta") this.doing(run, "thinking", { chars: update.delta.length });
        else if (update.type === "text_delta") this.doing(run, "receiving", { chars: update.delta.length });
        else if (update.type === "toolcall_start" || update.type === "toolcall_delta") {
          const part = update.partial.content[update.contentIndex];
          this.doing(run, "preparing", {
            tool: part?.type === "toolCall" ? part.name : undefined,
            chars: update.type === "toolcall_delta" ? update.delta.length : 0,
          });
        }
      } else if (event.type === "turn_start") this.doing(run, "waiting");
      else if (event.type === "compaction_start") this.doing(run, "compacting");
      else if (event.type === "compaction_end") this.doing(run, "waiting");
      else if (event.type === "auto_retry_start")
        this.doing(run, "retrying", { attempt: `${event.attempt}/${event.maxAttempts}` });
      if (event.type === "message_start" && event.message.role === "user") {
        this.emit(run, { type: "entry", entry: userEntry(event.message) });
      } else if (
        (event.type === "message_update" || event.type === "message_end") &&
        event.message.role === "assistant"
      ) {
        // A failure may yet be retried, so it is shown when the agent gives up (agent_end).
        const entry = event.message.stopReason !== "error" && assistantEntry(event.message);
        if (entry) this.emit(run, { type: "entry", entry });
        if (event.type === "message_end") {
          // The message is in the session only after its listeners have run.
          queueMicrotask(() => this.status(run));
        }
      } else if (event.type === "agent_end" && !event.willRetry) {
        const last = event.messages.at(-1);
        const entry = last?.role === "assistant" && last.stopReason === "error" && assistantEntry(last);
        if (entry) this.emit(run, { type: "entry", entry });
      } else if (event.type === "tool_execution_start") {
        const call = toolCall(event.toolName, event.args);
        run.calls.set(event.toolCallId, { ...call, started: Date.now() });
        executing();
        this.emit(run, { type: "entry", entry: toolEntry(event.toolCallId, call) });
      } else if (event.type === "tool_execution_end") {
        const call = run.calls.get(event.toolCallId) ?? { name: event.toolName, summary: "" };
        run.calls.delete(event.toolCallId);
        if (run.calls.size) executing();
        else this.doing(run, "waiting");
        this.emit(run, { type: "entry", entry: toolEntry(event.toolCallId, call, event.result, event.isError) });
      }
    });
    run.live = session;
    run.imaging = !!chosen.image;
    return session;
  }
}
