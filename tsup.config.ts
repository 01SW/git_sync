import { defineConfig } from 'tsup';

export default defineConfig({
  entry: { index: 'src/server/index.ts' },
  outDir: 'dist/server',
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  bundle: true,
  splitting: false,
  sourcemap: true,
  clean: true,
  // Keep the `node:` prefix on builtin imports; esbuild's builtin table does not
  // know node:sqlite and would otherwise emit a bare `import ... from "sqlite"`.
  removeNodeProtocol: false,
  // All node_modules packages stay external and are installed in the runtime image.
  skipNodeModulesBundle: true,
});
