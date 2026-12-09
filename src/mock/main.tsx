import { render } from "@solidjs/web";
import "../styles.css";
import { MockPreviewRoot, readInitialSettings } from "./PreviewRoot";
import { createMockBackend, type MockConfig } from "./server";

const initial = readInitialSettings();
const config: MockConfig = {
  preset: initial.preset,
  auth: initial.auth,
  delayMs: initial.delayMs,
};
const backend = createMockBackend(globalThis.fetch.bind(globalThis), () => config);
globalThis.fetch = backend.fetch;

render(() => <MockPreviewRoot initial={initial} config={config} backend={backend} />, document.getElementById("root")!);
