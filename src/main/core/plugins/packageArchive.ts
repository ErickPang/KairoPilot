import { readBoundedZip } from '../security/boundedZip';
import { PluginManifestSchema, parsePluginPackage } from './packageManifest';

/** Read bounded ZIP resources in memory. No archive path is ever extracted to disk. */
export function readPluginArchive(bytes: Buffer) {
  if (bytes.length > 8 * 1024 * 1024) throw new Error('Plugin archive exceeds 8 MiB.');
  const files: Record<string, string> = Object.create(null);
  for (const [name, content] of readBoundedZip(bytes, { entries: 160, totalBytes: 2 * 1024 * 1024 })) {
    if (!name.endsWith('/')) files[name] = new TextDecoder('utf-8', { fatal: true }).decode(content);
  }
  const manifests = Object.keys(files).filter(name => name === 'plugin.json' || name.endsWith('/plugin.json'));
  if (manifests.length !== 1) throw new Error('Plugin archive must contain exactly one plugin.json.');
  const prefix = manifests[0].slice(0, -'plugin.json'.length);
  const manifest = PluginManifestSchema.parse(JSON.parse(files[manifests[0]]));
  return parsePluginPackage({ manifest, files: Object.fromEntries(Object.entries(files).filter(([name]) => name.startsWith(prefix) && name !== manifests[0]).map(([name, content]) => [name.slice(prefix.length), content])) });
}
