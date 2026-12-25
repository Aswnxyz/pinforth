import { defineConfig } from "vitest/config";

export default defineConfig({
  define: {
    __PINFORTH_API__: JSON.stringify("http://api.test"),
    __PINFORTH_WIDGET_VERSION__: JSON.stringify("0.0.0-test"),
  },
  test: {
    environment: "happy-dom",
    include: ["test/**/*.test.ts"],
  },
});
