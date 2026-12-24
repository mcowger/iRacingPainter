/**
 * HTTP contract between the server (src/ai) and the page. Types only.
 *
 * All routes are under /api/ai. Errors are {error: string} with a 4xx or 5xx status.
 *
 *   GET    state                                  -> AiState
 *   PUT    settings            Partial<Settings>  -> AiState
 *   PUT    auth/:provider      {apiKey}           -> AiState
 *   DELETE auth/:provider                         -> AiState
 *   POST   login               {provider}         -> {id}
 *   GET    login/:id/events    SSE, data: LoginEvent
 *   POST   login/:id/answer    {value}            -> 204
 *   DELETE login/:id                              -> 204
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
 *   GET    projects/:id/versions/:n/download      -> zip
 */
import type { CheckReport } from "../livery/types.ts";

export interface Settings {
  provider: string | null;
  model: string | null;
  thinking: "off" | "low" | "medium" | "high";
  customerId: string; // empty for plain file names
}

export interface AiState {
  settings: Settings;
  providers: { id: string; name: string; configured: boolean; stored: boolean; apiKey: boolean; login: boolean }[];
  models: { provider: string; id: string; name: string }[]; // image-capable models of configured providers
}

export type LoginEvent =
  | { type: "url"; url: string; instructions?: string }
  | { type: "prompt"; message: string; options?: { id: string; label: string }[] }
  | { type: "progress"; message: string }
  | { type: "done" }
  | { type: "error"; message: string };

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

export interface ChatEntry {
  id: string; // an entry with a known id replaces the earlier one
  role: "user" | "assistant" | "tool";
  text: string;
  images: string[]; // project-relative paths
  tool?: { name: string; summary: string; done: boolean; error: boolean };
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

export type ProjectEvent =
  | { type: "entry"; entry: ChatEntry }
  | { type: "status"; running: boolean; usage: Usage }
  | { type: "version"; version: Version }
  | { type: "error"; message: string };
