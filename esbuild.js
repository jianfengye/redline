const esbuild = require('esbuild');

const watch = process.argv.includes('--watch');

const sharedOptions = {
  bundle: true,
  external: ['vscode'],
  format: 'cjs',
  platform: 'node',
  target: 'node18',
  sourcemap: true,
  logLevel: 'info',
};

async function main() {
  const [extension, localBridge] = await Promise.all([
    esbuild.context({
      ...sharedOptions,
      entryPoints: ['src/extension.ts'],
      outfile: 'dist/extension.js',
    }),
    esbuild.context({
      ...sharedOptions,
      entryPoints: ['local-bridge/src/extension.ts'],
      outfile: 'local-bridge/dist/extension.js',
    }),
  ]);

  if (watch) {
    await Promise.all([extension.watch(), localBridge.watch()]);
    return;
  }

  await Promise.all([extension.rebuild(), localBridge.rebuild()]);
  await Promise.all([extension.dispose(), localBridge.dispose()]);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
