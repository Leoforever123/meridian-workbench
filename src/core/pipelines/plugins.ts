import { z } from 'zod';
import { parseStrictPublicHttpsUrl } from '../../shared/url-policy.js';
import type { MeridianDatabase } from '../database.js';
import { getHub } from './hubs.js';

const key = z.string().regex(/^[a-z][a-z0-9.-]{0,79}$/);
const title = z.string().trim().min(1).max(256);
const tokens = z.enum([
  '--bg-canvas',
  '--bg-surface-1',
  '--bg-surface-2',
  '--bg-inset',
  '--border-subtle',
  '--border-control',
  '--border-strong',
  '--ink-primary',
  '--ink-secondary',
  '--ink-tertiary',
  '--ink-muted',
  '--accent-signal',
  '--accent-signal-text',
  '--accent-signal-soft',
  '--accent-on-solid',
  '--semantic-info',
  '--semantic-caution',
  '--semantic-danger',
  '--semantic-verified',
]);
export const themeSchema = z
  .object({
    id: key,
    name: title,
    tokens: z
      .record(tokens, z.string().regex(/^#(?:[\da-f]{3}|[\da-f]{6}|[\da-f]{8})$/i))
      .refine((t) => Object.keys(t).length > 0, 'Empty theme'),
  })
  .strict();
const publicUrl = z
  .string()
  .refine((s) => Boolean(parseStrictPublicHttpsUrl(s)), 'Expected a public HTTPS URL');
export const manifestSchema = z
  .object({
    id: key,
    name: title,
    titleEn: z.string().trim().min(1).max(256).nullable().optional(),
    version: z.string().regex(/^\d+\.\d+\.\d+$/),
    description: z.string().max(1500).optional(),
    sources: z
      .array(
        z
          .object({
            title,
            url: publicUrl,
            connectorId: z.enum(['github']).optional(),
            githubMode: z.enum(['releases', 'commits', 'activity', 'organization']).optional(),
            canonicalInput: z
              .string()
              .max(256)
              .regex(/^@?[\w.-]+(?:\/[\w.-]+(?:\/commits\/[\w.-]+)?)?$/)
              .optional(),
          })
          .strict()
          .refine((s) =>
            s.connectorId === 'github'
              ? !!(s.githubMode && s.canonicalInput)
              : !s.canonicalInput && !s.githubMode
          )
      )
      .max(200)
      .default([]),
    actions: z
      .array(z.object({ id: key, title, prompt: z.string().trim().min(1).max(2000) }).strict())
      .max(40)
      .default([]),
    theme: themeSchema.optional(),
  })
  .strict()
  .refine((m) => new Set(m.actions.map((a) => a.id)).size === m.actions.length, 'Duplicate action');
export type PluginManifest = z.output<typeof manifestSchema>;
export type Theme = z.output<typeof themeSchema>;

const builtins: PluginManifest[] = [
  {
    id: 'academic',
    name: 'Academic Research Pack',
    version: '0.2.0',
    sources: [
      { title: 'arXiv Systems', url: 'https://export.arxiv.org/rss/cs.OS' },
      { title: 'arXiv AI', url: 'https://export.arxiv.org/rss/cs.AI' },
    ],
    actions: [
      {
        id: 'evaluate',
        title: 'Research evidence',
        prompt: 'Compare methodology, evaluation metrics and limitations.',
      },
    ],
  },
  {
    id: 'developer',
    name: 'Developer & GitHub Frontier Pack',
    version: '0.2.0',
    sources: [
      { title: 'Electron releases', url: 'https://github.com/electron/electron/releases.atom' },
      { title: 'GitHub Blog', url: 'https://github.blog/feed/' },
    ],
    actions: [
      {
        id: 'upgrade',
        title: 'Upgrade checklist',
        prompt: 'Extract breaking changes, migration steps and deprecations.',
      },
    ],
  },
];
export const matcha: Theme = {
  id: 'matcha',
  name: 'Matcha',
  tokens: {
    '--bg-canvas': '#edf2e6',
    '--bg-surface-1': '#f7faf2',
    '--bg-surface-2': '#ffffff',
    '--bg-inset': '#e3ebdc',
    '--ink-primary': '#17291b',
    '--ink-secondary': '#314630',
    '--ink-tertiary': '#475d43',
    '--ink-muted': '#50614a',
    '--accent-signal': '#3d6b36',
    '--accent-signal-text': '#315c2a',
    '--accent-on-solid': '#ffffff',
    '--accent-signal-soft': '#dae7cd',
  },
};

export function previewPlugin(input: unknown) {
  return manifestSchema.parse(typeof input === 'string' ? JSON.parse(input) : input);
}
export function seedPlugins(db: MeridianDatabase) {
  const insert = db.db.prepare(
    'INSERT OR IGNORE INTO plugins(id,manifest_json,builtin) VALUES(?,?,1)'
  );
  for (const pack of builtins) insert.run(pack.id, JSON.stringify(previewPlugin(pack)));
}
export function listPlugins(db: MeridianDatabase) {
  return db.db
    .prepare('SELECT * FROM plugins ORDER BY builtin DESC,id')
    .all()
    .map((row) => ({
      manifest: previewPlugin(row.manifest_json),
      enabled: Boolean(row.enabled),
      builtin: Boolean(row.builtin),
    }));
}
export function importTheme(db: MeridianDatabase, input: unknown, pluginId: string | null = null) {
  const theme = themeSchema.parse(typeof input === 'string' ? JSON.parse(input) : input);
  if (['dark', 'paper', 'matcha'].includes(theme.id)) throw new Error('Reserved theme id');
  db.db
    .prepare('INSERT INTO themes(id,manifest_json,plugin_id) VALUES(?,?,?)')
    .run(theme.id, JSON.stringify(theme), pluginId);
  return theme;
}
export function installPlugin(db: MeridianDatabase, input: unknown) {
  const manifest = previewPlugin(input);
  return db.transaction(() => {
    db.db
      .prepare('INSERT INTO plugins(id,manifest_json) VALUES(?,?)')
      .run(manifest.id, JSON.stringify(manifest));
    if (manifest.theme) importTheme(db, manifest.theme, manifest.id);
    return manifest;
  });
}
export function setPluginEnabled(db: MeridianDatabase, id: string, enabled: boolean) {
  return Boolean(
    db.db.prepare('UPDATE plugins SET enabled=? WHERE id=?').run(Number(enabled), id).changes
  );
}
export function removePlugin(db: MeridianDatabase, id: string) {
  return Boolean(db.db.prepare('DELETE FROM plugins WHERE id=? AND builtin=0').run(id).changes);
}
export function listThemes(db: MeridianDatabase): Theme[] {
  return [
    matcha,
    ...db.db
      .prepare(
        `SELECT t.manifest_json FROM themes t LEFT JOIN plugins p ON t.plugin_id=p.id
    WHERE t.plugin_id IS NULL OR p.enabled=1 ORDER BY t.id`
      )
      .all()
      .map((row) => themeSchema.parse(JSON.parse(String(row.manifest_json)))),
  ];
}
export function getPluginAction(db: MeridianDatabase, key: string) {
  for (const { manifest, enabled } of listPlugins(db)) {
    const action = manifest.actions.find((a) => `${manifest.id}:${a.id}` === key);
    if (enabled && action) return action;
  }
  throw new Error('Unknown or disabled plugin action');
}
export function exportInterestPack(
  db: MeridianDatabase,
  input: { pluginId?: string; hubId?: string }
): PluginManifest {
  if (input.pluginId) {
    const pack = listPlugins(db).find((p) => p.manifest.id === input.pluginId);
    if (!pack) throw new Error('Unknown plugin');
    return pack.manifest;
  }
  const hub = getHub(db, input.hubId!);
  const sources = db
    .listSources()
    .filter((s) => hub.sourceIds.includes(s.id))
    .map((s) => {
      if (s.platform === 'bilibili') {
        const uid = /^uid:(\d+)$/.exec(s.canonicalHandle)?.[1];
        return { title: s.title, url: uid ? `https://space.bilibili.com/${uid}/video` : s.siteUrl };
      }
      if (s.platform !== 'github') return { title: s.title, url: s.feedUrl || s.siteUrl };
      const [, name, githubMode, ref] = s.canonicalHandle.split(':');
      const input = String(s.config?.name || name);
      return {
        title: s.title,
        url: s.siteUrl,
        connectorId: 'github',
        githubMode,
        canonicalInput: input.includes('/') ? input + (ref ? '/commits/' + ref : '') : '@' + input,
      };
    });
  return previewPlugin({
    id: 'pack-' + hub.id,
    name: hub.title,
    titleEn: hub.titleEn,
    description: hub.description,
    version: '0.2.0',
    sources,
  });
}
