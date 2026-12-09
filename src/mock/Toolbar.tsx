import { For, Show } from "solid-js";
import {
  MOCK_AUTHS,
  MOCK_DELAYS,
  MOCK_PRESETS,
  MOCK_THEMES,
  type MockAuth,
  type MockPreset,
  type MockTheme,
} from "./fixtures";
import "./toolbar.css";

const PRESET_LABELS: Record<MockPreset, string> = {
  default: "Default",
  empty: "Empty",
  stress: "Stress",
  error: "Error",
};

const AUTH_LABELS: Record<MockAuth, string> = {
  "signed-in": "Signed in",
  "signed-out": "Signed out",
  loading: "Loading",
};

const THEME_LABELS: Record<MockTheme, string> = {
  system: "System",
  light: "Light",
  dark: "Dark",
};

export function MockToolbar(props: {
  open: boolean;
  hidden: boolean;
  preset: MockPreset;
  auth: MockAuth;
  theme: MockTheme;
  delayMs: number;
  onToggleOpen: () => void;
  onHide: () => void;
  onPreset: (preset: MockPreset) => void;
  onAuth: (auth: MockAuth) => void;
  onTheme: (theme: MockTheme) => void;
  onDelay: (delayMs: number) => void;
  onReset: () => void;
}) {
  return (
    <Show when={!props.hidden}>
      <aside class="mock-bar" aria-label="Mock UI controls">
        <Show when={props.open}>
          <div class="mock-bar-panel">
            <div class="mock-bar-head">
              <span class="mock-bar-title">UI Preview Mock</span>
              <span class="mock-bar-kbd">Alt+M</span>
            </div>

            <div class="mock-bar-row">
              <span class="mock-bar-label">Dataset</span>
              <div class="mock-bar-group" role="group" aria-label="Dataset preset">
                <For each={MOCK_PRESETS}>
                  {(item) => (
                    <button
                      type="button"
                      class={["mock-bar-chip", { active: props.preset === item }]}
                      aria-pressed={props.preset === item ? "true" : "false"}
                      onClick={() => props.onPreset(item)}
                    >
                      {PRESET_LABELS[item]}
                    </button>
                  )}
                </For>
              </div>
            </div>

            <div class="mock-bar-row">
              <span class="mock-bar-label">Auth state</span>
              <div class="mock-bar-group" role="group" aria-label="Auth state">
                <For each={MOCK_AUTHS}>
                  {(item) => (
                    <button
                      type="button"
                      class={["mock-bar-chip", { active: props.auth === item }]}
                      aria-pressed={props.auth === item ? "true" : "false"}
                      onClick={() => props.onAuth(item)}
                    >
                      {AUTH_LABELS[item]}
                    </button>
                  )}
                </For>
              </div>
            </div>

            <div class="mock-bar-row">
              <span class="mock-bar-label">Theme</span>
              <div class="mock-bar-group" role="group" aria-label="Theme">
                <For each={MOCK_THEMES}>
                  {(item) => (
                    <button
                      type="button"
                      class={["mock-bar-chip", { active: props.theme === item }]}
                      aria-pressed={props.theme === item ? "true" : "false"}
                      onClick={() => props.onTheme(item)}
                    >
                      {THEME_LABELS[item]}
                    </button>
                  )}
                </For>
              </div>
            </div>

            <div class="mock-bar-row">
              <span class="mock-bar-label">Latency</span>
              <div class="mock-bar-group" role="group" aria-label="Latency">
                <For each={MOCK_DELAYS}>
                  {(ms) => (
                    <button
                      type="button"
                      class={["mock-bar-chip", { active: props.delayMs === ms }]}
                      aria-pressed={props.delayMs === ms ? "true" : "false"}
                      onClick={() => props.onDelay(ms)}
                    >
                      {ms === 0 ? "0 ms" : `${ms} ms`}
                    </button>
                  )}
                </For>
              </div>
            </div>

            <div class="mock-bar-foot">
              <button type="button" class="mock-bar-link" onClick={() => props.onReset()}>
                Reset data
              </button>
              <a class="mock-bar-link" href="/authorize" target="_blank" rel="noopener">
                Consent UI ↗
              </a>
              <button type="button" class="mock-bar-link end" onClick={() => props.onHide()}>
                Hide
              </button>
            </div>
          </div>
        </Show>

        <button
          type="button"
          class="mock-bar-pill"
          aria-expanded={props.open ? "true" : "false"}
          onClick={() => props.onToggleOpen()}
        >
          <span
            class={[
              "mock-bar-dot",
              {
                err: props.preset === "error",
                warn: props.preset !== "error" && (props.auth !== "signed-in" || props.delayMs > 0),
              },
            ]}
            aria-hidden="true"
          />
          <span>
            Mock: {PRESET_LABELS[props.preset]}
            {props.auth !== "signed-in" ? ` · ${AUTH_LABELS[props.auth]}` : ""}
            {props.theme !== "system" ? ` · ${THEME_LABELS[props.theme]}` : ""}
          </span>
        </button>
      </aside>
    </Show>
  );
}
