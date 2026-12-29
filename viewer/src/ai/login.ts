import { HttpError } from "../web/http.ts";
import type { LoginState } from "./api.ts";
import type { Models } from "./models.ts";

const LOGIN_MS = 15 * 60_000;

/** One Pi login. Keep the latest screen so the browser can subscribe after the first prompt. */
export class Login {
  readonly id = crypto.randomUUID();
  private readonly controller = new AbortController();
  private readonly timer = setTimeout(() => this.cancel("Sign-in timed out. Try again."), LOGIN_MS);
  private state: LoginState = {};
  private send?: (state: LoginState) => void;
  private submit?: (answer: string) => void;
  private step = 0;

  constructor(models: Models, provider: string) {
    const { signal } = this.controller;
    void models
      .signIn(provider, {
        signal,
        notify: (event) => {
          if (event.type === "auth_url") this.show({ url: event.url, message: event.instructions });
          else if (event.type === "device_code") this.show({ url: event.verificationUri, code: event.userCode });
          else this.show({ message: event.message });
        },
        prompt: async (prompt) => {
          const abort = prompt.signal ? AbortSignal.any([signal, prompt.signal]) : signal;
          abort.throwIfAborted();
          const { promise, resolve, reject } = Promise.withResolvers<string>();
          const cancel = () => {
            this.submit = undefined;
            reject(abort.reason);
          };
          abort.addEventListener("abort", cancel, { once: true });
          this.submit = (answer) => {
            abort.removeEventListener("abort", cancel);
            resolve(answer);
          };
          this.show({
            ...this.state,
            prompt: {
              step: ++this.step,
              message: prompt.message,
              ...(prompt.type === "select" ? { options: prompt.options } : { placeholder: prompt.placeholder }),
            },
          });
          return promise;
        },
      })
      .then(
        () => this.finish(),
        (error) => {
          // Provider errors may include raw token responses. Don't relay those to the browser.
          const message =
            error instanceof HttpError
              ? error.message
              : /^Port \d+ is in use/.test(error?.message)
                ? "The login port is busy. Close other sign-ins and try again."
                : "Sign-in failed. Check the code or redirect URL and try again.";
          this.finish(message);
        },
      );
  }

  get pending() {
    return !this.state.done;
  }

  watch(send: (state: LoginState) => void) {
    if (this.send) throw new HttpError(409, "Already watching this sign-in");
    this.send = send;
    send(this.state);
    return () => {
      this.send = undefined;
      this.cancel();
    };
  }

  answer({ step, answer }: Record<string, unknown>) {
    const { prompt } = this.state;
    if (!prompt || !this.submit || step !== prompt.step) throw new HttpError(409, "This sign-in step has ended");
    if (
      typeof answer !== "string" ||
      !answer.trim() ||
      (prompt.options && !prompt.options.some((o) => o.id === answer))
    )
      throw new HttpError(400, "Invalid sign-in answer");
    this.submit(answer.trim());
    this.submit = undefined;
    this.show({});
  }

  cancel(message = "Sign-in cancelled") {
    if (!this.pending) return;
    this.finish(message);
    this.controller.abort();
  }

  private finish(error?: string) {
    clearTimeout(this.timer);
    this.submit = undefined;
    this.show({ done: true, error });
  }

  private show(state: LoginState) {
    if (!this.pending) return;
    this.state = state;
    this.send?.(state);
  }
}
