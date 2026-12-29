/**
 * HTTP contract between the server (src/ai) and the page. Types only.
 *
 * All routes are under /api/ai. Errors are {error: string} with a 4xx or 5xx status.
 *
 *   GET    state                                  -> AiState
 *   PUT    settings            Partial<Settings>  -> AiState
 *   PUT    auth/:provider      {apiKey}           -> AiState
 *   POST   auth/:provider                         -> {id} starts OAuth
 *   DELETE auth/:provider                         -> AiState signs out
 *   GET    login/:id                              -> LoginState events
 *   PUT    login/:id          {step,answer}       -> 204
 *   DELETE login/:id                              -> 204 cancels sign-in
 *   PUT    search              {apiKey}           -> AiState (the Tavily key; empty forgets it)
 *
 *   GET    projects                               -> ProjectSummary[]
 *   POST   projects            {name, car}        -> ProjectSummary
 *   GET    projects/:id                           -> Project
 *   DELETE projects/:id                           -> 204
 *   POST   projects/:id/uploads?name=   raw bytes -> {name}
 *   GET    projects/:id/file?path=                -> the file; path is project-relative (uploads/.., versions/..)
 *   GET    projects/:id/pixels?version=n&kind=paint|spec -> same format as /api/paint
 *   POST   projects/:id/message {text, uploads}   -> 202; steers the agent if it is running
 *   POST   projects/:id/stop                      -> 204
 *   GET    projects/:id/events SSE, data: ProjectEvent
 *   POST   projects/:id/versions/:n/restore       -> 204
 *   GET    projects/:id/versions/:n/download?log -> zip; with log, the whole chat too
 */
import type { CheckReport } from "../livery/types.ts";

export interface Settings {
  provider: string | null;
  model: string | null;
  thinking: "off" | "low" | "medium" | "high";
  imageProvider: string | null; // of the model the agent makes artwork with; null for none
  imageModel: string | null;
  customerId: string; // empty for plain file names
  endpoints: Record<string, { url: string; on: boolean }>; // by provider id; url is a host or base URL, used while on
}

export interface LoginState {
  url?: string;
  code?: string;
  message?: string;
  prompt?: { step: number; message: string; placeholder?: string; options?: readonly { id: string; label: string }[] };
  done?: boolean;
  error?: string;
}

export interface AiState {
  settings: Settings;
  providers: {
    id: string;
    name: string;
    configured: boolean;
    apiKey: boolean;
    subscription?: string;
    signedIn?: boolean;
  }[];
  models: { provider: string; id: string; name: string }[]; // image-capable models of configured providers
  imageModels: AiState["models"]; // image generators of configured providers
  searchKey: boolean; // whether web searches use a Tavily key
}

export interface ProjectSummary {
  id: string;
  name: string;
  car: string; // car id
  updated: number; // ms since epoch
  running: boolean;
}

export interface Version {
  n: number;
  created: number;
  report: CheckReport;
  previews: string[]; // project-relative, contact sheet first
}

export interface ToolCallInfo {
  name: string;
  summary: string; // the argument that tells calls apart
  intent?: string; // what the model says the call is for
  ms?: number; // how long it ran
}

export interface ChatEntry {
  id: string; // an entry with a known id replaces the earlier one
  role: "user" | "assistant" | "tool";
  text: string;
  images: string[]; // project-relative paths
  save?: string[]; // project-relative files offered to the user
  tool?: ToolCallInfo & { done: boolean; error: boolean };
}

export interface Usage {
  input: number;
  output: number;
  cost: number; // US dollars
}

export interface Project extends ProjectSummary {
  uploads: string[];
  versions: Version[];
  transcript: ChatEntry[];
  usage: Usage;
}

/** What a running agent is doing now; idle is a status that is not running. */
export interface Activity {
  phase: "waiting" | "thinking" | "receiving" | "preparing" | "executing" | "retrying" | "compacting" | "stopping";
  tool?: string; // preparing and executing
  attempt?: string; // retrying, such as 2/3
  elapsed: number; // ms in this phase
  chars: number; // received in this phase
}

export type ProjectEvent =
  | { type: "activity"; activity: Activity }
  | { type: "entry"; entry: ChatEntry }
  | { type: "status"; running: boolean; usage: Usage }
  | { type: "version"; version: Version }
  | { type: "error"; message: string };
