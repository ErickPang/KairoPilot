// Unified workbench is the default. Keep --unified compatible with older callers.
const modes = new Set([
  '--capabilities-only', '--bootstrap-only', '--sidebar-only', '--parallel-only', '--runtime-only',
  '--network-approval-only', '--priority-only', '--harness-upgrades-only',
  '--product-reliability-only', '--conversation-navigation-only', '--ui-polish',
  '--real-model-intelligence', '--real-model-runtime'
]);
const args = process.argv.slice(2).filter(arg => arg !== '--unified');
const selected = args.filter(arg => modes.has(arg));
const [mode] = selected;
if (selected.length > 1 || args.some(arg => !modes.has(arg) &&
    !(mode === '--real-model-intelligence' && arg === '--delegation-only'))) {
  throw new Error('Choose one supported native acceptance mode. See docs/development.md.');
}

if (mode === '--conversation-navigation-only') await import('./conversation-navigation-smoke.mjs');
else if (mode === '--ui-polish') await import('./ui-polish-smoke.mjs');
else if (mode === '--real-model-intelligence') await import('./intelligence-real-model.mjs');
else if (mode === '--real-model-runtime') await import('./runtime-real-model.mjs');
else await import('./unified-workbench-smoke.mjs');
