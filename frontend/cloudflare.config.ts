import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./worker/index.ts" with { type: "cf-worker" };

export default defineConfig({
  accountId: "8209d4194cbe49a2337a58d13b3ebf42",
  worker: {
    name: "ilham-ainewsanalyzer",
    entrypoint,
    compatibilityDate: "2026-12-19",
    compatibilityFlags: ["nodejs_compat"],
    assets: {
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/api", "/api/*"],
    },
    observability: {
      enabled: true,
      logs: {
        enabled: true,
        headSamplingRate: 1,
      },
      traces: {
        enabled: true,
        headSamplingRate: 0.1,
      },
    },
    env: {
      ASSETS: bindings.assets(),
      DB: bindings.d1({
        id: "6f8d238e-454f-4c55-8ff2-7291e2730937",
        name: "ilham-ainewsanalyzer-db",
      }),
    },
  },
});
