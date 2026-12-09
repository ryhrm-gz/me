import { createEffect, createSignal, For, onSettled } from "solid-js";
import App from "../App";
import {
  MOCK_AUTHS,
  MOCK_PRESETS,
  MOCK_THEMES,
  type MockAuth,
  type MockPreset,
  type MockTheme,
} from "./fixtures";
import type { MockBackend, MockConfig } from "./server";
import { MockToolbar } from "./Toolbar";

export type MockInitialSettings = {
  preset: MockPreset;
  auth: MockAuth;
  theme: MockTheme;
  delayMs: number;
  hidden: boolean;
};

const isOneOf = <T extends string>(list: readonly T[], value: string | null): value is T =>
  value !== null && (list as readonly string[]).includes(value);

export function readInitialSettings(search = location.search): MockInitialSettings {
  const params = new URLSearchParams(search);
  const presetParam = params.get("preset");
  const authParam = params.get("auth");
  const themeParam = params.get("theme");
  const preset: MockPreset = isOneOf(MOCK_PRESETS, presetParam) ? presetParam : "default";
  const auth: MockAuth = isOneOf(MOCK_AUTHS, authParam) ? authParam : "signed-in";
  const theme: MockTheme = isOneOf(MOCK_THEMES, themeParam) ? themeParam : "system";
  const rawDelay = Number(params.get("delay"));
  const delayMs = Number.isFinite(rawDelay) && rawDelay >= 0 ? Math.round(rawDelay) : 0;
  const hidden = params.get("toolbar") === "0";
  return { preset, auth, theme, delayMs, hidden };
}

function writeUrlSettings(s: MockInitialSettings) {
  const params = new URLSearchParams(location.search);
  const setOrDelete = (key: string, value: string | null) => {
    if (value === null) params.delete(key);
    else params.set(key, value);
  };
  setOrDelete("preset", s.preset === "default" ? null : s.preset);
  setOrDelete("auth", s.auth === "signed-in" ? null : s.auth);
  setOrDelete("theme", s.theme === "system" ? null : s.theme);
  setOrDelete("delay", s.delayMs === 0 ? null : String(s.delayMs));
  setOrDelete("toolbar", s.hidden ? "0" : null);
  const search = params.toString();
  const next = `${location.pathname}${search ? `?${search}` : ""}${location.hash}`;
  history.replaceState(null, "", next);
}

export function MockPreviewRoot(props: {
  initial: MockInitialSettings;
  config: MockConfig;
  backend: MockBackend;
  syncUrl?: boolean;
}) {
  const [preset, setPreset] = createSignal<MockPreset>(() => props.initial.preset);
  const [auth, setAuth] = createSignal<MockAuth>(() => props.initial.auth);
  const [theme, setTheme] = createSignal<MockTheme>(() => props.initial.theme);
  const [delayMs, setDelayMs] = createSignal<number>(() => props.initial.delayMs);
  const [open, setOpen] = createSignal(false);
  const [hidden, setHidden] = createSignal<boolean>(() => props.initial.hidden);
  const [mountKey, setMountKey] = createSignal(1);

  const remount = () => setMountKey((k) => k + 1);

  createEffect(
    () => theme(),
    (t) => {
      document.documentElement.style.colorScheme = t === "system" ? "" : t;
      return () => {
        document.documentElement.style.colorScheme = "";
      };
    },
  );

  createEffect(
    () => ({
      sync: props.syncUrl !== false,
      settings: { preset: preset(), auth: auth(), theme: theme(), delayMs: delayMs(), hidden: hidden() },
    }),
    ({ sync, settings }) => {
      if (sync) writeUrlSettings(settings);
    },
  );

  onSettled(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.altKey && !e.metaKey && !e.ctrlKey && e.code === "KeyM") {
        e.preventDefault();
        if (hidden()) {
          setHidden(false);
          setOpen(true);
        } else {
          setOpen((v) => !v);
        }
      }
    };
    addEventListener("keydown", onKeyDown);
    return () => removeEventListener("keydown", onKeyDown);
  });

  const changePreset = (next: MockPreset) => {
    props.config.preset = next;
    props.backend.reset(next);
    setPreset(next);
    remount();
  };

  const changeAuth = (next: MockAuth) => {
    props.config.auth = next;
    setAuth(next);
    remount();
  };

  const changeDelay = (next: number) => {
    props.config.delayMs = next;
    setDelayMs(next);
  };

  const resetData = () => {
    props.backend.reset(props.config.preset);
    remount();
  };

  return (
    <>
      <For each={[mountKey()]}>{() => <App />}</For>
      <MockToolbar
        open={open()}
        hidden={hidden()}
        preset={preset()}
        auth={auth()}
        theme={theme()}
        delayMs={delayMs()}
        onToggleOpen={() => setOpen((v) => !v)}
        onHide={() => {
          setOpen(false);
          setHidden(true);
        }}
        onPreset={changePreset}
        onAuth={changeAuth}
        onTheme={setTheme}
        onDelay={changeDelay}
        onReset={resetData}
      />
    </>
  );
}
